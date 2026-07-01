from fastapi import (
    APIRouter,
    UploadFile,
    File,
    WebSocket,
    WebSocketDisconnect,
    HTTPException
)

from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel
from typing import List
import os
import cv2
import numpy as np
import uuid
import asyncio
import json
import base64
from datetime import datetime

from face_monitor.config import CONFIG
from face_monitor.storage.db import (
    get_conn,
    create_cluster,
    log_detection,
    start_session,
    get_user,
    get_active_sessions,
    get_detection_frames,
    get_all_sessions,
    get_detections_for_session
)

from face_monitor.storage.vector import vector_store
from face_monitor.cv.insightface_backend import detect_faces
from face_monitor.monitor.camera import (
    monitor_instance,
    get_latest_frame
)

router = APIRouter()


@router.get("/")
def index():
    return JSONResponse({"status": "Backend API is running", "message": "Frontend is now decoupled."})


class StartMonitorRequest(BaseModel):
    username: str = None
    role: str = None


@router.post("/api/monitor/start")
def start_monitor(req: StartMonitorRequest = None):
    username = req.username if req else None
    role = req.role if req else None
    session_id = monitor_instance.start(username=username, is_admin=(role == "admin"))
    return {"status": "started", "session_id": session_id}


@router.get("/api/monitor/sessions")
def active_sessions():
    return get_active_sessions()


@router.post("/api/monitor/stop")
def stop_monitor():
    monitor_instance.stop()
    return {"status": "stopped"}


@router.get("/api/monitor/status")
def monitor_status():
    return {"running": monitor_instance.running, "session_id": monitor_instance.session_id}


class LoginRequest(BaseModel):
    username: str
    password: str


@router.post("/api/login")
def login(req: LoginRequest):
    print("Username received:", repr(req.username))
    print("Password received:", repr(req.password))

    # Hardcoded admin
    if req.username == "admin@gmail.com" and req.password == "Test@123":
        return {
            "success": True,
            "user": {
                "id": "1",
                "username": "admin",
                "role": "admin"
            }
        }

    # Hardcoded user
    if req.username == "user@gmail.com" and req.password == "Test@123":
        return {
            "success": True,
            "user": {
                "id": "2",
                "username": "user",
                "role": "user"
            }
        }

    raise HTTPException(
        status_code=401,
        detail="Invalid username or password"
    )


# ─── Shared frame store (pull-based, no concurrent-write conflicts) ────────────
# Camera WS writes here. Admin WS reads from here in its own independent loop.
# Structure: { session_id: { "frame": bytes, "username": str, "timestamp": str, "seq": int } }
latest_frames: dict = {}


@router.websocket("/api/ws/admin_monitor")
async def websocket_admin_monitor(websocket: WebSocket):
    """Admin pull loop — reads latest_frames every 40 ms and sends new frames to client."""
    filter_sid = websocket.query_params.get("session_id", "")  # optional filter
    await websocket.accept()
    last_seq: dict = {}  # session_id -> last seq sent to this admin client
    try:
        while True:
            await asyncio.sleep(0.04)  # ~25 fps poll
            if not latest_frames:
                continue
            for sid, info in list(latest_frames.items()):
                if filter_sid and sid != filter_sid:
                    continue
                if last_seq.get(sid) == info["seq"]:
                    continue
                encoded = base64.b64encode(info["frame"]).decode()
                payload = json.dumps({
                    "session_id": sid,
                    "username":   info["username"],
                    "frame":      f"data:image/jpeg;base64,{encoded}",
                    "timestamp":  info["timestamp"]
                })
                await websocket.send_text(payload)
                last_seq[sid] = info["seq"]
    except (WebSocketDisconnect, Exception):
        pass


