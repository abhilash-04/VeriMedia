"""
audio.py — Audio analysis module (real implementation).

Public API
──────────
    analyze_audio(pcm_bytes: bytes, sample_rate: int = 16000) -> dict

Architecture
────────────
Extracts acoustic features using librosa and applies one of two scoring methods:

  1. Heuristic scoring (always active / fallback)
     ────────────────────────────────────────────
     Uses `librosa.pyin` for fundamental frequency (F0/pitch) estimation
     and `librosa.feature.spectral_flatness` for spectral distribution.
     Synthesised speech often exhibits unnaturally smooth pitch contours
     (low variance) and abnormal spectral flatness compared to human speech.
     We map these variances to a 0–1 score using heuristic thresholds.

  2. ONNX voice-spoof classifier (optional)
     ──────────────────────────────────────
     If MODEL_PATH is set to an ONNX checkpoint, we extract MFCCs
     (typically 40 coefficients) and pass them to the model.
     Expects a model with a single scalar output (probability or logit).

Blending
────────
  score = clf_score       (if classifier present)
  score = heuristic_score (no classifier)

"""

from __future__ import annotations

import logging
import os
import sys
from typing import Optional

import librosa
import numpy as np

logger = logging.getLogger(__name__)

# ── ONNX voice-spoof classifier — optional, loaded from MODEL_PATH env var ────

MODEL_PATH: str = os.environ.get("MODEL_PATH", "").strip()

_ort_session   = None
_ort_input_name: str = ""

if MODEL_PATH:
    if not MODEL_PATH.endswith(".onnx"):
        logger.info("MODEL_PATH is not an .onnx file (likely a vision model). Audio will use heuristics only.")
    elif os.path.isfile(MODEL_PATH):
        try:
            import onnxruntime as ort
            _ort_session = ort.InferenceSession(
                MODEL_PATH,
                providers=["CUDAExecutionProvider", "CPUExecutionProvider"],
            )
            _ort_input_name = _ort_session.get_inputs()[0].name
            logger.info("ONNX audio classifier loaded: %s (input=%s)", MODEL_PATH, _ort_input_name)
        except Exception as exc:
            logger.warning("Failed to load ONNX model from %s: %s — audio will use heuristics only", MODEL_PATH, exc)
    else:
        logger.warning("MODEL_PATH set but not found: %s — audio will use heuristics only", MODEL_PATH)
else:
    logger.info("MODEL_PATH not set — audio will use heuristics only")


# ── Tuning constants for heuristics ───────────────────────────────────────────

# Synthetic voices often have very low pitch variance compared to natural speech.
# Natural pitch std dev is typically > 20 Hz, synthetic can be < 10 Hz.
_PITCH_VAR_NATURAL_THRESHOLD = 25.0
_PITCH_VAR_SYNTH_THRESHOLD   = 8.0

# Spectral flatness: noise-like vs tone-like.
# Human speech has a specific range of spectral flatness.
_FLATNESS_MEAN_SYNTH_THRESHOLD = 0.05


# ── Public API ────────────────────────────────────────────────────────────────

