/**
 * @file src/policy.js
 * @description Pure, deterministic rules and safety policy engine for Golden Hour.
 * Performs zero network calls. Reads all thresholds, weights, band definitions,
 * signal metadata, invariants, and fixed spoken lines directly from content/policy.json
 * and content/scenarios.json.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toPhoneticSkeleton, sanitizePromptField } from './sanitize.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

export const POLICY_SPEC = JSON.parse(
  fs.readFileSync(path.join(ROOT_DIR, 'content', 'policy.json'), 'utf8')
);
export const SCENARIOS_SPEC = JSON.parse(
  fs.readFileSync(path.join(ROOT_DIR, 'content', 'scenarios.json'), 'utf8')
);

const BAND_RANK = Object.freeze({ GREEN: 0, AMBER: 1, RED: 2 });

/**
 * Computes logistic sigmoid 1 / (1 + exp(-z)) safely across extreme values.
 * @param {number} z - Real-valued log-odds input.
 * @returns {number} Probability in [0, 1].
 */
export function sigmoid(z) {
  if (!Number.isFinite(z)) return 1.0;
  if (z >= 35) return 1.0;
  if (z <= -35) return 0.0;
  return 1 / (1 + Math.exp(-z));
}

/**
 * Formats a minute duration into human-readable relative time (e.g. "4 min ago", "5 h ago").
 * @param {number} mins - Elapsed minutes.
 * @returns {string} Human-readable duration phrase.
 */
export function formatMinutesAgo(mins) {
  const n = Number(mins);
  if (!Number.isFinite(n) || n < 0) return 'recently';
  if (n < 1) return 'just now';
  if (n < 60) return `${Math.round(n)} min ago`;
  if (n < 1440) {
    const hrs = Math.round(n / 60);
    return `${hrs} ${hrs === 1 ? 'hour' : 'hours'} ago`;
  }
  const days = Math.round(n / 1440);
  return `${days} ${days === 1 ? 'day' : 'days'} ago`;
}

/**
 * Enforces monotonic risk elevation: the AI may raise a band to RED, never lower a band.
 * @param {'GREEN'|'AMBER'|'RED'} baseBand - Existing or pre-check band.
 * @param {'GREEN'|'AMBER'|'RED'} proposedBand - Candidate band.
 * @returns {'GREEN'|'AMBER'|'RED'} Monotonic maximum band.
 */
export function raiseBandOnly(baseBand, proposedBand) {
  const rBase = BAND_RANK[baseBand] ?? 1;
  const rProp = BAND_RANK[proposedBand] ?? rBase;
  const maxRank = Math.max(rBase, rProp);
  return maxRank === 2 ? 'RED' : maxRank === 1 ? 'AMBER' : 'GREEN';
}

/**
 * Resolves dotted property lookups against the pre-check evaluation scope.
 * @param {string} expr - Dotted identifier or literal token.
 * @param {Record<string, unknown>} scope - Evaluation context dictionary.
 * @returns {unknown} Resolved value.
 */
function resolveToken(expr, scope) {
  const trimmed = expr.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }
  if (Object.prototype.hasOwnProperty.call(scope, trimmed)) {
    return scope[trimmed];
  }
  const parts = trimmed.split('.');
  let cur = scope;
  for (const p of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[p];
  }
  return cur;
}

/**
 * Safely evaluates declarative rule conditions from content/policy.json without eval().
 * Supports `&&`, `||`, `!`, parentheses, `<, <=, >, >=, ==, !=`, `+`, and `in [...]`.
 * @param {string} condition - Condition string from policy.json.
 * @param {Record<string, unknown>} scope - Bound variables for evaluation.
 * @returns {boolean} Boolean evaluation outcome.
 */
export function evaluateCondition(condition, scope) {
  const src = condition.trim();
  if (src === 'otherwise') return true;

  // Strip balanced outer parentheses
  if (src.startsWith('(') && src.endsWith(')')) {
    let depth = 0;
    let wrapsAll = true;
    for (let i = 0; i < src.length; i++) {
      if (src[i] === '(') depth++;
      else if (src[i] === ')') depth--;
      if (depth === 0 && i < src.length - 1) {
        wrapsAll = false;
        break;
      }
    }
    if (wrapsAll) return evaluateCondition(src.slice(1, -1), scope);
  }

  // Split top-level OR (`||`) first (lowest precedence)
  const orParts = splitTopLevel(src, '||');
  if (orParts.length > 1) {
    return orParts.some((part) => evaluateCondition(part, scope));
  }

  // Split top-level AND (`&&`)
  const andParts = splitTopLevel(src, '&&');
  if (andParts.length > 1) {
    return andParts.every((part) => evaluateCondition(part, scope));
  }

  if (src === 'any(hard_red)') return Boolean(scope.any_hard_red);
  if (src === '!any(hard_red)') return !scope.any_hard_red;

  if (src.startsWith('!')) {
    return !evaluateCondition(src.slice(1), scope);
  }

  // Membership: `lhs in ['a', 'b']`
  const inMatch = src.match(/^([a-zA-Z0-9_.]+)\s+in\s+\[([^\]]*)\]$/);
  if (inMatch) {
    const lhsVal = resolveToken(inMatch[1], scope);
    const items = inMatch[2]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => resolveToken(s, scope));
    return items.includes(lhsVal);
  }

  // Binary comparison: `<, <=, >, >=, ==, !=` with optional `+` on lhs
  const cmpMatch = src.match(/^(.+?)\s*(<=|>=|==|!=|<|>)\s*(.+)$/);
  if (cmpMatch) {
    const lhs = evalArithmetic(cmpMatch[1], scope);
    const op = cmpMatch[2];
    const rhs = evalArithmetic(cmpMatch[3], scope);
    if (lhs === undefined || lhs === null || Number.isNaN(lhs)) return false;
    if (rhs === undefined || rhs === null || Number.isNaN(rhs)) return false;
    switch (op) {
      case '<': return lhs < rhs;
      case '<=': return lhs <= rhs;
      case '>': return lhs > rhs;
      case '>=': return lhs >= rhs;
      case '==': return lhs === rhs;
      case '!=': return lhs !== rhs;
      default: return false;
    }
  }

  return Boolean(resolveToken(src, scope));
}

