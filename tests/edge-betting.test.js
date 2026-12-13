const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createHash, randomUUID } = require('node:crypto');

const V32 = require('../lib/game');
const Edge = require('../lib/edge');
const Clicker = require('../lib/clicker');
const { createApi } = require('../backend/server');
const { createMonitor } = require('../server');

const ROOT = path.resolve(__dirname, '..');
const RECORDED_BACK = { 8: 12.2, 9: 5.95, 10: 3.2, 11: 2.08 };
const RECORDED_LAY = { 8: 13.7, 9: 6.45, 10: 3.45, 11: 2.18 };
// Keep the regression reproducible without publishing private game history.
const DATA_ODDS = { back: RECORDED_BACK, lay: RECORDED_LAY };
const PROFILE_ROUNDS = makeQuotedRounds(simulateFairWinners(286, 101), { gapEvery: 37 });

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'v32-edge-'));
}

function makeRng(seed = 1) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function simulateFairWinners(count, seed = 42) {
  const rand = makeRng(seed);
  const deck = V32.DECK.slice();
  const out = [];
  for (let r = 0; r < count; r++) {
    let top = deck.length;
    const draw = () => {
      const j = Math.floor(rand() * top);
      top--;
      const tmp = deck[j];
      deck[j] = deck[top];
      deck[top] = tmp;
      return tmp;
    };
    const total = V32.PLAYERS.slice();
    let alive = [0, 1, 2, 3];
    while (alive.length > 1 && top >= alive.length) {
      for (const idx of alive) total[idx] += draw();
      const best = Math.max(...alive.map(idx => total[idx]));
      alive = alive.filter(idx => total[idx] === best);
    }
    out.push(V32.PLAYERS[alive[Math.floor(rand() * alive.length)]]);
  }
  return out;
}

function makeQuotedRounds(winners, {
  startTime = 1796000000000,
  stepMs = 45000,
  back = RECORDED_BACK,
  lay = RECORDED_LAY,
  deviceId = undefined,
  gapEvery = 0,
  quoteAll = true,
  prefix = 'R',
} = {}) {
  return winners.map((n, i) => {
    const t = startTime + i * stepMs;
    const roundId = `${prefix}${i + 1}`;
    const row = {
      n,
      t,
      round: roundId,
      ...(deviceId ? { device_id: deviceId } : {}),
      ...(gapEvery > 0 && i > 0 && i % gapEvery === 0 ? { gap: true, gapReason: 'capture-timeout' } : {}),
    };
    if (quoteAll && !row.gap) {
      row.quote = {
        round: roundId,
        t: t - 10000,
        remaining: 25,
        back: { ...back },
        ...(lay ? { lay: { ...lay } } : {}),
      };
    }
    return row;
  });
}

