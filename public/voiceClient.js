/**
 * @file public/voiceClient.js
 * @description Browser WebAudio + WebSocket client for Golden Hour's real-time voice safety
 * check. Uses hardware-rate AudioContext (`createBuffer(1, len, 24000)` resamples natively),
 * resumes playback after `getUserMedia` (Safari WebKit fix), connects AudioWorklet through a
 * zero-gain sink, drains closing speech cleanly on `session_complete` without `ws.onclose`
 * cutoffs, unlocks the mic during Eavesdrop-Safe speaker mute, and checks `this.closed` after every `await`.
 */

/**
 * Encodes an ArrayBuffer of Int16 PCM bytes to Base64.
 * @param {ArrayBuffer} buffer - Raw PCM16 ArrayBuffer.
 * @returns {string} Base64 encoded string.
 */
function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * Decodes Base64 16-bit signed little-endian PCM bytes into normalized Float32 samples.
 * @param {string} base64 - Base64 PCM16 string.
 * @returns {Float32Array} Normalized Float32 audio samples.
 */
function base64Pcm16ToFloat32(base64) {
  const binary = atob(base64);
  const byteLen = binary.length - (binary.length % 2);
  const bytes = new Uint8Array(byteLen);
  for (let i = 0; i < byteLen; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer);
  const samples = new Float32Array(byteLen / 2);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = view.getInt16(i * 2, true) / 32768;
  }
  return samples;
}

export class VoiceSessionClient {
  /**
   * Initializes voice session configuration and event callbacks.
   * @param {Record<string, any>} options - Callbacks and initial speaker/tap-to-talk flags.
   */
  constructor(options) {
    this.caseId = options.caseId;
    this.speakerMute = Boolean(options.speakerMute);
    this.tapToTalk = Boolean(options.tapToTalk);
    this.pttPressed = false;
    this.allowBargeIn = Boolean(options.allowBargeIn);
    this.serverReady = false;
    this.turnCompleteReceived = false;
    this.closingDrain = false;
    this.drainTimer = null;
    this.currentState = 'idle';

    this.onStateChange = options.onStateChange || (() => {});
    this.onCaption = options.onCaption || (() => {});
    this.onCaseState = options.onCaseState || (() => {});
    this.onLatency = options.onLatency || (() => {});
    this.onFallbackToText = options.onFallbackToText || (() => {});
    this.onMicDenied = options.onMicDenied || (() => {});

    this.ws = null;
    this.micStream = null;
    this.micSource = null;
    this.micCtx = null;
    this.silentSink = null;
    this.playCtx = null;
    this.gainNode = null;
    this.workletNode = null;
    this.scheduledSources = new Set();
    this.nextPlayTime = 0;
    this.botSpeakingUntilMs = 0;
    this.closed = false;
  }

  /**
   * Emits state transitions only when the state actually changes to avoid redundant UI renders.
   * @param {'connecting'|'listening'|'thinking'|'speaking'|'paused'|'closed'} next - New state.
   */
  emitState(next) {
    if (this.currentState === next) return;
    this.currentState = next;
    this.onStateChange(next);
  }

  /**
   * Starts hardware AudioContexts, requests microphone access, and opens `/ws/voice`.
   * Checks `this.closed` after every async boundary so mid-prompt screen exits never leak mic tracks.
   * @returns {Promise<boolean>} True if voice session initialized cleanly.
   */
  async start() {
    this.emitState('connecting');

    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.playCtx = new AudioCtx();
      await this.playCtx.resume();
      if (this.closed) {
        this.playCtx?.close().catch(() => {});
        return false;
      }
      this.gainNode = this.playCtx.createGain();
      this.gainNode.gain.value = this.speakerMute ? 0 : 1;
      this.gainNode.connect(this.playCtx.destination);
    } catch {
      this.onFallbackToText('WebAudio unavailable in this browser — switched to text chat.');
      return false;
    }

