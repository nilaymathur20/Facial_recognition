/**
 * LiveMonitor.jsx — Real-time facial recognition monitoring system.
 *
 * USER  side: webcam → canvas (continuous live preview) + sends frames to
 *             backend every 100ms → backend draws detection boxes & returns
 *             processed JPEG → overlay drawn on a second canvas on top.
 *
 * ADMIN side: connects to /api/ws/admin_monitor, receives processed JPEG
 *             frames in real time and draws them directly onto a canvas.
 *
 * No blob URL juggling — everything goes through <canvas> for zero-jank
 * real-time rendering.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { getMonitorStatus, startMonitor, stopMonitor, getActiveSessions } from '../api'
import StatusBadge from '../components/StatusBadge'
import { useToast } from '../components/Toast'

// ─── helpers ─────────────────────────────────────────────────────────────────

/** Draw a JPEG byte-array onto a canvas element.
 *  Always revokes the blob URL (success or failure) to avoid leaking
 *  memory, which is what eventually freezes the tab under sustained load. */
function drawJpegToCanvas(canvas, jpegBytes) {
  if (!canvas || !jpegBytes) return
  const blob = new Blob([jpegBytes], { type: 'image/jpeg' })
  const url = URL.createObjectURL(blob)
  const img = new Image()
  const cleanup = () => URL.revokeObjectURL(url)
  img.onload = () => {
    const ctx = canvas.getContext('2d')
    if (ctx) ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    cleanup()
  }
  img.onerror = cleanup
  img.src = url
}

/** Draw a base64 data-URL string onto a canvas element. No object URL is
 *  created here (it's a data: URL), so nothing to revoke, but we still
 *  guard against decode errors so a bad frame doesn't throw silently. */
function drawDataUrlToCanvas(canvas, dataUrl) {
  if (!canvas || !dataUrl) return
  const img = new Image()
  img.onload = () => {
    const ctx = canvas.getContext('2d')
    if (ctx) ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
  }
  img.onerror = () => { }
  img.src = dataUrl
}

// ─── component ────────────────────────────────────────────────────────────────

