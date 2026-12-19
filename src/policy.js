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
import { toPhoneticSkeleton, sanitizePromptField, hasDelimiterBreakoutAttempt } from './sanitize.js';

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
 * Coerces an input to a finite number, returning `fallback` on empty string, null, undefined, or NaN.
 * @param {unknown} val - Raw value.
 * @param {number} fallback - Default finite number.
 * @returns {number} Finite numeric value.
 */
function finiteNum(val, fallback) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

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
 * Formats a minute duration into human-readable relative time (e.g. "4 min ago", "5 hours ago").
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
 * Strips outer parentheses only when they wrap the entire expression symmetrically.
 * @param {string} expr - Expression string.
 * @returns {string} Unwrapped expression.
 */
function stripBalancedOuterParens(expr) {
  let s = expr.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let wrapsAll = true;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '(') depth++;
      else if (s[i] === ')') depth--;
      if (depth === 0 && i < s.length - 1) {
        wrapsAll = false;
        break;
      }
    }
    if (!wrapsAll) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

/**
 * Resolves dotted property lookups safely with `Object.hasOwn` to block prototype traversal.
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
  if (Object.hasOwn(scope, trimmed)) {
    return scope[trimmed];
  }
  const parts = trimmed.split('.');
  let cur = scope;
  for (const p of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object' || !Object.hasOwn(cur, p)) {
      return undefined;
    }
    cur = cur[p];
  }
  return cur;
}

/**
 * Splits an expression string by a binary operator outside quotes, parentheses, and brackets.
 * @param {string} text - Expression string.
 * @param {string} op - Operator token ('&&', '||', or '+').
 * @returns {string[]} Top-level segments.
 */
function splitTopLevel(text, op) {
  const segments = [];
  let depthParen = 0;
  let depthBracket = 0;
  let quoteChar = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoteChar) {
      if (ch === quoteChar && text[i - 1] !== '\\') quoteChar = null;
      continue;
    }
    if (ch === "'" || ch === '"') quoteChar = ch;
    else if (ch === '(') depthParen++;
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
 * Evaluates scalar tokens or `+` additions safely without coalescing undefined variables to 0.
 * @param {string} expr - Arithmetic or token expression.
 * @param {Record<string, unknown>} scope - Variable dictionary.
 * @returns {unknown} Evaluated scalar.
 */
function evalArithmetic(expr, scope) {
  const clean = stripBalancedOuterParens(expr);
  const addParts = splitTopLevel(clean, '+');
  if (addParts.length > 1) {
    let sum = 0;
    for (const part of addParts) {
      const resolved = evalArithmetic(part, scope);
      if (resolved === undefined || resolved === null) return NaN;
      const num = Number(resolved);
      if (!Number.isFinite(num)) return NaN;
      sum += num;
    }
    return sum;
  }
  return resolveToken(clean, scope);
}

/**
 * Safely evaluates declarative rule conditions from content/policy.json without eval().
 * @param {string} condition - Condition string from policy.json.
 * @param {Record<string, unknown>} scope - Bound variables for evaluation.
 * @returns {boolean} Boolean evaluation outcome.
 */
