const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const V32 = require('../lib/game');
const {createMonitor} = require('../server');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'v32-'));
const ODDS = V32.simulate(50000);

test('true chances add up and favour the higher starting number', () => {
  const o = V32.simulate(200000);
  const sum = V32.PLAYERS.reduce((s, p) => s + o.win[p], 0);
  assert.ok(Math.abs(sum - 1) < 1e-9);
  assert.ok(o.win[8] < o.win[9] && o.win[9] < o.win[10] && o.win[10] < o.win[11]);
  assert.ok(Math.abs(o.win[11] - 0.465) < 0.01, `Player 11 ${o.win[11]}`);
  for (const p of V32.PLAYERS) assert.ok(Math.abs(o.odd[p] - 0.5) < 0.01);
});

test('new results are found when the row moves along', () => {
  const before = [11, 9, 10, 11, 11, 11, 10, 11, 8, 9]; // newest on the right
  const after = [9, 10, 11, 11, 11, 10, 11, 8, 9, 10];
  assert.deepStrictEqual(V32.newResults(before, after, 'right').added, [10]);
  const two = [10, 11, 11, 11, 10, 11, 8, 9, 10, 8];
  assert.deepStrictEqual(V32.newResults(before, two, 'right').added, [10, 8]);
  assert.deepStrictEqual(V32.newResults(before, before, 'right').added, []);
});

test('newest-on-left rows and automatic side detection', () => {
  const before = [9, 8, 11, 10, 11, 11, 11, 10, 9, 11]; // newest on the left
  const after = [8, 9, 8, 11, 10, 11, 11, 11, 10, 9];
  assert.deepStrictEqual(V32.newResults(before, after, 'left').added, [8]);
  const r = V32.newResults(before, after, 'auto');
  assert.deepStrictEqual(r.added, [8]);
  assert.strictEqual(r.side, 'left');
});

test('a row that no longer lines up is kept whole and flagged as a gap', () => {
  const r = V32.newResults([8, 8, 8, 8, 8, 8], [9, 10, 11, 9, 10, 11], 'right');
  assert.strictEqual(r.gap, true);
  assert.deepStrictEqual(r.added, [9, 10, 11, 9, 10, 11]);
});

test('settings are checked', () => {
  assert.strictEqual(V32.checkSettings({budget: 0, lossLimit: 10}).ok, false);
  assert.strictEqual(V32.checkSettings({budget: 500, lossLimit: 600}).ok, false);
  const ok = V32.checkSettings({budget: 500, lossLimit: 200, profitTarget: '', timeLimitMin: 30});
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.settings.profitTarget, 0);
});

test('session status reaches the stop-loss, target and time limit', () => {
  const s = {budget: 1000, lossLimit: 200, profitTarget: 100, timeLimitMin: 30};
  const base = {active: true, startedAt: Date.now(), startBalance: 1000};
  assert.strictEqual(V32.sessionStatus(s, {...base, balance: 900}).reached, null);
  assert.strictEqual(V32.sessionStatus(s, {...base, balance: 800}).reached, 'loss');
  assert.strictEqual(V32.sessionStatus(s, {...base, balance: 1100}).reached, 'target');
  assert.strictEqual(V32.sessionStatus(s, {...base, balance: 1000, startedAt: Date.now() - 31 * 60000}).reached, 'time');
});

test('backtest picks only from earlier rounds', () => {
  const values = [11, 11, 11, 11, 10];
  const repeat = V32.backtest(values, ODDS.win).find(b => b.name === 'Repeat last winner');
  assert.strictEqual(repeat.picks, 4);
  assert.strictEqual(repeat.hitRate, 3 / 4);
});

async function withMonitor(fn) {
  const dataDir = tmp();
  const m = createMonitor({port: 0, dataDir, odds: ODDS});
  const port = await m.listen();
  const call = async (p, body) => {
    const r = await fetch(`http://localhost:${port}${p}`, body ? {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)} : {});
    return r.headers.get('content-type').includes('json') ? r.json() : r.text();
  };
  try { await fn({m, call, dataDir, port}); } finally { await m.close(); }
}

test('monitor records rounds, tracks the session and raises the stop-loss alarm', () => withMonitor(async ({m, call, dataDir}) => {
  assert.strictEqual((await call('/api/session/start', {})).ok, false, 'needs settings first');
  assert.strictEqual((await call('/api/settings', {budget: 500, lossLimit: 100, profitTarget: 0, timeLimitMin: 0, newestSide: 'right'})).ok, true);

  m.onSnapshot({results: [11, 9, 10, 11, 11, 11, 10, 11, 8, 9], round: 'V32C1', balance: 1000});
  assert.strictEqual((await call('/api/session/start', {})).ok, true);
  m.onSnapshot({results: [9, 10, 11, 11, 11, 10, 11, 8, 9, 10], round: 'V32C2', balance: 950});
  m.onSnapshot({results: [10, 11, 11, 11, 10, 11, 8, 9, 10, 11], round: 'V32C3', balance: 890});

  const s = await call('/api/state');
  assert.deepStrictEqual(s.values, [10, 11]);
  assert.strictEqual(s.session.status.net, -110);
  assert.strictEqual(s.session.alarm.kind, 'loss');
  assert.strictEqual(s.sessionRounds, 2);

  await call('/api/alarm/ack', {endSession: true});
  const after = await call('/api/state');
  assert.strictEqual(after.session, null);
  assert.strictEqual(after.pastSessions[0].net, -110);

  const csv = await call('/api/rounds.csv');
  assert.match(csv, /,10,/);
  assert.strictEqual(fs.readFileSync(path.join(dataDir, 'rounds.ndjson'), 'utf8').trim().split('\n').length, 2);
}));

test('other websites cannot drive the monitor', () => withMonitor(async ({port}) => {
  const r = await fetch(`http://localhost:${port}/api/stop`, {method: 'POST', headers: {Origin: 'https://evil.example', 'Content-Type': 'application/json'}, body: '{}'});
  assert.strictEqual(r.status, 403);
}));

test('resuming after a restart adds the rounds missed, or marks a gap', () => {
  const saved = [8, 9, 10, 11, 11, 10, 9, 11, 10, 11, 8, 11]; // oldest first
  const row = saved.slice(-8).concat([9, 10]); // newest on the right, two new rounds
  assert.deepStrictEqual(V32.resumeResults(saved, row, 'right'), {added: [9, 10], gap: false, side: null});
  assert.deepStrictEqual(V32.resumeResults(saved, saved.slice(-10), 'right').added, []);
  assert.strictEqual(V32.resumeResults(saved, [9, 9, 9, 9, 9, 9, 9, 9, 9, 9], 'right').gap, true);
});

test('restart through the monitor marks the first new round as a gap', () => withMonitor(async ({m}) => {
  m.onSnapshot({results: [11, 9, 10, 11, 11, 11, 10, 11, 8, 9]});
  m.onSnapshot({results: [9, 10, 11, 11, 11, 10, 11, 8, 9, 10]});
  await m.stop();
  m.onSnapshot({results: [8, 8, 9, 9, 8, 8, 9, 9, 8, 8]}); // doesn't line up: rounds were missed
  m.onSnapshot({results: [8, 9, 9, 8, 8, 9, 9, 8, 8, 11]});
  const s = m.state();
  assert.deepStrictEqual(s.values, [10, 11]);
  assert.deepStrictEqual(s.gaps, [1]);
}));