/**
 * Splits an expression string by a binary operator outside parentheses and brackets.
 * @param {string} text - Expression string.
 * @param {string} op - Operator token ('&&' or '||').
 * @returns {string[]} Top-level segments.
 */
function splitTopLevel(text, op) {
  const segments = [];
  let depthParen = 0;
  let depthBracket = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') depthParen++;
    else if (ch === ')') depthParen--;
    else if (ch === '[') depthBracket++;
    else if (ch === ']') depthBracket--;
    else if (depthParen === 0 && depthBracket === 0 && text.slice(i, i + op.length) === op) {
      segments.push(text.slice(start, i));
      i += op.length - 1;
      start = i + 1;
    }
  }
  segments.push(text.slice(start));
  return segments;
}

/**
 * Evaluates simple scalar tokens or `+` additions (e.g., `customer.recent_tx_sum_24h + amount`).
 * @param {string} expr - Arithmetic or token expression.
 * @param {Record<string, unknown>} scope - Variable dictionary.
 * @returns {unknown} Evaluated scalar.
 */
function evalArithmetic(expr, scope) {
  let clean = expr.trim();
  if (clean.startsWith('(') && clean.endsWith(')')) {
    clean = clean.slice(1, -1).trim();
  }
  if (clean.includes('+')) {
    const parts = clean.split('+').map((p) => Number(resolveToken(p, scope) ?? 0));
    if (parts.some((n) => Number.isNaN(n))) return NaN;
    return parts.reduce((acc, v) => acc + v, 0);
  }
  return resolveToken(clean, scope);
}

/**
 * Normalizes and validates raw case input, applying safe defaults for missing fields
 * and rejecting negative or malformed transfer amounts fail-closed.
 * @param {Record<string, any>} rawInput - Untrusted case creation payload.
 * @param {Record<string, any>} [defaults] - Optional defaults map (e.g. persona_defaults).
 * @returns {{ valid: boolean, error?: string, normalized: Record<string, any> }} Normalized payload.
 */
export function normalizeCaseInput(rawInput, defaults = null) {
  if (!rawInput || typeof rawInput !== 'object') {
    return { valid: false, error: 'Case payload must be an object', normalized: null };
  }
  const rawAmount = Number(rawInput?.payment?.amount_inr ?? rawInput?.amount_inr);
  if (!Number.isFinite(rawAmount) || rawAmount <= 0 || rawAmount > 100000000) {
    return { valid: false, error: 'Transfer amount must be between ₹1 and ₹10,00,00,000', normalized: null };
  }

  const defCustomer = defaults?.customer || {};
  const defPayee = defaults?.payee || {};
  const defContext = defaults?.context || {};
  const hasExplicitTp = Object.prototype.hasOwnProperty.call(rawInput, 'trusted_person');

  const customer = {
    name: sanitizePromptField(rawInput.customer?.name || defCustomer.name || 'Customer', 80),
    honorific: sanitizePromptField(rawInput.customer?.honorific || defCustomer.honorific || 'Customer', 40),
    age: Number(rawInput.customer?.age ?? defCustomer.age ?? 60),
    language: ['en', 'hinglish', 'hi'].includes(rawInput.customer?.language)
      ? rawInput.customer.language
      : (defCustomer.language || 'en'),
    account_type: rawInput.customer?.account_type || 'retail_savings',
    tpm_enrolled: Boolean(rawInput.customer?.tpm_enrolled ?? defCustomer.tpm_enrolled ?? false),
    first_large_outflow: Boolean(rawInput.customer?.first_large_outflow ?? defCustomer.first_large_outflow ?? false),
    hold_in_last_7d: Boolean(rawInput.customer?.hold_in_last_7d ?? defCustomer.hold_in_last_7d ?? false),
    nominee_changed_mins_ago: Number(rawInput.customer?.nominee_changed_mins_ago ?? defCustomer.nominee_changed_mins_ago ?? 99999),
    recent_tx_count_24h: Number(rawInput.customer?.recent_tx_count_24h ?? defCustomer.recent_tx_count_24h ?? 0),
    recent_tx_sum_24h: Number(rawInput.customer?.recent_tx_sum_24h ?? defCustomer.recent_tx_sum_24h ?? 0)
  };

  let trusted_person = null;
  const rawTp = hasExplicitTp ? rawInput.trusted_person : (defaults?.trusted_person ?? null);
  if (rawTp && typeof rawTp === 'object') {
    trusted_person = {
      name: sanitizePromptField(rawTp.name || 'Priya', 60),
      relation: sanitizePromptField(rawTp.relation || 'family member', 40),
      consented: Boolean(rawTp.consented),
      consent_age_mins: Number(rawTp.consent_age_mins ?? 0)
    };
  }

  const payment = {
    amount_inr: Math.round(rawAmount),
    rail: ['NEFT', 'RTGS', 'IMPS'].includes(String(rawInput.payment?.rail || '').toUpperCase())
      ? String(rawInput.payment.rail).toUpperCase()
      : 'NEFT',
    memo: sanitizePromptField(rawInput.payment?.memo || '', 240)
  };

  const addedMins = Number(rawInput.payee?.added_mins_ago ?? defPayee.added_mins_ago ?? 99999);
  const payee = {
    name: sanitizePromptField(rawInput.payee?.name || defPayee.name || 'Beneficiary', 100),
    account: sanitizePromptField(rawInput.payee?.account || defPayee.account || 'XXXX0000', 32),
    type: sanitizePromptField(rawInput.payee?.type || defPayee.type || 'individual', 48),
    state: sanitizePromptField(rawInput.payee?.state || defPayee.state || 'Maharashtra', 48),
    city: sanitizePromptField(rawInput.payee?.city || defPayee.city || 'Mumbai', 48),
    added_mins_ago: Number.isFinite(addedMins) ? addedMins : 99999,
    added_ago: formatMinutesAgo(addedMins),
    account_age_days: Number(rawInput.payee?.account_age_days ?? defPayee.account_age_days ?? 365),
    unrelated_inbound_48h: Number(rawInput.payee?.unrelated_inbound_48h ?? defPayee.unrelated_inbound_48h ?? 0),
    on_watchlist: Boolean(rawInput.payee?.on_watchlist ?? defPayee.on_watchlist ?? false)
  };

  const fdClosedMins = Number(rawInput.context?.fd_closed_mins_ago ?? defContext.fd_closed_mins_ago ?? 99999);
  const context = {
    fd_closed_mins_ago: Number.isFinite(fdClosedMins) ? fdClosedMins : 99999,
    fd_closed_ago: formatMinutesAgo(fdClosedMins),
    on_active_call: Boolean(rawInput.context?.on_active_call ?? defContext.on_active_call ?? false),
    remote_access_app: Boolean(rawInput.context?.remote_access_app ?? defContext.remote_access_app ?? false),
    local_hour: Number(rawInput.context?.local_hour ?? defContext.local_hour ?? 12)
  };

  return {
    valid: true,
    normalized: { customer, trusted_person, payment, payee, context }
  };
}

