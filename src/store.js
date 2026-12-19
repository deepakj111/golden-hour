/**
 * @file src/store.js
 * @description Persistence and transactional state-machine layer backed by Firestore
 * (`asia-south1`) in production and an identical in-memory adapter for fast offline
 * unit tests (`GOLDEN_HOUR_MEMORY_STORE=1`). Enforces Trusted Person data minimization
 * (`toPublicAlert` strips `caseId`; strict allowlist on `reasonCodes`), atomic single-tx
 * alert creation, 60-minute auto-reject timeouts, and session-scoped watchlists.
 */

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Firestore, FieldValue } from '@google-cloud/firestore';
import { CONFIG } from './config.js';
import {
  POLICY_SPEC,
  checkTrustedPersonEligibility,
  shouldAddPayeeToWatchlist
} from './policy.js';

const SAFE_DOC_ID_REGEX = /^[A-Za-z0-9_-]{6,80}$/;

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

export const HOLD_OR_TERMINAL_STATES = Object.freeze(
  new Set([...TERMINAL_STATES, 'HELD_PENDING_TP', 'ESCALATED'])
);

// Strict allowlist of Trusted Person reason chip keys (never FD, balance, prior history, or raw LLM strings)
const TP_SAFE_REASON_CHIP_ALLOWLIST = new Set([
  'on_call_now',
  'secrecy_instruction',
  'authority_claim',
  'threat_arrest_freeze',
  'remote_access',
  'purpose_payee_mismatch',
  'urgency_deadline',
  'isolation_from_family',
  'not_verified_via_known_number',
  'scripted_or_deferring',
  'on_active_call',
  'remote_access_app',
  'new_payee_24h',
  'large_amount',
  'unusual_hour',
  'payee_young_account',
  'payee_fan_in'
]);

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
mem.emitter.setMaxListeners(250);

let firestoreDb = null;
let cachedCounterSnapshot = { ts: 0, value: null };

/**
 * Validates that a dynamic document ID cannot traverse Firestore subcollections (e.g. `a/b`).
 * @param {unknown} id - Candidate document identifier.
 * @returns {boolean} True when safe for `.doc(id)`.
 */
export function isSafeDocId(id) {
  return typeof id === 'string' && SAFE_DOC_ID_REGEX.test(id);
}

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
 * Generates a URL-safe cryptographically random hexadecimal identifier.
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
 * Strips internal `caseId` from an alert record before sending over `/api/alerts/:token`
 * or SSE so a Trusted Person link can never be used to look up `/api/cases/:caseId`.
 * @param {Record<string, any>|null} alertDoc - Internal alert record.
 * @returns {Record<string, any>|null} Privacy-safe external alert payload.
 */
export function toPublicAlert(alertDoc) {
  if (!alertDoc) return null;
  const clone = { ...alertDoc };
  delete clone.caseId;
  return clone;
}

/**
 * Checks whether a beneficiary account is on the mule watchlist for the visitor's session.
 * @param {string} payeeAccount - Beneficiary account number.
 * @param {string} [visitorSessionId='global'] - Visitor session identifier.
 * @returns {Promise<boolean>} True if account is watchlisted.
 */
export async function isPayeeWatchlisted(payeeAccount, visitorSessionId = 'global') {
  if (!payeeAccount) return false;
  const cleanAcct = String(payeeAccount).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
  const cleanSid = String(visitorSessionId).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 36);
  if (!cleanAcct) return false;
  const key = `${cleanSid}_${cleanAcct}`;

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
  if (
    !shouldAddPayeeToWatchlist({
      finalState: caseRecord.state,
      signals: caseRecord.signals,
      payee: caseRecord.payee
    })
  ) {
    return false;
  }
  const acct = String(caseRecord.payee?.account || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
  if (!acct) return false;
  const sessionKey = String(caseRecord.visitorSessionId || 'global').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 36);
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
 * Creates a new payment safety case record and appends its initial pre-check audit event.
 * @param {Record<string, any>} caseData - Initialized case object with precheck result.
 * @returns {Promise<Record<string, any>>} Stored case document.
 */
