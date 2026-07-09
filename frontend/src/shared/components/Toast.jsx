/**
 * Toast.jsx - Lightweight notification system.
 * Usage: wrap app in <ToastProvider>, then call useToast() to get addToast.
 */
/* eslint-disable react-refresh/only-export-components */

import { createContext, useCallback, useContext, useState } from 'react'

const ToastCtx = createContext(null)

let _id = 0

export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([])

  const addToast = useCallback((type = 'info', title, msg, duration = 3500) => {
    const id = ++_id
    setToasts(prev => [...prev, { id, type, title, msg }])
    setTimeout(() => setToasts(prev => prev.filter(t => t.id !== id)), duration)
  }, [])

  const icons = { success: '+', error: 'x', info: 'i' }

  return (
    <ToastCtx.Provider value={addToast}>
      {children}
      <div className="toast-container" role="status" aria-live="polite">
        {toasts.map(t => (
          <div key={t.id} className={`toast ${t.type}`}>
            <span className="toast-icon">{icons[t.type] ?? 'i'}</span>
            <div className="toast-content">
              <div className="toast-title">{t.title}</div>
              {t.msg && <div className="toast-msg">{t.msg}</div>}
            </div>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  )
}

export function useToast() {
  const ctx = useContext(ToastCtx)
  if (!ctx) throw new Error('useToast must be used inside <ToastProvider>')
  return ctx
}
