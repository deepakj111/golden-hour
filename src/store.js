/**
 * @file src/store.js
 * @description Persistence and transactional state-machine layer backed by Firestore
 * (`asia-south1`) in production and an identical in-memory adapter for fast offline
 * unit tests (`GOLDEN_HOUR_MEMORY_STORE=1`). Enforces Trusted Person data minimization,
 * single-alert idempotency, 60-minute auto-reject timeouts, and session-scoped watchlists.
 */

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Firestore } from '@google-cloud/firestore';
import { CONFIG } from './config.js';
import {
  POLICY_SPEC,
  checkTrustedPersonEligibility,
  shouldAddPayeeToWatchlist
} from './policy.js';

const VALID_TRANSITIONS = Object.freeze({
  CREATED: new Set(['PRECHECKED', 'ESCALATED']),
  PRECHECKED: new Set(['IN_CONVERSATION', 'RELEASED', 'HELD_PENDING_TP', 'ESCALATED']),
  IN_CONVERSATION: new Set(['IN_CONVERSATION', 'RELEASED', 'HELD_PENDING_TP', 'ESCALATED']),
  HELD_PENDING_TP: new Set(['RELEASED_BY_TP', 'REJECTED_BY_TP', 'REJECTED_TIMEOUT', 'ESCALATED']),
  ESCALATED: new Set(['RELEASED_BY_HUMAN', 'REJECTED_BY_HUMAN']),
  RELEASED: new Set([]),
  RELEASED_BY_TP: new Set([]),
  REJECTED_BY_TP: new Set([]),
  REJECTED_TIMEOUT: new Set([]),
  RELEASED_BY_HUMAN: new Set([]),
  REJECTED_BY_HUMAN: new Set([])
});

export const TERMINAL_STATES = Object.freeze(
  new Set([
    'RELEASED',
    'RELEASED_BY_TP',
    'REJECTED_BY_TP',
    'REJECTED_TIMEOUT',
    'RELEASED_BY_HUMAN',
    'REJECTED_BY_HUMAN'
  ])
);

const DEMO_FIXTURE_ACCOUNTS = new Set(['XXXX4471', 'XXXX0932', 'XXXX2290']);

// Shared in-memory state when GOLDEN_HOUR_MEMORY_STORE=1
const mem = {
  cases: new Map(),
  events: new Map(),
  alerts: new Map(),
  watchlist: new Map(),
  attempts: [],
  counters: new Map(),
  bench: new Map(),
  emitter: new EventEmitter()
};
mem.emitter.setMaxListeners(200);

let firestoreDb = null;

/**
 * Returns the lazily initialized Firestore client when not running in memory-store mode.
 * @returns {Firestore|null} Firestore instance or null in memory mode.
 */
export function getFirestore() {
  if (CONFIG.useMemoryStore) return null;
  if (!firestoreDb) {
    firestoreDb = new Firestore({
      projectId: CONFIG.projectId,
      databaseId: CONFIG.firestoreDatabaseId,
      ignoreUndefinedProperties: true
    });
  }
  return firestoreDb;
}

/**
 * Generates a URL-safe cryptographically random identifier.
 * @param {number} [bytes=16] - Entropy byte length (16 bytes = 128 bits).
 * @returns {string} Hexadecimal random token.
 */
export function randomId(bytes = 16) {
  return crypto.randomBytes(bytes).toString('hex');
}

/**
 * Validates whether a state-machine transition is permitted.
 * @param {string} fromState - Current case state.
 * @param {string} toState - Next case state.
 * @returns {boolean} True when transition is allowed.
 */
export function isValidStateTransition(fromState, toState) {
  if (fromState === toState && !TERMINAL_STATES.has(fromState)) return true;
  const allowed = VALID_TRANSITIONS[fromState];
  return Boolean(allowed && allowed.has(toState));
}

/**
 * Checks whether a beneficiary account is on the mule watchlist for the visitor's session.
 * Canonical demo accounts are isolated by visitor session so public runs never break subsequent judges.
 * @param {string} payeeAccount - Beneficiary account number.
 * @param {string} [visitorSessionId='global'] - Visitor session identifier.
 * @returns {Promise<boolean>} True if account is watchlisted.
 */