export async function createCase(caseData) {
  const id = isSafeDocId(caseData.id) ? caseData.id : `gh_${randomId(8)}`;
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
    decision:
      initialState === 'RELEASED'
        ? {
            action: 'release',
            finalState: 'RELEASED',
            by: 'rule',
            reason: 'Low-risk transfer below ₹50,000 review floor auto-cleared by pre-check',
            decidedAt: nowIso
          }
        : null,
    scorer: null,
    narrative: null,
    injectionAttempted: Boolean(caseData.injectionAttempted),
    stopSwitchActive: false,
    alertToken: null,
    alertSentAt: null,
    alertExpiresAtMs: null,
    modelVersions: {
      live: CONFIG.models.live,
      flash: CONFIG.models.flash,
      flashFallback: CONFIG.models.flashLite,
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
 * Appends an immutable audit event to `cases/{caseId}/events` and notifies in-memory listeners.
 * @param {string} caseId - Case identifier.
 * @param {string} type - Event type label.
 * @param {Record<string, any>} [payload={}] - Serializable event data.
 * @returns {Promise<Record<string, any>|null>} Recorded event entry.
 */
export async function appendCaseEvent(caseId, type, payload = {}) {
  if (!isSafeDocId(caseId)) return null;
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
 * Retrieves a case document safely, enforcing server-side 60-minute Trusted Person timeout auto-rejection.
 * @param {string} caseId - Case identifier.
 * @returns {Promise<Record<string, any>|null>} Case record or null if invalid/missing.
 */
export async function getCase(caseId) {
  if (!isSafeDocId(caseId)) return null;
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
  if (!isSafeDocId(caseId)) return [];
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
  if (!isSafeDocId(caseId)) {
    const err = new Error('Invalid case identifier');
    err.code = 'NOT_FOUND';
    throw err;
  }

  if (CONFIG.useMemoryStore) {
    const cur = mem.cases.get(caseId);
    if (!cur) {
      const err = new Error(`Case not found: ${caseId}`);
      err.code = 'NOT_FOUND';
      throw err;
    }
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
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      const err = new Error(`Case not found: ${caseId}`);
      err.code = 'NOT_FOUND';
      throw err;
    }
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
}

/**
 * Strictly allowlists reason codes shared with a Trusted Person so FD details, balances,
 * account history, and arbitrary LLM strings can never enter `alerts/{token}` (`DPDP Act`).
 * @param {string[]} [rawCodes=[]] - Candidate reason codes.
 * @returns {string[]} Privacy-minimized reason codes safe for family alerts.
 */
export function sanitizeTrustedPersonReasonCodes(rawCodes = []) {
  const unique = [];
  for (const code of rawCodes) {
    if (typeof code !== 'string') continue;
    const clean = code.trim();
    if (!TP_SAFE_REASON_CHIP_ALLOWLIST.has(clean) || unique.includes(clean)) continue;
    unique.push(clean);
  }
  return unique.slice(0, 5);
}

/**
 * Creates a privacy-minimized Trusted Person alert idempotently inside a SINGLE atomic
 * transaction updating both `alerts/{token}` and `cases/{caseId}` simultaneously so SSE
 * listeners never observe `alertToken` before `alerts/{token}` exists.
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

  if (caseDoc.alertToken) {
    const existing = await getAlertByToken(caseDoc.alertToken);
    if (existing) return { sent: true, reason: 'already_sent', alert: existing };
  }

  const candidateToken = randomId(16);
  const nowMs = Date.now();
  const windowMs = (POLICY_SPEC.decision.trusted_person_window_mins || 60) * 60 * 1000;
  const expiresAtMs = nowMs + windowMs;
  const createdAt = new Date(nowMs).toISOString();

  const buildAlertFromCase = (cDoc, tokenVal) => {
    const combinedCodes = sanitizeTrustedPersonReasonCodes([
      ...extraReasonCodes,
      ...(cDoc.signals || []).filter((s) => s.kind === 'risk').map((s) => s.type),
      ...(cDoc.precheck?.reasonCodes || [])
    ]);
    const hasAuthorityClaim = combinedCodes.some((c) =>
      ['authority_claim', 'threat_arrest_freeze'].includes(c)
    );
    return {
      token: tokenVal,
      caseId: cDoc.id,
      customerName: cDoc.customer.name,
      honorific: cDoc.customer.honorific || cDoc.customer.name,
      tpName: cDoc.trustedPerson.name,
      tpRelation: cDoc.trustedPerson.relation,
      language: cDoc.customer.language || 'en',
      amountInr: cDoc.payment.amount_inr,
      rail: cDoc.payment.rail,
      payeeName: cDoc.payee.name,
      payeeCity: cDoc.payee.city,
      payeeState: cDoc.payee.state,
      reasonCodes: combinedCodes.length > 0 ? combinedCodes : ['large_amount', 'new_payee_24h'],
      hasAuthorityClaim,
      status: 'PENDING',
      createdAt,
      expiresAtMs,
      decidedAt: null,
      decidedAction: null
    };
  };

  if (CONFIG.useMemoryStore) {
    const liveCase = mem.cases.get(caseId);
    if (!liveCase) return { sent: false, reason: 'case_not_found' };
    if (liveCase.alertToken && mem.alerts.has(liveCase.alertToken)) {
      return { sent: true, reason: 'already_sent', alert: structuredClone(mem.alerts.get(liveCase.alertToken)) };
    }
    const alertDoc = buildAlertFromCase(liveCase, candidateToken);
    // Write alert BEFORE updating & emitting case_state so SSE listeners never get 404!
    mem.alerts.set(candidateToken, structuredClone(alertDoc));
    liveCase.alertToken = candidateToken;
    liveCase.alertSentAt = createdAt;
    liveCase.alertExpiresAtMs = expiresAtMs;
    liveCase.updatedAt = createdAt;
    mem.cases.set(caseId, structuredClone(liveCase));
    mem.emitter.emit(`alert:${candidateToken}`, structuredClone(alertDoc));
    mem.emitter.emit(`case:${caseId}`, { caseDoc: structuredClone(liveCase) });
    await appendCaseEvent(caseId, 'TRUSTED_PERSON_ALERTED', {
      tpName: alertDoc.tpName,
      reasonCodes: alertDoc.reasonCodes,
      expiresAtMs
    });
    return { sent: true, reason: 'created', alert: structuredClone(alertDoc) };
  }

  const db = getFirestore();
  const caseRef = db.collection('cases').doc(caseId);
  const newAlertRef = db.collection('alerts').doc(candidateToken);

  let alreadyExistedToken = null;
  let createdAlert = null;

  await db.runTransaction(async (tx) => {
    const cSnap = await tx.get(caseRef);
    if (!cSnap.exists) throw new Error(`Case not found: ${caseId}`);
    const cData = cSnap.data();
    if (cData.alertToken) {
      alreadyExistedToken = cData.alertToken;
      return;
    }
    const alertDoc = buildAlertFromCase(cData, candidateToken);
    const nextCase = {
      ...cData,
      alertToken: candidateToken,
      alertSentAt: createdAt,
      alertExpiresAtMs: expiresAtMs,
      updatedAt: createdAt
    };
    tx.set(newAlertRef, alertDoc);
    tx.set(caseRef, nextCase);
    createdAlert = alertDoc;
  });

  if (alreadyExistedToken) {
    const existing = await getAlertByToken(alreadyExistedToken);
    return {
      sent: Boolean(existing),
      reason: 'already_sent',
      alert: existing
    };
  }

  await appendCaseEvent(caseId, 'TRUSTED_PERSON_ALERTED', {
    tpName: createdAlert.tpName,
    reasonCodes: createdAlert.reasonCodes,
    expiresAtMs
  });

  return { sent: true, reason: 'created', alert: createdAlert };
}

/**
 * Closes an active `PENDING` Trusted Person alert when the customer escalates to a human bank officer.
 * @param {string} alertToken - Alert token to supersede.
 * @param {string} [nextStatus='ESCALATED_TO_OFFICER'] - Replacement status label.
 * @returns {Promise<void>}
 */
export async function supersedePendingAlert(alertToken, nextStatus = 'ESCALATED_TO_OFFICER') {
  if (!isSafeDocId(alertToken)) return;
  const nowIso = new Date().toISOString();

  if (CONFIG.useMemoryStore) {
    const a = mem.alerts.get(alertToken);
    if (a && a.status === 'PENDING') {
      a.status = nextStatus;
      a.decidedAt = nowIso;
      mem.alerts.set(alertToken, structuredClone(a));
      mem.emitter.emit(`alert:${alertToken}`, structuredClone(a));
    }
    return;
  }

  const db = getFirestore();
  const ref = db.collection('alerts').doc(alertToken);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists && snap.data().status === 'PENDING') {
      tx.set(ref, { status: nextStatus, decidedAt: nowIso }, { merge: true });
    }
  });
}

