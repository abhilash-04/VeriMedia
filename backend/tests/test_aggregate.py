import pytest
from app.modules.aggregate import aggregate

def test_all_clean():
    vision = {"score": 0.1, "evidence": "clean"}
    audio = {"score": 0.1, "evidence": "clean"}
    context = {"score": 0.1, "evidence": "clean", "context_mismatch": False}
    
    result = aggregate(vision, audio, context)
    
    assert result["overall_label"] == "likely authentic"
    assert "All signals indicate authentic media." in result["flags"]
    assert result["composite_score"] == 0.1

def test_high_visual_only():
    vision = {"score": 0.8, "evidence": "artifacts found"}
    audio = {"score": 0.2, "evidence": "clean"}
    context = {"score": 0.2, "evidence": "clean", "context_mismatch": False}
    
    result = aggregate(vision, audio, context)
    
    # 0.8*0.4 + 0.2*0.3 + 0.2*0.3 = 0.32 + 0.06 + 0.06 = 0.44 -> needs review
    assert result["overall_label"] == "needs review"
    assert result["composite_score"] == 0.44
    assert any("Visual: High manipulation probability detected" in flag for flag in result["flags"])

def test_context_mismatch_override():
    # Even if visual and audio are completely clean, a context mismatch overrides it
    vision = {"score": 0.0, "evidence": "clean"}
    audio = {"score": 0.0, "evidence": "clean"}
    context = {"score": 0.9, "evidence": "Old article reused.", "context_mismatch": True}
    
    result = aggregate(vision, audio, context)
    
    assert result["overall_label"] == "likely manipulated"
    assert any("Context Override" in flag for flag in result["flags"])

def test_missing_inputs_no_face():
    # E.g., no face detected so vision score is None
    vision = {"score": None, "evidence": "no face"}
    audio = {"score": 0.2, "evidence": "clean"}
    context = {"score": 0.2, "evidence": "clean", "context_mismatch": False}
    
    result = aggregate(vision, audio, context)
    
    # Only audio and context weights apply (0.3 and 0.3).
    # composite = (0.2*0.3 + 0.2*0.3) / 0.6 = 0.12 / 0.6 = 0.2
    assert result["overall_label"] == "likely authentic"
    assert result["composite_score"] == 0.2
    assert any("Visual: No face detected" in flag for flag in result["flags"])
    
def test_all_none():
    result = aggregate(None, None, None)
    
    assert result["overall_label"] == "likely authentic"
    assert result["composite_score"] == 0.0
    assert len(result["flags"]) == 3
