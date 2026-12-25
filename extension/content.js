/**
 * content.js — Page-level capture script for VeriMedia.
 *
 * Injected into the active tab by background.js via chrome.scripting.executeScript
 * (after socket.js is injected first so VeriMediaSocket is on globalThis).
 *
 * What it does
 * ────────────
 * 1. Locates the first <video> element (or waits for one to appear).
 * 2. Samples frames every 400 ms, scales to 320 × 180, encodes as JPEG 0.5
 *    quality, and streams to the backend via WebSocket as two frames:
 *      • text  → JSON header  { type:"video", id, timestamp, width, height }
 *      • binary → raw JPEG bytes
 * 3. Taps the video's audio with MediaElementAudioSourceNode → AudioWorkletNode
 *    (pcm-processor) → collects 2-second chunks at 16 kHz and streams them:
 *      • text  → JSON header  { type:"audio", timestamp, sampleRate, samples }
 *      • binary → Float32 PCM bytes
 *
 * Cross-origin canvas taint — why tabCapture exists
 * ──────────────────────────────────────────────────
 * When you drawImage() a <video> whose src is from a different origin (e.g.
 * a YouTube CDN URL inside an <iframe>), the browser taints the 2D canvas
 * to prevent cross-origin pixel reads (analogous to CORS for XHR).
 * Calling canvas.toBlob() on a tainted canvas throws a SecurityError.
 *
 * Detection: we catch that SecurityError and send a USE_TAB_CAPTURE message
 * to background.js, which then spins up offscreen.js with chrome.tabCapture.
 * tabCapture captures the rendered tab compositor output at the OS level —
 * no CORS restrictions apply because the browser itself owns the pixels.
 */