test('exact chances count every one of the 863,040 deals', () => {
  const e = V32.exact();
  assert.strictEqual(e.deals, 32 * 31 * 30 * 29);
  const outright = V32.PLAYERS.reduce((s, p) => s + e.outright[p], 0);
  assert.strictEqual(outright + e.ties[2] + e.ties[3] + e.ties[4], e.deals);
  assert.ok(Math.abs(V32.PLAYERS.reduce((s, p) => s + e.win[p], 0) - 1) < 1e-12);
  assert.ok(Math.abs(e.win[11] - 0.4649) < 0.0005, `Player 11 ${e.win[11]}`);
  assert.strictEqual(e.cardChance[11][13].chance, 1, 'Player 11 with a King (24) always wins');
  assert.strictEqual(e.cardChance[8][6].chance, 0, 'Player 8 with a 6 (14) never wins');
  // Close to the simulation of fair rounds.
  for (const p of V32.PLAYERS) assert.ok(Math.abs(e.win[p] - ODDS.win[p]) < 0.01);
  // Known cards: Player 11 has a 6 (17) and Player 8 a King (21), so Player 11 can't win.
  assert.strictEqual(V32.exact({11: 6, 8: 13}).win[11], 0);
  assert.strictEqual(V32.exact({8: 13, 9: 13, 10: 13, 11: 13}).deals, 1);
});

test('the dashboard is warned when rounds stop arriving, and recovers when they return', async () => {
  const m = createMonitor({port: 0, dataDir: tmp(), odds: ODDS, staleMs: 120});
  await m.listen();
  try {
    m.onSnapshot({results: [11, 9, 10, 11, 11, 11, 10, 11, 8, 9]});
    assert.strictEqual(m.state().capture.status, 'live');
    await new Promise(r => setTimeout(r, 300));
    assert.strictEqual(m.state().capture.status, 'stale');
    assert.strictEqual(m.state().capture.resultGapPending, true);
    m.onSnapshot({results: [11, 9, 10, 11, 11, 11, 10, 11, 8, 9], balance: 900}); // balance only: still stale
    assert.strictEqual(m.state().capture.status, 'stale');
    m.onSnapshot({results: [9, 10, 11, 11, 11, 10, 11, 8, 9, 10]});
    assert.strictEqual(m.state().capture.status, 'live');
    assert.strictEqual(m.state().recent[0].gapReason, 'capture-timeout');
  } finally { await m.close(); }
});

test('a zero balance shown while the page loads is ignored', () => withMonitor(async ({m}) => {
  m.onSnapshot({balance: 0});
  assert.strictEqual(m.state().capture.balance, null);
  m.onSnapshot({results: [11, 9, 10, 11, 11, 11, 10, 11, 8, 9], balance: 1861.07});
  assert.strictEqual(m.state().capture.firstBalance, 1861.07);
  m.onSnapshot({results: [9, 10, 11, 11, 11, 10, 11, 8, 9, 10], balance: 1841.07});
  assert.strictEqual(m.state().capture.balance, 1841.07);
  assert.strictEqual(m.state().capture.firstBalance, 1861.07);
}));

test('practice autoplay settles pretend bets at the table odds and stops at its limits', () => {
  assert.strictEqual(V32.checkPractice({stake: 0, startBalance: 100}).ok, false);
  assert.strictEqual(V32.checkPractice({stake: 50, startBalance: 100, stopLoss: 200}).ok, false);
  const p = V32.checkPractice({method: 'Always Player 11', stake: 100, startBalance: 1000, stopLoss: 250, target: 0, maxRounds: 0}).practice;
  let run = V32.newPractice(p, [10, 9], Date.now(), TEST_ODDS);
  assert.strictEqual(run.nextPick, 11);
  run = V32.practiceStep(run, [10, 9], 11, {odds: TEST_ODDS}); // win: 100 x (2.08 - 1)
  assert.strictEqual(run.balance, 1108);
  run = V32.practiceStep(run, [10, 9, 11], 9, {gap: true, odds: TEST_ODDS}); // void
  assert.strictEqual(run.balance, 1108);
  assert.strictEqual(run.rounds, 1);
  for (const r of [8, 9, 10]) run = V32.practiceStep(run, [], r, {odds: TEST_ODDS});
  assert.strictEqual(run.balance, 808);
  assert.strictEqual(run.active, true);
  run = V32.practiceStep(run, [], 10, {odds: TEST_ODDS}); // 708: down 292, past the 250 stop-loss
  assert.strictEqual(run.active, false);
  assert.strictEqual(run.stopped, 'loss');
  const after = V32.practiceStep(run, [], 11, {odds: TEST_ODDS});
  assert.strictEqual(after.balance, 708, 'a stopped run takes no more bets');
});

test('practice martingale doubles after a loss and resets after a win', () => {
  const p = V32.checkPractice({method: 'Always Player 8', stake: 10, startBalance: 1000, progression: 'double'}).practice;
  let run = V32.newPractice(p, [], Date.now(), TEST_ODDS);
  const o = {odds: TEST_ODDS};
  run = V32.practiceStep(run, [], 11, o); run = V32.practiceStep(run, [], 11, o);
  assert.strictEqual(run.nextStake, 40);
  run = V32.practiceStep(run, [], 8, o); // 40 x 11.2 = 448
  assert.strictEqual(run.balance, 1000 - 30 + 448);
  assert.strictEqual(run.nextStake, 10);
});

test('practice autoplay runs on captured rounds through the monitor', () => withMonitor(async ({m, call}) => {
  m.onSnapshot({results: [11, 9, 10, 11, 11, 11, 10, 11, 8, 9]});
  assert.strictEqual((await call('/api/practice/start', {method: 'Always Player 11', stake: 100, startBalance: 1000})).ok, false, 'needs odds read from the table');
  m.onSnapshot({results: [11, 9, 10, 11, 11, 11, 10, 11, 8, 9], odds: {back: TEST_ODDS, lay: {8: 13.7, 9: 6.45, 10: 3.45, 11: 2.18}}});
  assert.deepStrictEqual((await call('/api/state')).tableOdds.back, TEST_ODDS);
  assert.strictEqual((await call('/api/practice/start', {method: 'Always Player 11', stake: 100, startBalance: 1000})).ok, true);
  const initial = [11, 9, 10, 11, 11, 11, 10, 11, 8, 9];
  const win = [9, 10, 11, 11, 11, 10, 11, 8, 9, 11];
  const loss = [10, 11, 11, 11, 10, 11, 8, 9, 11, 8];
  m.onSnapshot({results: initial, round: 'PRAC001', timer: 28, odds: {back: TEST_ODDS}});
  m.onSnapshot({results: win, round: 'PRAC002', timer: 28, odds: {back: {...TEST_ODDS, 11: 9}}});
  m.onSnapshot({results: win, round: 'PRAC002', timer: 27, odds: {back: TEST_ODDS}});
  m.onSnapshot({results: loss, round: 'PRAC003', timer: 28});
  m.onSnapshot({results: [...loss.slice(1), 11], round: 'PRAC004'});
  let s = await call('/api/state');
  assert.strictEqual(s.practice.rounds, 2);
  assert.strictEqual(s.practice.balance, 1008);
  assert.strictEqual(s.practice.bets[0].odds, 2.08, 'the result uses the odds captured before it');
  assert.strictEqual(s.practice.bets.at(-1).void, 'odds', 'cached prices cannot settle an unpriced result');
  await call('/api/practice/stop', {});
  s = await call('/api/state');
  assert.strictEqual(s.practice.active, false);
  assert.strictEqual(s.practice.stopped, 'you');
}));