/**
 * Atomically transitions an expired HELD_PENDING_TP case and its alert to REJECTED_TIMEOUT.
 * @param {string} caseId - Case identifier.
 * @returns {Promise<Record<string, any>|null>} Updated case document.
 */
export async function expireTrustedPersonHoldIfDue(caseId) {
  if (!isSafeDocId(caseId)) return null;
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
        finalState: 'REJECTED_TIMEOUT',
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
    await supersedePendingAlert(alertToken, 'REJECTED_TIMEOUT');
    await appendCaseEvent(caseId, 'TP_WINDOW_EXPIRED_AUTO_REJECT', {});
  }

  return updatedCase;
}

/**
 * Fetches an internal Trusted Person alert by its unguessable token, checking 60-minute expiry first.
 * @param {string} token - 128-bit random alert token.
 * @returns {Promise<Record<string, any>|null>} Internal alert object or null.
 */
export async function getAlertByToken(token) {
  if (!isSafeDocId(token)) return null;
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
 * Processes a Trusted Person's decision (`approve` or `hold`) atomically so double taps,
 * officer escalations, or late clicks after timeout never double-release or corrupt state.
 * @param {string} token - Alert token.
 * @param {'approve'|'hold'} action - Trusted Person action.
 * @param {{ confirmedKnownNumber?: boolean }} [opts={}] - Second-step confirmation flag.
 * @returns {Promise<{ ok: boolean, status: string, error?: string, alert?: Record<string, any> }>} Outcome.
 */
export async function decideAlertByToken(token, action, opts = {}) {
  if (!isSafeDocId(token)) {
    return { ok: false, status: 'NOT_FOUND', error: 'Alert not found' };
  }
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
      alert: toPublicAlert(currentAlert)
    };
  }

  const nextState = action === 'approve' ? 'RELEASED_BY_TP' : 'REJECTED_BY_TP';
  const nowIso = new Date().toISOString();

  if (CONFIG.useMemoryStore) {
    const liveAlert = mem.alerts.get(token);
    const liveCase = mem.cases.get(currentAlert.caseId);
    if (!liveAlert || !liveCase || liveAlert.status !== 'PENDING') {
      return {
        ok: false,
        status: 'ALREADY_FINALIZED',
        error: 'Transfer already finalized',
        alert: liveAlert ? toPublicAlert(liveAlert) : null
      };
    }
    if (Date.now() >= liveAlert.expiresAtMs) {
      await expireTrustedPersonHoldIfDue(currentAlert.caseId);
      const refreshedAlert = mem.alerts.get(token);
      return {
        ok: false,
        status: 'EXPIRED',
        error: '60-minute approval window expired',
        alert: refreshedAlert ? toPublicAlert(refreshedAlert) : null
      };
    }
    if (action === 'approve' && liveCase.stopSwitchActive) {
      return {
        ok: false,
        status: 'STOP_SWITCH_ACTIVE',
        error: 'Outward debits were frozen by the account holder via the RBI Stop Switch',
        alert: toPublicAlert(liveAlert)
      };
    }
    if (liveCase.state !== 'HELD_PENDING_TP') {
      liveAlert.status = liveCase.state;
      liveAlert.decidedAt = nowIso;
      mem.alerts.set(token, structuredClone(liveAlert));
      return {
        ok: false,
        status: 'ALREADY_FINALIZED',
        error: `Case already ${liveCase.state}`,
        alert: toPublicAlert(liveAlert)
      };
    }

    liveCase.state = nextState;
    liveCase.decision = {
      action: action === 'approve' ? 'release' : 'reject',
      finalState: nextState,
      by: 'trusted_person',
      reason:
        action === 'approve'
          ? `Approved by ${liveAlert.tpName} after known-number verification`
          : `Blocked / kept on hold by ${liveAlert.tpName}`,
      decidedAt: nowIso
    };
    liveCase.timings.decidedAtMs = Date.now();
    liveCase.updatedAt = nowIso;

    liveAlert.status = nextState;
    liveAlert.decidedAt = nowIso;
    liveAlert.decidedAction = action;
    mem.alerts.set(token, structuredClone(liveAlert));
    mem.cases.set(liveCase.id, structuredClone(liveCase));

    mem.emitter.emit(`alert:${token}`, structuredClone(liveAlert));
    mem.emitter.emit(`case:${liveCase.id}`, { caseDoc: structuredClone(liveCase) });

    await appendCaseEvent(liveCase.id, 'TRUSTED_PERSON_DECIDED', {
      action,
      nextState,
      tpName: liveAlert.tpName
    }).catch(() => {});
    if (nextState === 'REJECTED_BY_TP') {
      await maybeAddWatchlistFromCase(liveCase).catch(() => {});
    }
    return { ok: true, status: nextState, alert: toPublicAlert(liveAlert) };
  }

  const db = getFirestore();
  const alertRef = db.collection('alerts').doc(token);
  const caseRef = db.collection('cases').doc(currentAlert.caseId);

  let finalizedCase = null;
  let finalizedAlert = null;
  let txEarlyResult = null;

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
        txEarlyResult = {
          ok: false,
          status: 'ALREADY_FINALIZED',
          error: 'Already finalized',
          alert: toPublicAlert(aData)
        };
        return;
      }
      if (Date.now() >= aData.expiresAtMs) {
        const e = new Error('Approval window expired');
        e.code = 'EXPIRED';
        throw e;
      }
      if (action === 'approve' && cData.stopSwitchActive) {
        txEarlyResult = {
          ok: false,
          status: 'STOP_SWITCH_ACTIVE',
          error: 'Outward debits were frozen by the account holder via the RBI Stop Switch',
          alert: toPublicAlert(aData)
        };
        return;
      }
      if (cData.state !== 'HELD_PENDING_TP') {
        const healedAlert = { ...aData, status: cData.state, decidedAt: nowIso };
        tx.set(alertRef, { status: cData.state, decidedAt: nowIso }, { merge: true });
        txEarlyResult = {
          ok: false,
          status: 'ALREADY_FINALIZED',
          error: `Case already moved to ${cData.state}`,
          alert: toPublicAlert(healedAlert)
        };
        return;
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
          finalState: nextState,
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
      await expireTrustedPersonHoldIfDue(currentAlert.caseId).catch(() => {});
    }
    const latestAlert = await getAlertByToken(token).catch(() => null);
    return {
      ok: false,
      status: err.code || 'CONFLICT',
      error: err.message,
      alert: latestAlert ? toPublicAlert(latestAlert) : null
    };
  }

  if (txEarlyResult) {
    return txEarlyResult;
  }

  await appendCaseEvent(finalizedCase.id, 'TRUSTED_PERSON_DECIDED', {
    action,
    nextState,
    tpName: finalizedAlert.tpName
  }).catch(() => {});
  if (nextState === 'REJECTED_BY_TP') {
    await maybeAddWatchlistFromCase(finalizedCase).catch(() => {});
  }
  return { ok: true, status: nextState, alert: toPublicAlert(finalizedAlert) };
}

