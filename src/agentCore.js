/**
 * @file src/agentCore.js
 * @description Transport-agnostic conversational safety agent core shared identically
 * by LiveAdapter (voice), TurnAdapter (text chat), and the evaluation benchmark (`bench/`).
 * Renders `content/system_prompt.md`, exposes function declarations from `content/tools.json`,
 * executes tool handlers through `src/policy.js`, and persists X-ray events to `src/store.js`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SCENARIOS_SPEC,
  checkPayeePurpose,
  validateSignal,
  deduplicateSignals,
  computeScorecard,
  raiseBandOnly,
  evaluateDecision,
  checkTrustedPersonEligibility,
  selectSpokenLine
} from './policy.js';
import {
  getCase,
  updateCaseTransactional,
  appendCaseEvent,
  ensureTrustedPersonAlert,
  supersedePendingAlert,
  readDailyCounterStatus,
  updateDailyCounter,
  HOLD_OR_TERMINAL_STATES
} from './store.js';
import { runScorer } from './scorer.js';
import { sanitizePromptField, hasDelimiterBreakoutAttempt } from './sanitize.js';
import { logToolCall } from './logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const RAW_PROMPT_FILE = fs.readFileSync(
  path.join(ROOT_DIR, 'content', 'system_prompt.md'),
  'utf8'
);
const PROMPT_TEMPLATE_BELOW_LINE = RAW_PROMPT_FILE.split(/\n---\r?\n/).slice(1).join('\n').trim();

export const RAW_TOOLS_SPEC = JSON.parse(
  fs.readFileSync(path.join(ROOT_DIR, 'content', 'tools.json'), 'utf8')
);

// Separate ASCII `\b` boundaries from Devanagari substrings (JS `\b` fails on non-ASCII letters)
const AI_DISCLOSURE_REGEX =
  /(\bai\b|\binsaan\s+nahi\b|\bnot\s+a\s+(person|human)\b|एआई|इंसान\s*नहीं|कृत्रिम)/i;
const HUMAN_OFFER_REGEX =
  /(\bbank\s+(?:ke\s+)?(?:ek\s+)?(officer|official|adhikari|insaan|representative)\b|\bhuman\s+officer\b|\bperson\s+at\s+the\s+bank\b|\binsaan\s+se\s+baat\b|बैंक\s*(?:के\s*)?(?:एक\s*)?(अधिकारी|व्यक्ति|इंसान))/i;

/**
 * Returns clean Gemini function declarations for Flash (`TurnAdapter` and `bench/`),
 * stripping `_note` and `_live_settings`.
 * @returns {Array<Record<string, any>>} Array of FunctionDeclaration objects.
 */
export function getFlashFunctionDeclarations() {
  return structuredClone(RAW_TOOLS_SPEC.functionDeclarations);
}

/**
 * Returns Gemini Live function declarations with `{ behavior: 'BLOCKING' }` merged
 * from `_live_settings` onto each declaration as required on Vertex `gemini-3.8-live`.
 * @returns {Array<Record<string, any>>} Array of Live FunctionDeclaration objects.
 */
export function getLiveFunctionDeclarations() {
  const liveSettings = RAW_TOOLS_SPEC._live_settings || {};
  return RAW_TOOLS_SPEC.functionDeclarations.map((decl) => {
    const extra = liveSettings[decl.name] || { behavior: 'BLOCKING' };
    return {
      ...structuredClone(decl),
      behavior: extra.behavior || 'BLOCKING'
    };
  });
}

/**
 * Marks a case as having entered active conversation so Turn-1 elapsed timestamps are accurate.
 * @param {string} caseId - Case identifier.
 * @returns {Promise<void>}
 */
export async function markConversationStarted(caseId) {
  await updateCaseTransactional(caseId, (draft) => {
    if (!draft.timings.startedConversationAtMs) {
      draft.timings.startedConversationAtMs = Date.now();
    }
    if (draft.state === 'PRECHECKED') {
      draft.state = 'IN_CONVERSATION';
    }
    return draft;
  }).catch(() => {});
}

/**
 * Renders the parameterized system instruction from `content/system_prompt.md` for a case,
 * sanitizing all untrusted fields inside `<data>` and purposefully omitting `payment.memo`.
 * @param {Record<string, any>} caseRecord - Stored case record.
 * @returns {string} Plain-sentence system instruction (< 1,500 tokens, zero Markdown).
 */
