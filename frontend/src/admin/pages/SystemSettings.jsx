import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  getActiveSessions,
  getDeviceLog,
  getHealth,
  getMonitorStatus,
  getUsers,
  setDisplayName,
  stopMonitor,
} from '../../shared/api/client'
import { useToast } from '../../shared/components/Toast'

const STORAGE_KEY = 'vision_monitor_system_settings'
const AUDIT_LOG_KEY = 'vision_monitor_audit_logs'
const AUDIT_LOG_LIMIT = 50

const DEFAULT_SETTINGS = {
  autoRefreshSeconds: 5,
  historyLimit: 500,
  confidenceThreshold: 70,
  showUnknownDetections: true,
  requireConfirmedNames: false,
  includeSessionHistory: true,
  adminBroadcastPreview: true,
}

function loadSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') }
  } catch {
    return DEFAULT_SETTINGS
  }
}

function loadAuditLogs() {
  try {
    return JSON.parse(localStorage.getItem(AUDIT_LOG_KEY) || '[]')
  } catch {
    return []
  }
}

function formatAuditTime(timestamp) {
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return '-'
  return date.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function browserName(userAgent = '') {
  if (/Edg\//.test(userAgent)) return 'Edge'
  if (/Firefox\//.test(userAgent)) return 'Firefox'
  if (/Chrome\//.test(userAgent)) return 'Chrome'
  if (/Safari\//.test(userAgent)) return 'Safari'
  return 'Unknown'
}

function Toggle({ checked, onChange }) {
  return (
    <button
      type="button"
      className={`settings-switch${checked ? ' on' : ''}`}
      onClick={() => onChange(!checked)}
      aria-pressed={checked}
    >
      <span />
    </button>
  )
}

function SettingsField({ label, hint, children }) {
  return (
    <label className="settings-field">
      <span>
        <strong>{label}</strong>
        {hint && <small>{hint}</small>}
      </span>
      {children}
    </label>
  )
}

export default function SystemSettings({ user, modal = false, onClose }) {
  const toast = useToast()
  const [settings, setSettings] = useState(loadSettings)
  const [status, setStatus] = useState(null)
  const [health, setHealth] = useState(null)
  const [activeSessions, setActiveSessions] = useState([])
  const [loading, setLoading] = useState(true)
  const [savedAt, setSavedAt] = useState(null)
  const [auditLogs, setAuditLogs] = useState(loadAuditLogs)
  const [users, setUsers] = useState(null)
  const [usersError, setUsersError] = useState('')
  const [deviceLog, setDeviceLog] = useState(null)
  const [editingUserId, setEditingUserId] = useState(null)
  const [displayNameDraft, setDisplayNameDraft] = useState('')
  const [savingUserId, setSavingUserId] = useState(null)
  const isAdmin = user?.role === 'admin'

  const appendAuditLog = useCallback((type, message, detail, severity = 'info') => {
    const entry = {
      id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      timestamp: new Date().toISOString(),
      actor: user?.username || 'unknown',
      role: user?.role || 'unknown',
      type,
      message,
      detail,
      severity,
    }

    setAuditLogs(current => {
      const next = [entry, ...current].slice(0, AUDIT_LOG_LIMIT)
      localStorage.setItem(AUDIT_LOG_KEY, JSON.stringify(next))
      return next
    })
  }, [user?.role, user?.username])

  const dirty = useMemo(() => {
    try {
      const saved = { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') }
      return JSON.stringify(saved) !== JSON.stringify(settings)
    } catch {
      return true
    }
  }, [settings])

  const loadSystemState = useCallback(async (recordAudit = false) => {
    setLoading(true)
    try {
      const [statusData, healthData] = await Promise.all([
        getMonitorStatus(),
        getHealth(),
      ])
      const sessionsData = isAdmin ? await getActiveSessions() : []
      setStatus(statusData)
      setHealth(healthData)
      setActiveSessions(sessionsData)
      if (isAdmin) {
        const [usersResult, devicesResult] = await Promise.allSettled([
          getUsers(),
          getDeviceLog(),
        ])
        setUsers(usersResult.status === 'fulfilled' ? usersResult.value : null)
        setUsersError(
          usersResult.status === 'rejected'
            ? usersResult.reason?.message || 'Could not load users'
            : ''
        )
        setDeviceLog(devicesResult.status === 'fulfilled' ? devicesResult.value : null)
      }
      if (recordAudit) {
        appendAuditLog(
          'status_refresh',
          'System status refreshed',
          `API ${healthData?.status || 'unknown'} · monitor ${statusData?.running ? 'running' : 'stopped'}`,
          'success'
        )
      }
    } catch (err) {
      toast('error', 'Status load failed', err.message || 'Could not load monitor status')
      if (recordAudit) {
        appendAuditLog('status_refresh_failed', 'Status refresh failed', err.message || 'Could not load monitor status', 'error')
      }
    } finally {
      setLoading(false)
    }
  }, [appendAuditLog, isAdmin, toast])

  useEffect(() => {
    const initial = setTimeout(() => loadSystemState(false), 0)
    return () => clearTimeout(initial)
  }, [loadSystemState])

  function updateSetting(key, value) {
    setSettings(current => ({ ...current, [key]: value }))
  }

  function saveSettings() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings))
    setSavedAt(new Date())
    window.dispatchEvent(new CustomEvent('vision-monitor-settings-updated', { detail: settings }))
    appendAuditLog('settings_save', 'System settings saved', 'Local settings were updated on this device', 'success')
    toast('success', 'Settings saved', 'System settings were saved on this device')
  }

  function resetSettings() {
    setSettings(DEFAULT_SETTINGS)
    localStorage.setItem(STORAGE_KEY, JSON.stringify(DEFAULT_SETTINGS))
    setSavedAt(new Date())
    appendAuditLog('settings_reset', 'System settings reset', 'Default local settings were restored', 'warning')
    toast('success', 'Settings reset', 'Default system settings restored')
  }

  async function handleStopMonitor() {
    if (!isAdmin) {
      appendAuditLog('monitor_stop_denied', 'Stop monitor denied', 'A non-admin user attempted to stop the active monitor', 'error')
      toast('error', 'Admin only', 'Only admins can stop the monitor from settings')
      return
    }
    setLoading(true)
    try {
      const result = await stopMonitor('')
      const stoppedCount = result?.stopped_sessions ?? activeSessions.length
      appendAuditLog('monitor_stop', 'All monitors stopped', `${stoppedCount} active stream(s) requested to stop`, 'success')
      toast('success', 'Monitors stopped', 'All active monitor sessions were stopped')
      await loadSystemState()
    } catch (err) {
      appendAuditLog('monitor_stop_failed', 'Stop monitor failed', err.message || 'Could not stop monitor', 'error')
      toast('error', 'Stop failed', err.message || 'Could not stop monitor')
    } finally {
      setLoading(false)
    }
  }

  function clearAuditLogs() {
    if (!isAdmin) {
      appendAuditLog('audit_clear_denied', 'Audit log clear denied', 'A non-admin user attempted to clear audit logs', 'error')
      toast('error', 'Admin only', 'Only admins can clear audit logs')
      return
    }
    setAuditLogs([])
    localStorage.setItem(AUDIT_LOG_KEY, JSON.stringify([]))
    toast('success', 'Audit logs cleared', 'Local audit history was cleared on this device')
  }

  function beginDisplayNameEdit(account) {
    setEditingUserId(account.id)
    setDisplayNameDraft(account.display_name || '')
  }

  async function saveUserDisplayName(account, value = displayNameDraft) {
    const normalized = value.trim()
    if (normalized === (account.display_name || '')) {
      setEditingUserId(null)
      return
    }
    setEditingUserId(null)
    setSavingUserId(account.id)
    try {
      const result = await setDisplayName(account.id, normalized)
      setUsers(current => current?.map(item => (
        item.id === account.id ? { ...item, display_name: result.display_name } : item
      )))
      if (account.username === user?.username) {
        window.dispatchEvent(new CustomEvent('vision-monitor-display-name-updated'))
      }
      toast('success', 'Display name saved', normalized || `Reverted to ${account.username}`)
    } catch (err) {
      toast('error', 'Rename failed', err.message)
    } finally {
      setSavingUserId(null)
    }
  }

  const content = (
      <div className="settings-page">
        <div className="section-header">
          <div>
            <h1 className="section-title">System Settings</h1>
            <p>Configure local operating defaults and review monitor status.</p>
          </div>
          <div className="report-actions">
            {onClose && <button className="btn btn-ghost" onClick={onClose}>Close</button>}
            <button className="btn btn-ghost" onClick={resetSettings}>Reset</button>
            <button className="btn btn-primary" onClick={saveSettings} disabled={!dirty}>Save Settings</button>
          </div>
        </div>

        <div className="report-grid">
          <section className="card settings-panel">
            <div className="settings-panel-header">
              <h3>Monitor Status</h3>
              <button className="btn btn-ghost btn-sm" onClick={() => loadSystemState(true)} disabled={loading}>{loading ? 'Checking...' : 'Refresh'}</button>
            </div>
            <div className="detail-list">
              <div><span>API status</span><strong>{health?.status || '-'}</strong></div>
              <div><span>Model</span><strong>{health?.model || '-'}</strong></div>
              <div><span>Monitor running</span><strong>{status?.running ? 'Yes' : 'No'}</strong></div>
              <div><span>Active streams</span><strong>{status?.active_session_count ?? activeSessions.length}</strong></div>
              <div><span>Session ID</span><strong>{status?.session_id || '-'}</strong></div>
              <div><span>Signed in as</span><strong>{user?.username || '-'}</strong></div>
              <div><span>Role</span><strong>{user?.role || '-'}</strong></div>
            </div>
          </section>

          <section className="card settings-panel">
            <div className="settings-panel-header">
              <h3>Admin Controls</h3>
              <span className={`badge ${isAdmin ? 'badge-cyan' : 'badge-amber'}`}>{isAdmin ? 'Admin' : 'Restricted'}</span>
            </div>
            <p>Stop active monitoring sessions when cameras or streams must be released immediately.</p>
            <button className="btn btn-danger" onClick={handleStopMonitor} disabled={loading || !isAdmin || (!status?.running && activeSessions.length === 0)}>{loading ? 'Stopping...' : 'Stop All Monitors'}</button>
            {savedAt && <p className="settings-saved">Last saved: {savedAt.toLocaleString()}</p>}
            <div className="settings-audit">
              <div className="settings-audit-header">
                <div>
                  <h4>Audit Logs</h4>
                  <p>Recent admin and settings actions on this device.</p>
                </div>
                <button className="btn btn-ghost btn-sm" onClick={clearAuditLogs} disabled={!isAdmin || auditLogs.length === 0}>Clear</button>
              </div>
              {auditLogs.length === 0 ? (
                <div className="settings-audit-empty">No audit events recorded yet.</div>
              ) : (
                <div className="settings-audit-list">
                  {auditLogs.map(log => (
                    <div key={log.id} className={`settings-audit-item ${log.severity}`}>
                      <div>
                        <strong>{log.message}</strong>
                        <span>{log.detail}</span>
                      </div>
                      <div>
                        <code>{log.actor}</code>
                        <time dateTime={log.timestamp}>{formatAuditTime(log.timestamp)}</time>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
        </div>

        <div className="report-grid">
          <section className="card settings-panel">
            <h3>Monitor Defaults</h3>
            <div className="settings-stack">
              <SettingsField label="Auto refresh interval" hint="Controls dashboard and report refresh defaults in seconds.">
                <input type="number" min="2" max="60" value={settings.autoRefreshSeconds} onChange={e => updateSetting('autoRefreshSeconds', Number(e.target.value))} />
              </SettingsField>
              <SettingsField label="Confidence threshold" hint="Minimum confidence used for review highlighting.">
                <input type="number" min="0" max="100" value={settings.confidenceThreshold} onChange={e => updateSetting('confidenceThreshold', Number(e.target.value))} />
              </SettingsField>
              <SettingsField label="Show unknown detections" hint="Keep unnamed identities visible in timeline and reports.">
                <Toggle checked={settings.showUnknownDetections} onChange={value => updateSetting('showUnknownDetections', value)} />
              </SettingsField>
              <SettingsField label="Require confirmed names" hint="Prefer reviewed cluster identities in reporting workflows.">
                <Toggle checked={settings.requireConfirmedNames} onChange={value => updateSetting('requireConfirmedNames', value)} />
              </SettingsField>
            </div>
          </section>

          <section className="card settings-panel">
            <h3>Reports And Admin</h3>
            <div className="settings-stack">
              <SettingsField label="History export limit" hint="Maximum rows to include in routine report workflows.">
                <input type="number" min="25" max="1000" step="25" value={settings.historyLimit} onChange={e => updateSetting('historyLimit', Number(e.target.value))} />
              </SettingsField>
              <SettingsField label="Include session history" hint="Add grouped camera sessions to JSON reports by default.">
                <Toggle checked={settings.includeSessionHistory} onChange={value => updateSetting('includeSessionHistory', value)} />
              </SettingsField>
              <SettingsField label="Admin broadcast preview" hint="Keep active user streams visible on the admin monitor.">
                <Toggle checked={settings.adminBroadcastPreview} onChange={value => updateSetting('adminBroadcastPreview', value)} />
              </SettingsField>
            </div>
            <p className="settings-note">These settings are saved in this browser. Recognition model and database configuration remain controlled by the server.</p>
          </section>
        </div>

        {isAdmin && (
          <section className="card settings-panel settings-wide-panel">
            <div className="settings-panel-header">
              <div>
                <h3>User Management</h3>
                <p>Display names change labels only; login usernames stay fixed.</p>
              </div>
              <span className="badge badge-cyan">{users?.length || 0} users</span>
            </div>
            {usersError ? (
              <div className="settings-audit-empty" role="alert">
                User management unavailable: {usersError}
                <button
                  className="btn btn-ghost btn-sm"
                  style={{ marginLeft: 12 }}
                  onClick={() => loadSystemState(false)}
                >
                  Retry
                </button>
              </div>
            ) : users === null ? (
              <div className="settings-audit-empty">Loading users…</div>
            ) : (
            <div className="settings-table-wrap">
              <table className="settings-data-table">
                <thead>
                  <tr><th>Display name</th><th>Username</th><th>Role</th><th>Action</th></tr>
                </thead>
                <tbody>
                  {users.map(account => (
                    <tr key={account.id}>
                      <td>
                        {editingUserId === account.id ? (
                          <input
                            autoFocus
                            maxLength={80}
                            value={displayNameDraft}
                            onChange={event => setDisplayNameDraft(event.target.value)}
                            onBlur={() => saveUserDisplayName(account)}
                            onKeyDown={event => {
                              if (event.key === 'Enter') event.currentTarget.blur()
                              if (event.key === 'Escape') setEditingUserId(null)
                            }}
                          />
                        ) : (
                          <button
                            type="button"
                            className="settings-inline-edit"
                            onClick={() => beginDisplayNameEdit(account)}
                            disabled={savingUserId === account.id}
                          >
                            {account.display_name || account.username}
                          </button>
                        )}
                      </td>
                      <td><code>{account.username}</code></td>
                      <td><span className="badge badge-cyan">{account.role}</span></td>
                      <td>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          title="Clear display name"
                          disabled={!account.display_name || savingUserId === account.id}
                          onClick={() => saveUserDisplayName(account, '')}
                        >
                          × Clear
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            )}
          </section>
        )}

        {isAdmin && deviceLog !== null && (
          <section className="card settings-panel settings-wide-panel">
            <div className="settings-panel-header">
              <div>
                <h3>Device Log</h3>
                <p>First-seen LAN devices, deduplicated by network and browser fingerprint.</p>
              </div>
              <span className="badge badge-cyan">{deviceLog.length} devices</span>
            </div>
            <div className="settings-table-wrap">
              <table className="settings-data-table">
                <thead>
                  <tr>
                    <th>Network</th><th>Device</th><th>Display</th>
                    <th>First seen</th><th>Last seen</th><th>Visits</th>
                  </tr>
                </thead>
                <tbody>
                  {deviceLog.length === 0 ? (
                    <tr><td colSpan="6">No devices recorded yet.</td></tr>
                  ) : deviceLog.map(device => (
                    <tr key={device.id} className={!device.mac_address ? 'device-off-subnet' : ''}>
                      <td>
                        <strong>{device.ip_address}</strong>
                        <small>{device.mac_address || 'MAC unavailable'}</small>
                      </td>
                      <td>
                        <strong>{device.platform || 'Unknown'} · {browserName(device.user_agent)}</strong>
                        <small>{device.webgl_renderer || 'GPU unavailable'}</small>
                      </td>
                      <td>
                        <strong>{device.screen_resolution || '-'}</strong>
                        <small>{device.timezone || '-'}</small>
                      </td>
                      <td>{formatAuditTime(device.first_seen)}</td>
                      <td>{formatAuditTime(device.last_seen)}</td>
                      <td>{device.visit_count}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </div>
  )

  if (modal) {
    return (
      <div className="feature-overlay" role="dialog" aria-modal="true" aria-label="System settings">
        <div className="feature-overlay-backdrop" onClick={onClose} />
        <div className="feature-overlay-panel">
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
