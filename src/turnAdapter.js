/**
 * @file src/turnAdapter.js
 * @description HTTP text-chat driver on Vertex `gemini-3.8-flash` (`global`) that executes
 * `src/agentCore.js` with a bounded manual function-calling loop (`maxSteps = 6`).
 * Supports seamless mid-conversation continuation when a voice session switches to text.
 */

import { CONFIG } from './config.js';
import { selectSpokenLine } from './policy.js';
import {
  computeUsageCost,
  extractResponseText,
  generateFlashWithRegionalFallback
} from './genaiClients.js';
import {
  getCase,
  updateCaseTransactional,
  appendCaseEvent,
  HOLD_OR_TERMINAL_STATES
} from './store.js';
import {
  buildSystemInstruction,
  getFlashFunctionDeclarations,
  markConversationStarted,
  appendTranscriptTurn,
  recordCaseUsage,
  executeAgentTool
} from './agentCore.js';
import { sanitizePromptField } from './sanitize.js';
import { logGeminiCall, logEvent } from './logger.js';

const MAX_TOOL_STEPS = 6;

/**
 * Converts persisted case transcript entries into strictly alternating `@google/genai`
 * `Content[]` turns starting with `role: 'user'` (merging adjacent same-role utterances).
 * @param {Array<{ role: string, text: string }>} [transcript=[]] - Case transcript turns.
 * @returns {Array<{ role: 'user'|'model', parts: Array<{ text: string }> }>} Gemini content array.
 */
export function buildContentsFromTranscript(transcript = []) {
  const contents = [];
  for (const item of transcript) {
    const role = item.role === 'customer' ? 'user' : 'model';
    const text = String(item.text || '').trim();
    if (!text) continue;
    if (contents.length > 0 && contents[contents.length - 1].role === role) {
      contents[contents.length - 1].parts.push({ text });
    } else {
      contents.push({
        role,
        parts: [{ text }]
      });
    }
  }
  if (contents.length > 0 && contents[0].role === 'model') {
    contents.unshift({
      role: 'user',
      parts: [{ text: 'Start the pre-debit safety check with your opening greeting and first question.' }]
    });
  }
  return contents;
}

/**
 * Escalates a case fail-closed (`HOLD_AND_ESCALATE`) if the text model fails unrecoverably,
 * ensuring an infrastructure or API error can never release money.
 * @param {string} caseId - Case identifier.
 * @param {string} errorMessage - Diagnostic failure message.
 * @returns {Promise<{ reply: string, caseDoc: Record<string, any> }>} Safe fallback reply.
 */
async function failClosedEscalate(caseId, errorMessage) {
  const cur = await getCase(caseId);
  if (!cur) throw new Error(`Case not found: ${caseId}`);
  if (HOLD_OR_TERMINAL_STATES.has(cur.state)) {
    return { reply: cur.decision?.spokenLine || '', caseDoc: cur };
  }

  const spokenLine = selectSpokenLine('hold_human', {
    language: cur.customer?.language,
    honorific: cur.customer?.honorific,
    tpName: null
  });

  const updated = await updateCaseTransactional(caseId, (draft) => {
    draft.state = 'ESCALATED';
    draft.decision = {
      action: 'escalate',
      finalState: 'ESCALATED',
      by: 'rule',
      reason: 'Model service unavailable — held fail-closed for officer callback',
      spokenLine,
      decidedAt: new Date().toISOString()
    };
    draft.timings.decidedAtMs = Date.now();
    return draft;
  });

  await appendTranscriptTurn(caseId, 'assistant', spokenLine, { source: 'fail_closed' });
  await appendCaseEvent(caseId, 'FAIL_CLOSED_ESCALATION', { error: errorMessage });
  return { reply: spokenLine, caseDoc: (await getCase(caseId)) || updated };
}

/**
 * Runs up to `MAX_TOOL_STEPS` of Flash generation and deterministic tool execution.
 * Preserves co-tool explanation text and appends deterministic `spokenLine` upon decision.
 * @param {string} caseId - Case identifier.
 * @param {Array<Record<string, any>>} initialContents - Conversation contents array.
 * @param {{ scorerMock?: Function }} [opts={}] - Optional overrides for testing.
 * @returns {Promise<{ assistantText: string, latencyMs: number, caseDoc: Record<string, any> }>} Turn result.
 */
