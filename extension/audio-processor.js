/**
 * audio-processor.js — AudioWorkletProcessor for VeriMedia.
 *
 * Runs in the dedicated AudioWorkletGlobalScope thread (separate from both
 * the page and the extension background).  It receives audio frames from
 * the Web Audio graph at the AudioContext's native sample rate (typically
 * 44 100 or 48 000 Hz), accumulates ~2 seconds of samples, downsamples
 * to 16 000 Hz mono PCM (suitable for faster-whisper / speech models),
 * then transfers the chunk to the main thread via the MessagePort.
 *
 * Usage (from content.js or offscreen.js):
 *   await audioCtx.audioWorklet.addModule(
 *     chrome.runtime.getURL('audio-processor.js')
 *   );
 *   const node = new AudioWorkletNode(audioCtx, 'pcm-processor');
 *   node.port.onmessage = (e) => { /* e.data is Float32Array at 16 kHz *\/ };
 */

class PCMProcessor extends AudioWorkletProcessor {
  constructor () {
    super();
    // `sampleRate` is a read-only global in AudioWorkletGlobalScope
    this._nativeRate  = sampleRate;
    this._targetRate  = 16_000;

    // Collect 2 seconds of native-rate audio before posting a chunk
    this._bufferSize  = Math.ceil(this._nativeRate * 2);
    this._buffer      = new Float32Array(this._bufferSize);
    this._writePos    = 0;
  }

  /**
   * Called by the audio thread for every 128-sample render quantum.
   * Must return true to keep the processor alive.
   */
  process (inputs) {
    // inputs[0][0] = first input, first (mono) channel
    const channel = inputs?.[0]?.[0];
    if (!channel) return true;   // silence / no input — stay alive

    for (let i = 0; i < channel.length; i++) {
      this._buffer[this._writePos++] = channel[i];

      if (this._writePos >= this._bufferSize) {
        this._postChunk();
        this._writePos = 0;
      }
    }
    return true;
  }

  _postChunk () {
    // Nearest-neighbour downsample — fast and sufficient for speech ASR
    const ratio  = this._nativeRate / this._targetRate;
    const outLen = Math.floor(this._bufferSize / ratio);
    const out    = new Float32Array(outLen);

    for (let i = 0; i < outLen; i++) {
      out[i] = this._buffer[Math.round(i * ratio)];
    }

    // Transfer buffer ownership to avoid a copy on the structured-clone
    this.port.postMessage(out, [out.buffer]);
  }
}

registerProcessor('pcm-processor', PCMProcessor);
