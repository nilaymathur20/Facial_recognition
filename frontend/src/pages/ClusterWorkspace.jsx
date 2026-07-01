/**
 * ClusterWorkspace.jsx - Browse, rename, merge, and delete face clusters.
 *
 * Backend endpoints used:
 *   GET    /api/clusters              -> cluster[]
 *   POST   /api/clusters/confirm      -> rename / confirm identity
 *   POST   /api/clusters/merge        -> merge selected into target
 *   DELETE /api/clusters/:id          -> delete cluster
 *   GET    /faces/<sig_id>.jpg        -> face thumbnail (served by FastAPI)
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  getClusters,
  confirmCluster,
  mergeClusters,
  deleteCluster,
} from '../api'
import { useToast } from '../components/Toast'

/* -- Delete confirmation modal -- */
function DeleteModal({ cluster, onConfirm, onCancel }) {
  return (
    <div className="modal-overlay" role="dialog" aria-modal="true" aria-labelledby="del-title">
      <div className="modal">
        <h3 id="del-title">Delete Cluster?</h3>
        <p>
          This will permanently remove{' '}
          <strong style={{ color: 'var(--text-primary)' }}>{cluster.name}</strong>{' '}
          and all associated detections and face images. This action cannot be undone.
        </p>
        <div className="modal-actions">
          <button id="btn-cancel-delete" className="btn btn-ghost" onClick={onCancel}>
            Cancel
          </button>
          <button id="btn-confirm-delete" className="btn btn-danger" onClick={onConfirm}>
            Delete
          </button>
        </div>
      </div>
    </div>
  )
}

/* -- Single cluster card -- */
function ClusterCard({ cluster, selected, mergeMode, onSelect, onRename, onDelete }) {
  const [editing, setEditing] = useState(false)
  const [nameVal, setNameVal] = useState(cluster.name)
  const inputRef = useRef(null)

  function startEdit(e) {
    e.stopPropagation()
    setEditing(true)
    setTimeout(() => inputRef.current?.focus(), 0)
  }

  function cancelEdit() {
    setEditing(false)
    setNameVal(cluster.name)
  }

  function submitEdit(e) {
    e.preventDefault()
    if (nameVal.trim() && nameVal !== cluster.name) {
      onRename(cluster.id, nameVal.trim())
    }
    setEditing(false)
  }

  const thumbSrc = cluster.signatures?.length
    ? `/faces/${cluster.signatures[0]}.jpg`
    : null

  return (
    <article
      id={`cluster-card-${cluster.id}`}
      className={`cluster-card card ${selected ? 'selected' : ''}`}
      onClick={() => mergeMode && onSelect(cluster.id)}
      aria-selected={mergeMode ? selected : undefined}
      role={mergeMode ? 'checkbox' : 'article'}
    >
      {/* Thumbnail */}
      {thumbSrc ? (
        <img
          src={thumbSrc}
          alt={`Face thumbnail for ${cluster.name}`}
          className="cluster-thumb"
          onError={e => {
            e.target.style.display = 'none'
            e.target.nextSibling.style.display = 'flex'
          }}
        />
      ) : null}
      <div
        className="cluster-thumb-placeholder"
        style={{ display: thumbSrc ? 'none' : 'flex' }}
      >
        [face]
      </div>

      {/* Selection badge */}
      {mergeMode && selected && (
        <div className="cluster-select-badge" aria-hidden="true">+</div>
      )}

      {/* Body */}
      <div className="cluster-card-body">
        {editing ? (
          <form onSubmit={submitEdit} onClick={e => e.stopPropagation()}>
            <input
              ref={inputRef}
              className="input cluster-name-input"
              value={nameVal}
              onChange={e => setNameVal(e.target.value)}
              onBlur={cancelEdit}
              onKeyDown={e => e.key === 'Escape' && cancelEdit()}
              maxLength={80}
            />
          </form>
        ) : (
          <div className="cluster-name" title={cluster.name}>{cluster.name}</div>
        )}

        <div className="cluster-meta">
          <span className="badge badge-cyan">
            {cluster.signatures?.length ?? 0} sample{cluster.signatures?.length !== 1 ? 's' : ''}
          </span>
          {cluster.is_confirmed
            ? <span className="badge badge-emerald">Confirmed</span>
            : <span className="badge badge-amber">Unknown</span>
          }
        </div>

        {/* Card actions */}
        {!mergeMode && (
          <div className="cluster-card-actions" onClick={e => e.stopPropagation()}>
            <button
              id={`btn-rename-${cluster.id}`}
              className="btn btn-ghost btn-sm"
              style={{ flex: 1 }}
              onClick={startEdit}
              title="Rename or confirm identity"
            >
              Rename
            </button>
            <button
              id={`btn-delete-${cluster.id}`}
              className="btn btn-danger btn-sm btn-icon"
              onClick={() => onDelete(cluster)}
              title="Delete cluster"
            >
              Del
            </button>
          </div>
        )}
      </div>
    </article>
  )
}

