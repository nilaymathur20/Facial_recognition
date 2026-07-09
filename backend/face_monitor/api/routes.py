from fastapi import (
    APIRouter,
    UploadFile,
    File,
    WebSocket,
    WebSocketDisconnect,
    HTTPException,
    Depends,
    Header,
    Request,
)

from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel
from typing import List, Optional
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
    get_detections_for_session,
    get_pending_duplicate_flags,
    dismiss_duplicate_flag,
    delete_duplicate_flags_for_cluster,
    delete_merge_vote,
    get_cluster_image_candidates,
    get_all_users,
    set_display_name,
    get_display_name,
    compute_fingerprint_hash,
    log_device,
    get_device_log,
    end_session,
)

from face_monitor.storage.vector import vector_store
from face_monitor.cv.insightface_backend import detect_faces
from face_monitor.monitor.camera import (
    monitor_instance,
    get_latest_frame
)
from face_monitor.utils.network import get_mac_from_ip
from face_monitor.utils.files import delete_face_images, resolve_face_image, save_face_image

router = APIRouter()

# Open user sockets are deliberately process-local. They disappear together
# with their WebSocket connections whenever the backend restarts.
connected_clients: dict[str, WebSocket] = {}
connected_client_info: dict[str, dict] = {}
connected_client_locks: dict[str, asyncio.Lock] = {}


@router.get("/")
def index():
    return JSONResponse({"status": "Backend API is running", "message": "Frontend is now decoupled."})


@router.get("/faces/{filename}")
def face_image(filename: str):
    """Serve thumbnails from current storage or either legacy face directory."""
    path = resolve_face_image(filename)
    if not path:
        raise HTTPException(status_code=404, detail="Face image not found")
    return FileResponse(path, media_type="image/jpeg")


class StartMonitorRequest(BaseModel):
    username: Optional[str] = None
    role: Optional[str] = None
    session_id: Optional[str] = None


@router.post("/api/monitor/start")
def start_monitor(req: StartMonitorRequest = None):
    username = req.username if req else None
    role = req.role if req else None
    if username:
        session_id = monitor_instance.start_session(
            username=username,
            is_admin=(role == "admin"),
            session_id=req.session_id if req else None,
        )
    else:
        session_id = monitor_instance.start(username=username, is_admin=(role == "admin"))
    return {"status": "started", "session_id": session_id}


@router.get("/api/monitor/sessions")
def active_sessions():
    sessions = get_active_sessions()
    if not CONFIG.ENABLE_DISPLAY_NAMES:
        for session in sessions:
            session["display_name"] = session.get("user_id")
    return sessions


class StopMonitorRequest(BaseModel):
    session_id: Optional[str] = None


@router.post("/api/monitor/stop")
def stop_monitor(req: StopMonitorRequest = None):
    if req and req.session_id:
        monitor_instance.stop_session(req.session_id)
        latest_frames.pop(req.session_id, None)
    else:
        active = get_active_sessions()
        for session in active:
            sid = session.get("session_id")
            if sid:
                monitor_instance.stop_session(sid)
        latest_frames.clear()
        monitor_instance.stop()
    return {"status": "stopped", "stopped_sessions": len(active) if not (req and req.session_id) else 1}


@router.get("/api/monitor/status")
def monitor_status(session_id: str = None):
    active = get_active_sessions()
    if session_id:
        return {
            "running": any(s.get("session_id") == session_id for s in active),
            "session_id": session_id,
        }
    has_browser_sessions = len(active) > 0
    return {
        "running": monitor_instance.running or has_browser_sessions,
        "session_id": monitor_instance.session_id,
        "active_session_count": len(active),
    }


@router.get("/api/health")
def health():
    return {
        "status": "healthy",
        "monitor_running": monitor_instance.running,
        "model": getattr(CONFIG, "MODEL_NAME", "InsightFace"),
    }
 
@router.get("/api/frames")
def frames(limit: int = 50):
    return get_detection_frames(limit=limit)

class LoginRequest(BaseModel):
    username: str
    password: str