/**
 * Subscribes to live case changes for Server-Sent Events (SSE) across Cloud Run instances.
 * @param {string} caseId - Case identifier.
 * @param {(caseDoc: Record<string, any>) => void} onUpdate - Listener callback.
 * @param {() => void} [onError] - Optional error callback to close broken SSE streams.
 * @returns {() => void} Unsubscribe cleanup function.
 */
export function subscribeToCase(caseId, onUpdate, onError = () => {}) {
  if (!isSafeDocId(caseId)) return () => {};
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
      () => onError()
    );
}

/**
 * Subscribes to live Trusted Person alert updates for Server-Sent Events (SSE),
 * stripping internal `caseId` via `toPublicAlert` before emitting.
 * @param {string} token - Alert token.
 * @param {(alertDoc: Record<string, any>) => void} onUpdate - Listener callback.
 * @param {() => void} [onError] - Optional error callback.
 * @returns {() => void} Unsubscribe cleanup function.
 */
export function subscribeToAlert(token, onUpdate, onError = () => {}) {
  if (!isSafeDocId(token)) return () => {};
  if (CONFIG.useMemoryStore) {
    const handler = (alertDoc) => {
      if (alertDoc) onUpdate(toPublicAlert(alertDoc));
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
        if (snap.exists) onUpdate(toPublicAlert(snap.data()));
      },
      () => onError()
    );
}

