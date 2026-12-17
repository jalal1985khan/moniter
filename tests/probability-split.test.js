'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { planSplit, splitSettingsError } = require('../backend/probability-split');

// 100 attributed results: P11 40%, P8 30%, P9 20%, P10 10%.
function sampleRounds() {
  const rounds = []; let t = 0, id = 0;
  for (let i = 0; i < 100; i++) {
    const n = i % 5 < 2 ? 11 : i % 5 === 2 ? 8 : i % 5 === 3 ? 9 : 10;
    rounds.push({ round: 'r' + (id++), n, t: t += 1000 });
  }
  return rounds;
}

// Current round must never appear in the round history (it is excluded from attribution).
const CURRENT = 'current';
// The snapshot prices every player the engine may touch; pass a complete book.
function observation(back) {
  return { snapshot: { round: CURRENT, odds: { back, lay: { 8: 12, 9: 7, 10: 9, 11: 2.18 } } }, observed_at: 200000 };
}

const settings = { autoClickNumber: 'auto', autoClickSmartStreak: false, autoClickAmountMode: 'auto', autoClickAmount: 1000, historyCommissionPct: 2 };
const session = { limits: { splitCap: 1000, acceptNegativeSplit: false } };
const odds = { back: { 8: 4.5, 9: 6, 10: 8, 11: 2 } };

test('probability split needs auto settings and a bounded whole-rupee cap', () => {
  assert.match(splitSettingsError({ ...settings, autoClickNumber: 'history' }), /History-based targeting/);
  assert.match(splitSettingsError({ ...settings, autoClickSmartStreak: true }), /Smart 11-streak off/);
  assert.match(splitSettingsError({ ...settings, autoClickAmountMode: 'fixed' }), /Auto amounts/);
  assert.match(splitSettingsError({ ...settings, autoClickAmount: 100 }), /at least ₹200/);
  assert.match(splitSettingsError({ ...settings, historyCommissionPct: NaN }), /exchange fee/i);
  assert.equal(splitSettingsError(settings), undefined);
});

test('a positive estimated return is only planned when the quotes support it', () => {
  const plan = planSplit({ rounds: sampleRounds(), settings, trace: () => {}, observation: observation(odds.back), session }, 200000);
  assert.equal(plan.kind, 'split');
  assert.equal(plan.target, 11);
  assert.equal(plan.legs.reduce((s, l) => s + l.amount, 0), 1000);
  assert.ok(plan.legs.every(l => l.side === 'back'));
  assert.ok(plan.legs.every(l => Number.isFinite(l.price) && l.price === odds.back[l.number]), 'legs bind the quoted price');
  assert.ok(plan.ev >= 0, 'a chosen split must carry a non-negative estimated return');
  // Stake ordering: the strongest estimate never holds less than a weaker one.
  const stakes = Object.fromEntries(plan.legs.map(l => [l.number, l.amount]));
  assert.ok(stakes[11] >= stakes[10], 'stakes must follow the estimate ranking');
});

test('regression: extra rupees go to the favourite, never the underdogs', () => {
  // Old bug: floor-then-distribute handed every leftover rupee to the least
  // likely player. With p(11) ≈ 0.43 the favourite must lead; underdogs must
  // not overtake it.
  const plan = planSplit({ rounds: sampleRounds(), settings, trace: () => {}, observation: observation(odds.back), session }, 200000);
  const stakes = Object.fromEntries(plan.legs.map(l => [l.number, l.amount]));
  assert.equal(Object.values(stakes).reduce((a, b) => a + b, 0), 1000);
  assert.ok(Object.values(stakes).every(v => Number.isSafeInteger(v) && v >= 100), 'whole rupees at the minimum');
  assert.ok(stakes[11] >= stakes[10], 'favourite P11 must not be under-staked behind P10');
  // Determinism: the same inputs must produce the same split.
  const again = planSplit({ rounds: sampleRounds(), settings, trace: () => {}, observation: observation(odds.back), session }, 200000);
  assert.deepEqual(again.legs, plan.legs);
});

test('a changed split cap starts a new session', () => {
  assert.throws(() => planSplit({ rounds: sampleRounds(), settings, trace: () => {}, observation: observation(odds.back), session: { limits: { splitCap: 2000, acceptNegativeSplit: false } } }, 200000),
    /Round maximum changed/);
});

test('missing history waits before allocating', () => {
  assert.throws(() => planSplit({ rounds: [], settings, trace: () => {}, observation: observation(odds.back), session }, 200000),
    /waiting for attributed round history/);
});

test('a clearly unprofitable split is skipped without negative acceptance', () => {
  // Every price below the least likely player's fair value makes even the most
  // concentrated book -EV: at 1.5, P11 (≈43%) returns 1.5×0.432 < 1, so no
  // group of 2–4 backs clears zero after fees.
  const juice = { back: { 8: 1.5, 9: 1.5, 10: 1.5, 11: 1.5 } };
  assert.throws(() => planSplit({ rounds: sampleRounds(), settings, trace: () => {}, observation: observation(juice.back), session }, 200000),
    /skipped|No eligible group/i);
});

test('a negative split is only planned when the session explicitly accepts it', () => {
  const juice = { back: { 8: 1.5, 9: 1.5, 10: 1.5, 11: 1.5 } };
  const accepting = { limits: { splitCap: 1000, acceptNegativeSplit: true } };
  const plan = planSplit({ rounds: sampleRounds(), settings, trace: () => {}, observation: observation(juice.back), session: accepting }, 200000);
  assert.ok(plan.ev < 0, 'the accepted book is negative');
  assert.equal(plan.legs.reduce((s, l) => s + l.amount, 0), 1000);
});