(async () => {
  // Guard: prevent double-injection on fast re-clicks
  if (window.__verimedia_running) {
    console.log('[VeriMedia content] Already running — ignoring re-inject');
    return;
  }
  window.__verimedia_running = true;

  // ── Constants ─────────────────────────────────────────────────────────────
  const FRAME_W           = 320;
  const FRAME_H           = 180;
  const FRAME_INTERVAL_MS = 400;
  const WS_URL            = 'ws://localhost:8000/ws/stream';

  // ── State ─────────────────────────────────────────────────────────────────
  let frameId          = 0;
  let frameTimer       = null;
  let audioCtx         = null;
  let audioSource      = null;
  let audioWorkletNode = null;
  let crossOriginFlag  = false;   // true after first SecurityError
  let overlayContainer = null;
  let targetVideo      = null;

  // ── WebSocket (VeriMediaSocket loaded by socket.js before this script) ────
  const sock = new VeriMediaSocket(WS_URL);
  
  sock.onMessage = (result) => {
    renderOverlay(result);
  };

  // ── Canvas (not inserted into DOM — just used for pixel ops) ─────────────
  const canvas = document.createElement('canvas');
  canvas.width  = FRAME_W;
  canvas.height = FRAME_H;
  const ctx2d = canvas.getContext('2d', { willReadFrequently: true });

  // ── Frame capture ─────────────────────────────────────────────────────────
  function captureFrame (video) {
    if (video.readyState < 2) return;    // HAVE_CURRENT_DATA not yet reached
    if (video.paused && video.currentTime === 0) return;  // not started

    try {
      ctx2d.drawImage(video, 0, 0, FRAME_W, FRAME_H);

      /**
       * toBlob() will throw SecurityError if the canvas is tainted (cross-origin
       * video source).  We catch it here and request the tabCapture fallback.
       */
      canvas.toBlob((blob) => {
        if (!blob) return;
        const id = frameId++;
        const ts = Date.now();
        // Header frame (text)
        sock.sendText({ type: 'video', id, timestamp: ts, width: FRAME_W, height: FRAME_H });
        // Body frame (binary JPEG)
        blob.arrayBuffer().then((buf) => sock.sendBinary(buf));
      }, 'image/jpeg', 0.5);

    } catch (e) {
      if (e.name === 'SecurityError' && !crossOriginFlag) {
        crossOriginFlag = true;
        console.warn(
          '[VeriMedia content] Canvas tainted by cross-origin video — ' +
          'requesting tabCapture fallback from background.js'
        );
        chrome.runtime.sendMessage({ action: 'USE_TAB_CAPTURE' });
        // Stop direct capture — offscreen.js will take over
        stopCapture();
      }
    }
  }

  // ── Audio capture ─────────────────────────────────────────────────────────
  async function startAudio (video) {
    try {
      audioCtx = new AudioContext();   // native sample rate (44.1 / 48 kHz)

      // audio-processor.js must be in web_accessible_resources in manifest.json
      await audioCtx.audioWorklet.addModule(
        chrome.runtime.getURL('audio-processor.js')
      );

      // Tap the video element's decoded audio stream
      audioSource      = audioCtx.createMediaElementSource(video);
      audioWorkletNode = new AudioWorkletNode(audioCtx, 'pcm-processor');

      // Route: video → worklet (analysis) AND video → speakers (user still hears)
      audioSource.connect(audioWorkletNode);
      audioSource.connect(audioCtx.destination);
      audioWorkletNode.connect(audioCtx.destination);

      // Each message from the worklet is a downsampled Float32Array at 16 kHz
      audioWorkletNode.port.onmessage = (e) => {
        const pcm = e.data;   // Float32Array
        const ts  = Date.now();
        sock.sendText({ type: 'audio', timestamp: ts, sampleRate: 16000, channels: 1, samples: pcm.length });
        sock.sendBinary(pcm.buffer);
      };

      console.log('[VeriMedia content] Audio worklet connected');
    } catch (err) {
      console.warn('[VeriMedia content] Audio setup failed:', err.message);
    }
  }

  // ── Orchestration ─────────────────────────────────────────────────────────
  async function startCapture () {
    const video = document.querySelector('video');

    if (!video) {
      console.warn('[VeriMedia content] No <video> found — watching DOM…');
      const observer = new MutationObserver(() => {
        const v = document.querySelector('video');
        if (v) { observer.disconnect(); startCapture(); }
      });
      observer.observe(document.body, { childList: true, subtree: true });
      return;
    }

    console.log('[VeriMedia content] Attaching to video:', video.src?.slice(0, 80) ?? '(blob/srcObject)');
    targetVideo = video;
    frameTimer = setInterval(() => captureFrame(video), FRAME_INTERVAL_MS);
    await startAudio(video);
  }

  function stopCapture () {
    clearInterval(frameTimer);
    frameTimer = null;
    audioWorkletNode?.disconnect();
    audioSource?.disconnect();
    audioCtx?.close().catch(() => {});
    audioCtx = audioSource = audioWorkletNode = null;
    sock.close();
    if (overlayContainer) {
      overlayContainer.remove();
      overlayContainer = null;
    }
    targetVideo = null;
    window.__verimedia_running = false;
    console.log('[VeriMedia content] Capture stopped');
  }

  // ── EMA smoothing state (per channel) ─────────────────────────────────────
  const _ema = { composite: null, visual: null, audio: null, context: null };
  const EMA_ALPHA = 0.2;

  function _smooth(prev, next) {
    if (prev === null || next == null || isNaN(next)) return next ?? prev;
    return EMA_ALPHA * next + (1 - EMA_ALPHA) * prev;
  }

  function _colorFor(score) {
    if (score == null) return '#64748b';
    if (score < 0.35) return '#22c55e';
    if (score < 0.65) return '#f59e0b';
    return '#ef4444';
  }

  function _labelFromScore(score) {
    if (score == null) return '—';
    if (score < 0.35) return 'Likely Authentic';
    if (score < 0.65) return 'Needs Review';
    return 'Likely Manipulated';
  }

  function _pct(score) {
    return score == null ? 0 : Math.round(score * 100);
  }

  // ── UI Overlay ─────────────────────────────────────────────────────────────
  function renderOverlay(result) {
    if (!targetVideo) return;

    const agg = result?.aggregate;
    if (!agg) return;

    const rawComp = agg.composite_score;
    if (rawComp == null || isNaN(rawComp)) return;

    // Smooth all channels
    _ema.composite = _smooth(_ema.composite, rawComp);
    _ema.visual    = _smooth(_ema.visual,    agg.breakdown?.visual?.score   ?? null);
    _ema.audio     = _smooth(_ema.audio,     agg.breakdown?.audio?.score    ?? null);
    _ema.context   = _smooth(_ema.context,   agg.breakdown?.context?.score  ?? null);

    const comp  = _ema.composite;
    const label = _labelFromScore(comp);
    const compColor = _colorFor(comp);

    // Flags list from aggregate
    const flags = Array.isArray(agg.flags) ? agg.flags : [];

    // Create overlay panel on first call
    if (!overlayContainer) {
      overlayContainer = document.createElement('div');
      overlayContainer.style.cssText = 'position:absolute;pointer-events:none;z-index:2147483647;';

      const shadow = overlayContainer.attachShadow({ mode: 'open' });
      shadow.innerHTML = `
        <style>
          * { box-sizing: border-box; margin: 0; padding: 0; }
          .vm-panel {
            position: absolute;
            top: 12px; right: 12px;
            width: 210px;
            background: rgba(10, 12, 20, 0.88);
            backdrop-filter: blur(10px);
            border: 1px solid rgba(255,255,255,0.12);
            border-radius: 12px;
            box-shadow: 0 8px 24px rgba(0,0,0,0.5);
            font-family: system-ui, -apple-system, sans-serif;
            color: #e2e8f0;
            overflow: hidden;
          }
          .vm-header {
            padding: 10px 12px 8px;
            border-bottom: 1px solid rgba(255,255,255,0.08);
          }
          .vm-brand { font-size: 8px; text-transform: uppercase; letter-spacing: 0.12em; color: #818cf8; margin-bottom: 4px; }
          .vm-score-row { display: flex; align-items: baseline; gap: 8px; }
          .vm-score { font-size: 28px; font-weight: 800; font-variant-numeric: tabular-nums; line-height: 1; }
          .vm-verdict { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; }
          .vm-channels { padding: 8px 12px; display: flex; flex-direction: column; gap: 6px; }
          .vm-channel { display: flex; flex-direction: column; gap: 3px; }
          .vm-ch-label { display: flex; justify-content: space-between; align-items: center; }
          .vm-ch-name { font-size: 9px; text-transform: uppercase; letter-spacing: 0.06em; color: #94a3b8; }
          .vm-ch-val  { font-size: 10px; font-weight: 700; font-variant-numeric: tabular-nums; }
          .vm-bar-track { height: 4px; background: rgba(255,255,255,0.08); border-radius: 2px; overflow: hidden; }
          .vm-bar-fill  { height: 100%; border-radius: 2px; transition: width 0.5s ease, background-color 0.5s ease; }
          .vm-flags { padding: 6px 12px 10px; border-top: 1px solid rgba(255,255,255,0.06); }
          .vm-flags-title { font-size: 8px; text-transform: uppercase; letter-spacing: 0.08em; color: #64748b; margin-bottom: 4px; }
          .vm-flag-item { font-size: 9px; color: #fbbf24; margin-bottom: 2px; display: flex; gap: 4px; }
          .vm-flag-item::before { content: '⚠'; font-size: 8px; }
          .vm-no-flags { font-size: 9px; color: #4ade80; }
          .vm-bbox {
            position: absolute;
            border: 2px solid;
            border-radius: 4px;
            box-shadow: 0 0 10px rgba(0,0,0,0.7);
            transition: left 0.2s, top 0.2s, width 0.2s, height 0.2s, border-color 0.4s;
          }
        </style>
        <div id="vm-bbox" class="vm-bbox" style="display:none;"></div>
        <div class="vm-panel">
          <div class="vm-header">
            <div class="vm-brand">VeriMedia Analysis</div>
            <div class="vm-score-row">
              <span id="vm-score" class="vm-score">--</span>
              <span id="vm-verdict" class="vm-verdict">Analysing…</span>
            </div>
          </div>
          <div class="vm-channels">
            <div class="vm-channel">
              <div class="vm-ch-label">
                <span class="vm-ch-name">Visual</span>
                <span id="vm-vis-val" class="vm-ch-val">--</span>
              </div>
              <div class="vm-bar-track"><div id="vm-vis-bar" class="vm-bar-fill" style="width:0%;"></div></div>
            </div>
            <div class="vm-channel">
              <div class="vm-ch-label">
                <span class="vm-ch-name">Audio</span>
                <span id="vm-aud-val" class="vm-ch-val">--</span>
              </div>
              <div class="vm-bar-track"><div id="vm-aud-bar" class="vm-bar-fill" style="width:0%;"></div></div>
            </div>
            <div class="vm-channel">
              <div class="vm-ch-label">
                <span class="vm-ch-name">Context</span>
                <span id="vm-ctx-val" class="vm-ch-val">--</span>
              </div>
              <div class="vm-bar-track"><div id="vm-ctx-bar" class="vm-bar-fill" style="width:0%;"></div></div>
            </div>
          </div>
          <div class="vm-flags">
            <div class="vm-flags-title">Flags</div>
            <div id="vm-flags-list"></div>
          </div>
        </div>
      `;
      document.body.appendChild(overlayContainer);
    }

    // Position over the video element
    const rect = targetVideo.getBoundingClientRect();
    overlayContainer.style.top    = (rect.top  + window.scrollY) + 'px';
    overlayContainer.style.left   = (rect.left + window.scrollX) + 'px';
    overlayContainer.style.width  = rect.width  + 'px';
    overlayContainer.style.height = rect.height + 'px';

    const shadow = overlayContainer.shadowRoot;

    // Update composite header
    shadow.getElementById('vm-score').textContent   = comp.toFixed(2);
    shadow.getElementById('vm-score').style.color   = compColor;
    shadow.getElementById('vm-verdict').textContent = label;
    shadow.getElementById('vm-verdict').style.color = compColor;

    // Helper: update one channel bar
    function _updateChannel(valId, barId, score) {
      const pct  = _pct(score);
      const col  = _colorFor(score);
      const disp = score != null ? (pct + '%') : '--';
      shadow.getElementById(valId).textContent  = disp;
      shadow.getElementById(valId).style.color  = col;
      shadow.getElementById(barId).style.width  = pct + '%';
      shadow.getElementById(barId).style.backgroundColor = col;
    }

    _updateChannel('vm-vis-val', 'vm-vis-bar', _ema.visual);
    _updateChannel('vm-aud-val', 'vm-aud-bar', _ema.audio);
    _updateChannel('vm-ctx-val', 'vm-ctx-bar', _ema.context);

    // Update flags list
    const flagsList = shadow.getElementById('vm-flags-list');
    if (flags.length === 0) {
      flagsList.innerHTML = '<div class="vm-no-flags">✓ No flags detected</div>';
    } else {
      flagsList.innerHTML = flags
        .map(f => `<div class="vm-flag-item">${f}</div>`)
        .join('');
    }

    // Update bounding box
    const bboxEl = shadow.getElementById('vm-bbox');
    const bbox   = result.vision?.bbox;

    if (Array.isArray(bbox) && bbox.length === 4) {
      const scaleX = rect.width  / FRAME_W;
      const scaleY = rect.height / FRAME_H;
      bboxEl.style.display     = 'block';
      bboxEl.style.left        = (bbox[0] * scaleX) + 'px';
      bboxEl.style.top         = (bbox[1] * scaleY) + 'px';
      bboxEl.style.width       = (bbox[2] * scaleX) + 'px';
      bboxEl.style.height      = (bbox[3] * scaleY) + 'px';
      bboxEl.style.borderColor = compColor;
    } else {
      bboxEl.style.display = 'none';
    }
  }

  // Listen for STOP from background.js (triggered by popup)
  // Also listen for VERIMEDIA_RESULT forwarded from offscreen tabCapture
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.action === 'STOP_CAPTURE') stopCapture();
    if (msg.action === 'VERIMEDIA_RESULT') renderOverlay(msg.result);
  });

  await startCapture();
})();

