import uvicorn
from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from fastapi.middleware.cors import CORSMiddleware

from face_monitor.config import CONFIG
from face_monitor.storage.db import init_db
from face_monitor.api.routes import router

# Ensure DB schema is built
init_db()

app = FastAPI(title="Vision Monitor API")

# Add CORS so React (running on a different port like 3000 or 5173) can talk to FastAPI
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # Allows all origins (change to ["http://localhost:3000"] in production)
    allow_credentials=True,
    allow_methods=["*"],  # Allows all methods (GET, POST, DELETE, etc.)
    allow_headers=["*"],  # Allows all headers
)

# Mount API routes
app.include_router(router)

# Mount static faces directory to serve thumbnails to React
app.mount("/faces", StaticFiles(directory=CONFIG.FACES_DIR), name="faces")

if __name__ == "__main__":
    print("Starting backend server on http://localhost:8000")
    uvicorn.run("face_monitor.main:app", host="0.0.0.0", port=8000, reload=True)