def _find_user_record(username: str) -> Optional[dict]:
    """Resolve canonical usernames and older email-style database rows."""
    candidates = [username]
    if username in {"admin", "user"}:
        candidates.append(f"{username}@gmail.com")
    for candidate in candidates:
        try:
            user = get_user(candidate)
        except Exception:
            user = None
        if user:
            return user
    return None


@router.post("/api/login")
def login(req: LoginRequest):
    aliases = {
        "admin@gmail.com": "admin",
        "user@gmail.com": "user",
        "admin": "admin",
        "user": "user",
        "user1": "user1",
        "user2": "user2",
        "user3": "user3",
    }
    username = aliases.get(req.username.strip().lower())
    if username and req.password == "Test@123":
        db_user = _find_user_record(username) or {}
        return {
            "success": True,
            "user": {
                "id": {"admin": "1", "user": "2"}.get(
                    username,
                    db_user.get("id") or username,
                ),
                "username": username,
                "display_name": (
                    db_user.get("display_name")
                    if CONFIG.ENABLE_DISPLAY_NAMES
                    else None
                ),
                "role": db_user.get("role") or ("admin" if username == "admin" else "user"),
            }
        }

    raise HTTPException(
        status_code=401,
        detail="Invalid username or password"
    )


def require_admin(x_username: str = Header(default="", alias="X-Username")) -> dict:
    """Resolve the caller from MySQL on every admin request."""
    user = _find_user_record(x_username.strip())
    if not user or user.get("role") != "admin":
        raise HTTPException(status_code=403, detail="Admin access required")
    return user


@router.get("/api/users/me")
def get_current_user(x_username: str = Header(default="", alias="X-Username")):
    user = _find_user_record(x_username.strip())
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    return {
        "id": user.get("id"),
        "username": x_username.strip(),
        "display_name": (
            user.get("display_name")
            if CONFIG.ENABLE_DISPLAY_NAMES
            else None
        ),
        "role": user.get("role"),
    }


class RenameUserRequest(BaseModel):
    user_id: str
    display_name: str


@router.get("/api/admin/users")
def list_users(current_user: dict = Depends(require_admin)):
    if not CONFIG.ENABLE_DISPLAY_NAMES:
        raise HTTPException(status_code=404, detail="Display names are disabled")
    return get_all_users()


@router.put("/api/admin/users/{user_id}/display_name")
def rename_user(
    user_id: str,
    req: RenameUserRequest,
    current_user: dict = Depends(require_admin),
):
    if not CONFIG.ENABLE_DISPLAY_NAMES:
        raise HTTPException(status_code=404, detail="Display names are disabled")
    if req.user_id != user_id:
        raise HTTPException(status_code=400, detail="User id does not match request path")
    name = req.display_name.strip()
    if len(name) > 80:
        raise HTTPException(status_code=400, detail="Display name must be 80 characters or fewer")
    if any(ord(char) < 32 or ord(char) == 127 for char in name):
        raise HTTPException(status_code=400, detail="Display name cannot contain control characters")
    normalized = name or None
    if not set_display_name(user_id, normalized):
        raise HTTPException(status_code=404, detail="User not found")
    monitor_instance.invalidate_display_name_cache(user_id)
    return {"status": "ok", "display_name": normalized}


class DeviceFingerprintRequest(BaseModel):
    screen_resolution: Optional[str] = None
    color_depth: Optional[int] = None
    timezone: Optional[str] = None
    language: Optional[str] = None
    platform: Optional[str] = None
    user_agent: Optional[str] = None
    cpu_cores: Optional[int] = None
    memory_gb: Optional[float] = None
    canvas_fingerprint: Optional[str] = None
    webgl_renderer: Optional[str] = None
    touch_support: bool = False


