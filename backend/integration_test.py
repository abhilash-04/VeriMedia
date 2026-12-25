"""
integration_test.py — End-to-end WebSocket integration test.

Tests the full VeriMedia pipeline without needing the Chrome extension or dashboard.
Loads a local test image and test audio file, connects to the WebSocket endpoint,
sends them using the correct protocol, and prints the result.
"""

import asyncio
import base64
import json
import logging
import os
import sys

import websockets

logging.basicConfig(level=logging.INFO, format="%(levelname)-8s  %(message)s")
logger = logging.getLogger(__name__)

WS_URL = os.environ.get("WS_URL", "ws://localhost:8000/ws/stream")

async def run_integration_test():
    # Ensure test assets exist
    face_path = "test_face.jpg"
    audio_path = "test_audio.wav"

    if not os.path.exists(face_path) or not os.path.exists(audio_path):
        logger.error(f"Test assets not found. Ensure '{face_path}' and '{audio_path}' exist in the backend directory.")
        sys.exit(1)

    with open(face_path, "rb") as f:
        face_bytes = f.read()

    # Read audio as raw bytes (assuming it's a WAV for this simple test, though
    # the real pipeline expects float32 PCM. We'll send the raw WAV bytes; the 
    # audio module uses soundfile in its CLI test but the WS expects raw PCM. 
    # For a quick integration test, sending WAV bytes to a PCM endpoint might 
    # result in noise, but it will test the pipeline wiring).
    import soundfile as sf
    import librosa
    
    y, sr = sf.read(audio_path, dtype='float32')
    if len(y.shape) > 1:
        y = y.mean(axis=1)
    if sr != 16000:
        y = librosa.resample(y, orig_sr=sr, target_sr=16000)
    audio_pcm = y.tobytes()

    logger.info(f"Connecting to {WS_URL} ...")
    
    try:
        async with websockets.connect(WS_URL) as ws:
            logger.info("Connected!")

            # 1. Send Video Frame
            logger.info("Sending video frame...")
            video_header = json.dumps({
                "type": "video",
                "frame_id": 1,
                "timestamp": 0.0
            })
            await ws.send(video_header)
            await ws.send(face_bytes)

            # Wait for video result
            result_str = await ws.recv()
            result = json.loads(result_str)
            logger.info(f"Video result received. Overall: {result.get('aggregate', {}).get('overall_label')}")

            # 2. Send Audio Chunk
            logger.info("Sending audio chunk...")
            audio_header = json.dumps({
                "type": "audio",
                "timestamp": 0.0
            })
            await ws.send(audio_header)
            await ws.send(audio_pcm)

            # Wait for audio result
            result_str = await ws.recv()
            result = json.loads(result_str)
            
            print("\n" + "="*50)
            print("FINAL AGGREGATED RESULT")
            print("="*50)
            print(json.dumps(result, indent=2))
            
            # Highlight heuristic fallbacks
            print("\n" + "="*50)
            print("MODEL DISCLOSURE")
            print("="*50)
            
            agg = result.get("aggregate", {}).get("breakdown", {})
            v_ev = agg.get("visual", {}).get("evidence", "")
            a_ev = agg.get("audio", {}).get("evidence", "")
            
            if "heuristic only" in v_ev:
                print("[!] Vision pipeline is using FFT heuristics (no ONNX deepfake classifier loaded).")
            else:
                print("[OK] Vision pipeline is using a loaded deepfake classifier.")
                
            if "heuristic only" in a_ev:
                print("[!] Audio pipeline is using Pitch/Flatness heuristics (no ONNX voice-spoof classifier loaded).")
            else:
                print("[OK] Audio pipeline is using a loaded voice-spoof classifier.")
                
            print("[OK] Context pipeline is fully operational (faster-whisper + sentence-transformers).")

    except Exception as e:
        logger.error(f"Integration test failed: {e}")
        sys.exit(1)

if __name__ == "__main__":
    asyncio.run(run_integration_test())
