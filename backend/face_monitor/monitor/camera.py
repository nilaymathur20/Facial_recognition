# pyrefly: ignore [missing-import]
import cv2
import time
import uuid
import threading
import queue
import json
import numpy as np
from datetime import datetime
from face_monitor.config import CONFIG
from face_monitor.cv.insightface_backend import detect_faces
from face_monitor.storage.db import (
    get_conn, create_cluster, log_detection, start_session,
    log_detection_frame, create_session_detail, update_session_frame,
    upsert_merge_vote, delete_merge_vote, expire_stale_votes,
    upsert_duplicate_flag, delete_duplicate_flags_for_cluster,
    mark_session_inactive, heartbeat_session, cleanup_stale_sessions,
    load_embeddings_for_cluster, get_display_name
)
from face_monitor.storage.vector import vector_store
from face_monitor.utils.files import delete_face_images, save_face_image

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

# ── Auto re-clustering ────────────────────────────────────────────────────────
# How often (seconds) the background centroid-comparison pass runs.
# Set to 300 (5 min) in production; lower during development.
RECLUSTER_INTERVAL_SECONDS = 300

# Cosine similarity threshold for centroid-based merging.
# Lower than the per-frame threshold (0.55) because centroids are more stable
# — noise from individual embeddings cancels out in the average, so we can
# afford a more generous merge criterion without false-positive merges.
RECLUSTER_THRESHOLD = 0.50

# ── Grey-zone thresholds ──────────────────────────────────────────────────────
# Scores are cosine similarity from FAISS IndexFlatIP (L2-normalised vectors).
#
#   >= 0.55      → confirmed match, assign to existing cluster immediately
#   0.45 – 0.54  → strong grey: vote-accumulate, auto-merge after STRONG_GREY_HITS
#   0.30 – 0.44  → weak grey:   flag in DB for manual admin review
#   <  0.30      → different person, create new cluster immediately
#
#
STRONG_GREY_MIN  = 0.45   # lower bound of strong-grey auto-merge zone
WEAK_GREY_MIN    = 0.30   # lower bound of weak-grey flag zone
STRONG_GREY_HITS = 3      # votes required in strong-grey zone to trigger auto-merge
STRONG_GREY_TTL  = 10     # minutes before a stale strong-grey vote row expires


class FaceTrack:
    def __init__(self, track_id: str, bbox: list):
        self.track_id = track_id
        self.last_bbox = bbox
        self.last_seen = time.time()
        
        # Recognition Lock state
        self.locked_cluster_id = None
        self.lock_expires_at = 0.0
        self.locked_sim = 0.0
        
        # Multi-frame confirmation state
        self.confirmation_buffer = []  # list of (cluster_id or None)
        
        # Track-specific unconfirmed cluster ID
        self.unconfirmed_cluster_id = None

        # Confidence stabilization history
        self.confidence_history = []

        self.last_center = None


def compute_iou(boxA, boxB):
    xA = max(boxA[0], boxB[0])
    yA = max(boxA[1], boxB[1])
    xB = min(boxA[2], boxB[2])
    yB = min(boxA[3], boxB[3])
    
    interArea = max(0, xB - xA) * max(0, yB - yA)
    boxAArea = (boxA[2] - boxA[0]) * (boxA[3] - boxA[1])
    boxBArea = (boxB[2] - boxB[0]) * (boxB[3] - boxB[1])
    
    unionArea = boxAArea + boxBArea - interArea
    if unionArea == 0:
        return 0.0
    return interArea / float(unionArea)