    try {
      this.micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1
        }
      });
      if (this.closed) {
        this.stopMicOnly();
        this.playCtx?.close().catch(() => {});
        return false;
      }

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.micCtx = new AudioCtx();
      await this.micCtx.resume();
      await this.micCtx.audioWorklet.addModule('/audio-worklet.js');
      if (this.closed) {
        this.stopMicOnly();
        this.playCtx?.close().catch(() => {});
        return false;
      }

      // Resume playback AudioContext again after mic activation (prevents Safari WebKit interruption silence)
      if (this.playCtx && this.playCtx.state !== 'running') {
        await this.playCtx.resume().catch(() => {});
      }

      this.micSource = this.micCtx.createMediaStreamSource(this.micStream);
      this.workletNode = new AudioWorkletNode(this.micCtx, 'pcm16-downsampler');
      this.silentSink = this.micCtx.createGain();
      this.silentSink.gain.value = 0;
      this.workletNode.port.onmessage = (evt) => {
        this.handleMicChunk(evt.data);
      };
      this.micSource.connect(this.workletNode);
      this.workletNode.connect(this.silentSink);
      this.silentSink.connect(this.micCtx.destination);
    } catch {
      if (this.closed) {
        this.stopMicOnly();
        this.playCtx?.close().catch(() => {});
        return false;
      }
      this.onMicDenied();
    }

    if (this.closed) {
      this.stopMicOnly();
      this.playCtx?.close().catch(() => {});
      return false;
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws/voice?caseId=${encodeURIComponent(this.caseId)}`;
    this.ws = new WebSocket(wsUrl);

    this.ws.onmessage = (evt) => {
      if (this.closed) return;
      let msg;
      try {
        msg = JSON.parse(evt.data);
      } catch {
        return;
      }
      this.handleServerMessage(msg);
    };

    this.ws.onerror = () => {
      if (!this.closed && !this.closingDrain) {
        this.stop();
        this.onFallbackToText('Voice connection interrupted — continuing in text chat.');
      }
    };

    this.ws.onclose = (evt) => {
      if (this.closed) return;
      // When `session_complete` arrived, let queued closing speech finish playing before `stop()`
      if (this.closingDrain && evt && evt.code === 1000) {
        return;
      }
      const abnormal = evt && evt.code !== 1000;
      this.stop();
      if (abnormal) {
        this.onFallbackToText('Voice stream closed — continuing seamlessly in text chat.');
      }
    };

    return true;
  }

  /**
   * Streams 16 kHz mic chunks to `/ws/voice` after `'ready'`, respecting Tap-to-Talk and auto-ducking
   * (while keeping mic live when speaker output is muted in Eavesdrop-Safe mode).
   * @param {{ pcmBuffer: ArrayBuffer, rms: number }} chunk - AudioWorklet output message.
   */
  handleMicChunk({ pcmBuffer }) {
    if (this.closed || this.closingDrain || !this.serverReady || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    if (this.tapToTalk && !this.pttPressed) {
      return;
    }

    const nowMs = performance.now();
    if (!this.tapToTalk && !this.allowBargeIn && !this.speakerMute && nowMs < this.botSpeakingUntilMs + 250) {
      return;
    }

    const pcmBase64 = arrayBufferToBase64(pcmBuffer);
    this.ws.send(JSON.stringify({ type: 'audio', pcmBase64 }));
  }

  /**
   * Processes incoming JSON events from `/ws/voice`.
   * @param {Record<string, any>} msg - Parsed server event.
   */
  handleServerMessage(msg) {
    switch (msg.type) {
      case 'ready':
        this.serverReady = true;
        this.emitState('listening');
        break;
      case 'interrupted':
        this.flushPlayback();
        this.onCaption({ role: 'assistant', text: '', finished: true });
        this.emitState('listening');
        break;
      case 'tool_start':
        this.turnCompleteReceived = false;
        this.emitState('thinking');
        break;
      case 'caption':
        this.onCaption({
          role: msg.role,
          text: msg.text || '',
          finished: Boolean(msg.finished)
        });
        break;
      case 'audio':
        if (msg.pcmBase64) {
          this.turnCompleteReceived = false;
          this.enqueuePlayback(msg.pcmBase64);
        }
        break;
      case 'voice_latency':
        if (Number.isFinite(msg.latencyMs)) {
          this.onLatency(msg.latencyMs);
        }
        break;
      case 'turn_complete':
        this.turnCompleteReceived = true;
        if (this.scheduledSources.size === 0 && !this.closingDrain) {
          this.emitState('listening');
        }
        break;
      case 'case_state':
        if (msg.caseDoc) {
          this.onCaseState(msg.caseDoc);
        }
        break;
      case 'session_complete':
        // Release microphone immediately while letting remaining queued closing speech finish playing
        this.closingDrain = true;
        this.stopMicOnly();
        if (this.playCtx) {
          const remainMs = Math.max(0, (this.nextPlayTime - this.playCtx.currentTime) * 1000) + 180;
          this.drainTimer = setTimeout(() => this.stop(), remainMs);
        } else {
          this.stop();
        }
        break;
      case 'fallback_to_text':
        this.stop();
        this.onFallbackToText(msg.reason || 'Switched to text chat.');
        break;
      default:
        break;
    }
  }

  /**
   * Schedules 24 kHz PCM audio chunks with a ~180 ms jitter buffer for smooth speech output.
   * @param {string} pcmBase64 - Base64 encoded 24 kHz PCM16 chunk.
   */
  enqueuePlayback(pcmBase64) {
    if (!this.playCtx || !this.gainNode) return;
    if (this.playCtx.state !== 'running') {
      this.playCtx.resume().catch(() => {});
    }
    const floatSamples = base64Pcm16ToFloat32(pcmBase64);
    if (floatSamples.length < 4) return;

    const audioBuffer = this.playCtx.createBuffer(1, floatSamples.length, 24000);
    audioBuffer.getChannelData(0).set(floatSamples);

    const source = this.playCtx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.gainNode);

    const now = this.playCtx.currentTime;
    if (this.nextPlayTime < now + 0.02) {
      this.nextPlayTime = now + 0.18;
    }

    const startAt = this.nextPlayTime;
    this.nextPlayTime += audioBuffer.duration;
    const remainingSec = Math.max(0, this.nextPlayTime - now);
    this.botSpeakingUntilMs = performance.now() + remainingSec * 1000;

    this.scheduledSources.add(source);
    this.emitState('speaking');

    source.onended = () => {
      this.scheduledSources.delete(source);
      if (
        this.scheduledSources.size === 0 &&
        !this.closed &&
        !this.closingDrain &&
        this.turnCompleteReceived &&
        this.currentState !== 'thinking'
      ) {
        this.emitState('listening');
      }
    };

    source.start(startAt);
  }

  /**
   * Immediately stops and clears all queued model audio buffers upon barge-in (`interrupted`).
   */
  flushPlayback() {
    for (const src of this.scheduledSources) {
      try {
        src.onended = null;
        src.stop(0);
        src.disconnect();
      } catch {}
    }
    this.scheduledSources.clear();
    if (this.playCtx) {
      this.nextPlayTime = this.playCtx.currentTime;
    }
    this.botSpeakingUntilMs = 0;
  }

  /**
   * Toggles Eavesdrop-Safe speaker muting (`gain = 0`) so scammers on a parallel call hear nothing.
   * @param {boolean} muted - Whether speaker output should be muted.
   */
  setSpeakerMute(muted) {
    this.speakerMute = Boolean(muted);
    if (this.gainNode && this.playCtx) {
      this.gainNode.gain.setValueAtTime(this.speakerMute ? 0 : 1, this.playCtx.currentTime);
    }
  }

  /**
   * Toggles Tap-to-Talk half-duplex mode for noisy rooms or laptop speakers.
   * @param {boolean} enabled - Whether Tap-to-Talk is enabled.
   */
  setTapToTalk(enabled) {
    this.tapToTalk = Boolean(enabled);
    this.pttPressed = false;
  }

  /**
   * Begins or ends a Tap-to-Talk push-to-talk press, sending `audio_stream_end` on release.
   * @param {boolean} pressed - True while button is held down.
   */
  setPttPressed(pressed) {
    const wasPressed = this.pttPressed;
    this.pttPressed = Boolean(pressed);
    if (this.pttPressed) {
      this.flushPlayback();
    } else if (wasPressed && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'audio_stream_end' }));
      this.emitState('thinking');
    }
  }

  /**
   * Sends a tapped cue card text into the active Live voice session so the assistant replies by voice.
   * @param {string} text - Cue card utterance.
   * @returns {boolean} True if dispatched on the open Live WebSocket.
   */
  sendCueCard(text) {
    if (this.closed || this.closingDrain || !this.serverReady || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.flushPlayback();
    this.ws.send(JSON.stringify({ type: 'cue_text', text }));
    this.emitState('thinking');
    return true;
  }

  /**
   * Stops microphone capture tracks and input AudioContext without cutting off queued speaker audio.
   */
  stopMicOnly() {
    this.serverReady = false;
    try {
      this.workletNode?.disconnect();
      this.micSource?.disconnect();
      this.silentSink?.disconnect();
    } catch {}
    if (this.micStream) {
      for (const track of this.micStream.getTracks()) {
        track.stop();
      }
      this.micStream = null;
    }
    this.micCtx?.close().catch(() => {});
    this.micCtx = null;
  }

  /**
   * Cleanly tears down microphone tracks, playback AudioContext, drain timers, and WebSocket connection.
   */
  stop() {
    if (this.closed) return;
    this.closed = true;
    this.closingDrain = false;
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
    this.stopMicOnly();
    this.flushPlayback();
    this.playCtx?.close().catch(() => {});
    this.playCtx = null;
    try {
      if (this.ws && this.ws.readyState <= WebSocket.OPEN) {
        this.ws.close(1000, 'Client closed');
      }
    } catch {}
    this.emitState('closed');
  }
}
