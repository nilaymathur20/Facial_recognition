/**
 * LiveMonitor.jsx — Real-time facial recognition monitoring system.
 *
 * USER  side: webcam → canvas (continuous live preview) + sends frames to
 *             backend for detection/admin broadcast. Backend responses are
 *             treated as ACKs so the user's displayed video never waits for
 *             model processing.
 *
 * ADMIN side: connects to /api/ws/admin_monitor, receives processed JPEG
 *             frames in real time and draws them directly onto a canvas.
 *
 * No blob URL juggling — everything goes through <canvas> for zero-jank
 * real-time rendering.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
    getMonitorStatus,
    startMonitor,
    stopMonitor,
    getActiveSessions,
    getConnectedClients,
    remoteStartCamera,
    remoteStopCamera,
    WS_BASE,
} from "../api/client";
import { useToast } from "../components/Toast";
import SystemSettings from "../../admin/pages/SystemSettings";

// ─── helpers ─────────────────────────────────────────────────────────────────

/** Draw a base64 data-URL string onto a canvas element. No object URL is
 *  created here (it's a data: URL), so nothing to revoke, but we still
 *  guard against decode errors so a bad frame doesn't throw silently. */
function drawDataUrlToCanvas(canvas, dataUrl) {
    if (!canvas || !dataUrl) return;
    const img = new Image();
    img.onload = () => {
        const ctx = canvas.getContext("2d");
        if (ctx) ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    };
    img.onerror = () => {};
    img.src = dataUrl;
}

function isEditableTarget(target) {
    return (
        target?.isContentEditable ||
        ["INPUT", "TEXTAREA", "SELECT"].includes(target?.tagName)
    );
}

// ─── component ────────────────────────────────────────────────────────────────