const Models = require('../lib/models');
// Test-only data: a seeded generator and fair rounds dealt from the 32-card rules. The app itself
// never uses simulated rounds; it trains only on rounds captured from the game.
function rng(seed = 1) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function simulateRounds(n, seed) {
  const rand = rng(seed), out = [], d = V32.DECK.slice();
  for (let r = 0; r < n; r++) {
    let top = d.length;
    const draw = () => { const j = Math.floor(rand() * top); top--; const t = d[j]; d[j] = d[top]; d[top] = t; return t; };
    const total = V32.PLAYERS.slice();
    let alive = [0, 1, 2, 3];
    while (alive.length > 1 && top >= alive.length) {
      for (const i of alive) total[i] += draw();
      const best = Math.max(...alive.map(i => total[i]));
      alive = alive.filter(i => total[i] === best);
    }
    out.push(V32.PLAYERS[alive[Math.floor(rand() * alive.length)]]);
  }
  return out;
}
const TEST_ODDS = {8: 12.2, 9: 5.95, 10: 3.2, 11: 2.08}; // as read from the table in a real capture


test('trained models never beat the 32-card math on a fair game', () => {
  const res = Models.train(simulateRounds(60000, 11), {prior: V32.exact().win, odds: TEST_ODDS, warmup: 500});
  assert.strictEqual(res[0].name, '32-card math (exact)');
  for (const m of res.slice(1)) {
    assert.ok(m.z < 2.5, `${m.name} z ${m.z}`);
    assert.ok(m.logScore >= res[0].logScore - 0.002, `${m.name} log ${m.logScore}`);
    assert.ok(m.net < 0, `${m.name} would have made money`);
  }
  assert.strictEqual(res[0].nextPick, 11);
});

test('a trained model does find a pattern when the game has one', () => {
  // A rigged game: Player 9 always follows Player 8. The sequence model should learn it.
  const rand = rng(5), values = [];
  for (let i = 0; i < 6000; i++) values.push(values.at(-1) === 8 ? 9 : V32.PLAYERS[Math.floor(rand() * 4)]);
  const seq = Models.train(values, {prior: V32.exact().win}).find(m => m.name === 'Sequence model (last 1)');
  assert.ok(seq.z > 2.5, `z ${seq.z}`);
});

test('without odds read from the table, a pretend bet is void, not settled at made-up odds', () => {
  const p = V32.checkPractice({method: 'Always Player 11', stake: 100, startBalance: 1000}).practice;
  let run = V32.newPractice(p, [], Date.now(), null);
  run = V32.practiceStep(run, [], 11);
  assert.strictEqual(run.balance, 1000);
  assert.strictEqual(run.bets[0].void, 'odds');
});

test('model money figures need odds read from the table', () => {
  const res = Models.train([11, 10, 11, 9, 11, 8, 10, 11], {prior: V32.exact().win});
  assert.strictEqual(res[0].net, null);
  assert.ok(res[0].hitRate != null);
});

test("the monitor never reads its own dashboard as if it were the game", () => withMonitor(async ({m, port}) => {
  assert.strictEqual(m.isOwnPage(`http://localhost:${port}/`), true);
  assert.strictEqual(m.isOwnPage(`http://127.0.0.1:${port}/#x`), true);
  assert.strictEqual(m.isOwnPage('https://d.broplay247.com/game-screen-play'), false);
  assert.strictEqual(m.isOwnPage(`http://localhost:${port}/demo`), true, 'demo table only exists in test mode');
}));

test('rounds found when capture resumes have no Round ID (they finished while it was off)', () => withMonitor(async ({m}) => {
  let row = [11, 9, 10, 11, 11, 11, 10, 11, 8, 9, 10, 11]; // newest on the right
  m.onSnapshot({results: row, round: 'V32C0'});
  const next = [8, 9, 10, 11, 11, 10, 9, 11, 10, 8];
  next.forEach((n, i) => { row = row.slice(1).concat(n); m.onSnapshot({results: row, round: 'V32C' + (i + 1)}); });
  assert.strictEqual(m.state().recent[0].round, 'V32C10');
  await m.stop();
  row = row.slice(1).concat(9); // 9 finished while capture was off
  m.onSnapshot({results: row, round: 'V32C12'});
  const r = m.state().recent;
  assert.strictEqual(r[0].n, 9);
  assert.strictEqual(r[0].round, null);
}));

test('Auto picks the method with the best record on the captured rounds, and plays it', () => {
  assert.strictEqual(V32.autoChoose([11, 10, 9]).method, 'Always Player 11', 'too few rounds: highest true chance');
  const h = []; for (let i = 0; i < 120; i++) h.push(i % 2 ? 9 : 10); // 10, 9, 10, 9 ...: "same as 2 rounds ago" always right
  const c = V32.autoChoose(h);
  assert.strictEqual(c.method, 'Same as 2 rounds ago');
  assert.ok(c.hitRate > 0.99, String(c.hitRate)); // the very first round has no round 2 before it
  const p = V32.checkPractice({stake: 10, startBalance: 100}).practice;
  assert.strictEqual(p.method, V32.AUTO, 'Auto is the default');
  const run = V32.newPractice(p, h, Date.now(), TEST_ODDS);
  assert.strictEqual(run.nextPick, 10);
  assert.strictEqual(run.nextChosen.method, 'Same as 2 rounds ago');
  const after = V32.practiceStep(run, h, 10, {odds: TEST_ODDS});
  assert.strictEqual(after.bets[0].by, 'Same as 2 rounds ago');
  assert.strictEqual(after.balance, 100 + 10 * (3.2 - 1));
});

test('a brief "Bal: 0" while the table reloads never triggers the stop-loss', () => withMonitor(async ({m, call}) => {
  await call('/api/settings', {budget: 500, lossLimit: 100, profitTarget: 0, timeLimitMin: 0, newestSide: 'right'});
  const row = [11, 9, 10, 11, 11, 11, 10, 11, 8, 9];
  m.onSnapshot({results: row, balance: 1861.07});
  assert.strictEqual((await call('/api/session/start', {})).ok, true);
  m.onSnapshot({results: row, balance: 0}); // table reloading
  let s = await call('/api/state');
  assert.strictEqual(s.capture.balance, 1861.07);
  assert.strictEqual(s.session.alarm, null);
  m.onSnapshot({results: row, balance: 1861.07});
  s = await call('/api/state');
  assert.strictEqual(s.session.alarm, null);
}));

