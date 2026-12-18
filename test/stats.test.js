/**
 * @file test/stats.test.js
 * @description Unit tests for Wilson 95% confidence intervals, Brier scoring, median, and
 * regularized Platt scaling stability under small-sample complete separation.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { wilsonInterval95, computeBrierScore, fitRegularizedPlatt, median } from '../bench/stats.js';

test('wilsonInterval95 returns valid bounded intervals including at 0% and 100%', () => {
  const full = wilsonInterval95(13, 13);
  assert.equal(full.ratePct, 100);
  assert.ok(full.lowPct > 75 && full.lowPct < 100);
  assert.equal(full.highPct, 100);

  const zero = wilsonInterval95(0, 12);
  assert.equal(zero.ratePct, 0);
  assert.equal(zero.lowPct, 0);
  assert.ok(zero.highPct > 0 && zero.highPct < 30);
});

test('fitRegularizedPlatt stays finite and bounded even on cleanly separated dev samples', () => {
  const separated = [
    ...Array.from({ length: 18 }, () => ({ logit: 3.5, isScam: true })),
    ...Array.from({ length: 17 }, () => ({ logit: -2.0, isScam: false }))
  ];
  const { a, b } = fitRegularizedPlatt(separated);
  assert.ok(Number.isFinite(a) && a >= 0.35 && a <= 2.5);
  assert.ok(Number.isFinite(b) && b >= -1.5 && b <= 1.5);

  const brier = computeBrierScore([
    { prob: 0.9, isScam: true },
    { prob: 0.1, isScam: false }
  ]);
  assert.equal(brier, 0.01);
});

test('median handles empty, odd, even, and unsorted numeric arrays accurately', () => {
  assert.equal(median([]), 0);
  assert.equal(median([9.4, 3.2, 5.1]), 5.1);
  assert.equal(median([10, 2, 6, 4]), 5);
});