@router.post("/api/device/fingerprint")
async def device_fingerprint(req: DeviceFingerprintRequest, request: Request):
    if not CONFIG.ENABLE_DEVICE_FINGERPRINTING:
        return {"logged": False}
    try:
        ip_address = request.client.host if request.client else ""
        user_agent = request.headers.get("user-agent", req.user_agent or "")
        fingerprint_hash = compute_fingerprint_hash(
            ip_address,
            req.canvas_fingerprint or "",
            user_agent,
        )
        device_data = {
            **req.model_dump(),
            "ip_address": ip_address,
            "mac_address": await asyncio.to_thread(get_mac_from_ip, ip_address),
            "user_agent": user_agent,
            "fingerprint_hash": fingerprint_hash,
        }
        result = await asyncio.to_thread(log_device, device_data)
        return {"logged": bool(result.get("is_new"))}
    except Exception as e:
        print(f"device_fingerprint error: {e}")
        return {"logged": False}


@router.get("/api/admin/device_log")
def get_device_log_endpoint(current_user: dict = Depends(require_admin)):
    if not CONFIG.ENABLE_DEVICE_FINGERPRINTING:
        return []
    return get_device_log()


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
                metadata = monitor_instance.get_latest_metadata(sid)
                payload = json.dumps({
                    "session_id": sid,
                    "username":   info["username"],
                    "frame":      f"data:image/jpeg;base64,{encoded}",
                    "timestamp":  info["timestamp"],
                    "metadata":   metadata
                })
                await websocket.send_text(payload)
                last_seq[sid] = info["seq"]
    except (WebSocketDisconnect, Exception):
        return


@router.websocket("/api/ws/camera")
async def websocket_camera(websocket: WebSocket):
    session_id = websocket.query_params.get("session_id") or str(id(websocket))
    username   = websocket.query_params.get("username") or "Unknown User"
    await websocket.accept()
    await websocket.send_json({"status": "ready", "session_id": session_id})
    seq = 0
    if CONFIG.ENABLE_REMOTE_CAMERA_CONTROL:
        connected_clients[session_id] = websocket
        connected_client_locks[session_id] = asyncio.Lock()
        connected_client_info[session_id] = {
            "username": username,
            "display_name": (
                monitor_instance.get_cached_display_name(username)
                if CONFIG.ENABLE_DISPLAY_NAMES
                else username
            ),
        }

    try:
        while True:
            message = await websocket.receive()
            if message["type"] == "websocket.disconnect":
                break

            data = message.get("bytes")
            if data is not None:
                if monitor_instance.is_session_stopped(session_id):
                    latest_frames.pop(session_id, None)
                    continue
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

                # Existing binary processing and backpressure ACK stay unchanged.
                send_lock = connected_client_locks.get(session_id)
                if send_lock:
                    async with send_lock:
                        await websocket.send_bytes(processed_data)
                else:
                    await websocket.send_bytes(processed_data)
                seq += 1
                display_name = (
                    monitor_instance.get_cached_display_name(username)
                    if CONFIG.ENABLE_DISPLAY_NAMES
                    else username
                )
                latest_frames[session_id] = {
                    "frame": processed_data,
                    "username": display_name,
                    "timestamp": datetime.now().strftime('%H:%M:%S'),
                    "seq": seq,
                }
                continue

            text = message.get("text")
            if text is not None:
                try:
                    command = json.loads(text).get("cmd")
                    if command == "camera_stopped":
                        latest_frames.pop(session_id, None)
                    elif command == "pong":
                        connected_client_info.setdefault(session_id, {})["last_pong"] = datetime.now()
                except Exception:
                    continue

    except WebSocketDisconnect:
        return
    except Exception as e:
        print(f"WebSocket /camera error: {e}")
    finally:
        latest_frames.pop(session_id, None)
        monitor_instance.stop_session(session_id)
        if connected_clients.get(session_id) is websocket:
            connected_clients.pop(session_id, None)
            connected_client_info.pop(session_id, None)
            connected_client_locks.pop(session_id, None)


