/**
 * socket.js — Shared WebSocket connection module for VeriMedia.
 *
 * Designed to be loaded as a plain <script> (content.js, offscreen.js) so that
 * both capture paths share the identical reconnection and queuing logic.
 *
 * Protocol
 * --------
 * Every logical message is split into TWO WebSocket frames sent back-to-back:
 *   1. Text frame  — JSON header  { type, id/timestamp, … }
 *   2. Binary frame — raw payload (JPEG bytes or Float32 PCM)
 * The server correlates them by sequence: it always expects header then body.
 */

const WS_URL     = 'ws://localhost:8000/ws/stream';
const MAX_QUEUED = 60;   // drop oldest if backend is too slow to avoid OOM

class VeriMediaSocket {
  /**
   * @param {string} [url] - WebSocket URL (defaults to WS_URL above)
   */
  constructor (url = WS_URL) {
    this.url     = url;
    this.ws      = null;
    this._queue  = [];       // {kind: 'text'|'binary', data} — buffered while disconnected
    this._delay  = 1_000;   // current reconnect backoff in ms
    this._maxDelay = 16_000;
    this._closed = false;   // set true when close() is explicitly called
    this.onMessage = null;  // optional callback for incoming parsed JSON

    this._connect();
  }

  // ── Connection lifecycle ──────────────────────────────────────────────────

  _connect () {
    if (this._closed) return;

    try {
      this.ws = new WebSocket(this.url);
    } catch (e) {
      console.error('[VeriMedia socket] Cannot create WebSocket:', e.message);
      this._scheduleReconnect();
      return;
    }

    this.ws.binaryType = 'arraybuffer';

    this.ws.onopen = () => {
      console.log('[VeriMedia socket] Connected to', this.url);
      this._delay = 1_000;  // reset backoff on successful connect
      this._flush();
    };

    this.ws.onclose = () => {
      if (!this._closed) {
        console.warn(`[VeriMedia socket] Disconnected — retry in ${this._delay} ms`);
        this._scheduleReconnect();
      }
    };

    this.ws.onerror = (e) =>
      console.error('[VeriMedia socket] Error:', e.message ?? e);

    this.ws.onmessage = (e) => {
      if (this.onMessage && typeof e.data === 'string') {
        try {
          const result = JSON.parse(e.data);
          this.onMessage(result);
        } catch (err) {
          console.error('[VeriMedia socket] Failed to parse message:', err);
        }
      }
    };
  }

  _scheduleReconnect () {
    setTimeout(() => this._connect(), this._delay);
    this._delay = Math.min(this._delay * 2, this._maxDelay);
  }

  // ── Public send API ───────────────────────────────────────────────────────

  /** Send a JSON-serialisable header object as a text frame. */
  sendText (obj) {
    this._send('text', JSON.stringify(obj));
  }

  /** Send raw binary payload (ArrayBuffer, TypedArray, or Blob). */
  sendBinary (buf) {
    this._send('binary', buf);
  }

  // ── Internal ──────────────────────────────────────────────────────────────

  _send (kind, data) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(data);
    } else {
      // Evict oldest entry if queue is full so we don't accumulate stale frames
      if (this._queue.length >= MAX_QUEUED) this._queue.shift();
      this._queue.push({ kind, data });
    }
  }

  _flush () {
    while (this._queue.length && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(this._queue.shift().data);
    }
  }

  // ── Teardown ──────────────────────────────────────────────────────────────

  /** Permanently close — suppresses auto-reconnect. */
  close () {
    this._closed = true;
    this._queue  = [];
    this.ws?.close();
    this.ws = null;
  }

  get ready () { return this.ws?.readyState === WebSocket.OPEN; }
}

// Expose as a global so both plain scripts (content.js, offscreen.js) and
// ES module contexts can use it after loading this file.
if (typeof globalThis !== 'undefined') globalThis.VeriMediaSocket = VeriMediaSocket;
