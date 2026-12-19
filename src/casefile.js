/**
 * @file src/casefile.js
 * @description Generates bank-grade auditable case narratives on Vertex `gemini-4-hydrogen`
 * using a dual-plane failover architecture:
 *   1. Vertex Interactions API (`interactions.create`, ZDR `store: false`, `thinking_level: 'low'`,
 *      `{ maxRetries: 0, timeout }`)
 *   2. Unary `gemini-4-hydrogen` `models.generateContent` (`thinkingConfig: { thinkingLevel: 'LOW' }`)
 *      when stateful `/interactions` hits preview DSQ 429s — keeping S4 genuinely on Gemini 4
 *   3. Regional Flash fallback (`gemini-3.8-flash` -> `asia-south1` `gemini-3.5-flash-lite`)
 * Plus verified RBI Nov/Dec 2026 + DPDP Rules 2025 traces and gated 1930/Chakshu packs.
 */

import { CONFIG } from './config.js';
import {
  getGlobalClient,
  getGenAIClient,
  computeUsageCost,
  extractResponseText,
  generateFlashWithRegionalFallback
} from './genaiClients.js';
import {
  getCase,
  updateCaseTransactional,
  readDailyCounterStatus,
  HOLD_OR_TERMINAL_STATES
} from './store.js';
import { recordCaseUsage } from './agentCore.js';
import { sanitizePromptField } from './sanitize.js';
import { logGeminiCall, logEvent } from './logger.js';

const CASE_NARRATIVE_SYSTEM = [
  'Write a bank fraud-operations case note from the JSON case record. Neutral and factual. Use the record only; do not add facts.',
  'Structure:',
  '1. Summary (2 sentences)',
  '2. Timeline (time · event)',
  '3. Evidence (signal -> quote -> turn)',
  '4. Decision and who decided (rule / AI recommendation / trusted person / officer)',
  '5. Customer-care notes (tone, distress, whether a human was offered)',
  '6. Recommended next steps (e.g. no action if cleared; or I4C Suspect Registry, DoT Chakshu, RBI Stop Switch, follow-up call, and 1930 report if earlier funds moved)',
  'Keep strictly under 230 words. Never include account balance, FD principal details, or any data beyond the supplied JSON record.'
].join('\n');

const CLEARED_STATES = new Set(['RELEASED', 'RELEASED_BY_TP', 'RELEASED_BY_HUMAN']);
const PENDING_CONVO_STATES = new Set(['CREATED', 'PRECHECKED', 'IN_CONVERSATION']);

/**
 * Formats a nullable disclosure timestamp cleanly (`"1.8s"` vs `"pre-check / N/A"`).
 * @param {number|null|undefined} sec - Disclosure elapsed seconds.
 * @param {string} state - Current case state.
 * @returns {string} Human-readable disclosure label.
 */
function formatDisclosureSec(sec, state) {
  if (sec !== null && sec !== undefined && Number.isFinite(Number(sec))) {
    return `${sec}s`;
  }
  return state === 'RELEASED' ? 'pre-check / N/A' : 'on pause card';
}

/**
 * Builds a deterministic, factual fallback case narrative if Vertex text endpoints are unavailable
 * or the case is still mid-conversation.
 * @param {Record<string, any>} caseDoc - Case document.
 * @returns {string} Structured plain-text case summary.
 */
export function buildDeterministicNarrative(caseDoc) {
  const amt = Number(caseDoc.payment?.amount_inr || 0).toLocaleString('en-IN');
  const payee = `${caseDoc.payee?.name || 'Beneficiary'} (${caseDoc.payee?.type || 'entity'}, ${caseDoc.payee?.city || ''})`;
  const state = caseDoc.state;
  const isPending = PENDING_CONVO_STATES.has(state);
  const by =
    caseDoc.decision?.by ||
    (HOLD_OR_TERMINAL_STATES.has(state) ? 'rule' : 'pending (check in progress)');
  const sigLines =
    (caseDoc.signals || [])
      .map((s) => `- ${s.type} (conf ${s.confidence}, turn ${s.turn ?? '?'}): "${s.quote}"`)
      .join('\n') || '- None recorded yet.';

  const isCleared = CLEARED_STATES.has(state);
  return [
    `**1. Summary:** Pre-debit safety check on a ₹${amt} ${caseDoc.payment?.rail || 'NEFT'} transfer to ${payee} (initial band: ${caseDoc.initialBand}, current band: ${caseDoc.band}). Status: ${state}.`,
    `**2. Timeline:** Created ${caseDoc.createdAt} · AI disclosed (${formatDisclosureSec(caseDoc.compliance?.aiDisclosedAtSec, state)}) · ${isPending ? 'Conversation active' : `Finalized (${state}) via ${by}`}.`,
    `**3. Evidence:**\n${sigLines}`,
    `**4. Decision:** ${isPending ? 'Pending completion of conversational safety check.' : `${state}, decided by ${by}.`} ${caseDoc.decision?.policyOverrodeLive ? 'Policy overrode live release recommendation.' : ''}`.trim(),
    `**5. Customer-care notes:** Language=${caseDoc.customer?.language || 'en'}; human officer option disclosed (${formatDisclosureSec(caseDoc.compliance?.humanOfferedAtSec, state)}).`,
    `**6. Recommended next steps:** ${isCleared ? 'No further action; genuine transfer cleared.' : isPending ? 'Complete pre-debit check before releasing or escalating.' : 'Maintain shadow hold, verify customer off-call welfare, and submit beneficiary A/C + IFSC to I4C Suspect Registry / scammer caller number to DoT Chakshu if coercion is confirmed.'}`
  ].join('\n\n');
}

