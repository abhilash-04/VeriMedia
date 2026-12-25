/**
 * offscreen.js — tabCapture fallback capture path for VeriMedia.
 *
 * Loaded inside offscreen.html (a hidden extension page) alongside socket.js,
 * so VeriMediaSocket is already on globalThis.
 *
 * Why tabCapture instead of a content-script canvas read?
 * ────────────────────────────────────────────────────────
 * Sites like YouTube and X (Twitter) serve video from CDN origins different
 * from the page origin. When content.js draws such a video onto a 2D canvas,
 * the browser "taints" the canvas (CORS pixel protection) and any call to
 * toBlob() / toDataURL() raises a SecurityError.
 *
 * chrome.tabCapture bypasses this entirely: it captures the fully composited
 * tab frame-buffer at the OS/GPU level, after the browser has already
 * enforced all access controls. The resulting MediaStream has no origin and
 * is not subject to CORS canvas restrictions — so OffscreenCanvas.toBlob()
 * works without a SecurityError.
 *
 * Flow
 * ────
 * background.js  →  chrome.tabCapture.getMediaStreamId({ targetTabId })
 *                →  sendMessage({ action:'START_TAB_CAPTURE', streamId })
 * offscreen.js   →  navigator.mediaDevices.getUserMedia({
 *                       video: { mandatory: { chromeMediaSource:'tab', chromeMediaSourceId: streamId } },
 *                       audio: { mandatory: { chromeMediaSource:'tab', chromeMediaSourceId: streamId } }
 *                   })
 *                →  starts frame loop + audio worklet (same protocol as content.js)
 */

// VeriMediaSocket is provided by socket.js (loaded before this script in offscreen.html)

const FRAME_W           = 320;
const FRAME_H           = 180;
const FRAME_INTERVAL_MS = 400;
const WS_URL            = 'ws://localhost:8000/ws/stream';

let sock       = null;
let stream     = null;
let frameTimer = null;
let audioCtx   = null;
let videoEl    = null;   // hidden <video> attached to tab's video track
let frameId    = 0;

// ── Message handler ───────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.action === 'START_TAB_CAPTURE') startCapture(msg.streamId);
  if (msg.action === 'STOP_CAPTURE')       stopCapture();
});

// ── Main capture entry point ──────────────────────────────────────────────────
async function startCapture (streamId) {
  if (sock) {
    // Already capturing — tear down and restart with new stream
    stopCapture();
  }

  console.log('[VeriMedia offscreen] Starting tabCapture, streamId:', streamId);
  sock = new VeriMediaSocket(WS_URL);
  
  sock.onMessage = (result) => {
    // Forward the result back to the active tab (via background or direct listener)
    chrome.runtime.sendMessage({ action: 'VERIMEDIA_RESULT', result });
  };

  // Acquire the tab's MediaStream.
  // chromeMediaSource:'tab' + chromeMediaSourceId:<streamId> is the documented
  // MV3 mechanism for giving an offscreen document access to a tab stream.
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: {
        mandatory: {
          chromeMediaSource:   'tab',
          chromeMediaSourceId: streamId,
          maxWidth:  1920,
          maxHeight: 1080,
          maxFrameRate: 30,
        },
      },
      audio: {
        mandatory: {
          chromeMediaSource:   'tab',
          chromeMediaSourceId: streamId,
        },
      },
    });
  } catch (e) {
    console.error('[VeriMedia offscreen] getUserMedia failed:', e.name, e.message);
    return;
  }

  await Promise.all([
    setupVideoCapture(stream),
    setupAudioCapture(stream),
  ]);
}

// ── Video frame sampling ──────────────────────────────────────────────────────
async function setupVideoCapture (mediaStream) {
  const videoTrack = mediaStream.getVideoTracks()[0];
  if (!videoTrack) {
    console.warn('[VeriMedia offscreen] No video track in tabCapture stream');
    return;
  }

  // Create a hidden <video> to drive the codec / decoder
  videoEl = document.createElement('video');
  videoEl.srcObject = new MediaStream([videoTrack]);
  videoEl.muted     = true;
  document.body.appendChild(videoEl);   // must be in DOM for play() to work
  await videoEl.play();

  // OffscreenCanvas is available in extension pages (unlike in workers)
  const canvas = new OffscreenCanvas(FRAME_W, FRAME_H);
  const ctx2d   = canvas.getContext('2d');

  frameTimer = setInterval(async () => {
    if (videoEl.readyState < 2) return;

    ctx2d.drawImage(videoEl, 0, 0, FRAME_W, FRAME_H);

    // OffscreenCanvas.convertToBlob() — safe from cross-origin taint because
    // the pixels come from the tab compositor, not from a cross-origin <video>.
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.5 });
    const id   = frameId++;
    const ts   = Date.now();

    sock.sendText({ type: 'video', id, timestamp: ts, width: FRAME_W, height: FRAME_H, source: 'tabCapture' });
    sock.sendBinary(await blob.arrayBuffer());
  }, FRAME_INTERVAL_MS);

  console.log('[VeriMedia offscreen] Video frame loop started');
}

// ── Audio capture ─────────────────────────────────────────────────────────────
async function setupAudioCapture (mediaStream) {
  const audioTrack = mediaStream.getAudioTracks()[0];
  if (!audioTrack) {
    console.warn('[VeriMedia offscreen] No audio track in tabCapture stream');
    return;
  }

  try {
    audioCtx = new AudioContext();
    await audioCtx.audioWorklet.addModule(
      chrome.runtime.getURL('audio-processor.js')
    );

    const audioSource = audioCtx.createMediaStreamSource(new MediaStream([audioTrack]));
    const worklet     = new AudioWorkletNode(audioCtx, 'pcm-processor');

    audioSource.connect(worklet);
    worklet.connect(audioCtx.destination);

    worklet.port.onmessage = (e) => {
      const pcm = e.data;   // Float32Array @ 16 kHz
      const ts  = Date.now();
      sock.sendText({ type: 'audio', timestamp: ts, sampleRate: 16000, channels: 1, samples: pcm.length, source: 'tabCapture' });
      sock.sendBinary(pcm.buffer);
    };

    console.log('[VeriMedia offscreen] Audio worklet connected');
  } catch (e) {
    console.warn('[VeriMedia offscreen] Audio setup failed:', e.message);
  }
}

// ── Teardown ──────────────────────────────────────────────────────────────────
function stopCapture () {
  clearInterval(frameTimer);
  frameTimer = null;

  audioCtx?.close().catch(() => {});
  audioCtx = null;

  stream?.getTracks().forEach((t) => t.stop());
  stream = null;

  if (videoEl) {
    videoEl.remove();
    videoEl = null;
  }

  sock?.close();
  sock = null;

  frameId = 0;
  console.log('[VeriMedia offscreen] Capture stopped');
}
