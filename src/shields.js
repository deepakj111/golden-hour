/**
 * @file src/shields.js
 * @description Security headers (strict CSP with `worker-src 'self'`), same-origin CSRF
 * mutation guard, Cloud Run GFE-aware client IP extraction (rightmost `X-Forwarded-For` hop),
 * two-tier (`gh_sid` session + corporate-NAT IP) sliding-window rate limiters, and visitor cookies.
 */

import crypto from 'node:crypto';
import { CONFIG } from './config.js';

const ipBuckets = new Map();
const MAX_IP_BUCKET_KEYS = 12000;

/**
 * Periodically prunes expired IP/session sliding-window entries so memory stays bounded.
 */
setInterval(() => {
  const cutoff = Date.now() - 3600_000;
  for (const [key, timestamps] of ipBuckets.entries()) {
    const kept = timestamps.filter((t) => t > cutoff);
    if (kept.length === 0) {
      ipBuckets.delete(key);
    } else {
      ipBuckets.set(key, kept);
    }
  }
}, 300_000).unref();

/**
 * Extracts the true client IP behind Google Cloud Run's front-end load balancer.
 * On Cloud Run (`trust proxy = 1`), GFE appends the real client IP as the rightmost
 * entry in `X-Forwarded-For`, preventing spoofed leftmost headers on both HTTP and WS upgrades.
 * @param {import('node:http').IncomingMessage | import('express').Request} req - Incoming HTTP/WS request.
 * @returns {string} Normalized client IP string.
 */
export function getClientIp(req) {
  const xff = req.headers?.['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    const hops = xff.split(',').map((s) => s.trim()).filter(Boolean);
    if (hops.length > 0) {
      return hops[hops.length - 1];
    }
  }
  return String(req.ip || req.socket?.remoteAddress || 'unknown');
}

/**
 * Reads an existing `gh_sid` visitor session cookie without setting a new header.
 * @param {import('node:http').IncomingMessage | import('express').Request | null} req - HTTP/WS request.
 * @returns {string|null} Visitor session ID if present and valid.
 */
export function readVisitorSessionCookie(req) {
  const rawCookie = String(req?.headers?.cookie || '');
  const match = rawCookie.match(/(?:^|;\s*)gh_sid=([a-f0-9]{16,32})/i);
  return match ? match[1] : null;
}

/**
 * Evaluates and records a single bucket key against a rolling 60-minute limit.
 * @param {string} key - Composite bucket key.
 * @param {number} maxPerHour - Rolling hourly cap.
 * @param {number} now - Current timestamp in ms.
 * @returns {{ allowed: boolean, remaining: number }} Bucket check result.
 */
function checkSingleBucket(key, maxPerHour, now) {
  const cutoff = now - 3600_000;
  if (!ipBuckets.has(key) && ipBuckets.size >= MAX_IP_BUCKET_KEYS) {
    const oldestKey = ipBuckets.keys().next().value;
    if (oldestKey) ipBuckets.delete(oldestKey);
  }
  const list = (ipBuckets.get(key) || []).filter((t) => t > cutoff);
  if (list.length >= maxPerHour) {
    ipBuckets.set(key, list);
    return { allowed: false, remaining: 0 };
  }
  list.push(now);
  ipBuckets.set(key, list);
  return { allowed: true, remaining: maxPerHour - list.length };
}

/**
 * Checks and records a two-tier sliding-window rate limit: enforces a generous corporate-NAT
 * per-IP ceiling plus an optional per-visitor-session (`gh_sid`) cap so multiple judges
 * sharing one office egress IP never lock each other out.
 * @param {string} bucketName - Logical action name ('voice' | 'cases' | 'turns' | 'narrative' | 'beat').
 * @param {string} ip - Client IP address.
 * @param {number} maxPerHour - Corporate-NAT per-IP rolling hourly cap.
 * @param {{ req?: any, sidMaxPerHour?: number }} [opts={}] - Optional request for `gh_sid` sub-bucketing.
 * @returns {{ allowed: boolean, remaining: number }} Rate-limit check result.
 */
export function checkIpRateLimit(bucketName, ip, maxPerHour, opts = {}) {
  if (CONFIG.useMemoryStore && process.env.GOLDEN_HOUR_ENFORCE_RATE_IN_TEST !== '1') {
    return { allowed: true, remaining: maxPerHour };
  }
  const now = Date.now();
  const sid = opts.req ? readVisitorSessionCookie(opts.req) : null;
  if (sid && opts.sidMaxPerHour) {
    const sidCheck = checkSingleBucket(`${bucketName}:sid:${ip}:${sid}`, opts.sidMaxPerHour, now);
    if (!sidCheck.allowed) return sidCheck;
  }
  return checkSingleBucket(`${bucketName}:${ip}`, maxPerHour, now);
}

/**
 * Reads or issues a lightweight random `gh_sid` visitor session cookie so public watchlist
 * demonstrations stay isolated per judge browser session without login.
 * @param {import('express').Request} req - Express request.
 * @param {import('express').Response} res - Express response.
 * @returns {string} Sanitized visitor session token.
 */
export function getOrSetVisitorSession(req, res) {
  const existing = readVisitorSessionCookie(req);
  if (existing) return existing;

  const sid = crypto.randomBytes(12).toString('hex');
  res.setHeader(
    'Set-Cookie',
    `gh_sid=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`
  );
  return sid;
}

/**
 * Express middleware applying strict Content-Security-Policy (no `'unsafe-inline'`, explicit
 * `worker-src 'self'` for AudioWorklet), baseline security headers, and cross-site mutation CSRF protection.
 * @param {import('express').Request} req - Express request.
 * @param {import('express').Response} res - Express response.
 * @param {import('express').NextFunction} next - Next callback.
 */
export function securityHeadersMiddleware(req, res, next) {
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self'",
      "worker-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "media-src 'self' blob: data:",
      "connect-src 'self' ws: wss:",
      "font-src 'self' data:",
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'self'"
    ].join('; ')
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method)) {
    const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (secFetchSite === 'cross-site') {
      res.status(403).json({ error: 'Cross-site state mutation blocked' });
      return;
    }
    const origin = req.headers.origin;
    const host = req.get('host');
    if (origin && host) {
      try {
        if (new URL(String(origin)).host !== host) {
          res.status(403).json({ error: 'Cross-origin request blocked' });
          return;
        }
      } catch {
        res.status(403).json({ error: 'Malformed Origin header' });
        return;
      }
    }
  }

  next();
}
