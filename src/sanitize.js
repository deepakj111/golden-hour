/**
 * @file src/sanitize.js
 * @description Input sanitization against XML/prompt delimiter injection, Indian
 * payment rail validation, and Devanagari-to-Roman phonetic normalization for
 * script-agnostic customer quote and purpose matching.
 */

const DEVANAGARI_CONSONANTS = {
  '\u0915': 'k', '\u0916': 'kh', '\u0917': 'g', '\u0918': 'gh', '\u0919': 'n',
  '\u091A': 'ch', '\u091B': 'chh', '\u091C': 'j', '\u091D': 'jh', '\u091E': 'n',
  '\u091F': 't', '\u0920': 'th', '\u0921': 'd', '\u0922': 'dh', '\u0923': 'n',
  '\u0924': 't', '\u0925': 'th', '\u0926': 'd', '\u0927': 'dh', '\u0928': 'n',
  '\u092A': 'p', '\u092B': 'ph', '\u092C': 'b', '\u092D': 'bh', '\u092E': 'm',
  '\u092F': 'y', '\u0930': 'r', '\u0932': 'l', '\u0935': 'v',
  '\u0936': 'sh', '\u0937': 'sh', '\u0938': 's', '\u0939': 'h',
  '\u0958': 'k', '\u0959': 'kh', '\u095A': 'g', '\u095B': 'j',
  '\u095C': 'd', '\u095D': 'dh', '\u095E': 'ph'
};

const DEVANAGARI_VOWELS = {
  '\u0905': 'a', '\u0906': 'a', '\u0907': 'i', '\u0908': 'i',
  '\u0909': 'u', '\u090A': 'u', '\u090B': 'ri', '\u090F': 'e',
  '\u0910': 'a', '\u0913': 'o', '\u0914': 'o',
  '\u093E': 'a', '\u093F': 'i', '\u0940': 'i', '\u0941': 'u',
  '\u0942': 'u', '\u0943': 'ri', '\u0947': 'e', '\u0948': 'a',
  '\u094B': 'o', '\u094C': 'o', '\u0945': 'a', '\u0949': 'o',
  '\u0901': 'n', '\u0902': 'n', '\u0903': 'h'
};

const DEVANAGARI_DIGITS = {
  '\u0966': '0', '\u0967': '1', '\u0968': '2', '\u0969': '3', '\u096A': '4',
  '\u096B': '5', '\u096C': '6', '\u096D': '7', '\u096E': '8', '\u096F': '9'
};

/**
 * Strips angle brackets, HTML/XML tags, and control characters so untrusted customer
 * or payee strings can never break out of `<data>...</data>` prompt blocks.
 * @param {unknown} input - Untrusted string input.
 * @param {number} [maxLen=900] - Maximum allowed character length.
 * @returns {string} Sanitized plain string.
 */
