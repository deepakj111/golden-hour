/**
 * @file src/config.js
 * @description Single source of truth for runtime configuration, Vertex AI model names,
 * regional endpoints, token pricing, and operational safety limits.
 */

/**
 * Reads an integer environment variable with a safe fallback.
 * @param {string} key - Environment variable name.
 * @param {number} fallback - Default integer value.
 * @returns {number} Parsed integer value.
 */
export function envInt(key, fallback) {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export const CONFIG = Object.freeze({
  port: envInt('PORT', 8080),
  host: '0.0.0.0',
  projectId: process.env.GOOGLE_CLOUD_PROJECT || 'project-cc45e82a-de82-446a-831',
  firestoreDatabaseId: process.env.FIRESTORE_DATABASE_ID || '(default)',
  useMemoryStore: process.env.GOLDEN_HOUR_MEMORY_STORE === '1',

  models: Object.freeze({
    live: process.env.LIVE_MODEL || 'gemini-3.8-live',
    liveLocation: process.env.LIVE_LOCATION || 'asia-south1',
    liveFallbackLocation: process.env.LIVE_FALLBACK_LOCATION || 'us-central1',
    flash: process.env.FLASH_MODEL || 'gemini-3.8-flash',
    caseNarrative: process.env.CASE_MODEL || 'gemini-4-hydrogen',
    caseNarrativeFallbackLocation: process.env.CASE_FALLBACK_LOCATION || 'us',
    flashLite: process.env.FLASH_LITE_MODEL || 'gemini-3.5-flash-lite',
    vertexLocation: process.env.VERTEX_LOCATION || 'global',
    voiceName: process.env.LIVE_VOICE_NAME || 'Kore',
    liveTemperature: 0.8
  }),

  pricing: Object.freeze({
    usdToInr: 92.5,
    ratesPerMillionUsd: Object.freeze({
      'gemini-3.8-live': { inputText: 0.75, outputText: 3.0, inputAudio: 3.0, outputAudio: 12.0 },
      'gemini-3.8-flash': { inputText: 0.50, outputText: 3.0, inputAudio: 1.0, outputAudio: 6.0 },
      'gemini-4-hydrogen': { inputText: 1.50, outputText: 7.50, inputAudio: 3.0, outputAudio: 12.0 },
      'gemini-3.5-flash-lite': { inputText: 0.10, outputText: 0.40, inputAudio: 0.3, outputAudio: 1.2 }
    })
  }),

  limits: Object.freeze({
    maxVoiceSessionSeconds: 240,
    maxVoiceSessionsPerIpPerHour: envInt('MAX_VOICE_PER_IP_HOUR', 8),
    maxCasesPerIpPerHour: envInt('MAX_CASES_PER_IP_HOUR', 40),
    maxTurnsPerIpPerHour: envInt('MAX_TURNS_PER_IP_HOUR', 180),
    maxNarrativesPerIpPerHour: envInt('MAX_NARRATIVES_PER_IP_HOUR', 40),
    maxTurnsPerCase: 12,
    maxUserTextChars: 900,
    maxWsPayloadBytes: 65536,
    sseHeartbeatMs: 20000,
    sseMaxDurationMs: 600000,
    dailyMaxVoiceSessions: envInt('DAILY_MAX_VOICE_SESSIONS', 250),
    dailyMaxSpendInr: envInt('DAILY_MAX_SPEND_INR', 2500),
    inputTranscriptDrainMs: 400,
    hydrogenTimeoutMs: 4500
  }),

  promptVersion: 'system-prompt-v0.3',
  scorerVersion: 'scorer-prompt-v0.3'
});
