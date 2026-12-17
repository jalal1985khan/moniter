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
  const api = createApi(pool,{jevShadow:true});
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
    assert.equal((await request('settings')).fixedStakeSupported,true);
    const fixed={...limits,autoClick:true,autoClickAmount:1000,autoClickAmountMode:'fixed',autoClickFixedAmount:250};
    await request('settings',fixed);
    assert.equal((await request('settings')).settings.autoClickFixedAmount,250);
    await assert.rejects(request('settings',{...fixed,autoClickFixedAmount:1500}),/fixed stake/);
    await request('settings',{...fixed,autoClickAmountMode:'auto'});
    assert.equal((await request('settings')).settings.autoClickFixedAmount,null);
    const reset=await request('settings',{...limits,autoClickPauseAfterLoss:true,autoClickRecoveryTarget:3,resetRecovery:true});
    assert.ok(Number.isSafeInteger(reset.settings.recoveryResetAt));
    assert.equal((await request('settings')).settings.autoClickRecoveryTarget,3);
    assert.equal((await request('settings')).settings.recoveryResetAt,reset.settings.recoveryResetAt);
    await request('settings',{...limits,autoClick:true,autoClickNumber:'prediction',autoClickAmount:25,autoClickRecoveryTarget:2});
    const results = [8, 9, 10, 11, 9];
    const items = results.map((n, i) => ({ t: Date.now() - 10000 + i, n }));
    await request('rounds', { deviceId, offset: 0, items });
    assert.equal((await request('rounds')).total, 5);
    const research = await request('history/research?deviceId='+deviceId);
    assert.equal(research.paperOnly,true);
    assert.equal(research.report.rounds,5);
    assert.equal(Object.keys(research.report.evaluation.agents).length,9);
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
    assert.equal(bet.number, saved.state.capture.liveAuto.nextPick);
    assert.equal(bet.amount, 25);
    const claim = () => request('auto-click/decision', { deviceId, sessionId, observedAt, round, execute: true });
    const concurrent = await Promise.all([claim(), claim()]);
    assert.equal(concurrent.filter(d => d.claimed && d.shouldBet).length, 1);
    assert.match(concurrent.find(d => !d.shouldBet).reason, /claimed/);
    const event={round,observedAt,sessionId,deviceId,receivedAt:observedAt+50,submittedAt:observedAt+100,
      finishedAt:observedAt+200,status:'verified'};
    await assert.rejects(request('auto-click/execution',{...event,deviceId:randomUUID()}),/conflicting/);
    for(let i=0;i<2;i++) assert.ok((await request('auto-click/execution',event)).ok);
    await assert.rejects(request('auto-click/execution',{...event,status:'expired'}),/conflicting/);
    const lifecycle=async()=> (await request('auto-click/lifecycle?deviceId='+deviceId)).claims[0];
    const log=await lifecycle();
    assert.equal(log.status,'pending-result');
    assert.equal(log.execution.decisionToSubmitMs,50);
    await pool.query('INSERT INTO monitor_rounds(account_id,device_id,sequence,payload) VALUES ($1,$2,99,$3)',
      [accountId,deviceId,{n:bet.number,t:observedAt+1,quote:{round}}]);
    assert.equal((await lifecycle()).status,'won');
    const visual={round,at:observedAt+2,players:[8,10,11,12].map((rank,i)=>({rank,total:8+i+rank}))};
    const closed=await request('browser/observation',{deviceId,captureId,observedAt:observedAt+2,
      attributeRounds:true,snapshot:{...snapshot,timer:0,marketClosed:true,visual}});
    assert.ok(closed.accepted);
    await assert.rejects(request('browser/verification',{deviceId,captureId:randomUUID(),proof:visual}),/closed market/);
    const fresh={...visual,at:Date.now()};
    const checked=await request('browser/verification',{deviceId,captureId,proof:fresh});
    assert.equal(checked.verified.winner,11);
    const proof=(await request('browser/verification?deviceId='+deviceId)).results[0];
    assert.equal(proof.winner,11);
    assert.equal(proof.status,bet.number===11?'verified':'mismatch');
    assert.equal((await lifecycle()).status,bet.number===11?'won':'review');
    await request('auto-click/review',{id:randomUUID(),backendHold:null,outcome:'won',claim:{round,observedAt}});
    assert.equal((await lifecycle()).review.outcome,'won');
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
    await request('session/end',{id:sessionId});
    await request('settings',{...limits,budget:1000,lossLimit:1000,historyCommissionPct:2,autoClick:true,autoClickNumber:'prediction',autoClickAmount:1000});
    const multiId=randomUUID();
    const multi=await request('session/start-positions',{id:multiId,startBalance:1000,
      positions:{back:true,lay:'others'},positionProtocol:1});
    assert.equal(multi.session.limits.positions.lay,'others');
    const stamp=Date.now()+1;
    const market={...snapshot,round:'MULTI1',odds:{...snapshot.odds,lay:{8:4,9:4,10:3.5,11:2.2}}};
    await request('browser/observation',{deviceId,captureId,observedAt:stamp,snapshot:market,attributeRounds:true});
    const payload={deviceId,sessionId:multiId,observedAt:stamp,round:market.round,execute:true};
    assert.equal((await request('auto-click/decision',payload)).shouldBet,false);
    payload.positionProtocol=1;
    payload.calculations=true;
    const basketDecision=await request('auto-click/decision',payload);
    assert.match(basketDecision.calculations.join(' '),/Planned.*lay.*Reserve.*Claim/);
    assert.ok(basketDecision.claimed,basketDecision.reason);
    assert.equal(basketDecision.basket.legs.length,4);
    assert.ok(basketDecision.basket.legs.every(l=>l.amount===100));
    assert.equal((await request('auto-click/decision',payload)).shouldBet,false);
    const multiEvent={...event,round:market.round,sessionId:multiId,observedAt:stamp,
      receivedAt:stamp+10,submittedAt:stamp+20,finishedAt:stamp+50};
    await assert.rejects(request('auto-click/execution',multiEvent),/conflicting/);
    await request('auto-click/execution',{...multiEvent,legs:Array(4).fill('verified')});
    assert.equal((await lifecycle()).execution.legs.length,4);
    assert.equal('jev' in basketDecision,false);
    const path='history/jev?deviceId='+deviceId;
    let shadow;
    for(let attempt=0;attempt<100;attempt++){
      shadow=await request(path);
      if(shadow.rounds)break;
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.equal(shadow.paperOnly,true);
    assert.equal(shadow.rounds,1,JSON.stringify(shadow));
    assert.deepEqual(shadow.records[0].baseline.legs,basketDecision.basket.legs);
    assert.equal((await request('history/jev?deviceId='+randomUUID())).rounds,0);
    const jevUrl='http://127.0.0.1:'+api.address().port+'/v1/'+path;
    assert.equal((await fetch(jevUrl)).status,401);
    assert.equal((await (await fetch(jevUrl,{headers:{Authorization:'Bearer '+other}})).json()).rounds,0);
    await pool.query('INSERT INTO monitor_rounds(account_id,device_id,sequence,payload) VALUES ($1,$2,101,$3)',
      [accountId,deviceId,{n:basketDecision.basket.target,t:stamp+1,quote:{round:market.round}}]);
    const settled=await request('auto-click/decision',{...payload,receipt:{marketRound:market.round,observedAt:stamp}});
    assert.equal(settled.settledRound,market.round);
    assert.equal((await lifecycle()).status,'won');
    await pool.query('UPDATE monitor_import_documents SET payload=payload WHERE account_id=$1',[accountId]);
    assert.equal((await decision()).reviewReceipt,true);
    await assert.rejects(request('auto-click/review',review),/changed/);
    const stopped = await request('session/balance', { id: multiId, sequence: stamp + 1, balance: 0 });
    assert.equal(stopped.session.end_reason, 'loss');
    assert.equal((await decision()).shouldBet, false);
    assert.equal((await request('session')).session, null);
    const riskControls={budget:false,lossLimit:true,profitTarget:false,timeLimitMin:false,target2x:false,afterSettlement:true};
    const riskId=randomUUID();
    await request('settings',{...limits,riskControls,autoClickAmount:1000,autoClick:true});
    assert.deepEqual((await request('settings')).settings.riskControls,riskControls);
    const stored=(await request('settings/session-limits')).limits;
    assert.equal(stored.budget,0);
    await request('settings/session-limits',stored);
    const active=(await request('session/start',{id:riskId,startBalance:1000})).session;
    assert.deepEqual(active.limits.riskControls,riskControls);
    await request('settings/session-limits',limits);
    assert.equal((await request('session/balance',{id:riskId,sequence:stamp+10,balance:2010})).session.ended_at,null);
    assert.equal((await request('session/balance',{id:riskId,sequence:stamp+20,balance:800})).session.end_reason,'loss');
    await request('auto-click/review',{...review,id:randomUUID(),backendHold:(await decision()).backendHold});
    await request('settings/session-limits',{...limits,budget:1000,lossLimit:1000});
    assert.equal((await request('settings')).pairedLaySupported,true);
    const jev={positions:'jev',positionProtocol:1,id:randomUUID(),startBalance:1000,confirmJev:true};
    const oldLive=process.env.V32_JEV_LIVE;
    try {
      delete process.env.V32_JEV_LIVE;
      const jevPrefs={...limits,budget:1000,lossLimit:1000,autoClick:true,autoClickAmount:1000,autoClickNumber:'auto',historyCommissionPct:2,autoClickModel:'jev'};
      await assert.rejects(request('settings',jevPrefs),/unavailable/);
      await assert.rejects(request('session/start-positions',jev),/does not match/);
      process.env.V32_JEV_LIVE='1';
      assert.equal((await request('settings')).jevLiveSupported,true);
      await assert.rejects(request('settings',{...jevPrefs,autoClickModel:'invalid'}),/Without JEV/);
      await assert.rejects(request('settings',{...jevPrefs,historyCommissionPct:null}),/fee/);
      await assert.rejects(request('settings',{...jevPrefs,autoClickSmartStreak:true}),/History-based/);
      await request('settings',jevPrefs);
      assert.equal((await request('settings')).settings.autoClickModel,'jev');
      await assert.rejects(request('session/start',{id:randomUUID(),startBalance:1000}),/does not match/);
      await assert.rejects(request('session/start',jev),/explicit confirmation/);
      await assert.rejects(request('session/start-positions',{...jev,confirmJev:false}),/explicit confirmation/);
      assert.equal((await request('session/start-positions',jev)).session.limits.confirmJev,true);
      await request('settings',{...jevPrefs,autoClickModel:'standard'});
      assert.equal((await request('settings')).settings.autoClickModel,'standard');
      assert.equal((await request('session')).session.limits.positions,'jev');
      const jevDevice=randomUUID();
      await request('browser/capture',{action:'start',deviceId:jevDevice,captureId,url:'https://example.invalid/jev'});
      const observed=Date.now();
      const quote={...market,round:'JEVDEMO1',odds:{...market.odds,back:{...market.odds.back,11:3}}};
      await request('browser/observation',{deviceId:jevDevice,captureId,observedAt:observed,snapshot:quote,attributeRounds:true});
      const poll=()=>request('auto-click/decision',{...payload,deviceId:jevDevice,sessionId:jev.id,positionProtocol:1,sessionArmed:true,observedAt:observed,round:quote.round});
      delete process.env.V32_JEV_LIVE;
      assert.match((await poll()).reason,/enabled server/);
      process.env.V32_JEV_LIVE='1';
      const approved=await poll();
      assert.ok(approved.claimed && approved.basket.legs.length,approved.reason);
      assert.equal((await poll()).shouldBet,false);
      // Remove this synthetic, unsubmitted claim before the unrelated mode fixtures.
      await pool.query("DELETE FROM monitor_play_claims WHERE account_id=$1 AND round_id='JEVDEMO1'",[accountId]);
      await request('session/end',{id:jev.id});
    } finally {
      if(oldLive===undefined)delete process.env.V32_JEV_LIVE;
      else process.env.V32_JEV_LIVE=oldLive;
    }
    {
      const prefs={...limits,budget:1000,lossLimit:1000,autoClick:true,autoClickAmount:1000,autoClickNumber:'auto',autoClickAmountMode:'auto',historyCommissionPct:2,autoClickModel:'split'};
      assert.equal((await request('settings')).splitSupported,true);
      await assert.rejects(request('settings',{...prefs,historyCommissionPct:null}),/fee/);
      await request('settings',prefs);
      const start={positions:'split',acceptNegativeSplit:true,id:randomUUID(),startBalance:1000,positionProtocol:1,splitProtocol:1,confirmSplit:true,splitCap:1000};
      await assert.rejects(request('session/start-positions',{...start,splitCap:999}),/Confirm/);
      await assert.rejects(request('session/start-positions',{...start,confirmSplit:false}),/Confirm/);
      const openedSplit=(await request('session/start-positions',start)).session.limits;
      assert.equal(openedSplit.splitCap,1000);
      assert.equal(openedSplit.acceptNegativeSplit,true);
      const deviceId=randomUUID();
      await request('rounds',{deviceId,offset:0,items:market.results.map((n,i)=>({round:'PRIOR'+i,n,t:Date.now()-10000+i}))});
      await request('browser/capture',{action:'start',deviceId,captureId,url:'https://example.invalid/split'});
      const observedAt=Date.now();
      const quote={...market,round:'SPLIT01',odds:{...market.odds,back:{8:2,9:2,10:2,11:2}}};
      await request('browser/observation',{deviceId,captureId,observedAt,snapshot:quote,attributeRounds:true});
      const poll=()=>request('auto-click/decision',{...payload,deviceId,sessionId:start.id,splitProtocol:1,positionProtocol:1,sessionArmed:true,observedAt,round:quote.round});
      const approved=await poll();
      assert.ok(approved.claimed&&approved.basket.ev<0&&approved.basket.legs.length===2,approved.reason);
      assert.equal((await poll()).shouldBet,false);
      await pool.query("DELETE FROM monitor_play_claims WHERE account_id=$1 AND round_id='SPLIT01'",[accountId]);
      await request('session/end',{id:start.id});
      await request('settings',{...prefs,autoClickModel:'standard'});
    }
    for(const positions of ['medium','aggressive','attack']) {
      const id=randomUUID();
      const opened=await request('session/start-positions',{positions,id,startBalance:1000,positionProtocol:1});
      assert.equal(opened.session.limits.positions,positions);
      await request('session/end',{id});
    }
    await assert.rejects(request('session/start-positions',{positions:'unknown',id:randomUUID(),startBalance:1000,positionProtocol:1}),/Invalid Back/);
    const independent={id:randomUUID(),startBalance:1000,positions:'independent',positionProtocol:1};
    await assert.rejects(request('session/start-positions',{...independent,positionProtocol:0}),/Invalid Back/);
    const opened=await request('session/start-positions',independent);
    assert.equal(opened.session.limits.positions,'independent');
    assert.equal((await request('session')).session.limits.positions,'independent');
    await request('settings',{...limits,autoClick:true,autoClickAmount:1000,autoClickNumber:'10',historyCommissionPct:2});
    const at=Date.now();
    await pool.query(`INSERT INTO monitor_rounds(account_id,device_id,sequence,payload)
      SELECT $1,$2,i,jsonb_build_object('round','DEMO'||i,'n',11,'t',$3::bigint-501+i)
      FROM generate_series(200,499) i`,[accountId,deviceId,at]);
    const live={...market,round:'INDEPENDENT1'};
    await request('browser/observation',{deviceId,captureId,observedAt:at,snapshot:live,attributeRounds:true});
    const preview=await request('auto-click/decision',{...payload,execute:false,round:live.round,observedAt:at,sessionId:independent.id});
    assert.ok(preview.basket,preview.reason);assert.ok(preview.basket.legs[0].amount>150);
    await request('settings',{...fixed,autoClickFixedAmount:150,autoClickNumber:'10',historyCommissionPct:2});
    const order=await request('auto-click/decision',{...payload,round:live.round,observedAt:at,sessionId:independent.id});
    assert.ok(order.claimed,order.reason);
    assert.deepEqual(order.basket.legs.map(l=>[l.side,l.number]),[['lay',10]]);
    assert.equal(order.basket.legs[0].amount,150);
    assert.equal(order.basket.reserve,375);
    assert.match(order.calculations.join(' '),/Independent · P10.*Fixed stake/);
  } finally {
    if (api.listening) await new Promise(resolve => api.close(resolve));
    await pool.end();
    run('pg_ctl', '-D', data, '-w', 'stop');
  }
});
