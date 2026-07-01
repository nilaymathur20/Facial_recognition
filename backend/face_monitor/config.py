import os
from dataclasses import dataclass
from dotenv import load_dotenv
from pathlib import Path

# Load environment variables from .env file before anything else
env_path = Path(__file__).parent.parent / ".env"
load_dotenv(dotenv_path=env_path)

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
    CHROMA_DIR: str = "./data/chroma"
    FACES_DIR: str = "./data/faces"

CONFIG = AppConfig()

os.makedirs(CONFIG.CHROMA_DIR, exist_ok=True)
os.makedirs(CONFIG.FACES_DIR, exist_ok=True)
