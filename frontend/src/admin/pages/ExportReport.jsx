import { useCallback, useEffect, useMemo, useState } from 'react'
import { getActiveSessions, getClusters, getDetectionFrames, getHealth, getHistory, getMonitorStatus, getSessionsHistory } from '../../shared/api/client'
import { useToast } from '../../shared/components/Toast'

function formatDateTime(value) {
  if (!value) return '-'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

function toDateInput(value) {
  if (!value) return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10)
}

function escapeCsv(value) {
  if (value == null) return ''
  const text = String(value)
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
}

function buildCsv(rows, userBySessionId) {
  const header = ['timestamp', 'user', 'cluster_name', 'cluster_id', 'confidence', 'session_id', 'confirmed']
  const body = rows.map(row => [
    row.timestamp,
    userBySessionId[row.session_id] || 'Unknown',
    row.cluster_name || 'Unknown',
    row.cluster_id,
    row.score,
    row.session_id,
    row.is_confirmed ? 'yes' : 'no',
  ])
  return [header, ...body].map(row => row.map(escapeCsv).join(',')).join('\n')
}

function buildExcelHtml(rows, userBySessionId, payload) {
  const summaryRows = Object.entries(payload.summary || {})
    .map(([key, value]) => `<tr><td>${escapeHtml(key)}</td><td>${escapeHtml(value)}</td></tr>`)
    .join('')

  const dataRows = rows.map(row => `
    <tr>
      <td>${escapeHtml(formatDateTime(row.timestamp))}</td>
      <td>${escapeHtml(userBySessionId[row.session_id] || 'Unknown')}</td>
      <td>${escapeHtml(row.cluster_name || 'Unknown')}</td>
      <td>${escapeHtml(row.cluster_id || '')}</td>
      <td>${escapeHtml(((row.score || 0) * 100).toFixed(1))}%</td>
      <td>${escapeHtml(row.session_id || '')}</td>
      <td>${escapeHtml(row.is_confirmed ? 'Yes' : 'No')}</td>
    </tr>
  `).join('')

  return `
    <html>
      <head>
        <meta charset="UTF-8" />
        <style>
          table { border-collapse: collapse; width: 100%; }
          th, td { border: 1px solid #999; padding: 8px; text-align: left; }
          th { background: #e5e7eb; }
        </style>
      </head>
      <body>
        <h2>Vision Monitor Report</h2>
        <p>Generated: ${escapeHtml(formatDateTime(payload.generated_at))}</p>
        <h3>Summary</h3>
        <table>${summaryRows}</table>
        <h3>Detections</h3>
        <table>
          <thead>
            <tr><th>Time</th><th>User</th><th>Name</th><th>Cluster</th><th>Confidence</th><th>Session</th><th>Confirmed</th></tr>
          </thead>
          <tbody>${dataRows}</tbody>
        </table>
      </body>
    </html>
  `
}

function printPdfReport(rows, userBySessionId, payload) {
  const dataRows = rows.map(row => `
    <tr>
      <td>${escapeHtml(formatDateTime(row.timestamp))}</td>
      <td>${escapeHtml(userBySessionId[row.session_id] || 'Unknown')}</td>
      <td>${escapeHtml(row.cluster_name || 'Unknown')}</td>
      <td>${escapeHtml(((row.score || 0) * 100).toFixed(1))}%</td>
      <td>${escapeHtml(row.session_id?.slice(0, 10) || '')}</td>
    </tr>
  `).join('')

  const win = window.open('', '_blank')
  if (!win) return false
  win.document.write(`
    <html>
      <head>
        <title>Vision Monitor Report</title>
        <style>
          body { font-family: Arial, sans-serif; margin: 24px; color: #111827; }
          h1 { margin-bottom: 4px; }
          .meta { color: #4b5563; margin-bottom: 18px; }
          .summary { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin-bottom: 18px; }
          .metric { border: 1px solid #d1d5db; padding: 10px; border-radius: 6px; }
          .metric span { display: block; color: #6b7280; font-size: 12px; }
          .metric strong { font-size: 22px; }
          table { border-collapse: collapse; width: 100%; font-size: 12px; }
          th, td { border-bottom: 1px solid #d1d5db; padding: 8px; text-align: left; }
          th { background: #f3f4f6; }
          @media print { button { display: none; } }
        </style>
      </head>
      <body>
        <button onclick="window.print()">Print / Save PDF</button>
        <h1>Vision Monitor Report</h1>
        <div class="meta">Generated ${escapeHtml(formatDateTime(payload.generated_at))} by ${escapeHtml(payload.generated_by)}</div>
        <div class="summary">
          <div class="metric"><span>Detections</span><strong>${escapeHtml(payload.summary.detection_count)}</strong></div>
          <div class="metric"><span>Clusters</span><strong>${escapeHtml(payload.summary.cluster_count)}</strong></div>
          <div class="metric"><span>Confirmed</span><strong>${escapeHtml(payload.summary.confirmed_cluster_count)}</strong></div>
          <div class="metric"><span>Avg Confidence</span><strong>${escapeHtml((payload.summary.average_confidence * 100).toFixed(1))}%</strong></div>
        </div>
        <table>
          <thead><tr><th>Time</th><th>User</th><th>Name</th><th>Confidence</th><th>Session</th></tr></thead>
          <tbody>${dataRows}</tbody>
        </table>
      </body>
    </html>
  `)
  win.document.close()
  win.focus()
  win.print()
  return true
}

