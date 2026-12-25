"""
VeriMedia FastAPI backend — main.py

WebSocket protocol
──────────────────
Every logical message from the client is two consecutive WebSocket frames:

  1. TEXT  → JSON header:  { "type": "video"|"audio", "id": int, "timestamp": int, ... }
  2. BYTES → raw payload:  JPEG bytes  (video)  |  Float32 PCM bytes  (audio)

After each analysis the server sends a single TEXT frame back with the
aggregated JSON result.

Concurrency model
─────────────────
• All analysis functions (vision / audio / context / aggregate) are synchronous
  stubs today.  They're invoked with asyncio.to_thread() so they won't block the
  event loop when they become real ML code.

• asyncio.gather() runs audio.analyze_audio() and context.analyze_context()
  concurrently whenever the context window fires (every ~5 s).

• One ConnectionState instance is created per WebSocket connection and never
  shared between connections — no locking needed.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from dataclasses import dataclass, field
from typing import Any

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from app.modules import aggregate, audio, context, vision, certificate

# ── Logging ───────────────────────────────────────────────────────────────────

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s  %(levelname)-8s  %(name)s  %(message)s",
)
logger = logging.getLogger("verimedia")

# ── App & CORS ────────────────────────────────────────────────────────────────

app = FastAPI(
    title="VeriMedia API",
    version="0.1.0",
    description="Real-time multi-modal media verification backend.",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ── Configuration ─────────────────────────────────────────────────────────────

CONTEXT_WINDOW_SECS: float = 5.0   # run context analysis every N seconds
CONTEXT_BUFFER_CHUNKS: int = 3     # keep last N audio chunks (~6 s at 2 s/chunk)


# ── Per-connection state ──────────────────────────────────────────────────────

@dataclass
class ConnectionState:
    """Mutable state scoped to a single WebSocket connection."""

    # The most recently received JSON header (consumed when binary arrives)
    pending_header: dict[str, Any] | None = None

    # Rolling buffer of raw audio chunks (bytes each)
    audio_buffer: list[bytes] = field(default_factory=list)

    # Monotonic timestamp of the last context analysis run
    last_context_ts: float = field(default_factory=time.monotonic)

    # Cached results — reused between analysis cycles
    last_vision_result:  dict[str, Any] = field(default_factory=dict)
    last_audio_result:   dict[str, Any] = field(default_factory=dict)
    last_context_result: dict[str, Any] = field(default_factory=dict)


# ── WebSocket endpoint ────────────────────────────────────────────────────────

@app.websocket("/ws/stream")
async def ws_stream(ws: WebSocket) -> None:
    """
    Main capture stream endpoint.

    Accepts an interleaved sequence of:
      TEXT  frames  — JSON headers
      BYTES frames  — binary payloads (JPEG frames or Float32 PCM)
    """
    await ws.accept()
    state = ConnectionState()
    client = ws.client
    logger.info("Client connected: %s", client)

    try:
        while True:
            message = await ws.receive()

            # Client sent a close frame — exit cleanly
            if message.get("type") == "websocket.disconnect":
                break

            text_data: str | None   = message.get("text")
            byte_data: bytes | None = message.get("bytes")

            # ── TEXT: JSON header frame ───────────────────────────────────────
            if text_data is not None:
                _handle_header(state, text_data)

            # ── BYTES: binary payload frame ───────────────────────────────────
            elif byte_data is not None:
                result = await _handle_payload(state, byte_data)
                if result is not None:
                    await ws.send_text(json.dumps(result))

    except WebSocketDisconnect:
        logger.info("Client disconnected: %s", client)
    except Exception as exc:                         # pragma: no cover
        logger.exception("Unexpected WebSocket error for %s: %s", client, exc)


# ── Header handling ───────────────────────────────────────────────────────────

def _handle_header(state: ConnectionState, raw: str) -> None:
    """Parse a JSON text frame and cache it as the pending header."""
    try:
        state.pending_header = json.loads(raw)
        logger.debug("Header received: %s", state.pending_header)
    except json.JSONDecodeError as exc:
        logger.warning("Malformed JSON header — dropped: %s", exc)
        state.pending_header = None


# ── Payload routing ───────────────────────────────────────────────────────────

async def _handle_payload(
    state: ConnectionState,
    payload: bytes,
) -> dict[str, Any] | None:
    """
    Route a binary payload to the correct analysis pipeline.

    Returns the aggregated result dict, or None if routing fails.
    A returned error dict is sent back to the client but does NOT
    close the connection.
    """
    if state.pending_header is None:
        logger.warning("Binary payload received without a preceding JSON header — skipped")
        return {"error": "missing_header", "detail": "send a JSON text frame before each binary payload"}

    header = state.pending_header
    state.pending_header = None   # consume the header; next binary needs its own
    msg_type: str = header.get("type", "unknown")

    try:
        if msg_type == "video":
            return await _pipeline_video(state, header, payload)
        elif msg_type == "audio":
            return await _pipeline_audio(state, header, payload)
        else:
            logger.warning("Unknown message type: %r", msg_type)
            return {"error": "unknown_type", "received_type": msg_type}

    except Exception as exc:
        # Log the full traceback server-side; return a safe error to the client
        logger.exception("Error processing %r message (header=%s): %s", msg_type, header, exc)
        return {
            "error": "processing_error",
            "type":  msg_type,
            "detail": str(exc),
        }


# ── Video pipeline ────────────────────────────────────────────────────────────

async def _pipeline_video(
    state: ConnectionState,
    header: dict[str, Any],
    payload: bytes,
) -> dict[str, Any]:
    """
    Analyse a JPEG video frame.

    Runs vision.analyze_frame() in a thread pool (non-blocking).
    Uses the most recent cached audio/context results for aggregation
    so the response reflects the full multi-modal picture even when
    the audio pipeline is running on its own cadence.
    """
    vision_result = await asyncio.to_thread(vision.analyze_frame, payload)
    state.last_vision_result = vision_result

    agg = await asyncio.to_thread(
        aggregate.aggregate,
        vision_result,
        state.last_audio_result,
        state.last_context_result,
    )

    return {
        "type":      "video_result",
        "frame_id":  header.get("id"),
        "timestamp": header.get("timestamp"),
        "vision":    vision_result,
        "context":   state.last_context_result,
        "aggregate": agg,
    }


# ── Audio pipeline ────────────────────────────────────────────────────────────

async def _pipeline_audio(
    state: ConnectionState,
    header: dict[str, Any],
    payload: bytes,
) -> dict[str, Any]:
    """
    Analyse a Float32 PCM audio chunk.

    Every CONTEXT_WINDOW_SECS seconds:
      • audio.analyze_audio()  and  context.analyze_context()  are run
        concurrently via asyncio.gather() — neither blocks the other.
      • The rolling audio buffer is trimmed to CONTEXT_BUFFER_CHUNKS chunks.

    In between context windows only audio.analyze_audio() is called so we
    still emit a result for every chunk without the overhead of a FAISS search.
    """
    state.audio_buffer.append(payload)

    now = time.monotonic()
    context_due = (now - state.last_context_ts) >= CONTEXT_WINDOW_SECS

    if context_due:
        state.last_context_ts = now

        # ── Concurrent analysis ─────────────────────────────────────────
        # asyncio.gather lets both coroutines run concurrently inside the
        # thread pool; total wall-time ≈ max(audio_time, context_time),
        # not sum.  This matters once the stubs become real ML workloads.
        audio_result, context_result = await asyncio.gather(
            asyncio.to_thread(audio.analyze_audio,    payload),
            asyncio.to_thread(context.analyze_context, list(state.audio_buffer)),
        )
        state.last_context_result = context_result

        # Trim buffer — keep only the last CONTEXT_BUFFER_CHUNKS chunks
        # (≈ rolling 5-second window at ~2 s per chunk from audio-processor.js)
        if len(state.audio_buffer) > CONTEXT_BUFFER_CHUNKS:
            state.audio_buffer = state.audio_buffer[-CONTEXT_BUFFER_CHUNKS:]

    else:
        # Between context windows: analyse just this chunk
        audio_result = await asyncio.to_thread(audio.analyze_audio, payload)
        context_result = state.last_context_result

    state.last_audio_result = audio_result

    agg = await asyncio.to_thread(
        aggregate.aggregate,
        state.last_vision_result,
        audio_result,
        context_result,
    )

    return {
        "type":             "audio_result",
        "timestamp":        header.get("timestamp"),
        "audio":            audio_result,
        "context":          context_result,
        "aggregate":        agg,
        "context_refreshed": context_due,
    }


# ── REST endpoints ────────────────────────────────────────────────────────────

from fastapi.responses import StreamingResponse

class CertificateRequest(BaseModel):
    aggregate_result: dict
    frame_jpeg_base64: str | None = None
    timestamp: str | None = None

@app.post("/certificate", summary="Generate a tamper-evident PDF certificate")
async def generate_certificate(req: CertificateRequest) -> StreamingResponse:
    """
    Generates a signed PDF certificate containing the aggregate result,
    an optional frame, and a SHA-256 fingerprint.
    """
    logger.info("Certificate requested")
    pdf_buffer = await asyncio.to_thread(certificate.generate_certificate_pdf, req.model_dump())
    
    return StreamingResponse(
        pdf_buffer,
        media_type="application/pdf",
        headers={"Content-Disposition": "attachment; filename=verimedia-certificate.pdf"}
    )


@app.get("/", summary="API root")
async def root() -> dict:
    return {"status": "ok", "service": "VeriMedia API", "version": "0.1.0"}


@app.get("/health", summary="Health check")
async def health() -> dict:
    return {"status": "healthy"}
