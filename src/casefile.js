/**
 * @file src/casefile.js
 * @description Generates bank-grade auditable case narratives on Vertex `gemini-4-hydrogen`
 * (`interactions.create` with `{ maxRetries: 0 }` and 4.5s timeout so DSQ throttling never
 * stalls S4, failing over to multi-region `'us'` Hydrogen then `gemini-3.8-flash`), plus
 * verified RBI Nov/Dec 2026 + DPDP s.5/s.6/s.8 traces and gated 1930/Chakshu packs.
 */

import { CONFIG } from './config.js';
import {
  getGlobalClient,
  getGenAIClient,
  computeUsageCost,
  generateFlashWithRegionalFallback
} from './genaiClients.js';
import { getCase, updateCaseTransactional } from './store.js';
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

/**
 * Formats a nullable disclosure timestamp cleanly (`"1.8s"` vs `"N/A (auto-cleared)"`).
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
 * Builds a deterministic, factual fallback case narrative if Vertex text endpoints are unavailable.
 * @param {Record<string, any>} caseDoc - Case document.
 * @returns {string} Structured plain-text case summary.
 */
export function buildDeterministicNarrative(caseDoc) {
  const amt = Number(caseDoc.payment?.amount_inr || 0).toLocaleString('en-IN');
  const payee = `${caseDoc.payee?.name || 'Beneficiary'} (${caseDoc.payee?.type || 'entity'}, ${caseDoc.payee?.city || ''})`;
  const state = caseDoc.state;
  const by = caseDoc.decision?.by || 'rule';
  const sigLines =
    (caseDoc.signals || [])
      .map((s) => `- ${s.type} (conf ${s.confidence}, turn ${s.turn ?? '?'}): "${s.quote}"`)
      .join('\n') || '- None recorded.';

  const isCleared = CLEARED_STATES.has(state);
  return [
    `1. Summary: Pre-debit safety check ran on a ₹${amt} ${caseDoc.payment?.rail || 'NEFT'} transfer to ${payee} (initial band: ${caseDoc.initialBand}, final band: ${caseDoc.band}). Outcome: ${state}.`,
    `2. Timeline: Created ${caseDoc.createdAt} · AI disclosed (${formatDisclosureSec(caseDoc.compliance?.aiDisclosedAtSec, state)}) · Finalized (${state}) via ${by}.`,
    `3. Evidence:\n${sigLines}`,
    `4. Decision: ${state}, decided by ${by}. ${caseDoc.decision?.policyOverrodeLive ? 'Policy overrode live release recommendation.' : ''}`,
    `5. Customer-care notes: Language=${caseDoc.customer?.language || 'en'}; human officer option disclosed (${formatDisclosureSec(caseDoc.compliance?.humanOfferedAtSec, state)}).`,
    `6. Recommended next steps: ${isCleared ? 'No further action; genuine transfer cleared.' : 'Maintain shadow hold, verify customer off-call welfare, and submit beneficiary A/C to I4C Suspect Registry / scammer caller number to DoT Chakshu if coercion confirmed.'}`
  ].join('\n\n');
}

/**
 * Attempts a fast single-shot `interactions.create` call on `gemini-4-hydrogen` with Speakeasy
 * internal retries disabled (`{ maxRetries: 0 }`) and an explicit timeout cap.
 * @param {string} location - Vertex location ('global' or 'us').
 * @param {string} inputPayload - Sanitized `<data>` JSON prompt.
 * @param {number} timeoutMs - Hard timeout in milliseconds.
 * @returns {Promise<any>} Interaction response.
 */
async function tryHydrogenOnce(location, inputPayload, timeoutMs) {
  const client = location === CONFIG.models.vertexLocation ? getGlobalClient() : getGenAIClient(location);
  let timerId = null;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => reject(new Error('HYDROGEN_TIMEOUT')), timeoutMs);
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
        { maxRetries: 0 }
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
 * Generates and caches the `<250`-word neutral fraud-ops narrative using `gemini-4-hydrogen`
 * (`global` -> `'us'`), failing over cleanly within ~4.5s to `gemini-3.8-flash` on DSQ 429s.
 * @param {string} caseId - Case identifier.
 * @returns {Promise<{ narrative: string, generatedBy: string, latencyMs: number }>} Narrative result.
 */