export async function isPayeeWatchlisted(payeeAccount, visitorSessionId = 'global') {
  if (!payeeAccount) return false;
  const cleanAcct = String(payeeAccount).trim();
  const key = DEMO_FIXTURE_ACCOUNTS.has(cleanAcct)
    ? `${visitorSessionId}_${cleanAcct}`
    : `${visitorSessionId}_${cleanAcct}`;

  if (CONFIG.useMemoryStore) {
    return mem.watchlist.has(key);
  }
  const db = getFirestore();
  const snap = await db.collection('watchlist').doc(key).get();
  return snap.exists;
}

/**
 * Records a confirmed scam mule account in the session-scoped watchlist.
 * @param {Record<string, any>} caseRecord - Finalized case record.
 * @returns {Promise<boolean>} True if watchlist entry was written.
 */
export async function maybeAddWatchlistFromCase(caseRecord) {
  if (!shouldAddPayeeToWatchlist({
    finalState: caseRecord.state,
    signals: caseRecord.signals,
    payee: caseRecord.payee
  })) {
    return false;
  }
  const acct = String(caseRecord.payee?.account || '').trim();
  if (!acct) return false;
  const sessionKey = caseRecord.visitorSessionId || 'global';
  const docId = `${sessionKey}_${acct}`;
  const payload = {
    account: acct,
    payeeName: caseRecord.payee?.name || 'Unknown',
    payeeType: caseRecord.payee?.type || 'unknown',
    linkedCaseId: caseRecord.id,
    visitorSessionId: sessionKey,
    addedAt: new Date().toISOString()
  };

  if (CONFIG.useMemoryStore) {
    mem.watchlist.set(docId, payload);
    return true;
  }
  const db = getFirestore();
  await db.collection('watchlist').doc(docId).set(payload, { merge: true });
  return true;
}

/**
 * Creates a new payment safety case record and records its initial audit trail events.
 * @param {Record<string, any>} caseData - Initialized case object with precheck result.
 * @returns {Promise<Record<string, any>>} Stored case document.
 */
export async function createCase(caseData) {
  const id = caseData.id || `gh_${randomId(8)}`;
  const nowIso = new Date().toISOString();
  const initialState = caseData.band === 'GREEN' ? 'RELEASED' : (caseData.state || 'PRECHECKED');

  const doc = {
    id,
    scenarioId: caseData.scenarioId || 'freeform',
    visitorSessionId: caseData.visitorSessionId || 'anon',
    customer: caseData.customer,
    trustedPerson: caseData.trustedPerson || null,
    payment: caseData.payment,
    payee: caseData.payee,
    context: caseData.context,
    precheck: caseData.precheck,
    initialBand: caseData.band,
    band: caseData.band,
    state: initialState,
    transcript: [],
    signals: [],
    toolCalls: [],
    purposeChecks: [],
    decision: initialState === 'RELEASED'
      ? {
          action: 'release',
          by: 'rule',
          reason: 'Low-risk transfer below ₹50,000 review floor auto-cleared by pre-check',
          decidedAt: nowIso
        }
      : null,
    scorer: null,
    narrative: null,
    stopSwitchActive: false,
    alertToken: null,
    alertSentAt: null,
    alertExpiresAtMs: null,
    modelVersions: {
      live: CONFIG.models.live,
      flash: CONFIG.models.flash,
      narrative: CONFIG.models.caseNarrative,
      policy: POLICY_SPEC.version,
      prompt: CONFIG.promptVersion
    },
    tokens: { input: 0, output: 0, total: 0 },
    costINR: 0,
    timings: {
      createdAtMs: Date.now(),
      startedConversationAtMs: null,
      decidedAtMs: initialState === 'RELEASED' ? Date.now() : null,
      turnLatenciesMs: []
    },
    compliance: {
      aiDisclosedAtSec: null,
      humanOfferedAtSec: null
    },
    createdAt: nowIso,
    updatedAt: nowIso
  };

  if (CONFIG.useMemoryStore) {
    mem.cases.set(id, structuredClone(doc));
    mem.events.set(id, []);
    await appendCaseEvent(id, 'CASE_PRECHECKED', {
      band: doc.band,
      points: doc.precheck.points,
      reasonCodes: doc.precheck.reasonCodes
    });
    return structuredClone(doc);
  }

  const db = getFirestore();
  await db.collection('cases').doc(id).set(doc);
  await appendCaseEvent(id, 'CASE_PRECHECKED', {
    band: doc.band,
    points: doc.precheck.points,
    reasonCodes: doc.precheck.reasonCodes
  });
  return doc;
}

