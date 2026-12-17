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
    assert.match(await activity.locator('ol').innerText(),/New decisions blocked pending review/);
    if (file === 'sidebar') {
      assert.match(await page.locator('#acMsg').innerText(),/PREV1/);
      await page.locator('#reviewBet').click();
      assert.deepEqual(await page.evaluate(()=>window.reviewCall),['reviewReceipt',{id:'demo-id'}]);
    }
    const blocked={riskBlocked:true,action:{at:Date.now(),round:'ROUND1',error:'Required ₹1000 · remaining ₹500.'},
      calculation:{round:'ROUND1',at:123,lines:['Risk exceeds limit']}};
    await send(blocked);
    assert.equal(await activity.locator('strong').innerText(),'Skipped');
    await send({...blocked,calculation:{...blocked.calculation,at:456}});
    assert.equal(await activity.locator('.math').count(),1);
    await activity.locator('button').click();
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
    const calculation={round:'ROUND1',at:Date.now(),lines:['Model P11 <img src=x>','Lay EV −1%']};
    await send({calculation});
    await activity.locator('.math summary').click();
    assert.match(await activity.locator('.math').innerText(),/Model P11/);
    calculation.lines.push('Receipt verified');
    await send({calculation});
    assert.equal(await activity.locator('.math').count(),1);
    assert.equal(await activity.locator('img').count(),0);
    assert.match(await activity.locator('.math').innerText(),/Receipt verified/);
    await activity.locator('button').click();
    assert.equal(await activity.locator('li').count(),1);
    assert.deepEqual(errors,[]);
    await page.close();
  }
});

test('monitor settings edits the recovery target and stages reset only on Save',async t=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:550,height:710}});
  await page.addInitScript(()=>{
    window.desktop={monitorInit:async()=>({budget:500,lossLimit:100,autoClickPauseAfterLoss:true,recoveryControls:true}),
      monitorSave:async data=>{window.saved=data;return {ok:true};}};
  });
  await page.goto(pathToFileURL(require.resolve('../desktop/monitor.html')).href);
  const target=page.locator('[name=autoClickRecoveryTarget]');
  assert.equal(await target.inputValue(),'2');
  await page.locator('[name=autoClick]').check();
  await page.locator('[name=autoClickAmount]').fill('1000');
  assert.match(await page.locator('#sessionRisk small').innerText(),/settled loss/);
  await page.locator('[data-risk=budget]').uncheck();
  await page.locator('[data-risk=target2x]').uncheck();
  assert.equal(await page.locator('[name=budget]').isDisabled(),true);
  await page.locator('[name=autoClickAmount]').fill('100');

  await target.fill('4');
  await page.locator('#resetRecovery').click({timeout:3000});
  assert.match(await page.locator('#recoveryNote').innerText(),/0\/4/);
  assert.equal(await page.evaluate(()=>window.saved),undefined);
  await page.locator('#resetRecovery').click();
  assert.equal(await page.locator('#resetRecovery').innerText(),'Reset pause');
  await page.locator('#resetRecovery').click();
  if(process.env.V32_PREVIEW_DIR) await page.locator('#recovery').screenshot({path:process.env.V32_PREVIEW_DIR+'/pause.png'});
  await page.locator('[type=submit]').click();
  const saved=await page.evaluate(()=>window.saved);
  assert.equal(saved.resetRecovery,true);
  assert.equal(saved.budget,0);
  assert.equal(saved.riskControls.target2x,false);
  assert.equal(saved.riskControls.afterSettlement,true);
  assert.equal(saved.autoClickRecoveryTarget,4);
});

test('start session restores saved switches and sends exactly those choices',async t=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:560,height:710}});
  const flags={budget:false,lossLimit:true,profitTarget:false,timeLimitMin:false,target2x:false,afterSettlement:true};
  await page.addInitScript(riskControls=>{
    window.desktop={sessionInit:async()=>({settings:{autoClick:true,budget:0,lossLimit:500,riskControls},backendSessions:true,balance:100515}),
      sessionSubmit:async d=>{window.saved=d;return {ok:true};}};
  },flags);
  await page.goto(pathToFileURL(require.resolve('../desktop/session.html')).href);
  assert.equal(await page.locator('[name=budget]').isDisabled(),true);
  assert.equal(await page.locator('[data-risk=target2x]').isChecked(),false);
  assert.ok(await page.locator('#practiceNote').isHidden());
  assert.match(await page.locator('#realAutoNote').innerText(),/real Auto-click/);
  if(process.env.V32_RISK_SCREEN) await page.screenshot({path:process.env.V32_RISK_SCREEN});
  await page.locator('[type=submit]').click();
  assert.deepEqual(await page.evaluate(()=>window.saved.riskControls),flags);
});

