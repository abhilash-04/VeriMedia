"""
vision.py — Video frame analysis module.

Public API
──────────
    analyze_frame(jpeg_bytes: bytes) -> dict

Face detection backends (tried in order at import time)
───────────────────────────────────────────────────────
  1. MediaPipe Tasks API  (mediapipe ≥ 0.10 / 1.x — current)
     Uses blaze_face_short_range.tflite, auto-downloaded to ~/.verimedia/models/
     on first run.

  2. MediaPipe Solutions API  (mediapipe < 0.10.21 — legacy)
     mp.solutions.face_detection.FaceDetection

  3. OpenCV Haar cascade  (always available, lower accuracy)
     haarcascade_frontalface_default.xml bundled with cv2

Manipulation scoring
────────────────────
  1. FFT heuristic  — always active
     Computes 2D FFT magnitude spectrum on the greyscale face crop and
     measures spectral "spikiness" (peak-to-median ratio in mid/high-freq
     annulus).  GAN upsampling leaves distinctive periodic spectral peaks.

  2. Deepfake Classifier (ViT)  — optional, loaded from HuggingFace at import
     Uses "ashish-001/deepfake-detection-using-ViT".
     *Note*: This is a community fine-tuned Vision Transformer model, NOT an
     independently benchmarked one. Accuracy claims should be treated as
     UNVERIFIED. Use for demonstration/prototyping purposes only.

  score = clf x 0.60 + fft x 0.40   (classifier present)
  score = fft                         (heuristic only)

Thread safety
─────────────
  All detect() calls are serialised with a threading.Lock — safe for
  asyncio.to_thread() at hackathon throughput (1 frame / 400 ms / client).
"""

from __future__ import annotations

import logging
import os
import sys
import threading
import urllib.request
from typing import Optional

# Suppress TensorFlow Lite / glog noise that mediapipe emits on import.
# Must be set BEFORE importing mediapipe.
os.environ.setdefault("GLOG_minloglevel",      "2")   # suppress INFO/WARNING from glog
os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL",  "3")   # suppress TFLite delegate messages

import cv2
import mediapipe as mp
import numpy as np

logger = logging.getLogger(__name__)

# -- MediaPipe model cache dir -------------------------------------------------

_MODEL_CACHE_DIR = os.path.join(os.path.expanduser("~"), ".verimedia", "models")
_FACE_MODEL_URL  = (
    "https://storage.googleapis.com/mediapipe-models/"
    "face_detector/blaze_face_short_range/float16/1/"
    "blaze_face_short_range.tflite"
)
_FACE_MODEL_FILENAME = "blaze_face_short_range.tflite"


def _cached_model_path(filename: str) -> str:
    os.makedirs(_MODEL_CACHE_DIR, exist_ok=True)
    return os.path.join(_MODEL_CACHE_DIR, filename)


def _download_if_missing(url: str, dest: str) -> None:
    if not os.path.isfile(dest):
        logger.info("Downloading %s -> %s ...", url.split("/")[-1], dest)
        urllib.request.urlretrieve(url, dest)
        logger.info("Download complete: %s", dest)


# -- Face detector abstraction -------------------------------------------------
# Each backend returns a callable:
#   detect(bgr_img: np.ndarray) -> list[tuple[list[int], float]]
#   where each item is ([x, y, w, h] in absolute pixels, confidence_score)

def _build_tasks_backend():
    """MediaPipe Tasks API -- mediapipe >= 0.10 / 1.x."""
    from mediapipe.tasks import python as _mp_py
    from mediapipe.tasks.python import vision as _mp_vis

    model_path = _cached_model_path(_FACE_MODEL_FILENAME)
    _download_if_missing(_FACE_MODEL_URL, model_path)

    base_opts = _mp_py.BaseOptions(model_asset_path=model_path)
    options   = _mp_vis.FaceDetectorOptions(
        base_options=base_opts,
        min_detection_confidence=0.45,
    )
    detector = _mp_vis.FaceDetector.create_from_options(options)

    def _detect(bgr_img: np.ndarray) -> list[tuple[list[int], float]]:
        rgb    = cv2.cvtColor(bgr_img, cv2.COLOR_BGR2RGB)
        mp_img = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
        result = detector.detect(mp_img)
        out = []
        for det in result.detections:
            bb    = det.bounding_box
            score = det.categories[0].score if det.categories else 0.5
            out.append(([bb.origin_x, bb.origin_y, bb.width, bb.height], score))
        return out

    return _detect, "MediaPipe Tasks API (blaze_face_short_range.tflite)"