def analyze_audio(pcm_bytes: bytes, sample_rate: int = 16000) -> dict:
    """
    Analyse a chunk of Float32 PCM audio for manipulation/spoofing signals.

    Parameters
    ----------
    pcm_bytes : bytes
        Raw little-endian float32 samples.
    sample_rate : int
        Sample rate in Hz (default 16000).

    Returns
    -------
    dict
        {
          "score":      float,  # 0.0 = authentic, 1.0 = manipulated
          "evidence":   str,
          "signals":    dict,
        }
    """
    # 1. Convert PCM bytes to numpy float32 array
    if not pcm_bytes:
        return {"score": 0.0, "evidence": "empty audio chunk", "signals": {}}
        
    y = np.frombuffer(pcm_bytes, dtype=np.float32)
    
    if len(y) < sample_rate * 0.1: # less than 100ms
        return {"score": 0.0, "evidence": "audio chunk too short", "signals": {}}

    logger.debug("audio: analysing %d samples (%.2fs)", len(y), len(y) / sample_rate)

    # 2. Extract features
    # MFCCs (for ONNX classifier)
    mfccs = librosa.feature.mfcc(y=y, sr=sample_rate, n_mfcc=40)
    
    # Pitch contour (for heuristics)
    f0, voiced_flag, voiced_probs = librosa.pyin(y, fmin=librosa.note_to_hz('C2'), fmax=librosa.note_to_hz('C7'), sr=sample_rate)
    
    # Spectral flatness (for heuristics)
    flatness = librosa.feature.spectral_flatness(y=y)[0]

    signals = {
        "pitch_std": 0.0,
        "flatness_mean": 0.0,
        "classifier": None
    }

    # 3. Calculate heuristic score
    f0_voiced = f0[voiced_flag] if f0 is not None else []
    
    if len(f0_voiced) > 5:
        pitch_std = float(np.nanstd(f0_voiced))
        signals["pitch_std"] = round(pitch_std, 4)
        
        # Map pitch_std to a 0-1 spoof score (lower std = more likely synth)
        if pitch_std <= _PITCH_VAR_SYNTH_THRESHOLD:
            pitch_spoof_score = 0.9
        elif pitch_std >= _PITCH_VAR_NATURAL_THRESHOLD:
            pitch_spoof_score = 0.1
        else:
            # Linear interpolation between thresholds
            pitch_spoof_score = 0.9 - 0.8 * ((pitch_std - _PITCH_VAR_SYNTH_THRESHOLD) / (_PITCH_VAR_NATURAL_THRESHOLD - _PITCH_VAR_SYNTH_THRESHOLD))
    else:
        pitch_spoof_score = 0.0 # Not enough voiced frames

    flatness_mean = float(np.mean(flatness))
    signals["flatness_mean"] = round(flatness_mean, 4)
    
    flatness_spoof_score = 0.6 if flatness_mean < _FLATNESS_MEAN_SYNTH_THRESHOLD else 0.1
    
    heuristic_score = (pitch_spoof_score * 0.7) + (flatness_spoof_score * 0.3)

    # 4. Run classifier if available
    clf_score = _run_classifier(mfccs)
    
    if clf_score is not None:
        signals["classifier"] = round(clf_score, 4)
        final_score = clf_score
        evidence = f"classifier={clf_score:.3f}"
    else:
        final_score = heuristic_score
        evidence = f"heuristic only \u2014 no trained classifier loaded (pitch_std={signals['pitch_std']}, flatness={signals['flatness_mean']})"

    return {
        "score": round(float(final_score), 4),
        "evidence": evidence,
        "signals": signals,
    }


# ── Internal: ONNX classifier ─────────────────────────────────────────────────

def _run_classifier(mfccs: np.ndarray) -> Optional[float]:
    """
    Run the ONNX voice-spoof classifier on MFCC features.
    """
    if _ort_session is None:
        return None

    try:
        # Expand dims to match typical model inputs: e.g., (1, 1, 40, T)
        inp = mfccs[np.newaxis, np.newaxis, :, :].astype(np.float32)
        
        raw_out = float(_ort_session.run(None, {_ort_input_name: inp})[0].ravel()[0])

        # Apply sigmoid if logit
        if not (0.0 <= raw_out <= 1.0):
            raw_out = 1.0 / (1.0 + np.exp(-raw_out))

        return float(np.clip(raw_out, 0.0, 1.0))
    except Exception as exc:
        logger.warning("ONNX inference error: %s", exc)
        return None


# ── CLI test harness ───────────────────────────────────────────────────────────

if __name__ == "__main__":
    """
    Test audio.py against a local WAV file.

    Usage:
        python -m app.modules.audio path/to/audio.wav
    """
    import json
    import soundfile as sf

    logging.basicConfig(
        level=logging.INFO,
        format="%(levelname)-8s  %(name)s  %(message)s",
    )

    if len(sys.argv) < 2:
        print("Usage: python -m app.modules.audio <audio.wav>")
        sys.exit(1)

    audio_path = sys.argv[1]
    
    try:
        # Load audio using soundfile to ensure we get raw floats
        y, sr = sf.read(audio_path, dtype='float32')
        if len(y.shape) > 1:
            y = y.mean(axis=1) # mix to mono
            
        # Resample to 16k if needed (for test only, normally done by client)
        if sr != 16000:
            y = librosa.resample(y, orig_sr=sr, target_sr=16000)
            sr = 16000
            
        pcm_bytes = y.tobytes()
        
    except Exception as e:
        print(f"Failed to load audio {audio_path}: {e}")
        sys.exit(1)

    print(f"\nAnalysing: {audio_path} ({len(y)} samples @ {sr}Hz)\n")
    
    result = analyze_audio(pcm_bytes, sample_rate=sr)
    print(json.dumps(result, indent=2))

    score = result.get("score", 0)
    if score < 0.33:
        verdict = f"[OK]  Likely NATURAL     (score={score:.4f})"
    elif score < 0.66:
        verdict = f"[~]  UNCERTAIN          (score={score:.4f})"
    else:
        verdict = f"[!]  Likely SYNTHESISED (score={score:.4f})"
    print(f"\n{verdict}")