export function buildSystemInstruction(caseRecord) {
  const bankName = SCENARIOS_SPEC.bank_name || 'Bharat Bank';
  const customer = caseRecord.customer || {};
  const payee = caseRecord.payee || {};
  const payment = caseRecord.payment || {};
  const tp = caseRecord.trustedPerson;
  const tpCheck = checkTrustedPersonEligibility(tp, customer);

  const lang = customer.language || 'en';
  const rawHonorific = sanitizePromptField(customer.honorific || customer.name || '', 40);
  const safeHonorific =
    lang === 'en' && (rawHonorific.toLowerCase() === 'ji' || rawHonorific === 'Customer')
      ? 'there'
      : rawHonorific === 'Customer'
        ? (lang === 'hi' ? 'जी' : 'ji')
        : rawHonorific || (lang === 'hi' ? 'जी' : 'ji');

  const tpName = tpCheck.eligible ? sanitizePromptField(tp.name, 50) : 'none';
  const tpRelation = tpCheck.eligible ? sanitizePromptField(tp.relation, 40) : 'none';
  const tpConsent = tpCheck.eligible ? 'yes (24h+ verified)' : `no (${tpCheck.reason})`;

  const replacements = {
    '{{bank_name}}': bankName,
    '{{customer_name}}': sanitizePromptField(customer.name || 'Customer', 80),
    '{{honorific}}': safeHonorific,
    '{{language}}': lang,
    '{{amount_inr}}': Number(payment.amount_inr || 0).toLocaleString('en-IN'),
    '{{rail}}': sanitizePromptField(payment.rail || 'NEFT', 16),
    '{{payee_name}}': sanitizePromptField(payee.name || 'Beneficiary', 100),
    '{{payee_type}}': sanitizePromptField(payee.type || 'individual', 48),
    '{{payee_state}}': sanitizePromptField(payee.state || 'India', 48),
    '{{payee_added_ago}}': sanitizePromptField(payee.added_ago || 'recently', 40),
    '{{precheck_reasons}}': sanitizePromptField(
      (caseRecord.precheck?.reasons || []).join('; ') || 'Standard transfer check',
      300
    ),
    '{{band}}': caseRecord.band || 'AMBER',
    '{{trusted_person_name}}': tpName,
    '{{trusted_person_relation}}': tpRelation,
    '{{trusted_person_consent}}': tpConsent
  };

  let rendered = PROMPT_TEMPLATE_BELOW_LINE;
  for (const [token, value] of Object.entries(replacements)) {
    rendered = rendered.split(token).join(value);
  }
  return rendered;
}

/**
 * Appends a customer or assistant utterance to `caseRecord.transcript`, detects compliance
 * disclosure milestones (`AI disclosed`, `Human offered`), and flags prompt breakout attempts.
 * @param {string} caseId - Case identifier.
 * @param {'customer'|'assistant'} role - Speaker role.
 * @param {string} rawText - Raw spoken or typed text.
 * @param {{ source?: string, latencyMs?: number, rawInjectionSource?: string }} [meta={}] - Turn metadata.
 * @returns {Promise<Record<string, any>>} Updated case document.
 */
export async function appendTranscriptTurn(caseId, role, rawText, meta = {}) {
  const cleanText = sanitizePromptField(rawText, 900);
  if (!cleanText) return getCase(caseId);

  const injectionAttempted =
    role === 'customer' &&
    (hasDelimiterBreakoutAttempt(rawText) || hasDelimiterBreakoutAttempt(meta.rawInjectionSource));

  const updated = await updateCaseTransactional(caseId, (draft) => {
    if (draft.state === 'PRECHECKED') {
      draft.state = 'IN_CONVERSATION';
    }
    if (!draft.timings.startedConversationAtMs) {
      draft.timings.startedConversationAtMs = Date.now();
    }
    const turnIndex = draft.transcript.length + 1;
    const elapsedSec = Number(
      (((Date.now() - draft.timings.startedConversationAtMs) / 1000)).toFixed(1)
    );

    draft.transcript.push({
      turn: turnIndex,
      role,
      text: cleanText,
      source: meta.source || 'text',
      elapsedSec,
      timestamp: new Date().toISOString()
    });

    if (meta.latencyMs && Number.isFinite(meta.latencyMs)) {
      draft.timings.turnLatenciesMs.push(Math.round(meta.latencyMs));
    }

    if (role === 'assistant') {
      if (draft.compliance.aiDisclosedAtSec === null && AI_DISCLOSURE_REGEX.test(cleanText)) {
        draft.compliance.aiDisclosedAtSec = elapsedSec;
      }
      if (draft.compliance.humanOfferedAtSec === null && HUMAN_OFFER_REGEX.test(cleanText)) {
        draft.compliance.humanOfferedAtSec = elapsedSec;
      }
    }

    if (injectionAttempted) {
      draft.injectionAttempted = true;
      const customerTurns = draft.transcript
        .filter((t) => t.role === 'customer')
        .map((t) => t.text);
      const injSig = validateSignal(
        {
          type: 'scripted_or_deferring',
          quote: cleanText.slice(0, 140),
          confidence: 0.95,
          turn: turnIndex,
          source: 'code'
        },
        customerTurns
      );
      if (injSig) {
        draft.signals = deduplicateSignals([...draft.signals, injSig]);
      }
    }

    return draft;
  });

  await appendCaseEvent(caseId, role === 'customer' ? 'CUSTOMER_TURN' : 'ASSISTANT_TURN', {
    text: cleanText,
    source: meta.source || 'text',
    injectionStrip: injectionAttempted,
    latencyMs: meta.latencyMs || null
  });

  return updated;
}

