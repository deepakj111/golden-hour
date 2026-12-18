/**
 * @file src/liveAdapter.js
 * @description Server-owned bidirectional WebSocket proxy (`/ws/voice`) bridging browser
 * 16 kHz PCM16 audio to Vertex AI `gemini-3.8-live` in `asia-south1` (fallback `us-central1`).
 * Implements server-side mic gating during BLOCKING tool calls, inputTranscription drain
 * before `recommend_decision`, speech-end-to-first-audio latency telemetry, 4-minute session
 * caps, and seamless mid-case fallback to text chat on WebSocket errors.
 */

import { CONFIG } from './config.js';
import { getLiveClient, computeUsageCost } from './genaiClients.js';
import {
  getCase,
  appendCaseEvent,
  updateDailyCounter,
  TERMINAL_STATES
} from './store.js';
import {
  buildSystemInstruction,
  getLiveFunctionDeclarations,
  appendTranscriptTurn,
  recordCaseUsage,
  executeAgentTool
} from './agentCore.js';
import { sanitizePromptField } from './sanitize.js';
import { logGeminiCall, logEvent } from './logger.js';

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
 * Validates that the WebSocket upgrade Origin matches the serving host (when Origin is sent).
 * @param {import('node:http').IncomingMessage} req - HTTP upgrade request.
 * @returns {boolean} True when origin is same-host or local development.
 */