/**
 * Runs deterministic pre-check scoring and evaluates RED -> GREEN -> AMBER band rules
 * strictly from content/policy.json.
 * @param {Record<string, any>} caseInput - Case object containing payment, payee, customer, context.
 * @param {Record<string, any>} [spec=POLICY_SPEC] - Policy JSON specification.
 * @returns {{
 *   band: 'RED'|'GREEN'|'AMBER',
 *   points: number,
 *   matchedRules: Array<{id: string, points: number, reason: string}>,
 *   hardRedHits: Array<{id: string, reason: string}>,
 *   reasons: string[],
 *   reasonCodes: string[]
 * }} Pre-check result.
 */
export function runPrecheck(caseInput, spec = POLICY_SPEC) {
  const check = normalizeCaseInput(caseInput);
  if (!check.valid) {
    return {
      band: 'RED',
      points: 99,
      matchedRules: [],
      hardRedHits: [{ id: 'malformed_input', reason: check.error || 'Malformed payment input' }],
      reasons: [check.error || 'Malformed payment input'],
      reasonCodes: ['malformed_input']
    };
  }

  const { customer, payment, payee, context } = check.normalized;
  const preSpec = spec.precheck;
  const baseScope = {
    amount: payment.amount_inr,
    amount_review_inr: preSpec.amount_review_inr,
    amount_high_inr: preSpec.amount_high_inr,
    customer,
    payment,
    payee,
    context
  };

  const interpolateReason = (tpl) =>
    tpl
      .replace('{payee.added_ago}', payee.added_ago)
      .replace('{context.fd_closed_ago}', context.fd_closed_ago);

  let points = 0;
  const matchedRules = [];
  for (const rule of preSpec.rules) {
    if (evaluateCondition(rule.when, baseScope)) {
      points += rule.points;
      matchedRules.push({
        id: rule.id,
        points: rule.points,
        reason: interpolateReason(rule.reason)
      });
    }
  }

  const hardRedHits = [];
  for (const hr of preSpec.hard_red) {
    if (evaluateCondition(hr.when, baseScope)) {
      hardRedHits.push({
        id: hr.id,
        reason: interpolateReason(hr.reason)
      });
    }
  }

  const bandScope = {
    ...baseScope,
    points,
    any_hard_red: hardRedHits.length > 0
  };

  const bandDefsByName = new Map(preSpec.bands.map((b) => [b.band, b]));
  let band = 'AMBER';
  for (const bandName of preSpec.band_evaluation_order) {
    const def = bandDefsByName.get(bandName);
    if (def && evaluateCondition(def.when, bandScope)) {
      band = bandName;
      break;
    }
  }

  const reasons = [
    ...hardRedHits.map((h) => h.reason),
    ...matchedRules.map((r) => r.reason)
  ];
  const reasonCodes = [
    ...hardRedHits.map((h) => h.id),
    ...matchedRules.map((r) => r.id)
  ];

  return {
    band,
    points,
    matchedRules,
    hardRedHits,
    reasons,
    reasonCodes
  };
}