/**
 * Attempts a single-shot `interactions.create` call on `gemini-4-hydrogen` with Speakeasy's
 * native `AbortSignal` timeout (`{ maxRetries: 0, timeout }`) so timed-out sockets abort cleanly.
 * @param {string} location - Vertex location ('global' or 'us').
 * @param {string} inputPayload - Sanitized `<data>` JSON prompt.
 * @param {number} timeoutMs - Hard timeout in milliseconds.
 * @returns {Promise<any>} Interaction response.
 */
async function tryHydrogenInteractionOnce(location, inputPayload, timeoutMs) {
  const client =
    location === CONFIG.models.vertexLocation ? getGlobalClient() : getGenAIClient(location);
  let timerId = null;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => reject(new Error('HYDROGEN_INTERACTION_TIMEOUT')), timeoutMs);
  });
  try {
    const res = await Promise.race([
      client.interactions.create(
        {
          model: CONFIG.models.caseNarrative,
          system_instruction: CASE_NARRATIVE_SYSTEM,
          input: inputPayload,
          store: false,
          generation_config: { thinking_level: 'low' }
        },
        { maxRetries: 0, timeout: timeoutMs }
      ),
      timeoutPromise
    ]);
    clearTimeout(timerId);
    return res;
  } catch (err) {
    clearTimeout(timerId);
    throw err;
  }
}

/**
 * Attempts unary `models.generateContent` on `gemini-4-hydrogen` (`thinkingLevel: 'LOW'`),
 * bypassing stateful `/interactions` DSQ throttles while keeping S4 genuinely on Gemini 4.
 * @param {string} location - Vertex location ('global' or 'us').
 * @param {string} inputPayload - Sanitized `<data>` JSON prompt.
 * @param {number} timeoutMs - Hard timeout in milliseconds.
 * @returns {Promise<any>} GenerateContentResponse.
 */
async function tryHydrogenUnaryOnce(location, inputPayload, timeoutMs) {
  const client =
    location === CONFIG.models.vertexLocation ? getGlobalClient() : getGenAIClient(location);
  let timerId = null;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => reject(new Error('HYDROGEN_UNARY_TIMEOUT')), timeoutMs);
  });
  try {
    const res = await Promise.race([
      client.models.generateContent({
        model: CONFIG.models.caseNarrative,
        contents: inputPayload,
        config: {
          systemInstruction: CASE_NARRATIVE_SYSTEM,
          temperature: 0.2,
          thinkingConfig: { thinkingLevel: 'LOW' },
          httpOptions: { timeout: timeoutMs }
        }
      }),
      timeoutPromise
    ]);
    clearTimeout(timerId);
    return res;
  } catch (err) {
    clearTimeout(timerId);
    throw err;
  }
}

/**
 * Generates and caches the `<250`-word neutral fraud-ops narrative using `gemini-4-hydrogen`
 * (Interactions API -> unary `gemini-4-hydrogen` -> regional Flash fallback), keyed on `forState`
 * so mid-conversation previews or subsequent TP decisions never serve stale summaries.
 * @param {string} caseId - Case identifier.
 * @returns {Promise<{ narrative: string, generatedBy: string, latencyMs: number }>} Narrative result.
 */
