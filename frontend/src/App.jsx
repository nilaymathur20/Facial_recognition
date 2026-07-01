/**
 * App.jsx — Root shell: tab-based router, login gate, camera permission,
 *           and an ErrorBoundary so crashes show a message not a blank screen.
 */

import { Component, useState } from 'react'
import Navbar from './components/Navbar'
import { ToastProvider } from './components/Toast'
import CameraPermission from './components/CameraPermission'
import LiveMonitor from './pages/LiveMonitor'
import ClusterWorkspace from './pages/ClusterWorkspace'
import UploadPage from './pages/UploadPage'
import HistoryPage from './pages/HistoryPage'
import LoginPage from './pages/LoginPage'

// ── Error boundary ──────────────────────────────────────────────────────────
// Without this, any uncaught render error produces a completely blank screen
// with zero indication of what went wrong.
class ErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }
  static getDerivedStateFromError(err) { return { error: err } }
  componentDidCatch(err, info) { console.error('Uncaught render error:', err, info) }
  render() {
    if (!this.state.error) return this.props.children
    return (
      <div style={{
        minHeight: '100vh', display: 'flex', flexDirection: 'column',
        alignItems: 'center', justifyContent: 'center',
        padding: 32, fontFamily: 'monospace',
        background: 'var(--bg, #0a0f1a)', color: 'var(--text-primary, #e2e8f0)',
      }}>
        <div style={{
          maxWidth: 520, width: '100%',
          background: 'var(--surface, #111827)',
          border: '1px solid var(--red, #ef4444)',
          borderRadius: 10, padding: 28,
        }}>
          <h2 style={{ color: 'var(--red, #ef4444)', marginTop: 0 }}>⚠ Render Error</h2>
          <p style={{ color: 'var(--text-muted, #9ca3af)', marginBottom: 16 }}>
            Something crashed. Check the browser console (F12) for the full trace.
          </p>
          <pre style={{
            fontSize: '0.78rem', overflowX: 'auto',
            background: 'var(--surface-2, #1e2535)',
            padding: 12, borderRadius: 6,
            color: 'var(--text-primary, #e2e8f0)',
            whiteSpace: 'pre-wrap', wordBreak: 'break-word',
          }}>
            {this.state.error.toString()}
          </pre>
          <button
            className="btn btn-primary"
            style={{ marginTop: 20 }}
            onClick={() => window.location.reload()}
          >
            Reload Page
          </button>
        </div>
      </div>
    )
  }
}

// ── Insecure context banner ─────────────────────────────────────────────────
// Shown when the app is served over plain HTTP on a LAN IP.
// The full-screen camera-permission overlay used to block the whole app in
// this case, making the screen appear blank. Now it just shows this banner.
function InsecureBanner() {
  const [dismissed, setDismissed] = useState(false)
  if (dismissed) return null
  return (
    <div style={{
      position: 'fixed', top: 0, left: 0, right: 0, zIndex: 9999,
      background: '#78350f', color: '#fef3c7',
      padding: '8px 16px',
      display: 'flex', alignItems: 'center', gap: 12,
      fontSize: '0.82rem', fontFamily: 'monospace',
    }}>
      <span>⚠</span>
      <span style={{ flex: 1 }}>
        Browser camera streaming requires HTTPS. Open via <strong>https://</strong> or <strong>localhost</strong> to enable live streaming. Server-side MJPEG feed still works.
      </span>
      <button
        onClick={() => setDismissed(true)}
        style={{ background: 'none', border: 'none', color: '#fef3c7', cursor: 'pointer', fontSize: '1rem', padding: '0 4px' }}
      >✕</button>
    </div>
  )
}

// ── Root ────────────────────────────────────────────────────────────────────
export default function App() {
  const [activeTab, setActiveTab] = useState('monitor')
  const [monitorRunning, setMonitorRunning] = useState(false)
  const [user, setUser] = useState(null)
  const [camPermission, setCamPermission] = useState(null)

  const insecure = !window.isSecureContext &&
    location.hostname !== 'localhost' &&
    location.hostname !== '127.0.0.1' &&
    location.hostname !== '::1'

  function renderPage() {
    if (user?.role === 'user' && activeTab !== 'monitor') {
      setActiveTab('monitor')
      return null
    }
    switch (activeTab) {
      case 'monitor':
        return <LiveMonitor onStatusChange={setMonitorRunning} camPermission={camPermission} user={user} />
      case 'clusters':
        return user?.role === 'admin' ? <ClusterWorkspace /> : null
      case 'upload':
        return user?.role === 'admin' ? <UploadPage /> : null
      case 'history':
        return user?.role === 'admin' ? <HistoryPage /> : null
      default:
        return null
    }
  }

  return (
    <ErrorBoundary>
      <ToastProvider>

        {insecure && <InsecureBanner />}

        {!user ? (
          <LoginPage onLogin={setUser} />
        ) : (
          <>
            {camPermission === null && (
              <CameraPermission onResult={setCamPermission} />
            )}
            <Navbar
              activeTab={activeTab}
              onTabChange={setActiveTab}
              monitorRunning={monitorRunning}
              userRole={user.role}
              onLogout={() => {
                setUser(null)
                setActiveTab('monitor')
                setCamPermission(null)
              }}
            />
            {renderPage()}
          </>
        )}

      </ToastProvider>
    </ErrorBoundary>
  )
}