/**
 * @file src/liveAdapter.js
 * @description Server-owned bidirectional WebSocket proxy (`/ws/voice`) bridging browser
 * 16 kHz PCM16 audio to Vertex AI `gemini-3.8-live` in `asia-south1` (fallback `us-central1`).
 * Implements serialized persistence queues, mic gating during BLOCKING tool calls,
 * inputTranscription draining before `recommend_decision`, RMS-gated speech latency telemetry,
 * automatic post-decision session teardown, and seamless mid-case fallback to text chat.
 */

import { CONFIG } from './config.js';
import { getLiveClient, computeUsageCost } from './genaiClients.js';
import {
  getCase,
  appendCaseEvent,
  readDailyCounterStatus,
  updateDailyCounter,
  HOLD_OR_TERMINAL_STATES
} from './store.js';
import {
  buildSystemInstruction,
  getLiveFunctionDeclarations,
  markConversationStarted,
  appendTranscriptTurn,
  recordCaseUsage,
  executeAgentTool
} from './agentCore.js';
import { sanitizePromptField } from './sanitize.js';
import { logGeminiCall, logEvent } from './logger.js';

const activeVoiceCaseLocks = new Set();

/**
 * Safely sends a JSON message over a client `ws` socket if still open.
 * @param {import('ws').WebSocket} ws - Browser WebSocket connection.
 * @param {Record<string, any>} payload - Serializable message.
 */
function sendJson(ws, payload) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

/**
 * Computes root-mean-square (RMS) amplitude of a base64 16-bit signed little-endian PCM frame
 * so silent mic chunks do not reset speech-end-to-first-audio latency timers.
 * @param {string} base64 - Base64 PCM16 audio frame.
 * @returns {number} Normalized RMS amplitude in [0, 1].
 */
function pcm16Base64Rms(base64) {
  const buf = Buffer.from(base64, 'base64');
  const sampleCount = Math.floor(buf.length / 2);
  if (sampleCount <= 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = buf.readInt16LE(i * 2) / 32768;
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / sampleCount);
}

/**
 * Validates that the WebSocket upgrade Origin matches the serving host Header.
 * @param {import('node:http').IncomingMessage} req - HTTP upgrade request.
 * @returns {boolean} True when origin is same-host or local test client.
 */
