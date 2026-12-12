const test = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');

test('activity journal shows waits, holds, errors, stale updates and verified receipts without interacting with the game', async t => {
  const browser = await chromium.launch({channel:'chrome',headless:true});
  t.after(() => browser.close());
  for (const file of ['live','sidebar']) {
    const page = await browser.newPage({viewport:{width:file === 'live' ? 840 : 300,height:650}});
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(() => {
      const listeners = [];
      window.desktop = {side:(name,data)=>{window.reviewCall = [name,data];},onState:cb=>listeners.push(cb),onPreview:()=>{}};
      window.emitMonitorState = activity => listeners.forEach(cb=>cb({activity,capture:{status:'stopped'},autoClick:activity.hold ? {receiptHold:true,receiptHoldReason:activity.holdReason,review:{id:'demo-id',receipt:{marketRound:'PREV1',number:11,amount:25}}} : {},values:[],liveValues:[],settings:null}));
    });
    await page.goto(pathToFileURL(require.resolve('../desktop/'+file+'.html')).href);
    const activity = page.locator('play-activity');
    const send = opts=>page.evaluate(data=>window.emitMonitorState({session:true,configured:true,enabled:true,backend:true,
      lastAcceptedAt:Date.now(),round:'ROUND1',capture:'live',...data}),opts);
    await send({hold:true,holdReason:'unmatched-result'});
    assert.match(await activity.locator('summary').innerText(),/Check My Bet/);
    await activity.locator('summary').click();
    if (file === 'sidebar') {
      assert.match(await page.locator('#acMsg').innerText(),/PREV1/);
      await page.locator('#reviewBet').click();
      assert.deepEqual(await page.evaluate(()=>window.reviewCall),['reviewReceipt',{id:'demo-id'}]);
    }
    await send({session:false});
    if (file === 'sidebar') assert.ok(await page.locator('#reviewBet').isHidden());
    assert.match(await activity.locator('#reason').innerText(),/No active session/);
    await send({action:{at:Date.now(),round:'ROUND1',error:'Waiting for the betting window.'}});
    const length = await activity.locator('li').count();
    await send({action:{at:Date.now(),round:'ROUND1',error:'Waiting for the betting window.'}});
    assert.equal(await activity.locator('li').count(),length);
    await send({lastAcceptedAt:Date.now()-20000});
    assert.equal(await activity.locator('strong').innerText(),'Stale');
    await send({action:{at:Date.now(),round:'ROUND1',failed:true,error:'<img src=x> Failed'}});
    assert.equal(await activity.locator('strong').innerText(),'Error');
    assert.equal(await activity.locator('img').count(),0);
    await send({action:{at:Date.now(),round:'ROUND1',skipped:true,error:'Backend approval expired. No bet submitted.'}});
    assert.equal(await activity.locator('strong').innerText(),'Skipped');
    await send({round:'ROUND2',action:{at:Date.now()+1,round:'ROUND1',skipped:true,error:'Round changed during preparation.'}});
    assert.match(await activity.locator('ol').innerText(),/Skipped · Round changed during preparation/);
    await send({phase:'receipt'});
    assert.equal(await activity.locator('strong').innerText(),'Verifying');
    await send({action:{at:Date.now(),round:'ROUND1',ok:true,number:11,amount:25}});
    assert.match(await activity.locator('summary').innerText(),/Confirmed/);
    assert.ok(await activity.locator('li').first().isVisible());
    await activity.locator('button').click();
    assert.equal(await activity.locator('li').count(),1);
    assert.deepEqual(errors,[]);
    await page.close();
  }
});
