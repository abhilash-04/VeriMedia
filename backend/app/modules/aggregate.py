"""
aggregate.py — Multi-modal signal aggregation module.

Public API
──────────
    aggregate(vision_result: dict, audio_result: dict, context_result: dict) -> dict

Architecture
────────────
This is an explicit, human-readable rule-based scorer. It avoids "black box"
aggregation by surfacing the exact reasons for its verdict in plain English.

Weighting Rules:
  - Visual Score: 40% (Strongest signal for deepfakes, e.g., lip sync, frequency artifacts)
  - Audio Score:  30% (Audio cloning is advanced but often accompanied by visual tells)
  - Context Score: 30% (Semantic matching)

Override Rule (Cheapfake Detection):
  - If `context_mismatch` is TRUE in the context_result, the overall label is
    forced to "likely manipulated" regardless of visual/audio scores. A confirmed
    match against an old article re-used as current news is definitive proof of
    misinformation (a cheapfake), even if the media itself is not AI-manipulated.

Labels:
  - < 0.35 : likely authentic
  - < 0.65 : needs review
  - >= 0.65: likely manipulated
"""

from __future__ import annotations

# Weights
_W_VISUAL = 0.40
_W_AUDIO = 0.30
_W_CONTEXT = 0.30

# Thresholds
_THRESH_AUTHENTIC = 0.35
_THRESH_MANIPULATED = 0.65

def aggregate(
    vision_result: dict | None,
    audio_result: dict | None,
    context_result: dict | None,
) -> dict:
    """
    Combine multi-modal analysis results into a single explicit verdict.
    """
    v_res = vision_result or {}
    a_res = audio_result or {}
    c_res = context_result or {}

    v_score = v_res.get("score")
    a_score = a_res.get("score")
    c_score = c_res.get("score")

    flags = []
    
    # ── Handle missing inputs gracefully ──
    v_val = float(v_score) if v_score is not None else 0.0
    a_val = float(a_score) if a_score is not None else 0.0
    c_val = float(c_score) if c_score is not None else 0.0

    # ── Calculate weighted composite score ──
    # Adjust weights if a modality is missing (e.g. no face detected)
    active_w_v = _W_VISUAL if v_score is not None else 0.0
    active_w_a = _W_AUDIO if a_score is not None else 0.0
    active_w_c = _W_CONTEXT if c_score is not None else 0.0
    
    total_weight = active_w_v + active_w_a + active_w_c
    
    if total_weight > 0:
        composite = (v_val * active_w_v + a_val * active_w_a + c_val * active_w_c) / total_weight
    else:
        composite = 0.0

    # ── Generate plain-English flags ──
    if v_score is None:
        flags.append("Visual: No face detected or analysis failed.")
    elif v_val >= _THRESH_MANIPULATED:
        flags.append(f"Visual: High manipulation probability detected ({v_val:.2f}). {v_res.get('evidence', '')}")

    if a_score is None:
        flags.append("Audio: No audio processed.")
    elif a_val >= _THRESH_MANIPULATED:
        flags.append(f"Audio: High spoofing probability detected ({a_val:.2f}). {a_res.get('evidence', '')}")

    if c_score is None:
         flags.append("Context: No context processed.")
    elif c_val >= _THRESH_MANIPULATED and not c_res.get("context_mismatch"):
         flags.append(f"Context: High semantic risk score ({c_val:.2f}).")

    # ── Override Rule for Context Mismatch ──
    is_mismatch = c_res.get("context_mismatch") is True
    
    if is_mismatch:
        overall_label = "likely manipulated"
        flags.append(f"Context Override: Transcript matches older known content. {c_res.get('evidence', '')}")
    else:
        # Standard classification
        if composite < _THRESH_AUTHENTIC:
            overall_label = "likely authentic"
        elif composite < _THRESH_MANIPULATED:
            overall_label = "needs review"
        else:
            overall_label = "likely manipulated"
            
    if not flags and overall_label == "likely authentic":
        flags.append("All signals indicate authentic media.")

    return {
        "overall_label": overall_label,
        "composite_score": round(composite, 4),
        "breakdown": {
            "visual": {
                "score": v_score,
                "evidence": v_res.get("evidence", "none")
            },
            "audio": {
                "score": a_score,
                "evidence": a_res.get("evidence", "none")
            },
            "context": {
                "score": c_score,
                "evidence": c_res.get("evidence", "none")
            }
        },
        "flags": flags
    }
