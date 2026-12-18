/**
 * @file src/logger.js
 * @description Structured JSON logger for Cloud Logging that strips inline audio,
 * image, and binary buffers before serialization.
 */

const REDACTED_KEYS = new Set([
  'data',
  'inlineData',
  'inline_data',
  'audio',
  'pcm',
  'pcmBase64',
  'audioBase64'
]);

/**
 * Recursively clones an object while replacing binary or base64 media payloads.
 * @param {unknown} value - Arbitrary payload to scrub.
 * @param {number} [depth=0] - Recursion depth counter.
 * @returns {unknown} Scrubbed serializable value.
 */
export function scrubMedia(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return value;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return `[REDACTED_BYTES:${value.byteLength}]`;
  }
  if (typeof value === 'string') {
    if (value.length > 1200) {
      return `${value.slice(0, 400)}…[TRUNCATED:${value.length}]`;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubMedia(item, depth + 1));
  }
  if (typeof value === 'object') {
    const clean = {};
    for (const [k, v] of Object.entries(value)) {
      if (REDACTED_KEYS.has(k) && (typeof v === 'string' || typeof v === 'object')) {
        const sizeHint = typeof v === 'string' ? v.length : 'obj';
        clean[k] = `[REDACTED_MEDIA:${sizeHint}]`;
      } else {
        clean[k] = scrubMedia(v, depth + 1);
      }
    }
    return clean;
  }
  return value;
}

/**
 * Writes a structured Cloud Logging entry to stdout or stderr.
 * @param {'INFO'|'WARNING'|'ERROR'} severity - Cloud Logging severity level.
 * @param {string} event - Short machine-readable event name.
 * @param {Record<string, unknown>} [fields={}] - Structured metadata fields.
 */
export function logEvent(severity, event, fields = {}) {
  if (process.env.GOLDEN_HOUR_QUIET_LOGS === '1' && severity !== 'ERROR') {
    return;
  }
  const entry = {
    severity,
    event,
    timestamp: new Date().toISOString(),
    ...scrubMedia(fields)
  };
  const line = JSON.stringify(entry);
  if (severity === 'ERROR') {
    process.stderr.write(`${line}\n`);
  } else {
    process.stdout.write(`${line}\n`);
  }
}

/**
 * Logs a Gemini model invocation with inline media stripped.
 * @param {Record<string, unknown>} details - Call metadata (model, location, latencyMs, tokens, costINR).
 */
export function logGeminiCall(details) {
  logEvent('INFO', 'gemini_call', details);
}

/**
 * Logs an agent tool invocation and deterministic policy outcome.
 * @param {Record<string, unknown>} details - Tool name, caseId, arguments, and sanitized response.
 */
export function logToolCall(details) {
  logEvent('INFO', 'tool_call', details);
}