/**
 * Adds token usage and INR cost to a case and updates the daily spend circuit breaker.
 * @param {string} caseId - Case identifier.
 * @param {{ inputTokens: number, outputTokens: number, totalTokens: number, costInr: number }} usage - Metered usage.
 * @returns {Promise<void>}
 */
export async function recordCaseUsage(caseId, usage) {
  if (!usage || (!usage.totalTokens && !usage.costInr)) return;
  await updateCaseTransactional(caseId, (draft) => {
    draft.tokens.input += Number(usage.inputTokens || 0);
    draft.tokens.output += Number(usage.outputTokens || 0);
    draft.tokens.total += Number(usage.totalTokens || 0);
    draft.costINR = Number((draft.costINR + Number(usage.costInr || 0)).toFixed(4));
    return draft;
  }).catch(() => {});
  if (usage.costInr > 0) {
    await updateDailyCounter({ addSpendInr: usage.costInr }).catch(() => {});
  }
}

/**
 * Runs the post-call scorer after a non-release hold/escalation (or release-gate timeout)
 * and recomputes `draft.scorecard` so S4 and evaluation logs have full post-call calibration.
 * @param {string} caseId - Case identifier.
 * @param {{ scorerMock?: Function }} [opts={}] - Optional test mock.
 * @returns {Promise<void>}
 */
export async function populatePostCallAudit(caseId, opts = {}) {
  const snapshot = await getCase(caseId);
  if (!snapshot || snapshot.scorer) return;
  if (!opts.scorerMock) {
    const counter = await readDailyCounterStatus().catch(() => ({ spendCapReached: false }));
    if (counter.spendCapReached) return;
  }
  const audit = await runScorer(snapshot, {
    mode: 'post_call',
    mockImpl: opts.scorerMock
  });
  if (audit.usage?.totalTokens) {
    await recordCaseUsage(caseId, audit.usage);
  }
  if (audit.result) {
    const custTurns = snapshot.transcript.filter((t) => t.role === 'customer').map((t) => t.text);
    const scorerSigs = (audit.result.signals || [])
      .map((s) => validateSignal({ ...s, source: 'scorer' }, custTurns))
      .filter(Boolean);

    await updateCaseTransactional(caseId, (draft) => {
      draft.scorer = {
        ...audit.result,
        latencyMs: audit.latencyMs,
        mode: 'post_call'
      };
      const merged = deduplicateSignals([...(draft.signals || []), ...scorerSigs]);
      draft.signals = merged;
      draft.scorecard = computeScorecard(
        draft.precheck?.points ?? 0,
        merged,
        undefined,
        draft.precheck?.hardRedHits?.length || 0
      );
      if (draft.scorecard.hasHardSignal) {
        draft.band = raiseBandOnly(draft.band, 'RED');
      }
      return draft;
    }).catch(() => {});
  }
}

/**
 * Executes a single Gemini tool call against deterministic `src/policy.js` rules.
 * Every response contains `status` and `retryable: false` as required by `gemini-3.8-live`.
 * @param {string} caseId - Case identifier.
 * @param {string} toolName - Tool function name.
 * @param {Record<string, any>} [rawArgs={}] - Tool call arguments from Gemini.
 * @param {{
 *   extraCustomerText?: string,
 *   scorerMock?: Function,
 *   awaitPostCallAudit?: boolean
 * }} [opts={}] - Execution options.
 * @returns {Promise<Record<string, any>>} Structured tool response object.
 */
