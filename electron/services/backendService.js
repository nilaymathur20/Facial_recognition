const { app } = require("electron");
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const HOST = process.env.VISION_MONITOR_BACKEND_HOST || "192.168.10.39";
const PORT = process.env.VISION_MONITOR_BACKEND_PORT || "8000";
const BACKEND_URL = process.env.VISION_MONITOR_BACKEND_URL || `http://${HOST}:${PORT}`;
const HEALTH_URL = `${BACKEND_URL}/api/health`;

let backendProcess = null;
let startedByElectron = false;
let lastError = null;
let launchDetails = null;
let stdoutLog = "";
let stderrLog = "";

const MAX_LOG_LENGTH = 12000;

function appendLog(current, chunk) {
    const next = `${current}${chunk}`;
    return next.length > MAX_LOG_LENGTH ? next.slice(next.length - MAX_LOG_LENGTH) : next;
}

function backendRoot() {
    if (process.env.VISION_MONITOR_BACKEND_DIR) {
        return process.env.VISION_MONITOR_BACKEND_DIR;
    }

    if (app.isPackaged) {
        return path.join(process.resourcesPath, "backend");
    }

    return path.join(app.getAppPath(), "backend");
}

function shouldUseExternalBackend() {
    if (process.env.VISION_MONITOR_EXTERNAL_BACKEND === "1") return true;
    if (process.env.VISION_MONITOR_EXTERNAL_BACKEND === "0") return false;
    return app.isPackaged && !fs.existsSync(backendRoot());
}

function existingFile(...parts) {
    const filePath = path.join(...parts);
    return fs.existsSync(filePath) ? filePath : null;
}

function pythonExecutable(root) {
    return (
        process.env.VISION_MONITOR_PYTHON ||
        existingFile(root, "venv", "bin", "python") ||
        existingFile(root, "venv", "Scripts", "python.exe") ||
        (process.platform === "win32" ? "python" : "python3")
    );
}

function runtimeWorkingDirectory(root) {
    if (process.env.VISION_MONITOR_BACKEND_CWD) {
        return process.env.VISION_MONITOR_BACKEND_CWD;
    }

    if (!app.isPackaged) {
        return root;
    }

    return path.join(app.getPath("userData"), "backend-runtime");
}

function runtimeDataDirectory(root, cwd) {
    if (process.env.VISION_MONITOR_DATA_DIR) {
        return process.env.VISION_MONITOR_DATA_DIR;
    }
    return app.isPackaged
        ? path.join(cwd, "data")
        : path.resolve(root, "..", "data");
}

function prepareRuntimeDirectory(cwd, dataDir) {
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(path.join(dataDir, "faces"), { recursive: true });
}

function formatDiagnostics(extra = {}) {
    const details = launchDetails || {};
    return [
        extra.message,
        `Python executable: ${details.python || "unknown"}`,
        `Working directory: ${details.cwd || "unknown"}`,
        `Runtime data directory: ${details.dataDir || "unknown"}`,
        `Backend package directory: ${details.root || "unknown"}`,
        `Arguments: ${(details.args || []).join(" ") || "unknown"}`,
        `Health URL: ${HEALTH_URL}`,
        `stdout:\n${stdoutLog || "(empty)"}`,
        `stderr:\n${stderrLog || "(empty)"}`,
        extra.exitCode != null ? `Exit code: ${extra.exitCode}` : null,
        extra.signal ? `Signal: ${extra.signal}` : null,
        extra.error ? `Spawn error: ${extra.error}` : null
    ].filter(Boolean).join("\n\n");
}

async function isBackendHealthy() {
    try {
        const response = await fetch(HEALTH_URL);
        return response.ok;
    } catch {
        return false;
    }
}

function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitForBackend(timeoutMs = 45000) {
    const startedAt = Date.now();

    while (Date.now() - startedAt < timeoutMs) {
        if (await isBackendHealthy()) return true;
        if (!backendProcess && lastError) return false;
        await wait(750);
    }

    return false;
}

function startBackendProcess() {
    const root = backendRoot();
    const python = pythonExecutable(root);
    const cwd = runtimeWorkingDirectory(root);
    const dataDir = runtimeDataDirectory(root, cwd);
    const args = [
        "-m",
        "uvicorn",
        "face_monitor.main:app",
        "--host",
        HOST,
        "--port",
        PORT
    ];

    if (!fs.existsSync(root)) {
        throw new Error(`Backend folder not found: ${root}`);
    }

    if (!fs.existsSync(python) && path.isAbsolute(python)) {
        throw new Error(`Python executable not found: ${python}`);
    }

    prepareRuntimeDirectory(cwd, dataDir);
    stdoutLog = "";
    stderrLog = "";
    lastError = null;
    launchDetails = { root, cwd, dataDir, python, args };

    console.log(formatDiagnostics({ message: "Starting Vision Monitor backend..." }));

    backendProcess = spawn(python, args, {
        cwd,
        env: {
            ...process.env,
            PYTHONPATH: root,
            PYTHONUNBUFFERED: "1",
            VISION_MONITOR_DATA_DIR: dataDir
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
    });

    startedByElectron = true;

    backendProcess.stdout.on("data", data => {
        const text = String(data);
        stdoutLog = appendLog(stdoutLog, text);
        console.log(`[backend stdout] ${text.trim()}`);
    });

    backendProcess.stderr.on("data", data => {
        const text = String(data);
        stderrLog = appendLog(stderrLog, text);
        console.error(`[backend stderr] ${text.trim()}`);
    });

    backendProcess.on("error", error => {
        lastError = formatDiagnostics({
            message: "Backend process failed to spawn.",
            error: error.message
        });
        console.error(lastError);
    });

    backendProcess.on("exit", (code, signal) => {
        if (startedByElectron && code !== 0 && signal !== "SIGTERM") {
            lastError = formatDiagnostics({
                message: "Backend process exited before it became available.",
                exitCode: code ?? "unknown",
                signal
            });
            console.error(lastError);
        }

        backendProcess = null;
        startedByElectron = false;
    });
}

async function ensureBackend() {
    if (shouldUseExternalBackend()) {
        return {
            ok: await isBackendHealthy(),
            mode: "external",
            url: BACKEND_URL,
            error: lastError,
            diagnostics: formatDiagnostics()
        };
    }

    if (await isBackendHealthy()) {
        return { ok: true, mode: "existing", url: BACKEND_URL, diagnostics: null };
    }

    if (!backendProcess) {
        try {
            startBackendProcess();
        } catch (error) {
            lastError = formatDiagnostics({
                message: "Backend startup configuration failed.",
                error: error.message
            });
            return { ok: false, mode: "local", url: BACKEND_URL, error: lastError, diagnostics: lastError };
        }
    }

    const ok = await waitForBackend();
    if (!ok && !lastError) {
        lastError = formatDiagnostics({
            message: "Backend did not become healthy before timeout."
        });
    }

    return {
        ok,
        mode: "local",
        url: BACKEND_URL,
        error: ok ? null : lastError,
        diagnostics: ok ? null : lastError
    };
}

function stopBackend() {
    if (!backendProcess || !startedByElectron) return;

    const child = backendProcess;
    backendProcess = null;
    startedByElectron = false;

    child.kill(process.platform === "win32" ? undefined : "SIGTERM");
}

function getBackendStatus() {
    return {
        url: BACKEND_URL,
        running: Boolean(backendProcess),
        startedByElectron,
        error: lastError,
        diagnostics: lastError || formatDiagnostics()
    };
}

module.exports = {
    BACKEND_URL,
    ensureBackend,
    getBackendStatus,
    stopBackend
};
