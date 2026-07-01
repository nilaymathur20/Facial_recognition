import { useState } from 'react'

export default function LoginPage({ onLogin }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  const handleLogin = async (e) => {
    e.preventDefault()
    setError('')
    setLoading(true)

    try {
      const response = await fetch('/api/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          username,
          password,
        }),
      })

      const data = await response.json()

      if (!response.ok) {
        setError(data.detail || 'Invalid username or password')
        setLoading(false)
        return
      }

      // Pass the complete user object to App.jsx
      onLogin(data.user)

    } catch (err) {
      console.error(err)
      setError('Unable to connect to the backend.')
    }

    setLoading(false)
  }

  return (
    <div
      className="page container flex items-center justify-center"
      style={{ minHeight: '100vh' }}
    >
      <div
        className="card p-8"
        style={{ width: '100%', maxWidth: '400px', padding: '2rem' }}
      >
        <div
          className="section-header"
          style={{ justifyContent: 'center' }}
        >
          <h2 className="section-title">Login</h2>
        </div>

        <form onSubmit={handleLogin} className="flex-col gap-4">

          <div className="flex-col gap-2">
            <label
              style={{
                fontSize: '0.85rem',
                color: 'var(--text-secondary)',
              }}
            >
              Username
            </label>

            <input
              type="text"
              className="input"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              required
            />
          </div>

          <div className="flex-col gap-2">
            <label
              style={{
                fontSize: '0.85rem',
                color: 'var(--text-secondary)',
              }}
            >
              Password
            </label>

            <input
              type="password"
              className="input"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </div>

          {error && (
            <div
              style={{
                color: 'var(--red)',
                fontSize: '0.85rem',
              }}
            >
              {error}
            </div>
          )}

          <button
            type="submit"
            className="btn btn-primary"
            style={{ marginTop: '1rem' }}
            disabled={loading}
          >
            {loading ? 'Signing In...' : 'Sign In'}
          </button>

        </form>
      </div>
    </div>
  )
}