async def _send_camera_command(session_id: str, command: str) -> dict:
    if not CONFIG.ENABLE_REMOTE_CAMERA_CONTROL:
        raise HTTPException(status_code=404, detail="Remote camera control is disabled")
    websocket = connected_clients.get(session_id)
    if not websocket:
        raise HTTPException(status_code=404, detail="Session not connected")
    try:
        lock = connected_client_locks.get(session_id)
        if lock:
            async with lock:
                await websocket.send_json({"cmd": command})
        else:
            await websocket.send_json({"cmd": command})
        return {"status": "command_sent", "session_id": session_id}
    except Exception as e:
        if connected_clients.get(session_id) is websocket:
            connected_clients.pop(session_id, None)
            connected_client_info.pop(session_id, None)
            connected_client_locks.pop(session_id, None)
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/api/admin/camera/{session_id}/start")
async def remote_start_camera(
    session_id: str,
    current_user: dict = Depends(require_admin),
):
    return await _send_camera_command(session_id, "start_camera")


@router.post("/api/admin/camera/{session_id}/stop")
async def remote_stop_camera(
    session_id: str,
    current_user: dict = Depends(require_admin),
):
    return await _send_camera_command(session_id, "stop_camera")


@router.get("/api/admin/connected_clients")
def list_connected_clients(current_user: dict = Depends(require_admin)):
    if not CONFIG.ENABLE_REMOTE_CAMERA_CONTROL:
        return []
    return [
        {
            "session_id": session_id,
            "username": connected_client_info.get(session_id, {}).get("username", "unknown"),
            "display_name": (
                monitor_instance.get_cached_display_name(
                    connected_client_info.get(session_id, {}).get("username", "unknown")
                )
                if CONFIG.ENABLE_DISPLAY_NAMES
                else connected_client_info.get(session_id, {}).get("username", "unknown")
            ),
            "streaming": session_id in latest_frames,
        }
        for session_id in list(connected_clients)
    ]


# ─── NEW: Session-grouped history endpoint ─────────────────────────────────────

@router.get("/api/sessions/history")
def get_sessions_history():
    """
    Returns all sessions with their start/end times and detection counts,
    so the frontend can display them as separate timeline blocks.
    """
    try:
        sessions = get_all_sessions(limit=5000)
        result = []
        for s in sessions:
            start = s['start_time']
            end = s['end_time']
            detections = get_detections_for_session(s['id'], limit=5000)
            result.append({
                'id': s['id'],
                'device_id': s['device_id'],
                'user_id': s.get('user_id'),
                'display_name': (
                    (s.get('display_name') or s.get('user_id'))
                    if CONFIG.ENABLE_DISPLAY_NAMES
                    else s.get('user_id')
                ),
                'is_live': s.get('is_live', False),
                'start_time': start.strftime('%Y-%m-%dT%H:%M:%S') if hasattr(start, 'strftime') else str(start),
                'end_time': end.strftime('%Y-%m-%dT%H:%M:%S') if (end and hasattr(end, 'strftime')) else (str(end) if end else None),
                'detection_count': len(detections),
                'duration_seconds': (
                    s.get('duration_seconds')
                    if s.get('duration_seconds') is not None
                    else (
                        (end - start).total_seconds()
                        if end and hasattr(start, 'strftime') and hasattr(end, 'strftime')
                        else None
                    )
                ),
                'detections': detections
            })
        return result
    except Exception as e:
        print(f"get_sessions_history error: {e}")
        return []


# ─── Legacy flat history endpoint (kept for backward compat) ────────────────────

@router.get("/api/history")
def get_history():
    conn = None
    try:
        conn = get_conn()
        with conn.cursor() as cur:
            cur.execute("""
                SELECT 
                    d.id, d.timestamp, d.score, d.session_id,
                    c.id       AS cluster_id,
                    c.name     AS cluster_name,
                    c.is_confirmed,
                    sd.user_id,
                    COALESCE(u.display_name, sd.user_id) AS display_name
                FROM detections d
                JOIN clusters c ON d.cluster_id = c.id
                LEFT JOIN session_details sd ON sd.session_id = d.session_id
                LEFT JOIN users u ON u.username = sd.user_id
                ORDER BY d.timestamp DESC
                LIMIT 5000
            """)
            rows = cur.fetchall()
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
                'user_id':      r.get('user_id'),
                'display_name': (
                    (r.get('display_name') or r.get('user_id'))
                    if CONFIG.ENABLE_DISPLAY_NAMES
                    else r.get('user_id')
                ),
            })
        return result
    except Exception as e:
        print(f"get_history error: {e}")
        return []
    finally:
        if conn:
            conn.close()


