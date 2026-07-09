# Vision Monitor

Vision Monitor is a self-hosted LAN facial-recognition system with an admin web
console, an Electron user client, one FastAPI backend, MySQL persistence,
InsightFace recognition, and an in-memory FAISS search index.

## Architecture

```text
Admin browser ─────── REST + WebSockets ──┐
                                          │
Electron user client ─ REST + WebSockets ─┼─ FastAPI backend
                                          │    ├─ InsightFace
                                          │    ├─ FAISS cache
                                          │    ├─ MySQL
                                          │    └─ face-image storage
                                          │
Other LAN admin browsers ─────────────────┘
```

- `frontend/src/admin` contains admin-only pages and the admin application shell.
- `frontend/src/user` contains the Electron user shell and backend readiness gate.
- `frontend/src/shared` contains common API, camera, login, navigation, toast, and
  styling code.
- `electron` manages the desktop lifecycle, preload bridge, IPC, and the optional
  development backend process.
- `backend/face_monitor` contains the single API and recognition service used by
  both clients.
- MySQL is the persistent source of truth. FAISS is rebuilt from the MySQL
  `embeddings` table when the backend starts.
- ChromaDB is not used at runtime. The migration script exists only for old data.

Electron is a desktop shell; it does not contain a second recognition pipeline.
The binary JPEG WebSocket path remains shared with the browser-facing backend.

## Current Features

- Live browser-camera recognition with annotated admin broadcasts.
- One idle control WebSocket per logged-in user, enabling targeted remote camera
  start and stop.
- Headless frame capture when the camera is activated remotely.
- Per-user stream recording in the admin browser.
- Cluster thumbnails, sample inspection, rename/confirm, merge, bulk delete, and
  duplicate review.
- Session-grouped timeline, flat history, analytics heatmaps, and report export.
- Admin-managed user display names without changing login usernames.
- First-connection device fingerprint logging with best-effort LAN ARP lookup.
- Manual image intake through the same InsightFace/FAISS clustering path.

## Repository Layout

```text
.
├── backend/
│   ├── .env
│   ├── requirements.txt
│   ├── migrate_chroma_to_mysql.py
│   └── face_monitor/
│       ├── main.py
│       ├── config.py
│       ├── api/routes.py
│       ├── cv/insightface_backend.py
│       ├── monitor/camera.py
│       ├── storage/
│       │   ├── db.py
│       │   └── vector.py
│       └── utils/
│           ├── files.py
│           └── network.py
├── electron/
│   ├── main.js
│   ├── preload.js
│   ├── ipc/
│   └── services/
├── frontend/
│   ├── index.html
│   ├── user.html
│   ├── vite.config.js
│   └── src/
│       ├── admin/
│       ├── user/
│       └── shared/
├── data/
│   └── faces/
├── package.json
└── README.md
```

## Prerequisites

- Python 3.10 or later
- Node.js 18 or later
- MySQL 8.x or a compatible MySQL server
- A camera available to the user client
- Linux packages such as `python3-venv` and `libgl1` when required by OpenCV

Ubuntu/Debian example:

```bash
sudo apt-get update
sudo apt-get install -y python3-venv python3-full libgl1
```

## Backend Setup

```bash
cd backend
python3 -m venv venv
source venv/bin/activate
pip install -r requirements.txt
```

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

Run from the `backend` directory:

```bash
python -B -m face_monitor.main
```

Or use the root development script after installing Node dependencies:

```bash
npm run backend
```

The root script currently binds to `192.168.10.39:8000`. Change the script or use
Uvicorn directly if that address is not assigned to the backend machine.

The backend initializes the database schema at startup. The configured MySQL user
must be allowed to create the database, tables, columns, and indexes.

## Admin Web Client

From the project root:

```bash
npm install
npm run admin:frontend
```

Open `https://<admin-host>:5173/`. Vite uses a development certificate, so the
browser can show a certificate warning.

The development proxy target is currently `http://192.168.10.39:8000` in
`frontend/vite.config.js`. Change it to the backend host used on your LAN.

## Electron User Client

Development:

```bash
npm install
npm run user:dev
```

Production build and launch:

```bash
npm run electron
```

Package installers:

```bash
npm run dist:linux
npm run dist:windows
npm run dist:mac
```

The production Electron packages are intentionally client-only. They do not
contain Python, `backend/`, a virtual environment, InsightFace, FAISS, or model
files. A Vision Monitor backend must already be reachable on the configured LAN
URL. Development mode can still start the source-tree backend automatically.

Important Electron environment variables:

| Variable | Purpose |
|---|---|
| `VISION_MONITOR_BACKEND_HOST` | Uvicorn bind host and default client host |
| `VISION_MONITOR_BACKEND_PORT` | Uvicorn and client port |
| `VISION_MONITOR_BACKEND_URL` | Explicit HTTP API origin |
| `VISION_MONITOR_BACKEND_WS_URL` | Explicit WebSocket origin |
| `VISION_MONITOR_BACKEND_DIR` | Backend package directory |
| `VISION_MONITOR_BACKEND_CWD` | Backend process working directory |
| `VISION_MONITOR_EXTERNAL_BACKEND=1` | Force use of an existing backend |
| `VISION_MONITOR_EXTERNAL_BACKEND=0` | Force local backend startup when backend resources exist |
| `VISION_MONITOR_PYTHON` | Python executable used by Electron |
| `VISION_MONITOR_DATA_DIR` | Persistent runtime data directory |
| `ELECTRON_START_URL` | User-client development URL |

The preload bridge derives its API and WebSocket URLs from the same host/port
settings. A packaged build automatically selects external-backend mode when no
backend resource directory is bundled.

### Debian package size

`npm run dist:linux` builds only the user renderer and packages an allowlist:

- Electron main/preload/IPC/service JavaScript.
- `frontend/dist/user.html` and its generated user assets.
- The minimal package manifest.

It excludes backend sources, Python environments, all Node dependency trees,
frontend sources, admin renderer output, release history, caches, tests, logs,
archives, source maps, and documentation. Electron Builder keeps only the
`en-US` Chromium locale and uses maximum XZ compression.

For version `1.0.6`, this reduced the Debian artifact from `99,569,088` bytes
(`99.57 MB`) to `90,170,288` bytes (`90.17 MB`), a reduction of `9,398,800`
bytes or approximately `9.44%`. The remaining size is principally the Electron
and Chromium runtime.

## Runtime Face Images and Thumbnails

New images are written to:

```text
<VISION_MONITOR_DATA_DIR>/faces/
```

Without an override, source development uses:

```text
<project>/data/faces/
```

If a future custom build bundles a backend, Electron sets its runtime data root
under Electron's per-user application data directory. The following backend
overrides are also supported:

```env
FACE_MONITOR_DATA_DIR=/absolute/data/root
FACE_MONITOR_FACES_DIR=/absolute/faces/directory
```

Older versions wrote images relative to the process working directory, splitting
them between `data/faces` and `backend/data/faces`. The current `/faces/{filename}`
route searches the configured directory first and both legacy directories after
it. Existing thumbnails therefore remain readable without moving files. New
writes always use the configured primary directory, and delete operations remove
copies from every known location.

The cluster API returns:

- `signatures`: embedding IDs stored in MySQL.
- `thumbnail_candidates`: only filenames that currently resolve to an image.

The frontend tries candidates in order and falls back to a placeholder only after
every candidate fails.

## Login and Authorization

Development accounts:

| Client role | Login | Password |
|---|---|---|
| Admin | `admin@gmail.com` | `Test@123` |
| User | `user@gmail.com` | `Test@123` |
| User 1 | `user1@gmail.com` | `Test@123` |
| User 2 | `user2@gmail.com` | `Test@123` |
| User 3 | `user3@gmail.com` | `Test@123` |

The frontend persists separate admin and desktop user objects in `localStorage`.
Shared API requests add `X-Username`. Endpoints under `/api/admin` resolve that
username from MySQL and verify the current database role on every request.

The current password flow is development-only and is not a production
authentication system: credentials are defined by the application rather than
hashed/session-backed authentication. Deploy behind a trusted LAN boundary until
real authentication and transport security are added.

## Remote Camera Control

After user login, the user client opens `/api/ws/camera` even while the camera is
off. The backend stores that socket in a process-local `connected_clients` map.

1. Admin polls `/api/admin/connected_clients`.
2. Admin sends a start or stop request for one session.
3. The backend sends a JSON command on that user's socket.
4. The user client opens or releases `getUserMedia`, acknowledges the command,
   and continues using binary JPEG messages for frames.
5. Annotated frames continue to flow through `latest_frames` to
   `/api/ws/admin_monitor`.

Control JSON is additive. The recognition path still receives and returns binary
JPEG frames. The registry is intentionally in-memory and is cleared on backend
restart.

## Clustering

- InsightFace `buffalo_l` produces normalized 512-dimensional embeddings.
- FAISS `IndexFlatIP` performs cosine-similarity lookup.
- MySQL stores every embedding and cluster assignment.
- `CLUSTER_THRESHOLD` defaults to `0.55`.
- Recognition runs every third frame by default.
- Track locks and multi-frame confirmation reduce identity flicker.
- Strong-grey candidates accumulate merge votes.
- Weak-grey candidates produce admin-review duplicate flags.
- Successful merge/delete operations now verify embedding persistence before
  deleting source clusters or image files.

Face sample and embedding writes are paired: if the MySQL embedding write fails,
the newly written thumbnail is removed rather than left orphaned.

## Database Tables

