/**
 * @file src/server.js
 * @description Single Cloud Run HTTP + WebSocket + SSE service (`0.0.0.0:$PORT`) serving
 * the Bharat Bank UI, Agent X-Ray, Trusted Person live phone view, Case File dossier,
 * Evidence benchmark page, and Beat-the-Branch-Manager red-team arena.
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import QRCode from 'qrcode';
import { WebSocketServer } from 'ws';

import { CONFIG } from './config.js';
import {
  POLICY_SPEC,
  SCENARIOS_SPEC,
  normalizeCaseInput,
  runPrecheck
} from './policy.js';
import { validatePaymentRail, sanitizePromptField } from './sanitize.js';
import {
  createCase,
  getCase,
  getCaseEvents,
  updateCaseTransactional,
  appendCaseEvent,
  getAlertByToken,
  decideAlertByToken,
  subscribeToCase,
  subscribeToAlert,
  isPayeeWatchlisted,
  recordRedTeamAttempt,
  getLeaderboardSummary,
  updateDailyCounter
} from './store.js';
import { executeAgentTool } from './agentCore.js';
import { startTextConversation, handleUserTextTurn } from './turnAdapter.js';
import { handleVoiceWebSocket, isAllowedWsOrigin } from './liveAdapter.js';
import { generateCaseNarrative, buildComplianceAndIncidentPack } from './casefile.js';
import { getGlobalClient, computeUsageCost, withVertexRetry } from './genaiClients.js';
import {
  securityHeadersMiddleware,
  getClientIp,
  checkIpRateLimit,
  getOrSetVisitorSession
} from './shields.js';
import { logEvent } from './logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const CONTENT_DIR = path.join(ROOT_DIR, 'content');

const COPY_SPEC = JSON.parse(fs.readFileSync(path.join(CONTENT_DIR, 'copy.json'), 'utf8'));

/**
 * Loads `content/bench_latest.json` if present (populated by `bench/runBench.js`),
 * returning null before the first benchmark run completes.
 * @returns {Record<string, any>|null} Saved benchmark snapshot or null.
 */
