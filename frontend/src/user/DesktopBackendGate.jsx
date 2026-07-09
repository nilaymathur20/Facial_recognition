import { useEffect, useState } from 'react'
import { sendDeviceFingerprint } from '../shared/api/client'

export default function DesktopBackendGate({ children }) {
  const [state, setState] = useState(() => ({
    loading: Boolean(window.desktop?.ensureBackend),
    error: null,
    diagnostics: null,
  }))

  useEffect(() => {
    let cancelled = false

    async function bootBackend() {
      if (!window.desktop?.ensureBackend) {
        setState({ loading: false, error: null })
        sendDeviceFingerprint()
        return
      }

      try {
        const status = await window.desktop.ensureBackend()
        if (cancelled) return

        setState({
          loading: false,
          error: status.ok ? null : status.error || 'Backend is not ready.',
          diagnostics: status.diagnostics || status.error || null,
        })
        if (status.ok) sendDeviceFingerprint()
      } catch (error) {
        if (cancelled) return
        setState({
          loading: false,
          error: error.message || 'Backend startup failed.',
          diagnostics: error.stack || error.message || null,
        })
      }
    }

    bootBackend()

    return () => {
      cancelled = true
    }
  }, [])

  if (state.loading) {
    return (
      <main className="page container flex items-center justify-center" style={{ minHeight: '100vh' }}>
        <div className="card" style={{ width: '100%', maxWidth: 420, padding: '2rem', textAlign: 'center' }}>
          <h2 className="section-title">Starting Vision Monitor</h2>
          <p style={{ color: 'var(--text-muted)', marginTop: 8 }}>
            Preparing the local recognition backend...
          </p>
        </div>
      </main>
    )
  }

  if (state.error) {
    return (
      <main className="page container flex items-center justify-center" style={{ minHeight: '100vh' }}>
        <div className="card" style={{ width: '100%', maxWidth: 520, padding: '2rem' }}>
          <h2 className="section-title">Backend unavailable</h2>
          <p style={{ color: 'var(--text-muted)', marginTop: 8 }}>
            {state.error}
          </p>
          {state.diagnostics && (
            <pre style={{
              marginTop: 16,
              maxHeight: 260,
              overflow: 'auto',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              padding: 12,
              borderRadius: 6,
              background: 'var(--surface-2)',
              color: 'var(--text-primary)',
              fontSize: '0.72rem',
              textAlign: 'left',
            }}>
              {state.diagnostics}
            </pre>
          )}
          <button className="btn btn-primary" style={{ marginTop: 20 }} onClick={() => window.location.reload()}>
            Retry
          </button>
        </div>
      </main>
    )
  }

  return children
}