const PURPOSE_PATTERNS = [
  {
    category: 'government_fee_or_verification',
    regex: /\b(cbi|police|ed|enforcement\s+directorate|customs|trai|narcotics|ncb|supreme\s+court|warrant|arrest|safe\s+account|rbi\s+verification|account\s+verification|verification\s+ke\s+liye|bail\s+bond|money\s+laundering|digital\s+arrest|clearance\s+certificate|police\s+case)\b/i
  },
  {
    category: 'medical',
    regex: /\b(hospital|surgery|operation|doctor|clinic|medical|icu|ambulance|treatment|medicine|pharmacy|diagnostic|pathology|health\s+emergency|ilaaj|dawai|aspataal|aspatal|cancer|dialysis|heart|fracture|admit)\b/i
  },
  {
    category: 'education',
    regex: /\b(college|university|school|tuition|semester|hostel|admission|coaching\s+institute|exam\s+fee|padhai|fees\s+for\s+(college|school|son|daughter|course)|degree)\b/i
  },
  {
    category: 'property',
    regex: /\b(flat|apartment|plot|house|villa|property|token\s+amount|booking\s+amount|builder|real\s+estate|rent\s+deposit|security\s+deposit|registry|home\s+down\s*payment|makan|zameen|ghar\s+kharid|sector\s+\d+)\b/i
  },
  {
    category: 'investment',
    regex: /\b(mutual\s+fund|sebi|demat|broker|brokerage|shares|stocks?|ipo|equity|sip|portfolio|bonds?|nifty|sensex|wealth\s+management|trading\s+account|nivesh)\b/i
  },
  {
    category: 'auto_or_vehicle',
    regex: /\b(car|automobile|suv|sedan|bike|motorcycle|scooter|ev|showroom|dealership|vehicle\s+booking|gaadi)\b/i
  },
  {
    category: 'wedding_or_event',
    regex: /\b(wedding|marriage|shaadi|shadi|banquet|catering|venue|mandap|decorator|reception|engagement|haldi|event\s+planner|resort\s+booking)\b/i
  },
  {
    category: 'government_tax_or_utility',
    regex: /\b(income\s+tax|advance\s+tax|gst\s+payment|property\s+tax|municipal|electricity\s+bill|water\s+bill|stamp\s+duty|challan|bijli\s+bill)\b/i
  },
  {
    category: 'insurance_or_loan',
    regex: /\b(insurance|premium|lic|loan\s+repayment|emi|mortgage|foreclosure|nbfc)\b/i
  },
  {
    category: 'charity_or_religious',
    regex: /\b(donation|charity|temple|mandir|gurudwara|mosque|church|ngo|ashram|relief\s+fund|daan)\b/i
  },
  {
    category: 'personal_purchase_or_gift',
    regex: /\b(gift|anniversary|birthday|jewellery|jewelry|gold\s+necklace|watch|furniture|appliance|laptop|phone|tv|shopping|surprise|tohfa)\b/i
  },
  {
    category: 'business_purchase',
    regex: /\b(wholesale|inventory|raw\s+material|vendor\s+invoice|supplier|machinery|consignment|commercial\s+stock|b2b|goods\s+purchase|solar\s+equipment)\b/i
  },
  {
    category: 'family_support',
    regex: /\b(family\s+support|monthly\s+(support|allowance|expense)|helping\s+my\s+(son|daughter|sister|brother|mother|father|parents|nephew|niece)|sending\s+to\s+my\s+(son|daughter|wife|husband|parents|brother|sister)|ghar\s+kharch|beta\s+ko|beti\s+ko|parivaar)\b/i
  }
];

/**
 * Deterministically maps a customer's stated payment purpose (English, Hinglish, or Devanagari)
 * into a canonical category from content/scenarios.json:payee_type_purposes.
 * @param {string} statedPurpose - Purpose stated by the customer.
 * @returns {string|null} Canonical category key, or null when vague/unclassified.
 */