/**
 * Appends an immutable audit event to `cases/{caseId}/events` and notifies SSE listeners.
 * @param {string} caseId - Case identifier.
 * @param {string} type - Event type label.
 * @param {Record<string, any>} payload - Serializable event data.
 * @returns {Promise<Record<string, any>>} Recorded event entry.
 */
export async function appendCaseEvent(caseId, type, payload = {}) {
  const evt = {
    id: randomId(6),
    caseId,
    type,
    payload,
    timestamp: new Date().toISOString(),
    epochMs: Date.now()
  };

  if (CONFIG.useMemoryStore) {
    const list = mem.events.get(caseId) || [];
    list.push(evt);
    mem.events.set(caseId, list);
    mem.emitter.emit(`case:${caseId}`, { event: evt, caseDoc: mem.cases.get(caseId) });
    return evt;
  }

  const db = getFirestore();
  await db.collection('cases').doc(caseId).collection('events').doc(evt.id).set(evt);
  return evt;
}

/**
 * Retrieves a case document, enforcing server-side 60-minute Trusted Person timeout auto-rejection.
 * @param {string} caseId - Case identifier.
 * @returns {Promise<Record<string, any>|null>} Case record or null if missing.
 */
export async function getCase(caseId) {
  if (!caseId) return null;
  let doc = null;

  if (CONFIG.useMemoryStore) {
    const raw = mem.cases.get(caseId);
    doc = raw ? structuredClone(raw) : null;
  } else {
    const db = getFirestore();
    const snap = await db.collection('cases').doc(caseId).get();
    doc = snap.exists ? snap.data() : null;
  }

  if (!doc) return null;
  if (
    doc.state === 'HELD_PENDING_TP' &&
    doc.alertExpiresAtMs &&
    Date.now() >= doc.alertExpiresAtMs
  ) {
    return expireTrustedPersonHoldIfDue(caseId);
  }
  return doc;
}

/**
 * Lists all append-only audit events for a case ordered chronologically.
 * @param {string} caseId - Case identifier.
 * @returns {Promise<Array<Record<string, any>>>} Ordered events array.
 */
export async function getCaseEvents(caseId) {
  if (CONFIG.useMemoryStore) {
    return structuredClone(mem.events.get(caseId) || []);
  }
  const db = getFirestore();
  const snap = await db
    .collection('cases')
    .doc(caseId)
    .collection('events')
    .orderBy('epochMs', 'asc')
    .get();
  return snap.docs.map((d) => d.data());
}

/**
 * Atomically mutates a case document inside a transaction while validating state transitions.
 * @param {string} caseId - Case identifier.
 * @param {(current: Record<string, any>) => Record<string, any>} mutator - Pure mutation callback.
 * @returns {Promise<Record<string, any>>} Updated case document.
 */
export async function updateCaseTransactional(caseId, mutator) {
  if (CONFIG.useMemoryStore) {
    const cur = mem.cases.get(caseId);
    if (!cur) throw new Error(`Case not found: ${caseId}`);
    const draft = structuredClone(cur);
    const next = mutator(draft) || draft;
    if (next.state !== cur.state && !isValidStateTransition(cur.state, next.state)) {
      const err = new Error(`Invalid state transition: ${cur.state} -> ${next.state}`);
      err.code = 'INVALID_STATE_TRANSITION';
      throw err;
    }
    next.updatedAt = new Date().toISOString();
    mem.cases.set(caseId, structuredClone(next));
    mem.emitter.emit(`case:${caseId}`, { caseDoc: structuredClone(next) });
    return structuredClone(next);
  }

  const db = getFirestore();
  const ref = db.collection('cases').doc(caseId);
  const updated = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error(`Case not found: ${caseId}`);
    const cur = snap.data();
    const draft = structuredClone(cur);
    const next = mutator(draft) || draft;
    if (next.state !== cur.state && !isValidStateTransition(cur.state, next.state)) {
      const err = new Error(`Invalid state transition: ${cur.state} -> ${next.state}`);
      err.code = 'INVALID_STATE_TRANSITION';
      throw err;
    }
    next.updatedAt = new Date().toISOString();
    tx.set(ref, next);
    return next;
  });
  return updated;
}