def _build_solutions_backend():
    """MediaPipe Solutions API -- mediapipe < 0.10.21 (legacy)."""
    face_det = mp.solutions.face_detection.FaceDetection(
        model_selection=0,
        min_detection_confidence=0.45,
    )

    def _detect(bgr_img: np.ndarray) -> list[tuple[list[int], float]]:
        rgb     = cv2.cvtColor(bgr_img, cv2.COLOR_BGR2RGB)
        results = face_det.process(rgb)
        if not results.detections:
            return []
        h, w = bgr_img.shape[:2]
        out = []
        for det in results.detections:
            rb    = det.location_data.relative_bounding_box
            out.append((
                [int(rb.xmin * w), int(rb.ymin * h),
                 int(rb.width * w), int(rb.height * h)],
                det.score[0],
            ))
        return out

    return _detect, "MediaPipe Solutions API (legacy)"


def _build_opencv_backend():
    """OpenCV Haar Cascade -- always available, lower accuracy fallback."""
    xml = cv2.data.haarcascades + "haarcascade_frontalface_default.xml"
    cascade = cv2.CascadeClassifier(xml)
    if cascade.empty():
        raise RuntimeError("haarcascade_frontalface_default.xml not found")

    def _detect(bgr_img: np.ndarray) -> list[tuple[list[int], float]]:
        gray  = cv2.cvtColor(bgr_img, cv2.COLOR_BGR2GRAY)
        faces = cascade.detectMultiScale(gray, scaleFactor=1.1, minNeighbors=5)
        if len(faces) == 0:
            return []
        return [([int(x), int(y), int(w), int(h)], 0.75) for x, y, w, h in faces]

    return _detect, "OpenCV Haar Cascade (fallback -- lower accuracy)"


# -- Load the best available backend at import time ----------------------------

_detect_fn = None
_detector_name = "none"
_detector_lock = threading.Lock()

for _builder, _label in [
    (_build_tasks_backend,     "Tasks API"),
    (_build_solutions_backend, "Solutions API"),
    (_build_opencv_backend,    "OpenCV fallback"),
]:
    try:
        _detect_fn, _detector_name = _builder()
        logger.info("Face detector: %s", _detector_name)
        break
    except Exception as _exc:
        logger.debug("Backend %s not available: %s", _label, _exc)

if _detect_fn is None:
    logger.error("No face detector could be loaded -- analyze_frame will always return score=None")


# -- Deepfake classifier (HuggingFace ViT) — optional -------------------------
#
# Model: "ashish-001/deepfake-detection-using-ViT"
#
# DISCLAIMER: This is a community fine-tuned Vision Transformer (ViT) model.
# It has NOT been independently benchmarked. Accuracy claims should be treated
# as UNVERIFIED. Suitable for demonstration and prototyping only.
#
# The model is downloaded from HuggingFace Hub on first run and cached in
# ~/.cache/huggingface/ automatically by the transformers library.

_vit_processor = None
_vit_model     = None
_vit_fake_idx  = None   # index of the "fake" label in model.config.id2label

try:
    from transformers import AutoImageProcessor, AutoModelForImageClassification
    import torch

    _HF_MODEL_ID = "ashish-001/deepfake-detection-using-ViT"
    logger.info("Loading ViT deepfake classifier from HuggingFace: %s ...", _HF_MODEL_ID)

    _vit_processor = AutoImageProcessor.from_pretrained(_HF_MODEL_ID)
    _vit_model     = AutoModelForImageClassification.from_pretrained(_HF_MODEL_ID)
    _vit_model.eval()

    # Determine which output index corresponds to the "fake" / manipulated class.
    # The model's id2label maps int -> label string; we look for "fake" case-insensitively.
    id2label = _vit_model.config.id2label
    for _idx, _lbl in id2label.items():
        if "fake" in _lbl.lower() or "deepfake" in _lbl.lower() or "manipulat" in _lbl.lower():
            _vit_fake_idx = int(_idx)
            break
    if _vit_fake_idx is None:
        # Fallback: assume index 1 is the positive/fake class
        _vit_fake_idx = 1
        logger.warning(
            "Could not auto-detect 'fake' label index in %s; defaulting to idx=1. "
            "Labels: %s", _HF_MODEL_ID, id2label
        )

    logger.info(
        "ViT classifier loaded -- fake class idx=%d label=%s",
        _vit_fake_idx, id2label.get(_vit_fake_idx, "?")
    )