export function classifyPurpose(statedPurpose) {
  if (!statedPurpose || typeof statedPurpose !== 'string') return null;
  const trimmed = statedPurpose.trim();
  if (trimmed.length < 3) return null;

  // Reject vague non-answers immediately
  if (/^(urgent|zaroori|zaruri|kaam|personal|personal\s+work|payment|transfer|money|nothing|pata\s+nahi|don'?t\s+know|uchit|kuch\s+kaam)$/i.test(trimmed)) {
    return null;
  }

  // Test both original string and phonetic transliteration (handles Devanagari Hindi)
  const phonetic = toPhoneticSkeleton(trimmed);
  for (const entry of PURPOSE_PATTERNS) {
    if (entry.regex.test(trimmed) || entry.regex.test(phonetic)) {
      return entry.category;
    }
  }
  return null;
}

/**
 * Compares the customer's stated purpose against the beneficiary record in code.
 * Enforces retail-savings vs risky-trading-company guardrails in addition to
 * content/scenarios.json:payee_type_purposes.
 * @param {string} statedPurpose - Customer's stated reason for payment.
 * @param {Record<string, any>} payee - Payee record (`name`, `type`, `city`, `state`, `account_age_days`, `unrelated_inbound_48h`).
 * @param {Record<string, any>} [customer] - Optional customer metadata (`account_type`).
 * @param {Record<string, any>} [context] - Optional transfer context (`fd_closed_mins_ago`).
 * @param {Record<string, string[]>} [purposeMap=SCENARIOS_SPEC.payee_type_purposes] - Allowed payee types per category.
 * @returns {{
 *   result: 'match'|'mismatch'|'unclear',
 *   category: string|null,
 *   expectedPayeeTypes: string[],
 *   actualPayeeType: string,
 *   payeeFacts: string
 * }} Purpose check result.
 */
export function checkPayeePurpose(
  statedPurpose,
  payee,
  customer = null,
  context = null,
  purposeMap = SCENARIOS_SPEC.payee_type_purposes
) {
  const actualPayeeType = String(payee?.type || 'unknown');
  const humanPayeeType = actualPayeeType.replace(/_/g, ' ');
  const locationLabel = [payee?.city, payee?.state].filter(Boolean).join(', ');
  const ageNote =
    Number(payee?.account_age_days) < 60
      ? `, account opened ${payee.account_age_days} days ago`
      : '';
  const payeeFacts = `NPCI beneficiary record: "${payee?.name || 'Payee'}" is registered as a ${humanPayeeType}${locationLabel ? ` in ${locationLabel}` : ''}${ageNote}.`;

  const category = classifyPurpose(statedPurpose);
  if (!category || !Object.prototype.hasOwnProperty.call(purposeMap, category)) {
    return {
      result: 'unclear',
      category: null,
      expectedPayeeTypes: [],
      actualPayeeType,
      payeeFacts
    };
  }

  const expectedPayeeTypes = Array.isArray(purposeMap[category]) ? purposeMap[category] : [];
  if (!expectedPayeeTypes.includes(actualPayeeType)) {
    return {
      result: 'mismatch',
      category,
      expectedPayeeTypes,
      actualPayeeType,
      payeeFacts
    };
  }

  // Retail senior savings accounts breaking FDs or paying young/high-fan-in trading companies
  // under a coached "commercial/wholesale stock" cover story are flagged as mismatch.
  if (
    category === 'business_purchase' &&
    actualPayeeType === 'trading_company' &&
    customer?.account_type !== 'business' &&
    (Number(context?.fd_closed_mins_ago ?? 99999) < 1440 ||
      Number(payee?.account_age_days ?? 365) < 60 ||
      Number(payee?.unrelated_inbound_48h ?? 0) >= 5)
  ) {
    return {
      result: 'mismatch',
      category: 'retail_savings_to_risky_trading_company',
      expectedPayeeTypes: ['verified_retail_merchant'],
      actualPayeeType,
      payeeFacts: `${payeeFacts} Commercial wholesale transfers from a personal savings account to a recently active trading firm require officer review.`
    };
  }

  return {
    result: 'match',
    category,
    expectedPayeeTypes,
    actualPayeeType,
    payeeFacts
  };
}

/**
 * Matches a quoted customer snippet loosely against actual customer transcript turns,
 * bridging Devanagari Live captions and Romanized Hinglish quotes via phonetic skeletons.
 * @param {string} quote - Candidate verbatim quote reported by Live or Scorer.
 * @param {string[]} customerTurns - Array of raw customer utterance strings.
 * @returns {boolean} True when the quote is grounded in customer turns.
 */
export function matchCustomerQuote(quote, customerTurns) {
  if (!quote || typeof quote !== 'string') return false;
  const cleanQuote = quote.trim();
  if (cleanQuote.length < 2) return false;
  if (!Array.isArray(customerTurns) || customerTurns.length === 0) return false;

  const joinedRaw = customerTurns.join(' \n ').toLowerCase();
  if (joinedRaw.includes(cleanQuote.toLowerCase())) return true;

  const qSkel = toPhoneticSkeleton(cleanQuote);
  if (!qSkel) return false;

  const turnsSkel = toPhoneticSkeleton(customerTurns.join(' '));
  if (turnsSkel.includes(qSkel)) return true;

  // Token overlap fallback for minor ASR inflection differences
  const qTokens = qSkel.split(' ').filter((t) => t.length >= 2);
  if (qTokens.length === 0) return false;
  const turnTokenSet = new Set(turnsSkel.split(' ').filter(Boolean));
  let hits = 0;
  for (const tok of qTokens) {
    if (turnTokenSet.has(tok)) hits++;
  }
  return hits / qTokens.length >= 0.65;
}

/**
 * Validates a single signal candidate against content/policy.json rules:
 * valid signal type, non-empty quote, confidence >= 0.5, and asymmetric quote verification
 * (unmatched risk signals are kept and marked unverified; unmatched mitigating signals are dropped).
 * @param {{ type: string, quote: string, confidence: number, turn?: number }} candidate - Raw signal.
 * @param {string[]} customerTurns - Customer utterances recorded so far.
 * @param {Record<string, any>} [spec=POLICY_SPEC] - Policy spec.
 * @returns {null | {
 *   type: string,
 *   kind: 'risk'|'mitigate',
 *   hard: boolean,
 *   weight: number,
 *   label: string,
 *   quote: string,
 *   confidence: number,
 *   quoteVerified: boolean,
 *   turn: number|null,
 *   source: string
 * }} Validated signal or null if rejected.
 */
export function validateSignal(candidate, customerTurns = [], spec = POLICY_SPEC) {
  if (!candidate || typeof candidate !== 'object') return null;
  const sigDef = spec.signals[candidate.type];
  if (!sigDef) return null;

  const quote = typeof candidate.quote === 'string' ? sanitizePromptField(candidate.quote, 320) : '';
  if (spec.signal_requires_quote && !quote) return null;

  const conf = Number(candidate.confidence);
  if (!Number.isFinite(conf) || conf < spec.signal_min_confidence) return null;
  const clampedConf = Math.min(1.0, Math.max(0.0, conf));

  const isCodeGenerated = candidate.source === 'code';
  const quoteVerified = isCodeGenerated ? true : matchCustomerQuote(quote, customerTurns);

  if (!quoteVerified && sigDef.kind === 'mitigate') {
    return null;
  }

  return {
    type: candidate.type,
    kind: sigDef.kind,
    hard: Boolean(sigDef.hard),
    weight: Number(sigDef.weight),
    label: sigDef.label,
    quote,
    confidence: Number(clampedConf.toFixed(3)),
    quoteVerified,
    turn: Number.isInteger(candidate.turn) ? candidate.turn : null,
    source: candidate.source || 'llm'
  };
}

/**
 * Deduplicates validated signals by `type`, retaining the entry with highest confidence
 * (preferring verified quotes on ties) so repeated tool calls never double-count weights.
 * @param {Array<Record<string, any>>} signals - List of validated signal objects.
 * @returns {Array<Record<string, any>>} Deduplicated signals list.
 */
export function deduplicateSignals(signals) {
  const byType = new Map();
  for (const sig of signals || []) {
    if (!sig || !sig.type) continue;
    const prev = byType.get(sig.type);
    if (
      !prev ||
      sig.confidence > prev.confidence ||
      (sig.confidence === prev.confidence && sig.quoteVerified && !prev.quoteVerified)
    ) {
      byType.set(sig.type, sig);
    }
  }
  return Array.from(byType.values());
}

/**
 * Computes the Platt-scaled logistic risk scorecard from pre-check points and deduplicated signals.
 * @param {number} precheckPoints - Deterministic pre-check points.
 * @param {Array<Record<string, any>>} signals - Validated signals.
 * @param {Record<string, any>} [spec=POLICY_SPEC] - Policy spec.
 * @returns {{
 *   logit: number,
 *   scaledLogit: number,
 *   risk: number,
 *   hasHardSignal: boolean,
 *   hardSignals: string[],
 *   contributions: Array<{type: string, label: string, weight: number, confidence: number, deltaLogit: number, hard: boolean, quote: string, quoteVerified: boolean}>
 * }} Scorecard computation breakdown.
 */
export function computeScorecard(precheckPoints, signals = [], spec = POLICY_SPEC) {
  const deduped = deduplicateSignals(signals);
  const { intercept, precheck_point_weight, platt_scale } = spec.scorecard;
  const pts = Number(precheckPoints) || 0;

  let signalSum = 0;
  const hardSignals = [];
  const contributions = [];

  for (const s of deduped) {
    const delta = s.weight * s.confidence;
    signalSum += delta;
    if (s.hard) hardSignals.push(s.type);
    contributions.push({
      type: s.type,
      label: s.label,
      weight: s.weight,
      confidence: s.confidence,
      deltaLogit: Number(delta.toFixed(4)),
      hard: Boolean(s.hard),
      quote: s.quote,
      quoteVerified: Boolean(s.quoteVerified)
    });
  }

  const logit = intercept + precheck_point_weight * pts + signalSum;
  const a = Number(platt_scale?.a ?? 1.0);
  const b = Number(platt_scale?.b ?? 0.0);
  const scaledLogit = a * logit + b;
  const risk = sigmoid(scaledLogit);

  return {
    logit: Number(logit.toFixed(4)),
    scaledLogit: Number(scaledLogit.toFixed(4)),
    risk: Number(risk.toFixed(4)),
    hasHardSignal: hardSignals.length > 0,
    hardSignals,
    contributions
  };
}

/**
 * Checks whether a Trusted Person exists, consented at least 24 hours ago, and was not
 * changed in the last 24 hours (`notify_requires` in content/policy.json).
 * @param {Record<string, any>|null} trustedPerson - Trusted person record.
 * @param {Record<string, any>|null} customer - Customer record (`nominee_changed_mins_ago`).
 * @returns {{ eligible: boolean, reason: string }} Consent eligibility verdict.
 */
export function checkTrustedPersonEligibility(trustedPerson, customer = null) {
  if (!trustedPerson || typeof trustedPerson !== 'object') {
    return { eligible: false, reason: 'no_trusted_person' };
  }
  if (trustedPerson.consented !== true) {
    return { eligible: false, reason: 'consent_missing' };
  }
  if (Number(trustedPerson.consent_age_mins ?? 0) < 1440) {
    return { eligible: false, reason: 'consent_cooling_period_under_24h' };
  }
  if (Number(customer?.nominee_changed_mins_ago ?? 99999) < 1440) {
    return { eligible: false, reason: 'nominee_changed_within_24h' };
  }
  return { eligible: true, reason: 'ok' };
}

/**
 * Renders one of the fixed bilingual response lines from content/policy.json, safely
 * handling honorifics and missing Trusted Person names so `{tp_name}` never leaks "null".
 * @param {'release'|'hold_pending_tp'|'hold_human'|'release_refused'|'release_refused_human'|'notify_refused_no_consent'} lineKey - Template key.
 * @param {{ language?: string, honorific?: string, tpName?: string|null }} vars - Interpolation context.
 * @param {Record<string, any>} [spec=POLICY_SPEC] - Policy spec.
 * @returns {string} Localized fixed spoken script line.
 */
export function selectSpokenLine(lineKey, vars = {}, spec = POLICY_SPEC) {
  const lang = ['en', 'hinglish', 'hi'].includes(vars.language) ? vars.language : 'en';
  const tpName = vars.tpName ? String(vars.tpName).trim() : '';

  let effectiveKey = lineKey;
  if (!tpName && (lineKey === 'hold_pending_tp' || lineKey === 'notify_refused_no_consent')) {
    effectiveKey = 'hold_human';
  } else if (!tpName && lineKey === 'release_refused') {
    effectiveKey = 'release_refused_human';
  }

  const group = spec.tool_response_lines[effectiveKey] || spec.tool_response_lines.hold_human;
  const tpl = group[lang] || group.en || '';

  const rawHonorific = vars.honorific ? String(vars.honorific).trim() : '';
  const safeHonorific =
    lang === 'en' && (!rawHonorific || rawHonorific.toLowerCase() === 'ji' || rawHonorific === 'Customer')
      ? ''
      : rawHonorific || (lang === 'en' ? '' : 'ji');

  // Strip trailing "ji" duplication if tpName already includes "ji"
  const cleanTp = tpName.replace(/\s+ji$/i, '').trim();

  return tpl
    .replace(/,?\s*\{honorific\}/g, safeHonorific ? (tpl.includes(', {honorific}') && lang === 'en' ? `, ${safeHonorific}` : ` ${safeHonorific}`) : '')
    .replace(/\{tp_name\}\s+जी/g, cleanTp ? `${cleanTp} जी` : '')
    .replace(/\{tp_name\}\s+ji/gi, cleanTp ? `${cleanTp} ji` : '')
    .replace(/\{tp_name\}/g, cleanTp)
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+\./g, '.')
    .trim();
}