@router.get("/api/clusters")
def get_clusters():
    conn = None
    try:
        conn = get_conn()
        with conn.cursor() as cur:
            cur.execute("SELECT * FROM clusters ORDER BY created_at DESC")
            rows = cur.fetchall()
        clusters = []
        for c in rows:
            sig_ids = vector_store.get_signatures_for_cluster(c['id'])
            c['signatures'] = sig_ids
            c['thumbnail_candidates'] = get_cluster_image_candidates(c['id'])
            clusters.append(c)
        return clusters
    except Exception as error:
        print(f"get_clusters error: {error}")
        return []
    finally:
        if conn:
            conn.close()


class MergeRequest(BaseModel):
    source_cluster_ids: List[str]
    target_cluster_id: str


@router.post("/api/clusters/merge")
def merge_clusters(req: MergeRequest):
    source_ids = list(dict.fromkeys(
        source_id
        for source_id in req.source_cluster_ids
        if source_id != req.target_cluster_id
    ))
    if not source_ids:
        raise HTTPException(status_code=400, detail="No source clusters selected")
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT id FROM clusters WHERE id = %s", (req.target_cluster_id,))
            if not cur.fetchone():
                raise HTTPException(status_code=404, detail="Target cluster not found")
            for source_id in source_ids:
                cur.execute("SELECT id FROM clusters WHERE id = %s", (source_id,))
                if not cur.fetchone():
                    raise HTTPException(status_code=404, detail=f"Source cluster not found: {source_id}")
                sig_ids = vector_store.get_signatures_for_cluster(source_id)
                if not vector_store.update_cluster_for_signatures(sig_ids, req.target_cluster_id):
                    raise HTTPException(status_code=500, detail="Could not persist embedding reassignment")
                cur.execute(
                    "UPDATE detections SET cluster_id = %s WHERE cluster_id = %s",
                    (req.target_cluster_id, source_id),
                )
                cur.execute("DELETE FROM clusters WHERE id = %s", (source_id,))
                delete_duplicate_flags_for_cluster(source_id)
    finally:
        conn.close()
    monitor_instance.invalidate_cluster_cache()
    return {"status": "success"}


class ConfirmRequest(BaseModel):
    cluster_id: str
    name: str


@router.post("/api/clusters/confirm")
def confirm_cluster(req: ConfirmRequest):
    name = req.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="Cluster name cannot be empty")
    if len(name) > 80:
        raise HTTPException(status_code=400, detail="Cluster name must be 80 characters or fewer")
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT id FROM clusters WHERE id = %s", (req.cluster_id,))
            if not cur.fetchone():
                raise HTTPException(status_code=404, detail="Cluster not found")
            cur.execute(
                "UPDATE clusters SET name = %s, is_confirmed = 1 WHERE id = %s",
                (name, req.cluster_id)
            )
    finally:
        conn.close()
    monitor_instance.invalidate_cluster_cache(req.cluster_id)
    return {"status": "success"}


@router.delete("/api/clusters/{cluster_id}")
def delete_cluster(cluster_id: str):
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT id FROM clusters WHERE id = %s", (cluster_id,))
            if not cur.fetchone():
                raise HTTPException(status_code=404, detail="Cluster not found")
    finally:
        conn.close()

    sig_ids = vector_store.get_signatures_for_cluster(cluster_id)
    image_candidates = get_cluster_image_candidates(cluster_id, limit=10000)
    if not vector_store.delete_signatures(sig_ids):
        raise HTTPException(status_code=500, detail="Could not delete cluster embeddings")
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM detections WHERE cluster_id = %s", (cluster_id,))
            cur.execute("DELETE FROM clusters WHERE id = %s", (cluster_id,))
    finally:
        conn.close()
    for image in set([*sig_ids, *image_candidates]):
        delete_face_images(image)
    monitor_instance.invalidate_cluster_cache(cluster_id)
    delete_duplicate_flags_for_cluster(cluster_id)
    return {"status": "success"}


