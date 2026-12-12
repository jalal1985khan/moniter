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
    const accountId = randomUUID();
    await pool.query('INSERT INTO monitor_accounts VALUES ($1, $2)', [accountId, createHash('sha256').update(token).digest('hex')]);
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
    await pool.query('INSERT INTO monitor_import_documents VALUES ($1,$2,$3,$4)',
      [accountId, deviceId, 'settings.json', {autoClickReceiptHold:true,autoClickReceiptHoldReason:'unmatched-result'}]);
    const held = await decision();
    assert.equal(held.shouldBet,false);
    assert.equal(held.reviewReceipt,true);
    assert.match(held.backendHold,/^[a-f0-9]{64}$/);
    const review = { id:randomUUID(), outcome:'void', backendHold:held.backendHold };
    await request('auto-click/review',{...review,id:randomUUID(),backendHold:null});
    assert.equal((await decision()).backendHold,held.backendHold);
    await assert.rejects(request('auto-click/review',{...review,backendHold:'0'.repeat(64)}),/changed/);
    const savedReview = await request('auto-click/review',review);
    assert.deepEqual(await request('auto-click/review',review),savedReview);
    await assert.rejects(request('auto-click/review',{...review,outcome:'won'}),/changed/);
    assert.equal((await request('settings')).settings.autoClickReceiptHold,false);
    const bet = await decision();
    assert.equal(bet.shouldBet, true, bet.reason);
    assert.equal(bet.number, analytics.liveAuto.nextPick);
    assert.equal(bet.amount, 25);
    const claim = () => request('auto-click/decision', { deviceId, sessionId, observedAt, round, execute: true });
    const concurrent = await Promise.all([claim(), claim()]);
    assert.equal(concurrent.filter(d => d.claimed && d.shouldBet).length, 1);
    assert.match(concurrent.find(d => !d.shouldBet).reason, /claimed/);
    const report = await request('auto-click/diagnostics');
    assert.deepEqual(report.events.map(e => e.outcome).sort(), ['claimed','preview','review','review','skip']);
    assert.equal(report.blockedRequests.length,1);
    assert.match(report.blockedRequests[0].reason,/claimed/);
    assert.ok(report.events.every(e => e.strategy === 'prediction' && e.round === round));
    assert.ok(!JSON.stringify(report).includes(held.backendHold));
    const url = 'http://127.0.0.1:' + api.address().port + '/v1/auto-click/diagnostics';
    assert.equal((await fetch(url)).status,401);
    const other = 'c'.repeat(64);
    await pool.query('INSERT INTO monitor_accounts VALUES ($1,$2)',
      [randomUUID(),createHash('sha256').update(other).digest('hex')]);
    const isolated = await fetch(url,{headers:{Authorization:'Bearer '+other}});
    assert.deepEqual((await isolated.json()).events,[]);
    await pool.query('UPDATE monitor_import_documents SET payload=payload WHERE account_id=$1',[accountId]);
    assert.equal((await decision()).reviewReceipt,true);
    await assert.rejects(request('auto-click/review',review),/changed/);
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