export function isAllowedWsOrigin(req) {
  const origin = req.headers.origin;
  const hostHeader = String(req.headers.host || '').trim();
  const isLocalHost = hostHeader.startsWith('localhost') || hostHeader.startsWith('127.0.0.1');
  if (!origin) {
    return isLocalHost;
  }
  try {
    const parsed = new URL(origin);
    if (!hostHeader) return false;
    if (parsed.host === hostHeader) return true;
    return isLocalHost && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

/**
 * Attaches a live voice session for `caseId` to an upgraded browser WebSocket.
 * Never exposes Google Cloud credentials to the browser.
 * @param {import('ws').WebSocket} browserWs - Upgraded client WebSocket.
 * @param {string} caseId - Target case ID.
 * @returns {Promise<void>}
 */
export async function handleVoiceWebSocket(browserWs, caseId) {
  const caseDoc = await getCase(caseId);
  if (!caseDoc) {
    sendJson(browserWs, { type: 'error', reason: 'case_not_found' });
    browserWs.close(1008, 'Case not found');
    return;
  }

  if (HOLD_OR_TERMINAL_STATES.has(caseDoc.state)) {
    sendJson(browserWs, { type: 'case_state', caseDoc });
    browserWs.close(1000, 'Case already decided');
    return;
  }

  if (activeVoiceCaseLocks.has(caseId)) {
    sendJson(browserWs, {
      type: 'fallback_to_text',
      caseId,
      reason: 'Another voice stream is already open on this transfer.'
    });
    browserWs.close(1008, 'Duplicate voice stream');
    return;
  }

  const preBudget = await readDailyCounterStatus();
  if (preBudget.voiceDegraded) {
    sendJson(browserWs, {
      type: 'fallback_to_text',
      caseId,
      reason: 'Daily voice budget reached — switched seamlessly to text mode on the same case.'
    });
    browserWs.close(1000, 'Voice cap reached');
    return;
  }

  activeVoiceCaseLocks.add(caseId);

  const lang = caseDoc.customer?.language || 'en';
  const languageCode = lang === 'en' ? 'en-IN' : 'hi-IN';
  const systemInstruction = buildSystemInstruction(caseDoc);
  const functionDeclarations = getLiveFunctionDeclarations();

  let liveSession = null;
  let activeLocation = CONFIG.models.liveLocation;
  let closed = false;
  let toolPending = false;
  let decisionFinalized = false;
  let assistantSpeaking = false;
  const cancelledToolIds = new Set();

  let pendingUserTranscript = '';
  let pendingAssistantTranscript = '';
  let userTranscriptFinishedWaiters = [];
  let lastSpeechInputAtMs = null;
  let awaitingFirstAudioForTurn = false;
  let pendingTurnLatencyMs = null;
  let serialQueue = Promise.resolve();

  /**
   * Enqueues an async persistence or tool task in FIFO order so Firestore updates never race.
   * @param {() => Promise<void>} taskFn - Async task function.
   */
  const enqueueSerial = (taskFn) => {
    serialQueue = serialQueue.then(taskFn).catch((err) => {
      logEvent('ERROR', 'live_serial_queue_error', {
        caseId,
        error: String(err?.message || err)
      });
    });
  };

  /**
   * Resolves all callers awaiting `inputTranscription.finished`.
   */
  const notifyUserTranscriptWaiters = () => {
    const waiters = userTranscriptFinishedWaiters;
    userTranscriptFinishedWaiters = [];
    for (const resolve of waiters) resolve();
  };

  /**
   * Persists a snapshotted customer speech string into the case audit trail.
   * @param {string} snapText - Customer utterance text.
   * @returns {Promise<void>}
   */
  const persistUserTurn = async (snapText) => {
    const text = String(snapText || '').trim();
    notifyUserTranscriptWaiters();
    if (text) {
      const updated = await appendTranscriptTurn(caseId, 'customer', text, { source: 'voice' });
      sendJson(browserWs, { type: 'case_state', caseDoc: updated });
    }
  };

  /**
   * Persists a snapshotted assistant speech string into the case audit trail.
   * @param {string} snapText - Assistant utterance text.
   * @param {number|null} [latencyMs=null] - Measured speech-end-to-first-audio latency.
   * @returns {Promise<void>}
   */
  const persistAssistantTurn = async (snapText, latencyMs = null) => {
    const text = String(snapText || '').trim();
    if (text) {
      const updated = await appendTranscriptTurn(caseId, 'assistant', text, {
        source: 'voice',
        latencyMs
      });
      sendJson(browserWs, { type: 'case_state', caseDoc: updated });
    }
  };

  /**
   * Cleans up timers, upstream Vertex Live session, and active case lock.
   */
  const cleanupSession = () => {
    if (closed) return;
    closed = true;
    activeVoiceCaseLocks.delete(caseId);
    clearTimeout(sessionTimer);
    clearInterval(pingInterval);
    notifyUserTranscriptWaiters();
    try {
      liveSession?.close();
    } catch {
      // Ignore already-closed upstream socket
    }
    try {
      if (browserWs.readyState === 1) browserWs.close(1000, 'Session ended');
    } catch {
      // Ignore close race
    }
  };

  const sessionTimer = setTimeout(() => {
    if (closed) return;
    sendJson(browserWs, {
      type: 'fallback_to_text',
      caseId,
      reason: '4-minute voice window ended — continuing in text mode.'
    });
    cleanupSession();
  }, CONFIG.limits.maxVoiceSessionSeconds * 1000);

  const pingInterval = setInterval(() => {
    if (browserWs.readyState === 1) {
      browserWs.ping();
    }
  }, 20000);

  // Register close/error handlers immediately so early disconnects during upstream handshake never leak locks
  browserWs.on('close', () => cleanupSession());
  browserWs.on('error', () => cleanupSession());

  /**
   * Handles incoming Vertex `LiveServerMessage` frames: processes wire-immediate audio,
   * captions, and interrupts synchronously, and enqueues Firestore/tool mutations in order.
   * @param {Record<string, any>} msg - Parsed LiveServerMessage.
   */
  const handleUpstreamMessage = (msg) => {
    if (closed || !msg) return;

    if (msg.toolCallCancellation?.ids) {
      for (const id of msg.toolCallCancellation.ids) {
        cancelledToolIds.add(id);
      }
      toolPending = false;
    }

    const sc = msg.serverContent;
    if (sc) {
      if (sc.interrupted === true) {
        const partialSpoken = pendingAssistantTranscript.trim();
        const capturedLat = pendingTurnLatencyMs;
        pendingAssistantTranscript = '';
        pendingTurnLatencyMs = null;
        awaitingFirstAudioForTurn = false;
        assistantSpeaking = false;
        if (partialSpoken) {
          enqueueSerial(() => persistAssistantTurn(partialSpoken, capturedLat));
        }
        sendJson(browserWs, { type: 'interrupted' });
      }

      if (sc.inputTranscription?.text) {
        pendingUserTranscript += sc.inputTranscription.text;
        sendJson(browserWs, {
          type: 'caption',
          role: 'customer',
          text: pendingUserTranscript.trim(),
          finished: Boolean(sc.inputTranscription.finished)
        });
      }
      if (sc.inputTranscription?.finished) {
        const snapUser = pendingUserTranscript.trim();
        pendingUserTranscript = '';
        notifyUserTranscriptWaiters();
        if (snapUser) {
          enqueueSerial(() => persistUserTurn(snapUser));
        }
      }

      if (sc.outputTranscription?.text) {
        if (pendingUserTranscript.trim()) {
          const snapUser = pendingUserTranscript.trim();
          pendingUserTranscript = '';
          enqueueSerial(() => persistUserTurn(snapUser));
        }
        pendingAssistantTranscript += sc.outputTranscription.text;
        sendJson(browserWs, {
          type: 'caption',
          role: 'assistant',
          text: pendingAssistantTranscript.trim(),
          finished: Boolean(sc.outputTranscription.finished)
        });
      }

      if (sc.modelTurn?.parts) {
        for (const part of sc.modelTurn.parts) {
          const b64 = part.inlineData?.data;
          if (b64 && b64.length > 8) {
            assistantSpeaking = true;
            if (awaitingFirstAudioForTurn && lastSpeechInputAtMs) {
              pendingTurnLatencyMs = Date.now() - lastSpeechInputAtMs;
              awaitingFirstAudioForTurn = false;
              sendJson(browserWs, {
                type: 'voice_latency',
                latencyMs: pendingTurnLatencyMs
              });
            }
            sendJson(browserWs, {
              type: 'audio',
              pcmBase64: b64,
              sampleRate: 24000
            });
          }
        }
      }

      if (sc.turnComplete) {
        assistantSpeaking = false;
        const snapAssistant = pendingAssistantTranscript.trim();
        pendingAssistantTranscript = '';
        const capturedLatency = pendingTurnLatencyMs;
        pendingTurnLatencyMs = null;
        enqueueSerial(async () => {
          if (snapAssistant) {
            await persistAssistantTurn(snapAssistant, capturedLatency);
          }
          sendJson(browserWs, { type: 'turn_complete' });
          const refreshed = await getCase(caseId);
          if (refreshed) {
            sendJson(browserWs, { type: 'case_state', caseDoc: refreshed });
          }
          if (decisionFinalized || (refreshed && HOLD_OR_TERMINAL_STATES.has(refreshed.state))) {
            sendJson(browserWs, { type: 'session_complete' });
            cleanupSession();
          }
        });
      }
    }

    if (msg.usageMetadata) {
      const usage = computeUsageCost(CONFIG.models.live, msg.usageMetadata, { defaultAudio: true });
      if (usage.totalTokens > 0) {
        enqueueSerial(async () => {
          await recordCaseUsage(caseId, usage);
          logGeminiCall({
            component: 'live_adapter',
            caseId,
            model: CONFIG.models.live,
            location: activeLocation,
            tokens: usage.totalTokens,
            costInr: usage.costInr
          });
        });
      }
    }

    if (msg.toolCall?.functionCalls?.length) {
      toolPending = true;
      const calls = msg.toolCall.functionCalls;
      sendJson(browserWs, {
        type: 'tool_start',
        tools: calls.map((c) => c.name)
      });

      enqueueSerial(async () => {
        try {
          if (
            calls.some((c) => c.name === 'recommend_decision') &&
            pendingUserTranscript.trim()
          ) {
            await Promise.race([
              new Promise((resolve) => userTranscriptFinishedWaiters.push(resolve)),
              new Promise((resolve) => setTimeout(resolve, CONFIG.limits.inputTranscriptDrainMs))
            ]);
          }
          const bufferedExtra = pendingUserTranscript.trim();
          pendingUserTranscript = '';
          if (bufferedExtra) {
            await persistUserTurn(bufferedExtra);
          }

          const functionResponses = [];
          for (const call of calls) {
            if (cancelledToolIds.has(call.id)) continue;
            const out = await executeAgentTool(caseId, call.name, call.args || {}, {
              extraCustomerText: bufferedExtra,
              awaitPostCallAudit: true,
              isCancelled: () => cancelledToolIds.has(call.id)
            });
            if (!cancelledToolIds.has(call.id)) {
              functionResponses.push({
                id: call.id,
                name: call.name,
                response: out
              });
            }
          }

          const updatedCase = await getCase(caseId);
          if (updatedCase) {
            if (HOLD_OR_TERMINAL_STATES.has(updatedCase.state)) {
              decisionFinalized = true;
            }
            sendJson(browserWs, { type: 'case_state', caseDoc: updatedCase });
          }

          toolPending = false;
          if (functionResponses.length > 0 && !closed && liveSession) {
            liveSession.sendToolResponse({ functionResponses });
          }
        } catch (toolErr) {
          toolPending = false;
          logEvent('ERROR', 'live_tool_execution_error', {
            caseId,
            error: String(toolErr?.message || toolErr)
          });
        }
      });
    }
  };

  const connectConfig = {
    responseModalities: ['AUDIO'],
    temperature: CONFIG.models.liveTemperature,
    speechConfig: {
      languageCode,
      voiceConfig: {
        prebuiltVoiceConfig: {
          voiceName: CONFIG.models.voiceName
        }
      }
    },
    systemInstruction,
    tools: [{ functionDeclarations }],
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    realtimeInputConfig: {
      turnCoverage: 'TURN_INCLUDES_ONLY_ACTIVITY'
    },
    sessionResumption: {
      transparent: true
    },
    contextWindowCompression: {
      triggerTokens: '24000',
      slidingWindow: { targetTokens: '12000' }
    }
  };

  /**
   * Opens a regional Vertex Live session with callbacks wired to `handleUpstreamMessage`.
   * @param {string} loc - Vertex regional location ('asia-south1' or 'us-central1').
   * @returns {Promise<any>} Connected Live Session instance.
   */
  const openUpstream = async (loc) => {
    const client = getLiveClient(loc);
    return client.live.connect({
      model: CONFIG.models.live,
      config: connectConfig,
      callbacks: {
        onopen: () => {
          logEvent('INFO', 'live_session_opened', { caseId, location: loc, model: CONFIG.models.live });
        },
        onmessage: (m) => {
          handleUpstreamMessage(m);
        },
        onerror: (errEvt) => {
          logEvent('WARNING', 'live_session_error', {
            caseId,
            location: loc,
            error: String(errEvt?.message || errEvt?.error || 'Live socket error')
          });
        },
        onclose: async (closeEvt) => {
          if (closed) return;
          await serialQueue.catch(() => {});
          if (closed) return;
          const cur = await getCase(caseId).catch(() => null);
          const isDone = cur && HOLD_OR_TERMINAL_STATES.has(cur.state);
          if (!isDone) {
            sendJson(browserWs, {
              type: 'fallback_to_text',
              caseId,
              reason: `Voice stream closed (${closeEvt?.code || 1006}) — continuing seamlessly in text chat.`
            });
          }
          cleanupSession();
        }
      }
    });
  };

  try {
    liveSession = await openUpstream(CONFIG.models.liveLocation);
  } catch (primaryErr) {
    logEvent('WARNING', 'live_primary_region_failed_trying_fallback', {
      caseId,
      primary: CONFIG.models.liveLocation,
      fallback: CONFIG.models.liveFallbackLocation,
      error: String(primaryErr?.message || primaryErr)
    });
    try {
      activeLocation = CONFIG.models.liveFallbackLocation;
      liveSession = await openUpstream(activeLocation);
    } catch (fallbackErr) {
      logEvent('ERROR', 'live_both_regions_failed', {
        caseId,
        error: String(fallbackErr?.message || fallbackErr)
      });
      sendJson(browserWs, {
        type: 'fallback_to_text',
        caseId,
        reason: 'Live voice temporarily unavailable — switched automatically to text mode.'
      });
      cleanupSession();
      return;
    }
  }

  if (closed || browserWs.readyState !== 1) {
    cleanupSession();
    return;
  }

  await updateDailyCounter({ addVoiceSessions: 1 }).catch(() => {});
  await markConversationStarted(caseId);
  await appendCaseEvent(caseId, 'VOICE_SESSION_CONNECTED', {
    location: activeLocation,
    model: CONFIG.models.live
  });
  sendJson(browserWs, {
    type: 'ready',
    caseId,
    location: activeLocation,
    model: CONFIG.models.live
  });

  // Deterministic Turn-1 kickoff via `sendClientContent` so `outputTranscription` is never dropped
  try {
    const freshCase = await getCase(caseId);
    lastSpeechInputAtMs = Date.now();
    awaitingFirstAudioForTurn = true;
    if (!freshCase || freshCase.transcript.length === 0) {
      liveSession.sendClientContent({
        turns: [
          {
            role: 'user',
            parts: [{ text: 'Start the safety check now with your opening greeting and first question.' }]
          }
        ],
        turnComplete: true
      });
    } else {
      const recentSummary = freshCase.transcript
        .slice(-6)
        .map((t) => `${t.role}: ${t.text}`)
        .join('\n');
      liveSession.sendClientContent({
        turns: [
          {
            role: 'user',
            parts: [
              {
                text: `The conversation so far was:\n${recentSummary}\nContinue gently from here with one short question.`
              }
            ]
          }
        ],
        turnComplete: true
      });
    }
  } catch (kickoffErr) {
    logEvent('WARNING', 'live_kickoff_failed', { caseId, error: String(kickoffErr?.message || kickoffErr) });
  }

  browserWs.on('message', (raw, isBinary) => {
    if (closed || !liveSession || isBinary || decisionFinalized) return;

    const str = raw.toString('utf8');
    if (str.length > CONFIG.limits.maxWsPayloadBytes) return;

    let frame;
    try {
      frame = JSON.parse(str);
    } catch {
      return;
    }

    if (frame.type === 'audio' && typeof frame.pcmBase64 === 'string') {
      if (toolPending) return;
      if (pcm16Base64Rms(frame.pcmBase64) >= 0.015) {
        lastSpeechInputAtMs = Date.now();
        if (!assistantSpeaking) {
          awaitingFirstAudioForTurn = true;
        }
      }
      try {
        liveSession.sendRealtimeInput({
          audio: {
            data: frame.pcmBase64,
            mimeType: 'audio/pcm;rate=16000'
          }
        });
      } catch {
        // Ignore transient write after upstream close
      }
    } else if (frame.type === 'audio_stream_end') {
      lastSpeechInputAtMs = Date.now();
      awaitingFirstAudioForTurn = true;
      try {
        liveSession.sendRealtimeInput({ audioStreamEnd: true });
      } catch {}
    } else if (frame.type === 'cue_text' && typeof frame.text === 'string') {
      const cleanCue = sanitizePromptField(frame.text, 500);
      if (!cleanCue) return;
      lastSpeechInputAtMs = Date.now();
      awaitingFirstAudioForTurn = true;
      enqueueSerial(async () => {
        const updated = await appendTranscriptTurn(caseId, 'customer', cleanCue, {
          source: 'voice_cue',
          rawInjectionSource: frame.text
        });
        sendJson(browserWs, { type: 'case_state', caseDoc: updated });
        try {
          liveSession?.sendClientContent({
            turns: [{ role: 'user', parts: [{ text: cleanCue }] }],
            turnComplete: true
          });
        } catch {}
      });
    }
  });
}
