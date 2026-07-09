import { useState } from "react";
import { Eye, EyeOff } from "lucide-react";
import { API_BASE } from "../api/client";
import { LOCAL_ACCOUNTS, buildSessionUser } from "../services/auth";

export default function LoginPage({ onLogin }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const handleLogin = async (e) => {
    e.preventDefault();
    setError("");
    setLoading(true);

    try {
      const loginKey = username.trim().toLowerCase();
      const account = LOCAL_ACCOUNTS[loginKey];

      if (!account || password !== account.password) {
        setError("Invalid username or password");
        setLoading(false);
        return;
      }

      const response = await fetch(`${API_BASE}/api/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          username: account.backendUsername,
          password: account.password,
        }),
      });

      const data = await response.json();

      if (!response.ok) {
        setError(data.detail || "Invalid username or password");
        setLoading(false);
        return;
      }

      onLogin(buildSessionUser(account, data.user));
    } catch (err) {
      console.error(err);
      setError("Unable to connect to the backend.");
    }

    setLoading(false);
  };

  return (
    <div
      className="page container flex items-center justify-center"
      style={{ minHeight: "100vh" }}
    >
      <div
        className="card p-8"
        style={{ width: "100%", maxWidth: "400px", padding: "2rem" }}
      >
        <div className="section-header" style={{ justifyContent: "center" }}>
          <h2 className="section-title">Sign in</h2>
        </div>

        <form onSubmit={handleLogin} className="flex-col gap-4">
          <div className="flex-col gap-2">
            <label
              style={{
                fontSize: "0.85rem",
                color: "var(--text-secondary)",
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
                fontSize: "0.85rem",
                color: "var(--text-secondary)",
              }}
            >
              Password
            </label>

            <div
              style={{
                position: "relative",
                display: "flex",
                alignItems: "center",
              }}
            >
              <input
                type={showPassword ? "text" : "password"}
                className="input"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                style={{ paddingRight: "42px" }}
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                style={{
                  position: "absolute",
                  right: "12px",
                  background: "transparent",
                  border: "none",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  color: "var(--text-muted)",
                }}
              >
                {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
              </button>
            </div>
          </div>

          <button
            type="submit"
            className="btn btn-primary"
            style={{ marginTop: "1rem" }}
            disabled={loading}
          >
            {loading ? "Signing in..." : "Sign in"}
          </button>

          {error && (
            <div role="alert" style={{ color: "var(--red)", fontSize: "0.82rem" }}>
              {error}
            </div>
          )}

          <div
            style={{
              marginTop: "1rem",
              fontSize: "0.75rem",
              color: "var(--text-muted)",
              lineHeight: 1.6,
            }}
          >
            <div>Admin: admin@gmail.com</div>
            <div>Users: user1@gmail.com, user2@gmail.com, user3@gmail.com</div>
            <div>Password: Test@123</div>
          </div>
        </form>
      </div>
    </div>
  );
}