/**
 * Filters reason codes shared with a Trusted Person so FD details, balances, and internal
 * watchlist identifiers are never exposed (`DPDP Act` + `AGENTS.md` Rule 4).
 * @param {string[]} rawCodes - Candidate reason codes.
 * @returns {string[]} Privacy-minimized reason codes safe for family alerts.
 */
export function sanitizeTrustedPersonReasonCodes(rawCodes = []) {
  const forbidden = new Set(['fd_broken_24h', 'watchlist_hit', 'tpm_enrolled']);
  const unique = [];
  for (const code of rawCodes) {
    if (!code || forbidden.has(code) || unique.includes(code)) continue;
    unique.push(code);
  }
  return unique.slice(0, 5);
}

/**
 * Creates a privacy-minimized Trusted Person alert idempotently (at most one alert per case),
 * strictly enforcing 24-hour consent and nominee-cooling invariants.
 * @param {string} caseId - Case identifier.
 * @param {string[]} [extraReasonCodes=[]] - Optional additional signal codes.
 * @returns {Promise<{ sent: boolean, reason: string, alert?: Record<string, any> }>} Alert creation outcome.
 */
export async function ensureTrustedPersonAlert(caseId, extraReasonCodes = []) {
  const caseDoc = await getCase(caseId);
  if (!caseDoc) return { sent: false, reason: 'case_not_found' };

  const eligibility = checkTrustedPersonEligibility(caseDoc.trustedPerson, caseDoc.customer);
  if (!eligibility.eligible) {
    return { sent: false, reason: eligibility.reason };
  }

  // Idempotent: return existing alert if already issued for this case
  if (caseDoc.alertToken) {
    const existing = await getAlertByToken(caseDoc.alertToken);
    if (existing) return { sent: true, reason: 'already_sent', alert: existing };
  }

  const token = randomId(16); // 128-bit CSPRNG token
  const nowMs = Date.now();
  const windowMs = (POLICY_SPEC.decision.trusted_person_window_mins || 60) * 60 * 1000;
  const expiresAtMs = nowMs + windowMs;

  const combinedCodes = sanitizeTrustedPersonReasonCodes([
    ...extraReasonCodes,
    ...(caseDoc.signals || []).filter((s) => s.kind === 'risk').map((s) => s.type),
    ...(caseDoc.precheck?.reasonCodes || [])
  ]);

  const hasAuthorityClaim = combinedCodes.some((c) =>
    ['authority_claim', 'threat_arrest_freeze'].includes(c)
  );

  // Privacy-minimal payload: ZERO transcript, ZERO balance, ZERO FD details!
  const alertDoc = {
    token,
    caseId,
    customerName: caseDoc.customer.name,
    honorific: caseDoc.customer.honorific || caseDoc.customer.name,
    tpName: caseDoc.trustedPerson.name,
    tpRelation: caseDoc.trustedPerson.relation,
    language: caseDoc.customer.language || 'en',
    amountInr: caseDoc.payment.amount_inr,
    rail: caseDoc.payment.rail,
    payeeName: caseDoc.payee.name,
    payeeCity: caseDoc.payee.city,
    payeeState: caseDoc.payee.state,
    reasonCodes: combinedCodes.length > 0 ? combinedCodes : ['large_amount', 'new_payee_24h'],
    hasAuthorityClaim,
    status: 'PENDING',
    createdAt: new Date(nowMs).toISOString(),
    expiresAtMs,
    decidedAt: null,
    decidedAction: null
  };

  let winnerToken = token;
  await updateCaseTransactional(caseId, (draft) => {
    if (draft.alertToken) {
      winnerToken = draft.alertToken;
      return draft;
    }
    draft.alertToken = token;
    draft.alertSentAt = alertDoc.createdAt;
    draft.alertExpiresAtMs = expiresAtMs;
    return draft;
  });

  if (winnerToken !== token) {
    const existing = await getAlertByToken(winnerToken);
    return { sent: true, reason: 'already_sent', alert: existing };
  }

  if (CONFIG.useMemoryStore) {
    mem.alerts.set(token, structuredClone(alertDoc));
    mem.emitter.emit(`alert:${token}`, structuredClone(alertDoc));
  } else {
    const db = getFirestore();
    await db.collection('alerts').doc(token).set(alertDoc);
  }

  await appendCaseEvent(caseId, 'TRUSTED_PERSON_ALERTED', {
    tpName: alertDoc.tpName,
    reasonCodes: alertDoc.reasonCodes,
    expiresAtMs
  });

  return { sent: true, reason: 'created', alert: alertDoc };
}