except Exception as _clf_exc:
    logger.warning(
        "ViT classifier failed to load: %s -- using FFT heuristic only", _clf_exc
    )
    _vit_processor = _vit_model = _vit_fake_idx = None


# -- Tuning constants ----------------------------------------------------------

_FACE_PAD_FRAC      = 0.20   # padding fraction added around detected face bbox
_W_CLASSIFIER       = 0.60
_W_FFT              = 0.40
_FFT_SIGMOID_CENTRE = 3.2    # peak-to-median ratio where sigmoid = 0.5
_FFT_SIGMOID_SLOPE  = 0.9    # steepness; re-calibrate with ground-truth labels


# -- Public API ----------------------------------------------------------------

def analyze_frame(jpeg_bytes: bytes) -> dict:
    """
    Analyse a single JPEG video frame for deepfake / manipulation signals.

    Parameters
    ----------
    jpeg_bytes : bytes
        Raw JPEG image (typically 320 x 180 from the Chrome extension).

    Returns
    -------
    dict
        {
          "score":    float | None,  # 0 = authentic, 1 = manipulated
          "evidence": str,
          "bbox":     [x, y, w, h] | None,  # absolute pixel coords
          "signals": {
              "fft_artifact": float,
              "classifier":   float | None,
          }
        }
    """
    # 1. Decode JPEG
    img = _decode_jpeg(jpeg_bytes)
    if img is None:
        return {"score": None, "evidence": "JPEG decode failed", "bbox": None, "signals": {}}

    h, w = img.shape[:2]
    logger.debug("vision: frame %dx%d", w, h)

    # 2. Face detection
    with _detector_lock:
        detections = _detect_fn(img) if _detect_fn else []

    if not detections:
        return {"score": None, "evidence": "no face detected", "bbox": None, "signals": {}}

    # Take the highest-confidence face
    best_bbox, conf = max(detections, key=lambda d: d[1])

    # 3. Crop face with padding
    bbox_abs, crop = _crop_face(img, best_bbox, w, h)
    if crop is None or crop.size == 0:
        return {"score": None, "evidence": "face crop out of bounds", "bbox": bbox_abs, "signals": {}}

    # 4. FFT artifact check
    fft_score = _fft_artifact_score(crop)

    # 5. ViT deepfake classifier
    clf_score = _run_classifier(crop)

    # 6. Blend scores
    if clf_score is not None:
        final_score = clf_score * _W_CLASSIFIER + fft_score * _W_FFT
        evidence = (
            f"classifier={clf_score:.3f} ({int(_W_CLASSIFIER*100)}%) + "
            f"fft_heuristic={fft_score:.3f} ({int(_W_FFT*100)}%)"
        )
    else:
        final_score = fft_score
        evidence = (
            f"heuristic only -- no trained classifier loaded "
            f"(fft_artifact={fft_score:.3f}, detector={_detector_name})"
        )

    return {
        "score":    round(float(final_score), 4),
        "evidence": evidence,
        "bbox":     bbox_abs,
        "signals": {
            "fft_artifact": round(float(fft_score), 4),
            "classifier":   round(float(clf_score), 4) if clf_score is not None else None,
        },
    }


# -- Internal helpers ----------------------------------------------------------

def _decode_jpeg(data: bytes) -> Optional[np.ndarray]:
    arr = np.frombuffer(data, dtype=np.uint8)
    return cv2.imdecode(arr, cv2.IMREAD_COLOR)   # None on failure


def _crop_face(
    img: np.ndarray,
    bbox: list[int],      # [x, y, w, h] absolute pixels
    img_w: int,
    img_h: int,
) -> tuple[list[int], Optional[np.ndarray]]:
    x0, y0, bw, bh = bbox
    pad_x = int(bw * _FACE_PAD_FRAC)
    pad_y = int(bh * _FACE_PAD_FRAC)
    x1 = max(0, x0 - pad_x)
    y1 = max(0, y0 - pad_y)
    x2 = min(img_w, x0 + bw + pad_x)
    y2 = min(img_h, y0 + bh + pad_y)
    bbox_abs = [x1, y1, x2 - x1, y2 - y1]
    crop = img[y1:y2, x1:x2]
    return bbox_abs, (crop if crop.size > 0 else None)


