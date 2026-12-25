"""
certificate.py — Generates a tamper-evident PDF audit certificate.

Public API
──────────
    generate_certificate_pdf(data: dict) -> io.BytesIO

Architecture
────────────
Takes the aggregated result, optionally a base64 encoded frame, and a timestamp.
Computes a SHA-256 hash over the sorted JSON representation of the result + timestamp
to act as a rudimentary tamper-evident fingerprint.
Uses ReportLab to draw a one-page PDF report.
"""

import base64
import hashlib
import io
import json
from datetime import datetime
from reportlab.lib import colors
from reportlab.lib.pagesizes import letter
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer, Table, TableStyle, Image

def generate_certificate_pdf(data: dict) -> io.BytesIO:
    """
    Generates a PDF certificate in-memory and returns a BytesIO buffer.
    """
    agg_result = data.get("aggregate_result", {})
    timestamp = data.get("timestamp", datetime.now().isoformat())
    b64_img = data.get("frame_jpeg_base64")

    # 1. Compute fingerprint hash
    # Sort keys to ensure deterministic JSON representation
    result_str = json.dumps(agg_result, sort_keys=True, separators=(',', ':'))
    payload_to_hash = result_str + timestamp
    fingerprint = hashlib.sha256(payload_to_hash.encode('utf-8')).hexdigest()

    # 2. Setup PDF document
    buffer = io.BytesIO()
    doc = SimpleDocTemplate(
        buffer, 
        pagesize=letter,
        rightMargin=72, leftMargin=72,
        topMargin=72, bottomMargin=72
    )

    styles = getSampleStyleSheet()
    title_style = styles['Heading1']
    title_style.alignment = 1 # Center
    
    h2_style = styles['Heading2']
    normal_style = styles['Normal']
    
    mono_style = ParagraphStyle(
        'Mono',
        parent=styles['Normal'],
        fontName='Courier',
        fontSize=8,
        textColor=colors.gray,
        alignment=1 # Center
    )

    story = []

    # Title & Timestamp
    story.append(Paragraph("VeriMedia Audit Certificate", title_style))
    story.append(Spacer(1, 12))
    story.append(Paragraph(f"<b>Timestamp:</b> {timestamp}", normal_style))
    story.append(Spacer(1, 24))

    # Overall Verdict
    overall = agg_result.get("overall_label", "Unknown").upper()
    verdict_color = colors.black
    if overall == "LIKELY AUTHENTIC":
        verdict_color = colors.darkgreen
    elif overall == "NEEDS REVIEW":
        verdict_color = colors.darkorange
    elif overall == "LIKELY MANIPULATED":
        verdict_color = colors.darkred

    verdict_style = ParagraphStyle('Verdict', parent=styles['Heading2'], textColor=verdict_color)
    story.append(Paragraph(f"Overall Verdict: {overall}", verdict_style))
    story.append(Paragraph(f"<b>Composite Score:</b> {agg_result.get('composite_score', 0):.4f}", normal_style))
    story.append(Spacer(1, 24))

    # Image (if present)
    if b64_img:
        try:
            img_data = base64.b64decode(b64_img)
            img_buffer = io.BytesIO(img_data)
            img = Image(img_buffer, width=320, height=180)
            story.append(img)
            story.append(Spacer(1, 24))
        except Exception as e:
            story.append(Paragraph(f"<i>Failed to embed image: {e}</i>", normal_style))
            story.append(Spacer(1, 24))

    # Trust Breakdown Table
    story.append(Paragraph("Trust Breakdown", h2_style))
    
    breakdown = agg_result.get("breakdown", {})
    table_data = [
        ["Modality", "Score", "Evidence"]
    ]
    
    for mod in ["visual", "audio", "context"]:
        d = breakdown.get(mod, {})
        score = d.get("score")
        score_str = f"{score:.4f}" if score is not None else "N/A"
        evidence = d.get("evidence", "none")
        table_data.append([mod.capitalize(), score_str, evidence])

    t = Table(table_data, colWidths=[80, 60, 320])
    t.setStyle(TableStyle([
        ('BACKGROUND', (0, 0), (-1, 0), colors.grey),
        ('TEXTCOLOR', (0, 0), (-1, 0), colors.whitesmoke),
        ('ALIGN', (0, 0), (-1, -1), 'LEFT'),
        ('FONTNAME', (0, 0), (-1, 0), 'Helvetica-Bold'),
        ('BOTTOMPADDING', (0, 0), (-1, 0), 12),
        ('BACKGROUND', (0, 1), (-1, -1), colors.beige),
        ('GRID', (0, 0), (-1, -1), 1, colors.black),
        ('VALIGN', (0,0), (-1,-1), 'TOP')
    ]))
    story.append(t)
    story.append(Spacer(1, 24))

    # Flags List
    story.append(Paragraph("Detection Flags", h2_style))
    flags = agg_result.get("flags", [])
    if not flags:
        story.append(Paragraph("<i>No flags reported.</i>", normal_style))
    else:
        for flag in flags:
            story.append(Paragraph(f"• {flag}", normal_style))
            story.append(Spacer(1, 6))
            
    story.append(Spacer(1, 48))

    # Fingerprint at the bottom
    story.append(Paragraph("--- TAMPER-EVIDENT FINGERPRINT ---", mono_style))
    story.append(Paragraph(f"SHA-256: {fingerprint}", mono_style))

    doc.build(story)
    buffer.seek(0)
    return buffer

if __name__ == "__main__":
    import os
    
    dummy_data = {
        "timestamp": "2026-09-05T00:15:00.000Z",
        "aggregate_result": {
            "overall_label": "likely manipulated",
            "composite_score": 0.85,
            "breakdown": {
                "visual": {"score": 0.88, "evidence": "Frequency artifacts consistent with GAN upsampling."},
                "audio": {"score": 0.12, "evidence": "Clean"},
                "context": {"score": 0.95, "evidence": "Matches 2021 article about different event."}
            },
            "flags": [
                "Visual: High manipulation probability detected (0.88).",
                "Context Override: Transcript matches older known content."
            ]
        }
    }
    
    buf = generate_certificate_pdf(dummy_data)
    out_path = "test_certificate.pdf"
    with open(out_path, "wb") as f:
        f.write(buf.read())
    
    print(f"Generated sample certificate: {os.path.abspath(out_path)}")
