const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMonitor } = require('../server');

for (const outcome of ['won', 'lost', 'void']) {
  test('review after restart preserves consent and records ' + outcome, async t => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v32-review-'));
    const save = (file, data) => fs.writeFileSync(path.join(dataDir,file),JSON.stringify(data));
    const settings = {autoClick:true,autoClickNumber:'11',autoClickAmount:25,budget:500,lossLimit:100,autoClickPauseAfterLoss:true};
    const receipt = {marketRound:'PREV1',number:11,side:'back',amount:25,observedAt:Date.now()-60000};
    const legacy = outcome === 'won';
    if (legacy) Object.assign(settings,{autoClickReceiptHold:true,autoClickReceiptHoldReason:'unmatched-result'});
    save('settings.json',settings);
    save('session.json',{active:true,remoteId:'demo',startedAt:123,startBalance:500,balance:500,settings});
    save('bet-tracking.json', outcome === 'void' ? {submitting:true,submission:receipt,pending:[]} :
      {pending:legacy ? [] : [receipt],submitting:false});
    const calls = [];
    const open = () => createMonitor({port:0,dataDir,embedded:{page:()=>({}),close(){}},
      backendReview: async review => ({ok:true,review}),
      backendPlay: async request => {
        calls.push(request);
        return request.receipt ? {shouldBet:false,reviewReceipt:true} : {shouldBet:false,reason:'Demo skip'};
      }});
    let m = open();
    t.after(async () => { await m.close(); fs.rmSync(dataDir,{recursive:true,force:true}); });
    const observe = async round => {
      m.onSnapshot({round,results:[11,11,9,8,11],timer:20,balance:500});
      await m.playObservation({round,observedAt:Date.now(),sessionId:'demo'});
    };
    await observe('CURRENT1');
    const review = m.state().autoClick.review;
    assert.ok(review.id);
    assert.deepEqual(review.receipt,legacy ? null : receipt);
    await m.close();
    m = open();
    assert.deepEqual(m.state().autoClick.review,review);
    const port = await m.listen();
    for (const autoClick of [false,true]) {
      const res = await fetch('http://127.0.0.1:'+port+'/api/settings',{method:'POST',body:JSON.stringify({...settings,autoClick})});
      assert.equal(res.status,200);
      assert.equal(m.state().autoClick.receiptHold,true);
    }
    await observe('CURRENT2');
    assert.equal((await m.resolveReview('expired',outcome,123)).ok,false);
    assert.equal((await m.resolveReview(review.id,outcome,124)).ok,false);
    assert.equal((await m.resolveReview(review.id,'unknown',123)).ok,false);
    assert.equal(m.state().autoClick.receiptHold,true);
    const before = calls.length;
    assert.ok((await m.resolveReview(review.id,outcome,123)).ok);
    assert.equal((await m.resolveReview(review.id,outcome,123)).ok,false);
    assert.equal(m.state().autoClick.receiptHold,false);
    assert.equal(m.state().autoClick.waitingForPrediction,outcome==='lost');
    assert.equal(m.state().session.balance,500);
    await observe('CURRENT2');
    assert.equal(calls.length,before);
    await observe('CURRENT3');
    assert.equal(calls.length,before+1);
    assert.equal(!!calls.at(-1).lossAt,outcome==='lost');
    assert.equal(calls.at(-1).receipt,undefined);
    const journal = JSON.parse(fs.readFileSync(path.join(dataDir,'bet-tracking.json')));
    assert.equal(journal.lastReview.outcome,outcome);
    assert.equal(m.confirmedPage().reviews[0].outcome,outcome);
    assert.equal(m.confirmedPage().total,0);
    assert.equal(journal.reviews.length,1);
    assert.equal(journal.review,undefined);
  });
}

test('fixed P11 preserves pending receipt and waits for matching backend acknowledgment', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v32-sync-'));
  const settings = {autoClick:true,autoClickNumber:'11',autoClickAmount:25,budget:500,lossLimit:100};
  const receipt = {marketRound:'PRIOR',number:11,side:'back',amount:25,observedAt:Date.now()-60000};
  for (const [file,value] of Object.entries({
    settings,session:{active:true,remoteId:'demo',startedAt:123,startBalance:500,balance:500,settings},
    'bet-tracking':{pending:[receipt],submitting:false}
  })) fs.writeFileSync(path.join(dataDir,file+'.json'),JSON.stringify(value));
  const backendHold = 'a'.repeat(64);
  let attempts = 0;
  const calls = [];
  const m = createMonitor({port:0,dataDir,embedded:{page:()=>({}),close(){}},
    backendPlay:async request => {
      calls.push(request);
      return {shouldBet:false,reviewReceipt:true,backendHold};
    },
    backendReview:async review => {
      assert.equal(review.backendHold,backendHold);
      if (++attempts === 1) throw new Error('offline');
      return {ok:true,review:attempts === 2 ? {...review,id:'wrong'} : review};
    }});
  t.after(async () => {await m.close(); fs.rmSync(dataDir,{recursive:true,force:true});});
  const observe = async round => {
    m.onSnapshot({round,results:[11,11,9,8,11],timer:20,balance:500});
    await m.playObservation({round,observedAt:Date.now(),sessionId:'demo'});
  };
  await observe('CURRENT1');
  const {id} = m.state().autoClick.review;
  const resolve = () => m.resolveReview(id,'void',123);
  await assert.rejects(resolve(),/offline/);
  assert.equal((await resolve()).ok,false);
  assert.equal(m.state().autoClick.receiptHold,true);
  assert.equal((await resolve()).ok,true);
  await observe('CURRENT1');
  assert.equal(calls.length,1);
  await observe('CURRENT2');
  assert.deepEqual(calls[1].receipt,receipt);
});
