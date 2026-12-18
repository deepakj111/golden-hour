/**
 * @file src/logger.js
 * @description Structured JSON logger for Cloud Logging and Cloud Error Reporting that
 * strips inline audio, image, and base64 media payloads before serialization.
 */

const REDACTED_MEDIA_KEYS = new Set([
  'inlineData',
  'inline_data',
  'audio',
  'pcm',
  'pcmBase64',
  'pcm_base64',
  'audioBase64',
  'audio_base64',
  'image',
  'imageBase64',
  'bytesBase64Encoded',
  'mediaChunks'
]);

const BASE64_BLOB_REGEX = /^[A-Za-z0-9+/=_-]{256,}$/;

/**
 * Recursively clones a value while replacing binary buffers and inline media fields.
 * @param {unknown} value - Arbitrary payload to scrub.
 * @param {number} [depth=0] - Current recursion depth.
 * @returns {unknown} Scrubbed JSON-safe value.
 */
export function scrubMedia(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (depth > 8) return '[MAX_DEPTH]';
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return `[REDACTED_BYTES:${value.byteLength}]`;
  }
  if (typeof value === 'string') {
    if (BASE64_BLOB_REGEX.test(value)) {
      return `[REDACTED_BASE64:${value.length}]`;
    }
    if (value.length > 4096) {
      return `${value.slice(0, 2048)}…[TRUNCATED:${value.length}]`;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubMedia(item, depth + 1));
  }
  if (typeof value === 'object') {
    const clean = {};
    for (const [k, v] of Object.entries(value)) {
      if (REDACTED_MEDIA_KEYS.has(k) && v !== null && v !== undefined) {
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
 * Writes a structured Cloud Logging JSON line to stdout or stderr.
 * Includes `message` on ERROR entries for automatic Cloud Error Reporting grouping.
 * @param {'INFO'|'WARNING'|'ERROR'} severity - Log severity level.
 * @param {string} event - Short machine-readable event identifier.
 * @param {Record<string, unknown>} [fields={}] - Structured diagnostic fields.
 */
export function logEvent(severity, event, fields = {}) {
  if (process.env.GOLDEN_HOUR_QUIET_LOGS === '1' && severity !== 'ERROR') {
    return;
  }
  const scrubbed = scrubMedia(fields);
  const entry = {
    severity,
    event,
    ...(severity === 'ERROR'
      ? { message: `${event}: ${String(scrubbed?.error || 'unexpected error')}` }
      : {}),
    timestamp: new Date().toISOString(),
    ...scrubbed
  };
  const line = JSON.stringify(entry);
  if (severity === 'ERROR') {
    process.stderr.write(`${line}\n`);
  } else {
    process.stdout.write(`${line}\n`);
  }
}

/**
 * Logs a Gemini model invocation with inline audio/image payloads removed.
 * @param {Record<string, unknown>} details - Call metadata (component, model, location, latencyMs, tokens, costInr).
 */
export function logGeminiCall(details) {
  logEvent('INFO', 'gemini_call', details);
}

/**
 * Logs an agent tool invocation and its deterministic policy outcome.
 * @param {Record<string, unknown>} details - Tool name, caseId, arguments, and sanitized response.
 */
export function logToolCall(details) {
  logEvent('INFO', 'tool_call', details);
}