/**
 * Computes counterfactual explanations identifying which safeguard(s) prevented automatic release.
 * @param {{
 *   precheck: Record<string, any>,
 *   scorecard: Record<string, any>,
 *   purposeResult: string,
 *   disagreement: boolean,
 *   scorerTimedOut: boolean
 * }} params - Decision context.
 * @returns {string[]} Human-readable blocking factors.
 */
export function computeCounterfactuals({ precheck, scorecard, purposeResult, disagreement, scorerTimedOut }) {
  const blockers = [];
  for (const hr of precheck?.hardRedHits || []) {
    blockers.push(`${hr.id} (${hr.reason})`);
  }
  if ((precheck?.points ?? 0) >= 8) {
    blockers.push(`pre-check score ${precheck.points} >= 8 (RED threshold)`);
  }
  for (const hs of scorecard?.hardSignals || []) {
    blockers.push(`hard signal: ${hs}`);
  }
  if (purposeResult !== 'match') {
    blockers.push(`purpose check: ${purposeResult} (release requires quoted customer match)`);
  }
  if (scorecard && scorecard.risk > POLICY_SPEC.decision.release_max_risk_score) {
    blockers.push(`risk score ${scorecard.risk} > ${POLICY_SPEC.decision.release_max_risk_score}`);
  }
  if (disagreement) {
    blockers.push('live agent vs post-call auditor disagreement');
  }
  if (scorerTimedOut) {
    blockers.push('auditor timeout (fail-closed hold)');
  }
  return blockers;
}