/* -- Main page -- */
export default function ClusterWorkspace() {
  const toast = useToast()
  const [clusters,  setClusters]  = useState([])
  const [loading,   setLoading]   = useState(true)
  const [mergeMode, setMergeMode] = useState(false)
  const [selected,  setSelected]  = useState([])
  const [toDelete,  setToDelete]  = useState(null)
  const pollRef = useRef(null)

  /* -- Data fetching -- */
  const fetchClusters = useCallback(async () => {
    try {
      const data = await getClusters()
      setClusters(data)
    } catch {
      // Silently fail if backend is unreachable
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    fetchClusters()
    pollRef.current = setInterval(fetchClusters, 10000)
    return () => clearInterval(pollRef.current)
  }, [fetchClusters])

  /* -- Rename -- */
  async function handleRename(clusterId, name) {
    try {
      await confirmCluster(clusterId, name)
      setClusters(prev =>
        prev.map(c => c.id === clusterId ? { ...c, name, is_confirmed: 1 } : c)
      )
      toast('success', 'Identity confirmed', name)
    } catch (e) {
      toast('error', 'Rename failed', e.message)
    }
  }

  /* -- Merge -- */
  function toggleSelect(id) {
    setSelected(prev =>
      prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]
    )
  }

  async function handleMerge() {
    if (selected.length < 2) {
      toast('info', 'Select at least 2 clusters to merge')
      return
    }
    const [target, ...sources] = selected
    try {
      await mergeClusters(sources, target)
      toast('success', 'Clusters merged', `${sources.length + 1} clusters combined`)
      setSelected([])
      setMergeMode(false)
      fetchClusters()
    } catch (e) {
      toast('error', 'Merge failed', e.message)
    }
  }

  /* -- Delete -- */
  async function handleDelete() {
    if (!toDelete) return
    try {
      await deleteCluster(toDelete.id)
      setClusters(prev => prev.filter(c => c.id !== toDelete.id))
      toast('success', 'Cluster deleted', toDelete.name)
    } catch (e) {
      toast('error', 'Delete failed', e.message)
    } finally {
      setToDelete(null)
    }
  }

  function exitMergeMode() {
    setMergeMode(false)
    setSelected([])
  }

  return (
    <main className="page">
      <div className="container">

        {/* Header */}
        <div className="section-header">
          <div>
            <h1 className="section-title">Cluster Workspace</h1>
            <p style={{ marginTop: '4px', fontSize: '0.85rem' }}>
              {clusters.length} cluster{clusters.length !== 1 ? 's' : ''} detected
            </p>
          </div>
          <div style={{ display: 'flex', gap: 'var(--sp-3)' }}>
            <button
              id="btn-refresh-clusters"
              className="btn btn-ghost btn-sm"
              onClick={fetchClusters}
            >
              Refresh
            </button>
            {!mergeMode ? (
              <button
                id="btn-enter-merge-mode"
                className="btn btn-violet btn-sm"
                onClick={() => setMergeMode(true)}
                disabled={clusters.length < 2}
              >
                Merge Mode
              </button>
            ) : (
              <button
                id="btn-exit-merge-mode"
                className="btn btn-ghost btn-sm"
                onClick={exitMergeMode}
              >
                Cancel
              </button>
            )}
          </div>
        </div>

        {/* Merge hint banner */}
        {mergeMode && (
          <div
            className="card"
            style={{
              padding: 'var(--sp-4)',
              marginBottom: 'var(--sp-5)',
              borderColor: 'var(--border-accent)',
              background: 'var(--cyan-dim)',
            }}
          >
            <p style={{ color: 'var(--cyan)', fontSize: '0.875rem', fontWeight: 500 }}>
              Select 2 or more clusters to merge. The first cluster selected becomes the
              merge target.{' '}
              <span style={{ color: 'var(--text-secondary)' }}>
                {selected.length} selected
              </span>
            </p>
          </div>
        )}

        {/* Grid */}
        {loading ? (
          <div className="cluster-grid">
            {[...Array(6)].map((_, i) => (
              <div key={i} className="card" style={{ overflow: 'hidden' }}>
                <div
                  className="skeleton"
                  style={{ aspectRatio: '1', width: '100%', borderRadius: 0 }}
                />
                <div style={{ padding: 'var(--sp-3) var(--sp-4)' }}>
                  <div className="skeleton" style={{ height: '14px', width: '70%', marginBottom: '8px' }} />
                  <div className="skeleton" style={{ height: '10px', width: '40%' }} />
                </div>
              </div>
            ))}
          </div>
        ) : clusters.length === 0 ? (
          <div className="empty-state card">
            <div className="empty-icon">[none]</div>
            <h3>No clusters yet</h3>
            <p>
              Start the monitor or upload a photo to begin detecting and clustering faces.
            </p>
          </div>
        ) : (
          <div className="cluster-grid">
            {clusters.map(c => (
              <ClusterCard
                key={c.id}
                cluster={c}
                selected={selected.includes(c.id)}
                mergeMode={mergeMode}
                onSelect={toggleSelect}
                onRename={handleRename}
                onDelete={setToDelete}
              />
            ))}
          </div>
        )}
      </div>

      {/* Floating merge action bar */}
      {mergeMode && selected.length >= 2 && (
        <div className="merge-bar" role="toolbar" aria-label="Merge controls">
          <span>{selected.length} clusters selected</span>
          <button
            id="btn-execute-merge"
            className="btn btn-primary btn-sm"
            onClick={handleMerge}
          >
            Merge Now
          </button>
        </div>
      )}

      {/* Delete confirmation modal */}
      {toDelete && (
        <DeleteModal
          cluster={toDelete}
          onConfirm={handleDelete}
          onCancel={() => setToDelete(null)}
        />
      )}
    </main>
  )
}
