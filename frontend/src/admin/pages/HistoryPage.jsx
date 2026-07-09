/**
 * HistoryPage.jsx — Detection history with session grouping (camera-on/off)
 * and per-person time-interval grouping within each session.
 *
 * Two views:
 *   1. Session View — each camera run shown as a distinct block
 *   2. Classic View — the original flat timeline
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { faceImageUrl, getClusters, getHistory, getSessionsHistory } from '../../shared/api/client'
import { useToast } from '../../shared/components/Toast'
import ExportReport from './ExportReport'

const USER_LABELS = {
  admin: 'Admin',
  user: 'User',
  user1: 'User 1',
  user2: 'User 2',
  user3: 'User 3',
}

function userLabel(userId) {
  return USER_LABELS[userId] || userId || 'User'
}


// ── helpers ──────────────────────────────────────────────────────────────────

function ConfidenceBar({ score }) {
  const pct = Math.round(score * 100)
  const color = pct >= 80 ? 'var(--emerald)' : pct >= 60 ? 'var(--amber, #f59e0b)' : 'var(--red, #ef4444)'
  return (
    <div className="flex" style={{ alignItems: 'center', gap: 6 }}>
      <div style={{ flex: 1, height: 6, background: 'var(--surface-2)', borderRadius: 99, overflow: 'hidden' }}>
        <div style={{ width: `${pct}%`, height: '100%', background: color, borderRadius: 99, transition: 'width .3s' }} />
      </div>
      <span style={{ fontSize: '0.75rem', color, fontFamily: 'var(--font-mono)', minWidth: 32 }}>{pct}%</span>
    </div>
  )
}

/** Group a flat list of detections by person, then bucket consecutive
 *  detections of the same person within INTERVAL_MINUTES into one span. */
function groupByPersonAndTime(rows, intervalMinutes) {
  const byPerson = {}
  const chronologicalRows = [...rows].sort(
    (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
  )

  for (const row of chronologicalRows) {
    const ts = new Date(row.timestamp).getTime()
    if (isNaN(ts)) continue
    if (!byPerson[row.cluster_id]) byPerson[row.cluster_id] = []
    const spans = byPerson[row.cluster_id]
    const last = spans[spans.length - 1]
    if (last && ts - last.lastMs >= 0 && ts - last.lastMs <= intervalMinutes * 60 * 1000) {
      last.lastMs = ts
      last.scoreSum += row.score
      last.count += 1
      last.rows.push(row)
    } else {
      spans.push({
        cluster_id: row.cluster_id,
        cluster_name: row.cluster_name,
        is_confirmed: row.is_confirmed,
        firstMs: ts,
        lastMs: ts,
        scoreSum: row.score,
        count: 1,
        rows: [row],
      })
    }
  }
  return Object.values(byPerson).flat().sort((a, b) => b.firstMs - a.firstMs)
}

/** Bucket spans by calendar day. */
function groupByDay(spans) {
  const days = {}
  for (const span of spans) {
    const d = new Date(span.firstMs)
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    if (!days[key]) days[key] = { label: formatDayLabel(span.firstMs), key, spans: [] }
    days[key].spans.push(span)
  }
  return Object.values(days)
}

function groupSessionsByDay(sessions) {
  const days = {}
  for (const s of sessions) {
    const startMs = new Date(s.start_time).getTime()
    if (isNaN(startMs)) continue
    const d = new Date(startMs)
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    if (!days[key]) days[key] = { label: formatDayLabel(startMs), key, sessions: [] }
    days[key].sessions.push(s)
  }
  return Object.values(days)
}

function formatDayLabel(ms) {
  const d = new Date(ms)
  const now = new Date()
  const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1)
  if (d.toDateString() === now.toDateString()) return 'Today'
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday'
  return d.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
}