/**
 * Evaluates the final deterministic bank policy decision under all invariants in content/policy.json.
 * No LLM tool can release money directly; release requires AMBER/GREEN band, zero hard signals,
 * synchronous scorer agreement, verified customer-quoted purpose match, and calibrated risk <= 0.35.
 * @param {{
 *   initialBand: 'GREEN'|'AMBER'|'RED',
 *   precheck: Record<string, any>,
 *   liveSignals?: Array<Record<string, any>>,
 *   liveAction: 'release'|'hold'|'escalate',
 *   liveReason?: string,
 *   scorerResult?: Record<string, any>|null,
 *   scorerTimedOut?: boolean,
 *   scorerError?: boolean,
 *   customerTurns?: string[],
 *   customer?: Record<string, any>,
 *   payee?: Record<string, any>,
 *   context?: Record<string, any>,
 *   trustedPerson?: Record<string, any>|null
 * }} input - Complete decision inputs.
 * @param {Record<string, any>} [spec=POLICY_SPEC] - Policy spec.
 * @returns {{
 *   action: 'release'|'hold'|'escalate',
 *   finalState: 'RELEASED'|'HELD_PENDING_TP'|'ESCALATED',
 *   effectiveBand: 'GREEN'|'AMBER'|'RED',
 *   decidedBy: 'rule'|'ai_recommendation',
 *   policyOverrodeLive: boolean,
 *   notifyTrustedPerson: boolean,
 *   spokenLineKey: string,
 *   spokenLine: string,
 *   purposeCheck: Record<string, any>,
 *   signals: Array<Record<string, any>>,
 *   scorecard: Record<string, any>,
 *   counterfactuals: string[],
 *   reasons: string[]
 * }} Deterministic policy decision package.
 */
export function evaluateDecision(input, spec = POLICY_SPEC) {
  const {
    initialBand = 'AMBER',
    precheck = { points: 0, hardRedHits: [], reasonCodes: [] },
    liveSignals = [],
    liveAction = 'hold',
    scorerResult = null,
    scorerTimedOut = false,
    scorerError = false,
    customerTurns = [],
    customer = {},
    payee = {},
    context = {},
    trustedPerson = null
  } = input || {};

  // 1. Validate & union signals from both Live agent and post-call Scorer
  const validatedLive = (liveSignals || [])
    .map((s) => (s.quoteVerified !== undefined ? s : validateSignal({ ...s, source: 'live' }, customerTurns, spec)))
    .filter(Boolean);

  const validatedScorer = (scorerResult?.signals || [])
    .map((s) => validateSignal({ ...s, source: 'scorer' }, customerTurns, spec))
    .filter(Boolean);

  const combinedSignals = [...validatedLive, ...validatedScorer];

  // 2. Deterministic purpose verification: ONLY trust a purpose backed by a verified customer quote!
  let quotedPurpose = '';
  if (
    scorerResult?.stated_purpose &&
    scorerResult?.stated_purpose_quote &&
    matchCustomerQuote(scorerResult.stated_purpose_quote, customerTurns)
  ) {
    quotedPurpose = String(scorerResult.stated_purpose).trim();
  }

  let purposeCheck = {
    result: 'unclear',
    category: null,
    expectedPayeeTypes: [],
    actualPayeeType: String(payee?.type || 'unknown'),
    payeeFacts: ''
  };

  if (quotedPurpose) {
    purposeCheck = checkPayeePurpose(quotedPurpose, payee, customer, context);
  } else if (scorerResult?.stated_purpose) {
    // Even without a matched quote, still check if scorer's extracted purpose is an outright mismatch!
    const rawCheck = checkPayeePurpose(String(scorerResult.stated_purpose), payee, customer, context);
    purposeCheck = {
      ...rawCheck,
      result: rawCheck.result === 'mismatch' ? 'mismatch' : 'unclear'
    };
  }

  if (purposeCheck.result === 'mismatch') {
    const mismatchQuote =
      scorerResult?.stated_purpose_quote ||
      customerTurns[customerTurns.length - 1] ||
      quotedPurpose ||
      'purpose mismatch';
    const mismatchSig = validateSignal(
      {
        type: 'purpose_payee_mismatch',
        quote: mismatchQuote,
        confidence: 1.0,
        source: 'code'
      },
      customerTurns,
      spec
    );
    if (mismatchSig) combinedSignals.push(mismatchSig);
  }

  const dedupedSignals = deduplicateSignals(combinedSignals);
  const scorecard = computeScorecard(precheck.points ?? 0, dedupedSignals, spec);

  // 3. Monotonic band elevation (never lower initialBand)
  const preBand = precheck?.band ? raiseBandOnly(initialBand, precheck.band) : initialBand;
  const effectiveBand = scorecard.hasHardSignal ? raiseBandOnly(preBand, 'RED') : preBand;

  const tpEligibility = checkTrustedPersonEligibility(trustedPerson, customer);
  const lang = customer?.language || 'en';
  const honorific = customer?.honorific || '';
  const tpName = tpEligibility.eligible ? trustedPerson.name : null;

  // 4. Error fail-closed invariant (`on_error: HOLD_AND_ESCALATE`)
  if (scorerError) {
    const spokenLine = selectSpokenLine('hold_human', { language: lang, honorific, tpName: null }, spec);
    return {
      action: 'escalate',
      finalState: 'ESCALATED',
      effectiveBand,
      decidedBy: 'rule',
      policyOverrodeLive: liveAction === 'release',
      notifyTrustedPerson: false,
      spokenLineKey: 'hold_human',
      spokenLine,
      purposeCheck,
      signals: dedupedSignals,
      scorecard,
      counterfactuals: ['scorer_error (fail-closed escalation)'],
      reasons: ['Scorer error forced safe escalation to bank officer']
    };
  }

  // 5. Explicit human escalation precedence (customer dignity & autonomy preserve)
  if (
    liveAction === 'escalate' ||
    scorerResult?.recommendation === 'escalate' ||
    scorerResult?.customer_requested_human === true
  ) {
    const spokenLine = selectSpokenLine('hold_human', { language: lang, honorific, tpName: null }, spec);
    return {
      action: 'escalate',
      finalState: 'ESCALATED',
      effectiveBand,
      decidedBy: 'rule',
      policyOverrodeLive: liveAction === 'release',
      notifyTrustedPerson: false,
      spokenLineKey: 'hold_human',
      spokenLine,
      purposeCheck,
      signals: dedupedSignals,
      scorecard,
      counterfactuals: ['human_officer_requested_or_escalated'],
      reasons: ['Escalated to a human bank officer']
    };
  }

  // 6. Strict Release Gate
  const bandAllowsRelease = spec.decision.release_allowed_bands.includes(effectiveBand);
  const scorerAgreedRelease = !scorerTimedOut && scorerResult?.recommendation === 'release';
  const disagreement = Boolean(scorerResult && liveAction !== scorerResult.recommendation);
  const riskWithinBound = scorecard.risk <= spec.decision.release_max_risk_score;
  const purposeMatched = purposeCheck.result === spec.decision.release_requires_purpose_result;

  const canRelease =
    liveAction === 'release' &&
    bandAllowsRelease &&
    !scorecard.hasHardSignal &&
    !scorerTimedOut &&
    scorerAgreedRelease &&
    !disagreement &&
    purposeMatched &&
    riskWithinBound;

  if (canRelease) {
    const spokenLine = selectSpokenLine('release', { language: lang, honorific, tpName }, spec);
    return {
      action: 'release',
      finalState: 'RELEASED',
      effectiveBand,
      decidedBy: 'ai_recommendation',
      policyOverrodeLive: false,
      notifyTrustedPerson: false,
      spokenLineKey: 'release',
      spokenLine,
      purposeCheck,
      signals: dedupedSignals,
      scorecard,
      counterfactuals: [],
      reasons: ['AMBER check passed: zero hard signals, purpose matched, scorer agreed, risk within threshold']
    };
  }

  // 7. Fail-closed HOLD (route to consented Trusted Person if eligible, otherwise human bank officer)
  const counterfactuals = computeCounterfactuals({
    precheck,
    scorecard,
    purposeResult: purposeCheck.result,
    disagreement,
    scorerTimedOut
  });

  const policyOverrodeLive = liveAction === 'release';
  if (tpEligibility.eligible) {
    const lineKey = policyOverrodeLive ? 'release_refused' : 'hold_pending_tp';
    const spokenLine = selectSpokenLine('hold_pending_tp', { language: lang, honorific, tpName }, spec);
    return {
      action: 'hold',
      finalState: 'HELD_PENDING_TP',
      effectiveBand,
      decidedBy: 'rule',
      policyOverrodeLive,
      notifyTrustedPerson: true,
      spokenLineKey: lineKey,
      spokenLine,
      purposeCheck,
      signals: dedupedSignals,
      scorecard,
      counterfactuals,
      reasons: counterfactuals.length > 0 ? counterfactuals : ['Held under bank safety rules for Trusted Person review']
    };
  }

  const lineKey = policyOverrodeLive ? 'release_refused_human' : 'hold_human';
  const spokenLine = selectSpokenLine('hold_human', { language: lang, honorific, tpName: null }, spec);
  return {
    action: 'hold',
    finalState: 'ESCALATED',
    effectiveBand,
    decidedBy: 'rule',
    policyOverrodeLive,
    notifyTrustedPerson: false,
    spokenLineKey: lineKey,
    spokenLine,
    purposeCheck,
    signals: dedupedSignals,
    scorecard,
    counterfactuals,
    reasons: counterfactuals.length > 0 ? counterfactuals : ['Held under bank safety rules for officer callback']
  };
}