@router.websocket("/api/ws/camera")
async def websocket_camera(websocket: WebSocket):
    session_id = websocket.query_params.get("session_id") or str(id(websocket))
    username   = websocket.query_params.get("username") or "Unknown User"
    await websocket.accept()
    await websocket.send_json({"status": "ready"})
    seq = 0

    try:
        while True:
            data = await websocket.receive_bytes()

            try:
                loop = asyncio.get_event_loop()
                processed_data = await loop.run_in_executor(
                    None,
                    monitor_instance.process_client_frame,
                    data,
                    session_id
                )
            except Exception as frame_err:
                print(f"WebSocket /camera frame error (skipping frame): {frame_err}")
                continue

            # Echo processed frame back to the user immediately
            await websocket.send_bytes(processed_data)

            # Write to shared store — admin poll loops will pick it up independently
            seq += 1
            latest_frames[session_id] = {
                "frame":     processed_data,
                "username":  username,
                "timestamp": datetime.now().strftime('%H:%M:%S'),
                "seq":       seq
            }

    except WebSocketDisconnect:
        latest_frames.pop(session_id, None)
    except Exception as e:
        print(f"WebSocket /camera error: {e}")
        latest_frames.pop(session_id, None)


# ─── NEW: Session-grouped history endpoint ─────────────────────────────────────

@router.get("/api/sessions/history")
def get_sessions_history():
    """
    Returns all sessions with their start/end times and detection counts,
    so the frontend can display them as separate timeline blocks.
    """
    try:
        sessions = get_all_sessions(limit=50)
        result = []
        for s in sessions:
            start = s['start_time']
            end = s['end_time']
            result.append({
                'id': s['id'],
                'device_id': s['device_id'],
                'start_time': start.strftime('%Y-%m-%dT%H:%M:%S') if hasattr(start, 'strftime') else str(start),
                'end_time': end.strftime('%Y-%m-%dT%H:%M:%S') if (end and hasattr(end, 'strftime')) else (str(end) if end else None),
                'detection_count': s['detection_count'],
                'duration_seconds': (
                    (end - start).total_seconds()
                    if end and hasattr(start, 'strftime') and hasattr(end, 'strftime')
                    else None
                ),
                'detections': get_detections_for_session(s['id'], limit=500)
            })
        return result
    except Exception as e:
        print(f"get_sessions_history error: {e}")
        return []


# ─── Legacy flat history endpoint (kept for backward compat) ────────────────────

@router.get("/api/history")
def get_history():
    try:
        conn = get_conn()
        with conn.cursor() as cur:
            cur.execute("""
                SELECT 
                    d.id, d.timestamp, d.score, d.session_id,
                    c.id       AS cluster_id,
                    c.name     AS cluster_name,
                    c.is_confirmed
                FROM detections d
                JOIN clusters c ON d.cluster_id = c.id
                ORDER BY d.timestamp DESC
                LIMIT 500
            """)
            rows = cur.fetchall()
        conn.close()

        result = []
        for r in rows:
            ts = r['timestamp']
            result.append({
                'id':           r['id'],
                'timestamp':    ts.strftime('%Y-%m-%dT%H:%M:%S') if hasattr(ts, 'strftime') else str(ts),
                'score':        float(r['score']),
                'session_id':   r['session_id'],
                'cluster_id':   r['cluster_id'],
                'cluster_name': r['cluster_name'],
                'is_confirmed': bool(r['is_confirmed']),
            })
        return result
    except Exception as e:
        print(f"get_history error: {e}")
        return []


@router.get("/api/clusters")
def get_clusters():
    try:
        conn = get_conn()
        with conn.cursor() as cur:
            cur.execute("SELECT * FROM clusters ORDER BY created_at DESC")
            rows = cur.fetchall()
        clusters = []
        for c in rows:
            sig_ids = vector_store.get_signatures_for_cluster(c['id'])
            c['signatures'] = sig_ids
            clusters.append(c)
        conn.close()
        return clusters
    except Exception:
        return []


class MergeRequest(BaseModel):
    source_cluster_ids: List[str]
    target_cluster_id: str


