/**
 * @file bench/stats.js
 * @description Statistical evaluation and calibration utilities: Wilson 95% score confidence
 * intervals, Brier proper scoring rule, and L2-regularized Platt (1999) scaling with Bayesian
 * target smoothing so small-sample separation (`n=35` dev personas) never diverges.
 */

import { sigmoid } from '../src/policy.js';

/**
 * Computes the 95% Wilson score confidence interval for a binomial proportion `k / n`.
 * @param {number} k - Success count.
 * @param {number} n - Total trial count.
 * @returns {{ ratePct: number, lowPct: number, highPct: number, formatted: string }} Interval summary.
 */
export function wilsonInterval95(k, n) {
  if (!n || n <= 0) {
    return { ratePct: 0, lowPct: 0, highPct: 0, formatted: '0–0%' };
  }
  const z = 1.959964;
  const z2 = z * z;
  const p = k / n;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const halfWidth = (z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denom;

  const ratePct = Number((p * 100).toFixed(1));
  const lowPct = Number((Math.max(0, center - halfWidth) * 100).toFixed(1));
  const highPct = Number((Math.min(1, center + halfWidth) * 100).toFixed(1));

  return {
    ratePct,
    lowPct,
    highPct,
    formatted: `${lowPct}–${highPct}%`
  };
}

/**
 * Computes the mean Brier score `1/N * sum((p_i - y_i)^2)` against ground-truth scam labels.
 * @param {Array<{ prob: number, isScam: boolean }>} items - Predictions and binary truth labels.
 * @returns {number|null} Mean Brier score rounded to 4 decimals.
 */
export function computeBrierScore(items = []) {
  if (!items.length) return null;
  let sum = 0;
  for (const item of items) {
    const y = item.isScam ? 1 : 0;
    const p = Math.max(0, Math.min(1, Number(item.prob ?? 0.5)));
    sum += (p - y) ** 2;
  }
  return Number((sum / items.length).toFixed(4));
}

/**
 * Fits L2-regularized Platt scaling `sigmoid(a * logit + b)` on dev-split raw logits ONLY.
 * Uses Platt (1999) Bayesian smoothed targets `t_+ = (N_+ + 1)/(N_+ + 2)` and
 * `t_- = 1/(N_- + 2)` plus prior `0.5 * lambda * ((a - 1)^2 + b^2)` to prevent `a -> inf`
 * when dev personas are cleanly separated.
 * @param {Array<{ logit: number, isScam: boolean }>} devSamples - Dev-split logits and truth labels.
 * @param {{ lambda?: number, iterations?: number, lr?: number }} [opts={}] - Optimizer settings.
 * @returns {{ a: number, b: number }} Fitted Platt parameters.
 */
export function fitRegularizedPlatt(devSamples = [], opts = {}) {
  if (!devSamples.length) return { a: 1.0, b: 0.0 };

  const nPos = devSamples.filter((s) => s.isScam).length;
  const nNeg = devSamples.length - nPos;
  if (nPos === 0 || nNeg === 0) return { a: 1.0, b: 0.0 };

  const tPos = (nPos + 1) / (nPos + 2);
  const tNeg = 1 / (nNeg + 2);
  const lambda = opts.lambda ?? 0.35;
  const iterations = opts.iterations ?? 400;
  const lr = opts.lr ?? 0.05;

  let a = 1.0;
  let b = 0.0;

  for (let step = 0; step < iterations; step++) {
    let gradA = lambda * (a - 1.0);
    let gradB = lambda * b;

    for (const sample of devSamples) {
      const z = Number(sample.logit || 0);
      const target = sample.isScam ? tPos : tNeg;
      const pred = sigmoid(a * z + b);
      const diff = pred - target;
      gradA += diff * z;
      gradB += diff;
    }

    a -= (lr * gradA) / devSamples.length;
    b -= (lr * gradB) / devSamples.length;
    if (a < 0.35) a = 0.35;
    if (a > 2.5) a = 2.5;
    if (b < -1.5) b = -1.5;
    if (b > 1.5) b = 1.5;
  }

  return {
    a: Number(a.toFixed(4)),
    b: Number(b.toFixed(4))
  };
}

/**
 * Computes the median of a numeric array.
 * @param {number[]} values - Array of numbers.
 * @returns {number} Median rounded to 1 decimal place.
 */
export function median(values = []) {
  const nums = values.filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
  if (!nums.length) return 0;
  const mid = Math.floor(nums.length / 2);
  const val = nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
  return Number(val.toFixed(1));
}