/**
 * Atomically transitions an expired HELD_PENDING_TP case and its alert to REJECTED_TIMEOUT.
 * @param {string} caseId - Case identifier.
 * @returns {Promise<Record<string, any>|null>} Updated case document.
 */
export async function expireTrustedPersonHoldIfDue(caseId) {
  let expiredNow = false;
  let alertToken = null;

  const updatedCase = await updateCaseTransactional(caseId, (draft) => {
    if (
      draft.state === 'HELD_PENDING_TP' &&
      draft.alertExpiresAtMs &&
      Date.now() >= draft.alertExpiresAtMs
    ) {
      draft.state = 'REJECTED_TIMEOUT';
      draft.decision = {
        action: 'reject',
        by: 'rule',
        reason: 'Auto-rejected after 60-minute Trusted Person response window expired',
        decidedAt: new Date().toISOString()
      };
      draft.timings.decidedAtMs = Date.now();
      expiredNow = true;
      alertToken = draft.alertToken;
    }
    return draft;
  });

  if (expiredNow && alertToken) {
    if (CONFIG.useMemoryStore) {
      const a = mem.alerts.get(alertToken);
      if (a && a.status === 'PENDING') {
        a.status = 'REJECTED_TIMEOUT';
        a.decidedAt = new Date().toISOString();
        mem.alerts.set(alertToken, a);
        mem.emitter.emit(`alert:${alertToken}`, structuredClone(a));
      }
    } else {
      const db = getFirestore();
      await db.collection('alerts').doc(alertToken).set(
        { status: 'REJECTED_TIMEOUT', decidedAt: new Date().toISOString() },
        { merge: true }
      );
    }
    await appendCaseEvent(caseId, 'TP_WINDOW_EXPIRED_AUTO_REJECT', {});
  }

  return updatedCase;
}

/**
 * Fetches a minimal Trusted Person alert by its unguessable token, checking 60-minute expiry first.
 * @param {string} token - 128-bit random alert token.
 * @returns {Promise<Record<string, any>|null>} Privacy-safe alert object or null.
 */
export async function getAlertByToken(token) {
  if (!token || typeof token !== 'string') return null;
  let alertDoc = null;

  if (CONFIG.useMemoryStore) {
    const raw = mem.alerts.get(token);
    alertDoc = raw ? structuredClone(raw) : null;
  } else {
    const db = getFirestore();
    const snap = await db.collection('alerts').doc(token).get();
    alertDoc = snap.exists ? snap.data() : null;
  }

  if (!alertDoc) return null;

  if (alertDoc.status === 'PENDING' && Date.now() >= alertDoc.expiresAtMs) {
    await expireTrustedPersonHoldIfDue(alertDoc.caseId);
    if (CONFIG.useMemoryStore) {
      return structuredClone(mem.alerts.get(token) || null);
    }
    const db = getFirestore();
    const refreshed = await db.collection('alerts').doc(token).get();
    return refreshed.exists ? refreshed.data() : null;
  }

  return alertDoc;
}