def _fft_artifact_score(face_crop_bgr: np.ndarray) -> float:
    """
    Return a 0-1 manipulation score from the 2D FFT magnitude spectrum.

    GAN upsampling artifacts create periodic spectral peaks in the mid/high-
    frequency band.  We measure the peak-to-median ratio in a radial annulus
    (15%-80% of the normalised radius) and map it through a sigmoid.

    Natural images:      peak / median ~= 1.8 - 2.8  ->  score ~= 0.0 - 0.2
    GAN / deepfake:      peak / median ~= 4.0 - 10+  ->  score ~= 0.7 - 1.0
    """
    gray = cv2.cvtColor(face_crop_bgr, cv2.COLOR_BGR2GRAY).astype(np.float32)
    if gray.shape[0] < 16 or gray.shape[1] < 16:
        return 0.0

    # 2D FFT -> shift DC to centre -> log-magnitude
    magnitude = np.log1p(np.abs(np.fft.fftshift(np.fft.fft2(gray))))

    # Normalised radial grid (0 at centre, sqrt(2) at corners)
    h, w = gray.shape
    cy, cx = h / 2.0, w / 2.0
    y_idx, x_idx = np.ogrid[:h, :w]
    r = np.sqrt(((x_idx - cx) / max(cx, 1.0)) ** 2 +
                ((y_idx - cy) / max(cy, 1.0)) ** 2)

    annulus = (r >= 0.15) & (r <= 0.80)
    vals = magnitude[annulus]
    if vals.size < 20:
        return 0.0

    ratio = float(np.max(vals)) / (float(np.median(vals)) + 1e-6)
    score = 1.0 / (1.0 + np.exp(-_FFT_SIGMOID_SLOPE * (ratio - _FFT_SIGMOID_CENTRE)))
    return float(np.clip(score, 0.0, 1.0))


def _run_classifier(face_crop_bgr: np.ndarray) -> Optional[float]:
    """
    Run the optional ViT deepfake classifier on the face crop.

    Converts the BGR OpenCV crop to a PIL RGB Image, passes it through the
    HuggingFace AutoImageProcessor + AutoModelForImageClassification pipeline,
    and returns the softmax probability of the "fake" class.

    Returns None if no model is loaded or inference fails.
    """
    if _vit_processor is None or _vit_model is None:
        return None

    try:
        from PIL import Image
        import torch

        # Convert BGR (OpenCV) -> RGB -> PIL Image
        rgb_arr = cv2.cvtColor(face_crop_bgr, cv2.COLOR_BGR2RGB)
        pil_img = Image.fromarray(rgb_arr)

        # Preprocess: resize, normalize, tensorize -- handled by the HF processor
        inputs = _vit_processor(images=pil_img, return_tensors="pt")

        with torch.no_grad():
            logits = _vit_model(**inputs).logits   # shape: (1, num_classes)

        # Softmax -> probability of the fake class
        probs     = torch.softmax(logits, dim=-1)[0]
        fake_prob = float(probs[_vit_fake_idx].item())

        return float(np.clip(fake_prob, 0.0, 1.0))

    except Exception as exc:
        logger.warning("ViT classifier inference error: %s", exc)
        return None


# -- CLI test harness ----------------------------------------------------------

if __name__ == "__main__":
    """
    Test vision.py against a local JPEG file.

    Usage (from VeriMedia/backend/, inside your venv):
        python -m app.modules.vision C:\\path\\to\\face.jpg
    """
    import json

    logging.basicConfig(
        level=logging.INFO,
        format="%(levelname)-8s  %(name)s  %(message)s",
    )

    if len(sys.argv) < 2:
        print("Usage: python -m app.modules.vision <image.jpg>")
        sys.exit(1)

    path = sys.argv[1]
    try:
        data = open(path, "rb").read()
    except FileNotFoundError:
        print(f"File not found: {path}")
        sys.exit(1)

    print(f"\nAnalysing  {path}  ({len(data):,} bytes)")
    print(f"Detector   {_detector_name}\n")

    result = analyze_frame(data)
    print(json.dumps(result, indent=2))

    score = result.get("score")
    if score is None:
        verdict = "[?]  No face detected"
    elif score < 0.33:
        verdict = f"[OK]  Likely AUTHENTIC   (score={score:.4f})"
    elif score < 0.66:
        verdict = f"[~]  UNCERTAIN          (score={score:.4f})"
    else:
        verdict = f"[!]  Likely DEEPFAKE    (score={score:.4f})"
    print(f"\n{verdict}")