test('a Round ID is never given to two different results', () => withMonitor(async ({m}) => {
  let row = [11, 9, 10, 11, 11, 11, 10, 11, 8, 9];
  m.onSnapshot({results: row, round: 'V32C1'});
  row = row.slice(1).concat(10); m.onSnapshot({results: row, round: 'V32C1'});
  row = row.slice(1).concat(8); m.onSnapshot({results: row, round: 'V32C1'}); // header didn't move
  const r = m.state().recent;
  assert.strictEqual(r[1].round, 'V32C1');
  assert.strictEqual(r[0].round, null);
}));

test('ending the session also stops practice autoplay', () => withMonitor(async ({m, call}) => {
  await call('/api/settings', {budget: 500, lossLimit: 100, profitTarget: 0, timeLimitMin: 0, newestSide: 'right'});
  m.onSnapshot({results: [11, 9, 10, 11, 11, 11, 10, 11, 8, 9], balance: 1000, odds: {back: TEST_ODDS}});
  assert.strictEqual((await call('/api/practice/start', {stake: 50, startBalance: 1000, stopLoss: 100})).ok, true);
  assert.strictEqual((await call('/api/session/start', {})).ok, true);
  await call('/api/session/end', {});
  const s = await call('/api/state');
  assert.strictEqual(s.practice.active, false);
  assert.strictEqual(s.practice.stopped, 'session');
}));

test('autoplay refuses a stake bigger than its stop-loss', () => {
  assert.strictEqual(V32.checkPractice({stake: 500, startBalance: 1861, stopLoss: 100}).ok, false);
  assert.strictEqual(V32.checkPractice({stake: 50, startBalance: 1861, stopLoss: 100}).ok, true);
});

test('settings support autoClick, autoClickNumber and autoClickAmount', () => {
  const s = V32.checkSettings({budget: 500, lossLimit: 100, autoClick: true, autoClickNumber: '11', autoClickAmount: 200, autoClickPauseAfterLoss: true});
  assert.strictEqual(s.ok, true);
  assert.strictEqual(s.settings.autoClick, true);
  assert.strictEqual(s.settings.autoClickNumber, '11');
  assert.strictEqual(s.settings.autoClickAmount, 200);
  assert.strictEqual(s.settings.autoClickPauseAfterLoss, true);
});

test('auto-pause signal compares each result with a prediction made from earlier rounds', () => {
  const history = Array(30).fill(11);
  const prediction = V32.autoPrediction(history);
  assert.strictEqual(prediction.number, 11, 'the low-history fallback is explicit and testable');
  assert.ok(prediction.method);
  assert.strictEqual(V32.autoPrediction([...history, 9]).number, V32.SYSTEMS[V32.autoChoose([...history, 9]).method]([...history, 9]));
});

test('auto-click loss gate pauses on one loss and resumes only after a later prediction hit', () => {
  let gate = V32.advanceAutoClickLossGate(false, {pauseAfterLoss: true, loss: true, prediction: 11, result: 9});
  assert.deepStrictEqual(gate, {waiting: true, paused: true, matched: false});
  gate = V32.advanceAutoClickLossGate(gate.waiting, {pauseAfterLoss: true, prediction: 11, result: 10});
  assert.deepStrictEqual(gate, {waiting: true, paused: false, matched: false});
  gate = V32.advanceAutoClickLossGate(gate.waiting, {pauseAfterLoss: true, prediction: 11, result: 11});
  assert.deepStrictEqual(gate, {waiting: false, paused: false, matched: true});
  gate = V32.advanceAutoClickLossGate(true, {pauseAfterLoss: false, prediction: 11, result: 10});
  assert.deepStrictEqual(gate, {waiting: false, paused: false, matched: false});
});

test('autoclick toggle and state endpoint work through the monitor', () => withMonitor(async ({call}) => {
  await call('/api/settings', {budget: 500, lossLimit: 100, profitTarget: 0, timeLimitMin: 0, newestSide: 'right', autoClickPauseAfterLoss: true});
  let s = await call('/api/state');
  assert.strictEqual(s.autoClick.enabled, false);
  assert.strictEqual(s.autoClick.pauseAfterLoss, true);
  assert.strictEqual(s.autoClick.waitingForPrediction, false);

  const toggled = await call('/api/autoclick/toggle', {enabled: true, number: '10', amount: 50});
  assert.strictEqual(toggled.ok, true);

  s = await call('/api/state');
  assert.strictEqual(s.autoClick.enabled, true);
  assert.strictEqual(s.autoClick.number, '10');
  assert.strictEqual(s.autoClick.amount, 50);
}));

test('desktop Auto-click is armed by a new session and preserves interrupted submission holds', async () => {
  const dataDir = tmp();
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({autoClick: true, autoClickAmount: 20, budget:500, lossLimit:100}));
  fs.writeFileSync(path.join(dataDir, 'session.json'), JSON.stringify({active:true, startedAt:Date.now(), startBalance:500, balance:500}));
  fs.writeFileSync(path.join(dataDir, 'bet-tracking.json'), JSON.stringify({pending: [], submitting: true}));
  const monitor = createMonitor({port: 0, dataDir, odds: ODDS, embedded: {close() {}}});
  try {
    const port = await monitor.listen();
    assert.strictEqual(monitor.state().autoClick.enabled, false);
    assert.strictEqual(monitor.state().autoClick.receiptHold, true);
    assert.strictEqual(monitor.state().autoClick.receiptHoldReason, 'interrupted-submission');
    const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
    assert.strictEqual(persisted.autoClick, true);
    assert.strictEqual(persisted.autoClickReceiptHold, true);
    const post = async (route, body = {}) => (await fetch(`http://127.0.0.1:${port}${route}`, {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body),
    })).json();
    assert.strictEqual((await post('/api/session/end')).ok, true);
    assert.strictEqual(monitor.state().autoClick.enabled, false);
    assert.strictEqual((await post('/api/session/start', {startBalance:500})).ok, true);
    assert.strictEqual(monitor.state().autoClick.enabled, true);
    assert.strictEqual(monitor.state().autoClick.receiptHold, true);
    assert.strictEqual((await post('/api/session/end')).ok, true);
    assert.strictEqual(monitor.state().autoClick.enabled, false);
  } finally {
    await monitor.close();
    fs.rmSync(dataDir, {recursive: true});
  }
});

test('history-based submissions accept an unknown fee and reject a 100% fee', () => withMonitor(async ({call}) => {
  const settings = {budget:500, lossLimit:100};
  const request = {number:'auto', amount:20};
  await call('/api/settings', {...settings, historyCommissionPct:null});
  assert.match((await call('/api/click', request)).error, /no qualifying recent paper return/i);
  await call('/api/settings', {...settings, historyCommissionPct:100});
  assert.match((await call('/api/click', request)).error, /100% exchange fee leaves no profit/i);
  await call('/api/settings', {...settings, historyCommissionPct:0});
  assert.match((await call('/api/click', request)).error, /no qualifying recent paper return/i);
}));

