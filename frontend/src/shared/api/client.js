/**
 * api.js — All HTTP calls to the FastAPI backend.
 *
 * Vite dev proxies /api and /faces to FastAPI, so browser dev can use
 * relative paths. Packaged Electron loads from file://, so it needs an
 * explicit backend origin.
 */

const electronBridge = window.electron || {}
const isFileApp = window.location.protocol === 'file:'

export const API_BASE =
  import.meta.env.VITE_API_BASE_URL ||
  (isFileApp ? electronBridge.backendUrl || 'http://192.168.10.39:8000' : '')

export const WS_BASE =
  import.meta.env.VITE_WS_BASE_URL ||
  (isFileApp
    ? electronBridge.backendWsUrl || 'ws://192.168.10.39:8000'
    : `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}`)

const BASE = API_BASE

function getStoredUsername() {
  for (const key of ['vision_monitor_admin_user', 'vision_monitor_desktop_user', 'vm_user']) {
    try {
      const user = JSON.parse(localStorage.getItem(key) || 'null')
      if (user?.username) return user.username
    } catch {
      // Ignore corrupt local state and try the next client key.
    }
  }
  return ''
}

async function request(path, options = {}) {
  const headers = new Headers(options.headers || {})
  headers.set('X-Username', getStoredUsername())
  if (options.body && !(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
  const response = await fetch(`${BASE}/api${path}`, { ...options, headers })
  const payload = await response.json().catch(() => null)
  if (!response.ok) {
    throw new Error(payload?.detail || payload?.error || `Request failed (${response.status})`)
  }
  return payload
}

// ── Monitor ────────────────────────────────────────────────────────────────

export async function getMonitorStatus(sessionId = '') {
  const qs = sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : ''
  return request(`/monitor/status${qs}`)
}

export async function startMonitor(username, role, sessionId = null) {
  return request('/monitor/start', {
    method: 'POST',
    body: JSON.stringify({ username, role, session_id: sessionId }),
  })
}

export async function stopMonitor(sessionId = '') {
  return request('/monitor/stop', {
    method: 'POST',
    body: JSON.stringify(sessionId ? { session_id: sessionId } : {}),
  })
}

export async function getActiveSessions() {
  return request('/monitor/sessions')
}

export async function getHealth() {
  return request('/health')
}

export async function getDetectionFrames(limit = 50) {
  return request(`/frames?limit=${limit}`)
}

// ── Clusters ───────────────────────────────────────────────────────────────

export async function getClusters() {
  return request('/clusters')
}

/**
 * Merge one or more source clusters into a target cluster.
 * @param {string[]} sourceIds
 * @param {string}   targetId
 */
export async function mergeClusters(sourceIds, targetId) {
  return request('/clusters/merge', {
    method: 'POST',
    body: JSON.stringify({ source_cluster_ids: sourceIds, target_cluster_id: targetId }),
  })
}

/**
 * Rename / confirm a cluster identity.
 * @param {string} clusterId
 * @param {string} name
 */
export async function confirmCluster(clusterId, name) {
  return request('/clusters/confirm', {
    method: 'POST',
    body: JSON.stringify({ cluster_id: clusterId, name }),
  })
}

/**
 * Delete a cluster and all its associated detections and face images.
 * @param {string} clusterId
 */
export async function deleteCluster(clusterId) {
  return request(`/clusters/${clusterId}`, { method: 'DELETE' })
}

/**
 * Delete selected face samples from a cluster without deleting the cluster itself.
 * @param {string} clusterId
 * @param {string[]} signatureIds
 */
export async function deleteClusterSignatures(clusterId, signatureIds) {
  return request(`/clusters/${clusterId}/signatures`, {
    method: 'DELETE',
    body: JSON.stringify({ signature_ids: signatureIds }),
  })
}

// ── History (flat) ────────────────────────────────────────────────────────

export async function getHistory() {
  return request('/history')
}

// ── Sessions history (grouped by camera-on/off) ───────────────────────────

/**
 * Fetch all monitoring sessions with their detections grouped inside.
 * Each session has: id, device_id, start_time, end_time, duration_seconds,
 * detection_count, detections[]
 */
export async function getSessionsHistory() {
  return request('/sessions/history')
}

// ── Upload ─────────────────────────────────────────────────────────────────

/**
 * Upload an image for manual face processing.
 * @param {File} file
 */
export async function uploadImage(file) {
  const form = new FormData()
  form.append('file', file)
  return request('/upload', { method: 'POST', body: form })
}

// ── Video stream URL ───────────────────────────────────────────────────────

/** The MJPEG stream URL — used directly as an <img src> */
export const VIDEO_FEED_URL = `${BASE}/api/video_feed`

export function faceImageUrl(signatureOrFile) {
  if (!signatureOrFile) return ''
  const fileName = /\.jpg$/i.test(String(signatureOrFile))
    ? String(signatureOrFile)
    : `${signatureOrFile}.jpg`
  return `${BASE}/faces/${encodeURIComponent(fileName)}`
}
// ── Duplicate flags (weak-grey zone) ──────────────────────────────────────

/** Returns all pending weak-grey duplicate flags for admin review. */
export async function getDuplicateFlags() {
  return request('/clusters/duplicates')
}

/** Admin dismisses a flag — the two clusters are confirmed different people. */
export async function dismissDuplicateFlag(flagId) {
  return request('/clusters/duplicates/dismiss', {
    method: 'POST',
    body: JSON.stringify({ flag_id: flagId }),
  })
}

/** Admin confirms a flag — merge the two clusters. */
export async function mergeDuplicateFlag(flagId) {
  return request('/clusters/duplicates/merge', {
    method: 'POST',
    body: JSON.stringify({ flag_id: flagId }),
  })
}

export const getUsers = () => request('/admin/users')

export const getCurrentUser = () => request('/users/me')

export const setDisplayName = (userId, displayName) =>
  request(`/admin/users/${encodeURIComponent(userId)}/display_name`, {
    method: 'PUT',
    body: JSON.stringify({ user_id: userId, display_name: displayName }),
  })

export const getDeviceLog = () => request('/admin/device_log')

export const remoteStartCamera = sessionId =>
  request(`/admin/camera/${encodeURIComponent(sessionId)}/start`, { method: 'POST' })

export const remoteStopCamera = sessionId =>
  request(`/admin/camera/${encodeURIComponent(sessionId)}/stop`, { method: 'POST' })

export const getConnectedClients = () => request('/admin/connected_clients')

function computeCanvasFingerprint() {
  try {
    const canvas = document.createElement('canvas')
    canvas.width = 200
    canvas.height = 50
    const ctx = canvas.getContext('2d')
    ctx.textBaseline = 'top'
    ctx.font = '14px Arial'
    ctx.fillStyle = '#f60'
    ctx.fillRect(125, 1, 62, 20)
    ctx.fillStyle = '#069'
    ctx.fillText('VisionMonitor🔍', 2, 15)
    ctx.fillStyle = 'rgba(102, 204, 0, 0.7)'
    ctx.fillText('VisionMonitor🔍', 4, 17)
    const data = canvas.toDataURL()
    let hash = 0
    for (let index = 0; index < data.length; index += 1) {
      hash = ((hash << 5) - hash) + data.charCodeAt(index)
      hash |= 0
    }
    return Math.abs(hash).toString(16)
  } catch {
    return null
  }
}

function getWebGLRenderer() {
  try {
    const canvas = document.createElement('canvas')
    const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl')
    if (!gl) return null
    const extension = gl.getExtension('WEBGL_debug_renderer_info')
    return extension ? gl.getParameter(extension.UNMASKED_RENDERER_WEBGL) : null
  } catch {
    return null
  }
}

let fingerprintSent = false

export function sendDeviceFingerprint() {
  if (fingerprintSent) return
  fingerprintSent = true
  void fetch(`${BASE}/api/device/fingerprint`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      screen_resolution: `${window.screen.width}x${window.screen.height}`,
      color_depth: window.screen.colorDepth,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      language: navigator.language,
      platform: navigator.platform,
      user_agent: navigator.userAgent,
      cpu_cores: navigator.hardwareConcurrency || null,
      memory_gb: navigator.deviceMemory || null,
      canvas_fingerprint: computeCanvasFingerprint(),
      webgl_renderer: getWebGLRenderer(),
      touch_support: navigator.maxTouchPoints > 0,
    }),
  }).catch(() => {})
}
