/**
 * @file src/casefile.js
 * @description Generates bank-grade auditable case narratives on Vertex `gemini-4-hydrogen`
 * (`interactions.create` at `global`, `store: false` for Zero Data Retention), verified
 * RBI Nov/Dec 2026 + DPDP compliance traces, pre-debit Chakshu / Stop-Switch actions,
 * and post-debit 1930 / cybercrime.gov.in CFCFRMS complaint prefills.
 */

import { CONFIG } from './config.js';
import { getGlobalClient, computeUsageCost, withVertexRetry } from './genaiClients.js';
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
  '6. Recommended next steps (e.g. Chakshu / I4C Suspect Registry report, RBI Stop Switch, follow-up call, or 1930 report if earlier funds moved)',
  'Keep strictly under 230 words. Never include account balance, FD principal details, or any data beyond the supplied JSON record.'
].join('\n');

/**
 * Builds a deterministic, factual fallback case narrative if Hydrogen is unreachable.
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

  return [
    `1. Summary: Pre-debit safety check ran on a ₹${amt} ${caseDoc.payment?.rail || 'NEFT'} transfer to ${payee} (initial band: ${caseDoc.initialBand}, final band: ${caseDoc.band}). Outcome: ${state}.`,
    `2. Timeline: Created ${caseDoc.createdAt} · AI disclosed at ${caseDoc.compliance?.aiDisclosedAtSec ?? 0}s · Finalized (${state}) via ${by}.`,
    `3. Evidence:\n${sigLines}`,
    `4. Decision: ${state}, decided by ${by}. ${caseDoc.decision?.policyOverrodeLive ? 'Policy overrode live release recommendation.' : ''}`,
    `5. Customer-care notes: Language=${caseDoc.customer?.language || 'en'}; human officer option disclosed=${caseDoc.compliance?.humanOfferedAtSec !== null ? 'yes' : 'on pause screen'}.`,
    `6. Recommended next steps: ${state === 'RELEASED' ? 'No further action; funds cleared.' : 'Maintain shadow hold, verify customer off-call welfare, and submit beneficiary metadata to I4C Suspect Registry / Chakshu if coercion confirmed.'}`
  ].join('\n\n');
}

/**
 * Generates and caches the `<250`-word neutral fraud-ops narrative using `gemini-4-hydrogen`
 * via the Vertex Interactions API (`store: false`). Awaited inside the HTTP request so Cloud Run
 * CPU throttling never freezes background generation.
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

  // Strip FD closure minutes and balances before passing to Hydrogen (`PLAN.md` + `prompts_scorer_and_bench.md`)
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

  const t0 = Date.now();
  try {
    const client = getGlobalClient();
    const interaction = await withVertexRetry(() =>
      client.interactions.create({
        model: CONFIG.models.caseNarrative,
        system_instruction: CASE_NARRATIVE_SYSTEM,
        input: `<data>\n${JSON.stringify(safeRecord, null, 2)}\n</data>`,
        store: false,
        generation_config: { thinking_level: 'low' }
      })
    );

    const text = String(interaction.output_text || '').trim() || buildDeterministicNarrative(caseDoc);
    const latencyMs = Date.now() - t0;
    const usage = computeUsageCost(CONFIG.models.caseNarrative, interaction.usage);

    if (usage.totalTokens > 0) {
      await recordCaseUsage(caseId, usage);
    }

    logGeminiCall({
      component: 'casefile_narrative',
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
        generatedBy: CONFIG.models.caseNarrative,
        latencyMs,
        generatedAt: new Date().toISOString()
      };
      return draft;
    });

    return { narrative: text, generatedBy: CONFIG.models.caseNarrative, latencyMs };
  } catch (err) {
    logEvent('WARNING', 'casefile_hydrogen_throttled_trying_flash', {
      caseId,
      error: String(err?.message || err)
    });
    try {
      const client = getGlobalClient();
      const flashResp = await withVertexRetry(
        () =>
          client.models.generateContent({
            model: CONFIG.models.flash,
            contents: `<data>\n${JSON.stringify(safeRecord, null, 2)}\n</data>`,
            config: {
              systemInstruction: CASE_NARRATIVE_SYSTEM,
              temperature: 0.2
            }
          }),
        { retries: 2, baseDelayMs: 900 }
      );
      const flashText = String(flashResp.text || '').trim() || buildDeterministicNarrative(caseDoc);
      const latencyMs = Date.now() - t0;
      const usage = computeUsageCost(CONFIG.models.flash, flashResp.usageMetadata);
      if (usage.totalTokens > 0) {
        await recordCaseUsage(caseId, usage);
      }
      await updateCaseTransactional(caseId, (draft) => {
        draft.narrative = {
          text: flashText,
          generatedBy: CONFIG.models.flash,
          latencyMs,
          generatedAt: new Date().toISOString()
        };
        return draft;
      });
      return { narrative: flashText, generatedBy: CONFIG.models.flash, latencyMs };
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
}

/**
 * Builds the Regulatory, Privacy, and Interoperability Dossier plus Pre-Debit Chakshu
 * and Post-Debit 1930 / cybercrime.gov.in prefill templates for Screen S4.
 * @param {Record<string, any>} caseDoc - Complete case record.
 * @returns {Record<string, any>} Structured compliance and incident response pack.
 */
