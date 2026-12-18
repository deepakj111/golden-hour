/**
 * @file public/audio-worklet.js
 * @description Browser AudioWorkletProcessor that dynamically resamples microphone
 * Float32 audio from the hardware AudioContext sampleRate (e.g. 48000, 44100, 24000, 16000 Hz)
 * into mono 16 kHz 16-bit signed PCM frames (~40 ms = 640 samples).
 */

class Pcm16DownsamplerProcessor extends AudioWorkletProcessor {
  /**
   * Initializes the 640-sample (40 ms @ 16 kHz) output buffer and persistent RMS accumulator.
   */
  constructor() {
    super();
    this.targetRate = 16000;
    this.frameSamples = 640;
    this.outBuffer = new Int16Array(this.frameSamples);
    this.outIndex = 0;
    this.readPos = 0;
    this.sumSq = 0;
  }

  /**
   * Downsamples incoming mono Float32 channel data via linear interpolation and emits
   * 640-sample Int16 PCM buffers + accurate 40 ms RMS level to the main thread.
   * @param {Float32Array[][]} inputs - WebAudio input channels.
   * @returns {boolean} True to keep processor alive.
   */
  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) {
      return true;
    }

    const ch = input[0];
    const ratio = sampleRate / this.targetRate;

    while (this.readPos < ch.length) {
      const idx = Math.floor(this.readPos);
      const frac = this.readPos - idx;
      const s0 = ch[idx] || 0;
      const s1 = idx + 1 < ch.length ? ch[idx + 1] : s0;
      const sample = s0 + frac * (s1 - s0);
      const clamped = Math.max(-1, Math.min(1, sample));
      this.sumSq += clamped * clamped;

      this.outBuffer[this.outIndex++] =
        clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);

      if (this.outIndex >= this.frameSamples) {
        const rms = Math.sqrt(this.sumSq / this.frameSamples);
        this.sumSq = 0;
        const copy = new Int16Array(this.outBuffer);
        this.port.postMessage(
          { pcmBuffer: copy.buffer, rms },
          [copy.buffer]
        );
        this.outIndex = 0;
      }

      this.readPos += ratio;
    }

    this.readPos -= ch.length;
    if (this.readPos < 0) this.readPos = 0;
    return true;
  }
}

registerProcessor('pcm16-downsampler', Pcm16DownsamplerProcessor);