test('strategy review uses recorded prices and selects only from earlier scored rounds', () => {
  const back = {8: 12, 9: 6, 10: 3, 11: 2};
  const rows = Array.from({length: 102}, (_, i) => ({
    n: i === 101 ? 8 : 11,
    t: i * 10 + 2,
    quote: {round: 'R' + i, t: i * 10 + 1, back},
  }));
  rows.push({n: 11, t: 1040}, {n: 11, t: 1050, gap: true, quote: {round: 'gap', t: 1049, back}});
  const review = V32.reviewQuotedRounds(rows);
  assert.strictEqual(review.quoted, 102);
  const mismatched = V32.reviewQuotedRounds([{...rows[0], round:'OTHER-MARKET'}]);
  assert.strictEqual(mismatched.quoted, 0);
  assert.strictEqual(mismatched.quoteMissReasons['ambiguous-market'], 1);
  const repeated = V32.reviewQuotedRounds([rows[0], rows[0]]);
  assert.strictEqual(repeated.quoted, 1);
  const disputed = V32.reviewQuotedRounds([rows[0], rows[0], {...rows[0], n: 8}]);
  assert.strictEqual(disputed.quoted, 0);
  assert.strictEqual(disputed.quoteMissReasons['ambiguous-market'], 3);
  assert.strictEqual(disputed.paperEvidence.roundsSinceGap, 0);
  assert.strictEqual(review.skipped, 101);
  assert.strictEqual(review.adaptive.bets, 1);
  assert.strictEqual(review.adaptive.units, -1);
  assert.strictEqual(review.baseline.units, 100);
  const modelWin = {8: 0.02, 9: 0.10, 10: 0.39, 11: 0.49};
  assert.strictEqual(V32.reviewQuotedRounds(rows, null, 0, modelWin).modelPrices.positiveRounds, 102);
  assert.strictEqual(V32.reviewQuotedRounds(rows, null, 30, modelWin).modelPrices.positiveRounds, 0);
  const strong = rows.slice(0, 101);
  assert.strictEqual(V32.reviewQuotedRounds(strong.slice(0, 20), back).next.action, 'skip');
  assert.strictEqual(V32.reviewQuotedRounds(strong, back).next.number, 11);
  const exactWin = V32.exact().win;
  assert.strictEqual(V32.reviewQuotedRounds([], {8:12.2, 9:5.95, 10:3.2, 11:2.08}, 0, exactWin).next.reason, V32.PAPER_SKIP_REASONS.model);
  assert.strictEqual(V32.reviewQuotedRounds(strong, {...back, 11:2.08}, 0, exactWin).next.reason, V32.PAPER_SKIP_REASONS.model);
  assert.strictEqual(V32.reviewQuotedRounds(strong, {...back, 11:2.2}, 0, exactWin).next.number, 11);
  assert.strictEqual(V32.reviewQuotedRounds(strong, {...back, 11:2.2}, 5, exactWin).next.reason, V32.PAPER_SKIP_REASONS.model);
  assert.strictEqual(V32.reviewQuotedRounds(strong, {...back, 11: 1.01}).next.action, 'skip');
  assert.strictEqual(V32.reviewQuotedRounds([...strong, {n: 11, t: 1030, gap: true}], back).next.action, 'skip');
  const paperHistory = strong.map(row => ({
    ...row, quote: {...row.quote, paper: {version: 1, action: 'pick', number: 11, price: back[11]}},
  }));
  assert.strictEqual(V32.reviewQuotedRounds(paperHistory.slice(0, 99)).paperEvidence.lowerReturn, null);
  assert.strictEqual(V32.reviewQuotedRounds(paperHistory).paperEvidence.lowerReturn, 1);
  const contradictory = {...paperHistory.at(-1), round:'OTHER-MARKET'};
  const afterConflict = V32.reviewQuotedRounds([...paperHistory, contradictory], back);
  assert.strictEqual(afterConflict.paperEvidence.roundsSinceGap, 0);
  assert.strictEqual(afterConflict.paperEvidence.bets, 0);
  assert.strictEqual(afterConflict.next.reason, V32.PAPER_SKIP_REASONS.continuity);
  assert.strictEqual(V32.reviewQuotedRounds(paperHistory, null, null, exactWin).paperEvidence.bets, 0);
  const feeHistory = paperHistory.map(row => ({...row, quote: {...row.quote, paper: {...row.quote.paper, commissionPct: 10}}}));
  const netReview = V32.reviewQuotedRounds(feeHistory, back, 10);
  assert.ok(Math.abs(netReview.paperEvidence.lowerReturn - 0.9) < 1e-9);
  assert.strictEqual(V32.reviewQuotedRounds(feeHistory, back, 11).paperEvidence.bets, 0);
  assert.strictEqual(V32.reviewQuotedRounds(feeHistory, back, 100).next.action, 'skip');
  assert.strictEqual(V32.reviewQuotedRounds([...paperHistory, {n: 11, t: 1030, gap: true}]).paperEvidence.bets, 0);
  const resume = V32.reviewQuotedRounds([...paperHistory, {n:11,t:1030,gap:true}, {n:10,t:1040},
    {n:11,t:1050,quote:{round:'RECOVERY',t:1049,back}}]);
  assert.strictEqual(resume.paperEvidence.pricedSinceGap, 1);
  assert.strictEqual(resume.paperEvidence.roundsSinceGap, 2);
  assert.strictEqual(V32.reviewQuotedRounds([...paperHistory, {n:11,t:1030,gap:true}], back).next.reason, V32.PAPER_SKIP_REASONS.continuity);
  const afterGap = Array.from({length: 20}, (_, i) => ({n:11,t:1100 + i}));
  const recovered = V32.reviewQuotedRounds([...paperHistory, {n:11,t:1030,gap:true}, ...afterGap], back);
  assert.strictEqual(recovered.next.number, 11, 'paper review can use priced evidence from before the gap');
  assert.strictEqual(recovered.paperEvidence.bets, 0, 'the live paper return gate still resets at a gap');
});