export default function LiveMonitor({ onStatusChange, camPermission, user }) {
    const toast = useToast();
    const isAdmin = user?.role === "admin";

    // ── state
    const [status, setStatus] = useState({ running: false, session_id: null });
    const [loading, setLoading] = useState(false);
    const [activeSessions, setActiveSessions] = useState([]);
    const [connectedClients, setConnectedClients] = useState([]);
    const [cameraCommandId, setCameraCommandId] = useState(null);
    const [selectedSid, setSelectedSid] = useState(null); // admin: which session to watch
    const selectedSidRef = useRef(null); // mirror of selectedSid — readable inside WS closure
    const [detectionInfo, setDetectionInfo] = useState(null); // latest detection label
    const [adminFrames, setAdminFrames] = useState({});
    const [showSettings, setShowSettings] = useState(false);
    const [adminRecordings, setAdminRecordings] = useState({});

    // ── refs
    const pollRef = useRef(null);
    const sessionsRef = useRef(null);
    const streamRef = useRef(null); // MediaStream
    const videoRef = useRef(null); // hidden <video> for raw camera
    const liveCanvasRef = useRef(null); // user: live preview canvas
    const detCanvasRef = useRef(null); // user: detection overlay canvas
    const adminCanvasRef = useRef(null); // admin: received stream canvas
    const wsRef = useRef(null); // user → backend WebSocket
    const controlSessionIdRef = useRef(null);
    const adminWsRef = useRef(null); // admin ← backend broadcast WebSocket
    const rafRef = useRef(null); // requestAnimationFrame handle
    const sendRef = useRef(null); // cancels the user-side frame send loop
    const camWsStoppedRef = useRef(true); // true once the user has stopped/unmounted — suppresses reconnect
    const camRetryMsRef = useRef(500); // current camera WS reconnect backoff
    const statusRef = useRef(status);
    const monitorActionsRef = useRef({ start: null, stop: null });
    const recordingActionsRef = useRef({
        adminStart: null,
        adminStop: null,
        adminStopAll: null,
    });
    const adminRecordersRef = useRef(new Map());
    const adminBeforeUnloadHandlerRef = useRef(null);

    // Keep selectedSidRef in sync so the WS onmessage closure always reads current value
    useEffect(() => {
        selectedSidRef.current = selectedSid;
    }, [selectedSid]);
    useEffect(() => {
        statusRef.current = status;
    }, [status]);
    useEffect(() => {
        if (isAdmin || status.running || !streamRef.current) return;
        stopLocalCamera();
        rotateControlConnection();
        onStatusChange?.(false);
        // Lifecycle helpers intentionally read current refs instead of render state.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isAdmin, onStatusChange, status.running]);
    useEffect(() => {
        recordingActionsRef.current = {
            adminStart: startAdminRecording,
            adminStop: stopAdminRecording,
            adminStopAll: stopAllAdminRecordings,
        };
    });

    // ─── status poll ──────────────────────────────────────────────────────────
    const fetchStatus = useCallback(async () => {
        try {
            const data = await getMonitorStatus(
                !isAdmin
                    ? statusRef.current.session_id || controlSessionIdRef.current
                    : "",
            );
            setStatus(data);
            onStatusChange?.(data.running);
        } catch {
            /* backend offline */
        }
    }, [isAdmin, onStatusChange]);

    const fetchSessions = useCallback(async () => {
        if (!isAdmin) return;
        try {
            setActiveSessions(await getActiveSessions());
        } catch {
            /* ignore */
        }
    }, [isAdmin]);

    const fetchConnectedClients = useCallback(async () => {
        if (!isAdmin) return;
        try {
            setConnectedClients(await getConnectedClients());
        } catch {
            setConnectedClients([]);
        }
    }, [isAdmin]);

    useEffect(() => {
        const initial = setTimeout(fetchStatus, 0);
        const poll = setInterval(fetchStatus, 2000);
        pollRef.current = poll;
        return () => {
            clearTimeout(initial);
            clearInterval(poll);
        };
    }, [fetchStatus]);

    useEffect(() => {
        if (!isAdmin) return;
        const initial = setTimeout(fetchSessions, 0);
        const poll = setInterval(fetchSessions, 3000);
        sessionsRef.current = poll;
        return () => {
            clearTimeout(initial);
            clearInterval(poll);
        };
    }, [fetchSessions, isAdmin]);

    useEffect(() => {
        if (!isAdmin) return;
        const initial = setTimeout(fetchConnectedClients, 0);
        const poll = setInterval(fetchConnectedClients, 3000);
        return () => {
            clearTimeout(initial);
            clearInterval(poll);
        };
    }, [fetchConnectedClients, isAdmin]);

    useEffect(() => {
        if (!isAdmin) return;
        const cleanup = setTimeout(() => {
            const activeIds = new Set([
                ...activeSessions.map((session) => session.session_id),
                ...connectedClients.filter((client) => client.streaming).map((client) => client.session_id),
            ]);
            for (const sessionId of adminRecordersRef.current.keys()) {
                if (!activeIds.has(sessionId)) {
                    recordingActionsRef.current.adminStop?.(sessionId);
                }
            }
            setAdminFrames((current) => {
                const next = Object.fromEntries(
                    Object.entries(current).filter(([sessionId]) =>
                        activeIds.has(sessionId),
                    ),
                );
                return Object.keys(next).length === Object.keys(current).length
                    ? current
                    : next;
            });
            if (detectionInfo?.session_id && !activeIds.has(detectionInfo.session_id)) {
                setDetectionInfo(null);
            }
        }, 0);
        return () => clearTimeout(cleanup);
    }, [activeSessions, connectedClients, detectionInfo?.session_id, isAdmin]);

    // ─── USER SIDE: continuous live canvas loop ──────────────────────────────
    function startLiveCanvas() {
        if (!videoRef.current || !liveCanvasRef.current) return;
        const video = videoRef.current;
        const canvas = liveCanvasRef.current;
        const ctx = canvas.getContext("2d");

        function loop() {
            if (video.readyState >= 2) {
                ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            }
            rafRef.current = requestAnimationFrame(loop);
        }
        rafRef.current = requestAnimationFrame(loop);
    }

    function stopLiveCanvas() {
        if (rafRef.current) cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
    }

    // ─── USER SIDE: send frames to backend without delaying local preview ────
    function startSendingFrames(ws) {
        if (typeof sendRef.current === "function") {
            sendRef.current();
        }
        const capture = document.createElement("canvas");
        capture.width = 640;
        capture.height = 480;

        const ctx = capture.getContext("2d");

        let stopped = false;
        let sendTimer = null;

        function scheduleSend(delay = 0) {
            if (stopped) return;
            if (sendTimer) clearTimeout(sendTimer);
            sendTimer = setTimeout(sendLoop, delay);
        }

        function sendLoop() {
            sendTimer = null;
            if (stopped) return;
            if (ws.readyState !== WebSocket.OPEN) return;
            if (!streamRef.current) return;
            if (!videoRef.current) return;

            if (videoRef.current.readyState < 2) {
                scheduleSend(50);
                return;
            }

            ctx.drawImage(videoRef.current, 0, 0, 640, 480);

            capture.toBlob(
                (blob) => {
                    if (!blob) {
                        scheduleSend(50);
                        return;
                    }

                    if (ws.readyState === WebSocket.OPEN) {
                        ws.send(blob);
                    }
                },
                "image/jpeg",
                0.4,
            );
        }

        ws.binaryType = "arraybuffer";

        ws.onmessage = (event) => {
            // The backend returns a processed JPEG after InsightFace finishes. Drawing
            // that JPEG over the user's raw camera canvas makes their own preview look
            // delayed by model latency. Keep the local preview video-call live and use
            // the backend response only as backpressure/ACK before sending another
            // frame. Admin monitoring still receives the processed frames from the
            // backend broadcast path unchanged.
            if (typeof event.data === "string") {
                try {
                    const msg = JSON.parse(event.data);
                    if (msg.status === "ready") return;
                    if (msg.cmd === "start_camera") {
                        if (!statusRef.current.running) {
                            toast(
                                "info",
                                "Camera started remotely",
                                "Admin activated your camera",
                            );
                            monitorActionsRef.current.start?.(true);
                        }
                        return;
                    }
                    if (msg.cmd === "stop_camera") {
                        if (statusRef.current.running) {
                            toast(
                                "info",
                                "Camera stopped remotely",
                                "Admin deactivated your camera",
                            );
                            monitorActionsRef.current.stop?.(true);
                        }
                        return;
                    }
                    if (msg.cmd === "ping") {
                        ws.send(JSON.stringify({ cmd: "pong" }));
                        return;
                    }
                } catch {
                    return;
                }
                return;
            }
            // requestAnimationFrame is suspended in background browser tabs.
            // A timer keeps the backpressure loop alive (browsers may reduce
            // its rate while hidden, but the camera session does not stop).
            scheduleSend(document.hidden ? 100 : 0);
        };

        sendLoop();

        sendRef.current = () => {
            stopped = true;
            if (sendTimer) clearTimeout(sendTimer);
            sendTimer = null;
        };
    }

    function stopSendingFrames() {
        if (typeof sendRef.current === "function") {
            sendRef.current();
        }

        sendRef.current = null;

        if (detCanvasRef.current) {
            const ctx = detCanvasRef.current.getContext("2d");
            ctx.clearRect(
                0,
                0,
                detCanvasRef.current.width,
                detCanvasRef.current.height,
            );
        }
    }

    // ─── ADMIN SIDE: receive broadcast frames (auto-reconnect) ──────────────
    useEffect(() => {
        if (!isAdmin) return;
        let destroyed = false;
        let ws = null;
        let retryMs = 500;

        function connect() {
            if (destroyed) return;
            ws = new WebSocket(`${WS_BASE}/api/ws/admin_monitor`);
            adminWsRef.current = ws;

            ws.onopen = () => {
                retryMs = 500;
            }; // reset backoff on successful connect

            ws.onmessage = (event) => {
                try {
                    const data = JSON.parse(event.data);
                    if (data.ping) return;
                    const currentSid = selectedSidRef.current;
                    setAdminFrames((prev) => ({
                        ...prev,
                        [data.session_id]: data,
                    }));
                    if (!currentSid || data.session_id === currentSid) {
                        drawDataUrlToCanvas(adminCanvasRef.current, data.frame);
                        setDetectionInfo({
                            username: data.username,
                            timestamp: data.timestamp,
                            session_id: data.session_id,
                        });
                    }
                    const recordingEntry =
                        adminRecordersRef.current.get(data.session_id);
                    if (recordingEntry?.canvas) {
                        drawDataUrlToCanvas(recordingEntry.canvas, data.frame);
                    }
                } catch {
                    /* ignore parse errors */
                }
            };

            ws.onclose = () => {
                if (!destroyed) {
                    // Auto-reconnect with capped exponential backoff
                    setTimeout(connect, retryMs);
                    retryMs = Math.min(retryMs * 1.5, 5000);
                }
            };

            ws.onerror = () => {
                /* onclose fires after onerror — reconnect handled there */
            };
        }

        connect();

        return () => {
            destroyed = true;
            if (ws) ws.close();
        };
    }, [isAdmin]);

    // ─── USER SIDE: camera WebSocket with auto-reconnect ─────────────────────
    // Without reconnect, any drop of this socket (network blip, or the backend
    // closing it after persistent frame errors) permanently freezes the
    // detection overlay — the status badge still says "LIVE" (it just polls
    // /api/monitor/status), so it looks like the video "turned off" or got
    // stuck looping the last frame, with no way to recover short of a full
    // Stop/Start.
    function connectCameraWs(sessionId) {
        if (camWsStoppedRef.current) return;
        const wsUrl = `${WS_BASE}/api/ws/camera?session_id=${sessionId}&username=${encodeURIComponent(user?.username || user?.id || "")}`;
        const ws = new WebSocket(wsUrl);
        ws.binaryType = "arraybuffer";
        wsRef.current = ws;

        ws.onopen = () => {
            camRetryMsRef.current = 500; // reset backoff on successful (re)connect
            startSendingFrames(ws);
            if (streamRef.current && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({
                    cmd: "camera_started",
                    session_id: sessionId,
                }));
            }
        };
        ws.onerror = (e) => console.error("Camera WS error", e);
        ws.onclose = () => {
            stopSendingFrames();
            // Clear the stale detection overlay so the underlying live preview
            // shows through instead of looking frozen on the last frame.
            if (detCanvasRef.current) {
                detCanvasRef.current
                    .getContext("2d")
                    ?.clearRect(
                        0,
                        0,
                        detCanvasRef.current.width,
                        detCanvasRef.current.height,
                    );
            }
            if (
                !camWsStoppedRef.current &&
                controlSessionIdRef.current === sessionId
            ) {
                const delay = camRetryMsRef.current;
                camRetryMsRef.current = Math.min(delay * 1.5, 5000);
                setTimeout(() => connectCameraWs(sessionId), delay);
            }
        };
    }

    function createControlSessionId() {
        const id = crypto.randomUUID
            ? crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        return `camera-${id}`;
    }

    function stopLocalCamera() {
        stopLiveCanvas();
        stopSendingFrames();
        if (streamRef.current) {
            streamRef.current.getTracks().forEach((track) => track.stop());
            streamRef.current = null;
        }
        if (videoRef.current) videoRef.current.srcObject = null;
        [liveCanvasRef, detCanvasRef].forEach((ref) => {
            const canvas = ref.current;
            canvas?.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
        });
    }

    function rotateControlConnection() {
        if (isAdmin || camWsStoppedRef.current) return;
        const oldSocket = wsRef.current;
        const nextSessionId = createControlSessionId();
        controlSessionIdRef.current = nextSessionId;
        wsRef.current = null;
        if (oldSocket && oldSocket.readyState < WebSocket.CLOSING) {
            oldSocket.close();
        }
        setTimeout(() => {
            if (
                !camWsStoppedRef.current &&
                controlSessionIdRef.current === nextSessionId
            ) {
                connectCameraWs(nextSessionId);
            }
        }, 0);
    }

    useEffect(() => {
        if (isAdmin) return undefined;
        const sessionId = createControlSessionId();
        controlSessionIdRef.current = sessionId;
        camWsStoppedRef.current = false;
        connectCameraWs(sessionId);
        return () => {
            camWsStoppedRef.current = true;
        };
        // The socket connector reads mutable refs and must only run per user mount.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isAdmin, user?.username]);

    function formatTimestamp() {
        const now = new Date();
        const pad = (value) => String(value).padStart(2, "0");
        return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
    }

    function formatRecordingTime(seconds) {
        const minutes = Math.floor(seconds / 60);
        const remainingSeconds = seconds % 60;
        return `${String(minutes).padStart(2, "0")}:${String(remainingSeconds).padStart(2, "0")}`;
    }

    function getRecorderOptions() {
        if (typeof MediaRecorder === "undefined") return null;
        const mimeTypes = [
            "video/webm;codecs=vp8",
            "video/webm;codecs=vp9",
            "video/webm",
        ];
        const supported = mimeTypes.find((type) =>
            MediaRecorder.isTypeSupported(type),
        );
        return supported ? { mimeType: supported } : {};
    }

    function removeAdminBeforeUnloadListener() {
        if (!adminBeforeUnloadHandlerRef.current) return;
        window.removeEventListener(
            "beforeunload",
            adminBeforeUnloadHandlerRef.current,
        );
        adminBeforeUnloadHandlerRef.current = null;
    }

    function formatAdminRecordingLabel(sessionId) {
        const activeSession = activeSessions.find(
            (session) => session.session_id === sessionId,
        );
        const connectedClient = connectedClients.find(
            (client) => client.session_id === sessionId,
        );
        const frame = adminFrames[sessionId];
        return (
            connectedClient?.display_name ||
            activeSession?.user_id ||
            activeSession?.device_id ||
            frame?.username ||
            sessionId.slice(0, 8)
        );
    }

    function handleAdminRecordingStopped(sessionId) {
        const entry = adminRecordersRef.current.get(sessionId);
        if (!entry) return;

        adminRecordersRef.current.delete(sessionId);
        if (entry.timer) {
            clearInterval(entry.timer);
        }
        if (entry.stream) {
            entry.stream.getTracks().forEach((track) => track.stop());
        }

        if (adminRecordersRef.current.size === 0) {
            removeAdminBeforeUnloadListener();
        }

        setAdminRecordings((current) => {
            const next = { ...current };
            delete next[sessionId];
            return next;
        });

        if (!entry.chunks.length) return;

        const blob = new Blob(entry.chunks, { type: "video/webm" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = `${formatAdminRecordingLabel(sessionId)}_${formatTimestamp()}.webm`;
        link.style.display = "none";
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
        toast("success", "Recording saved", "Check your Downloads folder");
    }

    function stopAdminRecording(sessionId) {
        const entry = adminRecordersRef.current.get(sessionId);
        if (!entry) return;

        if (entry.recorder?.state !== "inactive") {
            entry.recorder.stop();
        } else {
            handleAdminRecordingStopped(sessionId);
        }
    }

    function stopAllAdminRecordings() {
        for (const sessionId of [...adminRecordersRef.current.keys()]) {
            stopAdminRecording(sessionId);
        }
        removeAdminBeforeUnloadListener();
    }

    function startAdminRecording(sessionId) {
        if (!isAdmin) return;
        if (typeof MediaRecorder === "undefined") {
            toast(
                "error",
                "Recording not supported",
                "This browser does not support MediaRecorder.",
            );
            return;
        }

        if (adminRecordersRef.current.has(sessionId)) {
            stopAdminRecording(sessionId);
            return;
        }

        const canvas = document.createElement("canvas");
        canvas.width = 640;
        canvas.height = 480;

        const currentFrame = adminFrames[sessionId]?.frame;
        if (currentFrame) {
            drawDataUrlToCanvas(canvas, currentFrame);
        }

        if (typeof canvas.captureStream !== "function") {
            toast(
                "error",
                "Recording not supported",
                "Canvas recording is not supported in this browser.",
            );
            return;
        }

        const stream = canvas.captureStream(15);
        const options = getRecorderOptions();
        if (options === null) {
            toast(
                "error",
                "Recording not supported",
                "This browser does not support MediaRecorder.",
            );
            return;
        }

        const chunks = [];
        const recorder = new MediaRecorder(stream, options);
        const timer = setInterval(() => {
            setAdminRecordings((current) => {
                const meta = current[sessionId];
                if (!meta?.recording) return current;
                return {
                    ...current,
                    [sessionId]: {
                        ...meta,
                        seconds: meta.seconds + 1,
                    },
                };
            });
        }, 1000);

        adminRecordersRef.current.set(sessionId, {
            canvas,
            stream,
            recorder,
            chunks,
            timer,
        });

        setAdminRecordings((current) => ({
            ...current,
            [sessionId]: {
                recording: true,
                seconds: 0,
            },
        }));

        if (!adminBeforeUnloadHandlerRef.current) {
            adminBeforeUnloadHandlerRef.current = () => {
                stopAllAdminRecordings();
            };
            window.addEventListener(
                "beforeunload",
                adminBeforeUnloadHandlerRef.current,
            );
        }

        recorder.ondataavailable = (event) => {
            if (event.data?.size > 0) chunks.push(event.data);
        };
        recorder.onstop = () => handleAdminRecordingStopped(sessionId);
        recorder.start(1000);
    }

    // ─── start / stop ─────────────────────────────────────────────────────────
    async function handleStart(remote = false) {
        if (loading || statusRef.current.running) return;
        setLoading(true);
        let startedSessionId = null;
        try {
            const requestedSessionId =
                controlSessionIdRef.current || createControlSessionId();
            controlSessionIdRef.current = requestedSessionId;
            if (!wsRef.current || wsRef.current.readyState >= WebSocket.CLOSING) {
                camWsStoppedRef.current = false;
                connectCameraWs(requestedSessionId);
            }
            const data = await startMonitor(
                user?.username || user?.id,
                user?.role,
                requestedSessionId,
            );
            startedSessionId = data.session_id;
            const nextStatus = { running: true, session_id: data.session_id };
            statusRef.current = nextStatus;
            setStatus(nextStatus);
            onStatusChange?.(true);

            // Open camera
            const stream = await navigator.mediaDevices.getUserMedia({
                video: { width: 640, height: 480, frameRate: { ideal: 30 } },
            });
            streamRef.current = stream;
            videoRef.current.srcObject = stream;
            await videoRef.current.play();

            // Start live canvas loop
            startLiveCanvas();

            if (wsRef.current?.readyState === WebSocket.OPEN) {
                startSendingFrames(wsRef.current);
                wsRef.current.send(JSON.stringify({
                    cmd: "camera_started",
                    session_id: data.session_id,
                }));
            }

            if (!remote) {
                toast(
                    "success",
                    "Monitor started",
                    `Session: ${data.session_id?.slice(0, 8)}...`,
                );
            }
        } catch (e) {
            if (startedSessionId) {
                void stopMonitor(startedSessionId).catch(() => {});
            }
            statusRef.current = { running: false, session_id: startedSessionId };
            setStatus(statusRef.current);
            stopLocalCamera();
            toast("error", "Failed to start", e.message);
        } finally {
            setLoading(false);
        }
    }

    async function handleStop(remote = false) {
        if (loading || !statusRef.current.running) return;
        setLoading(true);
        try {
            const sessionId = statusRef.current.session_id;
            await stopMonitor(sessionId);
            if (wsRef.current?.readyState === WebSocket.OPEN) {
                wsRef.current.send(JSON.stringify({ cmd: "camera_stopped" }));
            }
            const nextStatus = { running: false, session_id: null };
            statusRef.current = nextStatus;
            setStatus(nextStatus);
            onStatusChange?.(false);
            stopLocalCamera();
            rotateControlConnection();
            if (!remote) toast("info", "Monitor stopped");
        } catch (e) {
            toast("error", "Failed to stop", e.message);
        } finally {
            setLoading(false);
        }
    }

    async function handleRemoteCamera(client, shouldStart) {
        setCameraCommandId(client.session_id);
        try {
            if (shouldStart) {
                await remoteStartCamera(client.session_id);
                toast("success", "Camera starting…", client.display_name || client.username);
            } else {
                await remoteStopCamera(client.session_id);
                toast("info", "Camera stopping…", client.display_name || client.username);
            }
            setTimeout(fetchConnectedClients, 500);
        } catch (error) {
            toast("error", "Camera command failed", error.message);
        } finally {
            setCameraCommandId(null);
        }
    }

    useEffect(() => {
        monitorActionsRef.current = {
            start: handleStart,
            stop: handleStop,
        };
    });

    const isLive = status.running;

    useEffect(() => {
        function handleKeyDown(event) {
            if (isEditableTarget(event.target)) return;
            if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
                return;
            }

            const key = event.key.toLowerCase();
            if (!isAdmin && key === "s") {
                event.preventDefault();
                if (loading) return;
                if (isLive) {
                    monitorActionsRef.current.stop?.();
                } else if (camPermission === "granted") {
                    monitorActionsRef.current.start?.();
                }
                return;
            }

            if (isAdmin && key === "r") {
                event.preventDefault();
                if (loading) return;
                if (!selectedSid) {
                    toast(
                        "info",
                        "Select a user",
                        "Choose an active stream before recording it.",
                    );
                    return;
                }
                if (adminRecordersRef.current.has(selectedSid)) {
                    recordingActionsRef.current.adminStop?.(selectedSid);
                } else {
                    recordingActionsRef.current.adminStart?.(selectedSid);
                }
            }
        }

        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [camPermission, isAdmin, isLive, loading, selectedSid, toast]);

    // ─── cleanup on unmount ───────────────────────────────────────────────────
    useEffect(() => {
        return () => {
            recordingActionsRef.current.adminStopAll?.();
            camWsStoppedRef.current = true; // suppress any pending reconnect
            stopLiveCanvas();
            stopSendingFrames();
            if (wsRef.current) wsRef.current.close();
            if (adminWsRef.current) adminWsRef.current.close();
            if (streamRef.current)
                streamRef.current.getTracks().forEach((t) => t.stop());
        };
    }, []);

    // ─── derived ──────────────────────────────────────────────────────────────
    const adminFrameList = Object.values(adminFrames)
        .filter((frame) => !selectedSid || frame.session_id === selectedSid)
        .sort((a, b) => (a.username || "").localeCompare(b.username || ""));
    const adminHasLive =
        isAdmin && (detectionInfo != null || adminFrameList.length > 0);

    return (
        <main className="page">
            <div className="container">
                {/* ── Header ────────────────────────────────────────────────── */}
                <div className="section-header">
                    <h1 className="section-title">
                        {isAdmin
                            ? selectedSid
                                ? `Monitoring: ${
                                    connectedClients.find((client) => client.session_id === selectedSid)?.display_name ||
                                    activeSessions.find((session) => session.session_id === selectedSid)?.display_name ||
                                    activeSessions.find((session) => session.session_id === selectedSid)?.user_id ||
                                    "User"
                                }`
                                : "Admin Live Monitor"
                            : "Live Monitor"}
                    </h1>
                </div>

                <div className="monitor-grid" style={{ alignItems: "stretch" }}>
                    {/* ── Video area ──────────────────────────────────────────── */}
                    <div>
                        <div
                            className="video-wrapper"
                            style={{ position: "relative", background: "#000" }}
                        >
                            {/* Hidden video element for raw camera */}
                            <video
                                ref={videoRef}
                                style={{ display: "none" }}
                                muted
                                playsInline
                            />

                            {/* USER: raw live preview */}
                            {!isAdmin && (
                                <>
                                    <canvas
                                        ref={liveCanvasRef}
                                        width={640}
                                        height={480}
                                        className="video-stream"
                                        style={{
                                            display: isLive ? "block" : "none",
                                            position: "absolute",
                                            inset: 0,
                                            width: "100%",
                                            height: "100%",
                                            objectFit: "contain",
                                        }}
                                    />
                                    {/* USER: reserved for future local overlays; backend frames are not drawn here */}
                                    <canvas
                                        ref={detCanvasRef}
                                        width={640}
                                        height={480}
                                        className="video-stream"
                                        style={{
                                            display: "none",
                                            position: "absolute",
                                            inset: 0,
                                            width: "100%",
                                            height: "100%",
                                            objectFit: "contain",
                                            pointerEvents: "none",
                                        }}
                                    />
                                </>
                            )}

                            {/* ADMIN: one frontend tile per active user stream */}
                            {/* ADMIN: camera wall */}
	                            {isAdmin && (
	                                <div
	                                    className="admin-camera-grid"
                                    style={{
                                        display: adminHasLive ? "grid" : "none",
                                    }}
                                >
                                    <canvas
                                        ref={adminCanvasRef}
                                        width={640}
                                        height={480}
                                        style={{ display: "none" }}
                                    />

                                    {adminFrameList.map((frame) => (
                                        <button
                                            key={frame.session_id}
                                            className={`camera-tile ${selectedSid === frame.session_id ? "active" : ""}`}
                                            onClick={() =>
                                                setSelectedSid(frame.session_id)
                                            }
                                        >
                                            <img
                                                src={frame.frame}
                                                alt={`Live stream for ${frame.username || "user"}`}
                                            />

                                            <div className="camera-tile-top">
                                                <span className="camera-user">
                                                    <span className="camera-live-dot" />
                                                    {frame.username || "User"}
                                                </span>
                                                <span className="camera-tile-tags">
                                                    <span>Live</span>
                                                </span>
                                            </div>

                                            <div className="camera-tile-bottom">
                                                <span>{frame.timestamp}</span>
                                                <span>
                                                    {frame.session_id.slice(
                                                        0,
                                                        8,
                                                    )}
                                                    …
                                                </span>
                                            </div>
                                        </button>
	                                    ))}
	                                </div>
	                            )}
		                        </div>
		                    </div>
	
	                    {/* ── Side Panel ──────────────────────────────────────────── */}
	                    <div className="monitor-controls">
                        {/* Active User Cameras */}
                        {isAdmin && (
                            <div className="side-panel-card">
                                <div className="side-panel-header">
                                    <h3>Active User Cameras</h3>
                                    <span className="side-panel-count">
                                        {connectedClients.length}
                                    </span>
                                </div>

                                {connectedClients.length === 0 ? (
                                    <p>No user clients are currently connected.</p>
                                ) : (
                                    <div className="side-panel-list">
                                        {connectedClients.map((client) => {
                                            return (
                                            <div
                                                key={client.session_id}
                                                className="admin-session-row"
                                            >
                                                <button
                                                    type="button"
                                                    className={`panel-action-btn admin-session-select ${selectedSid === client.session_id ? "active" : ""}`}
                                                    onClick={() =>
                                                        setSelectedSid((prev) =>
                                                            prev === client.session_id
                                                                ? null
                                                                : client.session_id,
                                                        )
                                                    }
                                                >
                                                    <span className="admin-session-main">
                                                        <span className="admin-session-user">
                                                            {client.display_name || client.username || "Unknown"}
                                                        </span>
                                                        <span className="admin-session-id">
                                                            {client.streaming ? "● STREAMING" : "○ CONNECTED"}
                                                        </span>
                                                    </span>
                                                    {adminRecordings[client.session_id]?.recording && (
                                                        <span className="admin-session-rec">
                                                            REC {formatRecordingTime(adminRecordings[client.session_id].seconds)}
                                                        </span>
                                                    )}
                                                </button>

                                                <button
                                                    type="button"
                                                    className={`btn btn-sm ${client.streaming ? "btn-danger" : "btn-primary"}`}
                                                    onClick={() => handleRemoteCamera(client, !client.streaming)}
                                                    disabled={cameraCommandId === client.session_id}
                                                >
                                                    {client.streaming ? "Stop" : "Start"}
                                                </button>
                                                {client.streaming && (
                                                    <button
                                                        type="button"
                                                        className={`btn btn-sm ${adminRecordings[client.session_id]?.recording ? "btn-danger" : "btn-record"}`}
                                                        onClick={() =>
                                                            adminRecordings[client.session_id]?.recording
                                                                ? stopAdminRecording(client.session_id)
                                                                : startAdminRecording(client.session_id)
                                                        }
                                                        disabled={loading}
                                                    >
                                                        {adminRecordings[client.session_id]?.recording ? "End Rec" : "Record"}
                                                    </button>
                                                )}
                                            </div>
                                            )
                                        })}
                                    </div>
                                )}

                                {selectedSid && (
                                    <button
                                        className="panel-action-btn"
                                        style={{ marginTop: 10 }}
                                        onClick={() => setSelectedSid(null)}
                                    >
                                        <span>Show latest stream</span>
                                        <span>›</span>
                                    </button>
                                )}
                            </div>
                        )}

                        {/* Camera Controls */}
                        {!isAdmin && (
                            <div className="side-panel-card">
                                <h3>Camera Controls</h3>

	                                <div className="side-panel-actions">
	                                    <button
	                                        id="btn-start-monitor"
                                        className="btn btn-primary"
                                        onClick={handleStart}
                                        disabled={
                                            loading ||
                                            isLive ||
                                            camPermission !== "granted"
                                        }
                                    >
                                        {loading && !isLive ? (
                                            <>
                                                <span className="spinner" />{" "}
                                                Starting…
                                            </>
                                        ) : (
                                            "Start"
                                        )}
                                    </button>

                                    <button
                                        id="btn-stop-monitor"
                                        className="btn btn-danger"
                                        onClick={handleStop}
                                        disabled={loading || !isLive}
                                    >
                                        {loading && isLive ? (
                                            <>
                                                <span className="spinner" />{" "}
                                                Stopping…
                                            </>
                                        ) : (
                                            "Stop"
	                                        )}
	                                    </button>
	                                </div>

	                                {camPermission !== "granted" && (
                                    <p
                                        style={{
                                            marginTop: 10,
                                            color: "var(--red)",
                                        }}
                                    >
                                        Camera permission required to stream.
                                    </p>
                                )}
                            </div>
                        )}

                        {/* Session Info */}
                        <div className="side-panel-card">
                            <h3>Session Info</h3>

                            {status.session_id || selectedSid ? (
                                <div className="session-info">
                                    <div className="side-panel-label">
                                        Session ID
                                    </div>
                                    <code>
                                        {selectedSid || status.session_id}
                                    </code>
                                </div>
                            ) : (
                                <p>No active session</p>
                            )}
                        </div>

                        {/* Detection Status */}
                        <div className="side-panel-card status-card">
                            <div
                                className="status-big"
                                style={{
                                    color:
                                        isLive || adminHasLive
                                            ? "var(--emerald)"
                                            : "var(--text-muted)",
                                }}
                            >
                                {isLive || adminHasLive ? "ON" : "OFF"}
                            </div>
                            <div className="status-label">Detection</div>
                        </div>

                        {/* System Controls */}
                        <div className="side-panel-card">
                            <h3>System Controls</h3>

                            <button
                                className="panel-action-btn"
                                onClick={() => setShowSettings(true)}
                            >
                                <span>System Settings</span>
                                <span>›</span>
                            </button>
                        </div>
                    </div>
                </div>
            </div>
            {showSettings && (
                <SystemSettings
                    user={user}
                    modal
                    onClose={() => setShowSettings(false)}
                />
            )}
        </main>
    );
}
