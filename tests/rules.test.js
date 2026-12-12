const test = require('node:test');
const assert = require('node:assert/strict');
const { decidePlay } = require('../backend/rules');
const game = require('../lib/game');

const now = 1800000000000;
function fixture() {
  return {
    now,
    settings: { autoClick: true, autoClickAmount: 25, autoClickNumber: '11' },
    limits: { budget: 300, lossLimit: 100, profitTarget: 200, timeLimitMin: 10 },
    session: { id: 'session', started_at: now - 10000, start_balance: '1000', balance: '1000' },
    rounds: [8, 9, 10, 11, 10].map((n, i) => ({ n, t: now - 5000 + i * 1000 })),
    observation: { observed_at: now - 200, snapshot: {
      round: 'TABLE1', balance: 1000, results: [8, 9, 10, 11, 10], timer: 18,
      odds: { back: { 8: 12.2, 9: 5.95, 10: 3.2, 11: 2.08 } },
    } },
    request: { deviceId: 'device', sessionId: 'session', round: 'TABLE1', observedAt: now - 200 },
  };
}

for (const [label, change, reason, stop] of [
  ['disabled', x => x.settings.autoClick = false, /disabled/],
  ['unarmed session', x => x.request.sessionArmed = false, /session start/],
  ['newer balance', x => x.session.balance_sequence = now, /balance update/],
  ['already settled', x => x.rounds.at(-1).quote = { round: 'TABLE1' }, /settled/],
  ['zero', x => x.settings.autoClickAmount = 0, /amount/],
  ['invalid amount', x => x.settings.autoClickAmount = Infinity, /amount/],
  ['ended', x => x.session.ended_at = now, /active session/, 'session'],
  ['session changed', x => x.request.sessionId = 'other', /active session/, 'session'],
  ['invalid start', x => x.session.started_at = null, /session state/],
  ['invalid limits', x => x.limits.budget = -1, /limits/],
  ['budget', (x, s) => { x.limits.lossLimit = 0; s.balance = 700; }, /budget/, 'loss'],
  ['loss', (x, s) => s.balance = 900, /loss/, 'loss'],
  ['stored loss', x => x.session.balance = '900', /loss/, 'loss'],
  ['risk', (x, s) => s.balance = 920, /risk/],
  ['profit', (x, s) => s.balance = 1200, /profit/, 'target'],
  ['double', (x, s) => s.balance = 2000, /2x/, 'target2x'],
  ['time', x => x.session.started_at = now - 600000, /time/, 'time'],
  ['hold', x => x.request.receiptHold = true, /My Bet/],
  ['pending', x => x.request.pendingBet = true, /previous/],
  ['gap', x => x.request.resultGap = true, /continuous/],
  ['missing', x => x.observation = null, /stale/],
  ['stale', x => x.observation.observed_at = now - 3000, /stale/],
  ['future', x => x.observation.observed_at = now + 1, /stale/],
  ['closed', (x, s) => s.marketClosed = true, /closed/],
  ['disconnected', (x, s) => s.disconnected = true, /disconnected/],
  ['changed', (x, s) => s.round = 'TABLE2', /changed/],
  ['missing timer', (x, s) => s.timer = null, /clock/],
  ['cutoff', (x, s) => s.timer = 5, /cutoff/],
  ['too early', (x, s) => s.timer = 26, /window/],
  ['strip', (x, s) => s.results = [], /strip/],
  ['bad odds', (x, s) => s.odds.back[11] = 1, /odds/],
  ['missing odds', (x, s) => delete s.odds, /odds/],
  ['unknown player', x => x.settings.autoClickNumber = '12', /target/],
  ['prediction without history', x => { x.settings.autoClickNumber = 'prediction'; x.rounds = []; }, /history/],
  ['streak wait', x => { x.settings.autoClickSmartStreak = true; x.rounds.pop(); }, /waiting/],
  ['streak exposure', x => { x.settings.autoClickSmartStreak = true; x.rounds.at(-1).n = 11; }, /risk|budget/],
]) {
  test('backend skips ' + label, () => {
    const input = fixture();
    change(input, input.observation.snapshot);
    const result = decidePlay(input);
    assert.equal(result.shouldBet, false);
    assert.match(result.reason, reason);
    if (stop) assert.equal(result.stopReason, stop);
  });
}