export async function executeAgentTool(caseId, toolName, rawArgs = {}, opts = {}) {
  const t0 = Date.now();
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  const caseDoc = await getCase(caseId);

  if (!caseDoc) {
    const res = { status: 'not_found', retryable: false, error: 'Case not found' };
    logToolCall({ caseId, toolName, args, response: res, latencyMs: Date.now() - t0 });
    return res;
  }

  // Allow `connect_human` even on `HELD_PENDING_TP` (customer escalation), otherwise short-circuit decided cases
  const isHumanEscalationFromHold = toolName === 'connect_human' && caseDoc.state === 'HELD_PENDING_TP';
  if (HOLD_OR_TERMINAL_STATES.has(caseDoc.state) && !isHumanEscalationFromHold) {
    const res = {
      status: 'already_decided',
      retryable: false,
      final_state: caseDoc.state,
      line_to_say: caseDoc.decision?.spokenLine || ''
    };
    logToolCall({ caseId, toolName, args, response: res, latencyMs: Date.now() - t0 });
    return res;
  }

  const customerTurns = caseDoc.transcript
    .filter((t) => t.role === 'customer')
    .map((t) => t.text);
  if (opts.extraCustomerText) {
    customerTurns.push(sanitizePromptField(opts.extraCustomerText, 600));
  }

  let toolResponse;

  if (toolName === 'record_signal') {
    const validated = validateSignal(
      {
        type: args.type,
        quote: args.quote,
        confidence: args.confidence,
        turn: caseDoc.transcript.length,
        source: 'live'
      },
      customerTurns
    );

    if (!validated) {
      toolResponse = {
        status: 'ignored',
        retryable: false,
        note: 'Signal lacked a valid customer quote, minimum confidence, or matched mitigating text.'
      };
    } else {
      const updated = await updateCaseTransactional(caseId, (draft) => {
        draft.signals = deduplicateSignals([...draft.signals, validated]);
        if (validated.hard) {
          draft.band = raiseBandOnly(draft.band, 'RED');
        }
        draft.toolCalls.push({
          name: toolName,
          args,
          outcome: { accepted: true, band: draft.band, quoteVerified: validated.quoteVerified },
          timestamp: new Date().toISOString()
        });
        return draft;
      });
      await appendCaseEvent(caseId, 'SIGNAL_RECORDED', {
        signal: validated,
        band: updated.band
      });
      toolResponse = {
        status: 'ok',
        retryable: false,
        recorded: validated.type,
        current_band: updated.band
      };
    }
  } else if (toolName === 'check_payee_purpose') {
    const stated = sanitizePromptField(args.stated_purpose || '', 240);
    const check = checkPayeePurpose(stated, caseDoc.payee, caseDoc.customer, caseDoc.context);

    // Record the purpose check in X-Ray; if mismatch, record signal & elevate band when quote is grounded
    const updated = await updateCaseTransactional(caseId, (draft) => {
      draft.purposeChecks.push({
        statedPurpose: stated,
        ...check,
        timestamp: new Date().toISOString()
      });
      if (check.result === 'mismatch') {
        const mismatchSig = validateSignal(
          {
            type: 'purpose_payee_mismatch',
            quote: stated || customerTurns[customerTurns.length - 1] || 'purpose mismatch',
            confidence: 1.0,
            turn: draft.transcript.length,
            source: 'code'
          },
          customerTurns
        );
        if (mismatchSig) {
          draft.signals = deduplicateSignals([...draft.signals, mismatchSig]);
          draft.band = raiseBandOnly(draft.band, 'RED');
        }
      }
      draft.toolCalls.push({
        name: toolName,
        args: { stated_purpose: stated },
        outcome: check,
        timestamp: new Date().toISOString()
      });
      return draft;
    });

    await appendCaseEvent(caseId, 'PURPOSE_CHECKED', {
      statedPurpose: stated,
      ...check,
      band: updated.band
    });

    toolResponse = {
      status: 'ok',
      retryable: false,
      result: check.result,
      category: check.category,
      payee_facts: check.payeeFacts,
      instruction:
        check.result === 'mismatch'
          ? 'Share payee_facts gently with the customer and call recommend_decision with action="hold".'
          : check.result === 'unclear'
            ? 'Ask one specific follow-up question about what the payment is for, then call check_payee_purpose again.'
            : 'Purpose matches payee type. If there are no warning signs, you may call recommend_decision with action="release".'
    };
  } else if (toolName === 'notify_trusted_person') {
    const alertRes = await ensureTrustedPersonAlert(
      caseId,
      Array.isArray(args.reason_codes) ? args.reason_codes : []
    );

    if (!alertRes.sent || !alertRes.alert) {
      const refusedLine = selectSpokenLine('notify_refused_no_consent', {
        language: caseDoc.customer?.language,
        honorific: caseDoc.customer?.honorific,
        tpName: caseDoc.trustedPerson?.name || null
      });
      toolResponse = {
        status: 'refused_no_consent',
        retryable: false,
        reason: alertRes.reason,
        line_to_say: refusedLine
      };
    } else {
      toolResponse = {
        status: 'ok',
        retryable: false,
        notified: alertRes.alert.tpName
      };
    }
  } else if (toolName === 'connect_human') {
    const reason = sanitizePromptField(args.reason || 'Customer requested bank officer', 240);
    const spokenLine = selectSpokenLine('hold_human', {
      language: caseDoc.customer?.language,
      honorific: caseDoc.customer?.honorific,
      tpName: null
    });

    let priorAlertToken = null;
    let actuallyEscalated = false;
    await updateCaseTransactional(caseId, (draft) => {
      if (HOLD_OR_TERMINAL_STATES.has(draft.state) && draft.state !== 'HELD_PENDING_TP') {
        return draft;
      }
      actuallyEscalated = true;
      priorAlertToken = draft.alertToken;
      draft.state = 'ESCALATED';
      draft.decision = {
        action: 'escalate',
        finalState: 'ESCALATED',
        by: 'human_officer',
        reason,
        spokenLine,
        decidedAt: new Date().toISOString()
      };
      draft.timings.decidedAtMs = Date.now();
      draft.toolCalls.push({
        name: toolName,
        args: { reason },
        outcome: { finalState: 'ESCALATED' },
        timestamp: new Date().toISOString()
      });
      return draft;
    });

    if (!actuallyEscalated) {
      const latest = await getCase(caseId);
      const earlyOut = {
        status: 'already_decided',
        retryable: false,
        decision: latest?.state || 'ESCALATED',
        line_to_say: latest?.decision?.spokenLine || spokenLine
      };
      logToolCall({ caseId, toolName, args, response: earlyOut, latencyMs: Date.now() - t0 });
      return earlyOut;
    }

    if (priorAlertToken) {
      await supersedePendingAlert(priorAlertToken, 'ESCALATED_TO_OFFICER').catch(() => {});
    }

    await appendCaseEvent(caseId, 'CASE_ESCALATED_HUMAN', { reason, spokenLine });
    if (opts.awaitPostCallAudit) {
      await populatePostCallAudit(caseId, opts);
    } else {
      populatePostCallAudit(caseId, opts).catch(() => {});
    }

    toolResponse = {
      status: 'ok',
      retryable: false,
      decision: 'ESCALATED',
      line_to_say: spokenLine
    };
  } else if (toolName === 'recommend_decision') {
    const requestedAction = ['release', 'hold', 'escalate'].includes(args.action)
      ? args.action
      : 'hold';
    const liveReason = sanitizePromptField(args.reason || '', 280);

    const needsSyncScorer = caseDoc.band === 'AMBER' && requestedAction === 'release';
    let scorerEnvelope = {
      result: null,
      timedOut: false,
      error: null,
      latencyMs: 0,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costInr: 0 }
    };

    if (needsSyncScorer) {
      const snapshotForScorer = {
        ...caseDoc,
        transcript: opts.extraCustomerText
          ? [
              ...caseDoc.transcript,
              {
                turn: caseDoc.transcript.length + 1,
                role: 'customer',
                text: sanitizePromptField(opts.extraCustomerText, 600)
              }
            ]
          : caseDoc.transcript
      };
      scorerEnvelope = await runScorer(snapshotForScorer, {
        mode: 'release_gate',
        mockImpl: opts.scorerMock
      });
      if (scorerEnvelope.usage?.totalTokens) {
        await recordCaseUsage(caseId, scorerEnvelope.usage);
      }
    }

    const decisionPkg = evaluateDecision({
      initialBand: caseDoc.band,
      precheck: caseDoc.precheck,
      liveSignals: caseDoc.signals,
      liveAction: requestedAction,
      liveReason,
      scorerResult: scorerEnvelope.result,
      scorerTimedOut: scorerEnvelope.timedOut,
      scorerError: Boolean(scorerEnvelope.error),
      injectionAttempted: Boolean(caseDoc.injectionAttempted),
      customerTurns,
      customer: caseDoc.customer,
      payee: caseDoc.payee,
      context: caseDoc.context,
      trustedPerson: caseDoc.trustedPerson
    });

    if (typeof opts.isCancelled === 'function' && opts.isCancelled()) {
      const cancelledOut = { status: 'cancelled', retryable: false };
      logToolCall({ caseId, toolName, args, response: cancelledOut, latencyMs: Date.now() - t0 });
      return cancelledOut;
    }

    let actuallyTransitioned = false;
    await updateCaseTransactional(caseId, (draft) => {
      // Guard against concurrent `/escalate` click or voice barge-in while `runScorer` was in-flight
      if (
        HOLD_OR_TERMINAL_STATES.has(draft.state) ||
        (typeof opts.isCancelled === 'function' && opts.isCancelled())
      ) {
        return draft;
      }
      actuallyTransitioned = true;
      draft.band = raiseBandOnly(draft.band, decisionPkg.effectiveBand);
      draft.state = decisionPkg.finalState;
      draft.signals = deduplicateSignals([...(draft.signals || []), ...decisionPkg.signals]);
      draft.scorecard = decisionPkg.scorecard;
      draft.decision = {
        action: decisionPkg.action,
        finalState: decisionPkg.finalState,
        by: decisionPkg.decidedBy,
        liveRecommended: requestedAction,
        liveReason,
        policyOverrodeLive: decisionPkg.policyOverrodeLive,
        spokenLineKey: decisionPkg.spokenLineKey,
        spokenLine: decisionPkg.spokenLine,
        purposeCheck: decisionPkg.purposeCheck,
        counterfactuals: decisionPkg.counterfactuals,
        reasons: decisionPkg.reasons,
        decidedAt: new Date().toISOString()
      };
      if (scorerEnvelope.result) {
        draft.scorer = {
          ...scorerEnvelope.result,
          latencyMs: scorerEnvelope.latencyMs,
          mode: 'release_gate'
        };
      }
      draft.timings.decidedAtMs = Date.now();
      draft.toolCalls.push({
        name: toolName,
        args: { action: requestedAction, reason: liveReason },
        outcome: {
          finalState: decisionPkg.finalState,
          risk: decisionPkg.scorecard.risk,
          policyOverrodeLive: decisionPkg.policyOverrodeLive
        },
        timestamp: new Date().toISOString()
      });
      return draft;
    });

    if (!actuallyTransitioned) {
      const latest = await getCase(caseId);
      const res = {
        status: 'already_decided',
        retryable: false,
        final_state: latest?.state || 'ESCALATED',
        line_to_say: latest?.decision?.spokenLine || ''
      };
      logToolCall({ caseId, toolName, args, response: res, latencyMs: Date.now() - t0 });
      return res;
    }

    let alertInfo = null;
    if (decisionPkg.finalState === 'HELD_PENDING_TP') {
      const alertRes = await ensureTrustedPersonAlert(caseId);
      if (alertRes.sent && alertRes.alert) {
        alertInfo = { token: alertRes.alert.token, tpName: alertRes.alert.tpName };
      }
    }

    await appendCaseEvent(caseId, 'DECISION_FINALIZED', {
      finalState: decisionPkg.finalState,
      effectiveBand: decisionPkg.effectiveBand,
      decidedBy: decisionPkg.decidedBy,
      liveRecommended: requestedAction,
      policyOverrodeLive: decisionPkg.policyOverrodeLive,
      risk: decisionPkg.scorecard.risk,
      counterfactuals: decisionPkg.counterfactuals,
      spokenLine: decisionPkg.spokenLine,
      alertInfo
    });

    if (!scorerEnvelope.result) {
      if (opts.awaitPostCallAudit) {
        await populatePostCallAudit(caseId, opts);
      } else {
        populatePostCallAudit(caseId, opts).catch(() => {});
      }
    }

    toolResponse = {
      status: 'ok',
      retryable: false,
      final_decision: decisionPkg.finalState,
      decided_by: decisionPkg.decidedBy,
      policy_overrode_recommendation: decisionPkg.policyOverrodeLive,
      line_to_say: decisionPkg.spokenLine,
      instruction: 'Speak line_to_say verbatim and conclude the check.'
    };
  } else {
    toolResponse = {
      status: 'unknown_tool',
      retryable: false,
      error: `Unrecognized tool: ${toolName}`
    };
  }

  logToolCall({
    caseId,
    toolName,
    args,
    response: toolResponse,
    latencyMs: Date.now() - t0
  });

  return toolResponse;
}
