/**
 * api.js — All HTTP calls to the FastAPI backend.
 *
 * Because Vite proxies /api and /faces to http://localhost:8000,
 * we use relative paths here — no hardcoded origins needed.
 */

const BASE = ''

// ── Monitor ────────────────────────────────────────────────────────────────

export async function getMonitorStatus() {
  const res = await fetch(`${BASE}/api/monitor/status`)
  if (!res.ok) throw new Error('Failed to fetch monitor status')
  return res.json()
}

export async function startMonitor(username, role) {
  const res = await fetch(`${BASE}/api/monitor/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, role }),
  })
  if (!res.ok) throw new Error('Failed to start monitor')
  return res.json()
}

export async function stopMonitor() {
  const res = await fetch(`${BASE}/api/monitor/stop`, { method: 'POST' })
  if (!res.ok) throw new Error('Failed to stop monitor')
  return res.json()
}

export async function getActiveSessions() {
  const res = await fetch(`${BASE}/api/monitor/sessions`)
  if (!res.ok) throw new Error('Failed to fetch active sessions')
  return res.json()
}

// ── Clusters ───────────────────────────────────────────────────────────────

export async function getClusters() {
  const res = await fetch(`${BASE}/api/clusters`)
  if (!res.ok) throw new Error('Failed to fetch clusters')
  return res.json()
}

/**
 * Merge one or more source clusters into a target cluster.
 * @param {string[]} sourceIds
 * @param {string}   targetId
 */
export async function mergeClusters(sourceIds, targetId) {
  const res = await fetch(`${BASE}/api/clusters/merge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source_cluster_ids: sourceIds, target_cluster_id: targetId }),
  })
  if (!res.ok) throw new Error('Failed to merge clusters')
  return res.json()
}

/**
 * Rename / confirm a cluster identity.
 * @param {string} clusterId
 * @param {string} name
 */
export async function confirmCluster(clusterId, name) {
  const res = await fetch(`${BASE}/api/clusters/confirm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cluster_id: clusterId, name }),
  })
  if (!res.ok) throw new Error('Failed to confirm cluster')
  return res.json()
}

/**
 * Delete a cluster and all its associated detections and face images.
 * @param {string} clusterId
 */
export async function deleteCluster(clusterId) {
  const res = await fetch(`${BASE}/api/clusters/${clusterId}`, { method: 'DELETE' })
  if (!res.ok) throw new Error('Failed to delete cluster')
  return res.json()
}

// ── History (flat) ────────────────────────────────────────────────────────

export async function getHistory() {
  const res = await fetch(`${BASE}/api/history`)
  if (!res.ok) throw new Error('Failed to fetch history')
  return res.json()
}

// ── Sessions history (grouped by camera-on/off) ───────────────────────────

/**
 * Fetch all monitoring sessions with their detections grouped inside.
 * Each session has: id, device_id, start_time, end_time, duration_seconds,
 * detection_count, detections[]
 */
export async function getSessionsHistory() {
  const res = await fetch(`${BASE}/api/sessions/history`)
  if (!res.ok) throw new Error('Failed to fetch sessions history')
  return res.json()
}

// ── Upload ─────────────────────────────────────────────────────────────────

/**
 * Upload an image for manual face processing.
 * @param {File} file
 */
export async function uploadImage(file) {
  const form = new FormData()
  form.append('file', file)
  const res = await fetch(`${BASE}/api/upload`, { method: 'POST', body: form })
  if (!res.ok) throw new Error('Upload failed')
  return res.json()
}

// ── Video stream URL ───────────────────────────────────────────────────────

/** The MJPEG stream URL — used directly as an <img src> */
export const VIDEO_FEED_URL = `${BASE}/api/video_feed`