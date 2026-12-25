/**
 * background.js — MV3 Service Worker for VeriMedia.
 *
 * Responsibilities
 * ────────────────
 * • Receives START / STOP messages from popup.js.
 * • On START: injects socket.js then content.js into the active tab so the
 *   page-level capture path can run.
 * • On USE_TAB_CAPTURE (from content.js, triggered by cross-origin SecurityError):
 *   creates the offscreen document and hands it a tabCapture stream ID so
 *   offscreen.js can do compositor-level capture.
 * • On STOP: tells content.js and/or offscreen.js to clean up.
 * • Answers GET_STATUS polls from popup.js.
 */

let activeTabId      = null;
let offscreenExists  = false;
let capturing        = false;

// ── Message router ────────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg.action) {

    case 'START_CAPTURE':
      handleStart()
        .then(() => sendResponse({ ok: true }))
        .catch((e) => sendResponse({ ok: false, error: e.message }));
      return true;  // keep channel open for async response

    case 'STOP_CAPTURE':
      handleStop()
        .then(() => sendResponse({ ok: true }))
        .catch((e) => sendResponse({ ok: false, error: e.message }));
      return true;

    case 'USE_TAB_CAPTURE':
      // content.js detected a cross-origin video and asked us to take over
      if (sender.tab?.id) startTabCapture(sender.tab.id);
      break;

    case 'GET_STATUS':
      sendResponse({ capturing });
      break;
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────
async function handleStart () {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) throw new Error('No active tab found');
  activeTabId = tab.id;
  capturing   = true;

  // Inject socket.js first (defines VeriMediaSocket on globalThis),
  // then content.js which uses it.
  await chrome.scripting.executeScript({
    target: { tabId: activeTabId },
    files:  ['socket.js', 'content.js'],
  });

  console.log('[VeriMedia bg] Injected capture scripts into tab', activeTabId);
}

// ── Stop ──────────────────────────────────────────────────────────────────────
async function handleStop () {
  capturing = false;

  // Tell content.js in the page to stop (might already be gone — ignore errors)
  if (activeTabId !== null) {
    chrome.tabs.sendMessage(activeTabId, { action: 'STOP_CAPTURE' }).catch(() => {});
  }

  // Tell offscreen.js to stop (broadcast; only the offscreen doc will see it)
  if (offscreenExists) {
    chrome.runtime.sendMessage({ action: 'STOP_CAPTURE' }).catch(() => {});
    // We intentionally keep the offscreen document alive to avoid the cost of
    // re-creating it on the next START.
  }

  console.log('[VeriMedia bg] Capture stopped');
}

// ── tabCapture fallback ───────────────────────────────────────────────────────
async function startTabCapture (tabId) {
  console.log('[VeriMedia bg] Cross-origin detected — starting tabCapture for tab', tabId);

  // Create the offscreen document the first time we need it.
  // chrome.offscreen.createDocument() throws if one already exists,
  // so we guard with offscreenExists.
  if (!offscreenExists) {
    try {
      await chrome.offscreen.createDocument({
        url:          'offscreen.html',
        reasons:      ['USER_MEDIA'],
        justification: 'Capture tab video and audio via tabCapture for VeriMedia analysis',
      });
      offscreenExists = true;
    } catch (e) {
      // "Only a single offscreen document may be created" — already open
      if (e.message?.includes('only one')) {
        offscreenExists = true;
      } else {
        console.error('[VeriMedia bg] Failed to create offscreen doc:', e);
        return;
      }
    }
  }

  // tabCapture.getMediaStreamId returns a stream ID that the offscreen
  // document can hand to getUserMedia (with chromeMediaSource: 'tab').
  // This is the MV3-compatible way to do tab capture in an offscreen context.
  chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (streamId) => {
    if (chrome.runtime.lastError) {
      console.error('[VeriMedia bg] tabCapture.getMediaStreamId failed:',
        chrome.runtime.lastError.message);
      return;
    }
    // Forward the stream ID to offscreen.js
    chrome.runtime.sendMessage({
      action:   'START_TAB_CAPTURE',
      streamId: streamId,
      tabId:    tabId,
    }).catch((e) => console.error('[VeriMedia bg] Could not reach offscreen:', e));
  });
}