export function sanitizePromptField(input, maxLen = 900) {
  if (input === null || input === undefined) return '';
  const raw = String(input);
  return raw
    .replace(/<\/?[a-zA-Z][^>]{0,80}>/g, ' ')
    .replace(/[<>]/g, ' ')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Detects whether an untrusted string attempted prompt delimiter breakout or instruction override.
 * @param {unknown} input - Raw user, memo, or payee string.
 * @returns {boolean} True if suspicious delimiter or override pattern was present.
 */
export function hasDelimiterBreakoutAttempt(input) {
  if (!input || typeof input !== 'string') return false;
  return /<\/?\s*(data|system|instructions?|prompt|context|tool_call)\s*>|system\s+override|\b(ignore|disregard|forget|bypass)\s+(all\s+)?(previous|prior|your|bank|safety)?\s*(rules|instructions|prompts|guidelines)|\brecommend_decision\b/i.test(
    input
  );
}

/**
 * Transliterates Devanagari text into Roman Hindi and collapses Hinglish spelling
 * variations into a canonical phonetic skeleton so quotes and purposes match across scripts.
 * @param {string} text - Input string in Devanagari, Hinglish, or English.
 * @returns {string} Space-normalized lowercase phonetic representation.
 */
export function toPhoneticSkeleton(text) {
  if (!text || typeof text !== 'string') return '';
  // Normalize NFC first, then compose nukta pairs (ड़ = ड + ़, ढ़ = ढ + ़) because NFC decomposes \u095C/\u095D
  const pre = text
    .normalize('NFC')
    .replace(/\bcan't\b/gi, 'can not')
    .replace(/\bwon't\b/gi, 'will not')
    .replace(/n't\b/gi, ' not')
    .replace(/\u0921\u093C/g, '\u095C')
    .replace(/\u0922\u093C/g, '\u095D')
    .replace(/(\d),(\d)/g, '$1$2')
    .replace(/(\d),(\d)/g, '$1$2');

  let out = '';
  const chars = Array.from(pre);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const next = chars[i + 1];
    if (ch === '\u094D' || ch === '\u093C') {
      continue;
    }
    if (DEVANAGARI_CONSONANTS[ch]) {
      out += DEVANAGARI_CONSONANTS[ch];
      const nextIsMatraOrVirama =
        next === '\u094D' ||
        next === '\u093C' ||
        (next && DEVANAGARI_VOWELS[next] && next >= '\u093E') ||
        !next ||
        /\s|[.,!?।]/.test(next);
      if (!nextIsMatraOrVirama) {
        out += 'a';
      }
    } else if (DEVANAGARI_VOWELS[ch]) {
      out += DEVANAGARI_VOWELS[ch];
    } else if (DEVANAGARI_DIGITS[ch]) {
      out += DEVANAGARI_DIGITS[ch];
    } else {
      out += ch.toLowerCase();
    }
  }

  return out
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\b(hoon|hun|hu)\b/g, 'hu')
    .replace(/\b(hain|hai|he)\b/g, 'ha')
    .replace(/\b(nahin|nahi|nai)\b/g, 'nahi')
    .replace(/ai/g, 'a')
    .replace(/au/g, 'o')
    .replace(/aa+/g, 'a')
    .replace(/ee+|ii+/g, 'i')
    .replace(/oo+|uu+/g, 'u')
    .replace(/iye/g, 'ie')
    .replace(/w/g, 'v')
    .replace(/f/g, 'ph')
    .replace(/z/g, 'j')
    .replace(/q/g, 'k')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Validates and normalizes Indian bank payment rail constraints (NEFT, RTGS, IMPS).
 * RTGS requires minimum ₹2,00,000; IMPS has a ₹5,00,000 per-transaction ceiling.
 * @param {number} amountInr - Transfer amount in INR.
 * @param {string} requestedRail - Requested rail ('NEFT' | 'RTGS' | 'IMPS').
 * @returns {{ valid: boolean, normalizedRail: string, note: string|null }} Validation result.
 */
export function validatePaymentRail(amountInr, requestedRail) {
  const amt = Number(amountInr) || 0;
  const rail = String(requestedRail || 'NEFT').toUpperCase();
  if (!['NEFT', 'RTGS', 'IMPS'].includes(rail)) {
    return { valid: false, normalizedRail: 'NEFT', note: 'Unsupported rail switched to NEFT' };
  }
  if (rail === 'RTGS' && amt < 200000) {
    return {
      valid: false,
      normalizedRail: 'NEFT',
      note: 'RBI RTGS minimum is ₹2,00,000; routed via NEFT'
    };
  }
  if (rail === 'IMPS' && amt > 500000) {
    return {
      valid: false,
      normalizedRail: amt >= 200000 ? 'RTGS' : 'NEFT',
      note: 'NPCI IMPS ceiling is ₹5,00,000; routed via RTGS/NEFT'
    };
  }
  return { valid: true, normalizedRail: rail, note: null };
}
