# pyrefly: ignore [missing-import]
import cv2
import time
import uuid
import threading
import queue
import os
import numpy as np
from face_monitor.config import CONFIG
from face_monitor.cv.insightface_backend import detect_faces
from face_monitor.storage.db import (
    get_conn, create_cluster, log_detection, start_session,
    log_detection_frame, create_session_detail, update_session_frame
)
from face_monitor.storage.vector import vector_store

LATEST_FRAME = None


def get_latest_frame():
    return LATEST_FRAME


# How long a cached cluster lookup (name / is_confirmed) stays valid before
# we re-check the DB. Avoids hammering the DB every frame for the same face.
CLUSTER_CACHE_TTL = 5.0

# Detect faces every Nth frame; cached detections are reused on the frames
# in between. This is the single biggest perf win since detection is the
# expensive step.
DETECT_EVERY_N_FRAMES = 3

# Save a snapshot to disk/DB only every Nth *logged* detection per session.
SNAPSHOT_EVERY_N_DETECTIONS = 30

# Minimum seconds between DB log_detection() calls for the same
# (session, cluster) pair.
LOG_COOLDOWN_SECONDS = 5.0


class CameraMonitor:
    def __init__(self):
        self.running = False
        self.thread = None
        self.session_id = None

        self.last_logged = {}
        self.session_frame_counters = {}

        # Frame skipping state
        self.frame_counter = 0
        self.cached_faces = []

        # cluster_id -> (name, is_confirmed, cached_at)
        self.cluster_cache = {}
        self._cluster_cache_lock = threading.Lock()

        # --- Async logging infrastructure ---
        # All DB writes (detection logs, frame snapshots, session frame
        # updates) are pushed onto this queue and handled by a single
        # background worker thread, so the hot video loop never blocks
        # on DB I/O.
        self._log_queue = queue.Queue(maxsize=1000)
        self._log_worker_thread = None
        self._log_worker_running = False

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------
    def start(self, username: str = None, is_admin: bool = False):
        if self.running:
            return self.session_id

        self.session_id = start_session(username or "local_server_cam")
        create_session_detail(self.session_id, user_id=username, is_admin=is_admin)

        self.running = True
        self.last_logged = {}
        self.session_frame_counters = {}
        self.cluster_cache = {}

        self._start_log_worker()

        self.thread = threading.Thread(target=self._loop, daemon=True)
        self.thread.start()
        return self.session_id

    def stop(self):
        if not self.running:
            return
        self.running = False
        if self.thread:
            self.thread.join()

        self._stop_log_worker()

        try:
            conn = get_conn()
            with conn.cursor() as cur:
                cur.execute(
                    "UPDATE sessions SET end_time = %s WHERE id = %s",
                    (time.strftime('%Y-%m-%d %H:%M:%S'), self.session_id)
                )
                cur.execute(
                    "UPDATE session_details SET status = %s WHERE session_id = %s",
                    ('inactive', self.session_id)
                )
            conn.close()
        except Exception:
            pass

        self.session_id = None
        global LATEST_FRAME
        LATEST_FRAME = None

    # ------------------------------------------------------------------
    # Async logging worker
    # ------------------------------------------------------------------
    def _start_log_worker(self):
        if self._log_worker_running:
            return
        self._log_worker_running = True
        self._log_worker_thread = threading.Thread(target=self._log_worker_loop, daemon=True)
        self._log_worker_thread.start()

    def _stop_log_worker(self):
        if not self._log_worker_running:
            return
        self._log_worker_running = False
        # Unblock the worker if it's waiting on an empty queue
        try:
            self._log_queue.put_nowait(None)
        except queue.Full:
            pass
        if self._log_worker_thread:
            self._log_worker_thread.join(timeout=2.0)

    def _log_worker_loop(self):
        """Background worker: drains the log queue and performs DB writes."""
        while self._log_worker_running or not self._log_queue.empty():
            try:
                job = self._log_queue.get(timeout=0.5)
            except queue.Empty:
                continue

            if job is None:
                continue

            try:
                job_type = job[0]
                if job_type == "snapshot":
                    _, detection_id, frame_filename, sim, bbox_str, active_session = job
                    try:
                        log_detection_frame(detection_id, frame_filename, sim, bbox_str)
                        update_session_frame(active_session, frame_filename)
                    except Exception:
                        pass
            except Exception:
                # Never let a bad job kill the worker thread
                pass

    def _enqueue_snapshot_job(self, detection_id, frame_filename, sim, bbox_str, active_session):
        try:
            self._log_queue.put_nowait(
                ("snapshot", detection_id, frame_filename, sim, bbox_str, active_session)
            )
        except queue.Full:
            # Drop the job rather than block the video loop
            pass
 
    def _get_cluster_info(self, cur, cluster_id):
        """Returns (name, is_confirmed) for a cluster, using a TTL cache to
        avoid a DB round-trip on every single frame."""
        now = time.time()
        with self._cluster_cache_lock:
            cached = self.cluster_cache.get(cluster_id)
            if cached and (now - cached[2]) < CLUSTER_CACHE_TTL:
                return cached[0], cached[1]

        cur.execute(
            "SELECT name, is_confirmed FROM clusters WHERE id = %s",
            (cluster_id,)
        )
        res = cur.fetchone()
        if res:
            # DictCursor returns a dict, not a tuple — must access by key.
            # The previous `name, is_confirmed = res` was unpacking the dict
            # *keys* ('name', 'is_confirmed'), making is_confirmed a truthy
            # non-empty string and painting every face green regardless of
            # whether they were actually confirmed.
            name         = res['name']
            is_confirmed = bool(res['is_confirmed'])
        else:
            name, is_confirmed = "Unknown", False

        with self._cluster_cache_lock:
            self.cluster_cache[cluster_id] = (name, is_confirmed, now)

        return name, is_confirmed

    def invalidate_cluster_cache(self, cluster_id=None):
        """Call this when a cluster is renamed/confirmed elsewhere in the app
        so the overlay reflects the change without waiting for the TTL."""
        with self._cluster_cache_lock:
            if cluster_id is None:
                self.cluster_cache.clear()
            else:
                self.cluster_cache.pop(cluster_id, None)

    # ------------------------------------------------------------------
    # Frame processing
    # ------------------------------------------------------------------
    def process_frame(self, frame, log=True, session_id=None):
        """Processes a single frame: detects faces, updates DB, and draws overlays."""

        # Run face detection only every Nth frame; reuse cached detections
        # on the frames in between to cut CPU usage significantly.
        self.frame_counter += 1
        if self.frame_counter % DETECT_EVERY_N_FRAMES == 0:
            try:
                self.cached_faces = detect_faces(frame)
            except Exception as detect_err:
                # A detection error must never propagate — this method is
                # called from the background capture thread (_loop), and an
                # uncaught exception there silently kills the thread forever
                # (self.running stays True, but the feed just stops).
                print(f"detect_faces error (skipping this cycle): {detect_err}")
                self.cached_faces = []

        faces = self.cached_faces
        if not faces:
            return frame

        active_session = session_id or self.session_id

        try:
            conn = get_conn()
            with conn.cursor() as cur:
                for face in faces:
                    emb = face["embedding"]
                    bbox = face["bbox"]
                    x1, y1, x2, y2 = bbox

                    sig_id, cluster_id, sim = vector_store.search(emb, CONFIG.CLUSTER_THRESHOLD)

                    if not cluster_id:
                        cluster_id = create_cluster()
                        new_sig_id = str(uuid.uuid4())

                        h, w = frame.shape[:2]
                        crop = frame[max(0, y1 - 20):min(h, y2 + 20), max(0, x1 - 20):min(w, x2 + 20)]
                        if crop.size > 0:
                            cv2.imwrite(os.path.join(CONFIG.FACES_DIR, f"{new_sig_id}.jpg"), crop)

                        vector_store.add_signature(new_sig_id, cluster_id, emb)
                        sim = 1.0  # Exact match to itself

                    # Cooldown check + async logging
                    if log and active_session:
                        now = time.time()
                        session_last_logged = self.last_logged.setdefault(active_session, {})
                        if now - session_last_logged.get(cluster_id, 0) > LOG_COOLDOWN_SECONDS:
                            detection_id_result = log_detection(active_session, cluster_id, sim)
                            session_last_logged[cluster_id] = now

                            counters = self.session_frame_counters
                            counters[active_session] = counters.get(active_session, 0) + 1

                            if counters[active_session] % SNAPSHOT_EVERY_N_DETECTIONS == 0:
                                frame_filename = f"detection_{uuid.uuid4().hex[:8]}.jpg"
                                frame_path = os.path.join(CONFIG.FACES_DIR, frame_filename)
                                try:
                                    cv2.imwrite(frame_path, frame)
                                    bbox_str = f"{x1},{y1},{x2},{y2}"
                                    # Hand off DB writes to the async worker so the
                                    # hot path never blocks on them.
                                    self._enqueue_snapshot_job(
                                        detection_id_result, frame_filename, sim,
                                        bbox_str, active_session
                                    )
                                except Exception:
                                    pass  # Don't break on frame save errors

                    # Cached cluster lookup for overlay info
                    name, is_confirmed = self._get_cluster_info(cur, cluster_id)
                    # Unconfirmed clusters get an auto-generated DB name like
                    # "Unknown_a3f9c1" (needed so each cluster row is unique),
                    # but showing that raw suffix on the overlay is confusing —
                    # every unconfirmed face should just read "Unknown".
                    display_name = name if is_confirmed else "Unknown"

                    color = (0, 255, 0) if is_confirmed else (0, 0, 255)
                    cv2.rectangle(frame, (x1, y1), (x2, y2), color, 2)
                    label = f"{display_name} ({sim * 100:.1f}%)"
                    cv2.putText(frame, label, (x1, max(y1 - 10, 10)), cv2.FONT_HERSHEY_SIMPLEX, 0.6, color, 2)
            conn.close()
        except Exception:
            pass  # Suppress db error to keep video streaming alive

        return frame

    def process_client_frame(self, jpeg_bytes: bytes, session_id: str = None) -> bytes:
        """Processes a JPEG frame received from the client via WebSocket."""
        nparr = np.frombuffer(jpeg_bytes, np.uint8)
        frame = cv2.imdecode(nparr, cv2.IMREAD_COLOR)

        if frame is None:
            return jpeg_bytes

        frame = self.process_frame(frame, log=(self.running or bool(session_id)), session_id=session_id)

        _, buffer = cv2.imencode('.jpg', frame, [int(cv2.IMWRITE_JPEG_QUALITY), 80])
        processed_bytes = buffer.tobytes()

        global LATEST_FRAME
        LATEST_FRAME = processed_bytes

        return processed_bytes

    # ------------------------------------------------------------------
    # Capture loop (single unified loop, no duplicate encode/process paths)
    # ------------------------------------------------------------------
    def _loop(self):
        global LATEST_FRAME
        cap = cv2.VideoCapture(0)
        has_camera = cap.isOpened()

        if has_camera:
            cap.set(cv2.CAP_PROP_FRAME_WIDTH, 640)
            cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 480)
            # Keep the driver's internal buffer at 1 frame so we always grab
            # the freshest frame instead of processing a stale backlog.
            try:
                cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
            except Exception:
                pass
        else:
            print("Warning: No physical camera found (/dev/video0 missing). Running in fallback video loop.")

        no_camera_frame = None
        if not has_camera:
            no_camera_frame = np.zeros((480, 640, 3), dtype=np.uint8)
            cv2.putText(no_camera_frame, "No Camera Detected.", (150, 240),
                        cv2.FONT_HERSHEY_SIMPLEX, 1, (0, 0, 255), 2)
            cv2.putText(no_camera_frame, "Use WebSocket streaming.", (120, 280),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.8, (255, 255, 255), 2)

        while self.running:
            try:
                if has_camera:
                    ret, frame = cap.read()
                    if not ret:
                        time.sleep(0.1)
                        continue
                    frame = self.process_frame(frame, log=True)
                else:
                    # Static fallback frame, no need to copy/process every loop.
                    frame = no_camera_frame

                _, buffer = cv2.imencode('.jpg', frame, [int(cv2.IMWRITE_JPEG_QUALITY), 80])
                LATEST_FRAME = buffer.tobytes()
            except Exception as loop_err:
                # This is the single most important guard in the file: this
                # thread is a daemon thread with nothing supervising it. If
                # any exception escapes this loop, the thread dies silently,
                # self.running stays True, and the feed is gone forever with
                # no way to recover short of a full Stop/Start. Catching here
                # means a bad frame degrades the stream for one tick instead
                # of ending it permanently.
                print(f"Camera loop error (continuing): {loop_err}")
                time.sleep(0.1)
                continue

            if not has_camera:
                time.sleep(1)  # Slow loop if no camera
            else:
                time.sleep(0.033)  # Cap at ~30 FPS

        if has_camera:
            cap.release()


monitor_instance = CameraMonitor()