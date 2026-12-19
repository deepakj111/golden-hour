/**
 * @file src/genaiClients.js
 * @description Singleton Vertex AI client factory using @google/genai with IAM/ADC
 * (`enterprise: true`, zero API keys in the deployed service), regional quota failover,
 * and complete INR token cost metering across GenerateContent and Interactions APIs.
 */

import dns from 'node:dns';
import { GoogleGenAI } from '@google/genai';
import { CONFIG } from './config.js';

dns.setDefaultResultOrder('ipv4first');

// Ensure ambient AI Studio keys in local shells never collide with Vertex IAM ADC (`enterprise: true`)
delete process.env.GEMINI_API_KEY;
delete process.env.GOOGLE_API_KEY;

const clientCache = new Map();

/**
 * Returns a cached GoogleGenAI client bound to the given Vertex AI location.
 * Uses Application Default Credentials / Cloud Run service account IAM.
 * @param {string} location - Vertex location ('asia-south1', 'us-central1', 'us', or 'global').
 * @returns {GoogleGenAI} Configured Gen AI SDK client.
 */
export function getGenAIClient(location) {
  const loc = location || CONFIG.models.vertexLocation;
  if (!clientCache.has(loc)) {
    clientCache.set(
      loc,
      new GoogleGenAI({
        enterprise: true,
        project: CONFIG.projectId,
        location: loc
      })
    );
  }
  return clientCache.get(loc);
}

/**
 * Returns the Vertex `global` client used for Flash and Hydrogen calls.
 * @returns {GoogleGenAI} Global Vertex client.
 */
export function getGlobalClient() {
  return getGenAIClient(CONFIG.models.vertexLocation);
}

/**
 * Returns the regional Vertex client used for Gemini Live bidirectional audio.
 * @param {string} [location=CONFIG.models.liveLocation] - Regional endpoint (never 'global').
 * @returns {GoogleGenAI} Regional Live Vertex client.
 */
export function getLiveClient(location = CONFIG.models.liveLocation) {
  return getGenAIClient(location);
}

/**
 * Computes token counts and estimated INR cost from a Gemini `usageMetadata` or
 * Interactions `usage` object (including `thoughtsTokenCount` and `total_input_tokens`).
 * @param {string} model - Model identifier.
 * @param {Record<string, any>|null|undefined} usageMetadata - SDK usage metadata.
 * @param {{ defaultAudio?: boolean }} [opts={}] - Whether unlabelled modality tokens default to audio.
 * @returns {{ inputTokens: number, outputTokens: number, totalTokens: number, costUsd: number, costInr: number }} Cost summary.
 */
export function computeUsageCost(model, usageMetadata, opts = {}) {
  if (!usageMetadata || typeof usageMetadata !== 'object') {
    return { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, costInr: 0 };
  }

  const rates =
    CONFIG.pricing.ratesPerMillionUsd[model] ||
    CONFIG.pricing.ratesPerMillionUsd[CONFIG.models.flash];

  const baseInput = Number(
    usageMetadata.promptTokenCount ??
      usageMetadata.inputTokenCount ??
      usageMetadata.total_input_tokens ??
      usageMetadata.input_tokens ??
      0
  );
  const toolInput = Number(
    usageMetadata.toolUsePromptTokenCount ?? usageMetadata.total_tool_use_tokens ?? 0
  );
  const inputTokens = baseInput + toolInput;

  const candidateOutput = Number(
    usageMetadata.candidatesTokenCount ??
      usageMetadata.responseTokenCount ??
      usageMetadata.outputTokenCount ??
      usageMetadata.total_output_tokens ??
      usageMetadata.output_tokens ??
      0
  );
  const thoughtTokens = Number(
    usageMetadata.thoughtsTokenCount ?? usageMetadata.total_thought_tokens ?? 0
  );
  const outputTokens = candidateOutput + thoughtTokens;

  const totalTokens = Number(
    usageMetadata.totalTokenCount ?? usageMetadata.total_tokens ?? inputTokens + outputTokens
  );

  let inputAudioTokens = 0;
  let outputAudioTokens = 0;

  if (Array.isArray(usageMetadata.promptTokensDetails)) {
    for (const d of usageMetadata.promptTokensDetails) {
      if (String(d.modality).toUpperCase() === 'AUDIO') {
        inputAudioTokens += Number(d.tokenCount || 0);
      }
    }
  } else if (opts.defaultAudio) {
    inputAudioTokens = baseInput;
  }

  if (Array.isArray(usageMetadata.candidatesTokensDetails || usageMetadata.responseTokensDetails)) {
    const details = usageMetadata.candidatesTokensDetails || usageMetadata.responseTokensDetails;
    for (const d of details) {
      if (String(d.modality).toUpperCase() === 'AUDIO') {
        outputAudioTokens += Number(d.tokenCount || 0);
      }
    }
  } else if (opts.defaultAudio) {
    // Hidden thought tokens are always billed as text, never audio
    outputAudioTokens = candidateOutput;
  }

  const inputTextTokens = Math.max(0, inputTokens - inputAudioTokens);
  const outputTextTokens = Math.max(0, outputTokens - outputAudioTokens);

  const costUsd =
    (inputTextTokens / 1_000_000) * rates.inputText +
    (outputTextTokens / 1_000_000) * rates.outputText +
    (inputAudioTokens / 1_000_000) * rates.inputAudio +
    (outputAudioTokens / 1_000_000) * rates.outputAudio;

  const costInr = costUsd * CONFIG.pricing.usdToInr;

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    costUsd: Number(costUsd.toFixed(6)),
    costInr: Number(costInr.toFixed(4))
  };
}

