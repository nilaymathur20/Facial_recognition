/**
 * StatusBadge.jsx - Reusable live/stopped pill indicator.
 */

export default function StatusBadge({ running }) {
  return (
    <span
      className={`badge ${running ? 'badge-emerald' : 'badge-red'}`}
      aria-label={running ? 'Monitor running' : 'Monitor stopped'}
    >
      <span className={`status-dot ${running ? 'running' : 'stopped'}`} />
      {running ? 'Live' : 'Offline'}
    </span>
  )
}
