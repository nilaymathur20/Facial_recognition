const { app, BrowserWindow, session } = require("electron");
const fs = require("fs");
const path = require("path");
const { registerDesktopIpc } = require("./ipc/desktopIpc");
const { ensureBackend, stopBackend } = require("./services/backendService");

const DEV_SERVER_URL = process.env.ELECTRON_START_URL ||
    (process.argv.includes("--dev") ? "https://192.168.10.39:5173/user.html" : "");
const DIST_INDEX = path.join(__dirname, "../frontend/dist/user.html");

async function createWindow() {
    const win = new BrowserWindow({
        title: "Vision Monitor",
        width: 1400,
        height: 900,
        minWidth: 1200,
        minHeight: 700,
        backgroundColor: "#0a0f1a",

        autoHideMenuBar: true,
        show: false,

        webPreferences: {
            preload: path.join(__dirname, "preload.js"),
            contextIsolation: true,
            nodeIntegration: false,
            webSecurity: true,
            backgroundThrottling: false
        }
    });

    win.once("ready-to-show", () => win.show());

    win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
        console.error(`Failed to load ${validatedURL}: ${errorCode} ${errorDescription}`);
    });

    if (DEV_SERVER_URL) {
        await win.loadURL(DEV_SERVER_URL);
    } else if (fs.existsSync(DIST_INDEX)) {
        await win.loadFile(DIST_INDEX);
    } else {
        await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`
            <body style="font-family: sans-serif; padding: 32px; background: #0a0f1a; color: #e5e7eb;">
                <h2>Frontend build not found</h2>
                <p>Run <code>npm run build:user</code>, then start Electron again.</p>
            </body>
        `)}`);
    }
}

app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

app.on("certificate-error", (event, _webContents, url, _error, _certificate, callback) => {
    if (DEV_SERVER_URL && !app.isPackaged && url.startsWith(DEV_SERVER_URL)) {
        event.preventDefault();
        callback(true);
        return;
    }

    callback(false);
});

app.whenReady().then(() => {
    registerDesktopIpc();

    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
        callback(["media", "camera", "microphone"].includes(permission));
    });

    ensureBackend().then(status => {
        if (!status.ok) {
            console.error("Backend is not ready:", status);
        }
    });

    createWindow().catch((error) => {
        console.error("Failed to create Electron window:", error);
        app.quit();
    });
});

app.on("before-quit", () => {
    stopBackend();
});

app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
});
