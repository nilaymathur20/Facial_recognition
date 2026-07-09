import os
from dataclasses import dataclass
from dotenv import load_dotenv
from pathlib import Path

# Load environment variables from .env file before anything else
env_path = Path(__file__).parent.parent / ".env"
load_dotenv(dotenv_path=env_path)

BACKEND_DIR = Path(__file__).resolve().parent.parent
PROJECT_DIR = BACKEND_DIR.parent
DATA_DIR = Path(
    os.getenv("VISION_MONITOR_DATA_DIR")
    or os.getenv("FACE_MONITOR_DATA_DIR")
    or PROJECT_DIR / "data"
).expanduser().resolve()


def _env_bool(name: str, default: bool = True) -> bool:
    value = os.getenv(name)
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True)
class AppConfig:
    # CV config
    MODEL_NAME: str = "buffalo_l"
    USE_GPU: bool = False
    DET_SIZE: tuple = (640, 640)
    
    # Clustering Configuration
    CLUSTER_THRESHOLD: float = 0.55   # Minimum similarity to match an existing cluster
    
    # MySQL Database Configuration
    MYSQL_HOST: str = os.getenv("MYSQL_HOST")
    MYSQL_USER: str = os.getenv("MYSQL_USER")
    MYSQL_PASSWORD: str = os.getenv("MYSQL_PASSWORD")
    MYSQL_DB: str = os.getenv("MYSQL_DB")
    

    
    # Paths
    # Kept only so the old one-time migration script can locate legacy data.
    # Runtime storage no longer creates or reads ChromaDB.
    CHROMA_DIR: str = os.getenv(
        "FACE_MONITOR_CHROMA_DIR",
        str(BACKEND_DIR / "data" / "chroma"),
    )
    FACES_DIR: str = os.getenv(
        "FACE_MONITOR_FACES_DIR",
        str(DATA_DIR / "faces"),
    )

    # --- Backend Model-Level Updates ---
    RECOGNITION_LOCK_SECONDS: int = 3
    RECOGNITION_LOCK_MIN_SCORE: float = 0.85
    CONFIRMATION_FRAMES: int = 3
    CONFIRMATION_MIN_SCORE: float = 0.80
    FACE_QUALITY_MIN_SCORE: float = 0.55
    BEST_FACE_REPLACE_MARGIN: float = 0.10
    MAX_SIGNATURES_PER_CLUSTER: int = 5

    ENABLE_DUPLICATE_SUGGESTIONS: bool = True
    DUPLICATE_SUGGESTION_THRESHOLD: float = 0.50
    AUTO_MERGE_CLUSTERS: bool = False

    ENABLE_CONFIDENCE_STABILIZATION: bool = True
    STABILIZATION_HISTORY_SIZE: int = 5

    # Enterprise features can be rolled out independently.
    ENABLE_DISPLAY_NAMES: bool = _env_bool("ENABLE_DISPLAY_NAMES")
    ENABLE_DEVICE_FINGERPRINTING: bool = _env_bool("ENABLE_DEVICE_FINGERPRINTING")
    ENABLE_REMOTE_CAMERA_CONTROL: bool = _env_bool("ENABLE_REMOTE_CAMERA_CONTROL")

CONFIG = AppConfig()

os.makedirs(CONFIG.FACES_DIR, exist_ok=True)
