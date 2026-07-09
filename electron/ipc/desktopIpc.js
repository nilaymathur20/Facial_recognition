const { ipcMain, BrowserWindow } = require("electron");
const { chooseSavePath, openFolder, pickFolder } = require("../services/dialogService");
const { writeFile } = require("../services/fileService");
const { showNotification } = require("../services/notificationService");
const { ensureBackend, getBackendStatus } = require("../services/backendService");

function getWindow(event) {
    return BrowserWindow.fromWebContents(event.sender);
}

function registerDesktopIpc() {
    ipcMain.handle("desktop:backend-status", async () => {
        return getBackendStatus();
    });

    ipcMain.handle("desktop:ensure-backend", async () => {
        return ensureBackend();
    });

    ipcMain.handle("desktop:pick-folder", async (event) => {
        return pickFolder(getWindow(event));
    });

    ipcMain.handle("desktop:open-folder", async (_event, folderPath) => {
        return openFolder(folderPath);
    });

    ipcMain.handle("desktop:show-notification", async (_event, payload) => {
        return showNotification(payload);
    });

    ipcMain.handle("desktop:export-file", async (event, payload = {}) => {
        const filePath = await chooseSavePath(getWindow(event), payload);
        if (!filePath) return { ok: false, canceled: true };
        return writeFile(filePath, payload.content, { encoding: payload.encoding });
    });

    ipcMain.handle("desktop:save-recording", async (event, payload = {}) => {
        const filePath = await chooseSavePath(getWindow(event), {
            title: "Save recording",
            defaultPath: payload.defaultPath || "vision-monitor-recording.webm",
            filters: [{ name: "WebM Video", extensions: ["webm"] }]
        });
        if (!filePath) return { ok: false, canceled: true };
        return writeFile(filePath, payload.content);
    });

    ipcMain.handle("desktop:save-screenshot", async (event, payload = {}) => {
        const filePath = await chooseSavePath(getWindow(event), {
            title: "Save screenshot",
            defaultPath: payload.defaultPath || "vision-monitor-screenshot.png",
            filters: [{ name: "PNG Image", extensions: ["png"] }]
        });
        if (!filePath) return { ok: false, canceled: true };
        return writeFile(filePath, payload.content);
    });
}

module.exports = {
    registerDesktopIpc
};