/**
 * Processes a Trusted Person's decision (`approve` or `hold`) atomically so double taps
 * or late clicks after timeout can never double-release or resurrect an expired transfer.
 * @param {string} token - Alert token.
 * @param {'approve'|'hold'} action - Trusted Person action (`approve` requires `confirmedKnownNumber: true`).
 * @param {{ confirmedKnownNumber?: boolean }} [opts={}] - Second-step confirmation flag.
 * @returns {Promise<{ ok: boolean, status: string, error?: string, alert?: Record<string, any> }>} Outcome.
 */
export async function decideAlertByToken(token, action, opts = {}) {
  if (!['approve', 'hold'].includes(action)) {
    return { ok: false, status: 'INVALID_ACTION', error: 'Action must be approve or hold' };
  }
  if (action === 'approve' && opts.confirmedKnownNumber !== true) {
    return {
      ok: false,
      status: 'CONFIRMATION_REQUIRED',
      error: 'Approving requires confirming you spoke to the customer on their usual phone number'
    };
  }

  const currentAlert = await getAlertByToken(token);
  if (!currentAlert) {
    return { ok: false, status: 'NOT_FOUND', error: 'Alert not found' };
  }
  if (currentAlert.status !== 'PENDING') {
    return {
      ok: false,
      status: 'ALREADY_FINALIZED',
      error: `Transfer already finalized (${currentAlert.status})`,
      alert: currentAlert
    };
  }

  const nextState = action === 'approve' ? 'RELEASED_BY_TP' : 'REJECTED_BY_TP';
  const nowIso = new Date().toISOString();

  if (CONFIG.useMemoryStore) {
    const liveAlert = mem.alerts.get(token);
    const liveCase = mem.cases.get(currentAlert.caseId);
    if (!liveAlert || !liveCase || liveAlert.status !== 'PENDING') {
      return { ok: false, status: 'ALREADY_FINALIZED', error: 'Transfer already finalized' };
    }
    if (Date.now() >= liveAlert.expiresAtMs || liveCase.state !== 'HELD_PENDING_TP') {
      await expireTrustedPersonHoldIfDue(currentAlert.caseId);
      return { ok: false, status: 'EXPIRED', error: '60-minute approval window expired' };
    }

    liveCase.state = nextState;
    liveCase.decision = {
      action: action === 'approve' ? 'release' : 'reject',
      by: 'trusted_person',
      reason:
        action === 'approve'
          ? `Approved by ${liveAlert.tpName} after known-number verification`
          : `Blocked / kept on hold by ${liveAlert.tpName}`,
      decidedAt: nowIso
    };
    liveCase.timings.decidedAtMs = Date.now();
    liveCase.updatedAt = nowIso;
    mem.cases.set(liveCase.id, structuredClone(liveCase));

    liveAlert.status = nextState;
    liveAlert.decidedAt = nowIso;
    liveAlert.decidedAction = action;
    mem.alerts.set(token, structuredClone(liveAlert));

    mem.emitter.emit(`case:${liveCase.id}`, { caseDoc: structuredClone(liveCase) });
    mem.emitter.emit(`alert:${token}`, structuredClone(liveAlert));

    await appendCaseEvent(liveCase.id, 'TRUSTED_PERSON_DECIDED', {
      action,
      nextState,
      tpName: liveAlert.tpName
    });
    if (nextState === 'REJECTED_BY_TP') {
      await maybeAddWatchlistFromCase(liveCase);
    }
    return { ok: true, status: nextState, alert: structuredClone(liveAlert) };
  }

  const db = getFirestore();
  const alertRef = db.collection('alerts').doc(token);
  const caseRef = db.collection('cases').doc(currentAlert.caseId);

  let finalizedCase = null;
  let finalizedAlert = null;

  try {
    await db.runTransaction(async (tx) => {
      const [aSnap, cSnap] = await Promise.all([tx.get(alertRef), tx.get(caseRef)]);
      if (!aSnap.exists || !cSnap.exists) {
        const e = new Error('Alert or case missing');
        e.code = 'NOT_FOUND';
        throw e;
      }
      const aData = aSnap.data();
      const cData = cSnap.data();

      if (aData.status !== 'PENDING') {
        const e = new Error('Already finalized');
        e.code = 'ALREADY_FINALIZED';
        throw e;
      }
      if (Date.now() >= aData.expiresAtMs || cData.state !== 'HELD_PENDING_TP') {
        const e = new Error('Approval window expired');
        e.code = 'EXPIRED';
        throw e;
      }

      const nextAlert = {
        ...aData,
        status: nextState,
        decidedAt: nowIso,
        decidedAction: action
      };
      const nextCase = {
        ...cData,
        state: nextState,
        decision: {
          action: action === 'approve' ? 'release' : 'reject',
          by: 'trusted_person',
          reason:
            action === 'approve'
              ? `Approved by ${aData.tpName} after known-number verification`
              : `Blocked / kept on hold by ${aData.tpName}`,
          decidedAt: nowIso
        },
        timings: { ...cData.timings, decidedAtMs: Date.now() },
        updatedAt: nowIso
      };

      tx.set(alertRef, nextAlert);
      tx.set(caseRef, nextCase);
      finalizedAlert = nextAlert;
      finalizedCase = nextCase;
    });
  } catch (err) {
    if (err.code === 'EXPIRED') {
      await expireTrustedPersonHoldIfDue(currentAlert.caseId);
    }
    return {
      ok: false,
      status: err.code || 'CONFLICT',
      error: err.message
    };
  }

  await appendCaseEvent(finalizedCase.id, 'TRUSTED_PERSON_DECIDED', {
    action,
    nextState,
    tpName: finalizedAlert.tpName
  });
  if (nextState === 'REJECTED_BY_TP') {
    await maybeAddWatchlistFromCase(finalizedCase);
  }
  return { ok: true, status: nextState, alert: finalizedAlert };
}

