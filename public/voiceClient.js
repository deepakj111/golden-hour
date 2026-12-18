/**
 * @file public/voiceClient.js
 * @description Browser WebAudio + WebSocket client for Golden Hour's real-time voice safety
 * check. Handles 16 kHz PCM16 mic capture, 24 kHz jitter-buffered audio playback (~180 ms),
 * speaker-safe auto-ducking, instant `interrupted` buffer flushes, Tap-to-Talk half-duplex,
 * Eavesdrop-Safe speaker muting, and seamless fallback to text chat on the same caseId.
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
   * @param {{
   *   caseId: string,
   *   speakerMute?: boolean,
   *   tapToTalk?: boolean,
   *   onStateChange?: (state: 'connecting'|'listening'|'thinking'|'speaking'|'paused'|'closed') => void,
   *   onCaption?: (evt: { role: 'customer'|'assistant', text: string, finished: boolean }) => void,
   *   onCaseState?: (caseDoc: Record<string, any>) => void,
   *   onLatency?: (ms: number) => void,
   *   onFallbackToText?: (reason: string) => void,
   *   onMicDenied?: () => void
   * }} options - Voice client callbacks and initial toggles.
   */
  constructor(options) {
    this.caseId = options.caseId;
    this.speakerMute = Boolean(options.speakerMute);
    this.tapToTalk = Boolean(options.tapToTalk);
    this.pttPressed = false;
    this.allowBargeIn = false;

    this.onStateChange = options.onStateChange || (() => {});
    this.onCaption = options.onCaption || (() => {});
    this.onCaseState = options.onCaseState || (() => {});
    this.onLatency = options.onLatency || (() => {});
    this.onFallbackToText = options.onFallbackToText || (() => {});
    this.onMicDenied = options.onMicDenied || (() => {});

    this.ws = null;
    this.micStream = null;
    this.micCtx = null;
    this.playCtx = null;
    this.gainNode = null;
    this.workletNode = null;
    this.scheduledSources = new Set();
    this.nextPlayTime = 0;
    this.botSpeakingUntilMs = 0;
    this.closed = false;
  }

  /**
   * Starts the AudioContext, requests microphone access, and opens `/ws/voice`.
   * Must be invoked inside a user click gesture so browser autoplay policy permits audio.
   * @returns {Promise<boolean>} True if voice session started cleanly.
   */
  async start() {
    this.onStateChange('connecting');

    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.playCtx = new AudioCtx({ sampleRate: 24000 });
      await this.playCtx.resume();
      this.gainNode = this.playCtx.createGain();
      this.gainNode.gain.value = this.speakerMute ? 0 : 1;
      this.gainNode.connect(this.playCtx.destination);
    } catch {
      this.onFallbackToText('WebAudio unavailable in this browser — switched to text chat.');
      return false;
    }

    // Request microphone access (if denied, still allow silent cue-card / speaker mode or text fallback)
    try {
      this.micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1
        }
      });

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.micCtx = new AudioCtx();
      await this.micCtx.resume();
      await this.micCtx.audioWorklet.addModule('/audio-worklet.js');

      const src = this.micCtx.createMediaStreamSource(this.micStream);
      this.workletNode = new AudioWorkletNode(this.micCtx, 'pcm16-downsampler');
      this.workletNode.port.onmessage = (evt) => {
        this.handleMicChunk(evt.data);
      };
      src.connect(this.workletNode);
    } catch {
      this.onMicDenied();
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws/voice?caseId=${encodeURIComponent(this.caseId)}`;
    this.ws = new WebSocket(wsUrl);

    this.ws.onopen = () => {
      if (!this.closed) {
        this.onStateChange('listening');
      }
    };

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
      if (!this.closed) {
        this.onFallbackToText('Voice connection interrupted — continuing in text chat.');
        this.stop();
      }
    };

    this.ws.onclose = () => {
      if (!this.closed) {
        this.closed = true;
        this.onStateChange('closed');
      }
    };

    return true;
  }

  /**
   * Streams 16 kHz mic chunks to the server while respecting Tap-to-Talk and speaker auto-ducking.
   * @param {{ pcmBuffer: ArrayBuffer, rms: number }} chunk - AudioWorklet output message.
   */
  handleMicChunk({ pcmBuffer }) {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    if (this.tapToTalk && !this.pttPressed) {
      return;
    }

    // Speaker auto-ducking (+250 ms room-reverb tail) prevents laptop speaker self-interruption
    const nowMs = performance.now();
    if (!this.tapToTalk && !this.allowBargeIn && nowMs < this.botSpeakingUntilMs + 250) {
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
        this.onStateChange('listening');
        break;
      case 'interrupted':
        this.flushPlayback();
        this.onStateChange('listening');
        break;
      case 'tool_start':
        this.onStateChange('thinking');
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
          this.enqueuePlayback(msg.pcmBase64);
        }
        break;
      case 'voice_latency':
        if (Number.isFinite(msg.latencyMs)) {
          this.onLatency(msg.latencyMs);
        }
        break;
      case 'turn_complete':
        if (this.scheduledSources.size === 0) {
          this.onStateChange('listening');
        }
        break;
      case 'case_state':
        if (msg.caseDoc) {
          this.onCaseState(msg.caseDoc);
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
    const floatSamples = base64Pcm16ToFloat32(pcmBase64);
    if (floatSamples.length < 4) return;

    const audioBuffer = this.playCtx.createBuffer(1, floatSamples.length, 24000);
    audioBuffer.getChannelData(0).set(floatSamples);

    const source = this.playCtx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.gainNode);

    const now = this.playCtx.currentTime;
    if (this.nextPlayTime < now + 0.02) {
      // ~180 ms initial jitter cushion at start of utterance
      this.nextPlayTime = now + 0.18;
    }

    const startAt = this.nextPlayTime;
    this.nextPlayTime += audioBuffer.duration;
    const remainingSec = Math.max(0, this.nextPlayTime - now);
    this.botSpeakingUntilMs = performance.now() + remainingSec * 1000;

    this.scheduledSources.add(source);
    this.onStateChange('speaking');

    source.onended = () => {
      this.scheduledSources.delete(source);
      if (this.scheduledSources.size === 0 && !this.closed) {
        this.onStateChange('listening');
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
        src.stop(0);
        src.disconnect();
      } catch {
        // Ignore already-stopped buffer node
      }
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
      this.onStateChange('thinking');
    }
  }

  /**
   * Sends a tapped cue card text into the active Live voice session so the assistant replies by voice.
   * @param {string} text - Cue card utterance.
   */
  sendCueCard(text) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.flushPlayback();
    this.ws.send(JSON.stringify({ type: 'cue_text', text }));
    this.onStateChange('thinking');
  }

  /**
   * Cleanly tears down microphone tracks, AudioContexts, and WebSocket connection.
   */
  stop() {
    if (this.closed) return;
    this.closed = true;
    this.flushPlayback();

    try {
      this.workletNode?.disconnect();
    } catch {}
    if (this.micStream) {
      for (const track of this.micStream.getTracks()) {
        track.stop();
      }
      this.micStream = null;
    }
    this.micCtx?.close().catch(() => {});
    this.playCtx?.close().catch(() => {});
    try {
      if (this.ws && this.ws.readyState <= WebSocket.OPEN) {
        this.ws.close(1000, 'Client closed');
      }
    } catch {}
    this.onStateChange('closed');
  }
}