async function runFlashAgentLoop(caseId, initialContents, opts = {}) {
  const t0 = Date.now();
  const caseStart = await getCase(caseId);
  if (!caseStart) throw new Error(`Case not found: ${caseId}`);

  let systemInstruction = buildSystemInstruction(caseStart);
  if ((caseStart.signals?.length || 0) > 0 || (caseStart.purposeChecks?.length || 0) > 0) {
    const priorSigs = (caseStart.signals || []).map((s) => s.type).join(', ') || 'none';
    const lastPurpose = caseStart.purposeChecks?.[caseStart.purposeChecks.length - 1];
    const purposeNote = lastPurpose
      ? `${lastPurpose.result} (${lastPurpose.category || 'unclear'})`
      : 'not_checked_yet';
    systemInstruction += `\nPRIOR VERIFIED TOOL FACTS: recorded_signals=[${priorSigs}]; last_purpose_check=${purposeNote}. Do not repeat already-completed checks unless new facts emerge.`;
  }
  const tools = [{ functionDeclarations: getFlashFunctionDeclarations() }];
  const contents = [...initialContents];

  const finalTextParts = [];

  for (let step = 0; step < MAX_TOOL_STEPS; step++) {
    const stepT0 = Date.now();
    const { response, modelUsed, locationUsed } = await generateFlashWithRegionalFallback({
      contents,
      config: {
        systemInstruction,
        temperature: 0.4,
        thinkingConfig: { thinkingBudget: 0 },
        tools,
        automaticFunctionCalling: { disable: true }
      }
    });

    const stepLatency = Date.now() - stepT0;
    const usage = computeUsageCost(modelUsed, response.usageMetadata);
    await recordCaseUsage(caseId, usage);

    const functionCalls = response.functionCalls || [];
    logGeminiCall({
      component: 'turn_adapter',
      caseId,
      step,
      model: modelUsed,
      location: locationUsed,
      latencyMs: stepLatency,
      toolCallsCount: functionCalls.length,
      tokens: usage.totalTokens,
      costInr: usage.costInr
    });

    const stepText = extractResponseText(response);
    if (stepText) {
      finalTextParts.push(stepText);
    }

    const candidateContent = response.candidates?.[0]?.content;
    if (candidateContent) {
      contents.push(candidateContent);
    }

    if (functionCalls.length === 0) {
      break;
    }

    const responseParts = [];
    for (const call of functionCalls) {
      const toolOut = await executeAgentTool(caseId, call.name, call.args || {}, {
        awaitPostCallAudit: true,
        scorerMock: opts.scorerMock
      });
      responseParts.push({
        functionResponse: {
          id: call.id,
          name: call.name,
          response: toolOut
        }
      });
    }

    contents.push({
      role: 'user',
      parts: responseParts
    });

    const midCase = await getCase(caseId);
    if (midCase && HOLD_OR_TERMINAL_STATES.has(midCase.state)) {
      if (midCase.decision?.spokenLine) {
        const joinedSoFar = finalTextParts.join(' ');
        if (!joinedSoFar.includes(midCase.decision.spokenLine)) {
          finalTextParts.push(midCase.decision.spokenLine);
        }
      }
      break;
    }
  }

  let latestCase = await getCase(caseId);
  let assistantText = finalTextParts.join(' ').trim();

  if (
    latestCase?.decision?.spokenLine &&
    HOLD_OR_TERMINAL_STATES.has(latestCase.state) &&
    !assistantText.includes(latestCase.decision.spokenLine)
  ) {
    assistantText = assistantText
      ? `${assistantText} ${latestCase.decision.spokenLine}`
      : latestCase.decision.spokenLine;
  }

  if (!assistantText) {
    assistantText =
      latestCase?.customer?.language === 'en'
        ? 'Could you tell me in a few words what this transfer is for?'
        : 'Kripya chhote mein batayein yeh payment kis kaam ke liye hai?';
  }

  const totalLatencyMs = Date.now() - t0;
  latestCase = await appendTranscriptTurn(caseId, 'assistant', assistantText, {
    source: 'text',
    latencyMs: totalLatencyMs
  });

  return {
    assistantText,
    latencyMs: totalLatencyMs,
    caseDoc: latestCase
  };
}

