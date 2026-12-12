'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {backtest} = require('../backend/simulation/backtest');
const {historyReport} = require('../backend/intelligence/history-report');

// Synthetic capture-export shape: chronological rounds with round IDs.
function fixture(n, {quotes = true} = {}) {
  return Array.from({length: n}, (_, i) => ({
    n: 8 + i % 4, t: (i + 1) * 10, round: 'R' + i,
    quote: quotes ? {round: 'R' + i, t: (i + 1) * 10 - 1, back: {8: 12, 9: 6, 10: 3, 11: 2}} : undefined,
  }));
}
const total = agent => agent.walkForward.n + agent.holdout.n;
const hits = agent => agent.walkForward.hits + agent.holdout.hits;
const reconcile = (report, warmup, rows) =>
  assert.equal(report.summary.sampled + Object.values(report.summary.exclusions).reduce((a, b) => a + b, 0),
    rows - warmup);

test('an agreeing repeat poll excludes only the duplicate observations', () => {
  const clean = backtest(fixture(30), 0, {warmup: 2});
  const rows = fixture(30);
  rows.splice(6, 0, {...rows[5], t: rows[5].t + 5});
  const report = backtest(rows, 0, {warmup: 2});
  assert.equal(report.summary.exclusions.duplicateRound, 2);
  assert.equal(report.summary.exclusions.disputedRound, 0);
  assert.equal(report.summary.sampled, 27);
  assert.equal(report.summary.sampled, clean.summary.sampled - 1);
  assert.equal(total(report.agents.P10), 27);
  assert.equal(total(report.agents.previous), 27);
  reconcile(report, 2, rows.length);
  assert.deepEqual(report.summary.priceMiss, {missingQuote: 0, roundMismatch: 0, quoteTiming: 0, missingPrice: 0});
});

test('a stale repeat poll does not overwrite the newer previous winner', () => {
  const winners = [8, 8, 8, 8, 8, 9, 8, 8, 8, 8];
  const rows = winners.map((n, i) => ({n, t: (i + 1) * 10, round: 'R' + i,
    quote: {round: 'R' + i, t: (i + 1) * 10 - 1, back: {8: 12, 9: 6, 10: 3, 11: 2}}}));
  rows.splice(8, 0, {...rows[5], t: rows[7].t + 5});
  const report = backtest(rows, 0, {warmup: 2});
  assert.equal(report.summary.exclusions.duplicateRound, 2);
  assert.equal(report.summary.sampled, 7);
  assert.equal(total(report.agents.previous), 7);
  // R7 must be predicted from R6's winner 8, not from the stale R5 poll.
  assert.equal(hits(report.agents.previous), 6);
  reconcile(report, 2, rows.length);
});

test('conflicting observations of one round break the prediction chain', () => {
  const rows = fixture(30);
  rows.splice(6, 0, {n: 11, t: rows[5].t + 5, round: 'R5',
    quote: {round: 'R5', t: rows[5].t + 4, back: {8: 12, 9: 6, 10: 3, 11: 2}}});
  const report = backtest(rows, 0, {warmup: 2});
  assert.equal(report.summary.exclusions.disputedRound, 2);
  assert.equal(report.summary.exclusions.duplicateRound, 0);
  assert.equal(report.summary.exclusions.noPrior, 1);
  assert.equal(report.summary.sampled, 26);
  assert.equal(total(report.agents.P10), 26);
  reconcile(report, 2, rows.length);
});

test('streams without historical odds still score accuracy and explain every miss', () => {
  const rows = fixture(40, {quotes: false});
  const report = backtest(rows, 0, {warmup: 5});
  assert.equal(report.summary.sampled, 35);
  assert.equal(total(report.agents.P10), 35);
  assert.equal(report.agents.P10.walkForward.quoted + report.agents.P10.holdout.quoted, 0);
  assert.equal(report.summary.priceMiss.missingQuote, 35);
  assert.ok(Number.isFinite(report.agents.frequency.walkForward.accuracy));
  assert.equal(report.agents.P10.holdout.bankroll.played, 0);
  assert.equal(report.agents.P10.holdout.commonROI, null);
  reconcile(report, 5, rows.length);
  assert.deepEqual(report, backtest(rows, 0, {warmup: 5}));
});

test('price miss reasons distinguish mismatched, partial and late quotes', () => {
  const rows = fixture(30);
  rows[25].quote = {...rows[25].quote, round: 'OTHER'};
  rows[26].quote = {...rows[26].quote, back: {8: 12, 9: 6, 10: 3}};
  rows[27].quote = {...rows[27].quote, t: rows[27].t};
  const report = backtest(rows, 0, {warmup: 2});
  assert.equal(report.summary.sampled, 28);
  assert.deepEqual(report.summary.priceMiss,
    {missingQuote: 0, roundMismatch: 1, quoteTiming: 1, missingPrice: 1});
  assert.equal(report.agents.P10.walkForward.quoted, 22);
  assert.equal(report.agents.P10.holdout.n, 6);
  assert.equal(report.agents.P10.holdout.quoted, 3);
  reconcile(report, 2, rows.length);
});

test('evaluation and paper exclude the same duplicate occurrences', () => {
  const rows = fixture(30);
  rows.splice(26, 0, {...rows[25], t: rows[25].t + 5, quote: {...rows[25].quote}});
  const report = historyReport(rows, 0);
  assert.equal(report.paper.exclusions.duplicateQuote, 2);
  assert.equal(report.evaluation.summary.exclusions.duplicateRound, 2);
  assert.equal(report.evaluation.summary.exclusions.disputedRound, 0);
  assert.equal(report.evaluation.summary.sampled, 9);
});
