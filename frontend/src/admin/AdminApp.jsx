import { useEffect, useState } from 'react'
import AppProviders from '../shared/components/AppProviders'
import Navbar from '../shared/components/Navbar'
import CameraPermission from '../shared/components/CameraPermission'
import LoginPage from '../shared/pages/LoginPage'
import LiveMonitor from '../shared/pages/LiveMonitor'
import ClusterWorkspace from './pages/ClusterWorkspace'
import UploadPage from './pages/UploadPage'
import HistoryPage from './pages/HistoryPage'
import AnalyticsPage from './pages/AnalyticsPage'
import { getCurrentUser, sendDeviceFingerprint } from '../shared/api/client'

const ADMIN_SHORTCUT_TABS = ['monitor', 'clusters', 'upload', 'history', 'analytics']

function isEditableTarget(target) {
  return target?.isContentEditable ||
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName)
}

export default function AdminApp() {
  const [activeTab, setActiveTab] = useState('monitor')
  const [monitorRunning, setMonitorRunning] = useState(false)
  const [camPermission, setCamPermission] = useState(null)
  const [user, setUser] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem('vision_monitor_admin_user') || 'null')
    } catch {
      return null
    }
  })

  useEffect(() => {
    sendDeviceFingerprint()
  }, [])

  useEffect(() => {
    if (!user?.username) return undefined
    let cancelled = false

    async function refreshDisplayName() {
      try {
        const currentUser = await getCurrentUser()
        if (cancelled) return
        setUser(current => {
          if (!current || current.display_name === currentUser.display_name) return current
          const next = {
            ...current,
            display_name: currentUser.display_name,
            displayName: currentUser.display_name || current.username,
          }
          localStorage.setItem('vision_monitor_admin_user', JSON.stringify(next))
          return next
        })
      } catch {
        // Keep the signed-in session usable if the backend is temporarily offline.
      }
    }

    const initial = setTimeout(refreshDisplayName, 0)
    const poll = setInterval(refreshDisplayName, 10000)
    window.addEventListener('vision-monitor-display-name-updated', refreshDisplayName)
    return () => {
      cancelled = true
      clearTimeout(initial)
      clearInterval(poll)
      window.removeEventListener('vision-monitor-display-name-updated', refreshDisplayName)
    }
  }, [user?.username])

  useEffect(() => {
    if (!user) return undefined

    function handleKeyDown(event) {
      if (isEditableTarget(event.target)) return
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return

      const index = Number(event.key) - 1
      if (!Number.isInteger(index) || index < 0) return

      const nextTab = ADMIN_SHORTCUT_TABS[index]
      if (!nextTab) return

      event.preventDefault()
      setActiveTab(nextTab)
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [user])

  function handleLogin(nextUser) {
    if (nextUser.role !== 'admin') {
      alert('This web console is for administrators only.')
      return
    }

    localStorage.setItem('vision_monitor_admin_user', JSON.stringify(nextUser))
    setUser(nextUser)
  }

  function handleLogout() {
    localStorage.removeItem('vision_monitor_admin_user')
    setUser(null)
    setActiveTab('monitor')
    setCamPermission(null)
  }

  function renderPage() {
    switch (activeTab) {
      case 'monitor':
        return <LiveMonitor onStatusChange={setMonitorRunning} camPermission={camPermission} user={user} />
      case 'clusters':
        return <ClusterWorkspace />
      case 'upload':
        return <UploadPage />
      case 'history':
        return <HistoryPage user={user} />
      case 'analytics':
        return <AnalyticsPage />
      default:
        return <LiveMonitor onStatusChange={setMonitorRunning} camPermission={camPermission} user={user} />
    }
  }

  return (
    <AppProviders>
      {!user ? (
        <LoginPage onLogin={handleLogin} />
      ) : (
        <>
          {camPermission === null && (
            <CameraPermission onResult={setCamPermission} />
          )}
          <Navbar
            activeTab={activeTab}
            onTabChange={setActiveTab}
            monitorRunning={monitorRunning}
            userRole="admin"
            user={user}
            onLogout={handleLogout}
          />
          {renderPage()}
        </>
      )}
    </AppProviders>
  )
}