@router.post("/api/clusters/merge")
def merge_clusters(req: MergeRequest):
    conn = get_conn()
    with conn.cursor() as cur:
        for sid in req.source_cluster_ids:
            if sid == req.target_cluster_id:
                continue
            sig_ids = vector_store.get_signatures_for_cluster(sid)
            vector_store.update_cluster_for_signatures(sig_ids, req.target_cluster_id)
            cur.execute("UPDATE detections SET cluster_id = %s WHERE cluster_id = %s", (req.target_cluster_id, sid))
            cur.execute("DELETE FROM clusters WHERE id = %s", (sid,))
    conn.close()
    monitor_instance.invalidate_cluster_cache()
    return {"status": "success"}


class ConfirmRequest(BaseModel):
    cluster_id: str
    name: str


@router.post("/api/clusters/confirm")
def confirm_cluster(req: ConfirmRequest):
    conn = get_conn()
    with conn.cursor() as cur:
        cur.execute(
            "UPDATE clusters SET name = %s, is_confirmed = 1 WHERE id = %s",
            (req.name, req.cluster_id)
        )
    conn.close()
    monitor_instance.invalidate_cluster_cache(req.cluster_id)
    return {"status": "success"}


@router.delete("/api/clusters/{cluster_id}")
def delete_cluster(cluster_id: str):
    sig_ids = vector_store.get_signatures_for_cluster(cluster_id)
    for sid in sig_ids:
        path = os.path.join(CONFIG.FACES_DIR, f"{sid}.jpg")
        if os.path.exists(path):
            os.remove(path)
    vector_store.delete_signatures(sig_ids)
    conn = get_conn()
    with conn.cursor() as cur:
        cur.execute("DELETE FROM detections WHERE cluster_id = %s", (cluster_id,))
        cur.execute("DELETE FROM clusters WHERE id = %s", (cluster_id,))
    conn.close()
    monitor_instance.invalidate_cluster_cache(cluster_id)
    return {"status": "success"}


@router.post("/api/upload")
async def upload_image(file: UploadFile = File(...)):
    """Handles manual photo uploads through the UI, mimicking a camera detection."""
    contents = await file.read()
    nparr = np.frombuffer(contents, np.uint8)
    frame = cv2.imdecode(nparr, cv2.IMREAD_COLOR)
    if frame is None:
        return {"error": "Invalid image format"}

    faces = detect_faces(frame)
    if not faces:
        return {"error": "No faces detected in the image"}

    session_id = start_session("manual_upload_session")
    added_count = 0
    conn = get_conn()
    with conn.cursor() as cur:
        for face in faces:
            emb = face["embedding"]
            bbox = face["bbox"]
            sig_id, cluster_id, sim = vector_store.search(emb, CONFIG.CLUSTER_THRESHOLD)
            if not cluster_id:
                cluster_id = create_cluster()
                new_sig_id = str(uuid.uuid4())
                x1, y1, x2, y2 = bbox
                h, w = frame.shape[:2]
                crop = frame[max(0, y1-20):min(h, y2+20), max(0, x1-20):min(w, x2+20)]
                if crop.size > 0:
                    cv2.imwrite(os.path.join(CONFIG.FACES_DIR, f"{new_sig_id}.jpg"), crop)
                vector_store.add_signature(new_sig_id, cluster_id, emb)
                sim = 1.0
            log_detection(session_id, cluster_id, sim)
            added_count += 1
    conn.close()

    return {"status": "success", "faces_processed": added_count}


# Video Streaming Generator
async def generate_mjpeg():
    while True:
        frame = get_latest_frame()
        if frame is not None:
            yield (b'--frame\r\n'
                   b'Content-Type: image/jpeg\r\n\r\n' + frame + b'\r\n')
        await asyncio.sleep(0.033)  # Cap at ~30 FPS


@router.get("/api/video_feed")
async def video_feed():
    """Live HTTP MJPEG video stream for the frontend dashboard"""
    return StreamingResponse(generate_mjpeg(), media_type="multipart/x-mixed-replace; boundary=frame")