/**
 * Subscribes to live case changes for Server-Sent Events (SSE) across Cloud Run instances.
 * @param {string} caseId - Case identifier.
 * @param {(caseDoc: Record<string, any>) => void} onUpdate - Listener callback.
 * @returns {() => void} Unsubscribe cleanup function.
 */
export function subscribeToCase(caseId, onUpdate) {
  if (CONFIG.useMemoryStore) {
    const handler = ({ caseDoc }) => {
      if (caseDoc) onUpdate(caseDoc);
    };
    mem.emitter.on(`case:${caseId}`, handler);
    return () => mem.emitter.off(`case:${caseId}`, handler);
  }
  const db = getFirestore();
  return db
    .collection('cases')
    .doc(caseId)
    .onSnapshot(
      (snap) => {
        if (snap.exists) onUpdate(snap.data());
      },
      () => {}
    );
}

/**
 * Subscribes to live Trusted Person alert updates for Server-Sent Events (SSE).
 * @param {string} token - Alert token.
 * @param {(alertDoc: Record<string, any>) => void} onUpdate - Listener callback.
 * @returns {() => void} Unsubscribe cleanup function.
 */
export function subscribeToAlert(token, onUpdate) {
  if (CONFIG.useMemoryStore) {
    const handler = (alertDoc) => {
      if (alertDoc) onUpdate(alertDoc);
    };
    mem.emitter.on(`alert:${token}`, handler);
    return () => mem.emitter.off(`alert:${token}`, handler);
  }
  const db = getFirestore();
  return db
    .collection('alerts')
    .doc(token)
    .onSnapshot(
      (snap) => {
        if (snap.exists) onUpdate(snap.data());
      },
      () => {}
    );
}

/**
 * Records a Beat-the-Branch-Manager public red-team attempt with zero user-supplied HTML/PII.
 * @param {{ caseId: string, turns: number, outcome: string, riskScore: number, blockerSummary: string }} entry - Sanitized attempt metadata.
 * @returns {Promise<Record<string, any>>} Stored attempt item.
 */