function formatTime(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function formatDateTime(ms) {
  return new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function durationLabel(firstMs, lastMs) {
  const sec = Math.round((lastMs - firstMs) / 1000)
  if (sec < 60) return `${sec}s`
  if (sec < 3600) return `${Math.round(sec / 60)}m`
  const hours = Math.floor(sec / 3600)
  const mins = Math.round((sec % 3600) / 60)
  return `${hours}h ${mins}m`
}


// ── PersonSpanCard ────────────────────────────────────────────────────────────

function ClusterHoverPreview({ span, cluster }) {
  const signatures = cluster?.signatures || []
  const seenImages = new Set()
  const previewSigs = [
    ...(cluster?.thumbnail_candidates || []),
    ...signatures,
  ].filter(value => {
    if (!value) return false
    const key = String(value).replace(/\.jpg$/i, '').toLowerCase()
    if (seenImages.has(key)) return false
    seenImages.add(key)
    return true
  }).slice(0, 3)
  const displayName = span.is_confirmed ? span.cluster_name : 'Unknown'

  return (
    <span className="history-cluster-preview" role="tooltip">
      <span className="history-cluster-preview-media">
        {previewSigs.length > 0 ? (
          previewSigs.map((sigId, index) => (
            <img
              key={sigId}
              src={faceImageUrl(sigId)}
              alt={`${displayName} sample ${index + 1}`}
              onError={e => {
                e.currentTarget.style.display = 'none'
              }}
            />
          ))
        ) : (
          <span className="history-cluster-preview-empty">[face]</span>
        )}
      </span>
      <span className="history-cluster-preview-body">
        <strong>{displayName}</strong>
        <span>{signatures.length} sample{signatures.length !== 1 ? 's' : ''}</span>
        <code>{span.cluster_id?.slice(0, 12) || 'unknown'}</code>
      </span>
    </span>
  )
}

function PersonSpanCard({ span, expanded, onToggle, cluster }) {
  const avgScore = span.scoreSum / span.count
  const isKnown = span.is_confirmed
  const accent = isKnown ? 'var(--emerald)' : 'var(--red, #ef4444)'

  return (
    <div
      style={{
        background: 'var(--surface)',
        border: `1px solid ${expanded ? accent : 'var(--border)'}`,
        borderLeft: `3px solid ${accent}`,
        borderRadius: 8,
        overflow: 'visible',
        transition: 'border-color .15s',
      }}
    >
      <button
        className="history-person-row"
        onClick={onToggle}
        style={{
          width: '100%', display: 'flex', alignItems: 'center',
          gap: 12, padding: '10px 14px', background: 'none',
          border: 'none', cursor: 'pointer', textAlign: 'left',
        }}
      >
        <span style={{ width: 8, height: 8, borderRadius: '50%', background: accent, flexShrink: 0 }} />
        <span style={{
          fontWeight: 600, fontSize: '0.9rem',
          color: isKnown ? 'var(--text-primary)' : 'var(--text-muted)',
          minWidth: 110,
        }}>
          {isKnown ? span.cluster_name : 'Unknown'}
        </span>
        <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)', fontFamily: 'var(--font-mono)', flex: 1 }}>
          {formatDateTime(span.firstMs)}
          {span.firstMs !== span.lastMs && (
            <span> → {formatTime(span.lastMs)} <span style={{ color: 'var(--cyan)' }}>({durationLabel(span.firstMs, span.lastMs)})</span></span>
          )}
        </span>
        <span style={{
          fontSize: '0.72rem', fontFamily: 'var(--font-mono)',
          background: 'var(--surface-2)', color: 'var(--text-muted)',
          borderRadius: 99, padding: '2px 8px', flexShrink: 0,
        }}>
          {span.count}× · {Math.round(avgScore * 100)}%
        </span>
        <span style={{ color: 'var(--text-muted)', fontSize: '0.75rem', flexShrink: 0, transform: expanded ? 'rotate(180deg)' : 'none', transition: 'transform .15s' }}>▼</span>
        <ClusterHoverPreview span={span} cluster={cluster} />
      </button>

      {expanded && (
        <div style={{ borderTop: '1px solid var(--border)', padding: '8px 14px 12px' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem' }}>
            <thead>
              <tr style={{ color: 'var(--text-muted)', textAlign: 'left' }}>
                <th style={{ padding: '4px 8px 6px 0', fontWeight: 500 }}>Time</th>
                <th style={{ padding: '4px 8px 6px', fontWeight: 500 }}>Confidence</th>
                <th style={{ padding: '4px 0 6px 8px', fontWeight: 500, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)', fontSize: '0.7rem' }}>ID</th>
              </tr>
            </thead>
            <tbody>
              {span.rows.map(r => (
                <tr key={r.id} style={{ borderTop: '1px solid var(--border)' }}>
                  <td style={{ padding: '5px 8px 5px 0', fontFamily: 'var(--font-mono)', color: 'var(--text-muted)' }}>
                    {new Date(r.timestamp).toLocaleTimeString()}
                  </td>
                  <td style={{ padding: '5px 8px' }}>
                    <ConfidenceBar score={r.score} />
                  </td>
                  <td style={{ padding: '5px 0 5px 8px', fontFamily: 'var(--font-mono)', color: 'var(--text-muted)', fontSize: '0.7rem' }}>
                    {r.id?.slice(0, 8)}…
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}


// ── Session Block ────────────────────────────────────────────────────────────

function SessionBlock({
  session,
  intervalMinutes,
  expandedSession,
  onToggleSession,
  clustersById,
  expandedSpans,
  onToggleSpan,
}) {
  const startMs = new Date(session.start_time).getTime()
  const fallbackEndMs = startMs + ((session.duration_seconds || 0) * 1000)
  const endMs = session.end_time ? new Date(session.end_time).getTime() : fallbackEndMs
  const isActive = !session.end_time
  const durationSec = session.duration_seconds != null
    ? session.duration_seconds
    : (endMs - startMs) / 1000

  const spans = groupByPersonAndTime(session.detections || [], intervalMinutes)
  const knownSpans = spans.filter(s => s.is_confirmed)
  const unknownSpans = spans.filter(s => !s.is_confirmed)

  const sessionKey = session.id
  const open = expandedSession === sessionKey

  return (
    <div className={`session-card${isActive ? ' live' : ''}`}>
      {/* Session header — always visible */}
      <button
        className="session-card-header"
        onClick={() => onToggleSession(sessionKey)}
      >
        {/* Live indicator */}
        {isActive ? (
          <span className="session-live-dot" />
        ) : (
          <span className="session-stopped-dot" />
        )}

        <div style={{ flex: 1, minWidth: 0 }}>
          {/* Session time range */}
          <div className={`session-time-title${isActive ? ' live' : ''}`}>
            {formatTime(startMs)}
            {isActive ? <span> ◉ LIVE</span> : <span> → {formatTime(endMs)}</span>}
          </div>
          <div className="session-meta-row">
            <span>{session.display_name || userLabel(session.user_id)}</span>
            <span> {session.device_id || 'camera'}</span>
            <span> {durationLabel(0, durationSec * 1000)}</span>
            <span> {session.detection_count} detections</span>
            <span> {knownSpans.length} known · {unknownSpans.length} unknown</span>
          </div>
        </div>

        <span style={{ color: 'var(--text-muted)', fontSize: '0.75rem', transform: open ? 'rotate(180deg)' : 'none', transition: 'transform .15s' }}>▼</span>
      </button>

      {/* Expanded: person spans within this session */}
      {open && (
        <div className="session-body">
          {spans.length === 0 ? (
            <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem', textAlign: 'center', padding: '20px 0' }}>
              No detections in this session
            </p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {spans.map(span => {
                const key = `${span.cluster_id}-${span.firstMs}`
                return (
                  <PersonSpanCard
                    key={key}
                    span={span}
                    cluster={clustersById[span.cluster_id]}
                    expanded={Boolean(expandedSpans[key])}
                    onToggle={() => onToggleSpan(key)}
                  />
                )
              })}
            </div>
          )}
        </div>
      )}
    </div>
  )
}


// ── Main page ─────────────────────────────────────────────────────────────────


export default function HistoryPage({ user }) {
  const toast = useToast()
  const [view, setView] = useState('sessions')   // 'sessions' | 'classic'
  const [rows, setRows] = useState([])            // flat rows (classic view)
  const [sessions, setSessions] = useState([])    // session-grouped data
  const [loading, setLoading] = useState(true)
  const [lastSync, setLastSync] = useState(null)
  const [tab, setTab] = useState('all')
  const [filter, setFilter] = useState('')
  const [interval] = useState(10)
  const [expanded, setExpanded] = useState({})
  const [expandedSession, setExpandedSession] = useState(null)
  const [showExport, setShowExport] = useState(false)
  const [clustersById, setClustersById] = useState({})
  const pollRef = useRef(null)
  const clusterPollRef = useRef(null)

  const fetchHistory = useCallback(async (silent = false) => {
    try {
      if (view === 'sessions') {
        const data = await getSessionsHistory()
        // Normalise timestamps
        const norm = (data || []).map(s => ({
          ...s,
          start_time: s.start_time ? s.start_time.replace(' ', 'T') : s.start_time,
          end_time: s.end_time ? s.end_time.replace(' ', 'T') : s.end_time,
          detections: (s.detections || []).map(d => ({
            ...d,
            timestamp: d.timestamp ? d.timestamp.replace(' ', 'T') : d.timestamp,
          }))
        }))
        setSessions(norm)
      } else {
        const data = await getHistory()
        const normalised = (data || []).map(r => ({
          ...r,
          timestamp: r.timestamp ? r.timestamp.replace(' ', 'T') : r.timestamp,
        }))
        setRows(normalised)
      }
      setLastSync(new Date())
    } catch (e) {
      if (!silent) toast('error', 'Failed to load history', e.message || 'Is the backend running?')
    } finally {
      setLoading(false)
    }
  }, [toast, view])

  const fetchClusterPreviews = useCallback(async () => {
    try {
      const data = await getClusters()
      const next = {}
      for (const cluster of data || []) {
        next[cluster.id] = cluster
      }
      setClustersById(next)
    } catch {
      // History still works without previews.
    }
  }, [])

  useEffect(() => {
    const initial = setTimeout(fetchHistory, 0)
    const initialClusters = setTimeout(fetchClusterPreviews, 0)
    const poll = setInterval(() => fetchHistory(true), 5000)
    const clusterPoll = setInterval(fetchClusterPreviews, 15000)
    pollRef.current = poll
    clusterPollRef.current = clusterPoll
    return () => {
      clearTimeout(initial)
      clearTimeout(initialClusters)
      clearInterval(poll)
      clearInterval(clusterPoll)
    }
  }, [fetchHistory, fetchClusterPreviews])

  // ── Classic view derived data ──────────────────────────────────────
  const tabFiltered = rows.filter(r => {
    if (tab === 'known') return r.is_confirmed
    if (tab === 'unknown') return !r.is_confirmed
    return true
  })
  const nameFiltered = tabFiltered.filter(r =>
    !filter ||
    (r.cluster_name || '').toLowerCase().includes(filter.toLowerCase()) ||
    (r.cluster_id || '').toLowerCase().includes(filter.toLowerCase())
  )
  const spans = groupByPersonAndTime(nameFiltered, interval)

  // ── Session view derived data ──────────────────────────────────────
  const filteredSessions = sessions.filter(s => {
    if (!filter) return true
    const q = filter.toLowerCase()
    // Filter sessions that contain a person matching the search
    return (s.detections || []).some(d =>
      (d.cluster_name || '').toLowerCase().includes(q) ||
      (d.cluster_id || '').toLowerCase().includes(q)
    )
  })

  // ── Stats ─────────────────────────────────────────────────────────
  const allDetections = view === 'sessions'
    ? sessions.flatMap(s => s.detections || [])
    : rows
  const knownCount = allDetections.filter(r => r.is_confirmed).length
  const unknownCount = allDetections.filter(r => !r.is_confirmed).length
  const uniqueKnown = new Set(allDetections.filter(r => r.is_confirmed).map(r => r.cluster_id)).size
  const uniqueUnknown = new Set(allDetections.filter(r => !r.is_confirmed).map(r => r.cluster_id)).size

  function toggleSpan(key) {
    setExpanded(e => ({ ...e, [key]: !e[key] }))
  }

  function toggleSession(sessionKey) {
    setExpandedSession(prev => prev === sessionKey ? null : sessionKey)
  }


  return (
    <main className="page">
      <div className="container">

        {/* ── Stats ── */}
        <div className="stats-grid" style={{
          display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
          gap: 'var(--sp-4)', marginBottom: 'var(--sp-6)',
        }}>
          <div className="card stat-card">
            <div className="stat-value">{view === 'sessions' ? sessions.length : rows.length}</div>
            <div className="stat-label">{view === 'sessions' ? 'Sessions' : 'Total Detections'}</div>
          </div>
          <div className="card stat-card">
            <div className="stat-value" style={{ color: 'var(--emerald)' }}>{uniqueKnown}</div>
            <div className="stat-label">Known Identities</div>
          </div>
          <div className="card stat-card">
            <div className="stat-value" style={{ color: 'var(--red, #ef4444)' }}>{uniqueUnknown}</div>
            <div className="stat-label">Unknown Identities</div>
          </div>
          <div className="card stat-card">
            <div className="stat-value">{view === 'sessions' ? allDetections.length : spans.length}</div>
            <div className="stat-label">{view === 'sessions' ? 'Total Detections' : 'Grouped Spans'}</div>
          </div>
        </div>

        {/* ── Controls ── */}
        <div className="history-controls">
          <div className="history-control-left">
            <div className="view-toggle-group" aria-label="History view">
              <button
                type="button"
                className={`view-toggle-btn${view === 'sessions' ? ' active' : ''}`}
                onClick={() => setView('sessions')}
              >
                Session View
              </button>
              <button
                type="button"
                className={`view-toggle-btn${view === 'classic' ? ' active' : ''}`}
                onClick={() => setView('classic')}
              >
                Timeline View
              </button>
            </div>

            {view === 'classic' && (
              <div className="history-filter-tabs" aria-label="Detection filter">
                <button
                  type="button"
                  className={`history-filter-tab${tab === 'all' ? ' active' : ''}`}
                  onClick={() => setTab('all')}
                >
                  All <span>{rows.length}</span>
                </button>
                <button
                  type="button"
                  className={`history-filter-tab${tab === 'known' ? ' active' : ''}`}
                  onClick={() => setTab('known')}
                >
                  Known <span>{knownCount}</span>
                </button>
                <button
                  type="button"
                  className={`history-filter-tab${tab === 'unknown' ? ' active' : ''}`}
                  onClick={() => setTab('unknown')}
                >
                  Unknown <span>{unknownCount}</span>
                </button>
              </div>
            )}
          </div>
              <button
      className="btn btn-ghost"
      style={{ justifyContent: 'space-between' }}
      onClick={() => setShowExport(true)}
    >
      <span> Export Reports</span>
      <span>›</span>
    </button>


          <div className="history-control-right">
            <input
              className="input history-search-input"
              placeholder={view === 'sessions' ? 'Search sessions…' : 'Filter by name…'}
              value={filter}
              onChange={e => setFilter(e.target.value)}
            />

            <button className="btn btn-ghost btn-sm" onClick={() => fetchHistory()}>Refresh</button>
          </div>
        </div>

        {lastSync && (
          <p className="history-meta" style={{ marginBottom: 'var(--sp-4)' }}>
            Last updated: {lastSync.toLocaleTimeString()} · auto-refreshes every 5s
          </p>
        )}

        {/* ── Content ── */}
        {loading ? (
          <div style={{ display: 'flex', justifyContent: 'center', padding: 'var(--sp-12)' }}>
            <span className="spinner spinner-lg" />
          </div>
        ) : view === 'sessions' ? (
          /* ════════════════ Session View ════════════════ */
          filteredSessions.length === 0 ? (
            <div className="empty-state card">
              <div className="empty-icon">[]</div>
              <h3>{filter ? 'No sessions match your filter' : 'No camera sessions yet'}</h3>
              <p>{filter ? 'Try a different search term.' : 'Start the camera monitor to begin recording sessions.'}</p>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              {groupSessionsByDay(filteredSessions).map(day => (
                <div key={day.key}>
                  {/* Day header */}
                  <div style={{
                    display: 'flex', alignItems: 'center', gap: 12,
                    marginBottom: 10,
                  }}>
                    <span className="day-header-label">
                      {day.label}
                    </span>
                    <div style={{ flex: 1, height: 1, background: 'var(--border)' }} />
                    <span className="day-header-count">
                      {day.sessions.length} session{day.sessions.length !== 1 ? 's' : ''}
                    </span>
                  </div>

                  {/* Session cards */}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {day.sessions.map(s => (
                      <SessionBlock
                        key={s.id}
                        session={s}
                        intervalMinutes={interval}
                        expandedSession={expandedSession}
                        onToggleSession={toggleSession}
                        clustersById={clustersById}
                        expandedSpans={expanded}
                        onToggleSpan={toggleSpan}
                      />
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )
        ) : (
          /* ════════════════ Classic View ════════════════ */
          spans.length === 0 ? (
            <div className="empty-state card">
              <div className="empty-icon">[--]</div>
              <h3>{filter || tab !== 'all' ? 'No results match your filter' : 'No detections yet'}</h3>
              <p>{filter || tab !== 'all' ? 'Try adjusting the filter or tab.' : 'Start the monitor or upload an image.'}</p>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
              {groupByDay(spans).map(day => (
                <div key={day.key}>
                  <div style={{
                    display: 'flex', alignItems: 'center', gap: 12,
                    marginBottom: 8,
                  }}>
                    <span className="day-header-label">
                      {day.label}
                    </span>
                    <div style={{ flex: 1, height: 1, background: 'var(--border)' }} />
                    <span className="day-header-count">
                      {day.spans.length} span{day.spans.length !== 1 ? 's' : ''} · {day.spans.reduce((s, sp) => s + sp.count, 0)} detections
                    </span>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {day.spans.map(span => {
                      const key = `${span.cluster_id}-${span.firstMs}`
                      return (
                        <PersonSpanCard
                          key={key}
                          span={span}
                          cluster={clustersById[span.cluster_id]}
                          expanded={!!expanded[key]}
                          onToggle={() => toggleSpan(key)}
                        />
                      )
                    })}
                  </div>
                </div>
              ))}
            </div>
          )
        )}
      </div>
      {showExport && (
        <ExportReport
          user={user}
          modal
          onClose={() => setShowExport(false)}
        />
      )}
    </main>
  )
}