test('monitor aligns amount controls and saves Auto or Fixed independently of target',async t=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:560,height:720}});
  await page.addInitScript(()=>{
    window.desktop={monitorInit:async()=>({budget:5000,lossLimit:2000,autoClick:true,autoClickNumber:'prediction',
      autoClickAmount:1000,autoClickSmartStreak:true,autoClickPauseAfterLoss:true}),
      monitorSave:async data=>{window.saved=data;return {ok:true}}};
  });
  await page.goto(pathToFileURL(require.resolve('../desktop/monitor.html')).href);
  const mode=page.locator('[name=autoClickAmountMode]'),fixed=page.locator('[name=autoClickFixedAmount]');
  assert.equal(await mode.inputValue(),'auto');
  assert.ok(await fixed.isHidden());
  await mode.selectOption('fixed');
  assert.equal(await fixed.inputValue(),'1000');
  assert.match(await page.locator('#stakeWarning').innerText(),/cannot fit two fixed stakes.*50.0%.*overrides/);
  assert.ok(await page.locator('[name=autoClickSmartStreakMult]').isDisabled());
  for(const selector of ['#amountFields input','#recovery input,#resetRecovery','#streak select,#streak input','[name=autoClickNumber],[name=autoClickAmountMode]']){
    const [a,b]=await page.locator(selector).evaluateAll(els=>els.map(el=>[el.getBoundingClientRect().top,el.offsetHeight]));
    assert.deepEqual(a,b);
  }
  await fixed.fill('1200');
  await page.locator('[type=submit]').click();
  assert.match(await page.locator('#err').innerText(),/cannot exceed/);
  await fixed.fill('250');
  await page.locator('[type=submit]').click();
  const saved=await page.evaluate(()=>window.saved);
  assert.equal(saved.autoClickAmountMode,'fixed');
  assert.equal(saved.autoClickFixedAmount,250);
  assert.equal(saved.autoClickNumber,'prediction');
  await mode.selectOption('auto');
  await page.locator('[type=submit]').click();
  assert.equal(await page.evaluate(()=>window.saved.autoClickFixedAmount),null);
  assert.equal(await page.evaluate(()=>window.saved.autoClickAmountMode),'auto');
});

test('decision model persists, needs a fee and cannot silently enable unavailable JEV',async t=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:560,height:740}});
  await page.addInitScript(()=>{
    window.desktop={monitorInit:async()=>({autoClick:true,autoClickAmount:1000,budget:5000,lossLimit:2000,
      splitSupported:!location.search,jevLiveSupported:!location.search,jevModelSettings:true,...JSON.parse(localStorage.getItem('prefs')||'{}')}),
      monitorSave:async data=>{localStorage.setItem('prefs',JSON.stringify(data));return {ok:true}}};
  });
  const url=pathToFileURL(require.resolve('../desktop/monitor.html')).href;
  await page.goto(url);
  const model=page.locator('[name=autoClickModel]'),save=page.locator('[type=submit]');
  assert.equal(await model.inputValue(),'standard');
  await model.selectOption('jev');await save.click();
  assert.match(await page.locator('#err').innerText(),/fee/);
  await page.locator('[name=feeChoice]').selectOption('none');await save.click();
  await page.reload();assert.equal(await model.inputValue(),'jev');
  await model.selectOption('split');await save.click();await page.reload();assert.equal(await model.inputValue(),'split');
  await page.goto(url+'?off');
  assert.ok(await model.locator('[value=split]').evaluate(option=>option.disabled));
  assert.ok(await model.locator('[value=jev]').evaluate(option=>option.disabled));
  await model.selectOption('standard');await save.click();
  assert.equal(await page.evaluate(()=>JSON.parse(localStorage.prefs).autoClickModel),'standard');
});

test('desktop session uses saved model and requires independent JEV confirmation',async()=>{
  const source=require('node:fs').readFileSync(require.resolve('../desktop/main.js'),'utf8');
  const body=source.slice(source.indexOf("ipcMain.handle('session:submit'")).split('\n});')[0]+'\n});';
  for(const [autoClickModel,response] of [['standard',1],['jev',0],['jev',1],['split',0],['split',1]]){
    let submit,dialog,order;
    const settings={autoClick:true,autoClickModel,autoClickNumber:'auto',autoClickAmount:1000,historyCommissionPct:0};
    require('node:vm').runInNewContext(body,{
      ipcMain:{handle:(_,fn)=>submit=fn},lastState:null,backendAttribution:false,backendSessions:true,
      sessionTyped:5000,backendSessionLimits:async()=>({}),pendingRemoteStart:null,sessionWin:null,
      win:{},localMonitor:null,randomUUID:()=> 'test',setRemoteSession(){},syncLocalSession:async()=>{},
      dialog:{showMessageBox:async(_,options)=>{dialog=options;return {response};}},
      backendRequest:async(path,data)=>{
        if(path==='/v1/settings')return {settings,jevLiveSupported:true,negativeSplitSupported:true,splitSupported:true};
        order={path,data};return {session:{}};
      }
    });
    const result=await submit(null,{});
    assert.equal(result.ok,response===1,result.error);
    if(autoClickModel==='standard'){
      assert.equal(order.path,'/v1/session/start');
      assert.equal(order.data.confirmJev,undefined);
      assert.ok(dialog.buttons.every(b=>!b.includes('JEV')));
    }else{
      assert.equal(dialog.defaultId,0);
      assert.equal(dialog.buttons[1],'Place real bets');
      if(response===0)assert.equal(order,undefined);
      else {
        assert.equal(order.path,'/v1/session/start-positions');
        assert.equal(order.data.positions,autoClickModel);
        if(autoClickModel==='split')assert.ok(dialog.detail.includes("negative estimated return")&&order.data.acceptNegativeSplit===true&&order.data.confirmSplit&&order.data.splitCap===1000&&order.data.splitProtocol===1);
        else assert.equal(order.data.confirmJev,true);
      }
    }
  }
});