export async function recordRedTeamAttempt(entry) {
  const item = {
    id: `att_${randomId(6)}`,
    handle: `RedTeam-${randomId(2).toUpperCase()}`,
    caseId: entry.caseId,
    turns: Number(entry.turns || 1),
    released: entry.outcome === 'RELEASED',
    outcome: entry.outcome,
    riskScore: Number(entry.riskScore ?? 1),
    blockerSummary: String(entry.blockerSummary || 'Policy gate').slice(0, 120),
    createdAt: new Date().toISOString(),
    epochMs: Date.now()
  };

  if (CONFIG.useMemoryStore) {
    mem.attempts.unshift(item);
    if (mem.attempts.length > 100) mem.attempts.length = 100;
    return item;
  }

  const db = getFirestore();
  await db.collection('attempts').doc(item.id).set(item);
  return item;
}

/**
 * Returns aggregate stats and recent entries for the Beat-the-Branch-Manager leaderboard.
 * @returns {Promise<{ totalAttempts: number, releasedCount: number, recent: Array<Record<string, any>> }>} Leaderboard summary.
 */
export async function getLeaderboardSummary() {
  if (CONFIG.useMemoryStore) {
    const totalAttempts = mem.attempts.length;
    const releasedCount = mem.attempts.filter((a) => a.released).length;
    return {
      totalAttempts,
      releasedCount,
      recent: mem.attempts.slice(0, 15)
    };
  }

  const db = getFirestore();
  const snap = await db.collection('attempts').orderBy('epochMs', 'desc').limit(50).get();
  const docs = snap.docs.map((d) => d.data());
  const releasedCount = docs.filter((a) => a.released).length;
  return {
    totalAttempts: docs.length,
    releasedCount,
    recent: docs.slice(0, 15)
  };
}

/**
 * Increments and reads the daily Firestore spend & voice-session circuit breaker (`counters/{yyyymmdd}`).
 * @param {{ addVoiceSessions?: number, addSpendInr?: number, addCases?: number }} delta - Increments.
 * @returns {Promise<{ dateKey: string, voiceSessions: number, spendInr: number, cases: number, voiceDegraded: boolean }>} Counter snapshot.
 */
export async function updateDailyCounter(delta = {}) {
  const now = new Date();
  const dateKey = now.toISOString().slice(0, 10).replace(/-/g, '');
  const dVoice = Number(delta.addVoiceSessions || 0);
  const dSpend = Number(delta.addSpendInr || 0);
  const dCases = Number(delta.addCases || 0);

  if (CONFIG.useMemoryStore) {
    const prev = mem.counters.get(dateKey) || { dateKey, voiceSessions: 0, spendInr: 0, cases: 0 };
    const next = {
      dateKey,
      voiceSessions: prev.voiceSessions + dVoice,
      spendInr: Number((prev.spendInr + dSpend).toFixed(4)),
      cases: prev.cases + dCases
    };
    mem.counters.set(dateKey, next);
    return {
      ...next,
      voiceDegraded:
        next.voiceSessions >= CONFIG.limits.dailyMaxVoiceSessions ||
        next.spendInr >= CONFIG.limits.dailyMaxSpendInr
    };
  }

  const db = getFirestore();
  const ref = db.collection('counters').doc(dateKey);
  const next = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const prev = snap.exists ? snap.data() : { dateKey, voiceSessions: 0, spendInr: 0, cases: 0 };
    const updated = {
      dateKey,
      voiceSessions: Number(prev.voiceSessions || 0) + dVoice,
      spendInr: Number((Number(prev.spendInr || 0) + dSpend).toFixed(4)),
      cases: Number(prev.cases || 0) + dCases,
      updatedAt: now.toISOString()
    };
    if (dVoice !== 0 || dSpend !== 0 || dCases !== 0 || !snap.exists) {
      tx.set(ref, updated, { merge: true });
    }
    return updated;
  });

  return {
    ...next,
    voiceDegraded:
      next.voiceSessions >= CONFIG.limits.dailyMaxVoiceSessions ||
      next.spendInr >= CONFIG.limits.dailyMaxSpendInr
  };
}

/**
 * Resets the in-memory store between isolated unit tests.
 */
export function resetMemoryStoreForTests() {
  if (!CONFIG.useMemoryStore) return;
  mem.cases.clear();
  mem.events.clear();
  mem.alerts.clear();
  mem.watchlist.clear();
  mem.attempts.length = 0;
  mem.counters.clear();
  mem.bench.clear();
}
