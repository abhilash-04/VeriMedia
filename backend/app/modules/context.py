"""
context.py — Contextual / semantic analysis module (real implementation).

Public API
──────────
    analyze_context(audio_buffer: list[bytes]) -> dict

Architecture
────────────
On module import (startup):
  1. Loads faster-whisper (tiny.en model for speed during hackathon).
  2. Loads sentence-transformers (all-MiniLM-L6-v2).
  3. Loads `seed_corpus.json`, embeds the article bodies, and builds a FAISS index.

During analysis (every ~5s):
  1. Concatenates the rolling audio chunks into a single float32 array.
  2. Transcribes the audio to text.
  3. Embeds the transcript.
  4. Queries FAISS for the closest matching article.
  5. If similarity > 0.75 AND the article is > 30 days old, flags a context mismatch.
"""

from __future__ import annotations

import json
import logging
import os
import sys
from datetime import datetime, timedelta
from typing import Any

import faiss
import numpy as np
from faster_whisper import WhisperModel
from sentence_transformers import SentenceTransformer

logger = logging.getLogger(__name__)

# ── Load models and build FAISS index on startup ─────────────────────────────

logger.info("Loading faster-whisper model...")
# Use tiny.en for speed in a hackathon setting. Change to "small" or "base" if needed.
_whisper_model = WhisperModel("tiny.en", device="cpu", compute_type="int8")

logger.info("Loading sentence-transformers model...")
_embed_model = SentenceTransformer("all-MiniLM-L6-v2")

_corpus_metadata: list[dict[str, Any]] = []
_faiss_index: faiss.IndexFlatIP | None = None

def _init_corpus():
    global _faiss_index, _corpus_metadata
    
    # Path is relative to the backend directory where uvicorn is started from.
    corpus_path = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(__file__))), "seed_corpus.json")
    
    if not os.path.exists(corpus_path):
        # Fallback if running directly from the module directory
        corpus_path = "seed_corpus.json"
        
    if not os.path.exists(corpus_path):
        logger.warning("seed_corpus.json not found at %s. Context mismatch detection disabled.", corpus_path)
        return

    try:
        with open(corpus_path, "r", encoding="utf-8") as f:
            articles = json.load(f)
            
        if not articles:
            return

        texts_to_embed = [article["body_text"] for article in articles]
        
        logger.info("Embedding %d articles for FAISS index...", len(texts_to_embed))
        embeddings = _embed_model.encode(texts_to_embed, convert_to_numpy=True, normalize_embeddings=True)
        
        # Inner Product (IP) with normalized embeddings is equivalent to cosine similarity
        dim = embeddings.shape[1]
        _faiss_index = faiss.IndexFlatIP(dim)
        _faiss_index.add(embeddings)
        
        _corpus_metadata = articles
        logger.info("FAISS index built successfully.")
        
    except Exception as e:
        logger.error("Failed to initialize corpus: %s", e)

_init_corpus()

# ── Tuning Constants ──────────────────────────────────────────────────────────

_SIMILARITY_THRESHOLD = 0.75
_MISMATCH_DAYS = 30


# ── Public API ────────────────────────────────────────────────────────────────

def analyze_context(audio_buffer: list[bytes]) -> dict:
    """
    Run contextual / semantic analysis over the rolling audio buffer.

    Parameters
    ----------
    audio_buffer : list[bytes]
        Ordered list of raw Float32 PCM chunks (each ~2 s, mono, 16 kHz).

    Returns
    -------
    dict
        {
          "score":    float,     # 0.0 = no mismatch, 1.0 = strong context mismatch
          "evidence": str,
          "context_mismatch": bool,
          "transcript": str,
          "matches":  list[dict] # top-1 FAISS result {claim, similarity, source}
        }
    """
    if not audio_buffer:
        return _empty_result()

    # 1. Concatenate audio chunks
    samples = np.concatenate([np.frombuffer(c, np.float32) for c in audio_buffer])
    if len(samples) < 16000 * 0.5: # Skip if less than 0.5s of audio
         return _empty_result()

    # 2. Transcribe
    segments, info = _whisper_model.transcribe(samples, beam_size=5)
    transcript = " ".join([segment.text for segment in segments]).strip()
    
    if not transcript:
        return _empty_result("no speech detected")

    logger.debug("Transcript: %s", transcript)

    # If no FAISS index, just return the transcript
    if _faiss_index is None or not _corpus_metadata:
        result = _empty_result("heuristic only — no corpus loaded")
        result["transcript"] = transcript
        return result

    # 3. Embed transcript and search
    query_emb = _embed_model.encode([transcript], convert_to_numpy=True, normalize_embeddings=True)
    
    # Search top 1
    similarities, indices = _faiss_index.search(query_emb, 1)
    
    best_sim = float(similarities[0][0])
    best_idx = int(indices[0][0])
    
    if best_idx < 0:
        result = _empty_result("no match found in corpus")
        result["transcript"] = transcript
        return result
        
    best_article = _corpus_metadata[best_idx]
    
    match_data = {
        "similarity": round(best_sim, 4),
        "title": best_article["title"],
        "date": best_article["date"],
        "source": best_article["source"],
        "text": best_article["body_text"]
    }

    # 4. Check for context mismatch
    is_mismatch = False
    score = 0.0
    evidence = "No context mismatch detected."

    if best_sim >= _SIMILARITY_THRESHOLD:
        try:
            article_date = datetime.strptime(best_article["date"], "%Y-%m-%d")
            age_days = (datetime.now() - article_date).days
            
            if age_days > _MISMATCH_DAYS:
                is_mismatch = True
                # Scale score between 0.7 and 1.0 based on similarity
                score = 0.7 + (best_sim - _SIMILARITY_THRESHOLD) * (0.3 / (1.0 - _SIMILARITY_THRESHOLD))
                evidence = f"Context Mismatch! Transcript matches a {age_days}-day-old article: '{best_article['title']}' ({best_article['source']})."
        except ValueError:
            logger.warning("Invalid date format in corpus: %s", best_article["date"])

    return {
        "score": round(score, 4),
        "evidence": evidence,
        "context_mismatch": is_mismatch,
        "transcript": transcript,
        "matches": [match_data]
    }


def _empty_result(evidence="no audio to analyze") -> dict:
    return {
        "score": 0.0,
        "evidence": evidence,
        "context_mismatch": False,
        "transcript": "",
        "matches": []
    }


# ── CLI test harness ───────────────────────────────────────────────────────────

if __name__ == "__main__":
    """
    Test context.py against a local WAV file.
    
    Usage:
        python -m app.modules.context path/to/audio.wav
    """
    import soundfile as sf
    import librosa
    
    logging.basicConfig(
        level=logging.INFO,
        format="%(levelname)-8s  %(name)s  %(message)s",
    )

    if len(sys.argv) < 2:
        print("Usage: python -m app.modules.context <audio.wav>")
        sys.exit(1)

    audio_path = sys.argv[1]
    
    try:
        y, sr = sf.read(audio_path, dtype='float32')
        if len(y.shape) > 1:
            y = y.mean(axis=1)
        if sr != 16000:
            y = librosa.resample(y, orig_sr=sr, target_sr=16000)
            sr = 16000
        pcm_bytes = y.tobytes()
    except Exception as e:
        print(f"Failed to load audio {audio_path}: {e}")
        sys.exit(1)

    print(f"\nAnalysing Context: {audio_path} ({len(y)} samples @ {sr}Hz)\n")
    
    result = analyze_context([pcm_bytes])
    print(json.dumps(result, indent=2))
