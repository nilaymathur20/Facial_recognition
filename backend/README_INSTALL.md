# Installation Guide

Your system is protecting its core Python packages (PEP 668). You need to install everything inside an isolated virtual environment. Here are the exact steps to get it running safely.

### 1. Install System Dependencies
First, ensure your system has the tools to build virtual environments and display UI if needed (OpenCV sometimes relies on libgl1).
```bash
sudo apt-get update
sudo apt-get install -y python3-venv python3-full libgl1
```

### 2. Create the Virtual Environment
Create a folder inside your project (`facial_recognition_new`) that will hold all the installed packages safely:
```bash
python3 -m venv venv
```

### 3. Activate the Environment
You must run this command **every time** you open a new terminal window to work on the project. Your command prompt will change to `(venv)` to let you know it's active.
```bash
source venv/bin/activate
```

### 4. Install the Packages Safely
Now that your environment is active, `pip` is safe to use. Install the required libraries:
```bash
pip install fastapi uvicorn faiss-cpu python-multipart jinja2 insightface onnxruntime chromadb opencv-python numpy
```

### 5. Run the Server
With the environment active, start the server:
```bash
python -m face_monitor.main
```
Then open `http://localhost:8000` in your web browser!