test('monitor persists a pre-result quote and skips ambiguous pricing', () => withMonitor(async ({m, call, dataDir}) => {
  await call('/api/settings', {budget: 500, lossLimit: 100, timeLimitMin: 0, newestSide: 'right'});
  const initial = [8, 11, 10, 11, 9, 10, 11, 8, 9, 10];
  const following = [...initial.slice(1), 11];
  const back = {8: 12, 9: 6, 10: 3, 11: 2.08};
  m.onSnapshot({results: initial, round: 'ROUND001', timer: 28, odds: {back}});
  const beforeResult = JSON.parse(fs.readFileSync(path.join(dataDir, 'paper-decision.json'), 'utf8'));
  assert.strictEqual(beforeResult.round, 'ROUND001');
  assert.strictEqual(beforeResult.paper.action, 'skip');
  m.onSnapshot({results: following, round: 'ROUND002', timer: 29, odds: {back: {...back, 11: 9}}});
  const stored = fs.readFileSync(path.join(dataDir, 'rounds.ndjson'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.strictEqual(stored.at(-1).quote.round, 'ROUND001');
  assert.strictEqual(stored.at(-1).round, 'ROUND001', 'the completed result uses its own market ID');
  assert.strictEqual(stored.at(-1).quote.back[11], 2.08);
  assert.deepStrictEqual(stored.at(-1).quote.paper, beforeResult.paper);
  m.onSnapshot({results: following, round: 'ROUND002', timer: 28, odds: {back}});
  m.onSnapshot({results: following, round: 'ROUND003', timer: 28, odds: {back}});
  m.onSnapshot({results: [...following.slice(1), 8], round: 'ROUND004', timer: 0});
  const review = await call('/api/history/strategy-review');
  assert.strictEqual(review.quoted, 1);
  assert.strictEqual(review.paper.decisions, 1);
  assert.strictEqual(review.paperSkips.collecting, 1);
  assert.ok(Math.abs(review.baseline.units - 1.08) < 1e-9);
  assert.strictEqual(review.quoteMissReasons['ambiguous-market'], 1);
}));

test('unchanged results across distinct open markets flag a gap without inventing winners', () => withMonitor(async ({m, call}) => {
  await call('/api/settings', {budget: 500, lossLimit: 100, timeLimitMin: 0, newestSide: 'right'});
  const results = [8, 11, 10, 11, 9, 10, 11, 8, 9, 10];
  const back = {8: 12, 9: 6, 10: 3, 11: 2.08};
  const read = (round, strip = results) => m.onSnapshot({results: strip, round, timer: 28, odds: {back}});
  read('MARKET01');
  read('MARKET01');
  read('MARKET02');
  read('MARKET03');
  assert.notStrictEqual(m.state().capture.resultGapPending, true);
  read('MARKET04');
  assert.strictEqual(m.state().capture.resultGapPending, true);
  assert.strictEqual(m.state().total, 0);
  assert.strictEqual((await call('/api/history/strategy-review')).currentPaper, null);
  read('MARKET05', [...results.slice(1), 11]);
  assert.strictEqual(m.state().capture.resultGapPending, false);
  assert.strictEqual(m.state().total, 1);
  assert.strictEqual(m.state().recent[0].gap, true);
  assert.strictEqual(m.state().recent[0].gapReason, 'unchanged-result-strip');
  assert.strictEqual(m.state().recent[0].quote, undefined);
}));

test('synced quotes retain original prices and review each capture source separately', () => withMonitor(async ({call}) => {
  const source = '15f711b1-6c0d-4099-a53d-9c5d4a708af0';
  const other = 'd6b64c98-d592-4a22-bcec-2b516ae7fca7';
  const row = {n: 11, t: 20, quote: {round: 'ROUND1', t: 10, remaining: 28, back: TEST_ODDS,
    paper: {version: 1, action: 'pick', number: 11, price: 2.08}}};
  const sync = (origin, offset, items) => call('/api/sync/rounds', {source: origin, offset, items});
  const review = origin => call('/api/history/strategy-review' + (origin ? '?source=' + origin : ''));
  assert.strictEqual((await sync(source, 0, [row])).ok, true);
  assert.strictEqual((await sync(source, 0, [row])).ok, true);
  assert.strictEqual((await sync(other, 0, [{n: 8, t: 21, gap: true, gapReason: 'disconnect'}])).ok, true);
  assert.strictEqual((await sync(other, 1, [{n:9, t:3000, gap:true, gapReason:'missing-result-strip', stripUnavailableMs:2500}])).ok, true);
  assert.strictEqual((await sync(source, 2, [{...row, t: 30}])).ok, true);
  assert.strictEqual((await sync(source, 3, [{...row, quote: {...row.quote, t: 21}}])).ok, false);
  assert.strictEqual((await review()).rounds, 0);
  assert.strictEqual((await review(other)).quoted, 0);
  assert.strictEqual((await call('/api/history?excludeLatest=0')).items.find(item => item.t === 21).gapReason, 'disconnect');
  const history = (await call('/api/history?excludeLatest=0')).items;
  assert.strictEqual(history.find(item => item.t === 3000).stripUnavailableMs, 2500);
  assert.strictEqual(history.find(item => item.t === 3000).preds, null);
  assert.strictEqual(history.find(item => item.t === 30).preds, null, 'cannot predict through a missing source offset');
  assert.strictEqual((await sync(source, 3, [{n:8,t:40}])).ok, true);
  assert.strictEqual((await call('/api/history?excludeLatest=0')).items.find(item => item.t === 40).preds.rep, 11);
  const result = await review(source);
  assert.strictEqual(result.rounds, 3);
  assert.strictEqual(result.quoted, 1);
  assert.strictEqual(result.paper.bets, 1);
  assert.ok(Math.abs(result.paper.units - 1.08) < 1e-9);
}));

test('RidersExch results without an attributed market have no round ID', async () => {
  const dataDir = tmp();
  fs.writeFileSync(path.join(dataDir, 'meta.json'), JSON.stringify({url:'https://ridersexch.com/casino/card32'}));
  const m = createMonitor({port:0, dataDir, odds:ODDS});
  try {
    const results = [8, 11, 10, 11, 9, 10, 11, 8, 9, 10];
    m.onSnapshot({round:'MARKET01', results});
    m.onSnapshot({round:'MARKET02', results:[...results.slice(1), 11]});
    assert.strictEqual(m.state().recent[0].n, 11);
    assert.strictEqual(m.state().recent[0].round, null);
  } finally {
    await m.close();
  }
});

test('RidersExch confirmation requires a result attributed to the bet market', async () => {
  for (const marketRound of ['MARKET01', 'MARKET02', null]) {
    const dataDir = tmp();
    fs.writeFileSync(path.join(dataDir, 'meta.json'), JSON.stringify({url:'https://ridersexch.com/casino/card32'}));
    fs.writeFileSync(path.join(dataDir, 'bet-tracking.json'), JSON.stringify({
      submitting:false, pending:[{number:11, amount:20, afterRoundCount:0, marketRound}],
    }));
    const m = createMonitor({port:0, dataDir, odds:ODDS});
    try {
      const results = [8, 11, 10, 11, 9, 10, 11, 8, 9, 10];
      m.onSnapshot({round:'MARKET01', timer:28, results, odds:{back:TEST_ODDS}});
      m.onSnapshot({round:'MARKET02', timer:28, results:[...results.slice(1), 11], odds:{back:TEST_ODDS}});
      assert.strictEqual(m.state().recent[0].round, 'MARKET01');
      assert.strictEqual(m.state().autoClick.receiptHold, marketRound !== 'MARKET01');
    } finally {
      await m.close();
    }
  }
});

test('RidersExch keeps a late quote when the sole successor has no readable market state', async () => {
  const dataDir = tmp();
  fs.writeFileSync(path.join(dataDir, 'meta.json'), JSON.stringify({url:'https://ridersexch.com/casino/card32'}));
  const m = createMonitor({port:0, dataDir, odds:ODDS});
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const results = [8, 11, 10, 11, 9, 10, 11, 8, 9, 10];
    m.onSnapshot({round:'MARKET01', timer:25, results, odds:{back:TEST_ODDS}});
    now += 25000;
    m.onSnapshot({round:'MARKET01', timer:0, results, marketClosed:true});
    now += 59000;
    m.onSnapshot({round:'MARKET02', timer:null, results:[...results.slice(1), 11]});
    assert.strictEqual(m.state().recent[0].round, 'MARKET01');
    assert.strictEqual(m.state().recent[0].quote?.back[11], TEST_ODDS[11]);
  } finally {
    Date.now = realNow;
    await m.close();
  }
});

test('a delayed result uses the closed market quote while its sole successor is open', () => withMonitor(async ({m, call}) => {
  await call('/api/settings', {budget:500, lossLimit:100, timeLimitMin:0, newestSide:'right'});
  const old = [8, 11, 10, 11, 9, 10, 11, 8, 9, 10];
  const read = (round, timer, back, results = old) => m.onSnapshot({round, timer, odds: back ? {back} : null, results});
  read('MARKET01', 28, TEST_ODDS);
  read('MARKET01', 0, null);
  const nextOdds = {...TEST_ODDS, 11: 8};
  read('MARKET02', 29, nextOdds);
  read('MARKET02', 27, nextOdds, [...old.slice(1), 11]);
  const completed = m.state().recent[0];
  assert.strictEqual(completed.quote.round, 'MARKET01');
  assert.strictEqual(completed.round, 'MARKET01');
  assert.strictEqual(completed.quote.back[11], 2.08);
}));

test('capture distinguishes an unreadable countdown from missing market prices', () => withMonitor(async ({m, call}) => {
  await call('/api/settings', {budget:500, lossLimit:100, timeLimitMin:0, newestSide:'right'});
  const old = [8, 11, 10, 11, 9, 10, 11, 8, 9, 10];
  const next = [...old.slice(1), 11];
  m.onSnapshot({round:'MARKET01', timer:null, odds:{back:TEST_ODDS}, results:old});
  m.onSnapshot({round:'MARKET02', timer:0, results:next});
  m.onSnapshot({round:'MARKET03', timer:0, results:[...next.slice(1), 8]});
  const result = await call('/api/history/strategy-review');
  assert.strictEqual(result.quoted, 0);
  assert.strictEqual(result.quoteMissReasons['unreadable-clock'], 1);
  assert.strictEqual(result.quoteMissReasons['no-open-price'], 1);
}));

test('older prices survive a slow result only with observed close and matching market', () => withMonitor(async ({m, call}) => {
  await call('/api/settings', {budget:500, lossLimit:100, timeLimitMin:0, newestSide:'right'});
  const initial = [8, 11, 10, 11, 9, 10, 11, 8, 9, 10];
  const next = [...initial.slice(1), 11];
  const last = [...next.slice(1), 8];
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    m.onSnapshot({results:initial, round:'SLOW001', timer:28, odds:{back:TEST_ODDS}});
    now += 30000;
    m.onSnapshot({results:initial, round:'SLOW001', timer:null, marketClosed:true});
    now += 52000;
    m.onSnapshot({results:next, round:'SLOW001', timer:0});
    assert.strictEqual(m.state().recent[0].quote?.round, 'SLOW001');
    now += 2000;
    m.onSnapshot({results:next, round:'SLOW002', timer:28, odds:{back:TEST_ODDS}});
    now += 82000;
    m.onSnapshot({results:last, round:'SLOW003', timer:0});
    assert.strictEqual(m.state().recent[0].quote, undefined);
    assert.strictEqual(m.state().recent[0].quoteMiss, 'expired-quote');
    assert.strictEqual(m.state().recent[0].quoteMissDetail.observedClose, false);
    now += 2000;
    m.onSnapshot({results:last, round:'SLOW003', timer:28, odds:{back:TEST_ODDS}});
    now += 30000;
    m.onSnapshot({results:last, round:'SLOW003', timer:null, marketClosed:true});
    now += 52000;
    m.onSnapshot({results:[...last.slice(1), 11], round:'SLOW004', timer:28, odds:{back:TEST_ODDS}});
    assert.strictEqual(m.state().recent[0].quote?.round, 'SLOW003');
    const prior = [...last.slice(1), 11];
    const advanced = [...prior.slice(1), 9];
    now += 1000;
    m.onSnapshot({results:prior, round:'SLOW004', timer:25, odds:{back:TEST_ODDS}});
    now += 25000;
    m.onSnapshot({results:prior, round:'SLOW004', timer:0, marketClosed:true});
    now += 52000;
    m.onSnapshot({results:advanced, round:'SLOW005', timer:0, marketClosed:true});
    assert.strictEqual(m.state().recent[0].quote?.round, 'SLOW004', 'the sole successor can still have locked odds');
    now += 1000;
    m.onSnapshot({results:advanced, round:'SLOW005', timer:25, odds:{back:TEST_ODDS}});
    now += 25000;
    m.onSnapshot({results:advanced, round:'SLOW005', timer:0});
    m.onSnapshot({results:advanced, round:'SLOW006', timer:0});
    now += 52000;
    m.onSnapshot({results:[...advanced.slice(1), 8], round:'SLOW007', timer:0});
    assert.strictEqual(m.state().recent[0].quoteMiss, 'ambiguous-market', 'multiple successor headers invalidate the price');
    assert.strictEqual(m.state().recent[0].quoteMissDetail.firstSuccessor, 'SLOW006');
    assert.strictEqual(m.state().recent[0].quoteMissDetail.observedRound, 'SLOW007');
    const tiebreak = [...advanced.slice(1), 8];
    now += 1000;
    m.onSnapshot({results:tiebreak, round:'SLOW007', timer:25, odds:{back:TEST_ODDS}});
    now += 25000;
    m.onSnapshot({results:tiebreak, round:'SLOW007', timer:0});
    now += 120000;
    m.onSnapshot({results:tiebreak, round:'SLOW007', timer:10, marketClosed:true});
    now += 33000;
    m.onSnapshot({results:[...tiebreak.slice(1), 10], round:'SLOW008', timer:25, odds:{back:TEST_ODDS}});
    assert.strictEqual(m.state().recent[0].quote?.round, 'SLOW007', 'new evidence of the same closed market preserves a long tiebreak quote');
  } finally {
    Date.now = realNow;
  }
}));