export default function LiveMonitor({ onStatusChange, camPermission, user }) {
  const toast = useToast()
  const isAdmin = user?.role === 'admin'

  // ── state
  const [status, setStatus] = useState({ running: false, session_id: null })
  const [loading, setLoading] = useState(false)
  const [activeSessions, setActiveSessions] = useState([])
  const [selectedSid, setSelectedSid] = useState(null) // admin: which session to watch
  const selectedSidRef = useRef(null)    // mirror of selectedSid — readable inside WS closure
  const [detectionInfo, setDetectionInfo] = useState(null) // latest detection label

  // ── refs
  const pollRef = useRef(null)
  const sessionsRef = useRef(null)
  const streamRef = useRef(null)  // MediaStream
  const videoRef = useRef(null)  // hidden <video> for raw camera
  const liveCanvasRef = useRef(null)  // user: live preview canvas
  const detCanvasRef = useRef(null)  // user: detection overlay canvas
  const adminCanvasRef = useRef(null)  // admin: received stream canvas
  const wsRef = useRef(null)  // user → backend WebSocket
  const adminWsRef = useRef(null)  // admin ← backend broadcast WebSocket
  const rafRef = useRef(null)  // requestAnimationFrame handle
  const sendRef = useRef(null)  // setInterval for sending frames
  const camWsStoppedRef = useRef(true)   // true once the user has stopped/unmounted — suppresses reconnect
  const camRetryMsRef = useRef(500)      // current camera WS reconnect backoff

  // Keep selectedSidRef in sync so the WS onmessage closure always reads current value
  useEffect(() => { selectedSidRef.current = selectedSid }, [selectedSid])

  // ─── status poll ──────────────────────────────────────────────────────────
  const fetchStatus = useCallback(async () => {
    try {
      const data = await getMonitorStatus()
      setStatus(data)
      onStatusChange?.(data.running)
    } catch { /* backend offline */ }
  }, [onStatusChange])

  const fetchSessions = useCallback(async () => {
    if (!isAdmin) return
    try { setActiveSessions(await getActiveSessions()) } catch { /* ignore */ }
  }, [isAdmin])

  useEffect(() => {
    fetchStatus()
    pollRef.current = setInterval(fetchStatus, 3000)
    return () => clearInterval(pollRef.current)
  }, [fetchStatus])

  useEffect(() => {
    if (!isAdmin) return
    fetchSessions()
    sessionsRef.current = setInterval(fetchSessions, 4000)
    return () => clearInterval(sessionsRef.current)
  }, [fetchSessions, isAdmin])

  // ─── USER SIDE: continuous live canvas loop ──────────────────────────────
  function startLiveCanvas() {
    if (!videoRef.current || !liveCanvasRef.current) return
    const video = videoRef.current
    const canvas = liveCanvasRef.current
    const ctx = canvas.getContext('2d')

    function loop() {
      if (video.readyState >= 2) {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
      }
      rafRef.current = requestAnimationFrame(loop)
    }
    rafRef.current = requestAnimationFrame(loop)
  }

  function stopLiveCanvas() {
    if (rafRef.current) cancelAnimationFrame(rafRef.current)
    rafRef.current = null
  }

  // ─── USER SIDE: send frames to backend + draw detection back ─────────────
  function startSendingFrames(ws, sessionId) {
    const capture = document.createElement('canvas')
    capture.width = 640
    capture.height = 480
    const captureCtx = capture.getContext('2d')

    let sending = false // guards against overlapping toBlob/send cycles

    sendRef.current = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return
      if (!videoRef.current || videoRef.current.readyState < 2) return

      // Backpressure: if we're still encoding/sending the previous frame,
      // or the socket's outgoing buffer hasn't drained yet, skip this tick
      // instead of piling another frame on top. Without this, a slow
      // backend or network causes frames to queue up faster than they can
      // be sent, latency grows unbounded, and the UI eventually "freezes."
      if (sending) return
      if (ws.bufferedAmount > 256 * 1024) return // ~256KB backlog cap

      sending = true
      captureCtx.drawImage(videoRef.current, 0, 0, 640, 480)
      capture.toBlob(blob => {
        if (blob && ws.readyState === WebSocket.OPEN) ws.send(blob)
        sending = false
      }, 'image/jpeg', 0.8)
    }, 100) // 10fps to backend for detection

    let decoding = false // guards against overlapping detection-frame decodes

    ws.onmessage = event => {
      if (decoding) return // drop stale frame rather than queue it up
      decoding = true
      // binaryType is 'arraybuffer', so event.data is already an
      // ArrayBuffer — no Blob unwrapping needed.
      const canvas = detCanvasRef.current
      const jpegBytes = new Uint8Array(event.data)
      if (!canvas || !jpegBytes.length) { decoding = false; return }
      const blob = new Blob([jpegBytes], { type: 'image/jpeg' })
      const url = URL.createObjectURL(blob)
      const img = new Image()
      const finish = () => { URL.revokeObjectURL(url); decoding = false }
      img.onload = () => {
        const ctx = canvas.getContext('2d')
        if (ctx) ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
        finish()
      }
      img.onerror = finish
      img.src = url
    }
  }

  function stopSendingFrames() {
    if (sendRef.current) clearInterval(sendRef.current)
    sendRef.current = null
  }

  // ─── ADMIN SIDE: receive broadcast frames (auto-reconnect) ──────────────
  useEffect(() => {
    if (!isAdmin) return
    let destroyed = false
    let ws = null
    let retryMs = 500

    function connect() {
      if (destroyed) return
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      ws = new WebSocket(`${protocol}//${window.location.host}/api/ws/admin_monitor`)
      adminWsRef.current = ws

      ws.onopen = () => { retryMs = 500 } // reset backoff on successful connect

      ws.onmessage = event => {
        try {
          const data = JSON.parse(event.data)
          if (data.ping) return
          const currentSid = selectedSidRef.current
          if (!currentSid || data.session_id === currentSid) {
            drawDataUrlToCanvas(adminCanvasRef.current, data.frame)
            setDetectionInfo({ username: data.username, timestamp: data.timestamp, session_id: data.session_id })
          }
        } catch { /* ignore parse errors */ }
      }

      ws.onclose = () => {
        if (!destroyed) {
          // Auto-reconnect with capped exponential backoff
          setTimeout(connect, retryMs)
          retryMs = Math.min(retryMs * 1.5, 5000)
        }
      }

      ws.onerror = () => { /* onclose fires after onerror — reconnect handled there */ }
    }

    connect()

    return () => {
      destroyed = true
      if (ws) ws.close()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdmin])

  // ─── USER SIDE: camera WebSocket with auto-reconnect ─────────────────────
  // Without reconnect, any drop of this socket (network blip, or the backend
  // closing it after persistent frame errors) permanently freezes the
  // detection overlay — the status badge still says "LIVE" (it just polls
  // /api/monitor/status), so it looks like the video "turned off" or got
  // stuck looping the last frame, with no way to recover short of a full
  // Stop/Start.
  function connectCameraWs(sessionId) {
    if (camWsStoppedRef.current) return
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const wsUrl = `${protocol}//${window.location.host}/api/ws/camera?session_id=${sessionId}&username=${encodeURIComponent(user?.username || '')}`
    const ws = new WebSocket(wsUrl)
    ws.binaryType = 'arraybuffer'
    wsRef.current = ws

    ws.onopen = () => {
      camRetryMsRef.current = 500 // reset backoff on successful (re)connect
      startSendingFrames(ws, sessionId)
    }
    ws.onerror = e => console.error('Camera WS error', e)
    ws.onclose = () => {
      stopSendingFrames()
      // Clear the stale detection overlay so the underlying live preview
      // shows through instead of looking frozen on the last frame.
      if (detCanvasRef.current) {
        detCanvasRef.current.getContext('2d')?.clearRect(0, 0, detCanvasRef.current.width, detCanvasRef.current.height)
      }
      if (!camWsStoppedRef.current) {
        const delay = camRetryMsRef.current
        camRetryMsRef.current = Math.min(delay * 1.5, 5000)
        setTimeout(() => connectCameraWs(sessionId), delay)
      }
    }
  }

  // ─── start / stop ─────────────────────────────────────────────────────────
  async function handleStart() {
    setLoading(true)
    try {
      const data = await startMonitor(user?.username, user?.role)
      setStatus({ running: true, session_id: data.session_id })
      onStatusChange?.(true)

      // Open camera
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: 640, height: 480, frameRate: { ideal: 30 } }
      })
      streamRef.current = stream
      videoRef.current.srcObject = stream
      await videoRef.current.play()

      // Start live canvas loop
      startLiveCanvas()

      // Open backend WebSocket (with auto-reconnect)
      camWsStoppedRef.current = false
      camRetryMsRef.current = 500
      connectCameraWs(data.session_id)

      toast('success', 'Monitor started', `Session: ${data.session_id?.slice(0, 8)}...`)
    } catch (e) {
      toast('error', 'Failed to start', e.message)
    } finally {
      setLoading(false)
    }
  }

  async function handleStop() {
    setLoading(true)
    try {
      await stopMonitor()
      setStatus(s => ({ ...s, running: false }))
      onStatusChange?.(false)

      camWsStoppedRef.current = true // suppress any pending reconnect
      stopLiveCanvas()
      stopSendingFrames()

      if (wsRef.current) wsRef.current.close()
      if (streamRef.current) {
        streamRef.current.getTracks().forEach(t => t.stop())
        streamRef.current = null
      }

      // Clear canvases
      ;[liveCanvasRef, detCanvasRef].forEach(ref => {
        if (!ref.current) return
        ref.current.getContext('2d').clearRect(0, 0, ref.current.width, ref.current.height)
      })

      toast('info', 'Monitor stopped')
    } catch (e) {
      toast('error', 'Failed to stop', e.message)
    } finally {
      setLoading(false)
    }
  }

  // ─── cleanup on unmount ───────────────────────────────────────────────────
  useEffect(() => {
    return () => {
      camWsStoppedRef.current = true // suppress any pending reconnect
      stopLiveCanvas()
      stopSendingFrames()
      if (wsRef.current) wsRef.current.close()
      if (adminWsRef.current) adminWsRef.current.close()
      if (streamRef.current) streamRef.current.getTracks().forEach(t => t.stop())
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ─── derived ──────────────────────────────────────────────────────────────
  const isLive = status.running
  const adminHasLive = isAdmin && detectionInfo != null

  return (
    <main className="page">
      <div className="container">

        {/* ── Header ────────────────────────────────────────────────── */}
        <div className="section-header">
          <h1 className="section-title">
            {isAdmin
              ? (selectedSid
                ? `👁 Monitoring: ${activeSessions.find(s => s.session_id === selectedSid)?.user_id || 'User'}`
                : 'Admin Live Monitor')
              : 'Live Monitor'}
          </h1>
          <StatusBadge running={isLive || adminHasLive} />
        </div>

        <div className="monitor-grid">

          {/* ── Video area ──────────────────────────────────────────── */}
          <div>
            <div className="video-wrapper" style={{ position: 'relative', background: '#000' }}>

              {/* Hidden video element for raw camera */}
              <video ref={videoRef} style={{ display: 'none' }} muted playsInline />

              {/* USER: raw live preview */}
              {!isAdmin && (
                <>
                  <canvas
                    ref={liveCanvasRef}
                    width={640} height={480}
                    className="video-stream"
                    style={{
                      display: isLive ? 'block' : 'none',
                      position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain'
                    }}
                  />
                  {/* USER: detection overlay (processed frames from backend) */}
                  <canvas
                    ref={detCanvasRef}
                    width={640} height={480}
                    className="video-stream"
                    style={{
                      display: isLive ? 'block' : 'none',
                      position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain',
                      opacity: 0.92
                    }}
                  />
                </>
              )}

              {/* ADMIN: broadcast stream canvas — always mounted so ref is never null */}
              {isAdmin && (
                <>
                  <canvas
                    ref={adminCanvasRef}
                    width={640} height={480}
                    className="video-stream"
                    style={{
                      width: '100%', height: '100%', objectFit: 'contain',
                      opacity: adminHasLive ? 1 : 0,
                      transition: 'opacity 0.3s'
                    }}
                  />
                </>
              )}

              {/* Offline placeholder */}
              {(!isLive && !adminHasLive) && (
                <div className="video-placeholder">
                  <div className="big-icon" style={{ fontSize: '3rem' }}>📷</div>
                  <p style={{ color: 'var(--text-muted)', fontSize: '0.9rem', marginTop: '1rem' }}>
                    {isAdmin
                      ? 'Waiting for a user to start their camera…'
                      : <>Stream offline — press <strong style={{ color: 'var(--text-primary)' }}>Start Monitor</strong> to begin</>}
                  </p>
                </div>
              )}

              {/* REC badge */}
              {(isLive || adminHasLive) && (
                <div className="video-overlay-badge">
                  <span className="badge badge-red">
                    <span className="status-dot running" /> LIVE
                  </span>
                </div>
              )}

              {/* Timestamp badge (admin only) */}
              {adminHasLive && detectionInfo?.timestamp && (
                <div style={{
                  position: 'absolute', bottom: 10, left: 12,
                  background: 'rgba(0,0,0,0.6)', color: '#0ff',
                  fontSize: '0.72rem', fontFamily: 'monospace',
                  padding: '2px 8px', borderRadius: 4
                }}>
                  {detectionInfo.timestamp} · {detectionInfo.username}
                </div>
              )}
            </div>
          </div>

          {/* ── Side Panel ──────────────────────────────────────────── */}
          <div className="monitor-controls">

            {/* Camera controls (user only or admin in local mode) */}
            {!isAdmin && (
              <div className="card control-card">
                <h3>Camera Controls</h3>
                <div className="control-buttons">
                  <button
                    id="btn-start-monitor"
                    className="btn btn-primary"
                    onClick={handleStart}
                    disabled={loading || isLive || camPermission !== 'granted'}
                    style={{ flex: 1 }}
                  >
                    {loading && !isLive ? <><span className="spinner" /> Starting…</> : '▶ Start'}
                  </button>
                  <button
                    id="btn-stop-monitor"
                    className="btn btn-danger"
                    onClick={handleStop}
                    disabled={loading || !isLive}
                    style={{ flex: 1 }}
                  >
                    {loading && isLive ? <><span className="spinner" /> Stopping…</> : '■ Stop'}
                  </button>
                </div>
                {camPermission !== 'granted' && (
                  <p style={{ fontSize: '0.78rem', color: 'var(--red)', marginTop: 8 }}>
                    ⚠ Camera permission required to stream.
                  </p>
                )}
              </div>
            )}

            {/* Admin: session selector */}
            {isAdmin && (
              <div className="card control-card">
                <h3>👥 Active User Cameras</h3>
                {activeSessions.length === 0 ? (
                  <p style={{ fontSize: '0.83rem', color: 'var(--text-muted)' }}>
                    No users are currently streaming.
                  </p>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {activeSessions.map(s => (
                      <button
                        key={s.session_id}
                        className={`btn ${selectedSid === s.session_id ? 'btn-primary' : 'btn-ghost'} btn-sm`}
                        onClick={() => setSelectedSid(prev => prev === s.session_id ? null : s.session_id)}
                        style={{ justifyContent: 'flex-start', textAlign: 'left' }}
                      >
                        <span style={{
                          display: 'inline-block', width: 8, height: 8,
                          borderRadius: '50%', background: '#22d3a0', marginRight: 8
                        }} />
                        {s.user_id || 'Unknown'} <span style={{ opacity: 0.5, fontSize: '0.7rem' }}>({s.session_id.slice(0, 8)}…)</span>
                      </button>
                    ))}
                  </div>
                )}
                {selectedSid && (
                  <button
                    className="btn btn-ghost btn-sm"
                    onClick={() => setSelectedSid(null)}
                    style={{ marginTop: 8 }}
                  >
                    Show latest stream
                  </button>
                )}
              </div>
            )}

            {/* Session info */}
            <div className="card control-card">
              <h3>Session Info</h3>
              {(status.session_id || selectedSid) ? (
                <div className="session-info">
                  <div style={{ color: 'var(--text-muted)', fontSize: '0.72rem', marginBottom: 4, textTransform: 'uppercase' }}>
                    Session ID
                  </div>
                  <code style={{ fontSize: '0.7rem', wordBreak: 'break-all' }}>
                    {selectedSid || status.session_id}
                  </code>
                </div>
              ) : (
                <p style={{ fontSize: '0.85rem' }}>No active session</p>
              )}
            </div>

            {/* Stats */}
            <div className="monitor-stats-grid">
              <div className="card stat-card">
                <div className="stat-value" style={{ color: (isLive || adminHasLive) ? 'var(--emerald)' : 'var(--text-muted)' }}>
                  {(isLive || adminHasLive) ? 'ON' : 'OFF'}
                </div>
                <div className="stat-label">Detection</div>
              </div>
            </div>

            {/* Legend */}
            <div className="card control-card" style={{ background: 'var(--cyan-dim)', borderColor: 'var(--border-accent)' }}>
              <h3 style={{ color: 'var(--cyan)' }}>Detection Legend</h3>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: '0.82rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ display: 'inline-block', width: 14, height: 14, borderRadius: 2, background: '#22c55e' }} />
                  <span><strong>Green box</strong> — Known / confirmed identity</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ display: 'inline-block', width: 14, height: 14, borderRadius: 2, background: '#ef4444' }} />
                  <span><strong>Red box</strong> — Unknown / unconfirmed face</span>
                </div>
              </div>
            </div>

          </div>
        </div>
      </div>
    </main>
  )
}