| Table | Purpose |
|---|---|
| `users` | Login identity, role, and optional display name |
| `device_log` | Deduplicated browser/device fingerprints |
| `sessions` | Monitoring and manual-upload sessions |
| `session_details` | Live state, heartbeat, user, and source |
| `clusters` | Identity groups and confirmation state |
| `embeddings` | Persistent 512-float face vectors |
| `detections` | Cluster observations by session and timestamp |
| `detection_frames` | Saved detection image metadata |
| `merge_votes` | Strong-grey merge evidence |
| `duplicate_flags` | Weak-grey admin-review candidates |

## API Summary

Public/shared routes:

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/` | Backend availability |
| `GET` | `/api/health` | Model and monitor status |
| `POST` | `/api/login` | Development login |
| `GET` | `/api/users/me` | Refresh the signed-in user's display name |
| `POST` | `/api/device/fingerprint` | Fire-and-forget device log |
| `POST` | `/api/monitor/start` | Start a browser/backend session |
| `POST` | `/api/monitor/stop` | Stop one session or all sessions |
| `GET` | `/api/monitor/status` | Global or session status |
| `GET` | `/api/monitor/sessions` | Active live sessions |
| `GET` | `/api/frames` | Recent detection frames |
| `GET` | `/api/history` | Flat detection history |
| `GET` | `/api/sessions/history` | Grouped session history |
| `GET` | `/api/clusters` | Clusters, signatures, and thumbnails |
| `POST` | `/api/clusters/confirm` | Confirm/rename a cluster |
| `POST` | `/api/clusters/merge` | Merge clusters |
| `DELETE` | `/api/clusters/{id}` | Delete a cluster |
| `DELETE` | `/api/clusters/{id}/signatures` | Delete selected samples |
| `GET` | `/api/clusters/duplicates` | Pending duplicate flags |
| `POST` | `/api/clusters/duplicates/dismiss` | Dismiss a flag |
| `POST` | `/api/clusters/duplicates/merge` | Merge a flagged pair |
| `POST` | `/api/upload` | Process a still image |
| `GET` | `/api/video_feed` | Backend-camera MJPEG stream |
| `GET` | `/faces/{filename}` | Resolved current/legacy face image |
| `WS` | `/api/ws/camera` | User frames and camera commands |
| `WS` | `/api/ws/admin_monitor` | Admin annotated-frame broadcast |

Admin-authorized routes:

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/api/admin/users` | Safe user list |
| `PUT` | `/api/admin/users/{id}/display_name` | Set/clear display name |
| `GET` | `/api/admin/device_log` | Device history |
| `GET` | `/api/admin/connected_clients` | Connected/streaming users |
| `POST` | `/api/admin/camera/{session_id}/start` | Start one camera |
| `POST` | `/api/admin/camera/{session_id}/stop` | Stop one camera |

## Scripts and Verification

| Command | Purpose |
|---|---|
| `npm run admin:frontend` | Admin Vite server |
| `npm run user:frontend` | User Vite server |
| `npm run backend` | Development Uvicorn server |
| `npm run admin:dev` | Admin frontend + backend |
| `npm run user:dev` | User frontend + backend + Electron |
| `npm run build:admin` | Production frontend build |
| `npm run build:user` | Production frontend build |
| `npm --prefix frontend run lint` | Frontend lint |

Backend syntax check:

```bash
backend/venv/bin/python -m compileall -q backend/face_monitor
```

## Legacy ChromaDB Migration

Only run this when migrating an old installation:

```bash
cd backend
source venv/bin/activate
python migrate_chroma_to_mysql.py
```

The runtime never reads ChromaDB. Verify the MySQL embedding count before deleting
legacy data.

## Troubleshooting

### Clusters appear but thumbnails are missing

1. Request `/api/clusters` and inspect `thumbnail_candidates`.
2. Request one returned filename at `/faces/<filename>`.
3. Check `VISION_MONITOR_DATA_DIR`, `data/faces`, and `backend/data/faces`.
4. Confirm the backend process can read legacy directories and write the primary
   runtime directory.
5. Do not delete MySQL embeddings when only repairing images.

### Admin APIs return 403

Confirm the admin is logged in, the frontend stored username is `admin`, and the
MySQL `users` row currently has role `admin`.

### Electron backend starts but the renderer cannot connect

Set `VISION_MONITOR_BACKEND_URL` and `VISION_MONITOR_BACKEND_WS_URL`, or make sure
the configured host and port are identical for the process and preload bridge.
The backend diagnostics panel includes Python, working directory, data directory,
arguments, and captured logs.

### Camera access fails

Browser clients need HTTPS or localhost. Electron grants camera/media permission
through its session permission handler. Also check operating-system camera
permissions and whether another process owns the device.

### Backend startup waits on MySQL

Verify `backend/.env`, host reachability, credentials, and schema permissions.
MySQL connection attempts use a five-second connection timeout.

## Known Deployment Boundaries

- The WebSocket registry and latest-frame store are in-memory and assume one
  backend process.
- Admin camera commands are not shared across multiple Uvicorn workers.
- Device MAC discovery only works when the client is visible in the backend
  machine's LAN ARP table.
- Development authentication must be replaced before exposure outside a trusted
  network.