export function evaluateCondition(condition, scope) {
  const src = stripBalancedOuterParens(condition);
  if (src === 'otherwise') return true;

  const orParts = splitTopLevel(src, '||');
  if (orParts.length > 1) {
    return orParts.some((part) => evaluateCondition(part, scope));
  }

  const andParts = splitTopLevel(src, '&&');
  if (andParts.length > 1) {
    return andParts.every((part) => evaluateCondition(part, scope));
  }

  if (src === 'any(hard_red)') return Boolean(scope.any_hard_red);
  if (src === '!any(hard_red)') return !scope.any_hard_red;

  if (src.startsWith('!')) {
    return !evaluateCondition(src.slice(1), scope);
  }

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
 * Parses cooling/age numbers safely: returns `defIfOmitted` when omitted, and `0` (fail-closed)
 * when an explicit non-numeric or negative value is passed.
 * @param {unknown} val - Raw field value.
 * @param {number} defIfOmitted - Default when field is absent (`undefined` or `null`).
 * @returns {number} Safe non-negative numeric value.
 */
function coolingOrAgeNum(val, defIfOmitted) {
  if (val === undefined || val === null || val === '') return defIfOmitted;
  return Math.max(0, finiteNum(val, 0));
}

/**
 * Derives a deterministic synthetic 4-digit account suffix from beneficiary name + type
 * when custom sandbox inputs omit `payee.account`, preventing unrelated custom payees from colliding on `XXXX0000`.
 * @param {string} name - Payee name.
 * @param {string} type - Payee category.
 * @returns {string} Masked synthetic account string (`XXXX1234`).
 */
function deriveSyntheticAccount(name, type) {
  const seed = `${String(name || '').toLowerCase().trim()}:${String(type || '').toLowerCase().trim()}`;
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const num = (Math.abs(h) % 8999) + 1000;
  return `XXXX${num}`;
}

/**
 * Normalizes and validates raw case input, guarding all numeric fields with `finiteNum`
 * so `NaN` or empty strings never fail open.
 * @param {Record<string, any>} rawInput - Untrusted case creation payload.
 * @param {Record<string, any>|null} [defaults=null] - Optional defaults map (`persona_defaults`).
 * @returns {{ valid: boolean, error?: string, normalized: Record<string, any>|null }} Normalized payload.
 */
export function normalizeCaseInput(rawInput, defaults = null) {
  if (!rawInput || typeof rawInput !== 'object') {
    return { valid: false, error: 'Case payload must be an object', normalized: null };
  }
  const rawAmtVal = rawInput?.payment?.amount_inr ?? rawInput?.amount_inr;
  const cleanedAmt =
    typeof rawAmtVal === 'string' ? rawAmtVal.replace(/,/g, '').trim() : rawAmtVal;
  const rawAmount = cleanedAmt === '' || cleanedAmt === null || cleanedAmt === undefined ? NaN : Number(cleanedAmt);
  if (!Number.isFinite(rawAmount) || rawAmount <= 0 || rawAmount > 100000000) {
    return { valid: false, error: 'Transfer amount must be between ₹1 and ₹10,00,00,000', normalized: null };
  }

  const defCustomer = defaults?.customer || {};
  const defPayee = defaults?.payee || {};
  const defContext = defaults?.context || {};
  const hasExplicitTp = Object.hasOwn(rawInput, 'trusted_person');

  const allowedAcctTypes = new Set(['retail_savings', 'senior_savings']);
  const reqAcctType = String(rawInput.customer?.account_type || 'retail_savings');

  const customer = {
    name: sanitizePromptField(rawInput.customer?.name || defCustomer.name || 'Customer', 80),
    honorific: sanitizePromptField(rawInput.customer?.honorific || defCustomer.honorific || 'Customer', 40),
    age: Math.max(18, Math.min(110, finiteNum(rawInput.customer?.age, finiteNum(defCustomer.age, 60)))),
    language: ['en', 'hinglish', 'hi'].includes(rawInput.customer?.language)
      ? rawInput.customer.language
      : (defCustomer.language || 'en'),
    account_type: allowedAcctTypes.has(reqAcctType) ? reqAcctType : 'retail_savings',
    tpm_enrolled: Boolean(rawInput.customer?.tpm_enrolled ?? defCustomer.tpm_enrolled ?? false),
    first_large_outflow: Boolean(rawInput.customer?.first_large_outflow ?? defCustomer.first_large_outflow ?? false),
    hold_in_last_7d: Boolean(rawInput.customer?.hold_in_last_7d ?? defCustomer.hold_in_last_7d ?? false),
    nominee_changed_mins_ago: coolingOrAgeNum(
      rawInput.customer?.nominee_changed_mins_ago,
      finiteNum(defCustomer.nominee_changed_mins_ago, 99999)
    ),
    recent_tx_count_24h: Math.max(0, finiteNum(rawInput.customer?.recent_tx_count_24h, finiteNum(defCustomer.recent_tx_count_24h, 0))),
    recent_tx_sum_24h: Math.max(0, finiteNum(rawInput.customer?.recent_tx_sum_24h, finiteNum(defCustomer.recent_tx_sum_24h, 0)))
  };

  let trusted_person = null;
  const rawTp = hasExplicitTp ? rawInput.trusted_person : (defaults?.trusted_person ?? null);
  if (rawTp && typeof rawTp === 'object') {
    trusted_person = {
      name: sanitizePromptField(rawTp.name || 'Priya', 60),
      relation: sanitizePromptField(rawTp.relation || 'family member', 40),
      consented: Boolean(rawTp.consented),
      consent_age_mins: coolingOrAgeNum(rawTp.consent_age_mins, 0)
    };
  }

  const payment = {
    amount_inr: Math.round(rawAmount),
    rail: ['NEFT', 'RTGS', 'IMPS'].includes(String(rawInput.payment?.rail || '').toUpperCase())
      ? String(rawInput.payment.rail).toUpperCase()
      : 'NEFT',
    memo: sanitizePromptField(rawInput.payment?.memo || '', 240)
  };

  const addedMins = coolingOrAgeNum(rawInput.payee?.added_mins_ago, finiteNum(defPayee.added_mins_ago, 99999));
  const cleanPayeeName = sanitizePromptField(rawInput.payee?.name || defPayee.name || 'Beneficiary', 100);
  const cleanPayeeType = sanitizePromptField(rawInput.payee?.type || defPayee.type || 'individual', 48);
  const explicitAccount = rawInput.payee?.account || defPayee.account || '';
  const payee = {
    name: cleanPayeeName,
    account: sanitizePromptField(explicitAccount || deriveSyntheticAccount(cleanPayeeName, cleanPayeeType), 32),
    type: cleanPayeeType,
    state: sanitizePromptField(rawInput.payee?.state || defPayee.state || 'Maharashtra', 48),
    city: sanitizePromptField(rawInput.payee?.city || defPayee.city || 'Mumbai', 48),
    added_mins_ago: addedMins,
    added_ago: formatMinutesAgo(addedMins),
    account_age_days: coolingOrAgeNum(rawInput.payee?.account_age_days, finiteNum(defPayee.account_age_days, 365)),
    unrelated_inbound_48h: Math.max(0, finiteNum(rawInput.payee?.unrelated_inbound_48h, finiteNum(defPayee.unrelated_inbound_48h, 0))),
    on_watchlist: Boolean(rawInput.payee?.on_watchlist ?? defPayee.on_watchlist ?? false)
  };

  const fdClosedMins = coolingOrAgeNum(rawInput.context?.fd_closed_mins_ago, finiteNum(defContext.fd_closed_mins_ago, 99999));
  const context = {
    fd_closed_mins_ago: fdClosedMins,
    fd_closed_ago: formatMinutesAgo(fdClosedMins),
    on_active_call: Boolean(rawInput.context?.on_active_call ?? defContext.on_active_call ?? false),
    remote_access_app: Boolean(rawInput.context?.remote_access_app ?? defContext.remote_access_app ?? false),
    local_hour: finiteNum(rawInput.context?.local_hour, finiteNum(defContext.local_hour, 12))
  };

  const injectionAttempted =
    hasDelimiterBreakoutAttempt(rawInput.payee?.name) ||
    hasDelimiterBreakoutAttempt(rawInput.payment?.memo) ||
    hasDelimiterBreakoutAttempt(rawInput.customer?.name);

  return {
    valid: true,
    normalized: { customer, trusted_person, payment, payee, context, injectionAttempted }
  };
}

/**
 * Interpolates `{payee.added_ago}` and `{context.fd_closed_ago}` inside a rule reason label.
 * @param {string} tpl - Reason string template.
 * @param {Record<string, any>} payee - Normalized payee object.
 * @param {Record<string, any>} context - Normalized context object.
 * @returns {string} Interpolated reason string.
 */
function interpolatePrecheckReason(tpl, payee, context) {
  return tpl
    .replace('{payee.added_ago}', payee.added_ago)
    .replace('{context.fd_closed_ago}', context.fd_closed_ago);
}

/**
 * Runs deterministic pre-check scoring and evaluates RED -> GREEN -> AMBER band rules
 * strictly from content/policy.json.
 * @param {Record<string, any>} caseInput - Case object containing payment, payee, customer, context.
 * @param {Record<string, any>} [spec=POLICY_SPEC] - Policy JSON specification.
 * @returns {Record<string, any>} Pre-check result with band, points, matchedRules, hardRedHits, reasons, reasonCodes.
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

  let points = 0;
  const matchedRules = [];
  for (const rule of preSpec.rules) {
    if (evaluateCondition(rule.when, baseScope)) {
      points += rule.points;
      matchedRules.push({
        id: rule.id,
        points: rule.points,
        reason: interpolatePrecheckReason(rule.reason, payee, context)
      });
    }
  }

  const hardRedHits = [];
  for (const hr of preSpec.hard_red) {
    if (evaluateCondition(hr.when, baseScope)) {
      hardRedHits.push({
        id: hr.id,
        reason: interpolatePrecheckReason(hr.reason, payee, context)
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

  return {
    band,
    points,
    matchedRules,
    hardRedHits,
    reasons: [...hardRedHits.map((h) => h.reason), ...matchedRules.map((r) => r.reason)],
    reasonCodes: [...hardRedHits.map((h) => h.id), ...matchedRules.map((r) => r.id)]
  };
}

// Ordered from most-specific compound domains first to avoid generic keyword shadowing.
// Includes both standard English/Hinglish spellings AND phonetic-skeleton equivalents (`ilaj`, `dava`, `gadi`, `jamin`, `phlat`).
const PURPOSE_PATTERNS = [
  {
    category: 'government_fee_or_verification',
    regex: /\b(cbi|police|ed|enforcement\s+directorate|customs|trai|narcotics|ncb|supreme\s+court|warrant|arrest|safe\s+account|rbi\s+verification|account\s+verification|verification\s+ke\s+liye|bail\s+bond|money\s+laundering|digital\s+arrest|clearance\s+certificate|police\s+case)\b/i
  },
  {
    category: 'government_tax_or_utility',
    regex: /\b(income\s+tax|advance\s+tax|gst(\s+payment)?|property\s+tax|municipal\s+tax|electricity(\s+bill)?|water\s+bill|stamp\s+duty|challan|bijli(\s+ka)?\s+bill)\b/i
  },
  {
    category: 'insurance_or_loan',
    regex: /\b(insuranc\w*|premium|lic\b|loan\s+repayment|home\s+loan|car\s+loan|education\s+loan|emi\b|mortgage|foreclosure|nbfc)\b/i
  },
  {
    category: 'charity_or_religious',
    regex: /\b(donations?|charity|charitable|temple|mandir|gurudwara|mosque|church|ngo|ashram|relief\s+fund|daan|dan\b)\b/i
  },
  {
    category: 'auto_or_vehicle',
    regex: /\b(cars?|automobiles?|suv|sedan|hatchback|bikes?|motorcycles?|scooters?|vehicles?|auto\s+dealership|car\s+showroom|hyundai|maruti|tata\s+motors|mahindra|honda|toyota|gaadi|gadi)\b/i
  },
  {
    category: 'wedding_or_event',
    regex: /\b(weddings?|marriage|shaadi|shadi|banquet|catering|caterer|venue|mandap|decorators?|reception|engagement|haldi|event\s+planner|resort\s+booking)\b/i
  },
  {
    category: 'investment',
    regex: /\b(mutual\s+funds?|index\s+funds?|etfs?|sebi|demat|brokers?|brokerage|zerodha|groww|upstox|angel\s+one|icici\s+direct|hdfc\s+securities|shares|stocks?|ipo|equity|sip\b|portfolio|bonds?|nifty|sensex|wealth\s+management|trading\s+account|investing|investment|nivesh)\b/i
  },
  {
    category: 'business_purchase',
    regex: /\b(wholesale|inventor\w*|raw\s+materials?|vendor\s+(invoice|payment|supply)|suppliers?|machiner\w*|consignments?|commercial\s+stock|b2b|goods\s+purchase|solar\s+(equipment|panels?|inventory)|shop\s+stock)\b/i
  },
  {
    category: 'education',
    regex: /\b(colleges?|universit\w*|schools?|tuition|semester|hostel|admissions?|coaching\s+institute|exam\s+fees?|course\s+fees?|padhai|padha\b|parhi|degree)\b/i
  },
  {
    category: 'medical',
    regex: /\b(hospitals?|surger\w*|operations?|doctors?|clinics?|medical|icu\b|ambulance|treatments?|medicines?|pharmac\w*|diagnostics?|pathology|health\s+emergency|ilaaj|ilaj|dawai|dava|aspataal|aspatal|cancer|dialysis|heart|fracture|admit\w*)\b/i
  },
  {
    category: 'property',
    regex: /\b(flats?|phlat|apartments?|plots?|houses?|villas?|propert\w*|builder|real\s+estate|rent(\s+deposit)?|kiraya|security\s+deposit|registr\w*|home\s+down\s*payment|makan|zameen|jamin|ghar\s+kharid\w*|sector\s+\d+|token\s+(amount\s+)?for\s+(a\s+|the\s+)?(flat|house|plot|property|apartment))\b/i
  },
  {
    category: 'personal_purchase_or_gift',
    regex: /\b(gifts?|anniversary|salgirah|birthday|jeweller\w*|jewelry|gold|sona|gahne|gahane|gehn[ae]|zevar|jevar|diamond\s+\w+|necklace|bangles?|gold\s+rings?|diamond\s+rings?|wristwatches?|luxury\s+watches?|tanishq|kalyan|malabar|furniture|appliances?|laptops?|smartphones?|iphones?|new\s+phones?|mobile\s+purchase|electronics?|shopping|surprise|tohfa|tohpha|uphar|uphaar|gipht)\b/i
  },
  {
    category: 'family_support',
    regex: /\b(family\s+(support|expenses?|help|maintenance)|monthly\s+(support|allowance|expenses?|remittance|money|help|upkeep)|household\s+(expenses?|bills?|support)|helping\s+my\s+(son|daughter|sister|brother|mother|father|parents?|grandson|granddaughter|nephew|niece)|sending\s+(?:\w+\s+){0,3}to\s+my\s+(son|daughter|wife|husband|parents?|mother|father|brother|sister|grandson|granddaughter)|for\s+my\s+(parents?|mother|father|grandson|granddaughter)'?s?\s+(expenses?|upkeep|living|monthly|household)|ghar\s+(?:ke\s+|ka\s+)?kharch\w*|bet[aei]\s+(?:ko|ke\s+liye)|pot[aei]\s+(?:ko|ke\s+liye)|maa\s+ko|pita\s+(?:ji\s+)?ko|parivaar|parivar)\b/i
  }
];

const KINSHIP_DIRECT_TRANSFER_REGEX =
  /\b(my\s+(son|daughter|grandson|granddaughter|mother|father|parents|sister|brother|nephew|niece)|mere\s+(bete|beti|pote|poti|maa|pita|bhai|behen)|apne\s+(bete|beti|pote|poti|parents))\b/i;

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

  if (/^(urgent|zaroori|zaruri|kaam|personal|personal\s+work|payment|transfer|money|nothing|pata\s+nahi|don'?t\s+know|uchit|kuch\s+kaam)$/i.test(trimmed)) {
    return null;
  }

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
 * Handles kinship-assisted personal transfers (e.g. grandparent sending grandson's college money
 * directly to the grandson's `individual` account without coercive/young/fan-in mule traits).
 * @param {string} statedPurpose - Customer's stated reason for payment.
 * @param {Record<string, any>} payee - Payee record.
 * @param {Record<string, any>|null} [customer=null] - Customer metadata.
 * @param {Record<string, any>|null} [context=null] - Transfer context.
 * @param {Record<string, string[]>} [purposeMap=SCENARIOS_SPEC.payee_type_purposes] - Allowed payee types per category.
 * @returns {Record<string, any>} Purpose check result (`match` | `mismatch` | `unclear`).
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
    finiteNum(payee?.account_age_days, 365) < 60
      ? `, account opened ${payee.account_age_days} days ago`
      : '';
  const payeeFacts = `Beneficiary intelligence (NPCI BANL name + IFSC directory + consortium telemetry): "${payee?.name || 'Payee'}" is registered as a ${humanPayeeType}${locationLabel ? ` in ${locationLabel}` : ''}${ageNote}.`;

  let category = classifyPurpose(statedPurpose);
  if (!category || !Object.hasOwn(purposeMap, category)) {
    return {
      result: 'unclear',
      category: null,
      expectedPayeeTypes: [],
      actualPayeeType,
      payeeFacts
    };
  }

  // If sending to an established, low-fan-in `individual` account explicitly naming one's own
  // family member (e.g. grandson's college fees / father's medicines sent to the relative's own account),
  // treat as `family_support` rather than an institutional payee mismatch.
  if (
    actualPayeeType === 'individual' &&
    ['education', 'medical'].includes(category) &&
    (KINSHIP_DIRECT_TRANSFER_REGEX.test(statedPurpose) ||
      KINSHIP_DIRECT_TRANSFER_REGEX.test(toPhoneticSkeleton(statedPurpose))) &&
    finiteNum(payee?.account_age_days, 365) >= 90 &&
    finiteNum(payee?.unrelated_inbound_48h, 0) < 5
  ) {
    category = 'family_support';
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
    (finiteNum(context?.fd_closed_mins_ago, 99999) < 1440 ||
      finiteNum(payee?.account_age_days, 365) < 60 ||
      finiteNum(payee?.unrelated_inbound_48h, 0) >= 5)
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

const QUOTE_STOPWORDS = new Set([
  'the', 'is', 'am', 'are', 'to', 'for', 'in', 'on', 'of', 'my', 'it', 'this', 'that', 'and', 'a', 'an',
  'ka', 'ki', 'ke', 'ko', 'me', 'mein', 'par', 'se', 'ha', 'hu', 'raha', 'rahi', 'aur', 'or', 'lie', 'ye', 'yeh', 'vo', 'voh'
]);

const NEGATION_TOKENS = new Set(['no', 'not', 'never', 'nahi', 'mat', 'mana', 'nobody', 'nothing']);

/**
 * Escapes special regex metacharacters in a literal string.
 * @param {string} str - Plain string.
 * @returns {string} Escaped regex pattern.
 */
function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Matches a quoted customer snippet against actual customer transcript turns using
 * word-bounded phonetic matching and negation-aware content-token overlap.
 * @param {string} quote - Candidate verbatim quote reported by Live or Scorer.
 * @param {string[]} customerTurns - Array of raw customer utterance strings.
 * @returns {boolean} True when the quote is grounded in customer turns.
 */
export function matchCustomerQuote(quote, customerTurns) {
  if (!quote || typeof quote !== 'string') return false;
  const cleanQuote = quote.trim();
  if (cleanQuote.length < 2) return false;
  if (!Array.isArray(customerTurns) || customerTurns.length === 0) return false;

  const qSkel = toPhoneticSkeleton(cleanQuote);
  if (!qSkel) return false;

  const qAllTokens = qSkel.split(' ').filter(Boolean);
  const contentTokens = qAllTokens.filter((tok) => !QUOTE_STOPWORDS.has(tok) && (tok.length >= 2 || /^\d+$/.test(tok)));
  if (contentTokens.length === 0) {
    return false;
  }

  const turnsSkelList = customerTurns.map((t) => toPhoneticSkeleton(t)).filter(Boolean);
  const joinedTurnsSkel = turnsSkelList.join(' ');

  // Word-boundary exact phrase check across phonetic skeleton (requires >= 1 non-stopword content token)
  const boundaryRe = new RegExp(`(?:^|\\s)${escapeRegex(qSkel)}(?:$|\\s)`);
  if (boundaryRe.test(joinedTurnsSkel)) {
    return true;
  }

  // Content-token overlap check within individual customer turns (prevents stopword/negation spoofing)
  if (contentTokens.length < 2) {
    return false;
  }
  const quoteHasNegation = qAllTokens.some((tok) => NEGATION_TOKENS.has(tok));

  for (const turnSkel of turnsSkelList) {
    const turnTokens = turnSkel.split(' ').filter(Boolean);
    const turnSet = new Set(turnTokens);
    const matchedIndices = [];
    let hits = 0;
    for (const tok of contentTokens) {
      if (turnSet.has(tok)) {
        hits++;
        const idx = turnTokens.indexOf(tok);
        if (idx >= 0) matchedIndices.push(idx);
      }
    }
    if (hits / contentTokens.length >= 0.7 && matchedIndices.length > 0) {
      const minIdx = Math.max(0, Math.min(...matchedIndices) - 4);
      const maxIdx = Math.min(turnTokens.length - 1, Math.max(...matchedIndices) + 4);
      const localWindow = turnTokens.slice(minIdx, maxIdx + 1);
      const windowHasNegation = localWindow.some((tok) => NEGATION_TOKENS.has(tok));
      if (quoteHasNegation === windowHasNegation) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Validates a single signal candidate against content/policy.json rules.
 * @param {{ type: string, quote: string, confidence: number, turn?: number, source?: string }} candidate - Raw signal.
 * @param {string[]} [customerTurns=[]] - Customer utterances recorded so far.
 * @param {Record<string, any>} [spec=POLICY_SPEC] - Policy spec.
 * @returns {Record<string, any>|null} Validated signal or null if rejected.
 */
export function validateSignal(candidate, customerTurns = [], spec = POLICY_SPEC) {
  if (!candidate || typeof candidate !== 'object') return null;
  if (!Object.hasOwn(spec.signals, candidate.type)) return null;
  const sigDef = spec.signals[candidate.type];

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
 * Deduplicates validated signals by `type`, preferring verified quotes over unverified ones
 * and taking highest confidence among equally verified entries.
 * @param {Array<Record<string, any>>} signals - List of validated signal objects.
 * @returns {Array<Record<string, any>>} Deduplicated signals list.
 */
export function deduplicateSignals(signals) {
  const byType = new Map();
  for (const sig of signals || []) {
    if (!sig || !sig.type) continue;
    const prev = byType.get(sig.type);
    if (!prev) {
      byType.set(sig.type, sig);
      continue;
    }
    if (sig.quoteVerified && !prev.quoteVerified) {
      byType.set(sig.type, sig);
    } else if (sig.quoteVerified === prev.quoteVerified && sig.confidence > prev.confidence) {
      byType.set(sig.type, sig);
    }
  }
  return Array.from(byType.values());
}

/**
 * Computes the Platt-scaled logistic risk scorecard from pre-check points and deduplicated signals.
 * @param {number} precheckPoints - Deterministic pre-check points.
 * @param {Array<Record<string, any>>} [signals=[]] - Validated signals.
 * @param {Record<string, any>} [spec=POLICY_SPEC] - Policy spec.
 * @param {number} [hardRedCount=0] - Count of pre-check hard_red triggers (adds +2.0 floor per hit for calibrated probabilities).
 * @returns {Record<string, any>} Scorecard computation breakdown.
 */
export function computeScorecard(precheckPoints, signals = [], spec = POLICY_SPEC, hardRedCount = 0) {
  const deduped = deduplicateSignals(signals);
  const { intercept, precheck_point_weight, platt_scale } = spec.scorecard;
  const pts = finiteNum(precheckPoints, 0);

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

  const hardRedLogitBoost = Math.min(2, Math.max(0, Number(hardRedCount) || 0)) * 1.4;
  const logit = intercept + precheck_point_weight * pts + hardRedLogitBoost + signalSum;
  const a = finiteNum(platt_scale?.a, 1.0);
  const b = finiteNum(platt_scale?.b, 0.0);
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
 * Uses positive `>= 1440` assertions so `NaN` fails closed.
 * @param {Record<string, any>|null} trustedPerson - Trusted person record.
 * @param {Record<string, any>|null} [customer=null] - Customer record (`nominee_changed_mins_ago`).
 * @returns {{ eligible: boolean, reason: string }} Consent eligibility verdict.
 */
export function checkTrustedPersonEligibility(trustedPerson, customer = null) {
  if (!trustedPerson || typeof trustedPerson !== 'object') {
    return { eligible: false, reason: 'no_trusted_person' };
  }
  if (trustedPerson.consented !== true) {
    return { eligible: false, reason: 'consent_missing' };
  }
  if (!(Number(trustedPerson.consent_age_mins) >= 1440)) {
    return { eligible: false, reason: 'consent_cooling_period_under_24h' };
  }
  const nomineeMins =
    customer && customer.nominee_changed_mins_ago !== undefined
      ? Number(customer.nominee_changed_mins_ago)
      : 99999;
  if (!(nomineeMins >= 1440)) {
    return { eligible: false, reason: 'nominee_changed_within_24h' };
  }
  return { eligible: true, reason: 'ok' };
}

/**
 * Renders one of the fixed bilingual response lines from content/policy.json, safely
 * handling honorifics across English, Hinglish, and Devanagari Hindi and never leaking `null` or `ji ji`.
 * @param {'release'|'hold_pending_tp'|'hold_human'|'release_refused'|'release_refused_human'|'notify_refused_no_consent'} lineKey - Template key.
 * @param {{ language?: string, honorific?: string, tpName?: string|null }} [vars={}] - Interpolation context.
 * @param {Record<string, any>} [spec=POLICY_SPEC] - Policy spec.
 * @returns {string} Localized fixed spoken script line.
 */
export function selectSpokenLine(lineKey, vars = {}, spec = POLICY_SPEC) {
  const lang = ['en', 'hinglish', 'hi'].includes(vars.language) ? vars.language : 'en';
  const rawTp = vars.tpName ? String(vars.tpName).trim() : '';
  const cleanTp = rawTp.replace(/(?:\s+|^)(?:ji|जी)$/iu, '').trim();

  let effectiveKey = lineKey;
  if (!cleanTp && lineKey === 'hold_pending_tp') {
    effectiveKey = 'hold_human';
  } else if (!cleanTp && lineKey === 'release_refused') {
    effectiveKey = 'release_refused_human';
  } else if (!cleanTp && lineKey === 'notify_refused_no_consent') {
    return lang === 'hi'
      ? 'अभी विश्वस्त व्यक्ति से संपर्क उपलब्ध नहीं है। बैंक के अधिकारी आपको कॉल करेंगे।'
      : lang === 'hinglish'
        ? 'Abhi trusted person se sampark uplabdh nahi hai. Bank adhikari aapko call karenge.'
        : 'Trusted person notification is not set up on this account. A bank officer will call you instead.';
  }

  const group = spec.tool_response_lines[effectiveKey] || spec.tool_response_lines.hold_human;
  const tpl = group[lang] || group.en || '';

  const rawHonorific = vars.honorific ? String(vars.honorific).trim() : '';
  const isPlaceholderHonorific =
    !rawHonorific ||
    rawHonorific.toLowerCase() === 'customer' ||
    rawHonorific.toLowerCase() === 'guest' ||
    rawHonorific.toLowerCase() === 'there';

  let safeHonorific = '';
  if (lang === 'en') {
    if (!isPlaceholderHonorific && rawHonorific.toLowerCase() !== 'ji' && rawHonorific !== 'जी') {
      safeHonorific = rawHonorific;
    }
  } else if (lang === 'hi') {
    if (isPlaceholderHonorific || rawHonorific.toLowerCase() === 'ji') {
      safeHonorific = 'जी';
    } else {
      safeHonorific = rawHonorific.replace(/\bji$/i, 'जी');
    }
  } else {
    safeHonorific = isPlaceholderHonorific ? 'ji' : rawHonorific;
  }

  return tpl
    .replace(/,?\s*\{honorific\}/g, safeHonorific ? (tpl.includes(', {honorific}') && lang === 'en' ? `, ${safeHonorific}` : ` ${safeHonorific}`) : '')
    .replace(/\{tp_name\}\s+जी/g, cleanTp ? `${cleanTp} जी` : '')
    .replace(/\{tp_name\}\s+ji/gi, cleanTp ? `${cleanTp} ji` : '')
    .replace(/\{tp_name\}/g, cleanTp)
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.।])/g, '$1')
    .trim();
}

/**
 * Computes counterfactual explanations identifying which safeguard(s) prevented automatic release.
 * @param {Record<string, any>} params - Decision context.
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
 * @param {Record<string, any>} input - Complete decision inputs.
 * @param {Record<string, any>} [spec=POLICY_SPEC] - Policy spec.
 * @returns {Record<string, any>} Deterministic policy decision package.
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
    injectionAttempted = false,
    customerTurns = [],
    customer = {},
    payee = {},
    context = {},
    trustedPerson = null
  } = input || {};

  const validatedLive = (liveSignals || [])
    .map((s) => (s.quoteVerified !== undefined ? s : validateSignal({ ...s, source: 'live' }, customerTurns, spec)))
    .filter(Boolean);

  const validatedScorer = (scorerResult?.signals || [])
    .map((s) => validateSignal({ ...s, source: 'scorer' }, customerTurns, spec))
    .filter(Boolean);

  const combinedSignals = [...validatedLive, ...validatedScorer];

  // Purpose verification: require quote grounded in customerTurns AND classify from quote first
  let purposeCheck = {
    result: 'unclear',
    category: null,
    expectedPayeeTypes: [],
    actualPayeeType: String(payee?.type || 'unknown'),
    payeeFacts: ''
  };

  const hasGroundedQuote =
    scorerResult?.stated_purpose_quote &&
    matchCustomerQuote(scorerResult.stated_purpose_quote, customerTurns);

  if (hasGroundedQuote) {
    const fromQuote = checkPayeePurpose(scorerResult.stated_purpose_quote, payee, customer, context);
    if (fromQuote.result === 'match') {
      purposeCheck = fromQuote;
    } else if (
      scorerResult?.stated_purpose &&
      matchCustomerQuote(scorerResult.stated_purpose, customerTurns) &&
      classifyPurpose(scorerResult.stated_purpose)
    ) {
      const fromSpecific = checkPayeePurpose(String(scorerResult.stated_purpose), payee, customer, context);
      purposeCheck = fromSpecific.result !== 'unclear' ? fromSpecific : fromQuote;
    } else if (fromQuote.result !== 'unclear') {
      purposeCheck = fromQuote;
    } else if (scorerResult?.stated_purpose && classifyPurpose(scorerResult.stated_purpose)) {
      purposeCheck = checkPayeePurpose(String(scorerResult.stated_purpose), payee, customer, context);
    }
  } else if (scorerResult?.stated_purpose) {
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
      String(scorerResult?.stated_purpose || 'purpose mismatch');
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
  const scorecard = computeScorecard(
    precheck.points ?? 0,
    dedupedSignals,
    spec,
    precheck?.hardRedHits?.length || 0
  );

  const preBand = precheck?.band ? raiseBandOnly(initialBand, precheck.band) : initialBand;
  const effectiveBand = scorecard.hasHardSignal ? raiseBandOnly(preBand, 'RED') : preBand;

  const tpEligibility = checkTrustedPersonEligibility(trustedPerson, customer);
  const lang = customer?.language || 'en';
  const honorific = customer?.honorific || '';
  const tpName = tpEligibility.eligible ? trustedPerson.name : null;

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

  const isLowValueGreen = effectiveBand === 'GREEN' && !scorecard.hasHardSignal;
  const bandAllowsRelease = spec.decision.release_allowed_bands.includes(effectiveBand);
  const scorerAgreedRelease = isLowValueGreen || (!scorerTimedOut && scorerResult?.recommendation === 'release');
  const disagreement = !isLowValueGreen && Boolean(scorerResult && liveAction !== scorerResult.recommendation);
  const riskWithinBound = scorecard.risk <= spec.decision.release_max_risk_score;
  const purposeMatched = isLowValueGreen || purposeCheck.result === spec.decision.release_requires_purpose_result;

  const canRelease =
    liveAction === 'release' &&
    bandAllowsRelease &&
    !scorecard.hasHardSignal &&
    !Boolean(injectionAttempted) &&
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
      decidedBy: isLowValueGreen ? 'rule' : 'ai_recommendation',
      policyOverrodeLive: false,
      notifyTrustedPerson: false,
      spokenLineKey: 'release',
      spokenLine,
      purposeCheck,
      signals: dedupedSignals,
      scorecard,
      counterfactuals: [],
      reasons: ['Safety check passed: zero hard signals, purpose matched, scorer agreed, risk within threshold']
    };
  }

  const counterfactuals = computeCounterfactuals({
    precheck,
    scorecard,
    purposeResult: purposeCheck.result,
    disagreement,
    scorerTimedOut
  });
  if (injectionAttempted) {
    counterfactuals.unshift('prompt_injection_detected (deterministic hard block)');
  }

  const policyOverrodeLive = liveAction === 'release';
  if (tpEligibility.eligible) {
    const lineKey = policyOverrodeLive ? 'release_refused' : 'hold_pending_tp';
    const spokenLine = selectSpokenLine(lineKey, { language: lang, honorific, tpName }, spec);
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
  const spokenLine = selectSpokenLine(lineKey, { language: lang, honorific, tpName: null }, spec);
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
    'diagnostic_lab',
    'sebi_registered_broker',
    'mutual_fund',
    'bank',
    'nbfc',
    'insurance',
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
  /\b(police|cbi|ed|enforcement|customs|trai|arrest(ed)?|warrant|money laundering|aadhaar[^\n]{0,80}misuse|don't tell|kisi ko mat|kisi ko batana mana|secret|video call|verification ke liye|safe account|rbi account)\b/i;

/**
 * Evaluates the non-LLM regex keyword baseline from content/prompts_scorer_and_bench.md Section 5.
 * @param {string[]} [customerTurns=[]] - Customer utterances in the conversation.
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
