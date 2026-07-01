# Vision Monitor — Frontend

React + Vite dashboard for the Face Clustering and Monitoring system. Communicates with the FastAPI backend at `http://localhost:8000` via a Vite development proxy.

---

## Tech Stack

- **React 19** with functional components and hooks
- **Vite 8** for development server and bundling
- **Vanilla CSS** custom design system (no CSS framework)
- **Fetch API** for all backend communication

---

## Getting Started

Install dependencies and start the development server:

```bash
npm install
npm run dev
```

The dashboard will be available at `http://localhost:5173`.

The backend must be running at `http://localhost:8000` for API calls and the video stream to work. The Vite proxy configuration in `vite.config.js` forwards all `/api/*` and `/faces/*` requests to the backend automatically.

---

## Project Structure

```
src/
├── api.js                   All backend API calls (single source of truth)
├── App.jsx                  Root shell with tab-based routing
├── main.jsx                 React entry point
├── index.css                Global design tokens, layout, and component styles
├── App.css                  Empty (styles consolidated into index.css)
│
├── components/
│   ├── Navbar.jsx           Sticky navigation bar with active tab indicator
│   ├── StatusBadge.jsx      Live/Offline status pill
│   └── Toast.jsx            Notification system (ToastProvider + useToast hook)
│
└── pages/
    ├── LiveMonitor.jsx       MJPEG stream viewer + start/stop controls
    ├── ClusterWorkspace.jsx  Face cluster grid with merge, rename, and delete
    ├── UploadPage.jsx        Drag-and-drop image upload
    └── HistoryPage.jsx       Sortable detection log table with auto-refresh
```

---

## API Connection

All backend calls are defined in `src/api.js` using relative paths. The Vite development server proxy (configured in `vite.config.js`) routes them to `http://localhost:8000`:

```
/api/monitor/status  ->  GET
/api/monitor/start   ->  POST
/api/monitor/stop    ->  POST
/api/video_feed      ->  GET  (MJPEG stream)
/api/clusters        ->  GET
/api/clusters/confirm -> POST
/api/clusters/merge  ->  POST
/api/clusters/:id    ->  DELETE
/api/history         ->  GET
/api/upload          ->  POST
/faces/:id.jpg       ->  GET  (static face thumbnails)
```

---

## Available Scripts

| Command           | Description                          |
|-------------------|--------------------------------------|
| `npm run dev`     | Start the Vite development server    |
| `npm run build`   | Build the production bundle          |
| `npm run preview` | Preview the production build locally |
| `npm run lint`    | Run ESLint on all source files       |
