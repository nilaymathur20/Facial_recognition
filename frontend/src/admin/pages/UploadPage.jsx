/**
 * UploadPage.jsx - Drag-and-drop image upload for manual face processing.
 *
 * Backend endpoint used:
 *   POST /api/upload  (multipart/form-data, field: "file")
 *   -> { status, faces_processed } | { error }
 */

import { useEffect, useRef, useState } from 'react'
import { uploadImage } from '../../shared/api/client'
import { useToast } from '../../shared/components/Toast'

export default function UploadPage() {
  const toast        = useToast()
  const fileInputRef = useRef(null)
  const [file,      setFile]      = useState(null)
  const [preview,   setPreview]   = useState(null)
  const [dragging,  setDragging]  = useState(false)
  const [uploading, setUploading] = useState(false)
  const [result,    setResult]    = useState(null)   // { success, message }

  useEffect(() => {
    return () => {
      if (preview) URL.revokeObjectURL(preview)
    }
  }, [preview])

  /* -- File selection -- */
  function pickFile(f) {
    if (!f || !f.type.startsWith('image/')) {
      toast('error', 'Invalid file', 'Please select an image file (JPEG, PNG, etc.)')
      return
    }
    setFile(f)
    setResult(null)
    setPreview(URL.createObjectURL(f))
  }

  function handleInputChange(e) { pickFile(e.target.files?.[0]) }

  function handleDrop(e) {
    e.preventDefault()
    setDragging(false)
    pickFile(e.dataTransfer.files?.[0])
  }

  function handleDragOver(e) { e.preventDefault(); setDragging(true) }
  function handleDragLeave()  { setDragging(false) }

  /* -- Upload -- */
  async function handleUpload() {
    if (!file) return
    setUploading(true)
    setResult(null)
    try {
      const data = await uploadImage(file)
      if (data.error) {
        setResult({ success: false, message: data.error })
        toast('error', 'Processing failed', data.error)
      } else {
        setResult({
          success: true,
          message: `${data.faces_processed} face${data.faces_processed !== 1 ? 's' : ''} detected and clustered successfully.`,
        })
        toast('success', 'Upload complete', `${data.faces_processed} face(s) processed`)
      }
    } catch (e) {
      setResult({ success: false, message: e.message })
      toast('error', 'Upload failed', e.message)
    } finally {
      setUploading(false)
    }
  }

  function handleReset() {
    setFile(null)
    setPreview(null)
    setResult(null)
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  return (
    <main className="page">
      <div className="container">
        <div className="section-header">
          <div>
            <h1 className="section-title">Image Intake</h1>
            <p style={{ marginTop: '4px', fontSize: '0.85rem' }}>
              Upload an image to process it through the same face detection pipeline
              as the live camera feed.
            </p>
          </div>
        </div>

        <div className="upload-layout">

          {/* -- Drop Zone -- */}
          <div
            id="upload-dropzone"
            className={`dropzone ${dragging ? 'drag-over' : ''}`}
            onDrop={handleDrop}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onClick={() => fileInputRef.current?.click()}
            role="button"
            tabIndex={0}
            aria-label="Drop zone -- click or drag an image here"
            onKeyDown={e => e.key === 'Enter' && fileInputRef.current?.click()}
          >
            <div className="dropzone-icon">[+]</div>
            <h3>{dragging ? 'Release to upload' : 'Drop image to analyze'}</h3>
            <p>or click to browse files</p>
            <span className="badge badge-cyan">JPEG &middot; PNG &middot; WebP &middot; BMP</span>

            <input
              ref={fileInputRef}
              id="upload-file-input"
              type="file"
              accept="image/*"
              style={{ display: 'none' }}
              onChange={handleInputChange}
            />
          </div>

          {/* -- Preview Panel -- */}
          <div className="card preview-card">
            <h3>Preview &amp; Result</h3>

            {preview ? (
              <>
                <img
                  src={preview}
                  alt="Selected image preview"
                  className="preview-img"
                />
                <p style={{ fontSize: '0.82rem', marginBottom: 'var(--sp-3)' }}>
                  {file.name}
                  <span style={{ color: 'var(--text-muted)', marginLeft: '8px' }}>
                    ({(file.size / 1024).toFixed(1)} KB)
                  </span>
                </p>

                <div style={{ display: 'flex', gap: 'var(--sp-3)' }}>
                  <button
                    id="btn-submit-upload"
                    className="btn btn-primary"
                    style={{ flex: 1 }}
                    onClick={handleUpload}
                    disabled={uploading}
                  >
                    {uploading
                      ? <><span className="spinner" /> Processing...</>
                      : 'Analyze image'}
                  </button>
                  <button
                    id="btn-reset-upload"
                    className="btn btn-ghost btn-icon"
                    onClick={handleReset}
                    title="Clear selection"
                    disabled={uploading}
                  >
                    x
                  </button>
                </div>

                {result && (
                  <div className={`upload-result ${result.success ? 'success' : 'error'}`}>
                    {result.message}
                  </div>
                )}
              </>
            ) : (
              <div className="empty-state" style={{ padding: 'var(--sp-8) var(--sp-4)' }}>
                <div className="empty-icon">[img]</div>
                <p>No image selected. Drop one on the left or click to browse.</p>
              </div>
            )}
          </div>
        </div>

        {/* -- Info section -- */}
        <div
          className="card"
          style={{
            padding: 'var(--sp-6)',
            maxWidth: '900px',
            margin: 'var(--sp-8) auto 0',
          }}
        >
          <h3 style={{ marginBottom: 'var(--sp-6)' }}>How manual upload works</h3>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
              gap: 'var(--sp-6)',
            }}
          >
            {[
              { step: '01', title: 'Detect',  desc: 'InsightFace locates all faces in the uploaded image.' },
              { step: '02', title: 'Embed',   desc: 'A 512-dimensional face embedding is extracted per face.' },
              { step: '03', title: 'Cluster', desc: 'Each embedding is matched to existing clusters or a new one is created.' },
              { step: '04', title: 'Log',     desc: 'The detection is saved to MySQL and appears in the History tab.' },
            ].map(s => (
              <div key={s.step}>
                <div
                  style={{
                    fontSize: '0.7rem',
                    fontWeight: 700,
                    color: 'var(--cyan)',
                    letterSpacing: '0.08em',
                    marginBottom: 'var(--sp-2)',
                  }}
                >
                  STEP {s.step}
                </div>
                <h4 style={{ marginBottom: '4px' }}>{s.title}</h4>
                <p style={{ fontSize: '0.82rem' }}>{s.desc}</p>
              </div>
            ))}
          </div>
        </div>
      </div>
    </main>
  )
}
