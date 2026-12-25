/**
 * popup.js — VeriMedia extension popup logic.
 *
 * Sends START_CAPTURE / STOP_CAPTURE messages to background.js and
 * polls GET_STATUS on open so the UI always reflects the true state.
 */

const btn        = document.getElementById('toggle-btn');
const dot        = document.getElementById('status-dot');
const statusText = document.getElementById('status-text');

let capturing = false;

// ── UI helpers ────────────────────────────────────────────────────────────────
function setIdle () {
  capturing              = false;
  btn.textContent        = '▶\u00a0 Start Analysis';
  btn.className          = '';
  dot.className          = 'dot idle';
  statusText.className   = '';
  statusText.textContent = 'Not capturing';
}

function setCapturing () {
  capturing              = true;
  btn.textContent        = '⏹\u00a0 Stop Analysis';
  btn.className          = 'capturing';
  dot.className          = 'dot active';
  statusText.className   = 'active';
  statusText.textContent = 'Capturing…';
}

function setError (msg) {
  dot.className          = 'dot error';
  statusText.className   = 'error';
  statusText.textContent = msg || 'Error';
}

// ── Sync with background on popup open ───────────────────────────────────────
chrome.runtime.sendMessage({ action: 'GET_STATUS' }, (res) => {
  if (chrome.runtime.lastError) return;   // background not ready yet
  if (res?.capturing) setCapturing(); else setIdle();
});

// ── Toggle handler ────────────────────────────────────────────────────────────
btn.addEventListener('click', () => {
  btn.disabled = true;
  const action = capturing ? 'STOP_CAPTURE' : 'START_CAPTURE';

  chrome.runtime.sendMessage({ action }, (res) => {
    btn.disabled = false;
    if (chrome.runtime.lastError || !res?.ok) {
      setError(res?.error ?? chrome.runtime.lastError?.message ?? 'Failed');
      return;
    }
    // Flip state on success
    if (action === 'START_CAPTURE') {
      setCapturing();
      // Reset EMA on start
      _ema.composite = _ema.visual = _ema.audio = _ema.context = null;
    } else {
      setIdle();
      document.getElementById('scores-container').style.display = 'none';
    }
  });
});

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

function _updateChannel(valId, barId, score) {
  const pct  = _pct(score);
  const col  = _colorFor(score);
  const disp = score != null ? (pct + '%') : '--';
  document.getElementById(valId).textContent  = disp;
  document.getElementById(valId).style.color  = col;
  document.getElementById(barId).style.width  = pct + '%';
  document.getElementById(barId).style.backgroundColor = col;
}

// Listen for results from the background script
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.action === 'STOP_CAPTURE') {
    setIdle();
    document.getElementById('scores-container').style.display = 'none';
  }
  
  if (msg.action === 'VERIMEDIA_RESULT') {
    const agg = msg.result?.aggregate;
    if (!agg) return;

    const rawComp = agg.composite_score;
    if (rawComp == null || isNaN(rawComp)) return;

    // Show container
    document.getElementById('scores-container').style.display = 'flex';

    // Smooth all channels
    _ema.composite = _smooth(_ema.composite, rawComp);
    _ema.visual    = _smooth(_ema.visual,    agg.breakdown?.visual?.score   ?? null);
    _ema.audio     = _smooth(_ema.audio,     agg.breakdown?.audio?.score    ?? null);
    _ema.context   = _smooth(_ema.context,   agg.breakdown?.context?.score  ?? null);

    const comp  = _ema.composite;
    const label = _labelFromScore(comp);
    const compColor = _colorFor(comp);

    const scoreEl = document.getElementById('overall-score');
    const labelEl = document.getElementById('overall-label');
    
    scoreEl.textContent = comp.toFixed(2);
    scoreEl.style.color = compColor;
    labelEl.textContent = label;
    labelEl.style.color = compColor;

    _updateChannel('vis-val', 'vis-bar', _ema.visual);
    _updateChannel('aud-val', 'aud-bar', _ema.audio);
    _updateChannel('ctx-val', 'ctx-bar', _ema.context);
  }
});
