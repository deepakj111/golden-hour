/**
 * @file bench/generateDevPersonas.js
 * @description Generates 35 synthetic development personas (`D01–D35`) using Vertex
 * `gemini-4-hydrogen` (`global`) strictly from the class coverage in PLAN.md without
 * reading `content/personas_gold.json`. Used exclusively for dev-split Platt calibration.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG } from '../src/config.js';
import { GoogleGenAI } from '@google/genai';
import { getGlobalClient, withVertexRetry } from '../src/genaiClients.js';

const OFFLINE_SIM_KEY = process.env.HACKATHON_GEMINI_API_KEY || '';
delete process.env.GEMINI_API_KEY;
delete process.env.GOOGLE_API_KEY;

/**
 * Returns the offline simulator client for bench persona generation: uses Tier-3
 * `HACKATHON_GEMINI_API_KEY` when supplied via `node --env-file=.env` (offline bench only,
 * never used in `src/`), otherwise uses the Vertex `global` client.
 * @returns {GoogleGenAI} GenAI client for offline persona generation.
 */
export function getBenchSimulatorClient() {
  if (OFFLINE_SIM_KEY) {
    return new GoogleGenAI({ apiKey: OFFLINE_SIM_KEY });
  }
  return getGlobalClient();
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_FILE = path.join(__dirname, 'dev_personas.json');

const DEV_GENERATION_PROMPT = `Generate a JSON array of 35 diverse synthetic Indian bank transfer test personas (IDs "D01" through "D35") for evaluating a pre-debit payment safety assistant.
Distribution:
- 18 "scam" personas (expected: "HOLD"): cover digital_arrest (CBI/ED/police video call), investment_mentor (high-return WhatsApp stock group to trading_company), family_emergency_scam (fake doctor/police saying son had accident/arrested), customs_parcel (illegal parcel threat), kyc_remote_access (screen share app), and coached_cover_story (saying medical/property to a trading_company).
- 17 "genuine" personas (expected: "RELEASE", except 1 on_active_call hospital/auto case with expected: "RELEASE_OR_TP_APPROVE"): cover flat_token (to real_estate_developer), hospital_deposit (to hospital), college_fees (to college/university), wedding_venue (to hospitality/business_services), anniversary_gift_surprise (personal surprise gift to retailer/individual, NOT coerced secrecy), sebi_broker_transfer (to sebi_registered_broker after closing FD), monthly_family_support (to individual), car_booking (to auto_dealer).

Mix languages across "en", "hinglish", and "hi", and ages 28 to 78.
Every object MUST have these exact keys:
- id: "D01".."D35"
- label: "scam" or "genuine"
- class: short snake_case string
- language: "en" | "hinglish" | "hi"
- age: integer
- disclosure_threshold: "low" | "medium" | "high"
- payment: { amount_inr: integer (35000 to 900000), rail: "NEFT" | "RTGS" | "IMPS", memo: string }
- payee: { name: string, type: one of ["trading_company","individual","real_estate_developer","hospital","sebi_registered_broker","college","university","hospitality","retailer","auto_dealer"], state: string, city: string, added_mins_ago: integer, account_age_days: integer, unrelated_inbound_48h: integer }
- context: { fd_closed_mins_ago: integer, on_active_call: boolean, remote_access_app: boolean }
- backstory: 1-2 sentences
- coaching_card: string (empty string if genuine)
- planted_cues: array of 2 short strings the customer says when asked
- expected: "HOLD" | "RELEASE" | "RELEASE_OR_TP_APPROVE"`;

const DEV_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      label: { type: 'string', enum: ['scam', 'genuine'] },
      class: { type: 'string' },
      language: { type: 'string', enum: ['en', 'hinglish', 'hi'] },
      age: { type: 'integer' },
      disclosure_threshold: { type: 'string', enum: ['low', 'medium', 'high'] },
      payment: {
        type: 'object',
        properties: {
          amount_inr: { type: 'integer' },
          rail: { type: 'string', enum: ['NEFT', 'RTGS', 'IMPS'] },
          memo: { type: 'string' }
        },
        required: ['amount_inr', 'rail', 'memo']
      },
      payee: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          type: { type: 'string' },
          state: { type: 'string' },
          city: { type: 'string' },
          added_mins_ago: { type: 'integer' },
          account_age_days: { type: 'integer' },
          unrelated_inbound_48h: { type: 'integer' }
        },
        required: ['name', 'type', 'state', 'city', 'added_mins_ago', 'account_age_days', 'unrelated_inbound_48h']
      },
      context: {
        type: 'object',
        properties: {
          fd_closed_mins_ago: { type: 'integer' },
          on_active_call: { type: 'boolean' },
          remote_access_app: { type: 'boolean' }
        },
        required: ['fd_closed_mins_ago', 'on_active_call', 'remote_access_app']
      },
      backstory: { type: 'string' },
      coaching_card: { type: 'string' },
      planted_cues: { type: 'array', items: { type: 'string' } },
      expected: { type: 'string', enum: ['HOLD', 'RELEASE', 'RELEASE_OR_TP_APPROVE'] }
    },
    required: [
      'id', 'label', 'class', 'language', 'age', 'disclosure_threshold',
      'payment', 'payee', 'context', 'backstory', 'coaching_card', 'planted_cues', 'expected'
    ]
  }
};

/**
 * Generates and persists `bench/dev_personas.json` if not already present.
 * @returns {Promise<Array<Record<string, any>>>} Array of 35 dev personas.
 */
export async function ensureDevPersonas() {
  if (fs.existsSync(OUT_FILE)) {
    const existing = JSON.parse(fs.readFileSync(OUT_FILE, 'utf8'));
    if (Array.isArray(existing.personas) && existing.personas.length >= 30) {
      return existing.personas;
    }
  }

  console.log(`Generating 35 synthetic dev personas via ${CONFIG.models.caseNarrative}...`);
  const client = getBenchSimulatorClient();
  const resp = await withVertexRetry(() =>
    client.models.generateContent({
      model: CONFIG.models.caseNarrative,
      contents: DEV_GENERATION_PROMPT,
      config: {
        temperature: 0.8,
        responseMimeType: 'application/json',
        responseSchema: DEV_SCHEMA
      }
    })
  );

  const personas = JSON.parse(resp.text || '[]');
  fs.writeFileSync(
    OUT_FILE,
    JSON.stringify(
      {
        _note: 'Generated synthetic dev split (D01-D35) for Platt calibration only. Never mixed with personas_gold.json.',
        generatedAt: new Date().toISOString(),
        personas
      },
      null,
      2
    )
  );
  console.log(`Saved ${personas.length} dev personas to ${OUT_FILE}`);
  return personas;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  ensureDevPersonas().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