test('deterministic fixed, prediction and streak decisions bind the session, clock and price', () => {
  const input = fixture();
  input.session.started_at = now - 599500;
  const fixed = decidePlay(input);
  assert.deepEqual(fixed, decidePlay(input));
  assert.equal(fixed.shouldBet, true);
  assert.equal(fixed.minimumOdds, 2.08);
  assert.equal(fixed.expiresAt, now + 500);
  assert.equal(fixed.round, input.request.round);
  input.settings.autoClickNumber = 'prediction';
  assert.equal(decidePlay(input).number, game.autoPrediction(input.rounds.map(r => r.n)).number);
  input.settings.autoClickSmartStreak = true;
  input.settings.autoClickSmartStreakMult = 3;
  input.rounds.at(-1).n = 11;
  const streak = decidePlay(input);
  assert.equal(streak.amount, 75);
  assert.equal(streak.number, 11);
});

test('backend matches a Lay loss to the quoted market and requires two later hits', () => {
  const x = fixture();
  x.settings.autoClickPauseAfterLoss = true;
  x.request.receipt = { number: 10, side: 'lay', marketRound: 'PREV1', observedAt: now - 1500 };
  assert.equal(decidePlay(x).reviewReceipt, true);
  x.rounds.at(-1).quote = { round: 'PREV1' };
  const settled = decidePlay(x);
  assert.equal(settled.settledRound, 'PREV1');
  assert.equal(settled.lossAt, now - 1000);
  delete x.request.receipt;
  x.request.lossAt = settled.lossAt;
  for (let i = 0; i < 2; i++) {
    assert.equal(decidePlay(x).shouldBet, false);
    x.rounds.push({ n: game.autoPrediction(x.rounds.map(r => r.n)).number, t: now - 900 + i });
  }
  assert.equal(decidePlay(x).shouldBet, true);
  assert.equal(decidePlay(x).lossAt, null);
});

test('history mode uses live side bounds and checks Lay liability', () => {
  const x = fixture();
  x.settings.autoClickNumber = 'auto';
  const odds = x.observation.snapshot.odds;
  odds.lay = { 8: 7, 9: 6.3, 10: 3.5, 11: 2.18 };
  x.limits.lossLimit = 200;
  const lay = decidePlay(x);
  assert.equal(lay.side, 'lay', lay.reason);
  assert.equal(lay.maximumOdds, 7);
  x.limits.lossLimit = 100;
  const rejected = decidePlay(x);
  assert.equal(rejected.shouldBet, false);
  assert.match(rejected.reason, /risk/);
  delete odds.lay;
  odds.back[11] = 2.5;
  const back = decidePlay(x);
  assert.equal(back.side, 'back', back.reason);
  assert.equal(back.minimumOdds, 2.5);
});

test('a unique delayed quote can settle the previous bet, while conflicting or missing evidence cannot', () => {
  const x = fixture();
  x.request.receipt = { number: 11, side: 'back', marketRound: 'PREV1', observedAt: now - 2500 };
  x.rounds.at(-1).quote = {round:'PREV1'};
  assert.equal(decidePlay(x).settledRound, 'PREV1');
  x.rounds.at(-2).quote = {round:'PREV1'};
  assert.equal(decidePlay(x).reviewReceipt, true);
  delete x.rounds.at(-2).quote;
  x.rounds.at(-1).gap = true;
  assert.equal(decidePlay(x).reviewReceipt, true);
  x.rounds = [];
  assert.match(decidePlay(x).reason, /Waiting/);
  x.request.receipt.observedAt = now - 150000;
  assert.equal(decidePlay(x).reviewReceipt, true);
});

test('a reviewed loss survives a missing desktop acknowledgment until two new hits', () => {
  const x = fixture();
  x.settings.autoClickPauseAfterLoss = true;
  x.settings.receiptReview = { outcome:'lost', at:now-1000 };
  for (let count=0; count<2; count++) {
    const decision = decidePlay(x);
    assert.equal(decision.shouldBet,false);
    assert.equal(decision.lossAt,now-1000);
    x.rounds.push({n:game.autoPrediction(x.rounds.map(r => r.n)).number,t:now-900+count});
  }
  assert.equal(decidePlay(x).shouldBet,true);
});
