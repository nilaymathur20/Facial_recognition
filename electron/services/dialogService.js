const { dialog, shell } = require("electron");

async function pickFolder(browserWindow) {
    const result = await dialog.showOpenDialog(browserWindow, {
        properties: ["openDirectory", "createDirectory"]
    });

    if (result.canceled) return null;
    return result.filePaths[0] || null;
}

async function openFolder(folderPath) {
    if (!folderPath) return { ok: false, error: "No folder path provided." };

    const error = await shell.openPath(folderPath);
    return error ? { ok: false, error } : { ok: true };
}

async function chooseSavePath(browserWindow, options = {}) {
    const result = await dialog.showSaveDialog(browserWindow, {
        title: options.title || "Save file",
        defaultPath: options.defaultPath,
        filters: options.filters || [{ name: "All Files", extensions: ["*"] }]
    });

    if (result.canceled || !result.filePath) return null;
    return result.filePath;
}

module.exports = {
    chooseSavePath,
    openFolder,
    pickFolder
};