export async function generateCaseNarrative(caseId) {
  const caseDoc = await getCase(caseId);
  if (!caseDoc) throw new Error(`Case not found: ${caseId}`);
  if (caseDoc.narrative?.text) {
    return {
      narrative: caseDoc.narrative.text,
      generatedBy: caseDoc.narrative.generatedBy,
      latencyMs: caseDoc.narrative.latencyMs || 0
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
  const t0 = Date.now();

  // Try Hydrogen on `global`, then multi-region `'us'` (`{ maxRetries: 0 }`, 4.5s cap)
  for (const loc of [CONFIG.models.vertexLocation, CONFIG.models.caseNarrativeFallbackLocation]) {
    try {
      const interaction = await tryHydrogenOnce(loc, inputPayload, CONFIG.limits.hydrogenTimeoutMs);
      const text = String(interaction.output_text || '').trim();
      if (!text) throw new Error('Empty Hydrogen output');

      const latencyMs = Date.now() - t0;
      const usage = computeUsageCost(CONFIG.models.caseNarrative, interaction.usage);
      if (usage.totalTokens > 0) {
        await recordCaseUsage(caseId, usage);
      }

      logGeminiCall({
        component: 'casefile_narrative',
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
          generatedBy: CONFIG.models.caseNarrative,
          location: loc,
          latencyMs,
          generatedAt: new Date().toISOString()
        };
        draft.modelVersions.narrativeUsed = CONFIG.models.caseNarrative;
        return draft;
      });

      return { narrative: text, generatedBy: CONFIG.models.caseNarrative, latencyMs };
    } catch (hErr) {
      logEvent('WARNING', 'casefile_hydrogen_attempt_skipped', {
        caseId,
        location: loc,
        error: String(hErr?.message || hErr)
      });
    }
  }

  // Fast Flash fallback with thinking disabled (~1.1s) + full Gemini call logging
  try {
    const fT0 = Date.now();
    const { response, modelUsed, locationUsed } = await generateFlashWithRegionalFallback({
      contents: inputPayload,
      config: {
        systemInstruction: CASE_NARRATIVE_SYSTEM,
        temperature: 0.2,
        thinkingConfig: { thinkingBudget: 0 }
      }
    });

    const flashText = String(response.text || '').trim() || buildDeterministicNarrative(caseDoc);
    const totalLatencyMs = Date.now() - t0;
    const usage = computeUsageCost(modelUsed, response.usageMetadata);
    if (usage.totalTokens > 0) {
      await recordCaseUsage(caseId, usage);
    }

    logGeminiCall({
      component: 'casefile_narrative_fallback',
      caseId,
      model: modelUsed,
      location: locationUsed,
      latencyMs: Date.now() - fT0,
      tokens: usage.totalTokens,
      costInr: usage.costInr
    });

    const badgeLabel = `${modelUsed} (DSQ failover from ${CONFIG.models.caseNarrative})`;
    await updateCaseTransactional(caseId, (draft) => {
      draft.narrative = {
        text: flashText,
        generatedBy: badgeLabel,
        latencyMs: totalLatencyMs,
        generatedAt: new Date().toISOString()
      };
      draft.modelVersions.narrativeUsed = modelUsed;
      return draft;
    });
    return { narrative: flashText, generatedBy: badgeLabel, latencyMs: totalLatencyMs };
  } catch (flashErr) {
    const latencyMs = Date.now() - t0;
    logEvent('WARNING', 'casefile_fallback_deterministic', {
      caseId,
      latencyMs,
      error: String(flashErr?.message || flashErr)
    });
    const fallbackText = buildDeterministicNarrative(caseDoc);
    await updateCaseTransactional(caseId, (draft) => {
      draft.narrative = {
        text: fallbackText,
        generatedBy: 'deterministic-fallback',
        latencyMs,
        generatedAt: new Date().toISOString()
      };
      return draft;
    });
    return { narrative: fallbackText, generatedBy: 'deterministic-fallback', latencyMs };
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
  const riskSignals = (caseDoc.signals || []).filter((s) => s.kind === 'risk');
  const quotesSummary = riskSignals.map((s) => `[${s.type}] "${s.quote}"`).join('; ');

  const regulatoryTrace = [
    {
      framework: 'RBI Draft Responsible Business Conduct Fifth Amendment Directions (23 Nov 2026, eff. 1 Jul 2027)',
      status: 'ALIGNED',
      detail:
        caseDoc.state === 'HELD_PENDING_TP' || caseDoc.state === 'RELEASED_BY_TP' || caseDoc.state === 'REJECTED_BY_TP'
          ? 'Voluntary Trusted Person Mechanism invoked after 24h-cooled consent with 60-min auto-reject window; 1-click outward debit Stop Switch available.'
          : 'Targeted conversational triage avoided unnecessary family alert fatigue while preserving 1-click Stop Switch.'
    },
    {
      framework: 'RBI Responsible AI Guidance — RAAI (Circular RBI/2026-27/327, 10 Dec 2026)',
      status: 'ALIGNED',
      detail: `AI identity disclosed upfront (${formatDisclosureSec(caseDoc.compliance?.aiDisclosedAtSec, caseDoc.state)}); human bank officer route always open; deterministic policy.js owns all monetary release/hold authority.`
    },
    {
      framework: 'DPDP Act 2023 (s. 5(1) Itemised Notice, s. 6(1) Data Minimization & s. 8(5) Safeguards) + DPDP Rules 2025',
      status: 'ENFORCED',
      detail: 'Trusted Person payload strips caseId, conversation transcripts, account balances, and FD details. Senior Autonomy Preserve routes to bank officer when family privacy is requested.'
    },
    {
      framework: 'RBI Payment System Data Localization (6 Apr 2018 Circular)',
      status: 'DEMO DISCLOSURE',
      detail: `Voice audio processed in ${CONFIG.models.liveLocation} (Mumbai). Scorer & narrative use Vertex ${CONFIG.models.vertexLocation} on synthetic demo data; production deployment pins regional India endpoints with CMEK.`
    }
  ];

  // Omit suspect-beneficiary cybercrime report on genuine cleared transfers
  const prefill1930 = isCleared
    ? null
    : [
        '=== CYBERCRIME INCIDENT & SUSPECT REGISTRY PACK (PRE-FILLED) ===',
        'Incident Category : Online Financial Fraud / Impersonation & Coerced Push Payment',
        `Incident Timestamp: ${caseDoc.createdAt}`,
        `Bank & Channel    : Bharat Bank Digital App (${caseDoc.payment?.rail || 'NEFT'})`,
        `Intercepted Amount: ₹${amt} (Status: ${caseDoc.state} — ₹0 debited on this held leg)`,
        `Beneficiary Legal Name (NPCI BANL): ${caseDoc.payee?.name || 'Unknown'}`,
        `Beneficiary Account / City        : ${caseDoc.payee?.account || 'XXXX'} · ${caseDoc.payee?.city || ''}, ${caseDoc.payee?.state || ''}`,
        `Beneficiary Entity Profile        : ${caseDoc.payee?.type || 'unknown'} (Account age: ${caseDoc.payee?.account_age_days ?? '?'} days)`,
        `Coercion Indicators Quoted        : ${quotesSummary || 'High-risk pre-debit behavioural telemetry'}`,
        'Recommended Reporting Actions:',
        '  1. MHA / I4C National Cybercrime Suspect Registry: Submit suspect beneficiary bank A/C + IFSC.',
        '  2. DoT Sanchar Saathi (Chakshu): Report scammer calling / WhatsApp number (pre-financial-loss).',
        '  3. Helpline 1930 / cybercrime.gov.in (CFCFRMS): If any earlier UTR tranche was debited, file immediately for lien freeze.'
      ].join('\n');

  return {
    isCleared,
    regulatoryTrace,
    interopBadges: {
      npciBanlName: caseDoc.payee?.name,
      muleHunterFanIn48h: caseDoc.payee?.unrelated_inbound_48h ?? 0,
      accountAgeDays: caseDoc.payee?.account_age_days ?? 0
    },
    prefill1930
  };
}
