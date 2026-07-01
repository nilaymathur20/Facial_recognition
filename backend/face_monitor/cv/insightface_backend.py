import cv2
import numpy as np
from face_monitor.config import CONFIG

_app = None

def _get_app():
    global _app
    if _app is None:
        try:
            from insightface.app import FaceAnalysis
        except ImportError:
            raise ImportError("insightface is not installed.")

        providers = ['CUDAExecutionProvider'] if CONFIG.USE_GPU else ['CPUExecutionProvider']
        _app = FaceAnalysis(name=CONFIG.MODEL_NAME, providers=providers)
        _app.prepare(ctx_id=0, det_size=CONFIG.DET_SIZE)
    return _app

def detect_faces(bgr_frame: np.ndarray):
    """
    Returns a list of dicts:
    {
      "bbox": [x1, y1, x2, y2],
      "embedding": np.ndarray (normalized, shape 512)
    }
    """
    app = _get_app()
    faces = app.get(bgr_frame)
    detected = []
    
    for face in faces:
        emb = face.normed_embedding
        if emb is None:
            continue
            
        norm = np.linalg.norm(emb)
        if norm > 0:
            emb = emb / norm
            
        bbox = [int(v) for v in face.bbox]
        # ensure bbox is within frame bounds
        h, w = bgr_frame.shape[:2]
        bbox[0] = max(0, bbox[0])
        bbox[1] = max(0, bbox[1])
        bbox[2] = min(w, bbox[2])
        bbox[3] = min(h, bbox[3])
        
        detected.append({
            "bbox": bbox,
            "embedding": np.array(emb, dtype=np.float32)
        })
        
    return detected