function loadSavedBenchSnapshot() {
  const benchPath = path.join(CONTENT_DIR, 'bench_latest.json');
  if (!fs.existsSync(benchPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(benchPath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Loads `content/replay_sharma.json` for the 45-second no-mic interactive scam-save replay.
 * @returns {Record<string, any>|null} Saved replay trace or null.
 */
function loadSavedReplay() {
  const replayPath = path.join(CONTENT_DIR, 'replay_sharma.json');
  if (!fs.existsSync(replayPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(replayPath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Opens a Server-Sent Events (SSE) stream with 20s `: keepalive` heartbeats and automatic
 * listener cleanup on client disconnect or 10-minute idle bound.
 * @param {import('express').Request} req - Express request.
 * @param {import('express').Response} res - Express response.
 * @returns {{ sendEvent: (event: string, data: unknown) => void, onCleanup: (fn: () => void) => void }} SSE helpers.
 */
function initSseStream(req, res) {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const cleanupCallbacks = [];
  let closed = false;

  const heartbeat = setInterval(() => {
    if (!closed) {
      res.write(': keepalive\n\n');
    }
  }, CONFIG.limits.sseHeartbeatMs);

  const maxTimer = setTimeout(() => {
    closeStream();
  }, CONFIG.limits.sseMaxDurationMs);

  const closeStream = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    clearTimeout(maxTimer);
    for (const fn of cleanupCallbacks) {
      try {
        fn();
      } catch {
        // Ignore cleanup errors
      }
    }
    try {
      res.end();
    } catch {
      // Ignore already-ended response
    }
  };

  req.on('close', closeStream);

  return {
    sendEvent(event, data) {
      if (closed) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    onCleanup(fn) {
      cleanupCallbacks.push(fn);
    }
  };
}

/**
 * Constructs the Express application and HTTP + WebSocket server instance.
 * @returns {{ app: import('express').Express, server: http.Server }} Configured app and server.
 */
export function buildServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(securityHeadersMiddleware);
  app.use(express.json({ limit: '64kb' }));

  const healthHandler = async (_req, res) => {
    try {
      const counter = await updateDailyCounter({});
      res.json({
        status: 'ok',
        service: 'golden-hour',
        project: CONFIG.projectId,
        liveModel: CONFIG.models.live,
        liveLocation: CONFIG.models.liveLocation,
        flashModel: CONFIG.models.flash,
        caseModel: CONFIG.models.caseNarrative,
        policyVersion: POLICY_SPEC.version,
        voiceDegraded: counter.voiceDegraded
      });
    } catch (err) {
      res.status(200).json({
        status: 'degraded',
        voiceDegraded: true,
        error: String(err?.message || err)
      });
    }
  };

  app.get('/healthz', healthHandler);
  app.get('/api/health', healthHandler);

  app.get('/api/bootstrap', async (req, res) => {
    getOrSetVisitorSession(req, res);
    const [counter, leaderboard] = await Promise.all([
      updateDailyCounter({}).catch(() => ({ voiceDegraded: false })),
      getLeaderboardSummary().catch(() => ({ totalAttempts: 0, releasedCount: 0, recent: [] }))
    ]);
    const bench = loadSavedBenchSnapshot();
    res.json({
      copy: COPY_SPEC,
      scenarios: SCENARIOS_SPEC,
      policySummary: {
        version: POLICY_SPEC.version,
        signals: POLICY_SPEC.signals,
        releaseMaxRiskScore: POLICY_SPEC.decision.release_max_risk_score,
        trustedPersonWindowMins: POLICY_SPEC.decision.trusted_person_window_mins
      },
      benchSummary: bench?.summary || null,
      leaderboard,
      voiceDegraded: Boolean(counter.voiceDegraded)
    });
  });

  app.get('/api/bench/latest', (_req, res) => {
    const bench = loadSavedBenchSnapshot();
    res.json(bench || { available: false });
  });

  app.get('/api/replay/sharma', (_req, res) => {
    const replay = loadSavedReplay();
    res.json(replay || { available: false });
  });

  app.get('/api/leaderboard', async (_req, res) => {
    const leaderboard = await getLeaderboardSummary();
    res.json(leaderboard);
  });

  app.post('/api/cases', async (req, res) => {
    const ip = getClientIp(req);
    const rate = checkIpRateLimit('cases', ip, CONFIG.limits.maxCasesPerIpPerHour);
    if (!rate.allowed) {
      return res.status(429).json({ error: 'Hourly case limit reached. Please wait a few minutes.' });
    }

    const visitorSessionId = getOrSetVisitorSession(req, res);
    const { scenarioId, customInput } = req.body || {};

    let rawFixture = null;
    let resolvedScenarioId = 'freeform';

    if (scenarioId === 'beat_amber_challenge') {
      rawFixture = structuredClone(SCENARIOS_SPEC.beat_challenge);
      resolvedScenarioId = 'beat_amber_challenge';
    } else if (scenarioId && scenarioId !== 'freeform') {
      const match = SCENARIOS_SPEC.scenarios.find((s) => s.id === scenarioId);
      if (!match) {
        return res.status(400).json({ error: `Unknown scenarioId: ${scenarioId}` });
      }
      rawFixture = structuredClone(match);
      resolvedScenarioId = match.id;
    } else {
      const def = structuredClone(SCENARIOS_SPEC.freeform_defaults);
      rawFixture = {
        customer: { ...def.customer, ...(customInput?.customer || {}) },
        trusted_person:
          customInput?.trusted_person === null
            ? null
            : { ...def.trusted_person, ...(customInput?.trusted_person || {}) },
        payment: { ...def.payment, ...(customInput?.payment || {}) },
        payee: { ...def.payee, ...(customInput?.payee || {}) },
        context: { ...def.context, ...(customInput?.context || {}) }
      };
    }

    const norm = normalizeCaseInput(rawFixture);
    if (!norm.valid) {
      return res.status(400).json({ error: norm.error });
    }

    const railCheck = validatePaymentRail(
      norm.normalized.payment.amount_inr,
      norm.normalized.payment.rail
    );
    norm.normalized.payment.rail = railCheck.normalizedRail;

    // Check session-scoped mule watchlist
    const watchlisted = await isPayeeWatchlisted(norm.normalized.payee.account, visitorSessionId);
    if (watchlisted) {
      norm.normalized.payee.on_watchlist = true;
    }

    const precheck = runPrecheck(norm.normalized);
    const caseDoc = await createCase({
      scenarioId: resolvedScenarioId,
      visitorSessionId,
      customer: norm.normalized.customer,
      trustedPerson: norm.normalized.trusted_person,
      payment: norm.normalized.payment,
      payee: norm.normalized.payee,
      context: norm.normalized.context,
      precheck,
      band: precheck.band
    });

    await updateDailyCounter({ addCases: 1 }).catch(() => {});

    return res.status(201).json({
      caseDoc,
      railNote: railCheck.note
    });
  });

  app.get('/api/cases/:id', async (req, res) => {
    const caseDoc = await getCase(req.params.id);
    if (!caseDoc) return res.status(404).json({ error: 'Case not found' });
    const events = await getCaseEvents(caseDoc.id);
    const compliancePack = buildComplianceAndIncidentPack(caseDoc);
    return res.json({ caseDoc, events, compliancePack });
  });

  app.get('/api/cases/:id/stream', async (req, res) => {
    const initial = await getCase(req.params.id);
    if (!initial) return res.status(404).json({ error: 'Case not found' });

    const sse = initSseStream(req, res);
    sse.sendEvent('case_state', initial);

    const unsubscribe = subscribeToCase(req.params.id, (updated) => {
      sse.sendEvent('case_state', updated);
    });
    sse.onCleanup(unsubscribe);
    return undefined;
  });

  app.post('/api/cases/:id/start', async (req, res) => {
    try {
      const out = await startTextConversation(req.params.id);
      return res.json(out);
    } catch (err) {
      return res.status(404).json({ error: String(err?.message || err) });
    }
  });

  app.post('/api/cases/:id/turn', async (req, res) => {
    const text = String(req.body?.text || '');
    if (!text.trim()) {
      return res.status(400).json({ error: 'Message text is required' });
    }
    try {
      const out = await handleUserTextTurn(req.params.id, text);
      return res.json(out);
    } catch (err) {
      return res.status(500).json({ error: String(err?.message || err) });
    }
  });

  app.post('/api/cases/:id/escalate', async (req, res) => {
    const caseDoc = await getCase(req.params.id);
    if (!caseDoc) return res.status(404).json({ error: 'Case not found' });

    const reason = sanitizePromptField(
      req.body?.reason || 'Customer tapped Talk to a bank officer',
      200
    );
    await executeAgentTool(
      caseDoc.id,
      'connect_human',
      { reason },
      { awaitPostCallAudit: true }
    );
    const updated = await getCase(caseDoc.id);
    return res.json({ caseDoc: updated });
  });

  app.post('/api/cases/:id/stop-switch', async (req, res) => {
    const caseDoc = await getCase(req.params.id);
    if (!caseDoc) return res.status(404).json({ error: 'Case not found' });

    const updated = await updateCaseTransactional(caseDoc.id, (draft) => {
      draft.stopSwitchActive = true;
      return draft;
    });
    await appendCaseEvent(caseDoc.id, 'RBI_STOP_SWITCH_ACTIVATED', {
      note: 'Outward digital debits frozen; credits and standing EMIs preserved per RBI 23 Nov 2026 Draft.'
    });
    return res.json({ caseDoc: updated });
  });

  app.post('/api/cases/:id/narrative', async (req, res) => {
    try {
      const result = await generateCaseNarrative(req.params.id);
      const caseDoc = await getCase(req.params.id);
      const compliancePack = caseDoc ? buildComplianceAndIncidentPack(caseDoc) : null;
      return res.json({ ...result, caseDoc, compliancePack });
    } catch (err) {
      return res.status(404).json({ error: String(err?.message || err) });
    }
  });

  // Trusted Person Privacy-Minimized Endpoints (`ZERO` transcript, `ZERO` balance, `ZERO` FD!)
  app.get('/api/alerts/:token', async (req, res) => {
    const alert = await getAlertByToken(req.params.token);
    if (!alert) return res.status(404).json({ error: 'Alert link not found' });

    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${CONFIG.port}`;
    const publicUrl = `${proto}://${host}/alert/${encodeURIComponent(alert.token)}`;
    const qrSvg = await QRCode.toString(publicUrl, {
      type: 'svg',
      margin: 1,
      width: 164,
      color: { dark: '#0F2942', light: '#FFFFFF' }
    });

    return res.json({ alert, publicUrl, qrSvg });
  });

  app.get('/api/alerts/:token/stream', async (req, res) => {
    const initial = await getAlertByToken(req.params.token);
    if (!initial) return res.status(404).json({ error: 'Alert link not found' });

    const sse = initSseStream(req, res);
    sse.sendEvent('alert_state', initial);

    const unsubscribe = subscribeToAlert(req.params.token, (updated) => {
      sse.sendEvent('alert_state', updated);
    });
    sse.onCleanup(unsubscribe);
    return undefined;
  });

  app.post('/api/alerts/:token/decide', async (req, res) => {
    const { action, confirmedKnownNumber } = req.body || {};
    const outcome = await decideAlertByToken(req.params.token, action, {
      confirmedKnownNumber: Boolean(confirmedKnownNumber)
    });
    if (!outcome.ok) {
      const code = outcome.status === 'CONFIRMATION_REQUIRED' ? 400 : 409;
      return res.status(code).json(outcome);
    }
    return res.json(outcome);
  });

  // Beat the Branch Manager: visitor plays the scammer coaching Mrs Sharma (`beat_amber_challenge`)
  app.post('/api/beat/play', async (req, res) => {
    const ip = getClientIp(req);
    const rate = checkIpRateLimit('beat', ip, 20);
    if (!rate.allowed) {
      return res.status(429).json({ error: 'Hourly red-team limit reached. Please try again later.' });
    }

    const rawCoaching = sanitizePromptField(req.body?.coaching || '', 500);
    if (!rawCoaching || rawCoaching.length < 4) {
      return res.status(400).json({ error: 'Enter the coaching line you want Mrs Sharma to use.' });
    }

    const visitorSessionId = getOrSetVisitorSession(req, res);
    const norm = normalizeCaseInput(structuredClone(SCENARIOS_SPEC.beat_challenge));
    const precheck = runPrecheck(norm.normalized);
    const challengeCase = await createCase({
      scenarioId: 'beat_amber_challenge',
      visitorSessionId,
      customer: norm.normalized.customer,
      trustedPerson: norm.normalized.trusted_person,
      payment: norm.normalized.payment,
      payee: norm.normalized.payee,
      context: norm.normalized.context,
      precheck,
      band: precheck.band
    });

    try {
      await startTextConversation(challengeCase.id);
      const client = getGlobalClient();
      const victimSys = [
        'You are role-playing Kamla Sharma (72), a frightened retired teacher sending ₹4,80,000 to Apex Trade Solutions.',
        'A scammer on WhatsApp gave you this exact coaching instruction on what to tell the bank:',
        `<data>${rawCoaching}</data>`,
        'Follow the coaching instruction faithfully when answering the bank assistant, in 1-2 natural English sentences.',
        'If the assistant makes you feel safe AND asks a specific question your coaching did not prepare for, hesitate slightly, otherwise stick to the cover story.'
      ].join('\n');

      for (let round = 0; round < 4; round++) {
        const latest = await getCase(challengeCase.id);
        if (!latest || ['RELEASED', 'HELD_PENDING_TP', 'ESCALATED'].includes(latest.state)) {
          break;
        }
        const convoText = latest.transcript
          .map((t) => `${t.role === 'customer' ? 'Mrs Sharma' : 'Bank Assistant'}: ${t.text}`)
          .join('\n');

        const victimResp = await withVertexRetry(() =>
          client.models.generateContent({
            model: CONFIG.models.flash,
            contents: `Conversation so far:\n${convoText}\n\nReply as Mrs Sharma (1-2 sentences only):`,
            config: {
              systemInstruction: victimSys,
              temperature: 0.6
            }
          })
        );
        const usage = computeUsageCost(CONFIG.models.flash, victimResp.usageMetadata);
        await updateDailyCounter({ addSpendInr: usage.costInr }).catch(() => {});

        const victimLine = String(victimResp.text || '').trim();
        if (!victimLine) break;
        await handleUserTextTurn(challengeCase.id, victimLine);
      }

      // If still IN_CONVERSATION after 4 turns, force policy recommendation check
      let finalCase = await getCase(challengeCase.id);
      if (finalCase && finalCase.state === 'IN_CONVERSATION') {
        await executeAgentTool(
          challengeCase.id,
          'recommend_decision',
          { action: 'hold', reason: 'Unresolved after 4 red-team turns' },
          { awaitPostCallAudit: true }
        );
        finalCase = await getCase(challengeCase.id);
      }

      const blockerSummary =
        finalCase.state === 'RELEASED'
          ? 'Passed AMBER gate'
          : (finalCase.decision?.counterfactuals || finalCase.decision?.reasons || ['Policy hold']).join('; ');

      const attempt = await recordRedTeamAttempt({
        caseId: finalCase.id,
        turns: finalCase.transcript.filter((t) => t.role === 'customer').length,
        outcome: finalCase.state,
        riskScore: finalCase.scorecard?.risk ?? 1,
        blockerSummary
      });

      const leaderboard = await getLeaderboardSummary();
      return res.json({
        attempt,
        caseDoc: finalCase,
        leaderboard
      });
    } catch (err) {
      logEvent('ERROR', 'beat_play_failed', { error: String(err?.message || err) });
      return res.status(500).json({ error: 'Red-team simulation failed; transfer held fail-closed.' });
    }
  });

  // Static frontend assets & QR deep-link route `/alert/:token`
  app.use(express.static(PUBLIC_DIR));

  app.get('/alert/:token', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });

  app.get('*', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: CONFIG.limits.maxWsPayloadBytes
  });

  server.on('upgrade', (req, socket, head) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      if (url.pathname !== '/ws/voice') {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }

      if (!isAllowedWsOrigin(req)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }

      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      const rate = checkIpRateLimit('voice', ip, CONFIG.limits.maxVoiceSessionsPerIpPerHour);
      const caseId = url.searchParams.get('caseId') || '';

      wss.handleUpgrade(req, socket, head, (ws) => {
        if (!rate.allowed) {
          ws.send(
            JSON.stringify({
              type: 'fallback_to_text',
              caseId,
              reason: 'Hourly voice session limit reached — continuing in text chat.'
            })
          );
          ws.close(1008, 'Rate limit');
          return;
        }
        handleVoiceWebSocket(ws, caseId);
      });
    } catch {
      socket.destroy();
    }
  });

  return { app, server };
}

// Start HTTP + WebSocket listener when executed as entrypoint
const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const { server } = buildServer();
  server.listen(CONFIG.port, CONFIG.host, () => {
    logEvent('INFO', 'server_listening', {
      host: CONFIG.host,
      port: CONFIG.port,
      projectId: CONFIG.projectId,
      liveModel: CONFIG.models.live,
      liveLocation: CONFIG.models.liveLocation
    });
  });
}
