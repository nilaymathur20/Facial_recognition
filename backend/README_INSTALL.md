# Vision Monitor Backend Installation

The backend is one FastAPI service shared by the admin web console and Electron
user client. It owns REST/WebSocket protocols, InsightFace processing, FAISS,
MySQL persistence, session tracking, device logging, and face-image storage.

## 1. System Packages

Ubuntu/Debian:

```bash
sudo apt-get update
sudo apt-get install -y python3-venv python3-full libgl1
```

MySQL must be reachable from the backend machine.

## 2. Virtual Environment

From `backend/`:

```bash
python3 -m venv venv
source venv/bin/activate
pip install -r requirements.txt
```

Always run backend commands with this virtual environment active, or call
`venv/bin/python` explicitly.

## 3. Configuration

Create `backend/.env`:

```env
MYSQL_HOST=127.0.0.1
MYSQL_USER=vision_monitor
MYSQL_PASSWORD=change-me
MYSQL_DB=face_monitor

ENABLE_DISPLAY_NAMES=true
ENABLE_DEVICE_FINGERPRINTING=true
ENABLE_REMOTE_CAMERA_CONTROL=true
```

Optional storage overrides:

```env
VISION_MONITOR_DATA_DIR=/absolute/runtime/data
FACE_MONITOR_DATA_DIR=/absolute/runtime/data
FACE_MONITOR_FACES_DIR=/absolute/runtime/data/faces
FACE_MONITOR_CHROMA_DIR=/absolute/legacy/chroma
```

`VISION_MONITOR_DATA_DIR` takes precedence over `FACE_MONITOR_DATA_DIR`.
`FACE_MONITOR_FACES_DIR` overrides only the face-image directory.

## 4. Start

From `backend/`:

```bash
python -B -m face_monitor.main
```

For LAN access with Uvicorn:

```bash
python -m uvicorn face_monitor.main:app --host 0.0.0.0 --port 8000
```

Open `http://127.0.0.1:8000/api/health` to verify the process.

## Startup Behavior

At startup the service:

1. Creates the configured MySQL database when permitted.
2. Creates or upgrades required tables.
3. Seeds development users with `INSERT IGNORE`.
4. Cleans stale sessions.
5. Loads MySQL embeddings and rebuilds the in-memory FAISS index.
6. Creates the primary face-image directory.

MySQL connection attempts use a five-second connect timeout.

## Face-Image Storage

New images are always written to the absolute `CONFIG.FACES_DIR`.

The `/faces/{filename}` route searches:

1. The configured primary directory.
2. `<project>/data/faces`.
3. `<project>/backend/data/faces`.

This fallback repairs installations affected by the old working-directory-relative
path. Delete operations remove all copies from known roots.

Do not mount a second static `/faces` route; `api/routes.py` performs safe basename
normalization and legacy resolution.

## Recognition Persistence

- MySQL stores embeddings and cluster assignments.
- FAISS is a rebuildable in-memory cache.
- Thumbnail writes are paired with embedding writes.
- Merge and delete operations stop when embedding persistence fails.
- ChromaDB is not read by the runtime.

Legacy migration:

```bash
source venv/bin/activate
python migrate_chroma_to_mysql.py
```

Run this only for an old ChromaDB installation and verify MySQL before removing
legacy files.

## Verification

Syntax:

```bash
venv/bin/python -m compileall -q face_monitor
```

Storage resolution:

```bash
venv/bin/python -c "from face_monitor.config import CONFIG; from face_monitor.utils.files import face_directories; print(CONFIG.FACES_DIR); print(*face_directories(), sep='\n')"
```

## Troubleshooting

### Backend reports a MySQL warning

Check host reachability, credentials, database permissions, and whether the
configured account may create/alter tables.

### InsightFace fails on first use

Confirm `insightface`, `onnxruntime`, OpenCV, and FAISS installed successfully.
The `buffalo_l` model can require an initial download and preparation.

### Existing clusters have no thumbnails

Check both `data/faces` and `backend/data/faces`. The current resolver supports
both. Then compare `/api/clusters` `signatures`/`thumbnail_candidates` with files
on disk.

### Electron and backend use different URLs

Set `VISION_MONITOR_BACKEND_URL` and `VISION_MONITOR_BACKEND_WS_URL`, or ensure
`VISION_MONITOR_BACKEND_HOST` and `VISION_MONITOR_BACKEND_PORT` are shared by the
backend service and preload bridge.
