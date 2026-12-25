# VeriMedia 🛡️

A real-time, multi-modal deepfake and misinformation detection pipeline built for hackathons.

## Features
- **Visual**: Detects GAN upsampling frequency artifacts and runs optional ONNX deepfake classifiers.
- **Audio**: Detects synthetic speech via pitch contour variance and spectral flatness heuristics, with optional ONNX voice-spoof classifier support.
- **Context**: Real-time transcription (faster-whisper) and semantic search (sentence-transformers + FAISS) against a seed corpus of verified news to catch "cheapfakes" (old media reused out of context).
- **Architecture**: A Chrome MV3 extension (or local React Dashboard) streams video frames and PCM audio chunks over WebSockets to a concurrent FastAPI backend.
- **Certification**: Generates tamper-evident PDF audit reports via ReportLab.

---

## Quick Start (Docker)

The easiest way to run the backend and dashboard together is via Docker Compose:

```bash
docker-compose up --build
```
- Backend (FastAPI + WebSockets) will be available at `http://localhost:8000`
- Dashboard (React) will be available at `http://localhost:5173`

---

## Manual Setup (Without Docker)

### 1. Start the Backend
Requires Python 3.11+.

```bash
cd backend
python -m venv venv
source venv/bin/activate  # Or `venv\Scripts\activate` on Windows
pip install -r requirements.txt
uvicorn app.main:app --reload --port 8000
```

### 2. Start the Dashboard
Requires Node 20+.

```bash
cd dashboard
npm install
npm run dev
```

### 3. Chrome Extension
If you want to use the live browser capture instead of the React dashboard:
1. Open Chrome and go to `chrome://extensions/`
2. Enable **Developer mode** in the top right.
3. Click **Load unpacked** and select the `VeriMedia/extension` folder.
4. Pin the extension to your toolbar. Click the icon on any page with a `<video>` element to start live analysis!

*(Note: The extension is hardcoded to connect to `ws://localhost:8000/ws/stream` for local testing).*

---

## Integration Testing

You can verify the entire WebSocket pipeline end-to-end without opening a browser using the provided integration script.

```bash
cd backend
# Make sure your backend server is running in another terminal window first!
pip install websockets soundfile librosa
python integration_test.py
```

---

## ⚠️ Model Disclosure (For Hackathon Judging)

VeriMedia is built to gracefully degrade to powerful heuristics if dedicated deepfake classification checkpoints are not loaded. 

Currently, the backend is running with the following configuration:
- **Vision Pipeline**: `HEURISTIC ONLY`. Uses FFT-based frequency analysis to detect GAN upsampling artifacts. (Face detection uses MediaPipe Tasks API with `blaze_face_short_range.tflite`).
- **Audio Pipeline**: `HEURISTIC ONLY`. Uses `librosa.pyin` pitch contour standard deviation and spectral flatness to flag unnaturally smooth synthetic speech.
- **Context Pipeline**: `FULLY OPERATIONAL`. Uses `faster-whisper` (tiny.en) for real-time transcription and `sentence-transformers` (all-MiniLM-L6-v2) to query a FAISS index of seed articles.

*To enable the deep learning classifiers, set the `$MODEL_PATH` environment variable in the backend to an exported ONNX checkpoint before starting `uvicorn`.*