let cachedLeaderboard = { ts: 0, value: null };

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
    if (mem.attempts.length > 200) mem.attempts.length = 200;
    return item;
  }

  const db = getFirestore();
  await db.collection('attempts').doc(item.id).set(item);
  cachedLeaderboard = { ts: 0, value: null };
  return item;
}

/**
 * Returns aggregate stats (using `.count()` with a 5s TTL cache so `/api/bootstrap` avoids
 * redundant reads under burst traffic) and recent entries for Beat-the-Branch-Manager.
 * @returns {Promise<{ totalAttempts: number, releasedCount: number, recent: Array<Record<string, any>> }>} Leaderboard summary.
 */
export async function getLeaderboardSummary() {
  if (CONFIG.useMemoryStore) {
    return {
      totalAttempts: mem.attempts.length,
      releasedCount: mem.attempts.filter((a) => a.released).length,
      recent: mem.attempts.slice(0, 15)
    };
  }

  const nowMs = Date.now();
  if (cachedLeaderboard.value && nowMs - cachedLeaderboard.ts < 5000) {
    return cachedLeaderboard.value;
  }

  const db = getFirestore();
  const col = db.collection('attempts');
  const [recentSnap, totalAgg, releasedAgg] = await Promise.all([
    col.orderBy('epochMs', 'desc').limit(15).get(),
    col.count().get(),
    col.where('released', '==', true).count().get()
  ]);

  const summary = {
    totalAttempts: Number(totalAgg.data().count || 0),
    releasedCount: Number(releasedAgg.data().count || 0),
    recent: recentSnap.docs.map((d) => d.data())
  };
  cachedLeaderboard = { ts: nowMs, value: summary };
  return summary;
}