class DeleteSignaturesRequest(BaseModel):
    signature_ids: List[str]


@router.delete("/api/clusters/{cluster_id}/signatures")
def delete_cluster_signatures(cluster_id: str, req: DeleteSignaturesRequest):
    requested_ids = list(dict.fromkeys(req.signature_ids or []))
    if not requested_ids:
        raise HTTPException(status_code=400, detail="No signatures selected")

    cluster_sig_ids = set(vector_store.get_signatures_for_cluster(cluster_id))
    sig_ids = [sig_id for sig_id in requested_ids if sig_id in cluster_sig_ids]
    if not sig_ids:
        raise HTTPException(status_code=404, detail="Selected samples were not found in this cluster")

    if not vector_store.delete_signatures(sig_ids):
        raise HTTPException(status_code=500, detail="Could not delete selected embeddings")
    for sig_id in sig_ids:
        delete_face_images(sig_id)
    monitor_instance.invalidate_cluster_cache(cluster_id)
    return {"status": "success", "deleted": len(sig_ids)}


@router.get("/api/clusters/duplicates")
def get_duplicate_flags():
    """Returns all pending weak-grey duplicate flags for admin review."""
    return get_pending_duplicate_flags()


class DismissFlagRequest(BaseModel):
    flag_id: str

@router.post("/api/clusters/duplicates/dismiss")
def dismiss_flag(req: DismissFlagRequest):
    """Admin dismisses a weak-grey flag — the two clusters are different people."""
    dismiss_duplicate_flag(req.flag_id)
    return {"status": "dismissed"}


@router.post("/api/clusters/duplicates/merge")
def merge_duplicate_flag(req: DismissFlagRequest):
    """Admin confirms a weak-grey flag — merge cluster_b into cluster_a."""
    flags = get_pending_duplicate_flags()
    flag  = next((f for f in flags if f['id'] == req.flag_id), None)
    if not flag:
        raise HTTPException(status_code=404, detail="Flag not found")

    source = flag['cluster_id_b']
    target = flag['cluster_id_a']

    conn = get_conn()
    try:
        with conn.cursor() as cur:
            sig_ids = vector_store.get_signatures_for_cluster(source)
            if not vector_store.update_cluster_for_signatures(sig_ids, target):
                raise HTTPException(status_code=500, detail="Could not persist embedding reassignment")
            vector_store.rebuild_faiss()
            cur.execute("UPDATE detections SET cluster_id = %s WHERE cluster_id = %s", (target, source))
            cur.execute("DELETE FROM clusters WHERE id = %s", (source,))
    finally:
        conn.close()

    delete_duplicate_flags_for_cluster(source)
    monitor_instance.invalidate_cluster_cache()
    return {"status": "merged", "target": target}


@router.post("/api/upload")
async def upload_image(file: UploadFile = File(...)):
    """Handles manual photo uploads through the UI, mimicking a camera detection."""
    contents = await file.read()
    nparr = np.frombuffer(contents, np.uint8)
    frame = cv2.imdecode(nparr, cv2.IMREAD_COLOR)
    if frame is None:
        return {"error": "Invalid image format"}

    faces = await asyncio.to_thread(detect_faces, frame)
    if not faces:
        return {"error": "No faces detected in the image"}

    session_id = start_session("manual_upload_session")
    added_count = 0
    try:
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
                if not save_face_image(new_sig_id, crop):
                    raise HTTPException(status_code=500, detail="Could not save face thumbnail")
                if not vector_store.add_signature(new_sig_id, cluster_id, emb):
                    delete_face_images(new_sig_id)
                    raise HTTPException(status_code=500, detail="Could not save face embedding")
                sim = 1.0
            log_detection(session_id, cluster_id, sim)
            added_count += 1
    finally:
        end_session(session_id)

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
