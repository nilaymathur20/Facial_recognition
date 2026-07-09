import { useCallback, useEffect, useMemo, useState } from 'react'
import { getSessionsHistory } from '../../shared/api/client'
import { useToast } from '../../shared/components/Toast'

const HOURS = Array.from({ length: 24 }, (_, hour) => hour)
const RANGE_DAYS = [
  { value: 1, label: '24h' },
  { value: 7, label: '7d' },
  { value: 30, label: '30d' },
  { value: 90, label: '90d' },
]
const VIEW_MODES = [
  { value: 'hourly', label: 'Hourly' },
  { value: 'daily', label: 'Daily' },
  { value: 'monthly', label: 'Monthly' },
]
const IDENTITY_FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'known', label: 'Known' },
  { value: 'unknown', label: 'Unknown' },
]

function normalizeSession(session) {
  return {
    ...session,
    start_time: session.start_time ? session.start_time.replace(' ', 'T') : session.start_time,
    end_time: session.end_time ? session.end_time.replace(' ', 'T') : session.end_time,
    detections: (session.detections || []).map(detection => ({
      ...detection,
      timestamp: detection.timestamp ? detection.timestamp.replace(' ', 'T') : detection.timestamp,
    })),
  }
}

function cameraLabel(session) {
  return session.display_name || session.user_id || session.device_id || 'camera'
}

function formatHour(hour) {
  if (hour === 0) return '12a'
  if (hour < 12) return `${hour}a`
  if (hour === 12) return '12p'
  return `${hour - 12}p`
}

function formatDuration(seconds) {
  if (!seconds || seconds < 0) return '0m'
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.round((seconds % 3600) / 60)
  return minutes ? `${hours}h ${minutes}m` : `${hours}h`
}

function startOfDay(date) {
  const next = new Date(date)
  next.setHours(0, 0, 0, 0)
  return next
}

function monthKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

function dayKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function buildBuckets(viewMode, rangeDays) {
  const now = new Date()

  if (viewMode === 'monthly') {
    return Array.from({ length: 12 }, (_, index) => {
      const date = new Date(now.getFullYear(), now.getMonth() - 11 + index, 1)
      return {
        key: monthKey(date),
        label: date.toLocaleDateString([], { month: 'short' }),
        fullLabel: date.toLocaleDateString([], { month: 'long', year: 'numeric' }),
      }
    })
  }

  if (viewMode === 'daily') {
    const today = startOfDay(now)
    return Array.from({ length: rangeDays }, (_, index) => {
      const date = new Date(today)
      date.setDate(today.getDate() - (rangeDays - 1 - index))
      return {
        key: dayKey(date),
        label: date.toLocaleDateString([], { month: 'short', day: 'numeric' }),
        fullLabel: date.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }),
      }
    })
  }

  return HOURS.map(hour => ({
    key: String(hour),
    label: formatHour(hour),
    fullLabel: `${formatHour(hour)} hour`,
  }))
}

function bucketKeyForDate(date, viewMode) {
  if (viewMode === 'monthly') return monthKey(date)
  if (viewMode === 'daily') return dayKey(date)
  return String(date.getHours())
}

function detectionMatchesIdentity(detection, identityFilter) {
  if (identityFilter === 'known') return Boolean(detection.is_confirmed)
  if (identityFilter === 'unknown') return !detection.is_confirmed
  return true
}

function heatColor(value, maxValue) {
  if (!value || !maxValue) return 'rgba(255, 255, 255, 0.045)'
  const ratio = Math.min(value / maxValue, 1)
  if (ratio < 0.25) return 'rgba(34, 197, 94, 0.18)'
  if (ratio < 0.5) return 'rgba(34, 197, 94, 0.34)'
  if (ratio < 0.75) return 'rgba(245, 158, 11, 0.48)'
  return 'rgba(239, 68, 68, 0.68)'
}