export async function generateCaseNarrative(caseId) {
  const caseDoc = await getCase(caseId);
  if (!caseDoc) throw new Error(`Case not found: ${caseId}`);

  // If case is still undecided (`IN_CONVERSATION`), return provisional summary without caching
  if (PENDING_CONVO_STATES.has(caseDoc.state)) {
    return {
      narrative: buildDeterministicNarrative(caseDoc),
      generatedBy: 'provisional (safety check in progress)',
      latencyMs: 0
    };
  }

  if (caseDoc.narrative?.text && caseDoc.narrative.forState === caseDoc.state) {
    return {
      narrative: caseDoc.narrative.text,
      generatedBy: caseDoc.narrative.generatedBy,
      latencyMs: caseDoc.narrative.latencyMs || 0
    };
  }

  const counter = await readDailyCounterStatus().catch(() => ({ spendCapReached: false }));
  if (counter.spendCapReached) {
    const fallbackText = buildDeterministicNarrative(caseDoc);
    return {
      narrative: fallbackText,
      generatedBy: 'deterministic-spend-shield',
      latencyMs: 0
    };
  }

  const safeRecord = {
    caseId: caseDoc.id,
    createdAt: caseDoc.createdAt,
    customer: {
      honorific: sanitizePromptField(caseDoc.customer?.honorific || '', 40),
      language: caseDoc.customer?.language
    },
    payment: {
      amount_inr: caseDoc.payment?.amount_inr,
      rail: caseDoc.payment?.rail
    },
    payee: {
      name: sanitizePromptField(caseDoc.payee?.name || '', 100),
      type: caseDoc.payee?.type,
      city: caseDoc.payee?.city,
      state: caseDoc.payee?.state,
      added_ago: caseDoc.payee?.added_ago
    },
    initialBand: caseDoc.initialBand,
    finalBand: caseDoc.band,
    finalState: caseDoc.state,
    precheckReasons: (caseDoc.precheck?.reasons || []).filter((r) => !/FD closed/i.test(r)),
    signals: (caseDoc.signals || []).map((s) => ({
      type: s.type,
      quote: sanitizePromptField(s.quote, 200),
      turn: s.turn,
      confidence: s.confidence,
      quoteVerified: s.quoteVerified
    })),
    scorecardRisk: caseDoc.scorecard?.risk ?? null,
    decision: caseDoc.decision,
    compliance: caseDoc.compliance,
    scorerToneIssues: caseDoc.scorer?.tone_issues_by_assistant || []
  };

  const inputPayload = `<data>\n${JSON.stringify(safeRecord, null, 2)}\n</data>`;
  const targetState = caseDoc.state;

  // Tier 1: Gemini 4 Interactions API (`global`, ZDR `store: false`, `thinking_level: 'low'`)
  try {
    const attemptT0 = Date.now();
    const interaction = await tryHydrogenInteractionOnce(
      CONFIG.models.vertexLocation,
      inputPayload,
      CONFIG.limits.hydrogenTimeoutMs
    );
    const text = String(interaction.output_text || '').trim();
    if (!text) throw new Error('Empty Hydrogen interaction output');

    const latencyMs = Date.now() - attemptT0;
    const usage = computeUsageCost(CONFIG.models.caseNarrative, interaction.usage);
    if (usage.totalTokens > 0) {
      await recordCaseUsage(caseId, usage);
    }

    logGeminiCall({
      component: 'casefile_narrative_interactions',
      caseId,
      model: CONFIG.models.caseNarrative,
      location: CONFIG.models.vertexLocation,
      latencyMs,
      tokens: usage.totalTokens,
      costInr: usage.costInr
    });

    await updateCaseTransactional(caseId, (draft) => {
      draft.narrative = {
        text,
        forState: targetState,
        generatedBy: `${CONFIG.models.caseNarrative} (Interactions API · ZDR)`,
        location: CONFIG.models.vertexLocation,
        latencyMs,
        generatedAt: new Date().toISOString()
      };
      draft.modelVersions.narrativeUsed = CONFIG.models.caseNarrative;
      return draft;
    });

    return {
      narrative: text,
      generatedBy: `${CONFIG.models.caseNarrative} (Interactions API · ZDR)`,
      latencyMs
    };
  } catch (intErr) {
    logEvent('WARNING', 'casefile_hydrogen_interactions_skipped', {
      caseId,
      location: CONFIG.models.vertexLocation,
      error: String(intErr?.message || intErr)
    });
  }

  // Tier 2: Unary `gemini-4-hydrogen` `models.generateContent` (`global` -> `'us'`, `thinkingLevel: 'LOW'`)
  for (const loc of [CONFIG.models.vertexLocation, CONFIG.models.caseNarrativeFallbackLocation]) {
    try {
      const attemptT0 = Date.now();
      const unaryResp = await tryHydrogenUnaryOnce(
        loc,
        inputPayload,
        CONFIG.limits.hydrogenTimeoutMs
      );
      const text = extractResponseText(unaryResp);
      if (!text) throw new Error('Empty Hydrogen unary output');

      const latencyMs = Date.now() - attemptT0;
      const usage = computeUsageCost(CONFIG.models.caseNarrative, unaryResp.usageMetadata);
      if (usage.totalTokens > 0) {
        await recordCaseUsage(caseId, usage);
      }

      logGeminiCall({
        component: 'casefile_narrative_unary',
        caseId,
        model: CONFIG.models.caseNarrative,
        location: loc,
        latencyMs,
        tokens: usage.totalTokens,
        costInr: usage.costInr
      });

      await updateCaseTransactional(caseId, (draft) => {
        draft.narrative = {
          text,
          forState: targetState,
          generatedBy: CONFIG.models.caseNarrative,
          location: loc,
          latencyMs,
          generatedAt: new Date().toISOString()
        };
        draft.modelVersions.narrativeUsed = CONFIG.models.caseNarrative;
        return draft;
      });

      return { narrative: text, generatedBy: CONFIG.models.caseNarrative, latencyMs };
    } catch (uErr) {
      logEvent('WARNING', 'casefile_hydrogen_unary_skipped', {
        caseId,
        location: loc,
        error: String(uErr?.message || uErr)
      });
    }
  }

  // Tier 3: Fast Flash fallback (`thinkingBudget: 0`) -> deterministic fallback
  try {
    const attemptT0 = Date.now();
    const { response, modelUsed, locationUsed } = await generateFlashWithRegionalFallback(
      {
        contents: inputPayload,
        config: {
          systemInstruction: CASE_NARRATIVE_SYSTEM,
          temperature: 0.2,
          thinkingConfig: { thinkingBudget: 0 }
        }
      },
      { globalRetries: 1, baseDelayMs: 400 }
    );

    const flashText = extractResponseText(response) || buildDeterministicNarrative(caseDoc);
    const latencyMs = Date.now() - attemptT0;
    const usage = computeUsageCost(modelUsed, response.usageMetadata);
    if (usage.totalTokens > 0) {
      await recordCaseUsage(caseId, usage);
    }

    logGeminiCall({
      component: 'casefile_narrative_fallback',
      caseId,
      model: modelUsed,
      location: locationUsed,
      latencyMs,
      tokens: usage.totalTokens,
      costInr: usage.costInr
    });

    const badgeLabel = `${modelUsed} (DSQ failover from ${CONFIG.models.caseNarrative})`;
    await updateCaseTransactional(caseId, (draft) => {
      draft.narrative = {
        text: flashText,
        forState: targetState,
        generatedBy: badgeLabel,
        latencyMs,
        generatedAt: new Date().toISOString()
      };
      draft.modelVersions.narrativeUsed = modelUsed;
      return draft;
    });
    return { narrative: flashText, generatedBy: badgeLabel, latencyMs };
  } catch (flashErr) {
    logEvent('WARNING', 'casefile_fallback_deterministic', {
      caseId,
      error: String(flashErr?.message || flashErr)
    });
    const fallbackText = buildDeterministicNarrative(caseDoc);
    await updateCaseTransactional(caseId, (draft) => {
      draft.narrative = {
        text: fallbackText,
        forState: targetState,
        generatedBy: 'deterministic-fallback',
        latencyMs: 0,
        generatedAt: new Date().toISOString()
      };
      return draft;
    });
    return { narrative: fallbackText, generatedBy: 'deterministic-fallback', latencyMs: 0 };
  }
}