def score_face_quality(frame: np.ndarray, bbox: list) -> tuple[float, str]:
    """Computes a face quality score between 0.0 and 1.0.
    
    Returns (quality_score, reason_for_low_quality).
    """
    x1, y1, x2, y2 = bbox
    h, w = frame.shape[:2]
    
    # 1. Dimension validation
    fw = x2 - x1
    fh = y2 - y1
    if fw <= 0 or fh <= 0:
        return 0.0, "invalid_bbox"
        
    if fw < 40 or fh < 40:
        return 0.0, f"face_too_small({fw}x{fh})"
        
    # Crop the face region
    crop = frame[max(0, y1):min(h, y2), max(0, x1):min(w, x2)]
    if crop.size == 0:
        return 0.0, "empty_crop"
        
    # Convert to grayscale
    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
    
    # 2. Sharpness check: Variance of Laplacian
    lap_var = cv2.Laplacian(gray, cv2.CV_64F).var()
    # Normalize: lap_var >= 100.0 is considered perfectly sharp (1.0)
    blur_score = min(1.0, lap_var / 100.0)
    
    # 3. Brightness check: mean intensity
    mean_brightness = float(np.mean(gray))
    # Optimal range is [40, 220]
    if mean_brightness < 40:
        brightness_score = mean_brightness / 40.0
    elif mean_brightness > 220:
        brightness_score = max(0.0, (255.0 - mean_brightness) / 35.0)
    else:
        brightness_score = 1.0
        
    # 4. Size factor: prefer larger faces
    size_factor = min(1.0, min(fw, fh) / 80.0)
    
    # Combine the three metrics
    quality_score = blur_score * brightness_score * size_factor
    
    reason = "good"
    if quality_score < CONFIG.FACE_QUALITY_MIN_SCORE:
        reasons = []
        if blur_score < 0.5:
            reasons.append(f"blurry(lap_var={lap_var:.1f})")
        if brightness_score < 0.8:
            reasons.append(f"poor_lighting(brightness={mean_brightness:.1f})")
        if size_factor < 0.8:
            reasons.append(f"small_face({fw}x{fh})")
        reason = ", ".join(reasons) if reasons else "low_overall_quality"
        
    return quality_score, reason


def draw_retro_face_overlay(frame: np.ndarray, bbox: list, label: str, confirmed: bool):
    """Draw a high-contrast corner HUD instead of a plain rectangle."""
    x1, y1, x2, y2 = bbox
    color = (42, 255, 142) if confirmed else (40, 40, 255)
    shadow = (0, 0, 0)
    w = max(1, x2 - x1)
    h = max(1, y2 - y1)
    corner = max(18, min(42, int(min(w, h) * 0.22)))

    # Thin outer frame for spatial clarity.
    cv2.rectangle(frame, (x1, y1), (x2, y2), (20, 20, 20), 4)

    # Bright bracket corners.
    for sx, sy in ((x1, y1), (x2, y1), (x1, y2), (x2, y2)):
        x_dir = 1 if sx == x1 else -1
        y_dir = 1 if sy == y1 else -1
        cv2.line(frame, (sx, sy), (sx + x_dir * corner, sy), color, 3)
        cv2.line(frame, (sx, sy), (sx, sy + y_dir * corner), color, 3)

    # Subtle center reticle and scan line.
    cx = int((x1 + x2) / 2)
    cy = int((y1 + y2) / 2)
    cv2.line(frame, (cx - 8, cy), (cx + 8, cy), color, 1)
    cv2.line(frame, (cx, cy - 8), (cx, cy + 8), color, 1)
    scan_y = y1 + int((time.time() * 90) % max(1, h))
    cv2.line(frame, (x1 + 4, scan_y), (x2 - 4, scan_y), color, 1)

    # Label chip, clamped so it remains visible near the top of the frame.
    font = cv2.FONT_HERSHEY_SIMPLEX
    scale = 0.58
    thickness = 2
    (tw, th), _ = cv2.getTextSize(label, font, scale, thickness)
    label_y = y1 - 12 if y1 - th - 18 > 0 else y1 + th + 22
    label_x = max(0, min(x1, frame.shape[1] - tw - 18))
    cv2.rectangle(
        frame,
        (label_x, label_y - th - 10),
        (label_x + tw + 16, label_y + 6),
        (8, 12, 18),
        -1,
    )
    cv2.rectangle(
        frame,
        (label_x, label_y - th - 10),
        (label_x + tw + 16, label_y + 6),
        color,
        1,
    )
    cv2.putText(frame, label, (label_x + 8, label_y), font, scale, shadow, thickness + 2)
    cv2.putText(frame, label, (label_x + 8, label_y), font, scale, color, thickness)


def save_signature_sample(
    signature_id: str,
    cluster_id: str,
    embedding: np.ndarray,
    quality: float,
    crop: np.ndarray,
) -> bool:
    """Keep a signature's MySQL embedding and thumbnail in sync."""
    if not save_face_image(signature_id, crop):
        return False
    if vector_store.add_signature(
        signature_id,
        cluster_id,
        embedding,
        quality=quality,
    ):
        return True
    delete_face_images(signature_id)
    return False