/**
 * Starts Turn 1 of a text safety check (or returns the existing transcript if already started).
 * @param {string} caseId - Case identifier.
 * @param {{ scorerMock?: Function }} [opts={}] - Optional test overrides.
 * @returns {Promise<{ assistantText: string, latencyMs: number, caseDoc: Record<string, any> }>} Opening turn.
 */
export async function startTextConversation(caseId, opts = {}) {
  const caseDoc = await getCase(caseId);
  if (!caseDoc) throw new Error(`Case not found: ${caseId}`);

  if (caseDoc.transcript.length > 0) {
    const lastAssistant = [...caseDoc.transcript]
      .reverse()
      .find((t) => t.role === 'assistant');
    return {
      assistantText: lastAssistant?.text || '',
      latencyMs: 0,
      caseDoc
    };
  }

  if (caseDoc.state === 'RELEASED') {
    return {
      assistantText: caseDoc.decision?.reason || 'Transfer cleared.',
      latencyMs: 0,
      caseDoc
    };
  }

  await markConversationStarted(caseId);

  try {
    const seedContents = [
      {
        role: 'user',
        parts: [{ text: 'Start the pre-debit safety check with your opening greeting and first question.' }]
      }
    ];
    return await runFlashAgentLoop(caseId, seedContents, opts);
  } catch (err) {
    logEvent('ERROR', 'start_text_conversation_failed', {
      caseId,
      error: String(err?.message || err)
    });
    const fallback = await failClosedEscalate(caseId, String(err?.message || err));
    return { assistantText: fallback.reply, latencyMs: 0, caseDoc: fallback.caseDoc };
  }
}

/**
 * Processes a customer's typed or cue-card message and returns the assistant's next turn.
 * @param {string} caseId - Case identifier.
 * @param {string} userText - Customer message.
 * @param {{ scorerMock?: Function, rawInjectionSource?: string }} [opts={}] - Optional test/injection overrides.
 * @returns {Promise<{ assistantText: string, latencyMs: number, caseDoc: Record<string, any> }>} Turn response.
 */
export async function handleUserTextTurn(caseId, userText, opts = {}) {
  const current = await getCase(caseId);
  if (!current) throw new Error(`Case not found: ${caseId}`);

  if (HOLD_OR_TERMINAL_STATES.has(current.state)) {
    return {
      assistantText: current.decision?.spokenLine || 'This transfer check is already complete.',
      latencyMs: 0,
      caseDoc: current
    };
  }

  if (current.transcript.filter((t) => t.role === 'customer').length >= CONFIG.limits.maxTurnsPerCase) {
    const fallback = await failClosedEscalate(caseId, 'Max conversation turns reached');
    return { assistantText: fallback.reply, latencyMs: 0, caseDoc: fallback.caseDoc };
  }

  const cleanInput = sanitizePromptField(userText, CONFIG.limits.maxUserTextChars);
  if (!cleanInput) {
    return {
      assistantText: '',
      latencyMs: 0,
      caseDoc: current
    };
  }

  const afterUser = await appendTranscriptTurn(caseId, 'customer', cleanInput, {
    source: 'text',
    rawInjectionSource: opts.rawInjectionSource || userText
  });
  const contents = buildContentsFromTranscript(afterUser.transcript);

  try {
    return await runFlashAgentLoop(caseId, contents, opts);
  } catch (err) {
    logEvent('ERROR', 'user_text_turn_failed', {
      caseId,
      error: String(err?.message || err)
    });
    const fallback = await failClosedEscalate(caseId, String(err?.message || err));
    return { assistantText: fallback.reply, latencyMs: 0, caseDoc: fallback.caseDoc };
  }
}