function buildHeatmap(sessions, rangeDays, viewMode, identityFilter) {
  const buckets = buildBuckets(viewMode, rangeDays)
  const bucketLookup = new Map(buckets.map((bucket, index) => [bucket.key, index]))
  const since = viewMode === 'monthly'
    ? new Date(new Date().getFullYear(), new Date().getMonth() - 11, 1).getTime()
    : startOfDay(new Date(Date.now() - (rangeDays - 1) * 24 * 60 * 60 * 1000)).getTime()
  const rows = new Map()

  for (const session of sessions) {
    const startMs = new Date(session.start_time).getTime()
    if (Number.isNaN(startMs) || startMs < since) continue

    const matchingDetections = (session.detections || []).filter(detection => {
      const ts = new Date(detection.timestamp).getTime()
      return !Number.isNaN(ts) && ts >= since && detectionMatchesIdentity(detection, identityFilter)
    })

    if (identityFilter !== 'all' && matchingDetections.length === 0) continue

    const label = cameraLabel(session)
    if (!rows.has(label)) {
      rows.set(label, {
        id: label,
        label,
        sessions: 0,
        detections: 0,
        durationSeconds: 0,
        buckets: buckets.map(bucket => ({ ...bucket, detections: 0, sessions: 0, value: 0 })),
      })
    }

    const row = rows.get(label)
    row.sessions += 1
    row.durationSeconds += session.duration_seconds || 0
    const sessionBucketIndex = bucketLookup.get(bucketKeyForDate(new Date(startMs), viewMode))
    if (sessionBucketIndex != null && identityFilter === 'all') {
      row.buckets[sessionBucketIndex].sessions += 1
      row.buckets[sessionBucketIndex].value += 1
    }

    for (const detection of matchingDetections) {
      const ts = new Date(detection.timestamp).getTime()
      const bucketIndex = bucketLookup.get(bucketKeyForDate(new Date(ts), viewMode))
      if (bucketIndex == null) continue
      row.buckets[bucketIndex].detections += 1
      row.buckets[bucketIndex].value += 1
      row.detections += 1
    }
  }

  const orderedRows = [...rows.values()].sort((a, b) => b.detections - a.detections || b.sessions - a.sessions)
  const maxDetections = Math.max(1, ...orderedRows.flatMap(row => row.buckets.map(cell => cell.value)))
  return { rows: orderedRows, buckets, maxDetections }
}

