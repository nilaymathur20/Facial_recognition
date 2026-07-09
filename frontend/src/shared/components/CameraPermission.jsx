import { useEffect, useState } from 'react'

/** Returns true when the page is in a secure context (localhost or HTTPS). */
function isSecureContext() {
  return (
    window.isSecureContext === true ||
    location.hostname === 'localhost' ||
    location.hostname === '192.168.10.39' ||
    location.hostname === '::1'
  )
}

function isCameraUnsupported() {
  return !isSecureContext() || !navigator.mediaDevices?.getUserMedia
}

export default function CameraPermission({ onResult }) {
  const [permState, setPermState] = useState(() =>
    isCameraUnsupported() ? 'unsupported' : 'idle'
  )

  useEffect(() => {
    // Non-secure context (plain HTTP over a LAN IP): browser hides
    // navigator.mediaDevices. Instead of blocking the whole app with a
    // full-screen overlay (which renders as a blank-looking dark screen),
    // auto-dismiss and let a top banner notify the user instead.
    if (isCameraUnsupported()) {
      onResult?.('unsupported-ack')   // ← unblock the app immediately
      return
    }

    if (navigator.permissions?.query) {
      navigator.permissions
        .query({ name: 'camera' })
        .then((result) => {
          if (result.state === 'granted') {
            setPermState('granted')
            onResult?.('granted')
          }
        })
        .catch(() => { })
    }
  }, [onResult])

  async function requestCamera() {
    setPermState('pending')
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true })
      stream.getTracks().forEach((t) => t.stop())
      setPermState('granted')
      onResult?.('granted')
    } catch (err) {
      console.error('Camera request failed:', err)
      setPermState('denied')
      onResult?.('denied')
    }
  }

  function handleDeny() {
    setPermState('denied')
    onResult?.('denied')
  }

  // Already resolved — nothing to show
  if (permState === 'granted' || permState === 'unsupported') return null

  return (
    <div className="cam-perm-overlay" role="dialog" aria-modal="true" aria-labelledby="cam-perm-title">
      <div className="cam-perm-modal">

        <div className="cam-perm-icon-wrap">
          <div className="cam-perm-ring cam-perm-ring-outer" />
          <div className="cam-perm-ring cam-perm-ring-inner" />
          <div className="cam-perm-icon">
            <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M23 7l-7 5 7 5V7z" />
              <rect x="1" y="5" width="15" height="14" rx="2" ry="2" />
            </svg>
          </div>
        </div>

        {permState === 'denied' && (
          <>
            <h2 id="cam-perm-title" className="cam-perm-title">Camera Access Denied</h2>
            <p className="cam-perm-body">
              Camera permission was denied. Detection still works via the server-side camera — you just can't stream your browser's webcam.
            </p>
            <div className="cam-perm-actions">
              <button id="cam-perm-retry-btn" className="btn btn-primary" onClick={requestCamera}>Try Again</button>
              <button className="btn btn-ghost" onClick={() => onResult?.('denied-ack')}>Continue Anyway</button>
            </div>
          </>
        )}

        {(permState === 'idle' || permState === 'pending') && (
          <>
            <h2 id="cam-perm-title" className="cam-perm-title">Camera Access</h2>
            <p className="cam-perm-body">
              VisionMonitor uses your webcam for real-time facial recognition. Video is processed locally and never uploaded externally.
            </p>

            <div className="cam-perm-features">
              <div className="cam-perm-feature">
                <span className="cam-perm-feature-label">Secure</span>
                <div>
                  <strong>Private &amp; Secure</strong>
                  <p>Video stays on-device. Only face embeddings are stored.</p>
                </div>
              </div>
              <div className="cam-perm-feature">
                <span className="cam-perm-feature-label">Fast</span>
                <div>
                  <strong>Real-time Detection</strong>
                  <p>InsightFace runs directly on your machine.</p>
                </div>
              </div>
              <div className="cam-perm-feature">
                <span className="cam-perm-feature-label">Control</span>
                <div>
                  <strong>Full Control</strong>
                  <p>Start and stop the camera any time from the monitor panel.</p>
                </div>
              </div>
            </div>

            <div className="cam-perm-actions">
              <button
                id="cam-perm-allow-btn"
                className="btn btn-primary btn-lg"
                onClick={requestCamera}
                disabled={permState === 'pending'}
              >
                {permState === 'pending'
                  ? <><span className="spinner" /> Requesting...</>
                  : 'Allow Camera Access'}
              </button>
              <button
                id="cam-perm-deny-btn"
                className="btn btn-ghost"
                onClick={handleDeny}
                disabled={permState === 'pending'}
              >
                Not now
              </button>
            </div>

            <p className="cam-perm-hint">
              Your browser will show a permission prompt after clicking Allow.
            </p>
          </>
        )}
      </div>
    </div>
  )
}