/**
 * Builds the Regulatory, Privacy, and Interoperability Dossier plus gated 1930 / Suspect Registry
 * / DoT Chakshu incident templates for Screen S4.
 * @param {Record<string, any>} caseDoc - Complete case record.
 * @returns {Record<string, any>} Structured compliance and incident response pack.
 */
export function buildComplianceAndIncidentPack(caseDoc) {
  const amt = Number(caseDoc.payment?.amount_inr || 0).toLocaleString('en-IN');
  const isCleared = CLEARED_STATES.has(caseDoc.state);
  const isPending = PENDING_CONVO_STATES.has(caseDoc.state);
  const riskSignals = (caseDoc.signals || []).filter((s) => s.kind === 'risk');
  const hasHardCoercion = riskSignals.some((s) => s.hard);
  const quotesSummary = riskSignals.map((s) => `[${s.type}] "${s.quote}"`).join('; ');
  const acctTail = String(caseDoc.payee?.account || '0000').replace(/\D/g, '').slice(-4).padStart(4, '0');
  const syntheticIfsc = `BHRT000${acctTail}`;

  const regulatoryTrace = [
    {
      framework:
        'RBI Draft Responsible Business Conduct Fifth Amendment Directions (23 Nov 2026, proposed eff. 1 Jul 2027)',
      status: 'ALIGNED',
      detail:
        caseDoc.state === 'HELD_PENDING_TP' ||
        caseDoc.state === 'RELEASED_BY_TP' ||
        caseDoc.state === 'REJECTED_BY_TP'
          ? 'Voluntary Trusted Person Mechanism invoked after 24h-cooled consent with 60-min auto-reject window; 1-click outward debit Stop Switch available.'
          : 'Targeted NEFT/RTGS/IMPS triage avoided unnecessary family alert fatigue while preserving 1-click Stop Switch.'
    },
    {
      framework: 'RBI Responsible AI Guidance — RAAI (Circular RBI/2026-27/327, 10 Dec 2026)',
      status: 'ALIGNED',
      detail: `AI identity disclosed upfront (${formatDisclosureSec(caseDoc.compliance?.aiDisclosedAtSec, caseDoc.state)}); human bank officer route always open; deterministic policy.js owns all monetary release/hold authority.`
    },
    {
      framework:
        'DPDP Act 2023 (s. 5(1) Notice, s. 6(1) Purpose Limitation, s. 8(5) Safeguards) + DPDP Rules 2025 (Rules 3 & 6, eff. 13 May 2027)',
      status: 'ENFORCED IN CODE',
      detail:
        'Trusted Person payload strips caseId, conversation transcripts, account balances, and FD details. Senior Autonomy Preserve routes to bank officer when family privacy is requested.'
    },
    {
      framework: 'RBI Payment System Data Localization (6 Apr 2018 Circular)',
      status: 'DEMO DISCLOSURE',
      detail: `Voice audio processed in ${CONFIG.models.liveLocation} (Mumbai). Scorer & narrative use Vertex ${CONFIG.models.vertexLocation} on synthetic demo data; production deployment pins regional India endpoints with CMEK.`
    }
  ];

  // Omit suspect-beneficiary cybercrime report on genuine cleared or still-undecided transfers
  const draftHeader = hasHardCoercion
    ? '=== CYBERCRIME INCIDENT & SUSPECT REGISTRY PACK (PRE-FILLED) ==='
    : '=== [DRAFT — PENDING L2 / FAMILY VERIFICATION] CYBERCRIME INCIDENT PACK ===';

  const prefill1930 =
    isCleared || isPending
      ? null
      : [
          draftHeader,
          'Incident Category : Online Financial Fraud / Impersonation & Coerced Push Payment',
          `Incident Timestamp: ${caseDoc.createdAt}`,
          `Bank & Channel    : Bharat Bank Simulated Digital App (${caseDoc.payment?.rail || 'NEFT'})`,
          `Intercepted Amount: ₹${amt} (Status: ${caseDoc.state} — ₹0 debited on this held leg)`,
          `Beneficiary Name (BANL) : ${caseDoc.payee?.name || 'Unknown'}`,
          `Beneficiary A/C & IFSC  : ${caseDoc.payee?.account || 'XXXX0000'} · IFSC ${syntheticIfsc} (synthetic) · ${caseDoc.payee?.city || ''}, ${caseDoc.payee?.state || ''}`,
          `Beneficiary Profile     : ${caseDoc.payee?.type || 'unknown'} (Account age: ${caseDoc.payee?.account_age_days ?? '?'} days)`,
          'Suspect Caller / WhatsApp No. : [Customer-reported number — fill during L2 callback]',
          'Prior Debited UTR(s) (if any) : [None on this held leg — verify 24h statement]',
          `Coercion Indicators Quoted    : ${quotesSummary || 'High-risk pre-debit behavioural telemetry'}`,
          'Recommended Reporting Actions:',
          '  1. MHA / I4C National Cybercrime Suspect Registry: Submit suspect beneficiary bank A/C + IFSC once coercion is confirmed.',
          '  2. DoT Sanchar Saathi (Chakshu): Report scammer calling / WhatsApp number (pre-financial-loss).',
          '  3. Helpline 1930 / cybercrime.gov.in (CFCFRMS): File immediately if any earlier UTR tranche left the account.'
        ].join('\n');

  return {
    isCleared,
    isPending,
    regulatoryTrace,
    prefill1930
  };
}