def update_best_face_sample(cluster_id: str, embedding: np.ndarray, quality_score: float, frame: np.ndarray, bbox: list) -> bool:
    """Checks if the new crop has higher quality than existing signatures for this cluster.
    If so, saves the new crop and embedding, and prunes the lowest quality signature if count > limit.
    """
    try:
        sigs = load_embeddings_for_cluster(cluster_id)
    except Exception as e:
        print(f"[BestFace] Error loading embeddings for cluster {cluster_id[:8]}: {e}")
        return False
        
    best_existing_quality = max([float(s.get('quality', 0.5) or 0.5) for s in sigs]) if sigs else 0.0
    
    if quality_score > best_existing_quality + CONFIG.BEST_FACE_REPLACE_MARGIN:
        new_sig_id = str(uuid.uuid4())
        x1, y1, x2, y2 = bbox
        h, w = frame.shape[:2]
        crop = frame[max(0, y1-20):min(h, y2+20), max(0, x1-20):min(w, x2+20)]
        if crop.size == 0:
            return False
        if not save_signature_sample(
            new_sig_id,
            cluster_id,
            embedding,
            quality_score,
            crop,
        ):
            return False
        print(f"[BestFace] Saved better signature {new_sig_id[:8]} for cluster {cluster_id[:8]} "
              f"(quality={quality_score:.3f} > best_existing={best_existing_quality:.3f})")
              
        # Pruning if over limit
        if len(sigs) >= CONFIG.MAX_SIGNATURES_PER_CLUSTER:
            sigs_sorted = sorted(sigs, key=lambda s: float(s.get('quality', 0.5) or 0.5))
            worst_sig = sigs_sorted[0]
            worst_sig_id = worst_sig['id']
            
            try:
                if vector_store.delete_signatures([worst_sig_id]):
                    delete_face_images(worst_sig_id)
                    print(f"[BestFace] Pruned lowest quality signature {worst_sig_id[:8]} "
                          f"(quality={float(worst_sig.get('quality', 0.5) or 0.5):.3f})")
                else:
                    print(f"[BestFace] Could not persist pruning for {worst_sig_id[:8]}")
            except Exception as e:
                print(f"[BestFace] Error deleting signature: {e}")
        return True
    return False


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

        # ── Auto re-clustering thread ─────────────────────────────────────────
        self._recluster_thread = None
        self._recluster_running = False

        # ── Per-WS session tracking ───────────────────────────────────────────
        # Maps ws_session_id → frame_count so each WS connection can send
        # periodic heartbeats without a separate timer thread.
        self._ws_frame_counts: dict = {}
        self._stopped_ws_sessions: set[str] = set()
        self._ws_lock = threading.Lock()

        # --- In-memory face tracking state ---
        self.active_tracks: dict = {}
        self._tracks_lock = threading.Lock()

        # Username -> display name. This is read only when publishing frames,
        # never during recognition, and can be invalidated after an admin edit.
        self._display_name_cache: dict[str, str] = {}
        self._display_name_cache_lock = threading.Lock()

        # Clean up ghost sessions from any previous crash on module load
        try:
            cleanup_stale_sessions()
        except Exception:
            pass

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
        with self._tracks_lock:
            self.active_tracks = {}
        self._start_log_worker()

        # Start the background re-clustering daemon
        self._start_recluster_thread()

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
        self._stop_recluster_thread()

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
    # Per-WebSocket session lifecycle
    # These are called by the /api/ws/camera handler — separate from the
    # server-camera start()/stop() above.
    # ------------------------------------------------------------------
    def start_session(
        self,
        username: str = "unknown",
        is_admin: bool = False,
        session_id: str = None,
    ) -> str:
        """Create a DB session + session_detail for a new WS client connection.

        Returns the session_id so the WS handler can pass it into every
        process_client_frame() call and clean up on disconnect.
        """
        sid = start_session(username, session_id=session_id)
        try:
            create_session_detail(sid, user_id=username, is_admin=is_admin, source="websocket")
        except Exception as e:
            print(f"start_session detail error: {e}")
        with self._ws_lock:
            self._ws_frame_counts[sid] = 0
            self._stopped_ws_sessions.discard(sid)
        return sid

    def get_cached_display_name(self, username: str) -> str:
        with self._display_name_cache_lock:
            cached = self._display_name_cache.get(username)
        if cached is not None:
            return cached
        resolved = get_display_name(username)
        with self._display_name_cache_lock:
            self._display_name_cache[username] = resolved
        return resolved

    def invalidate_display_name_cache(self, user_id: str = None):
        # user_id is accepted for the API contract. Clearing this very small
        # cache avoids another DB query just to translate id -> username.
        with self._display_name_cache_lock:
            self._display_name_cache.clear()

    def stop_session(self, session_id: str):
        """Mark a WS session as inactive when the client disconnects.

        Called from the WS handler's finally/disconnect block so the session
        disappears from the active-sessions list immediately — no waiting for
        the 3-minute staleness window.
        """
        with self._ws_lock:
            self._ws_frame_counts.pop(session_id, None)
            self._stopped_ws_sessions.add(session_id)
        try:
            mark_session_inactive(session_id)
        except Exception as e:
            print(f"stop_session error: {e}")

    def is_session_stopped(self, session_id: str) -> bool:
        with self._ws_lock:
            return session_id in self._stopped_ws_sessions

    def tick_heartbeat(self, session_id: str):
        """Called once per processed frame. Sends a DB heartbeat every 60 frames
        (~every 4 seconds at 15fps) so get_active_sessions() keeps the session
        visible even when no faces are being detected.
        """
        with self._ws_lock:
            if session_id in self._stopped_ws_sessions:
                return
            count = self._ws_frame_counts.get(session_id, 0) + 1
            self._ws_frame_counts[session_id] = count
        if count % 60 == 0:
            try:
                heartbeat_session(session_id)
            except Exception:
                pass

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

    # ------------------------------------------------------------------
    # Auto re-clustering thread
    # ------------------------------------------------------------------
    def _start_recluster_thread(self):
        if self._recluster_running:
            return
        self._recluster_running = True
        self._recluster_thread = threading.Thread(
            target=self._recluster_loop, daemon=True
        )
        self._recluster_thread.start()

    def _stop_recluster_thread(self):
        self._recluster_running = False
        # Thread is daemon + sleeps in 1-s ticks, exits on its own promptly

    def _recluster_loop(self):
        """Runs _run_recluster_pass every RECLUSTER_INTERVAL_SECONDS.

        Sleeps in 1-second ticks so the thread exits promptly when
        _recluster_running is cleared — avoids a 5-minute hang on stop().
        """
        elapsed = 0
        while self._recluster_running:
            time.sleep(1)
            elapsed += 1
            if elapsed >= RECLUSTER_INTERVAL_SECONDS:
                elapsed = 0
                try:
                    self._run_recluster_pass()
                    expire_stale_votes(STRONG_GREY_TTL)
                except Exception as e:
                    print(f"Re-cluster pass error (non-fatal): {e}")

    def _run_recluster_pass(self):
        """Centroid-based offline re-clustering/suggestion pass.
        
        If CONFIG.AUTO_MERGE_CLUSTERS is enabled:
           Automatically merges similar clusters.
        If CONFIG.ENABLE_DUPLICATE_SUGGESTIONS is enabled:
           Identifies similar clusters and writes duplicate flags for admin review.
        """
        if CONFIG.AUTO_MERGE_CLUSTERS:
            merges = vector_store.recluster(RECLUSTER_THRESHOLD)
            if merges:
                print(f"[auto-recluster] {len(merges)} merge(s) found:")
                try:
                    conn = get_conn()
                    with conn.cursor() as cur:
                        for source, target, sim in merges:
                            cur.execute(
                                "UPDATE detections SET cluster_id = %s WHERE cluster_id = %s",
                                (target, source)
                            )
                            cur.execute(
                                "DELETE FROM clusters WHERE id = %s",
                                (source,)
                            )
                            print(f"  {source[:8]}… → {target[:8]}… (sim={sim:.3f})")
                    conn.close()
                except Exception as db_err:
                    print(f"[auto-recluster] DB update failed: {db_err}")

                self.invalidate_cluster_cache()

        if CONFIG.ENABLE_DUPLICATE_SUGGESTIONS:
            suggestions = vector_store.find_duplicate_suggestions(CONFIG.DUPLICATE_SUGGESTION_THRESHOLD)
            if suggestions:
                print(f"[duplicate-suggestions] Found {len(suggestions)} suggestion(s):")
                for cid_a, cid_b, sim in suggestions:
                    try:
                        upsert_duplicate_flag(cid_a, cid_b, sim)
                        print(f"  Suggested: {cid_a[:8]} and {cid_b[:8]} (sim={sim:.3f})")
                    except Exception as e:
                        print(f"[duplicate-suggestions] DB insert failed: {e}")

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

    def get_latest_metadata(self, session_id: str = None) -> dict:
        """Returns metadata for the session including tracks and recent alerts/events."""
        track_states = []
        with self._tracks_lock:
            for tid, t in self.active_tracks.items():
                track_states.append({
                    "track_id": t.track_id,
                    "bbox": t.last_bbox,
                })
        
        return {
            "tracks": track_states,
            "events": [],
            "latest_event_type": None,
            "latest_event_status": None,
        }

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
        now_ts = time.time()
        face_track_assignments = []

        with self._tracks_lock:
            # Clean up stale tracks (not seen for > 2.0 seconds)
            self.active_tracks = {
                tid: t for tid, t in self.active_tracks.items()
                if now_ts - t.last_seen < 2.0
            }

            # Match detected faces to active tracks
            unmatched_tracks = list(self.active_tracks.values())
            for face in faces:
                bbox = face["bbox"]
                best_iou = 0.0
                best_track = None

                # 1. Try matching by IoU
                for track in unmatched_tracks:
                    iou = compute_iou(bbox, track.last_bbox)
                    if iou > best_iou:
                        best_iou = iou
                        best_track = track

                if best_iou > 0.3 and best_track is not None:
                    best_track.last_bbox = bbox
                    best_track.last_seen = now_ts
                    face_track_assignments.append((face, best_track))
                    unmatched_tracks.remove(best_track)
                else:
                    # 2. Try matching by center distance
                    best_dist = float('inf')
                    best_track_by_dist = None
                    face_center = ((bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2)
                    face_diag = np.sqrt((bbox[2] - bbox[0])**2 + (bbox[3] - bbox[1])**2)

                    for track in unmatched_tracks:
                        track_center = ((track.last_bbox[0] + track.last_bbox[2]) / 2, (track.last_bbox[1] + track.last_bbox[3]) / 2)
                        dist = np.sqrt((face_center[0] - track_center[0])**2 + (face_center[1] - track_center[1])**2)
                        if dist < best_dist:
                            best_dist = dist
                            best_track_by_dist = track

                    if best_track_by_dist is not None and best_dist < 0.8 * face_diag:
                        best_track_by_dist.last_bbox = bbox
                        best_track_by_dist.last_seen = now_ts
                        face_track_assignments.append((face, best_track_by_dist))
                        unmatched_tracks.remove(best_track_by_dist)
                    else:
                        # 3. Create a new track
                        track_id = str(uuid.uuid4())
                        new_track = FaceTrack(track_id, bbox)
                        self.active_tracks[track_id] = new_track
                        face_track_assignments.append((face, new_track))

        try:
            conn = get_conn()
            with conn.cursor() as cur:
                for face, track in face_track_assignments:
                    emb = face["embedding"]
                    bbox = face["bbox"]
                    x1, y1, x2, y2 = bbox

                    # 1. Face Quality Scoring
                    quality_score, skip_reason = score_face_quality(frame, bbox)
                    is_good_quality = (quality_score >= CONFIG.FACE_QUALITY_MIN_SCORE)

                    if not is_good_quality:
                        print(f"[FaceQuality] Low quality face for track {track.track_id[:8]} skipped. "
                              f"Reason: {skip_reason} (score={quality_score:.3f})")

                    # 2. Recognition Lock
                    use_lock = False
                    cluster_id = None
                    sim = 0.0

                    with self._tracks_lock:
                        if track.locked_cluster_id is not None and now_ts < track.lock_expires_at:
                            use_lock = True
                            cluster_id = track.locked_cluster_id
                            sim = track.locked_sim

                    if use_lock:
                        # Reusing locked identity
                        pass
                    else:
                        # 3. Vector Search
                        sig_id, searched_cluster_id, sim = vector_store.search(emb, CONFIG.CLUSTER_THRESHOLD)

                        # 4. Multi-frame confirmation stabilizes matches, but
                        # must not discard a valid vector-search result. The
                        # base pipeline accepts CONFIG.CLUSTER_THRESHOLD, so
                        # lower-but-valid known faces stay known while the
                        # rolling buffer catches up.
                        cluster_id = searched_cluster_id
                        val_to_buffer = searched_cluster_id if (
                            searched_cluster_id
                            and sim >= min(CONFIG.CONFIRMATION_MIN_SCORE, CONFIG.CLUSTER_THRESHOLD)
                        ) else None

                        with self._tracks_lock:
                            track.confirmation_buffer.append(val_to_buffer)
                            if len(track.confirmation_buffer) > CONFIG.CONFIRMATION_FRAMES:
                                track.confirmation_buffer.pop(0)

                            # Majority vote
                            votes = {}
                            for cid in track.confirmation_buffer:
                                votes[cid] = votes.get(cid, 0) + 1

                            majority_cid = None
                            required_majority = (CONFIG.CONFIRMATION_FRAMES // 2) + 1
                            for cid, count in votes.items():
                                if count >= required_majority:
                                    majority_cid = cid
                                    break

                            if majority_cid is not None:
                                cluster_id = majority_cid
                                # Confirming match, check if we should lock it
                                if sim >= max(CONFIG.RECOGNITION_LOCK_MIN_SCORE, CONFIG.CLUSTER_THRESHOLD):
                                    track.locked_cluster_id = cluster_id
                                    track.lock_expires_at = now_ts + CONFIG.RECOGNITION_LOCK_SECONDS
                                    track.locked_sim = sim

                    # Feature 13: Confidence Stabilization
                    stabilized_sim = sim
                    if CONFIG.ENABLE_CONFIDENCE_STABILIZATION:
                        with self._tracks_lock:
                            track.confidence_history.append(sim)
                            if len(track.confidence_history) > CONFIG.STABILIZATION_HISTORY_SIZE:
                                track.confidence_history.pop(0)
                            stabilized_sim = float(np.mean(track.confidence_history))

                    # If we don't have a confirmed match
                    if not cluster_id:
                        # Fallback: reuse track-specific unconfirmed cluster
                        with self._tracks_lock:
                            existing_unconfirmed = track.unconfirmed_cluster_id

                        if existing_unconfirmed:
                            cluster_id = existing_unconfirmed
                            sim = max(sim, 0.5)
                        else:
                            # Run the normal pipeline to match/create cluster ONLY if good quality
                            if not is_good_quality:
                                cluster_id = None
                            else:
                                # Good quality and not confirmed/no unconfirmed cluster exists yet
                                if sim >= STRONG_GREY_MIN:
                                    # ── Strong grey zone (0.45 – 0.54) ───────────────────
                                    _, candidate_id, _ = vector_store.search(emb, WEAK_GREY_MIN)

                                    if candidate_id:
                                        # Create a provisional new cluster for this face
                                        cluster_id = create_cluster()
                                        new_sig_id = str(uuid.uuid4())
                                        h, w = frame.shape[:2]
                                        crop = frame[max(0, y1-20):min(h, y2+20), max(0, x1-20):min(w, x2+20)]
                                        if not save_signature_sample(
                                            new_sig_id, cluster_id, emb, quality_score, crop
                                        ):
                                            raise RuntimeError("Could not persist provisional face signature")

                                        try:
                                            vote = upsert_merge_vote(cluster_id, candidate_id, sim)
                                            if vote['hit_count'] >= STRONG_GREY_HITS:
                                                print(f"[strong-grey] auto-merging {cluster_id[:8]}… → {candidate_id[:8]}… "
                                                      f"({vote['hit_count']} hits, best={vote['best_score']:.3f})")
                                                sig_ids = vector_store.get_signatures_for_cluster(cluster_id)
                                                if not vector_store.update_cluster_for_signatures(sig_ids, candidate_id):
                                                    raise RuntimeError("Could not persist strong-grey embedding reassignment")
                                                vector_store.rebuild_faiss()
                                                cur.execute(
                                                    "UPDATE detections SET cluster_id = %s WHERE cluster_id = %s",
                                                    (candidate_id, cluster_id)
                                                )
                                                cur.execute("DELETE FROM clusters WHERE id = %s", (cluster_id,))
                                                delete_merge_vote(cluster_id, candidate_id)
                                                delete_duplicate_flags_for_cluster(cluster_id)
                                                self.invalidate_cluster_cache()
                                                cluster_id = candidate_id
                                        except Exception as e:
                                            print(f"[strong-grey] vote error: {e}")
                                    else:
                                        cluster_id = create_cluster()
                                        new_sig_id = str(uuid.uuid4())
                                        h, w = frame.shape[:2]
                                        crop = frame[max(0, y1-20):min(h, y2+20), max(0, x1-20):min(w, x2+20)]
                                        if not save_signature_sample(
                                            new_sig_id, cluster_id, emb, quality_score, crop
                                        ):
                                            raise RuntimeError("Could not persist face signature")
                                        sim = 1.0

                                elif sim >= WEAK_GREY_MIN:
                                    # ── Weak grey zone (0.30 – 0.44) ─────────────────────
                                    _, candidate_id, _ = vector_store.search(emb, WEAK_GREY_MIN)

                                    cluster_id = create_cluster()
                                    new_sig_id = str(uuid.uuid4())
                                    h, w = frame.shape[:2]
                                    crop = frame[max(0, y1-20):min(h, y2+20), max(0, x1-20):min(w, x2+20)]
                                    if not save_signature_sample(
                                        new_sig_id, cluster_id, emb, quality_score, crop
                                    ):
                                        raise RuntimeError("Could not persist weak-grey face signature")

                                    if candidate_id and candidate_id != cluster_id:
                                        try:
                                            upsert_duplicate_flag(cluster_id, candidate_id, sim)
                                        except Exception as e:
                                            print(f"[weak-grey] flag error: {e}")
                                    sim = 1.0

                                else:
                                    # ── Different person (sim < 0.30) ─────────────────────
                                    cluster_id = create_cluster()
                                    new_sig_id = str(uuid.uuid4())
                                    h, w = frame.shape[:2]
                                    crop = frame[max(0, y1-20):min(h, y2+20), max(0, x1-20):min(w, x2+20)]
                                    if not save_signature_sample(
                                        new_sig_id, cluster_id, emb, quality_score, crop
                                    ):
                                        raise RuntimeError("Could not persist face signature")
                                    sim = 1.0

                                if cluster_id:
                                    with self._tracks_lock:
                                        track.unconfirmed_cluster_id = cluster_id

                    # If we have a valid cluster_id at this stage
                    if cluster_id:
                        # 5. Best Face Selection (Update 4)
                        if is_good_quality:
                            update_best_face_sample(cluster_id, emb, quality_score, frame, bbox)

                        # Cached cluster lookup for overlay info
                        name, is_confirmed = self._get_cluster_info(cur, cluster_id)
                        display_name = name if is_confirmed else "Unknown"

                        cx = int((x1 + x2) / 2)
                        cy = int((y1 + y2) / 2)
                        with self._tracks_lock:
                            track.last_center = (cx, cy)

                        # Cooldown check + async logging
                        if log and active_session:
                            now = time.time()
                            session_last_logged = self.last_logged.setdefault(active_session, {})
                            if now - session_last_logged.get(cluster_id, 0) > LOG_COOLDOWN_SECONDS:
                                metadata_dict = {
                                    "track_id": track.track_id,
                                }
                                metadata_str = json.dumps(metadata_dict)

                                detection_id_result = log_detection(
                                    active_session, cluster_id, sim, metadata=metadata_str
                                )
                                session_last_logged[cluster_id] = now

                                counters = self.session_frame_counters
                                counters[active_session] = counters.get(active_session, 0) + 1

                                if counters[active_session] % SNAPSHOT_EVERY_N_DETECTIONS == 0:
                                    frame_filename = f"detection_{uuid.uuid4().hex[:8]}.jpg"
                                    try:
                                        if save_face_image(frame_filename, frame):
                                            bbox_str = f"{x1},{y1},{x2},{y2}"
                                            self._enqueue_snapshot_job(
                                                detection_id_result, frame_filename, sim,
                                                bbox_str, active_session
                                            )
                                    except Exception:
                                        pass  # Don't break on frame save errors

                        display_name = name if is_confirmed else "Unknown"

                        label = f"{display_name} ({stabilized_sim * 100:.1f}%)"
                        draw_retro_face_overlay(frame, bbox, label, is_confirmed)
                    else:
                        # skipped due to quality, draw general unknown
                        label = "Unknown (low quality)" if not is_good_quality else "Unknown"
                        draw_retro_face_overlay(frame, bbox, label, False)

            conn.close()
        except Exception as err:
            print(f"process_frame DB/processing error: {err}")
            try:
                conn.close()
            except Exception:
                pass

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

        # Keep the session's updated_at fresh so it stays in the active list
        if session_id:
            self.tick_heartbeat(session_id)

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