test('embedded capture explains a redirect from 32 Cards to the homepage', async () => {
  const monitor = createMonitor({port:0, dataDir:tmp(), odds:ODDS,
    embedded:{open: () => 'https://ridersexch.com/', close(){}}});
  try {
    assert.strictEqual((await monitor.start('https://ridersexch.com/casino/card32')).ok, true);
    assert.match(monitor.state().capture.note, /opened its homepage/);
    monitor.onSnapshot({results:[11,9,10,11,11,11,10,11,8,9]});
    assert.strictEqual(monitor.state().capture.status, 'live');
  } finally {
    await monitor.close();
  }
});

test('capture explains when a newly opened game never provides its first result strip', async () => {
  const monitor = createMonitor({port:0, dataDir:tmp(), odds:ODDS, staleMs:30,
    embedded:{open(){}, close(){}}});
  await monitor.listen();
  try {
    assert.strictEqual((await monitor.start('https://example.com/cards')).ok, true);
    assert.strictEqual(monitor.state().capture.status, 'waiting');
    for (let i = 0; i < 50 && !monitor.state().capture.waitingWarning; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.match(monitor.state().capture.note, /No result strip has been read/);
    monitor.onSnapshot({results:[11,9,10,11,11,11,10,11,8,9]});
    assert.strictEqual(monitor.state().capture.status, 'live');
    await monitor.start('https://example.com/cards');
    assert.strictEqual(monitor.state().capture.waitingWarning, false);
  } finally { await monitor.close(); }
});

test('a round change without a result strip invalidates the pending quote', () => withMonitor(async ({m, call}) => {
  await call('/api/settings', {budget:500, lossLimit:100, timeLimitMin:0, newestSide:'right'});
  const strip = [8, 11, 10, 11, 9, 10, 11, 8, 9, 10];
  m.onSnapshot({round:'MISSING01', timer:28, results:strip, odds:{back:TEST_ODDS}});
  assert.notStrictEqual((await call('/api/history/strategy-review')).currentPaper, null);
  m.onSnapshot({round:'MISSING02', timer:29, results:null, odds:{back:TEST_ODDS}});
  assert.strictEqual(m.state().capture.resultGapPending, true);
  assert.strictEqual((await call('/api/history/strategy-review')).currentPaper, null);
  m.onSnapshot({round:'MISSING02', timer:26, results:[...strip.slice(1), 11], odds:{back:TEST_ODDS}});
  assert.strictEqual(m.state().recent[0].gap, true);
  assert.strictEqual(m.state().recent[0].gapReason, 'missing-result-strip');
  assert.strictEqual(m.state().recent[0].quote, undefined);
}));

test('a disconnect cannot settle a result until the strip is readable again', () => withMonitor(async ({m, call}) => {
  await call('/api/settings', {budget:500, lossLimit:100, timeLimitMin:0, newestSide:'right'});
  const strip = [8, 11, 10, 11, 9, 10, 11, 8, 9, 10];
  const next = [...strip.slice(1), 11];
  m.onSnapshot({round:'DISCONNECT01', timer:28, results:strip, odds:{back:TEST_ODDS}});
  const total = m.state().total;
  m.onSnapshot({round:'DISCONNECT02', timer:28, results:next, odds:{back:TEST_ODDS}, disconnected:true});
  assert.strictEqual(m.state().total, total);
  assert.strictEqual(m.state().capture.resultGapPending, true);
  m.onSnapshot({round:'DISCONNECT02', timer:26, results:strip, odds:{back:TEST_ODDS}});
  assert.match(m.state().capture.note, /results strip is readable again/);
  assert.strictEqual(m.state().total, total);
  m.onSnapshot({round:'DISCONNECT02', timer:25, results:next, odds:{back:TEST_ODDS}});
  assert.strictEqual(m.state().total, total + 1);
  assert.strictEqual(m.state().recent[0].gapReason, 'disconnect');
  assert.ok(Number.isInteger(m.state().recent[0].stripUnavailableMs));
  assert.strictEqual(m.state().recent[0].quote, undefined);
}));

test('RidersExch only recovers a brief strip loss across a single known market transition', async () => {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    for (const [recoveryDelay, resultDelay, interrupted] of [[1500, 0, false], [505, 3500, false], [2500, 0, false], [505, 3500, true]]) {
      const dataDir = tmp();
      fs.writeFileSync(path.join(dataDir, 'meta.json'), JSON.stringify({url:'https://ridersexch.com/casino/card32'}));
      const m = createMonitor({port:0, dataDir, odds:ODDS});
      try {
        const results = [8, 11, 10, 11, 9, 10, 11, 8, 9, 10];
        m.onSnapshot({round:'MARKET01', timer:28, results, odds:{back:TEST_ODDS}});
        now += 28000;
        m.onSnapshot({round:'MARKET01', timer:0, results, marketClosed:true});
        now += 500;
        m.onSnapshot({round:'MARKET02', results:null});
        assert.strictEqual(m.state().capture.resultGapPending, true);
        now += recoveryDelay;
        if (resultDelay) {
          m.onSnapshot({round:'MARKET02', results});
          now += resultDelay;
          if (interrupted) m.onSnapshot({round:'MARKET02', results:null});
        }
        m.onSnapshot({round:'MARKET02', results:[...results.slice(1), 11]});
        const result = m.state().recent[0];
        const gap = recoveryDelay > 2000 || interrupted;
        assert.strictEqual(!!result.gap, gap);
        assert.strictEqual(result.quote?.round, gap ? undefined : 'MARKET01');
        assert.strictEqual(result.stripRecoveryMs, gap ? undefined : recoveryDelay);
        assert.strictEqual(result.stripUnavailableMs, gap ? recoveryDelay : undefined);
      } finally {
        await m.close();
      }
    }
  } finally {
    Date.now = realNow;
  }
});