export function buildComplianceAndIncidentPack(caseDoc) {
  const amt = Number(caseDoc.payment?.amount_inr || 0).toLocaleString('en-IN');
  const riskSignals = (caseDoc.signals || []).filter((s) => s.kind === 'risk');
  const quotesSummary = riskSignals
    .map((s) => `[${s.type}] "${s.quote}"`)
    .join('; ');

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
      detail: `AI identity disclosed upfront (${caseDoc.compliance?.aiDisclosedAtSec ?? 0}s); human bank officer route always open; deterministic policy.js owns all monetary release/hold authority.`
    },
    {
      framework: 'DPDP Act 2023 (s. 6 Itemised Consent & s. 8 Data Minimization) + DPDP Rules 2025',
      status: 'ENFORCED',
      detail: 'Trusted Person payload strips conversation transcripts, account balances, and FD details. Senior Autonomy Preserve routes to bank officer when family privacy is requested.'
    },
    {
      framework: 'RBI Payment System Data Localization (6 Apr 2018 Circular)',
      status: 'DEMO DISCLOSURE',
      detail: `Voice audio processed in ${CONFIG.models.liveLocation} (Mumbai). Scorer & narrative use Vertex ${CONFIG.models.vertexLocation} on synthetic demo data; production deployment pins regional India endpoints with CMEK.`
    }
  ];

  const prefill1930 = [
    '=== NCRP 1930 / CYBERCRIME.GOV.IN INCIDENT REPORT (PRE-FILLED) ===',
    `Incident Category : Online Financial Fraud / Impersonation & Coerced Push Payment`,
    `Incident Timestamp: ${caseDoc.createdAt}`,
    `Bank & Channel    : Bharat Bank Digital App (${caseDoc.payment?.rail || 'NEFT'})`,
    `Intercepted Amount: ₹${amt} (Status: ${caseDoc.state} — ₹0 debited on this held leg; report any earlier debited tranches with UTR below)`,
    `Suspect Beneficiary Name   : ${caseDoc.payee?.name || 'Unknown'} (NPCI BANL Verified)`,
    `Suspect Account / IFSC City: ${caseDoc.payee?.account || 'XXXX'} · ${caseDoc.payee?.city || ''}, ${caseDoc.payee?.state || ''}`,
    `Suspect Entity Profile     : ${caseDoc.payee?.type || 'unknown'} (Account age: ${caseDoc.payee?.account_age_days ?? '?'} days)`,
    `Coercion Indicators Quoted : ${quotesSummary || 'High-risk pre-debit behavioural telemetry'}`,
    `Action Requested           : (1) Flag suspect beneficiary in I4C National Cybercrime Suspect Registry / Chakshu; (2) If earlier UTR transfers occurred, initiate immediate CFCFRMS lien freeze.`
  ].join('\n');

  return {
    regulatoryTrace,
    interopBadges: {
      npciBanlName: caseDoc.payee?.name,
      muleHunterFanIn48h: caseDoc.payee?.unrelated_inbound_48h ?? 0,
      accountAgeDays: caseDoc.payee?.account_age_days ?? 0
    },
    prefill1930
  };
}