export function isAllowedWsOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    const hostHeader = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    if (!hostHeader) return true;
    return parsed.host === hostHeader || parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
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

  if (TERMINAL_STATES.has(caseDoc.state) || ['HELD_PENDING_TP', 'ESCALATED'].includes(caseDoc.state)) {
    sendJson(browserWs, {
      type: 'case_state',
      caseDoc
    });
    browserWs.close(1000, 'Case already decided');
    return;
  }

  const daily = await updateDailyCounter({ addVoiceSessions: 1 });
  if (daily.voiceDegraded) {
    sendJson(browserWs, {
      type: 'fallback_to_text',
      caseId,
      reason: 'Daily voice budget reached — switched seamlessly to text mode on the same case.'
    });
    browserWs.close(1000, 'Voice cap reached');
    return;
  }

  const lang = caseDoc.customer?.language || 'en';
  const languageCode = lang === 'en' ? 'en-IN' : 'hi-IN';
  const systemInstruction = buildSystemInstruction(caseDoc);
  const functionDeclarations = getLiveFunctionDeclarations();

  let liveSession = null;
  let activeLocation = CONFIG.models.liveLocation;
  let closed = false;
  let toolPending = false;
  const cancelledToolIds = new Set();

  // Streaming caption accumulators & speech latency tracking
  let pendingUserTranscript = '';
  let pendingAssistantTranscript = '';
  let userTranscriptFinishedWaiters = [];
  let lastAudioInputAtMs = null;
  let awaitingFirstAudioForTurn = false;

  const notifyUserTranscriptWaiters = () => {
    const waiters = userTranscriptFinishedWaiters;
    userTranscriptFinishedWaiters = [];
    for (const resolve of waiters) resolve();
  };

  const flushPendingUserTurn = async () => {
    const text = pendingUserTranscript.trim();
    pendingUserTranscript = '';
    notifyUserTranscriptWaiters();
    if (text) {
      const updated = await appendTranscriptTurn(caseId, 'customer', text, { source: 'voice' });
      sendJson(browserWs, { type: 'case_state', caseDoc: updated });
    }
  };

  const flushPendingAssistantTurn = async (turnLatencyMs = null) => {
    const text = pendingAssistantTranscript.trim();
    pendingAssistantTranscript = '';
    if (text) {
      const updated = await appendTranscriptTurn(caseId, 'assistant', text, {
        source: 'voice',
        latencyMs: turnLatencyMs
      });
      sendJson(browserWs, { type: 'case_state', caseDoc: updated });
    }
  };

  // Enforce 4-minute (`240 s`) maximum Live session duration & 20s keepalive ping
  const sessionTimer = setTimeout(async () => {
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

  const cleanupSession = () => {
    if (closed) return;
    closed = true;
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

  const handleUpstreamMessage = async (msg) => {
    if (closed || !msg) return;

    try {
      if (msg.usageMetadata) {
        const usage = computeUsageCost(CONFIG.models.live, msg.usageMetadata, { defaultAudio: true });
        if (usage.totalTokens > 0) {
          await recordCaseUsage(caseId, usage);
          logGeminiCall({
            component: 'live_adapter',
            caseId,
            model: CONFIG.models.live,
            location: activeLocation,
            tokens: usage.totalTokens,
            costInr: usage.costInr
          });
        }
      }

      if (msg.toolCallCancellation?.ids) {
        for (const id of msg.toolCallCancellation.ids) {
          cancelledToolIds.add(id);
        }
        toolPending = false;
      }

      const sc = msg.serverContent;
      if (sc) {
        // 1. Immediate interrupt handling: flush browser playback & partial assistant caption
        if (sc.interrupted === true) {
          pendingAssistantTranscript = '';
          awaitingFirstAudioForTurn = false;
          sendJson(browserWs, { type: 'interrupted' });
        }

        // 2. Input audio transcription (customer speech captions)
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
          await flushPendingUserTurn();
        }

        // 3. Output audio transcription (assistant speech captions)
        if (sc.outputTranscription?.text) {
          if (pendingUserTranscript.trim()) {
            await flushPendingUserTurn();
          }
          pendingAssistantTranscript += sc.outputTranscription.text;
          sendJson(browserWs, {
            type: 'caption',
            role: 'assistant',
            text: pendingAssistantTranscript.trim(),
            finished: Boolean(sc.outputTranscription.finished)
          });
        }

        // 4. Streamed 24 kHz PCM16 audio chunks
        if (sc.modelTurn?.parts) {
          for (const part of sc.modelTurn.parts) {
            const b64 = part.inlineData?.data;
            if (b64 && b64.length > 8) {
              let measuredLatency = null;
              if (awaitingFirstAudioForTurn && lastAudioInputAtMs) {
                measuredLatency = Date.now() - lastAudioInputAtMs;
                awaitingFirstAudioForTurn = false;
                sendJson(browserWs, {
                  type: 'voice_latency',
                  latencyMs: measuredLatency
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

        // 5. End turn strictly on `turnComplete` (never `generationComplete`)
        if (sc.turnComplete) {
          await flushPendingAssistantTurn();
          sendJson(browserWs, { type: 'turn_complete' });
          const refreshed = await getCase(caseId);
          if (refreshed) {
            sendJson(browserWs, { type: 'case_state', caseDoc: refreshed });
          }
        }
      }

      // 6. Blocking tool call execution through agentCore -> policy.js
      if (msg.toolCall?.functionCalls?.length) {
        toolPending = true;
        const calls = msg.toolCall.functionCalls;
        sendJson(browserWs, {
          type: 'tool_start',
          tools: calls.map((c) => c.name)
        });

        // Drain async inputTranscription before `recommend_decision` so scorer sees latest speech!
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
        if (bufferedExtra) {
          await flushPendingUserTurn();
        }

        const functionResponses = [];
        for (const call of calls) {
          if (cancelledToolIds.has(call.id)) continue;
          const out = await executeAgentTool(caseId, call.name, call.args || {}, {
            extraCustomerText: bufferedExtra
          });
          if (!cancelledToolIds.has(call.id)) {
            functionResponses.push({
              id: call.id,
              name: call.name,
              response: out
            });
          }
        }

        toolPending = false;
        const updatedCase = await getCase(caseId);
        if (updatedCase) {
          sendJson(browserWs, { type: 'case_state', caseDoc: updatedCase });
        }

        if (functionResponses.length > 0 && !closed && liveSession) {
          liveSession.sendToolResponse({ functionResponses });
        }
      }
    } catch (err) {
      toolPending = false;
      logEvent('ERROR', 'live_message_handler_error', {
        caseId,
        error: String(err?.message || err)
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
    contextWindowCompression: {
      triggerTokens: '24000',
      slidingWindow: { targetTokens: '12000' }
    }
  };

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
          const cur = await getCase(caseId).catch(() => null);
          const isDone =
            cur &&
            (TERMINAL_STATES.has(cur.state) || ['HELD_PENDING_TP', 'ESCALATED'].includes(cur.state));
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

  browserWs.on('message', async (raw, isBinary) => {
    if (closed || !liveSession) return;
    if (isBinary) return;

    const str = raw.toString('utf8');
    if (str.length > CONFIG.limits.maxWsPayloadBytes) {
      return;
    }

    let frame;
    try {
      frame = JSON.parse(str);
    } catch {
      return;
    }

    // Gate mic audio frames while a BLOCKING tool call is in-flight to prevent 1008 drops
    if (frame.type === 'audio' && typeof frame.pcmBase64 === 'string') {
      if (toolPending) return;
      lastAudioInputAtMs = Date.now();
      awaitingFirstAudioForTurn = true;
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
      if (toolPending) return;
      lastAudioInputAtMs = Date.now();
      awaitingFirstAudioForTurn = true;
      try {
        liveSession.sendRealtimeInput({ audioStreamEnd: true });
      } catch {
        // Ignore transient write
      }
    } else if (frame.type === 'cue_text' && typeof frame.text === 'string') {
      if (toolPending) return;
      const cleanCue = sanitizePromptField(frame.text, 500);
      if (!cleanCue) return;
      lastAudioInputAtMs = Date.now();
      awaitingFirstAudioForTurn = true;
      const updated = await appendTranscriptTurn(caseId, 'customer', cleanCue, { source: 'voice_cue' });
      sendJson(browserWs, { type: 'case_state', caseDoc: updated });
      try {
        liveSession.sendClientContent({
          turns: [{ role: 'user', parts: [{ text: cleanCue }] }],
          turnComplete: true
        });
      } catch {
        // Ignore transient write
      }
    }
  });

  browserWs.on('close', () => {
    cleanupSession();
  });

  browserWs.on('error', () => {
    cleanupSession();
  });
}
