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
  deleteClusterSignatures,
  getSessionsHistory,
  getDuplicateFlags,
  dismissDuplicateFlag,
  mergeDuplicateFlag,
  faceImageUrl,
} from '../../shared/api/client'
import { useToast } from '../../shared/components/Toast'

const USER_LABELS = {
  admin: 'Admin',
  user: 'User',
  user1: 'User 1',
  user2: 'User 2',
  user3: 'User 3',
}

function userLabel(userId) {
  return USER_LABELS[userId] || userId || 'User'
}

function imageCandidatesForCluster(cluster) {
  const candidates = [
    ...(cluster.signatures || []),
    ...(cluster.thumbnail_candidates || []),
  ]
  const seen = new Set()
  return candidates.filter(candidate => {
    if (!candidate) return false
    const key = String(candidate).replace(/\.jpg$/i, '').toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function FaceImage({
  src,
  alt,
  className,
  style,
  onClick,
  fallbackClassName = 'cluster-thumb-placeholder',
  fallbackStyle,
  fallback = '[face]',
}) {
  const [failedSrc, setFailedSrc] = useState(null)

  if (!src || failedSrc === src) {
    return (
      <div className={fallbackClassName} style={{ display: 'flex', ...fallbackStyle }}>
        {fallback}
      </div>
    )
  }

  return (
    <img
      src={src}
      alt={alt}
      className={className}
      style={style}
      onClick={onClick}
      onError={() => setFailedSrc(src)}
    />
  )
}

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

function BulkDeleteModal({ clusters, onConfirm, onCancel }) {
  return (
    <div className="modal-overlay" role="dialog" aria-modal="true" aria-labelledby="bulk-del-title">
      <div className="modal">
        <h3 id="bulk-del-title">Delete Selected Clusters?</h3>
        <p>
          This will permanently remove {clusters.length} selected clusters, their detections,
          and associated face images. This action cannot be undone.
        </p>
        <div className="bulk-delete-list">
          {clusters.map(cluster => (
            <div key={cluster.id}>
              <strong>{cluster.name}</strong>
              <code>{cluster.id.slice(0, 8)}...</code>
            </div>
          ))}
        </div>
        <div className="modal-actions">
          <button className="btn btn-ghost" onClick={onCancel}>
            Cancel
          </button>
          <button className="btn btn-danger" onClick={onConfirm}>
            Delete {clusters.length}
          </button>
        </div>
      </div>
    </div>
  )
}

function SampleDeleteModal({ cluster, signatureIds, onConfirm, onCancel }) {
  return (
    <div className="modal-overlay" role="dialog" aria-modal="true" aria-labelledby="sample-del-title">
      <div className="modal">
        <h3 id="sample-del-title">Delete Selected Samples?</h3>
        <p>
          This will permanently remove {signatureIds.length} selected face sample
          {signatureIds.length !== 1 ? 's' : ''} from{' '}
          <strong style={{ color: 'var(--text-primary)' }}>{cluster.name}</strong>.
          Detection history for the cluster will remain.
        </p>
        <div className="bulk-delete-list">
          {signatureIds.map(sigId => (
            <div key={sigId}>
              <strong>Sample</strong>
              <code>{sigId.slice(0, 12)}...</code>
            </div>
          ))}
        </div>
        <div className="modal-actions">
          <button className="btn btn-ghost" onClick={onCancel}>
            Cancel
          </button>
          <button className="btn btn-danger" onClick={onConfirm}>
            Delete {signatureIds.length}
          </button>
        </div>
      </div>
    </div>
  )
}

function SampleInspectorModal({ cluster, onCancel, onDeleteSamples }) {
  const signatures = cluster?.signatures || []
  const [selecting, setSelecting] = useState(false)
  const [selectedSamples, setSelectedSamples] = useState([])
  const [confirmDelete, setConfirmDelete] = useState(false)
  const validSelectedSamples = selectedSamples.filter(sigId => signatures.includes(sigId))

  function toggleSample(sigId) {
    setSelectedSamples(prev =>
      prev.includes(sigId) ? prev.filter(id => id !== sigId) : [...prev, sigId]
    )
  }

  function exitSampleDeleteMode() {
    setSelecting(false)
    setSelectedSamples([])
    setConfirmDelete(false)
  }

  async function confirmSampleDelete() {
    await onDeleteSamples(cluster.id, validSelectedSamples)
    exitSampleDeleteMode()
  }

  return (
    <div className="modal-overlay" role="dialog" aria-modal="true" aria-labelledby="sample-title">
      <div className="modal sample-modal">
        <div className="sample-modal-header">
          <div>
            <h3 id="sample-title">Embedding Samples</h3>
            <p>
              {cluster.name} · {signatures.length} sample{signatures.length !== 1 ? 's' : ''}
            </p>
          </div>
          <div className="sample-modal-actions">
            {signatures.length > 0 && (
              selecting ? (
                <>
                  <button className="btn btn-ghost btn-sm" onClick={exitSampleDeleteMode}>
                    Cancel
                  </button>
                  <button
                    className="btn btn-danger btn-sm"
                    disabled={validSelectedSamples.length === 0}
                    onClick={() => setConfirmDelete(true)}
                  >
                    Delete Selected
                  </button>
                </>
              ) : (
                <button className="btn btn-danger btn-sm" onClick={() => setSelecting(true)}>
                  Multi Delete
                </button>
              )
            )}
            <button className="btn btn-ghost btn-sm" onClick={onCancel}>Close</button>
          </div>
        </div>

        {imageCandidatesForCluster(cluster).length === 0 ? (
          <div className="empty-state">
            <div className="empty-icon">[face]</div>
            <h3>No samples stored</h3>
            <p>This cluster does not have face sample images available.</p>
          </div>
        ) : (
          <div className="sample-grid">
            {imageCandidatesForCluster(cluster).map((imageId, index) => (
              <button
                key={imageId}
                type="button"
                className={`sample-card ${validSelectedSamples.includes(imageId) ? 'selected' : ''}`}
                onClick={() => selecting && signatures.includes(imageId) && toggleSample(imageId)}
                aria-pressed={selecting ? validSelectedSamples.includes(imageId) : undefined}
              >
                {selecting && validSelectedSamples.includes(imageId) && (
                  <span className="sample-select-badge" aria-hidden="true">x</span>
                )}
                <FaceImage
                  src={faceImageUrl(imageId)}
                  alt={`Sample ${index + 1} for ${cluster.name}`}
                  fallbackClassName="sample-missing"
                  fallback="[missing]"
                />
                <div className="sample-card-meta">
                  <span>Sample {index + 1}</span>
                  <code>{imageId.replace(/\.jpg$/i, '')}</code>
                </div>
              </button>
            ))}
          </div>
        )}

        {confirmDelete && (
          <SampleDeleteModal
            cluster={cluster}
            signatureIds={validSelectedSamples}
            onConfirm={confirmSampleDelete}
            onCancel={() => setConfirmDelete(false)}
          />
        )}
      </div>
    </div>
  )
}

/* -- Single cluster card -- */
function ClusterCard({ cluster, selected, actionMode, onSelect, onRename, onDelete, onInspectSamples, clusterOwners }) {
  const [editing, setEditing] = useState(false)
  const [nameVal, setNameVal] = useState(cluster.name)
  const [failedThumbs, setFailedThumbs] = useState([])
  const inputRef = useRef(null)
  const imageCandidates = imageCandidatesForCluster(cluster)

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

  const thumbnailCandidate = imageCandidates.find(candidate => !failedThumbs.includes(candidate))
  const thumbSrc = thumbnailCandidate ? faceImageUrl(thumbnailCandidate) : null

  return (
    <article
      id={`cluster-card-${cluster.id}`}
      className={`cluster-card card ${selected ? 'selected' : ''}`}
      onClick={() => actionMode && onSelect(cluster.id)}
      aria-selected={actionMode ? selected : undefined}
      role={actionMode ? 'checkbox' : 'article'}
    >
      {/* Thumbnail */}
      {thumbSrc ? (
        <img
          src={thumbSrc}
          alt={`Face thumbnail for ${cluster.name}`}
          className="cluster-thumb"
          onClick={e => {
            if (actionMode) return
            e.stopPropagation()
            onInspectSamples(cluster)
          }}
          onError={() => setFailedThumbs(current => (
            current.includes(thumbnailCandidate)
              ? current
              : [...current, thumbnailCandidate]
          ))}
        />
      ) : null}
      <div
        className="cluster-thumb-placeholder"
        style={{ display: thumbSrc ? 'none' : 'flex' }}
      >
        [face]
      </div>

      {/* Selection badge */}
      {actionMode && selected && (
        <div className="cluster-select-badge" aria-hidden="true">
          {actionMode === 'delete' ? 'x' : '+'}
        </div>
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
          <button
            type="button"
            className="badge badge-cyan cluster-sample-badge"
            onClick={e => {
              e.stopPropagation()
              onInspectSamples(cluster)
            }}
          >
            {cluster.signatures?.length ?? 0} sample{cluster.signatures?.length !== 1 ? 's' : ''}
          </button>
          {cluster.is_confirmed
            ? <span className="badge badge-emerald">Confirmed</span>
            : <span className="badge badge-amber">Unknown</span>
          }
        </div>

        {/* Card actions */}
        {!actionMode && (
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
              className="btn btn-ghost btn-sm"
              style={{ flex: 1 }}
              onClick={() => onInspectSamples(cluster)}
              title="Inspect individual embedding samples"
            >
              Samples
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

/* -- Potential duplicate flag card (weak-grey zone) -- */
function DuplicateFlagCard({ flag, onMerge, onDismiss }) {
  const scoreColor = flag.best_score >= 0.40 ? '#f59e0b' : '#94a3b8'
  const thumbA = flag.sig_a ? faceImageUrl(flag.sig_a) : null
  const thumbB = flag.sig_b ? faceImageUrl(flag.sig_b) : null

  return (
    <div className="card" style={{
      display: 'grid',
      gridTemplateColumns: '1fr auto 1fr',
      gap: 'var(--sp-4)',
      alignItems: 'center',
      padding: 'var(--sp-4)',
    }}>
      {/* Cluster A */}
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
        <FaceImage
          src={thumbA}
          alt={flag.name_a}
          style={{ width: 72, height: 72, objectFit: 'cover', borderRadius: 8, background: 'var(--surface-2)' }}
          fallbackStyle={{ width: 72, height: 72 }}
        />
        <span style={{ fontSize: '0.82rem', fontWeight: 600, color: 'var(--text-primary)', textAlign: 'center' }}>
          {flag.confirmed_a ? flag.name_a : 'Unknown'}
        </span>
        {flag.confirmed_a && <span className="badge badge-emerald">Confirmed</span>}
      </div>

      {/* Score + actions */}
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}>
        <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', fontFamily: 'var(--font-mono)', textAlign: 'center' }}>
          similarity
        </div>
        <div style={{ fontSize: '1.4rem', fontWeight: 700, color: scoreColor, fontFamily: 'var(--font-mono)' }}>
          {Math.round(flag.best_score * 100)}%
        </div>
        <div style={{ fontSize: '0.65rem', color: 'var(--text-muted)', textAlign: 'center' }}>
          weak grey zone
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, width: '100%' }}>
          <button
            className="btn btn-primary btn-sm"
            style={{ width: '100%' }}
            onClick={() => onMerge(flag)}
          >
            Merge
          </button>
          <button
            className="btn btn-ghost btn-sm"
            style={{ width: '100%' }}
            onClick={() => onDismiss(flag)}
          >
            Dismiss
          </button>
        </div>
        <div style={{ fontSize: '0.65rem', color: 'var(--text-muted)', textAlign: 'center' }}>
          {new Date(flag.flagged_at).toLocaleDateString()}
        </div>
      </div>

      {/* Cluster B */}
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
        <FaceImage
          src={thumbB}
          alt={flag.name_b}
          style={{ width: 72, height: 72, objectFit: 'cover', borderRadius: 8, background: 'var(--surface-2)' }}
          fallbackStyle={{ width: 72, height: 72 }}
        />
        <span style={{ fontSize: '0.82rem', fontWeight: 600, color: 'var(--text-primary)', textAlign: 'center' }}>
          {flag.confirmed_b ? flag.name_b : 'Unknown'}
        </span>
        {flag.confirmed_b && <span className="badge badge-emerald">Confirmed</span>}
      </div>
    </div>
  )
}

/* -- Main page -- */
export default function ClusterWorkspace() {
  const toast = useToast()
  const [clusters,  setClusters]  = useState([])
  const [loading,   setLoading]   = useState(true)
  const [actionMode, setActionMode] = useState(null)
  const [selected,  setSelected]  = useState([])
  const [toDelete,  setToDelete]  = useState(null)
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false)
  const [sampleTarget, setSampleTarget] = useState(null)
  const [dupFlags,  setDupFlags]  = useState([])
  const [clusterOwners, setClusterOwners] = useState({})
  const pollRef = useRef(null)
  const dupPollRef = useRef(null)
  const ownersPollRef = useRef(null)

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

  const fetchDupFlags = useCallback(async () => {
    try {
      const data = await getDuplicateFlags()
      setDupFlags(data || [])
    } catch { /* ignore */ }
  }, [])

  const fetchClusterOwners = useCallback(async () => {
    try {
      const sessions = await getSessionsHistory()
      const owners = {}
      for (const session of sessions || []) {
        for (const det of session.detections || []) {
          if (det.cluster_id && !owners[det.cluster_id]) {
            owners[det.cluster_id] = session.user_id || 'user'
          }
        }
      }
      setClusterOwners(owners)
    } catch { /* ignore */ }
  }, [])

  useEffect(() => {
    const initialClusters = setTimeout(fetchClusters, 0)
    const initialFlags = setTimeout(fetchDupFlags, 0)
    const initialOwners = setTimeout(fetchClusterOwners, 0)
    pollRef.current    = setInterval(fetchClusters, 10000)
    dupPollRef.current = setInterval(fetchDupFlags, 15000)
    ownersPollRef.current = setInterval(fetchClusterOwners, 15000)
    return () => {
      clearTimeout(initialClusters)
      clearTimeout(initialFlags)
      clearTimeout(initialOwners)
      clearInterval(pollRef.current)
      clearInterval(dupPollRef.current)
      clearInterval(ownersPollRef.current)
    }
  }, [fetchClusters, fetchDupFlags, fetchClusterOwners])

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
      setActionMode(null)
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

  async function handleBulkDelete() {
    if (selected.length === 0) {
      toast('info', 'Select clusters to delete')
      return
    }

    const selectedSet = new Set(selected)
    const deleteTargets = clusters.filter(c => selectedSet.has(c.id))

    try {
      await Promise.all(deleteTargets.map(cluster => deleteCluster(cluster.id)))
      setClusters(prev => prev.filter(cluster => !selectedSet.has(cluster.id)))
      toast('success', 'Clusters deleted', `${deleteTargets.length} clusters removed`)
      setSelected([])
      setActionMode(null)
    } catch (e) {
      toast('error', 'Bulk delete failed', e.message)
      fetchClusters()
    } finally {
      setBulkDeleteOpen(false)
    }
  }

  async function handleSampleDelete(clusterId, signatureIds) {
    if (signatureIds.length === 0) {
      toast('info', 'Select samples to delete')
      return
    }

    try {
      await deleteClusterSignatures(clusterId, signatureIds)
      const deletedSet = new Set(signatureIds)
      const keepThumbnail = candidate =>
        !deletedSet.has(String(candidate).replace(/\.jpg$/i, ''))
      setClusters(prev =>
        prev.map(cluster =>
          cluster.id === clusterId
            ? {
                ...cluster,
                signatures: (cluster.signatures || []).filter(sigId => !deletedSet.has(sigId)),
                thumbnail_candidates: (cluster.thumbnail_candidates || []).filter(keepThumbnail),
              }
            : cluster
        )
      )
      setSampleTarget(prev =>
        prev && prev.id === clusterId
          ? {
              ...prev,
              signatures: (prev.signatures || []).filter(sigId => !deletedSet.has(sigId)),
              thumbnail_candidates: (prev.thumbnail_candidates || []).filter(keepThumbnail),
            }
          : prev
      )
      toast('success', 'Samples deleted', `${signatureIds.length} sample${signatureIds.length !== 1 ? 's' : ''} removed`)
    } catch (e) {
      toast('error', 'Sample delete failed', e.message)
      fetchClusters()
    }
  }

  /* -- Duplicate flag actions -- */
  async function handleFlagMerge(flag) {
    try {
      await mergeDuplicateFlag(flag.id)
      setDupFlags(prev => prev.filter(f => f.id !== flag.id))
      toast('success', 'Clusters merged', `${flag.name_a} ← ${flag.name_b}`)
      fetchClusters()
    } catch (e) {
      toast('error', 'Merge failed', e.message)
    }
  }

  async function handleFlagDismiss(flag) {
    try {
      await dismissDuplicateFlag(flag.id)
      setDupFlags(prev => prev.filter(f => f.id !== flag.id))
      toast('info', 'Flag dismissed')
    } catch (e) {
      toast('error', 'Dismiss failed', e.message)
    }
  }

  function exitActionMode() {
    setActionMode(null)
    setSelected([])
    setBulkDeleteOpen(false)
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
            {!actionMode ? (
              <>
                <button
                  id="btn-enter-delete-mode"
                  className="btn btn-danger btn-sm"
                  onClick={() => setActionMode('delete')}
                  disabled={clusters.length < 1}
                >
                  Multi Delete
                </button>
                <button
                  id="btn-enter-merge-mode"
                  className="btn btn-violet btn-sm"
                  onClick={() => setActionMode('merge')}
                  disabled={clusters.length < 2}
                >
                  Merge Mode
                </button>
              </>
            ) : (
              <button
                id="btn-exit-action-mode"
                className="btn btn-ghost btn-sm"
                onClick={exitActionMode}
              >
                Cancel
              </button>
            )}
          </div>
        </div>

        {/* Selection hint banner */}
        {actionMode && (
          <div
            className="card"
            style={{
              padding: 'var(--sp-4)',
              marginBottom: 'var(--sp-5)',
              borderColor: actionMode === 'delete' ? 'rgba(239, 68, 68, 0.42)' : 'var(--border-accent)',
              background: actionMode === 'delete' ? 'var(--red-dim)' : 'var(--cyan-dim)',
            }}
          >
            <p style={{ color: actionMode === 'delete' ? '#ff8b8b' : 'var(--cyan)', fontSize: '0.875rem', fontWeight: 500 }}>
              {actionMode === 'delete'
                ? 'Select one or more clusters to delete in one action.'
                : 'Select 2 or more clusters to merge. The first cluster selected becomes the merge target.'}{' '}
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
                actionMode={actionMode}
                onSelect={toggleSelect}
                onRename={handleRename}
                onDelete={setToDelete}
                onInspectSamples={setSampleTarget}
                clusterOwners={clusterOwners}
              />
            ))}
          </div>
        )}

        {/* Potential Duplicates (weak-grey zone flags) */}
        {dupFlags.length > 0 && (
          <div style={{ marginTop: 'var(--sp-8)' }}>
            <div className="section-header" style={{ marginBottom: 'var(--sp-4)' }}>
              <div>
                <h2 className="section-title" style={{ fontSize: '1.1rem' }}>
                  ⚠ Potential Duplicates
                </h2>
                <p style={{ fontSize: '0.82rem', color: 'var(--text-muted)', marginTop: 4 }}>
                  These pairs scored 0.30–0.44 — possibly the same person at a difficult angle.
                  Review and merge or dismiss.
                </p>
              </div>
              <span className="badge badge-amber" style={{ alignSelf: 'flex-start' }}>
                {dupFlags.length} pending
              </span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)' }}>
              {dupFlags.map(flag => (
                <DuplicateFlagCard
                  key={flag.id}
                  flag={flag}
                  onMerge={handleFlagMerge}
                  onDismiss={handleFlagDismiss}
                />
              ))}
            </div>
          </div>
        )}

      </div>

      {/* Floating selection action bar */}
      {actionMode && selected.length > 0 && (
        <div className={`merge-bar ${actionMode === 'delete' ? 'delete-bar' : ''}`} role="toolbar" aria-label="Selection controls">
          <span>{selected.length} clusters selected</span>
          {actionMode === 'merge' ? (
            <button
              id="btn-execute-merge"
              className="btn btn-primary btn-sm"
              onClick={handleMerge}
              disabled={selected.length < 2}
            >
              Merge Now
            </button>
          ) : (
            <button
              id="btn-execute-bulk-delete"
              className="btn btn-danger btn-sm"
              onClick={() => setBulkDeleteOpen(true)}
            >
              Delete Selected
            </button>
          )}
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
      {bulkDeleteOpen && (
        <BulkDeleteModal
          clusters={clusters.filter(c => selected.includes(c.id))}
          onConfirm={handleBulkDelete}
          onCancel={() => setBulkDeleteOpen(false)}
        />
      )}
      {sampleTarget && (
        <SampleInspectorModal
          cluster={sampleTarget}
          onDeleteSamples={handleSampleDelete}
          onCancel={() => setSampleTarget(null)}
        />
      )}
    </main>
  )
}