function downloadFile(filename, content, type) {
  const blob = new Blob([content], { type })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

export default function ExportReport({ user, modal = false, onClose }) {
  const toast = useToast()
  const [history, setHistory] = useState([])
  const [clusters, setClusters] = useState([])
  const [sessions, setSessions] = useState([])
  const [activeSessions, setActiveSessions] = useState([])
  const [monitorStatus, setMonitorStatus] = useState(null)
  const [health, setHealth] = useState(null)
  const [frames, setFrames] = useState([])
  const [loading, setLoading] = useState(true)
  const [nameFilter, setNameFilter] = useState('all')
  const [userFilter, setUserFilter] = useState('all')
  const [fromDate, setFromDate] = useState('')
  const [toDate, setToDate] = useState('')
  const [format, setFormat] = useState('json')
  const [includeFrames, setIncludeFrames] = useState(false)

  useEffect(() => {
    if (!modal) return undefined
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previousOverflow
    }
  }, [modal])

  const loadData = useCallback(async () => {
    setLoading(true)
    try {
      const [historyData, clusterData, sessionData, activeData, statusData, healthData, frameData] = await Promise.all([
        getHistory(),
        getClusters(),
        getSessionsHistory(),
        getActiveSessions(),
        getMonitorStatus(),
        getHealth(),
        getDetectionFrames(100),
      ])
      const nextHistory = Array.isArray(historyData) ? historyData : []
      setHistory(nextHistory)
      setClusters(Array.isArray(clusterData) ? clusterData : [])
      setSessions(Array.isArray(sessionData) ? sessionData : [])
      setActiveSessions(Array.isArray(activeData) ? activeData : [])
      setMonitorStatus(statusData)
      setHealth(healthData)
      setFrames(Array.isArray(frameData) ? frameData : [])
      if (!fromDate && !toDate && nextHistory.length) {
        const times = nextHistory
          .map(item => new Date(item.timestamp).getTime())
          .filter(time => !Number.isNaN(time))
        if (times.length) {
          setFromDate(toDateInput(Math.min(...times)))
          setToDate(toDateInput(Math.max(...times)))
        }
      }
    } catch (err) {
      toast('error', 'Report load failed', err.message || 'Could not load report data')
    } finally {
      setLoading(false)
    }
  }, [fromDate, toDate, toast])

  useEffect(() => {
    const initial = setTimeout(loadData, 0)
    return () => clearTimeout(initial)
  }, [loadData])

  const userBySessionId = useMemo(() => {
    const lookup = {}
    sessions.forEach(session => {
      lookup[session.id] = session.display_name || session.user_id || session.username || session.device_id || 'Unknown'
    })
    activeSessions.forEach(session => {
      lookup[session.session_id || session.id] = session.display_name || session.user_id || session.username || 'Unknown'
    })
    return lookup
  }, [activeSessions, sessions])

  const filteredHistory = useMemo(() => {
    const fromMs = fromDate ? new Date(`${fromDate}T00:00:00`).getTime() : null
    const toMs = toDate ? new Date(`${toDate}T23:59:59.999`).getTime() : null

    return history.filter(item => {
      const itemMs = new Date(item.timestamp).getTime()
      if (fromMs && itemMs < fromMs) return false
      if (toMs && itemMs > toMs) return false
      const itemName = item.cluster_name || 'Unknown'
      const itemUser = userBySessionId[item.session_id] || 'Unknown'
      if (nameFilter !== 'all' && itemName !== nameFilter) return false
      if (userFilter !== 'all' && itemUser !== userFilter) return false
      return true
    })
  }, [history, nameFilter, userFilter, fromDate, toDate, userBySessionId])

  const availableNames = useMemo(() => {
    const names = new Set(history.map(item => item.cluster_name || 'Unknown'))
    return Array.from(names).sort((a, b) => a.localeCompare(b))
  }, [history])

  const availableUsers = useMemo(() => {
    const users = new Set()
    history.forEach(item => users.add(userBySessionId[item.session_id] || 'Unknown'))
    return Array.from(users).sort((a, b) => a.localeCompare(b))
  }, [history, userBySessionId])

  const stats = useMemo(() => {
    const confirmed = clusters.filter(cluster => cluster.is_confirmed).length
    const unknown = filteredHistory.filter(item => !item.cluster_name || item.cluster_name === 'Unknown').length
    const avgConfidence = filteredHistory.length
      ? filteredHistory.reduce((sum, item) => sum + Number(item.score || 0), 0) / filteredHistory.length
      : 0
    return {
      detections: filteredHistory.length,
      clusters: clusters.length,
      confirmed,
      unknown,
      sessions: sessions.length,
      activeSessions: activeSessions.length,
      avgConfidence,
    }
  }, [activeSessions.length, clusters, filteredHistory, sessions.length])

  const payload = useMemo(() => ({
    generated_at: new Date().toISOString(),
    generated_by: user?.username || 'unknown',
    filters: { selected_name: nameFilter, selected_user: userFilter, from_date: fromDate, to_date: toDate },
    monitor: monitorStatus,
    system: health,
    summary: {
      detection_count: stats.detections,
      cluster_count: stats.clusters,
      confirmed_cluster_count: stats.confirmed,
      unknown_detection_count: stats.unknown,
      session_count: stats.sessions,
      active_session_count: stats.activeSessions,
      average_confidence: Number(stats.avgConfidence.toFixed(4)),
    },
    detections: filteredHistory,
    clusters,
    sessions,
    active_sessions: activeSessions,
    frames: includeFrames ? frames : undefined,
  }), [activeSessions, clusters, filteredHistory, frames, fromDate, health, includeFrames, monitorStatus, nameFilter, sessions, stats, toDate, user, userFilter])

  function handleExport() {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    if (format === 'csv') {
      downloadFile(`vision-report-${stamp}.csv`, buildCsv(filteredHistory, userBySessionId), 'text/csv;charset=utf-8')
      toast('success', 'Report exported', `${filteredHistory.length} rows downloaded as CSV`)
      return
    }
    if (format === 'excel') {
      downloadFile(
        `vision-report-${stamp}.xls`,
        buildExcelHtml(filteredHistory, userBySessionId, payload),
        'application/vnd.ms-excel;charset=utf-8'
      )
      toast('success', 'Report exported', `${filteredHistory.length} rows downloaded as Excel`)
      return
    }
    if (format === 'pdf') {
      if (printPdfReport(filteredHistory, userBySessionId, payload)) {
        toast('success', 'PDF opened', 'Use the print dialog to save the report as PDF')
      } else {
        toast('error', 'PDF blocked', 'Allow popups to open the PDF print view')
      }
      return
    }
    downloadFile(`vision-report-${stamp}.json`, JSON.stringify(payload, null, 2), 'application/json;charset=utf-8')
    toast('success', 'Report exported', `${filteredHistory.length} rows downloaded as JSON`)
  }

  async function copySummary() {
    const text = [
      'Vision Monitor Report',
      `Generated: ${formatDateTime(payload.generated_at)}`,
      `Detections: ${stats.detections}`,
      `Clusters: ${stats.clusters}`,
      `Confirmed clusters: ${stats.confirmed}`,
      `Active sessions: ${stats.activeSessions}`,
      `Average confidence: ${(stats.avgConfidence * 100).toFixed(1)}%`,
    ].join('\n')
    try {
      await navigator.clipboard.writeText(text)
      toast('success', 'Summary copied', 'Report summary copied to clipboard')
    } catch {
      toast('error', 'Copy failed', 'Clipboard access was not available')
    }
  }

  const content = (
      <div className="report-page">
        <div className="section-header">
          <div>
            <h1 className="section-title">Export Report</h1>
            <p>Generate a name-wise audit report from detections, clusters, sessions, and monitor status.</p>
          </div>
          <div className="report-actions">
            {onClose && <button className="btn btn-ghost" onClick={onClose}>Close</button>}
            <button className="btn btn-ghost" onClick={loadData} disabled={loading}>{loading ? 'Refreshing...' : 'Refresh'}</button>
            <button className="btn btn-primary" onClick={handleExport} disabled={loading}>Download</button>
          </div>
        </div>

        <div className="report-grid">
          <section className="card report-panel">
            <h3>Report Options</h3>
            <div className="report-form-grid">
              <label>Name
                <select value={nameFilter} onChange={e => setNameFilter(e.target.value)}>
                  <option value="all">All names</option>
                  {availableNames.map(name => <option key={name} value={name}>{name}</option>)}
                </select>
              </label>
              <label>User
                <select value={userFilter} onChange={e => setUserFilter(e.target.value)}>
                  <option value="all">All users</option>
                  {availableUsers.map(userName => <option key={userName} value={userName}>{userName}</option>)}
                </select>
              </label>
              <label>From<input type="date" value={fromDate} onChange={e => setFromDate(e.target.value)} /></label>
              <label>To<input type="date" value={toDate} onChange={e => setToDate(e.target.value)} /></label>
              <label>Format
                <select value={format} onChange={e => setFormat(e.target.value)}>
                  <option value="json">JSON</option>
                  <option value="csv">CSV</option>
                  <option value="excel">Excel</option>
                  <option value="pdf">PDF</option>
                </select>
              </label>
            </div>
            <label className="report-toggle-row">
              <input type="checkbox" checked={includeFrames} onChange={e => setIncludeFrames(e.target.checked)} />
              Include latest frame metadata in JSON exports
            </label>
            <button className="btn btn-ghost" onClick={copySummary}>Copy Summary</button>
          </section>

          <section className="card report-panel">
            <h3>System Snapshot</h3>
            <div className="detail-list">
              <div><span>API status</span><strong>{health?.status || '-'}</strong></div>
              <div><span>Model</span><strong>{health?.model || '-'}</strong></div>
              <div><span>Monitor running</span><strong>{monitorStatus?.running ? 'Yes' : 'No'}</strong></div>
              <div><span>Session ID</span><strong>{monitorStatus?.session_id || '-'}</strong></div>
              <div><span>Stored sessions</span><strong>{stats.sessions}</strong></div>
              <div><span>Active sessions</span><strong>{stats.activeSessions}</strong></div>
              <div><span>Frame records</span><strong>{frames.length}</strong></div>
            </div>
          </section>
        </div>

        <div className="report-stat-grid">
          <div className="card report-stat"><span>Detections</span><strong>{stats.detections}</strong></div>
          <div className="card report-stat"><span>Clusters</span><strong>{stats.clusters}</strong></div>
          <div className="card report-stat"><span>Confirmed</span><strong>{stats.confirmed}</strong></div>
          <div className="card report-stat"><span>Avg Confidence</span><strong>{(stats.avgConfidence * 100).toFixed(1)}%</strong></div>
        </div>

        <section className="card report-table-card">
          <div className="report-table-header">
            <h3>Detection Preview</h3>
            <span>{filteredHistory.length} matching rows</span>
          </div>
          <div className="report-table-scroll">
            <table className="report-table">
              <thead>
                <tr><th>Time</th><th>User</th><th>Name</th><th>Confidence</th><th>Cluster</th><th>Session</th></tr>
              </thead>
              <tbody>
                {filteredHistory.slice(0, 25).map(item => (
                  <tr key={item.id || `${item.timestamp}-${item.cluster_id}`}>
                    <td>{formatDateTime(item.timestamp)}</td>
                    <td>{userBySessionId[item.session_id] || 'Unknown'}</td>
                    <td>{item.cluster_name || 'Unknown'}</td>
                    <td>{((item.score || 0) * 100).toFixed(1)}%</td>
                    <td><code>{item.cluster_id?.slice(0, 8) || '-'}</code></td>
                    <td><code>{item.session_id?.slice(0, 8) || '-'}</code></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!loading && filteredHistory.length === 0 && <div className="empty-state">No detections match the selected filters.</div>}
        </section>
      </div>
  )

  if (modal) {
    return (
      <div className="feature-overlay" role="dialog" aria-modal="true" aria-label="Export report">
        <div className="feature-overlay-backdrop" onClick={onClose} />
        <div className="feature-overlay-panel feature-overlay-wide">
          {content}
        </div>
      </div>
    )
  }

  return (
    <main className="page">
      <div className="container">
        {content}
      </div>
    </main>
  )
}