function build883ProfileRounds() {
  const dev1 = '11111111-1111-4111-8111-111111111111';
  const dev2 = '22222222-2222-4222-8222-222222222222';
  const part1 = PROFILE_ROUNDS.map((r, i) => ({
    device_id: dev1,
    sequence: String(i),
    payload: { ...r },
  }));
  // 597 fair 32-card rounds on device 2 with 205 gaps and 296 quoted rows
  const fair597 = simulateFairWinners(597, 2026);
  const t0 = 1796100000000;
  const part2 = fair597.map((n, i) => {
    const t = t0 + i * 48000;
    const roundId = `V32LIVE${i + 1}`;
    const isGap = i < 205;
    const isQuoted = !isGap && i < 205 + 296;
    const payload = {
      n,
      t,
      round: roundId,
      ...(isGap ? { gap: true, gapReason: 'capture-timeout' } : {}),
      ...(isQuoted ? {
        quote: {
          round: roundId,
          t: t - 12000,
          remaining: 24,
          back: { ...RECORDED_BACK },
        },
      } : {}),
    };
    return { device_id: dev2, sequence: String(i), payload };
  });
  return { dev1, dev2, rows: [...part1, ...part2] };
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function createMockPool({
  accountId = '11111111-1111-4111-8111-111111111111',
  token = 'a'.repeat(64),
  preferences = {},
  limits = null,
  session = null,
  rounds = [],
  observations = [],
} = {}) {
  const state = {
    accountId,
    tokenHash: sha256Hex(token),
    preferences,
    limits,
    session,
    rounds,
    observations,
    queries: [],
  };

  async function query(sqlOrConfig, paramsArg) {
    const sql = typeof sqlOrConfig === 'string' ? sqlOrConfig : sqlOrConfig.text;
    const params = typeof sqlOrConfig === 'string' ? (paramsArg || []) : (sqlOrConfig.values || []);
    state.queries.push({ sql, params });

    if (/SELECT round_id,device_id,observed_at,instruction FROM monitor_play_claims/i.test(sql)) {
      return {rows:[],rowCount:0};
    }
    if (/INSERT INTO monitor_play_claims/i.test(sql)) {
      const duplicate = state.claimedRound === params[1];
      state.claimedRound = params[1];
      return { rows: [], rowCount: duplicate ? 0 : 1 };
    }
    if (/FROM\s+monitor_login_sessions/i.test(sql)) {
      return { rows: [], rowCount: 0 };
    }
    if (/FROM\s+monitor_accounts/i.test(sql)) {
      const ok = params[0] === state.tokenHash;
      return { rows: ok ? [{ id: state.accountId }] : [], rowCount: ok ? 1 : 0 };
    }
    if (/monitor_preferences/i.test(sql) && /monitor_session_limits/i.test(sql)) {
      return { rows: [{ payload: state.preferences }], rowCount: 1 };
    }
    if (/FROM\s+monitor_preferences/i.test(sql) && !/INSERT/i.test(sql)) {
      return { rows: [{ payload: state.preferences }], rowCount: 1 };
    }
    if (/FROM\s+monitor_session_limits/i.test(sql) && !/INSERT/i.test(sql)) {
      return { rows: [{ payload: state.limits }], rowCount: 1 };
    }
    if (/UPDATE\s+monitor_sessions/i.test(sql) && /end_reason\s*=\s*'time'/i.test(sql)) {
      if (state.session && !state.session.ended_at) {
        const limitMin = Number(state.session.limits?.timeLimitMin || 0);
        const startedMs = state.session.started_at instanceof Date
          ? state.session.started_at.getTime()
          : new Date(state.session.started_at).getTime();
        if (limitMin > 0 && (Date.now() - startedMs) / 60000 >= limitMin) {
          state.session = { ...state.session, ended_at: new Date(), end_reason: 'time' };
          return { rows: [], rowCount: 1 };
        }
      }
      return { rows: [], rowCount: 0 };
    }
    if (/FROM\s+monitor_sessions/i.test(sql) && /FOR\s+UPDATE/i.test(sql)) {
      if (state.session && state.session.id === params[1]) {
        return { rows: [{ ...state.session, account_id: state.accountId }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (/UPDATE\s+monitor_sessions\s+SET\s+balance\s*=/i.test(sql)) {
      if (state.session && state.session.id === params[1]) {
        state.session = {
          ...state.session,
          balance: params[2],
          balance_sequence: params[3],
          end_reason: params[4],
          ended_at: params[4] ? new Date() : null,
        };
        return { rows: [{ ...state.session, account_id: state.accountId }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (/FROM\s+monitor_sessions/i.test(sql) && /ended_at\s+IS\s+NULL/i.test(sql)) {
      if (state.session && !state.session.ended_at) {
        return { rows: [state.session], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (/FROM\s+monitor_rounds/i.test(sql)) {
      const deviceFilter = params.length >= 2 && params[1] ? String(params[1]) : null;
      const filtered = state.rounds
        .filter(r => !deviceFilter || r.device_id === deviceFilter)
        .slice()
        .sort((a, b) => {
          const dt = Number(b.payload?.t || 0) - Number(a.payload?.t || 0);
          if (dt !== 0) return dt;
          if (a.device_id !== b.device_id) return a.device_id < b.device_id ? 1 : -1;
          return Number(b.sequence || 0) - Number(a.sequence || 0);
        })
        .slice(0, 1000)
        .map(r => ({ device_id: r.device_id, payload: r.payload }));
      return { rows: filtered, rowCount: filtered.length };
    }
    if (/FROM\s+monitor_browser_observations/i.test(sql)) {
      const maybeDevice = params.find(p => typeof p === 'string' && /^[0-9a-f-]{36}$/i.test(p) && p !== state.accountId);
      const minTime = params.find(p => typeof p === 'number' && p > 1e11) ?? 0;
      const matches = state.observations
        .filter(o => (!maybeDevice || o.device_id === maybeDevice) && o.observed_at >= minTime)
        .slice()
        .sort((a, b) => b.observed_at - a.observed_at);
      return { rows: matches.slice(0, 1), rowCount: matches.length ? 1 : 0 };
    }
    return { rows: [], rowCount: 0 };
  }

  return {
    state,
    query,
    async connect() {
      return { query, release() {} };
    },
  };
}

async function withBackendServer(poolOpts, fn) {
  const token = poolOpts.token || 'a'.repeat(64);
  const pool = createMockPool({ ...poolOpts, token });
  const server = createApi(pool);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const postRaw = async (pathname, rawBody, headers = {}) => {
    const res = await fetch(`${baseUrl}${pathname}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...headers,
      },
      body: rawBody,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  };
  const postDecision = (body = {}, headers = {}) =>
    postRaw('/v1/auto-click/decision', JSON.stringify(body), headers);
  try {
    await fn({ pool, baseUrl, port, token, postDecision, postRaw });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

function makeFakeGameFrame({
  round = 'RND100',
  timer = 20,
  back = RECORDED_BACK,
  lay = RECORDED_LAY,
  liveBack = null,
  liveLay = null,
  startingReceiptRows = 0,
  confirmReceipt = true,
} = {}) {
  let stakeValue = '';
  let receiptRows = startingReceiptRows;
  let placedCount = startingReceiptRows;
  let readCount = 0;

  const page = {
    keyboard: { async press() {} },
    frames: () => [frame],
    context: () => ({ pages: () => [page] }),
  };

  const makeLocator = selector => ({
    first() {
      return {
        async count() { return 1; },
        async isVisible() { return true; },
        async isEditable() { return true; },
        async isDisabled() { return false; },
        async scrollIntoViewIfNeeded() {},
        async getAttribute() { return ''; },
        async innerText() { return 'Place Bet'; },
        async fill(v) { stakeValue = String(v); },
        async inputValue() { return stakeValue; },
        async click() {
          if (selector === '#placeBetBtn' || /placeBet/i.test(selector) || /place/i.test(selector) || /button/.test(selector)) {
            if (confirmReceipt) {
              receiptRows++;
              placedCount++;
            }
          }
        },
      };
    },
    filter() { return this; },
    nth() { return this.first(); },
  });

  const frame = {
    isDetached: () => false,
    page: () => page,
    async waitForTimeout() {},
    locator: makeLocator,
    async evaluate(fn, arg) {
      const src = fn.toString();
      if (src.includes('document.body.innerText') && !src.includes('__v32ReadMarket') && !src.includes('receiptRows')) {
        return `Player 8 ${back[8]} ${lay[8]} Player 9 ${back[9]} ${lay[9]} Player 10 ${back[10]} ${lay[10]} Player 11 ${back[11]} ${lay[11]}`;
      }
      if (src.includes('__v32ReadMarket')) {
        return {
          round,
          timer,
          open: true,
          back: liveBack || back,
          lay: liveLay || lay,
        };
      }
      if (src.includes('data-v32-click') && arg && typeof arg.p === 'number') {
        const table = arg.isLay ? lay : back;
        return { odds: table[arg.p] };
      }
      if (src.includes('receiptRows')) {
        readCount++;
        return {
          rows: readCount > 1 && confirmReceipt ? 1 : 0,
          receiptRows,
          balance: 1000,
          placedCount,
        };
      }
      return null;
    },
  };

  return {
    page,
    frame,
    setRound(nextRound) {
      round = nextRound;
    },
    setLiveOdds({ back: nextBack, lay: nextLay } = {}) {
      if (nextBack) liveBack = nextBack;
      if (nextLay) liveLay = nextLay;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. No-Edge / Fair History Gating
// ---------------------------------------------------------------------------

test('evaluateHistoryEdge gates fair 32-card seeded history with recorded odds as shouldBet: false', () => {
  const fair = simulateFairWinners(400, 101);
  const rounds = makeQuotedRounds(fair);

  for (const pick of ['auto', 'prediction', '11', '8']) {
    const res = Edge.evaluateHistoryEdge({
      rounds,
      back: RECORDED_BACK,
      lay: RECORDED_LAY,
      commissionPct: 2,
      pick,
    });
    assert.strictEqual(res.shouldBet, false, `Expected no bet on fair rounds for pick=${pick}, got ${JSON.stringify(res)}`);
    assert.strictEqual(res.number, null);
    assert.strictEqual(res.side, null);
    assert.strictEqual(res.edgeType, 'none');
    assert.deepStrictEqual(res.candidates, []);
  }
});

test('evaluateHistoryEdge gates seeded history (286 rows) with recorded prices at 2% commission', () => {
  assert.strictEqual(PROFILE_ROUNDS.length, 286);
  for (const pick of ['auto', '11']) {
    const res = Edge.evaluateHistoryEdge({
      rounds: PROFILE_ROUNDS,
      back: DATA_ODDS.back,
      lay: DATA_ODDS.lay,
      commissionPct: 2,
      pick,
    });
    assert.strictEqual(res.shouldBet, false, `Expected shouldBet=false on recorded data for pick=${pick}`);
    assert.strictEqual(res.edgeType, 'none');
    assert.ok(res.diagnostics.sampleSize >= 280);
  }
});

test('evaluateHistoryEdge returns shouldBet: false on missing odds, 100% commission, or too-small sample size', () => {
  // Missing odds (unquoted rounds + no live back/lay)
  const unquoted = PROFILE_ROUNDS.slice(0, 150).map(r => ({ n: r.n, t: r.t }));
  const noOdds = Edge.evaluateHistoryEdge({ rounds: unquoted, commissionPct: 2, pick: 'auto' });
  assert.strictEqual(noOdds.shouldBet, false);
  assert.match(noOdds.reason, /odds|unavailable/i);

  // 100% commission even with generous odds
  const biased = Array.from({ length: 150 }, (_, i) => ({
    n: 11,
    t: 1796000000000 + i * 45000,
    round: `C${i}`,
    quote: { round: `C${i}`, t: 1796000000000 + i * 45000 - 10000, remaining: 25, back: { 8: 20, 9: 10, 10: 5, 11: 3 } },
  }));
  const fullFee = Edge.evaluateHistoryEdge({
    rounds: biased,
    back: { 8: 20, 9: 10, 10: 5, 11: 3 },
    commissionPct: 100,
    pick: 'auto',
  });
  assert.strictEqual(fullFee.shouldBet, false);

  // Too-small sample size (e.g., 40 biased rounds at normal negative-EV odds)
  const smallBiased = Array.from({ length: 40 }, (_, i) => ({
    n: 10,
    t: 1796000000000 + i * 45000,
    round: `S${i}`,
  }));
  const tooSmall = Edge.evaluateHistoryEdge({
    rounds: smallBiased,
    back: RECORDED_BACK,
    lay: RECORDED_LAY,
    commissionPct: 2,
    pick: 'auto',
  });
  assert.strictEqual(tooSmall.shouldBet, false);
});

test('POST /v1/auto-click/decision returns shouldBet: false on 883-round gapped multi-device profile even when autoClickNumber is "11"', async () => {
  const { rows } = build883ProfileRounds();
  await withBackendServer({
    preferences: {
      autoClick: true,
      autoClickNumber: '11',
      autoClickAmount: 100,
      historyCommissionPct: 2,
    },
    limits: { budget: 1000, lossLimit: 100, profitTarget: 500, timeLimitMin: 0 },
    session: {
      id: randomUUID(),
      started_at: new Date(),
      start_balance: '1000',
      balance: '1000',
      limits: { budget: 1000, lossLimit: 100, profitTarget: 500, timeLimitMin: 0 },
      ended_at: null,
    },
    rounds: rows,
  }, async ({ postDecision }) => {
    const res11 = await postDecision({ remaining: 20, back: RECORDED_BACK, lay: RECORDED_LAY });
    assert.strictEqual(res11.status, 200);
    assert.strictEqual(res11.json.shouldBet, false);
    assert.strictEqual(res11.json.edge?.edgeType, 'none');

    const resAuto = await postDecision({
      remaining: 20,
      back: RECORDED_BACK,
      lay: RECORDED_LAY,
      settings: { autoClickNumber: 'auto' },
    });
    assert.strictEqual(resAuto.status, 200);
    assert.strictEqual(resAuto.json.shouldBet, false);
  });
});

// ---------------------------------------------------------------------------
// 2. Genuine Edge Selection
// ---------------------------------------------------------------------------

test('evaluateHistoryEdge detects stationary biased distribution across gapped multi-device history', () => {
  // 220 rounds across 2 devices with frequent gaps: Player 10 wins 50% (exact 29.3%, z > 6)
  const devA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const devB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const rounds = [];
  for (let i = 0; i < 220; i++) {
    const n = i % 2 === 0 ? 10 : (i % 10 === 1 ? 8 : i % 10 === 3 ? 9 : 11);
    rounds.push({
      n,
      t: 1796000000000 + i * 45000,
      round: `B${i}`,
      device_id: i < 110 ? devA : devB,
      ...(i % 10 === 0 ? { gap: true, gapReason: 'capture-timeout' } : {}),
    });
  }
  const backEdge = Edge.evaluateHistoryEdge({
    rounds,
    back: RECORDED_BACK,
    lay: RECORDED_LAY,
    commissionPct: 2,
    pick: 'auto',
  });
  assert.strictEqual(backEdge.shouldBet, true);
  assert.strictEqual(backEdge.number, 10);
  assert.strictEqual(backEdge.side, 'back');
  assert.strictEqual(backEdge.edgeType, 'bias');
  assert.ok(backEdge.expectedEv > 0);
  assert.strictEqual(backEdge.minimumOdds, RECORDED_BACK[10]);

  // Biased LOW Player 11 (22% vs exact 46.5%, z < -7) -> Lay edge
  const low11 = [];
  for (let i = 0; i < 250; i++) {
    const mod = i % 10;
    const n = mod < 2 ? 11 : mod < 5 ? 10 : mod < 8 ? 9 : 8;
    low11.push({
      n,
      t: 1796000000000 + i * 45000,
      round: `L${i}`,
      device_id: i % 2 === 0 ? devA : devB,
      ...(i % 12 === 0 ? { gap: true } : {}),
    });
  }
  const layEdge = Edge.evaluateHistoryEdge({
    rounds: low11,
    back: RECORDED_BACK,
    lay: RECORDED_LAY,
    commissionPct: 2,
    pick: '11',
  });
  assert.strictEqual(layEdge.shouldBet, true);
  assert.strictEqual(layEdge.number, 11);
  assert.strictEqual(layEdge.side, 'lay');
  assert.strictEqual(layEdge.edgeType, 'bias');
  assert.ok(layEdge.expectedEv > 0);
  assert.strictEqual(layEdge.maximumOdds, RECORDED_LAY[11]);
});

test('evaluateHistoryEdge detects conditional sequential pattern in uninterrupted segments without crossing gaps or devices', () => {
  // Construct a stationary-flat 360-round sequence where:
  // - Overall win rates match 32-card math (~47.5% P11, ~29.7% P10, ~15.6% P9, ~7.2% P8)
  // - After Player 11, Player 10 wins ~56% (z > 6)
  // - After Player 10, Player 11 wins ~78% (z > 6)
  const rand = makeRng(777);
  const pickWeighted = pairs => {
    let x = rand();
    for (const [val, prob] of pairs) {
      x -= prob;
      if (x <= 0) return val;
    }
    return pairs[pairs.length - 1][0];
  };
  const seq = [11];
  for (let i = 1; i < 400; i++) {
    const prev = seq[i - 1];
    if (prev === 11) {
      seq.push(pickWeighted([[10, 0.56], [11, 0.24], [9, 0.12], [8, 0.08]]));
    } else if (prev === 10) {
      seq.push(pickWeighted([[11, 0.78], [9, 0.12], [10, 0.06], [8, 0.04]]));
    } else {
      seq.push(pickWeighted([[11, 0.54], [9, 0.24], [10, 0.12], [8, 0.10]]));
    }
  }
  // End on 11 -> predicts conditional boost on Player 10 (non-mode!)
  const roundsEnd11 = makeQuotedRounds([...seq, 11]);
  const res10 = Edge.evaluateHistoryEdge({
    rounds: roundsEnd11,
    back: RECORDED_BACK,
    lay: RECORDED_LAY,
    commissionPct: 2,
    pick: 'auto',
  });
  assert.strictEqual(res10.shouldBet, true);
  assert.strictEqual(res10.number, 10);
  assert.strictEqual(res10.side, 'back');
  assert.strictEqual(res10.edgeType, 'pattern');
  assert.ok(res10.expectedEv > 0);

  // End on 10 -> predicts conditional boost on Player 11
  const roundsEnd10 = makeQuotedRounds([...seq, 10]);
  const res11 = Edge.evaluateHistoryEdge({
    rounds: roundsEnd10,
    back: RECORDED_BACK,
    lay: RECORDED_LAY,
    commissionPct: 2,
    pick: '11',
  });
  assert.strictEqual(res11.shouldBet, true);
  assert.strictEqual(res11.number, 11);
  assert.strictEqual(res11.side, 'back');
  assert.strictEqual(res11.edgeType, 'pattern');

  // Boundary isolation: put 58 `8 -> 9` pairs ONLY across gap: true + device_id changes,
  // while keeping overall stationary counts at exact 32-card proportions (750 rounds:
  // 59 P8 [7.87%], 123 P9 [16.40%], 220 P10 [29.33%], 348 P11 [46.40%]) and zero
  // within-segment `8 -> 9` transitions.
  const dev1 = '11111111-1111-4111-8111-111111111111';
  const dev2 = '22222222-2222-4222-8222-222222222222';
  const pool = [
    ...Array(65).fill(9),
    ...Array(220).fill(10),
    ...Array(348).fill(11),
  ];
  const shuffleRand = makeRng(99);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(shuffleRand() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const isolated = [];
  let t = 1796000000000;
  let pairIdx = 0;
  for (let i = 0; i < pool.length; i++) {
    isolated.push({
      n: pool[i],
      t: (t += 45000),
      round: `F${i}`,
      device_id: dev1,
    });
    if (pairIdx < 58 && i % 10 === 9) {
      // Cross-device + gap boundary: dev1 ends segment on 8, dev2 starts gapped segment with 9,
      // then dev1 resumes with gap: true so within-segment lag1:8 never sees 9.
      isolated.push({ n: 8, t: (t += 45000), round: `X${pairIdx}a`, device_id: dev1 });
      isolated.push({ n: 9, t: (t += 45000), round: `X${pairIdx}b`, device_id: dev2, gap: true });
      if (i + 1 < pool.length) {
        i++;
        isolated.push({ n: pool[i], t: (t += 45000), round: `F${i}`, device_id: dev1, gap: true });
      }
      pairIdx++;
    }
  }
  isolated.push({ n: 8, t: (t += 45000), round: 'END8', device_id: dev1 });

  const boundaryRes = Edge.evaluateHistoryEdge({
    rounds: isolated,
    back: RECORDED_BACK,
    lay: RECORDED_LAY,
    commissionPct: 2,
    pick: 'auto',
  });
  assert.strictEqual(boundaryRes.shouldBet, false, 'Sequential edge must not cross gap or device boundaries');
});

test('evaluateHistoryEdge isolates sequential Detectors A & C strictly to activeTail.deviceId', () => {
  const devA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const devB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  // Older device A has a stationary-flat 240-round Markov sequence (overall win rates match
  // exact 32-card math so Detector B stays silent) where 11 -> 10 happens ~56% (Detector C fires
  // on devA alone when ending on 11).
  const randA = makeRng(777);
  const pickWeighted = pairs => {
    let x = randA();
    for (const [val, prob] of pairs) {
      x -= prob;
      if (x <= 0) return val;
    }
    return pairs[pairs.length - 1][0];
  };
  const seqA = [11];
  for (let i = 1; i < 240; i++) {
    const prev = seqA[i - 1];
    if (prev === 11) seqA.push(pickWeighted([[10, 0.56], [11, 0.24], [9, 0.12], [8, 0.08]]));
    else if (prev === 10) seqA.push(pickWeighted([[11, 0.78], [9, 0.12], [10, 0.06], [8, 0.04]]));
    else seqA.push(pickWeighted([[11, 0.54], [9, 0.24], [10, 0.12], [8, 0.10]]));
  }
  seqA.push(11);
  const tOld = 1795000000000;
  const devARounds = seqA.map((n, i) => {
    const t = tOld + i * 45000;
    const round = `OLD${i}`;
    return {
      n,
      t,
      round,
      device_id: devA,
      quote: { round, t: t - 10000, remaining: 25, back: { ...RECORDED_BACK } },
    };
  });
  // Verify devA alone indeed triggers Detector C on Player 10
  const devAOnly = Edge.evaluateHistoryEdge({
    rounds: devARounds,
    back: RECORDED_BACK,
    lay: RECORDED_LAY,
    commissionPct: 2,
    pick: 'auto',
  });
  assert.strictEqual(devAOnly.shouldBet, true);
  assert.strictEqual(devAOnly.edgeType, 'pattern');
  assert.strictEqual(devAOnly.number, 10);

  // Newer device B has fair 32-card rounds ending on 11 (exact proportions, no bias, no pattern).
  // Even though devA has a strong pattern, activeTail is on devB, so devA must not leak.
  const tNew = 1796500000000;
  const fairB = simulateFairWinners(180, 321);
  fairB[fairB.length - 1] = 11;
  const devBRounds = fairB.map((n, i) => ({
    n,
    t: tNew + i * 45000,
    round: `NEW${i}`,
    device_id: devB,
    quote: { round: `NEW${i}`, t: tNew + i * 45000 - 10000, remaining: 25, back: { ...RECORDED_BACK } },
  }));

  const res = Edge.evaluateHistoryEdge({
    rounds: [...devARounds, ...devBRounds],
    back: RECORDED_BACK,
    lay: RECORDED_LAY,
    commissionPct: 2,
    pick: 'auto',
  });
  assert.strictEqual(res.shouldBet, false, 'Older device pattern/strategy must not leak onto newer active device');
});

test('evaluateHistoryEdge & decideAutoBet handle direct positive-EV odds mispricing and affordability fallback', () => {
  const fairRounds = makeQuotedRounds(simulateFairWinners(180, 55));

  // Direct Back mispricing on Player 11 (exact win 0.46486 -> 2.35 at 2% fee is +8% EV)
  const backMispriced = Edge.evaluateHistoryEdge({
    rounds: fairRounds,
    back: { ...RECORDED_BACK, 11: 2.35 },
    lay: RECORDED_LAY,
    commissionPct: 2,
    pick: 'auto',
  });
  assert.strictEqual(backMispriced.shouldBet, true);
  assert.strictEqual(backMispriced.number, 11);
  assert.strictEqual(backMispriced.side, 'back');
  assert.strictEqual(backMispriced.edgeType, 'odds-ev');
  assert.strictEqual(backMispriced.minimumOdds, 2.35);

  // Direct Lay mispricing on Player 11 (1.95 lay at 2% fee is +8.7% EV)
  const layMispriced = Edge.evaluateHistoryEdge({
    rounds: fairRounds,
    back: RECORDED_BACK,
    lay: { ...RECORDED_LAY, 11: 1.95 },
    commissionPct: 2,
    pick: 'auto',
  });
  assert.strictEqual(layMispriced.shouldBet, true);
  assert.strictEqual(layMispriced.number, 11);
  assert.strictEqual(layMispriced.side, 'lay');
  assert.strictEqual(layMispriced.edgeType, 'odds-ev');
  assert.strictEqual(layMispriced.maximumOdds, 1.95);

  // Affordability fallback:
  // Candidate 1 (higher EV): Lay Player 8 at lay[8] = 6.0 (ev ~ +10.2%, liability = 100 * (6 - 1) = 500)
  // Candidate 2 (lower EV, affordable): Back Player 11 at back[11] = 2.35 (ev ~ +8.0%, risk = 100)
  // With balance = 300 and lossLimit = 250, Lay liability 500 is unaffordable -> must fall back to Back Player 11!
  const fallback = Edge.decideAutoBet({
    rounds: fairRounds,
    back: { ...RECORDED_BACK, 11: 2.35 },
    lay: { ...RECORDED_LAY, 8: 6.0 },
    commissionPct: 2,
    settings: {
      autoClick: true,
      autoClickNumber: 'auto',
      autoClickAmount: 100,
      historyCommissionPct: 2,
      budget: 500,
      lossLimit: 250,
      profitTarget: 0,
      timeLimitMin: 0,
    },
    limits: { budget: 500, lossLimit: 250, profitTarget: 0, timeLimitMin: 0 },
    session: { active: true, startedAt: Date.now(), startBalance: 300, balance: 300 },
    balance: 300,
    remaining: 20,
  });
  assert.strictEqual(fallback.shouldBet, true);
  assert.strictEqual(fallback.number, 11);
  assert.strictEqual(fallback.side, 'back');
  assert.strictEqual(fallback.amount, 100);
});

test('POST /v1/auto-click/decision integrates mock pool tables, device filtering, live observation fallback, and request validation', async () => {
  const devA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const devB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const fairA = simulateFairWinners(150, 12);
  // Device B has strong stationary bias on Player 9 (80/150 wins)
  const biasedB = Array.from({ length: 150 }, (_, i) => (i % 2 === 0 || i % 5 === 0 ? 9 : 11));
  const roundRows = [
    ...fairA.map((n, i) => ({ device_id: devA, sequence: String(i), payload: { n, t: 1796000000000 + i * 45000 } })),
    ...biasedB.map((n, i) => ({ device_id: devB, sequence: String(i), payload: { n, t: 1796000000000 + i * 45000 } })),
  ];

  await withBackendServer({
    preferences: {
      autoClick: true,
      autoClickNumber: 'auto',
      autoClickAmount: 50,
      historyCommissionPct: 2,
    },
    limits: { budget: 500, lossLimit: 200, profitTarget: 0, timeLimitMin: 0 },
    session: {
      id: randomUUID(),
      started_at: new Date(),
      start_balance: '1000',
      balance: '1000',
      limits: { budget: 500, lossLimit: 200, profitTarget: 0, timeLimitMin: 0 },
      ended_at: null,
    },
    rounds: roundRows,
    observations: [
      {
        device_id: devB,
        observed_at: Date.now() - 500,
        snapshot: {
          round: 'OBS999',
          results: [8, 9, 10, 11, 9],
          timer: 20,
          balance: 1000,
          odds: { back: RECORDED_BACK, lay: RECORDED_LAY },
        },
      },
    ],
  }, async ({ postDecision, postRaw, baseUrl }) => {
    // Unauthenticated -> 401
    const unauth = await fetch(`${baseUrl}/v1/auto-click/decision`, { method: 'POST', body: '{}' });
    assert.strictEqual(unauth.status, 401);

    // Malformed JSON -> 400
    const badJson = await postRaw('/v1/auto-click/decision', '{bad json');
    assert.strictEqual(badJson.status, 400);

    // Non-object JSON -> 400
    const nonObj = await postRaw('/v1/auto-click/decision', '[1,2,3]');
    assert.strictEqual(nonObj.status, 400);

    // Oversize -> 413
    const huge = await postRaw('/v1/auto-click/decision', JSON.stringify({ pad: 'x'.repeat(270 * 1024) }));
    assert.strictEqual(huge.status, 413);

    // Invalid deviceId -> 400
    const badDev = await postDecision({ deviceId: 'not-a-uuid' });
    assert.strictEqual(badDev.status, 400);

    // Negative balance -> 400
    const negBal = await postDecision({ balance: -10 });
    assert.strictEqual(negBal.status, 400);

    // Empty body -> 200 (uses fresh observation fallback)
    const emptyBody = await postRaw('/v1/auto-click/decision', '');
    assert.strictEqual(emptyBody.status, 200);

    // Device A alone is fair -> shouldBet: false
    const decA = await postDecision({ deviceId: devA, remaining: 20, back: RECORDED_BACK, lay: RECORDED_LAY });
    assert.strictEqual(decA.status, 200);
    assert.strictEqual(decA.json.shouldBet, false);

    // Device B alone is strongly biased toward Player 9, using live observation fallback for back/lay/balance
    const decB = await postDecision({ deviceId: devB, remaining: 20 });
    assert.strictEqual(decB.status, 200);
    assert.strictEqual(decB.json.shouldBet, true);
    assert.strictEqual(decB.json.number, 9);
    assert.strictEqual(decB.json.amount, 50);
    assert.strictEqual(decB.json.side, 'back');
    assert.strictEqual(decB.json.targetBalance, 2000);
  });
});

// ---------------------------------------------------------------------------
// 3. 2x Bankroll Target & Session Limits
// ---------------------------------------------------------------------------

test('evaluateBankrollLimits & decideAutoBet enforce configured stake, 2x target (even when profitTarget=0 or > startBalance), and stop limits', () => {
  const baseSettings = {
    autoClick: true,
    autoClickNumber: 'auto',
    autoClickAmount: 100,
    historyCommissionPct: 2,
    budget: 500,
    lossLimit: 400,
    profitTarget: 0,
    timeLimitMin: 0,
  };
  const fairRounds = makeQuotedRounds(simulateFairWinners(120, 31));
  const mispricedBack = { ...RECORDED_BACK, 11: 2.35 };

  // Below 2x target: places configured stake
  const active = Edge.decideAutoBet({
    rounds: fairRounds,
    back: mispricedBack,
    lay: RECORDED_LAY,
    commissionPct: 2,
    settings: baseSettings,
    session: { active: true, startedAt: Date.now(), startBalance: 1000, balance: 1999 },
    balance: 1999,
    remaining: 20,
  });
  assert.strictEqual(active.shouldBet, true);
  assert.strictEqual(active.amount, 100);
  assert.strictEqual(active.targetBalance, 2000);

  // Reached 2x target with profitTarget: 0 -> stops with target2x
  const hit2xZeroTarget = Edge.decideAutoBet({
    rounds: fairRounds,
    back: mispricedBack,
    lay: RECORDED_LAY,
    commissionPct: 2,
    settings: baseSettings,
    session: { active: true, startedAt: Date.now(), startBalance: 1000, balance: 2000 },
    balance: 2000,
    remaining: 20,
  });
  assert.strictEqual(hit2xZeroTarget.shouldBet, false);
  assert.strictEqual(hit2xZeroTarget.stopReason, 'target2x');
  assert.strictEqual(hit2xZeroTarget.targetBalance, 2000);

  // Reached 2x target even when profitTarget is larger than startBalance (e.g. 5000) -> stops with target2x
  const hit2xLargeTarget = Edge.evaluateBankrollLimits({
    settings: { ...baseSettings, profitTarget: 5000 },
    limits: { budget: 500, lossLimit: 400, profitTarget: 5000, timeLimitMin: 0 },
    session: { active: true, startedAt: Date.now(), startBalance: 1000, balance: 2050 },
    balance: 2050,
    stake: 100,
  });
  assert.strictEqual(hit2xLargeTarget.allowed, false);
  assert.strictEqual(hit2xLargeTarget.reached, 'target2x');

  // Configured profitTarget smaller than 2x (e.g. +300) stops at 'target'
  const hitProfitTarget = Edge.evaluateBankrollLimits({
    settings: { ...baseSettings, profitTarget: 300 },
    session: { active: true, startedAt: Date.now(), startBalance: 1000, balance: 1300 },
    balance: 1300,
    stake: 100,
  });
  assert.strictEqual(hitProfitTarget.allowed, false);
  assert.strictEqual(hitProfitTarget.reached, 'target');

  // Loss limit & budget
  const hitLoss = Edge.evaluateBankrollLimits({
    settings: { ...baseSettings, lossLimit: 200, budget: 500 },
    session: { active: true, startedAt: Date.now(), startBalance: 1000, balance: 800 },
    balance: 800,
    stake: 100,
  });
  assert.strictEqual(hitLoss.allowed, false);
  assert.strictEqual(hitLoss.reached, 'loss');

  const hitBudget = Edge.evaluateBankrollLimits({
    settings: { ...baseSettings, lossLimit: 0, budget: 300 },
    session: { active: true, startedAt: Date.now(), startBalance: 1000, balance: 700 },
    balance: 700,
    stake: 100,
  });
  assert.strictEqual(hitBudget.allowed, false);
  assert.strictEqual(hitBudget.reached, 'loss');

  // Time limit
  const now = Date.now();
  const hitTime = Edge.evaluateBankrollLimits({
    settings: { ...baseSettings, timeLimitMin: 15 },
    session: { active: true, startedAt: now - 16 * 60000, startBalance: 1000, balance: 1100 },
    balance: 1100,
    stake: 100,
    now,
  });
  assert.strictEqual(hitTime.allowed, false);
  assert.strictEqual(hitTime.reached, 'time');

  // Headroom check: bal=750, startBalance=1000, lossLimit=300 -> only 50 headroom left, stake=100 rejected
  const exceedsHeadroom = Edge.evaluateBankrollLimits({
    settings: { ...baseSettings, lossLimit: 300, budget: 500 },
    session: { active: true, startedAt: Date.now(), startBalance: 1000, balance: 750 },
    balance: 750,
    stake: 100,
  });
  assert.strictEqual(exceedsHeadroom.allowed, false);

  // Clock cutoff (remaining <= 2)
  const cutoff = Edge.decideAutoBet({
    rounds: fairRounds,
    back: mispricedBack,
    commissionPct: 2,
    settings: baseSettings,
    session: { active: true, startedAt: Date.now(), startBalance: 1000, balance: 1000 },
    balance: 1000,
    remaining: 2,
  });
  assert.strictEqual(cutoff.shouldBet, false);
});

test('multi-round progression grows bankroll to >= 2x under a genuine edge and stops automatically at target2x', () => {
  // Seed history with strong Player 11 bias (>65% wins) so every round clears edge gating
  const rand = makeRng(314159);
  const startBalance = 1000;
  const stake = 100;
  const settings = {
    autoClick: true,
    autoClickNumber: 'auto',
    autoClickAmount: stake,
    historyCommissionPct: 2,
    budget: 1000,
    lossLimit: 1000,
    profitTarget: 0,
    timeLimitMin: 0,
  };
  const rounds = makeQuotedRounds(
    Array.from({ length: 140 }, (_, i) => (i % 10 < 7 ? 11 : (i % 10 === 7 ? 10 : i % 10 === 8 ? 9 : 8)))
  );
  let balance = startBalance;
  const session = { active: true, startedAt: Date.now(), startBalance, balance };
  let betsPlaced = 0;

  for (let r = 0; r < 150; r++) {
    const decision = Edge.decideAutoBet({
      rounds,
      back: RECORDED_BACK,
      lay: RECORDED_LAY,
      commissionPct: 2,
      settings,
      session: { ...session, balance },
      balance,
      remaining: 20,
    });
    if (balance >= 2 * startBalance) {
      assert.strictEqual(decision.shouldBet, false);
      assert.strictEqual(decision.stopReason, 'target2x');
      assert.strictEqual(decision.targetBalance, 2000);
      break;
    }
    assert.strictEqual(decision.shouldBet, true, `Expected bet on step ${r} at balance ${balance}: ${decision.reason}`);
    assert.strictEqual(decision.amount, stake);
    betsPlaced++;

    // Draw biased outcome (~70% Player 11) and settle Back/Lay bet
    const draw = rand();
    const winner = draw < 0.70 ? 11 : draw < 0.85 ? 10 : draw < 0.94 ? 9 : 8;
    const fee = 0.02;
    if (decision.side === 'back') {
      const price = RECORDED_BACK[decision.number];
      balance += winner === decision.number ? stake * (price - 1) * (1 - fee) : -stake;
    } else {
      const price = RECORDED_LAY[decision.number];
      balance += winner !== decision.number ? stake * (1 - fee) : -stake * (price - 1);
    }
    balance = Math.round(balance * 100) / 100;
    const t = 1796050000000 + r * 45000;
    rounds.push({
      n: winner,
      t,
      round: `SIM${r}`,
      quote: { round: `SIM${r}`, t: t - 10000, remaining: 25, back: { ...RECORDED_BACK } },
    });
  }

  assert.ok(betsPlaced > 0);
  assert.ok(balance >= 2 * startBalance, `Expected bankroll to reach >= 2000, ended at ${balance}`);
});

// ---------------------------------------------------------------------------
// 4. server.js, lib/clicker.js, and lib/capture.js Integration Checks
// ---------------------------------------------------------------------------

test('lib/clicker.js supports Lay method and enforces maximumOdds for Lay and minimumOdds for Back', async () => {
  const goodLay = makeFakeGameFrame({ round: 'L1', timer: 20, lay: { 8: 13.7, 9: 6.45, 10: 3.45, 11: 2.15 } });
  const clickDetail = await Clicker.clickNumber(goodLay.frame, 11, { lay: { 8: 13.7, 9: 6.45, 10: 3.45, 11: 2.15 } }, 'lay');
  assert.strictEqual(clickDetail.method, 'lay-odds');
  assert.strictEqual(clickDetail.odds, 2.15);

  // Lay odds drifted above maximumOdds (2.15 -> 2.40) -> rejected
  const driftedLay = makeFakeGameFrame({ round: 'L2', timer: 20, lay: { 8: 13.7, 9: 6.45, 10: 3.45, 11: 2.40 } });
  const rejectedLay = await Clicker.executeClick(driftedLay.frame, 11, 50, {
    side: 'lay',
    odds: { lay: { 8: 13.7, 9: 6.45, 10: 3.45, 11: 2.40 } },
    expectedRound: 'L2',
    maximumOdds: 2.18,
    submissionTimeLeft: () => 15000,
  });
  assert.strictEqual(rejectedLay.ok, false);

  // Acceptable Lay odds (2.15 <= 2.18) -> accepted
  const acceptedLay = await Clicker.executeClick(goodLay.frame, 11, 50, {
    side: 'lay',
    odds: { lay: { 8: 13.7, 9: 6.45, 10: 3.45, 11: 2.15 } },
    expectedRound: 'L1',
    maximumOdds: 2.18,
    submissionTimeLeft: () => 15000,
  });
  assert.strictEqual(acceptedLay.ok, true, acceptedLay.error);

  // Back odds dropped below minimumOdds (2.05 < 2.20) -> rejected
  const droppedBack = makeFakeGameFrame({ round: 'B1', timer: 20, back: { 8: 12.2, 9: 5.95, 10: 3.2, 11: 2.05 } });
  const rejectedBack = await Clicker.executeClick(droppedBack.frame, 11, 50, {
    side: 'back',
    odds: { back: { 8: 12.2, 9: 5.95, 10: 3.2, 11: 2.05 } },
    expectedRound: 'B1',
    minimumOdds: 2.20,
    submissionTimeLeft: () => 15000,
  });
  assert.strictEqual(rejectedBack.ok, false);
});

test('server.js createMonitor enforces concurrency double-bet guard, target2x alarm/stop, and Lay settlement', async () => {
  const dataDir = tmpDir();
  const game = makeFakeGameFrame({ round: 'MON001', timer: 20, back: RECORDED_BACK, lay: RECORDED_LAY });
  let decideCalls = 0;
  let releaseDecision;
  let nextDecision = { shouldBet: true, number: 11, amount: 50, side: 'lay', maximumOdds: 2.18 };

  const monitor = createMonitor({
    port: 0,
    dataDir,
    odds: V32.exact(),
    autoClickRandom: () => 0.5, // target = 20s
    embedded: { page: () => game.page, close() {} },
    decideAutoClick: async () => {
      decideCalls++;
      if (releaseDecision) {
        await new Promise(resolve => { releaseDecision = resolve; });
      }
      return nextDecision;
    },
  });

  try {
    const port = await monitor.listen();
    const post = (route, body = {}) => fetch(`http://127.0.0.1:${port}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(r => r.json());

    assert.strictEqual((await post('/api/settings', {
      budget: 500,
      lossLimit: 200,
      profitTarget: 0,
      timeLimitMin: 0,
      newestSide: 'right',
      autoClick: true,
      autoClickNumber: 'auto',
      autoClickAmount: 50,
      autoClickPauseAfterLoss: true,
    })).ok, true);

    const baseStrip = [8, 9, 10, 11, 10, 9, 8, 11, 10, 9];
    assert.strictEqual((await post('/api/session/start', { startBalance: 1000 })).ok, true);
    monitor.onSnapshot({
      results: baseStrip,
      round: 'MON001',
      timer: 25,
      balance: 1000,
      odds: { back: RECORDED_BACK, lay: RECORDED_LAY },
    });

    // Trigger Lay bet placement on MON001:
    monitor.onSnapshot({
      results: baseStrip,
      round: 'MON001',
      timer: 20,
      balance: 1000,
      odds: { back: RECORDED_BACK, lay: RECORDED_LAY },
    });
    for (let i = 0; i < 40 && !monitor.state().autoClick.lastConfirmedBet; i++) {
      await new Promise(r => setTimeout(r, 20));
    }
    assert.strictEqual(decideCalls, 1);
    assert.deepStrictEqual(monitor.state().autoClick.lastConfirmedBet, {
      number: 11,
      amount: 50,
      round: 'MON001',
      side: 'lay',
    });

    assert.equal(monitor.confirmedPage().lay.count,1);
    assert.equal(monitor.confirmedPage().lay.amount,50);
    assert.equal(monitor.confirmedPage().back.count,0);
    // Lay bet on Player 11 LOSES when Player 11 wins -> triggers autoClickPauseAfterLoss!
    monitor.onSnapshot({
      results: [...baseStrip.slice(1), 11],
      round: 'MON002',
      timer: 28,
      balance: 941,
      odds: { back: RECORDED_BACK, lay: RECORDED_LAY },
    });
    assert.strictEqual(monitor.state().autoClick.waitingForPrediction, true, 'Lay loss (n === 11) must trigger loss pause');

    // Clear pause by updating settings without pauseAfterLoss, then place another Lay bet on 11 and win (n === 10)
    await post('/api/settings', {
      budget: 500,
      lossLimit: 200,
      profitTarget: 0,
      timeLimitMin: 0,
      newestSide: 'right',
      autoClick: true,
      autoClickNumber: 'auto',
      autoClickAmount: 50,
      autoClickPauseAfterLoss: false,
    });
    await post('/api/settings', {
      budget: 500,
      lossLimit: 200,
      profitTarget: 0,
      timeLimitMin: 0,
      newestSide: 'right',
      autoClick: true,
      autoClickNumber: 'auto',
      autoClickAmount: 50,
      autoClickPauseAfterLoss: true,
    });

    const strip2 = [...baseStrip.slice(1), 11];
    game.setRound('MON003');
    monitor.onSnapshot({
      results: strip2,
      round: 'MON003',
      timer: 25,
      balance: 941,
      odds: { back: RECORDED_BACK, lay: RECORDED_LAY },
    });
    monitor.onSnapshot({
      results: strip2,
      round: 'MON003',
      timer: 20,
      balance: 941,
      odds: { back: RECORDED_BACK, lay: RECORDED_LAY },
    });
    for (let i = 0; i < 40 && monitor.state().autoClick.lastConfirmedBet?.round !== 'MON003'; i++) {
      await new Promise(r => setTimeout(r, 20));
    }
    assert.strictEqual(monitor.state().autoClick.lastConfirmedBet?.round, 'MON003');

    // Lay on 11 WINS when Player 10 wins -> waitingForPrediction stays false!
    monitor.onSnapshot({
      results: [...strip2.slice(1), 10],
      round: 'MON004',
      timer: 28,
      balance: 990,
      odds: { back: RECORDED_BACK, lay: RECORDED_LAY },
    });
    assert.strictEqual(monitor.state().autoClick.waitingForPrediction, false, 'Lay win (n !== 11) must not trigger loss pause');

    // 2x target reached (balance >= 2000 with profitTarget: 0) -> stops & raises alarm, no click
    const callsBefore2x = decideCalls;
    monitor.onSnapshot({
      results: [...strip2.slice(1), 10],
      round: 'MON005',
      timer: 25,
      balance: 2000,
      odds: { back: RECORDED_BACK, lay: RECORDED_LAY },
    });
    monitor.onSnapshot({
      results: [...strip2.slice(1), 10],
      round: 'MON005',
      timer: 20,
      balance: 2000,
      odds: { back: RECORDED_BACK, lay: RECORDED_LAY },
    });
    await new Promise(r => setTimeout(r, 50));
    assert.strictEqual(decideCalls, callsBefore2x, '2x target must stop before clicking');
    assert.ok(monitor.state().session.alarm, '2x target must raise a session alarm');
    assert.strictEqual(monitor.state().session.alarm.kind, 'target');
  } finally {
    await monitor.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('server.js createMonitor concurrency guard prevents double-bet when decideAutoClick is in flight', async () => {
  const dataDir = tmpDir();
  const game = makeFakeGameFrame({ round: 'CONC01', timer: 20, back: RECORDED_BACK, lay: RECORDED_LAY });
  let decideCalls = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });

  const monitor = createMonitor({
    port: 0,
    dataDir,
    odds: V32.exact(),
    autoClickRandom: () => 0.5,
    embedded: { page: () => game.page, close() {} },
    decideAutoClick: async () => {
      decideCalls++;
      await gate;
      return { shouldBet: true, number: 11, amount: 50, side: 'back', minimumOdds: 2.08 };
    },
  });

  try {
    const port = await monitor.listen();
    const post = (route, body = {}) => fetch(`http://127.0.0.1:${port}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(r => r.json());

    await post('/api/settings', {
      budget: 500,
      lossLimit: 200,
      profitTarget: 0,
      timeLimitMin: 0,
      newestSide: 'right',
      autoClick: true,
      autoClickNumber: 'auto',
      autoClickAmount: 50,
    });
    const strip = [8, 9, 10, 11, 10, 9, 8, 11, 10, 9];
    assert.strictEqual((await post('/api/session/start', { startBalance: 1000 })).ok, true);
    monitor.onSnapshot({ results: strip, round: 'CONC01', timer: 25, balance: 1000, odds: { back: RECORDED_BACK, lay: RECORDED_LAY } });

    // Trigger twice rapidly while decideAutoClick is awaiting
    monitor.onSnapshot({ results: strip, round: 'CONC01', timer: 20, balance: 1000, odds: { back: RECORDED_BACK, lay: RECORDED_LAY } });
    monitor.onSnapshot({ results: strip, round: 'CONC01', timer: 19, balance: 1000, odds: { back: RECORDED_BACK, lay: RECORDED_LAY } });
    await new Promise(r => setTimeout(r, 20));
    assert.strictEqual(decideCalls, 1, 'In-flight autoClicking guard must prevent re-entering decideAutoClick');

    release();
    for (let i = 0; i < 40 && !monitor.state().autoClick.lastConfirmedBet; i++) {
      await new Promise(r => setTimeout(r, 20));
    }
    assert.strictEqual(decideCalls, 1);
    assert.deepStrictEqual(monitor.state().autoClick.lastConfirmedBet, {
      number: 11,
      amount: 50,
      round: 'CONC01',
    });
  } finally {
    await monitor.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('lib/capture.js __v32ReadMarket exposes both back and lay tables', () => {
  const captureCode = fs.readFileSync(path.join(ROOT, 'lib', 'capture.js'), 'utf8');
  const bodyText = [
    'Round ID: V32C12345',
    'Player 8  12.2  13.7',
    'Player 9  5.95  6.45',
    'Player 10  3.2  3.45',
    'Player 11  2.08  2.18',
  ].join('\n');
  const sandbox = {
    window: {},
    document: {
      documentElement: {},
      body: {
        innerText: bodyText,
        querySelectorAll: () => [],
      },
      addEventListener() {},
    },
    MutationObserver: class { observe() {} },
    setInterval: () => 0,
    setTimeout: () => 0,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', backgroundColor: 'rgb(0,0,0)', position: 'static', fontSize: '12px' }),
    innerWidth: 1280,
    innerHeight: 720,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(captureCode, sandbox);
  const market = sandbox.window.__v32ReadMarket();
  assert.strictEqual(market.round, 'V32C12345');
  assert.strictEqual(market.open, true);
  assert.deepStrictEqual({ ...market.back }, RECORDED_BACK);
  assert.deepStrictEqual({ ...market.lay }, RECORDED_LAY);
});

test('POST /v1/auto-click/decision observation timer fallback handles timer: 1 cutoff and timer: null without coercing to 0', async () => {
  const devId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const biasedRounds = Array.from({ length: 150 }, (_, i) => ({
    device_id: devId,
    sequence: String(i),
    payload: { n: i % 2 === 0 || i % 5 === 0 ? 9 : 11, t: 1796000000000 + i * 45000 },
  }));

  await withBackendServer({
    preferences: {
      autoClick: true,
      autoClickNumber: 'auto',
      autoClickAmount: 50,
      historyCommissionPct: 2,
    },
    limits: { budget: 500, lossLimit: 200, profitTarget: 0, timeLimitMin: 0 },
    session: {
      id: randomUUID(),
      started_at: new Date(),
      start_balance: '1000',
      balance: '1000',
      limits: { budget: 500, lossLimit: 200, profitTarget: 0, timeLimitMin: 0 },
      ended_at: null,
    },
    rounds: biasedRounds,
    observations: [
      {
        device_id: devId,
        observed_at: Date.now() - 200,
        snapshot: {
          round: 'OBS_LOW',
          results: [8, 9, 10, 11, 9],
          timer: 1,
          balance: 1000,
          odds: { back: RECORDED_BACK, lay: RECORDED_LAY },
        },
      },
    ],
  }, async ({ pool, postDecision }) => {
    // body.remaining omitted + fresh observation timer: 1 -> 2s cutoff triggers -> shouldBet: false
    const lowTimer = await postDecision({ deviceId: devId });
    assert.strictEqual(lowTimer.status, 200);
    assert.strictEqual(lowTimer.json.shouldBet, false);
    assert.match(lowTimer.json.reason, /cutoff/i);

    // body.remaining omitted + fresh observation timer: null -> must NOT coerce null to 0 -> shouldBet: true
    pool.state.observations = [
      {
        device_id: devId,
        observed_at: Date.now() - 100,
        snapshot: {
          round: 'OBS_NULL',
          results: [8, 9, 10, 11, 9],
          timer: null,
          balance: 1000,
          odds: { back: RECORDED_BACK, lay: RECORDED_LAY },
        },
      },
    ];
    const nullTimer = await postDecision({ deviceId: devId });
    assert.strictEqual(nullTimer.status, 200);
    assert.strictEqual(nullTimer.json.shouldBet, true);
    assert.strictEqual(nullTimer.json.number, 9);
  });
});

test('POST /v1/session/balance reaching balance >= 2 * start_balance ends session with end_reason = target2x', async () => {
  const sessionId = randomUUID();
  await withBackendServer({
    limits: { budget: 500, lossLimit: 200, profitTarget: 0, timeLimitMin: 0 },
    session: {
      id: sessionId,
      started_at: new Date(),
      start_balance: '1000',
      balance: '1000',
      balance_sequence: '0',
      limits: { budget: 500, lossLimit: 200, profitTarget: 0, timeLimitMin: 0 },
      ended_at: null,
      end_reason: null,
    },
  }, async ({ postRaw }) => {
    const below = await postRaw('/v1/session/balance', JSON.stringify({ id: sessionId, balance: 1500, sequence: 1 }));
    assert.strictEqual(below.status, 200);
    assert.strictEqual(below.json.session.end_reason, null);
    assert.strictEqual(below.json.session.ended_at, null);

    const reached = await postRaw('/v1/session/balance', JSON.stringify({ id: sessionId, balance: 2000, sequence: 2 }));
    assert.strictEqual(reached.status, 200);
    assert.strictEqual(reached.json.session.end_reason, 'target2x');
    assert.ok(reached.json.session.ended_at != null);
  });
});

test('desktop executes only a bound API approval, once, without local timing, strategy or limit overrides', async () => {
  const deviceId = randomUUID(), sessionId = randomUUID(), round = 'BACKEND01';
  const observedAt = Date.now();
  const snapshot = { round, timer: 18, balance: 1000, results: [8, 9, 10, 11, 8],
    odds: { back: RECORDED_BACK, lay: RECORDED_LAY } };
  const limits = { budget: 500, lossLimit: 200, profitTarget: 0, timeLimitMin: 10 };
  const preferences = { autoClick: true, autoClickAmount: 50, autoClickNumber: '9' };
  await withBackendServer({
    preferences, limits,
    session: { id: sessionId, start_balance: '1000', balance: '1000', started_at: new Date(observedAt - 1000), limits },
    observations: [{ device_id: deviceId, observed_at: observedAt, snapshot }],
  }, async ({ postDecision, pool }) => {
    const game = makeFakeGameFrame({ round, timer: 18 });
    const request = { deviceId, sessionId, observedAt, round };
    const spoof = { ...request, balance: 1000, remaining: 20, back: RECORDED_BACK, lay: RECORDED_LAY,
      settings: { autoClick: true, autoClickAmount: 1 }, session: { balance: 1000 }, limits: { lossLimit: 9999 } };
    pool.state.session.balance = '800';
    assert.equal((await postDecision(spoof)).json.stopReason, 'loss');
    pool.state.session.balance = '1000';
    pool.state.observations[0].snapshot.marketClosed = true;
    assert.match((await postDecision(spoof)).json.reason, /closed/);
    pool.state.observations[0].snapshot.marketClosed = false;
    let calls = 0, offline = true, corrupt = false;
    const dataDir = tmpDir();
    const monitor = createMonitor({
      port: 0, dataDir, odds: V32.exact(),
      embedded: { page: () => game.page, close() {} },
      backendPlay: async body => {
        calls++;
        if (offline) throw new Error('offline');
        if (corrupt) return { shouldBet: true, round: 'WRONG' };
        return (await postDecision(body)).json;
      },
    });
    try {
      const port = await monitor.listen();
      const post = (route, body) => fetch(`http://127.0.0.1:${port}/api/${route}`, {
        method: 'POST', body: JSON.stringify(body),
      }).then(r => r.json());
      assert.ok((await post('settings', { ...limits, lossLimit: 5, ...preferences,
        autoClickAmount: 1, autoClickNumber: '11' })).ok);
      assert.ok((await post('session/start', { startBalance: 1000 })).ok);
      monitor.onSnapshot(snapshot);
      assert.equal(calls, 0);
      await monitor.playObservation(request);
      assert.match(monitor.state().autoClick.lastAction.error, /offline/);
      offline = false;
      pool.state.preferences.autoClick = false;
      await monitor.playObservation(request);
      assert.match(monitor.state().autoClick.lastAction.error, /disabled/);
      pool.state.preferences.autoClick = true;
      corrupt = true;
      await monitor.playObservation(request);
      assert.equal(monitor.state().autoClick.lastConfirmedBet, null);
      assert.equal(monitor.confirmedPage().total,0);
      assert.match(monitor.state().autoClick.lastAction.error, /mismatched/);
      corrupt = false;
      await Promise.all([monitor.playObservation(request), monitor.playObservation(request)]);
      await monitor.playObservation(request);
      assert.equal(calls, 4);
      assert.deepEqual(monitor.confirmedPage().back,{count:1,amount:50});
      assert.equal(monitor.state().autoClick.lastAction.ok, true, JSON.stringify(monitor.state().autoClick.lastAction));
      assert.deepEqual(monitor.state().autoClick.lastConfirmedBet, { number: 9, amount: 50, round });
    } finally {
      await monitor.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

test('final market checks explain pre-submit skips without attempting a click', async () => {
  for (const [round,timer,reason] of [['R1',5,/5s cutoff/],['R2',20,/Round changed/],['R1',null,/Cannot read/]]) {
    const {frame} = makeFakeGameFrame({round,timer});
    let attempts = 0;
    const result = await Clicker.executeClick(frame,11,50,{odds:{back:RECORDED_BACK},
      expectedRound:'R1',submissionTimeLeft:()=>1500,beforeSubmit:()=>attempts++});
    assert.equal(attempts,0);
    assert.equal(result.skipped,true,result.error);
    assert.equal(result.attempted,false);
    assert.match(result.error,reason);
  }
});

test('expired backend claim records the observation age once without opening a slip', async t => {
  const dataDir = tmpDir();
  const settings = {autoClick:true,autoClickNumber:'11',autoClickAmount:25,budget:500,lossLimit:100};
  const session = {active:true,remoteId:'demo',startedAt:123,startBalance:500,balance:500,settings};
  for (const [name,value] of Object.entries({settings,session})) {
    fs.writeFileSync(path.join(dataDir,name+'.json'),JSON.stringify(value));
  }
  let calls = 0;
  const monitor = createMonitor({port:0,dataDir,embedded:{page:()=>({}),close(){}},
    backendPlay: async ({observedAt,round,sessionId}) => {
      calls++;
      return {shouldBet:true,claimed:true,round,sessionId,observedAt,number:11,amount:25,
        side:'back',minimumOdds:2,cutoff:5,expiresAt:observedAt+3000};
    }});
  t.after(async()=>{await monitor.close();fs.rmSync(dataDir,{recursive:true,force:true});});
  const request = {round:'R123',observedAt:Date.now()-4000,sessionId:'demo'};
  monitor.onSnapshot({round:request.round,results:[11,11,9,8,11],timer:20,balance:500,odds:{back:RECORDED_BACK,lay:RECORDED_LAY}});
  await monitor.playObservation(request);
  await monitor.playObservation(request);
  const action = monitor.state().autoClick.lastAction;
  assert.equal(calls,1);
  assert.equal(action.skipped,true);
  assert.match(action.error,/Observation age .*validity 3000 ms/);
  assert.equal(monitor.state().autoClick.receiptHold,false);
});

test('desktop submits each approved position once and journals one combined receipt',async t=>{
  const dir=tmpDir(), round='COMBO01';
  const game=makeFakeGameFrame({round});
  const settings={autoClick:true,autoClickNumber:'auto',autoClickAmount:100,budget:500,lossLimit:100};
  const session={active:true,settings,remoteId:'demo',startedAt:1,startBalance:1000,balance:1000};
  for(const [name,value] of Object.entries({settings,session}))
    fs.writeFileSync(path.join(dir,name+'.json'),JSON.stringify(value));
  const odds={back:RECORDED_BACK,lay:RECORDED_LAY};
  const basket=require('../backend/positions').planPositions(11,{back:true,lay:'others'},odds,100);
  let claims=0;
  const events=[];
  const monitor=createMonitor({dataDir:dir,embedded:{page:()=>game.page,close(){}},
    backendExecution:async e=>{events.push(e);return {ok:true};},
    backendPlay:async ({observedAt,sessionId,round,positionProtocol,calculations})=>{
      assert.equal(calculations,true);
      assert.equal(positionProtocol,1);
      claims++;
      return {calculations:['Reserve verified'],claimed:true,shouldBet:true,mode:'positions',basket,round,sessionId,observedAt,
        cutoff:5,expiresAt:observedAt+3000};
    }});
  t.after(async()=>{await monitor.close();fs.rmSync(dir,{recursive:true,force:true});});
  monitor.onSnapshot({round,results:[8,9,10,11,10],timer:20,balance:1000,odds});
  const request={round,sessionId:'demo',observedAt:Date.now()};
  await monitor.playObservation(request);
  await monitor.playObservation(request);
  assert.equal(claims,1);
  const confirmed=monitor.state().autoClick.confirmed;
  assert.equal(confirmed.back.count,1);
  assert.equal(confirmed.lay.count,3);
  assert.equal(confirmed.current.length,4);
  assert.equal(confirmed.lay.amount,3*basket.legs[0].amount);
  assert.equal(events[0].status,'verified',JSON.stringify(monitor.state().autoClick.lastAction));
  assert.deepEqual(events[0].legs,Array(4).fill('verified'));
  const lines=monitor.state().autoClick.calculation.lines;
  assert.match(lines.join(' '),/Reserve verified.*Receipt · lay.*4\/4 receipts verified/);
  const saved=JSON.parse(fs.readFileSync(path.join(dir,'bet-tracking.json')));
  assert.equal(saved.pending.length,1);
  assert.deepEqual(saved.pending[0].matched,basket.legs);
  assert.equal(saved.submitting,false);
});