export default function AnalyticsPage() {
  const toast = useToast()
  const [sessions, setSessions] = useState([])
  const [rangeDays, setRangeDays] = useState(7)
  const [viewMode, setViewMode] = useState('hourly')
  const [identityFilter, setIdentityFilter] = useState('all')
  const [loading, setLoading] = useState(true)
  const [lastSync, setLastSync] = useState(null)

  const fetchAnalytics = useCallback(async (silent = false) => {
    try {
      const data = await getSessionsHistory()
      setSessions((data || []).map(normalizeSession))
      setLastSync(new Date())
    } catch (error) {
      if (!silent) toast('error', 'Failed to load analytics', error.message || 'Is the backend running?')
    } finally {
      setLoading(false)
    }
  }, [toast])

  useEffect(() => {
    const initial = setTimeout(fetchAnalytics, 0)
    const poll = setInterval(() => fetchAnalytics(true), 10000)
    return () => {
      clearTimeout(initial)
      clearInterval(poll)
    }
  }, [fetchAnalytics])

  const { rows, buckets, maxDetections } = useMemo(
    () => buildHeatmap(sessions, rangeDays, viewMode, identityFilter),
    [sessions, rangeDays, viewMode, identityFilter],
  )

  const totals = useMemo(() => {
    const detections = rows.reduce((sum, row) => sum + row.detections, 0)
    const sessionCount = rows.reduce((sum, row) => sum + row.sessions, 0)
    const durationSeconds = rows.reduce((sum, row) => sum + row.durationSeconds, 0)
    const peak = rows
      .flatMap(row => row.buckets.map(cell => ({ ...cell, camera: row.label })))
      .sort((a, b) => b.value - a.value)[0]
    return { detections, sessionCount, durationSeconds, peak }
  }, [rows])

  const heatmapDescription = viewMode === 'monthly'
    ? 'Camera activity by month from recorded sessions and detections.'
    : `Camera activity by ${viewMode === 'daily' ? 'day' : 'hour'} from recorded sessions and detections.`

  return (
    <main className="page">
      <div className="container">
        <div className="section-header">
          <div>
            <h1 className="section-title">Analytics</h1>
            <p>{heatmapDescription}</p>
          </div>
          <div className="analytics-header-controls">
            <div className="analytics-range" aria-label="Analytics bucket">
              {VIEW_MODES.map(option => (
                <button
                  key={option.value}
                  type="button"
                  className={`view-toggle-btn${viewMode === option.value ? ' active' : ''}`}
                  onClick={() => setViewMode(option.value)}
                >
                  {option.label}
                </button>
              ))}
            </div>
            {viewMode !== 'monthly' && (
              <div className="analytics-range" aria-label="Analytics range">
                {RANGE_DAYS.map(option => (
                  <button
                    key={option.value}
                    type="button"
                    className={`view-toggle-btn${rangeDays === option.value ? ' active' : ''}`}
                    onClick={() => setRangeDays(option.value)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            )}
            <div className="analytics-range" aria-label="Known or unknown filter">
              {IDENTITY_FILTERS.map(option => (
                <button
                  key={option.value}
                  type="button"
                  className={`view-toggle-btn${identityFilter === option.value ? ' active' : ''}`}
                  onClick={() => setIdentityFilter(option.value)}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="stats-grid">
          <div className="card stat-card">
            <div className="stat-value">{rows.length}</div>
            <div className="stat-label">Cameras</div>
          </div>
          <div className="card stat-card">
            <div className="stat-value" style={{ color: 'var(--emerald)' }}>{totals.sessionCount}</div>
            <div className="stat-label">Sessions</div>
          </div>
          <div className="card stat-card">
            <div className="stat-value">{totals.detections}</div>
            <div className="stat-label">Detections</div>
          </div>
          <div className="card stat-card">
            <div className="stat-value" style={{ color: 'var(--amber)' }}>{formatDuration(totals.durationSeconds)}</div>
            <div className="stat-label">Camera Time</div>
          </div>
        </div>

        <div className="analytics-layout">
          <section className="card analytics-panel">
            <div className="analytics-panel-header">
              <div>
                <h3>Camera Heatmap</h3>
                {lastSync && <p>Updated {lastSync.toLocaleTimeString()} · auto-refreshes every 10s</p>}
              </div>
              <button className="btn btn-ghost btn-sm" onClick={() => fetchAnalytics()}>Refresh</button>
            </div>

            {loading ? (
              <div className="analytics-loading"><span className="spinner spinner-lg" /></div>
            ) : rows.length === 0 ? (
              <div className="empty-state analytics-empty">
                <div className="empty-icon">[]</div>
                <h3>No camera activity yet</h3>
                <p>Start the camera monitor to populate this heatmap.</p>
              </div>
            ) : (
              <div className="heatmap-scroll">
                <div className="heatmap-grid" style={{ '--heatmap-columns': buckets.length }}>
                  <div className="heatmap-corner">Camera</div>
                  {buckets.map(bucket => (
                    <div key={bucket.key} className="heatmap-hour">{bucket.label}</div>
                  ))}

                  {rows.map(row => (
                    <div className="heatmap-row" key={row.id}>
                      <div className="heatmap-camera">
                        <strong>{row.label}</strong>
                        <span>{row.sessions} sessions · {row.detections} detections</span>
                      </div>
                      {row.buckets.map(cell => {
                        return (
                          <div
                            key={cell.key}
                            className="heatmap-cell"
                            title={`${row.label}, ${cell.fullLabel}: ${cell.detections} detections, ${cell.sessions} session starts`}
                            style={{ background: heatColor(cell.value, maxDetections) }}
                          >
                            {cell.value > 0 ? cell.value : ''}
                          </div>
                        )
                      })}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>

          <aside className="analytics-side">
            <div className="side-panel-card">
              <h3>Peak Activity</h3>
              {totals.peak?.value ? (
                <div className="analytics-peak">
                  <strong>{totals.peak.camera}</strong>
                  <span>{totals.peak.label} · {totals.peak.value} events</span>
                </div>
              ) : (
                <p>No peak yet.</p>
              )}
            </div>
            <div className="side-panel-card">
              <h3>Legend</h3>
              <div className="heatmap-legend">
                <span>Low</span>
                <i style={{ background: heatColor(1, 4) }} />
                <i style={{ background: heatColor(2, 4) }} />
                <i style={{ background: heatColor(3, 4) }} />
                <i style={{ background: heatColor(4, 4) }} />
                <span>High</span>
              </div>
              <p>{identityFilter === 'all' ? 'Cell intensity combines detections and camera session starts.' : 'Cell intensity counts detections that match the selected identity type.'}</p>
            </div>
          </aside>
        </div>
      </div>
    </main>
  )
}