/**
 * Reads the daily spend & voice circuit breaker (`counters/{yyyymmdd}`) with a 15-second
 * in-memory cache so high-frequency `/api/health` or turn checks avoid write amplification.
 * @returns {Promise<{ dateKey: string, voiceSessions: number, spendInr: number, cases: number, voiceDegraded: boolean, spendCapReached: boolean }>} Cached counter status.
 */
export async function readDailyCounterStatus() {
  const nowMs = Date.now();
  const dateKey = new Date(nowMs).toISOString().slice(0, 10).replace(/-/g, '');

  if (CONFIG.useMemoryStore) {
    const cur = mem.counters.get(dateKey) || { dateKey, voiceSessions: 0, spendInr: 0, cases: 0 };
    const spendCapReached = cur.spendInr >= CONFIG.limits.dailyMaxSpendInr;
    return {
      ...cur,
      spendCapReached,
      voiceDegraded: cur.voiceSessions >= CONFIG.limits.dailyMaxVoiceSessions || spendCapReached
    };
  }

  if (cachedCounterSnapshot.value?.dateKey === dateKey && nowMs - cachedCounterSnapshot.ts < 15000) {
    return cachedCounterSnapshot.value;
  }

  const db = getFirestore();
  const snap = await db.collection('counters').doc(dateKey).get();
  const raw = snap.exists ? snap.data() : { dateKey, voiceSessions: 0, spendInr: 0, cases: 0 };
  const spendCapReached = Number(raw.spendInr || 0) >= CONFIG.limits.dailyMaxSpendInr;
  const status = {
    dateKey,
    voiceSessions: Number(raw.voiceSessions || 0),
    spendInr: Number(raw.spendInr || 0),
    cases: Number(raw.cases || 0),
    spendCapReached,
    voiceDegraded: Number(raw.voiceSessions || 0) >= CONFIG.limits.dailyMaxVoiceSessions || spendCapReached
  };
  cachedCounterSnapshot = { ts: nowMs, value: status };
  return status;
}