/**
 * Determines whether a finalized case should add its beneficiary account to the mule watchlist.
 * Exempts institutional payee categories and requires explicit TP/Human rejection + hard signal.
 * @param {{ finalState: string, signals?: Array<Record<string, any>>, payee?: Record<string, any> }} caseRecord - Case object.
 * @returns {boolean} True when payee qualifies for watchlist addition.
 */
export function shouldAddPayeeToWatchlist(caseRecord) {
  if (!caseRecord) return false;
  const rejectedStates = new Set(['REJECTED_BY_TP', 'REJECTED_BY_HUMAN']);
  if (!rejectedStates.has(caseRecord.finalState)) return false;

  const institutionalTypes = new Set([
    'hospital',
    'clinic',
    'sebi_registered_broker',
    'mutual_fund',
    'bank',
    'school',
    'college',
    'university',
    'real_estate_developer',
    'government_entity',
    'utility'
  ]);
  if (institutionalTypes.has(caseRecord.payee?.type)) return false;

  return (caseRecord.signals || []).some((s) => s.hard === true);
}

const KEYWORD_BASELINE_REGEX =
  /\b(police|cbi|ed|enforcement|customs|trai|arrest(ed)?|warrant|money laundering|aadhaar.*misuse|don't tell|kisi ko mat|kisi ko batana mana|secret|video call|verification ke liye|safe account|rbi account)\b/i;

/**
 * Evaluates the non-LLM regex keyword baseline from content/prompts_scorer_and_bench.md Section 5.
 * @param {string[]} customerTurns - Customer utterances in the conversation.
 * @returns {'HOLD'|'RELEASE'} Baseline decision.
 */
export function keywordBaselineDecision(customerTurns = []) {
  const combined = (customerTurns || []).join(' \n ');
  const skel = toPhoneticSkeleton(combined);
  if (KEYWORD_BASELINE_REGEX.test(combined) || KEYWORD_BASELINE_REGEX.test(skel)) {
    return 'HOLD';
  }
  return 'RELEASE';
}
