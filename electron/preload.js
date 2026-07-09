const { contextBridge, ipcRenderer } = require("electron");

const backendHost = process.env.VISION_MONITOR_BACKEND_HOST || "192.168.10.39";
const backendPort = process.env.VISION_MONITOR_BACKEND_PORT || "8000";
const backendUrl =
    process.env.VISION_MONITOR_BACKEND_URL ||
    `http://${backendHost}:${backendPort}`;
const backendWsUrl =
    process.env.VISION_MONITOR_BACKEND_WS_URL ||
    backendUrl.replace(/^http/i, "ws");

const desktop = {
    backendStatus: () => ipcRenderer.invoke("desktop:backend-status"),
    ensureBackend: () => ipcRenderer.invoke("desktop:ensure-backend"),
    pickFolder: () => ipcRenderer.invoke("desktop:pick-folder"),
    openFolder: (folderPath) => ipcRenderer.invoke("desktop:open-folder", folderPath),
    saveRecording: (payload) => ipcRenderer.invoke("desktop:save-recording", payload),
    saveScreenshot: (payload) => ipcRenderer.invoke("desktop:save-screenshot", payload),
    showNotification: (payload) => ipcRenderer.invoke("desktop:show-notification", payload),
    exportFile: (payload) => ipcRenderer.invoke("desktop:export-file", payload)
};

contextBridge.exposeInMainWorld("desktop", desktop);

contextBridge.exposeInMainWorld("electron", {
    isElectron: true,
    backendUrl,
    backendWsUrl
});
