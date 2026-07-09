# Vision Monitor Frontend

The frontend is one React + Vite codebase with two entry points:

- `index.html` → admin web console
- `user.html` → user client rendered inside Electron

Both entry points reuse the API client, login screen, camera monitor, navigation,
toasts, and styles under `src/shared`.

## Structure

```text
src/
├── admin/
│   ├── AdminApp.jsx
│   └── pages/
│       ├── AnalyticsPage.jsx
│       ├── ClusterWorkspace.jsx
│       ├── ExportReport.jsx
│       ├── HistoryPage.jsx
│       ├── SystemSettings.jsx
│       └── UploadPage.jsx
├── user/
│   ├── UserApp.jsx
│   ├── DesktopBackendGate.jsx
│   └── main.jsx
├── shared/
│   ├── api/client.js
│   ├── components/
│   ├── pages/
│   │   ├── LiveMonitor.jsx
│   │   └── LoginPage.jsx
│   ├── services/auth.js
│   └── styles/index.css
├── main.jsx
├── api.js
└── index.css
```

`src/api.js` is a compatibility barrel. New shared calls belong in
`src/shared/api/client.js`.

## Development

```bash
npm install
npm run dev:admin
```

The user Vite entry can be started with:

```bash
npm run dev:user
```

Both commands use Vite's multi-entry configuration. The root project scripts
normally coordinate Vite, FastAPI, and Electron.

The development server uses HTTPS and proxies `/api`, `/faces`, and WebSocket
upgrades to the backend configured in `vite.config.js`.

## Builds

```bash
npm run build:admin
npm run build:user
npm run lint
```

The Vite build emits both `dist/index.html` and `dist/user.html`; Electron loads
the latter when using the generic `npm run build`. Targeted production scripts
emit only their own entry point: `build:admin` builds the admin console and
`build:user` builds the Electron renderer without the admin bundle.

## Shared API Behavior

`src/shared/api/client.js`:

- Selects relative URLs for browser/Vite use.
- Selects explicit HTTP and WebSocket origins for packaged `file://` Electron.
- Adds `X-Username` from the current admin or desktop user to shared REST calls.
- Converts non-2xx JSON responses into JavaScript errors.
- Leaves login and pre-login device fingerprinting unauthenticated.
- Builds `/faces/{filename}` URLs for thumbnails.

Environment build overrides:

```env
VITE_API_BASE_URL=http://backend-host:8000
VITE_WS_BASE_URL=ws://backend-host:8000
```

Packaged Electron receives `backendUrl` and `backendWsUrl` from `preload.js`.

## Admin Application

The admin shell provides:

| Tab | Purpose |
|---|---|
| Cameras | Connected users, targeted camera control, camera wall, recording |
| People | Cluster thumbnails, samples, confirmation, merge/delete, duplicate review |
| Intake | Still-image recognition and clustering |
| Timeline | Session and flat detection history |
| Analytics | Hourly, daily, and monthly activity |

System Settings includes:

- Monitor status and stop-all control.
- Local UI/report defaults.
- Local audit log.
- Inline user display-name management.
- Device fingerprint log.

## User Application

`DesktopBackendGate` asks Electron to start or verify the backend before rendering
login or sending the device fingerprint.

After login, `LiveMonitor` maintains an idle camera WebSocket even when the camera
is off. Admin JSON commands can start or stop camera capture. Frames remain binary
JPEG messages and use an offscreen canvas, so remote streaming does not depend on
a visible preview canvas. Frame backpressure uses timers instead of
`requestAnimationFrame`, preventing normal background-tab animation suspension
from terminating the stream. Electron also disables renderer background
throttling.

Both clients periodically refresh `/api/users/me`, so an administrator's display
name change reaches an already logged-in navbar without requiring another login.

## Thumbnail Behavior

The People page receives both `signatures` and `thumbnail_candidates`.

- Signature IDs are preferred so embedding samples remain selectable.
- Candidates are deduplicated with and without `.jpg`.
- A failed card thumbnail advances to the next candidate.
- Failed-state tracking is declarative; DOM styles are not permanently mutated.
- History previews also prefer resolved thumbnail candidates.

The backend route, not Vite, decides whether the file comes from current or legacy
storage.

## Local Storage

| Key | Client | Purpose |
|---|---|---|
| `vision_monitor_admin_user` | Admin | Current admin identity |
| `vision_monitor_desktop_user` | User | Current user identity |
| `vision_monitor_device_id` | Shared auth helper | Stable local device label |
| `vision_monitor_system_settings` | Admin | Local UI/report defaults |
| `vision_monitor_audit_logs` | Admin | Local settings action history |

These values are convenience state, not secure authentication tokens.

## Keyboard Shortcuts

| Shortcut | Client | Action |
|---|---|---|
| `Alt+1` | Admin | Cameras |
| `Alt+2` | Admin | People |
| `Alt+3` | Admin | Intake |
| `Alt+4` | Admin | Timeline |
| `Alt+5` | Admin | Analytics |
| `Alt+S` | User | Start/stop local camera |
| `Alt+R` | Admin | Record selected stream |

Shortcuts are ignored while editing form fields.

## Recording

Admin recording uses `MediaRecorder` on an offscreen canvas fed by annotated admin
broadcast frames. Each stream records independently and downloads a WebM file.
No recording is uploaded to FastAPI or stored in MySQL.

## Common Checks

```bash
npm run lint
npm run build
```

If thumbnails fail, inspect `/api/clusters`, then open one
`/faces/<thumbnail_candidate>` URL directly. If the URL is valid but the page is
stale, use the People page Refresh action.
