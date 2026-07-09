import { useEffect, useState } from 'react'
import AppProviders from '../shared/components/AppProviders'
import Navbar from '../shared/components/Navbar'
import CameraPermission from '../shared/components/CameraPermission'
import LoginPage from '../shared/pages/LoginPage'
import LiveMonitor from '../shared/pages/LiveMonitor'
import DesktopBackendGate from './DesktopBackendGate'
import { getCurrentUser } from '../shared/api/client'

export default function UserApp() {
  const [monitorRunning, setMonitorRunning] = useState(false)
  const [camPermission, setCamPermission] = useState(null)
  const [user, setUser] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem('vision_monitor_desktop_user') || 'null')
    } catch {
      return null
    }
  })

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
            sessionName: `${currentUser.display_name || current.username} (${current.deviceShort})`,
          }
          localStorage.setItem('vision_monitor_desktop_user', JSON.stringify(next))
          return next
        })
      } catch {
        // Display-name refresh is non-critical while the camera reconnects.
      }
    }

    const initial = setTimeout(refreshDisplayName, 0)
    const poll = setInterval(refreshDisplayName, 10000)
    return () => {
      cancelled = true
      clearTimeout(initial)
      clearInterval(poll)
    }
  }, [user?.username])

  function handleLogin(nextUser) {
    if (nextUser.role === 'admin') {
      alert('Use the admin web console for administrator access.')
      return
    }

    localStorage.setItem('vision_monitor_desktop_user', JSON.stringify(nextUser))
    setUser(nextUser)
  }

  function handleLogout() {
    localStorage.removeItem('vision_monitor_desktop_user')
    setUser(null)
    setCamPermission(null)
  }

  return (
    <AppProviders>
      <DesktopBackendGate>
        {!user ? (
          <LoginPage onLogin={handleLogin} />
        ) : (
          <>
            {camPermission === null && (
              <CameraPermission onResult={setCamPermission} />
            )}
            <Navbar
              activeTab="monitor"
              onTabChange={() => {}}
              monitorRunning={monitorRunning}
              userRole="user"
              user={user}
              onLogout={handleLogout}
            />
            <LiveMonitor onStatusChange={setMonitorRunning} camPermission={camPermission} user={user} />
          </>
        )}
      </DesktopBackendGate>
    </AppProviders>
  )
}
