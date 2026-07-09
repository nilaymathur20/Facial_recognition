import { Component, useState } from 'react'
import { ToastProvider } from './Toast'

export class ErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  componentDidCatch(error, info) {
    console.error('Uncaught render error:', error, info)
  }

  render() {
    if (!this.state.error) return this.props.children

    return (
      <div style={{
        minHeight: '100vh',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 32,
        fontFamily: 'monospace',
        background: 'var(--bg, #0a0f1a)',
        color: 'var(--text-primary, #e2e8f0)',
      }}>
        <div style={{
          maxWidth: 520,
          width: '100%',
          background: 'var(--surface, #111827)',
          border: '1px solid var(--red, #ef4444)',
          borderRadius: 10,
          padding: 28,
        }}>
          <h2 style={{ color: 'var(--red, #ef4444)', marginTop: 0 }}>Render Error</h2>
          <p style={{ color: 'var(--text-muted, #9ca3af)', marginBottom: 16 }}>
            Something crashed. Check the browser console for the full trace.
          </p>
          <pre style={{
            fontSize: '0.78rem',
            overflowX: 'auto',
            background: 'var(--surface-2, #1e2535)',
            padding: 12,
            borderRadius: 6,
            color: 'var(--text-primary, #e2e8f0)',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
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

export function InsecureBanner() {
  const [dismissed, setDismissed] = useState(false)

  const insecure = !window.isSecureContext &&
    location.hostname !== 'localhost' &&
    location.hostname !== '192.168.10.39' &&
    location.hostname !== '::1' &&
    location.protocol !== 'file:'

  if (dismissed || !insecure) return null

  return (
    <div style={{
      position: 'fixed',
      top: 0,
      left: 0,
      right: 0,
      zIndex: 9999,
      background: '#78350f',
      color: '#fef3c7',
      padding: '8px 16px',
      display: 'flex',
      alignItems: 'center',
      gap: 12,
      fontSize: '0.82rem',
      fontFamily: 'monospace',
    }}>
      <span style={{ flex: 1 }}>
        Browser camera streaming requires HTTPS, localhost, or the Electron desktop shell.
      </span>
      <button
        onClick={() => setDismissed(true)}
        style={{ background: 'none', border: 'none', color: '#fef3c7', cursor: 'pointer', fontSize: '1rem', padding: '0 4px' }}
      >
        Close
      </button>
    </div>
  )
}

export default function AppProviders({ children }) {
  return (
    <ErrorBoundary>
      <ToastProvider>
        <InsecureBanner />
        {children}
      </ToastProvider>
    </ErrorBoundary>
  )
}