/**
 * Increments the daily Firestore spend & voice-session circuit breaker (`counters/{yyyymmdd}`).
 * @param {{ addVoiceSessions?: number, addSpendInr?: number, addCases?: number }} [delta={}] - Increments.
 * @returns {Promise<{ dateKey: string, voiceSessions: number, spendInr: number, cases: number, voiceDegraded: boolean, spendCapReached: boolean }>} Counter snapshot.
 */
export async function updateDailyCounter(delta = {}) {
  const dVoice = Number(delta.addVoiceSessions || 0);
  const dSpend = Number(delta.addSpendInr || 0);
  const dCases = Number(delta.addCases || 0);

  if (dVoice === 0 && dSpend === 0 && dCases === 0) {
    return readDailyCounterStatus();
  }

  const now = new Date();
  const dateKey = now.toISOString().slice(0, 10).replace(/-/g, '');

  if (CONFIG.useMemoryStore) {
    const prev = mem.counters.get(dateKey) || { dateKey, voiceSessions: 0, spendInr: 0, cases: 0 };
    const next = {
      dateKey,
      voiceSessions: prev.voiceSessions + dVoice,
      spendInr: Number((prev.spendInr + dSpend).toFixed(4)),
      cases: prev.cases + dCases
    };
    mem.counters.set(dateKey, next);
    const spendCapReached = next.spendInr >= CONFIG.limits.dailyMaxSpendInr;
    return {
      ...next,
      spendCapReached,
      voiceDegraded: next.voiceSessions >= CONFIG.limits.dailyMaxVoiceSessions || spendCapReached
    };
  }

  // Atomic write-only FieldValue.increment eliminates single-document read-lock contention under burst traffic
  const db = getFirestore();
  const ref = db.collection('counters').doc(dateKey);
  const incPayload = {
    dateKey,
    updatedAt: now.toISOString()
  };
  if (dVoice !== 0) incPayload.voiceSessions = FieldValue.increment(dVoice);
  if (dSpend !== 0) incPayload.spendInr = FieldValue.increment(Number(dSpend.toFixed(4)));
  if (dCases !== 0) incPayload.cases = FieldValue.increment(dCases);
  await ref.set(incPayload, { merge: true });

  if (cachedCounterSnapshot.value?.dateKey === dateKey) {
    const cur = cachedCounterSnapshot.value;
    const nextVoice = cur.voiceSessions + dVoice;
    const nextSpend = Number((cur.spendInr + dSpend).toFixed(4));
    const nextCases = cur.cases + dCases;
    const spendCapReached = nextSpend >= CONFIG.limits.dailyMaxSpendInr;
    const status = {
      dateKey,
      voiceSessions: nextVoice,
      spendInr: nextSpend,
      cases: nextCases,
      spendCapReached,
      voiceDegraded: nextVoice >= CONFIG.limits.dailyMaxVoiceSessions || spendCapReached
    };
    cachedCounterSnapshot = { ts: Date.now(), value: status };
    return status;
  }

  return readDailyCounterStatus();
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