/**
 * Retries a transient Vertex AI call on 429/503/network errors with exponential backoff.
 * @template T
 * @param {() => Promise<T>} fn - Async operation to execute.
 * @param {{ retries?: number, baseDelayMs?: number }} [opts={}] - Backoff options.
 * @returns {Promise<T>} Resolved result.
 */
export async function withVertexRetry(fn, opts = {}) {
  const retries = opts.retries ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 1100;
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const status = Number(err?.status ?? err?.code ?? err?.statusCode ?? 0);
      const msg = `${String(err?.message || '')} ${String(err?.cause?.message || '')}`;
      const retryable =
        status === 429 ||
        status === 503 ||
        /429|503|RESOURCE_EXHAUSTED|UNAVAILABLE|overloaded|unusable|APIConnectionError|fetch failed|ETIMEDOUT/i.test(
          msg
        );
      if (!retryable || attempt === retries) {
        throw err;
      }
      const jitter = Math.floor(Math.random() * 350);
      await new Promise((r) => setTimeout(r, baseDelayMs * (2 ** attempt) + jitter));
    }
  }
  throw lastErr;
}

/**
 * Extracts visible non-thought text parts directly from a GenerateContentResponse without
 * triggering `@google/genai`'s `.text` console warning when `functionCall` parts co-occur.
 * @param {any} response - SDK GenerateContentResponse object.
 * @returns {string} Concatenated visible text output.
 */
export function extractResponseText(response) {
  const parts = response?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  let out = '';
  for (const part of parts) {
    if (typeof part?.text === 'string' && !part.thought) {
      out += part.text;
    }
  }
  return out.trim();
}

/**
 * Invokes `CONFIG.models.flash` on `global` with configurable retry budgets, falling back to
 * regional `CONFIG.models.flashLite` in `asia-south1` if Vertex `global` DSQ returns 429/503.
 * @param {{ contents: any, config: Record<string, any> }} params - Generation parameters.
 * @param {{ globalRetries?: number, baseDelayMs?: number, liteRetries?: number }} [opts={}] - Retry budget overrides.
 * @returns {Promise<{ response: any, modelUsed: string, locationUsed: string }>} Response and model metadata.
 */
export async function generateFlashWithRegionalFallback(params, opts = {}) {
  const globalRetries = opts.globalRetries ?? 2;
  const baseDelayMs = opts.baseDelayMs ?? 800;
  const liteRetries = opts.liteRetries ?? 2;
  try {
    const response = await withVertexRetry(
      () =>
        getGlobalClient().models.generateContent({
          model: CONFIG.models.flash,
          contents: params.contents,
          config: params.config
        }),
      { retries: globalRetries, baseDelayMs }
    );
    return {
      response,
      modelUsed: CONFIG.models.flash,
      locationUsed: CONFIG.models.vertexLocation
    };
  } catch (err) {
    const status = Number(err?.status ?? err?.code ?? err?.statusCode ?? 0);
    const msg = String(err?.message || '');
    const isQuotaOrOverload =
      status === 429 ||
      status === 503 ||
      /429|503|RESOURCE_EXHAUSTED|UNAVAILABLE|overloaded/i.test(msg);
    if (!isQuotaOrOverload) throw err;

    const liteConfig = { ...params.config };
    delete liteConfig.thinkingConfig;

    const regionalClient = getGenAIClient(CONFIG.models.liveLocation);
    const response = await withVertexRetry(
      () =>
        regionalClient.models.generateContent({
          model: CONFIG.models.flashLite,
          contents: params.contents,
          config: liteConfig
        }),
      { retries: liteRetries, baseDelayMs: 600 }
    );
    return {
      response,
      modelUsed: CONFIG.models.flashLite,
      locationUsed: CONFIG.models.liveLocation
    };
  }
}