test('a slow round that later loses readings discards its pending price', async () => {
  const m = createMonitor({port:0, dataDir:tmp(), odds:ODDS, staleMs:100});
  const port = await m.listen();
  const strip = [8, 11, 10, 11, 9, 10, 11, 8, 9, 10];
  const review = async () => (await fetch('http://127.0.0.1:' + port + '/api/history/strategy-review')).json();
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    m.onSnapshot({round:'STALL001', results:strip, timer:27, odds:{back:TEST_ODDS}});
    assert.notStrictEqual((await review()).currentPaper, null);
    now += 125;
    m.onSnapshot({round:'STALL001', results:strip, timer:0, marketClosed:true});
    await new Promise(resolve => setTimeout(resolve, 125));
    assert.strictEqual(m.state().capture.status, 'stale');
    assert.notStrictEqual(m.state().capture.resultGapPending, true);
    assert.strictEqual((await review()).currentPaper, null);
    now += 125;
    await new Promise(resolve => setTimeout(resolve, 125));
    assert.strictEqual(m.state().capture.resultGapPending, true);
    assert.strictEqual((await review()).currentPaper, null);
    m.onSnapshot({round:'STALL002', results:[...strip.slice(1), 11]});
    assert.strictEqual(m.state().recent[0].gapReason, 'capture-timeout');
    assert.strictEqual(m.state().recent[0].quote, undefined);
  } finally {
    Date.now = realNow;
    await m.close();
  }
});

test('lobby navigation keeps a closed card32 quote through a 503 ms strip interruption',async()=>{
  const dir=tmp();
  fs.writeFileSync(path.join(dir,'meta.json'),JSON.stringify({url:'https://ridersexch.com/'}));
  const m=createMonitor({dataDir:dir,odds:ODDS});
  const t=Date.now()-35000, results=[8,11,10,11,9,10,11,8,9,10];
  try {
    const send=(dt,s)=>m.onSnapshot({...s,ridersCard32:true},t+dt);
    send(0,{round:'PRIOR1',timer:28,results,odds:{back:TEST_ODDS}});
    send(28000,{round:'PRIOR1',timer:0,results,marketClosed:true});
    send(28500,{round:'NEXT01',results:null});
    send(29003,{round:'NEXT01',results:[...results.slice(1),11]});
    const row=m.state().recent[0];
    assert.equal(row.quote?.round,'PRIOR1');
    assert.equal(row.stripRecoveryMs,503);
    const {reconcile}=require('../backend/diagnostics/reconciliation');
    for(const number of [10,11]){
      const result=reconcile({marketRound:'PRIOR1',observedAt:t+1000,number,side:'back'},[row],Date.now());
      assert.equal(result.lost,number!==11);
      assert.equal(result.settledRound,'PRIOR1');
    }
  } finally {await m.close();}
});
