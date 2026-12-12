// Optional smoke test using an isolated PostgreSQL cluster and a private Unix socket.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { Pool } = require('pg');
const { createApi } = require('../backend/server');

test('saved preferences, rounds, analytics, browser observation and session stops share PostgreSQL state', async t => {
  const root = fs.mkdtempSync('/tmp/v32-db-');
  const run = (cmd, ...args) => execFileSync(cmd, args, { stdio: 'pipe' });
  const data = root + '/data';
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  run('initdb', '-D', data, '-U', 'demo', '-A', 'trust', '--no-locale', '-E', 'UTF8');
  run('pg_ctl', '-D', data, '-l', root + '/log', '-o', "-c listen_addresses='' -k " + root, '-w', 'start');
  const pool = new Pool({ host: root, port: 5432, user: 'demo', database: 'postgres' });
  const api = createApi(pool);
  try {
    await pool.query(fs.readFileSync(require.resolve('../backend/schema.sql'), 'utf8'));
    const token = 'b'.repeat(64);
    await pool.query('INSERT INTO monitor_accounts VALUES ($1, $2)', [randomUUID(), createHash('sha256').update(token).digest('hex')]);
    await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
    async function request(path, body) {
      const res = await fetch('http://127.0.0.1:' + api.address().port + '/v1/' + path, {
        method: body ? 'POST' : 'GET', body: JSON.stringify(body),
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      });
      const json = await res.json();
      assert.ok(res.ok, path + ' ' + JSON.stringify(json));
      return json;
    }
    const deviceId = randomUUID(), sessionId = randomUUID(), captureId = randomUUID();
    const limits = { budget: 500, lossLimit: 100, profitTarget: 200, timeLimitMin: 10 };
    await request('settings', { ...limits, autoClick: true, autoClickNumber: 'prediction', autoClickAmount: 25 });
    assert.equal((await request('settings')).settings.autoClickAmount, 25);
    const results = [8, 9, 10, 11, 9];
    const items = results.map((n, i) => ({ t: Date.now() - 10000 + i, n }));
    await request('rounds', { deviceId, offset: 0, items });
    assert.equal((await request('rounds')).total, 5);
    const analytics = await request('history/analytics?deviceId=' + deviceId);
    await request('session/start', { id: sessionId, startBalance: 1000 });
    await request('browser/capture', { action: 'start', deviceId, captureId, url: 'https://example.invalid/demo' });
    const observedAt = Date.now(), round = 'ROUND1';
    const snapshot = { results, round, balance: 1000, timer: 18, odds: { back: { 8: 12.2, 9: 5.95, 10: 3.2, 11: 2.08 } } };
    const saved = await request('browser/observation', { deviceId, captureId, observedAt, snapshot, attributeRounds: true });
    assert.ok(saved.accepted);
    const decision = () => request('auto-click/decision', { deviceId, sessionId, observedAt, round });
    const bet = await decision();
    assert.equal(bet.shouldBet, true, bet.reason);
    assert.equal(bet.number, analytics.liveAuto.nextPick);
    assert.equal(bet.amount, 25);
    const claim = () => request('auto-click/decision', { deviceId, sessionId, observedAt, round, execute: true });
    const concurrent = await Promise.all([claim(), claim()]);
    assert.equal(concurrent.filter(d => d.claimed && d.shouldBet).length, 1);
    assert.match(concurrent.find(d => !d.shouldBet).reason, /claimed/);
    const stopped = await request('session/balance', { id: sessionId, sequence: observedAt + 1, balance: 900 });
    assert.equal(stopped.session.end_reason, 'loss');
    assert.equal((await decision()).shouldBet, false);
    assert.equal((await request('session')).session, null);
  } finally {
    if (api.listening) await new Promise(resolve => api.close(resolve));
    await pool.end();
    run('pg_ctl', '-D', data, '-w', 'stop');
  }
});
