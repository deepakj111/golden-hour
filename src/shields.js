/**
 * @file src/shields.js
 * @description Security headers (CSP, frame/XSS protections), visitor session cookie/token
 * helper, and sliding-window per-IP rate limiters protecting public Cloud Run endpoints.
 */

import crypto from 'node:crypto';
import { CONFIG } from './config.js';

const ipBuckets = new Map();

/**
 * Periodically prunes expired IP sliding-window entries so memory stays bounded.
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
 * Extracts the client IP safely behind Google Cloud Run's front-end proxy (`trust proxy = 1`).
 * @param {import('express').Request} req - Express request.
 * @returns {string} Normalized client IP string.
 */
export function getClientIp(req) {
  return String(req.ip || req.socket?.remoteAddress || 'unknown');
}

/**
 * Checks and records a per-IP sliding-window action against an hourly limit.
 * @param {string} bucketName - Logical action name ('voice' | 'cases' | 'beat').
 * @param {string} ip - Client IP address.
 * @param {number} maxPerHour - Maximum allowed events per rolling 60 minutes.
 * @returns {{ allowed: boolean, remaining: number }} Rate-limit check result.
 */
export function checkIpRateLimit(bucketName, ip, maxPerHour) {
  if (CONFIG.useMemoryStore && process.env.GOLDEN_HOUR_ENFORCE_RATE_IN_TEST !== '1') {
    return { allowed: true, remaining: maxPerHour };
  }
  const now = Date.now();
  const cutoff = now - 3600_000;
  const key = `${bucketName}:${ip}`;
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
 * Reads or issues a lightweight random `gh_sid` visitor session cookie so public watchlist
 * demonstrations stay isolated per judge browser session without login.
 * @param {import('express').Request} req - Express request.
 * @param {import('express').Response} res - Express response.
 * @returns {string} Sanitized visitor session token.
 */
export function getOrSetVisitorSession(req, res) {
  const rawCookie = String(req.headers.cookie || '');
  const match = rawCookie.match(/(?:^|;\s*)gh_sid=([a-f0-9]{16,32})/i);
  if (match) return match[1];

  const sid = crypto.randomBytes(12).toString('hex');
  res.setHeader(
    'Set-Cookie',
    `gh_sid=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`
  );
  return sid;
}

/**
 * Express middleware applying Content-Security-Policy and baseline security headers.
 * @param {import('express').Request} _req - Express request.
 * @param {import('express').Response} res - Express response.
 * @param {import('express').NextFunction} next - Next callback.
 */
export function securityHeadersMiddleware(_req, res, next) {
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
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
  next();
}
