const {chromium}=require('playwright-core'),fs=require('fs'),path=require('path'),assert=require('node:assert/strict');
const game=require('../../lib/game');
const calc=require('../../backend/analytics').analyzeRounds([8,9,10,11],game.exact().win,null,[],true);
calc.win=game.exact().win;calc.review=game.reviewQuotedRounds([],null,0,calc.win);
(async()=>{
 const browser=await chromium.launch({channel:'chrome',headless:true});
 try{
 const p=await browser.newPage({viewport:{width:360,height:740},isMobile:true,hasTouch:true});
 p.setDefaultTimeout(3000);
 const errors=[];
 p.on('pageerror',e=>{errors.push(e.message);console.log(e.stack?.slice(0,280))});
 p.on('dialog',d=>d.accept());
 await p.route('**/*',r=>{
   const url=new URL(r.request().url());
   if(url.hostname!=='monitor.invalid')return r.abort();
   for(const dir of ['src/main/assets','build/generated/screens']){
     const file=path.join(__dirname,'../app',dir,url.pathname);
     if(fs.existsSync(file))return r.fulfill({path:file});
   }
   return r.abort();
 });
 await p.addInitScript(c=>{
   // The fixture drives account and game changes explicitly. A background read
   // of the empty mock session would disarm the simulated session mid-test.
   const schedule=window.setInterval.bind(window);
   window.setInterval=(fn,ms,...args)=>window===top&&[1100,2000,12000].includes(ms)
     ? 0 : schedule(fn,ms,...args);
   window.writes=[];
   const settings={budget:10000,lossLimit:500,profitTarget:1000,timeLimitMin:60,autoClickNumber:'auto',autoClick:true,autoClickAmount:500,historyCommissionPct:0};
   window.data={settings:{settings,riskControlsSupported:true,recoveryControls:true,pairedLaySupported:true,splitSupported:true,jevLiveSupported:true,jevModelSettings:true},session:{session:null},
    'session/history':{sessions:[]},rounds:{total:1,items:[{payload:{n:11,t:123456789}}]},'history/analytics':c,
    'auto-click/lifecycle':{claims:[{round:'123456',number:11,status:'review'}]},'history/strategy-review':c.review};
   window.Mobile={resize:n=>window.heightRequest=n,journal:()=>'{}',save:()=>true,deviceId:()=>'mobile',desktopId:()=>'desktop',call(id,path,body){
     if(path==="@show")window.gameShown=true; if(path==="@hide")window.gameShown=false; if(body)writes.push([path,body]);
     const value=data[path.split('?')[0]]||{};
     setTimeout(()=>reply(id,'',structuredClone(value)),2);
   }};
 },calc);
 await p.goto('https://monitor.invalid/index.html');
 await p.waitForFunction(()=>document.getElementById('notice').hidden);
 const f=p.frameLocator('iframe');
 async function check(page){
   await p.waitForFunction(key=>document.querySelector('iframe').contentWindow.location.pathname==='/'+key+'.html',page);
   await p.waitForTimeout(130);
   const layout=await f.locator('body').evaluate(el=>[el.scrollWidth,el.innerText.trim().slice(0,45)]);
   console.log(page,layout);assert(layout[1]);assert(layout[0]<=360);
 }
 await check('overview');
 await p.evaluate(()=>{
   desktopReading={round:'fixture',at:Date.now(),timer:20};
   claims.push({round:'fixture',basket:{legs:[
    {number:11,side:'back',amount:1000,price:2.1},{number:8,side:'lay',amount:200,price:3.5},
    {number:9,side:'lay',amount:300,price:4}]},execution:{legs:['verified','verified','uncertain']}});
   emit();
 });
 const lines=await f.locator('#roundBets').innerText();
 assert.match(lines,/Back · P11 — ₹1,000/);assert.match(lines,/Lay · P8 — ₹200/);
 assert.match(lines,/Liability ₹500/);assert(!lines.includes('P9'));
 assert.match(await f.locator('#gameClock').innerText(),/^(19|20)s$/);
 await p.evaluate(()=>{desktopReading.at-=6000;emit()});
 assert.equal(await f.locator('#gameClock').innerText(),'—');
 await p.evaluate(()=>{desktopReading={round:'other',at:Date.now(),timer:0};emit()});
 assert.equal(await f.locator('#gameClock').innerText(),'Closed');
 assert.match(await f.locator('#roundBets').innerText(),/No verified/);
 for(const key of ['live','practice','predictions','charts','odds','history']){
   await p.locator('[data-page="'+key+'"]').click();
   if(key!=='live')await check(key);
   else{
     assert(await p.locator('#ready').isVisible());
     assert(!await p.locator('#arm').isVisible());
     assert.equal(await p.evaluate(()=>gameShown),false);
     await p.locator('play-activity summary').first().click();
     assert(await p.locator('play-activity section').first().isVisible());
     assert(await p.evaluate(()=>document.querySelector('play-activity').getBoundingClientRect().bottom<=innerHeight));
     await p.locator('play-activity summary').first().click();
   }
 }
 await p.locator('[data-page="overview"]').click();await check('overview');
 await p.evaluate(()=>{
   state.session={id:'demo',startBalance:102995,balance:102795,startedAt:Date.now()-840000,status:{net:-200},
    limits:{budget:100000,lossLimit:5000,profitTarget:40000,timeLimitMin:0,riskControls:{afterSettlement:true,target2x:true}}};
   state.sessionRounds=11;
   updateReceipts({claims:[],events:[{execute:true,at:Date.now(),reason:'Paused after loss. Prediction hits: 0/1.'}]});
   emit();
 });
 if(process.env.OVERVIEW_PREVIEW){
   await p.setViewportSize({width:360,height:1250});
   await f.locator('#sessionOverview').screenshot({path:process.env.OVERVIEW_PREVIEW});
   await p.setViewportSize({width:360,height:740});
 }
 const summary=await f.locator('#sessionOverview').innerText();
 for(const expected of ['−₹200.00','₹200.00 of ₹5,000.00','₹0.00 of ₹40,000.00','14 min','₹1,02,995.00','₹1,02,795.00','After settlement','₹1,00,000.00','Prediction hits: 0/1.'])assert(summary.includes(expected),summary);
 assert.equal(await f.locator('#sessionMeters progress').first().evaluate(e=>e.value),0.04);
 await f.locator('#eventsLog summary').click();
 await p.evaluate(()=>emit());
 assert(await f.locator('#logItems').isVisible());
 assert(await f.locator('#sessionOverview').evaluate(e=>e.scrollWidth<=e.clientWidth));
 await f.locator('#editOverview').click();await check('monitor');
 await p.evaluate(()=>{state.session=null;updateReceipts(data['auto-click/lifecycle']);emit()});
 await p.locator('[data-page="live"]').click();
 await p.locator('play-activity summary').first().click();
 assert(await p.evaluate(()=>document.querySelector('play-activity').getBoundingClientRect().bottom<=innerHeight));
 await p.click('#controls');await check('sidebar');
 assert(await f.locator('#reviewBet').isVisible());
 await f.locator('#startBal').fill('5000');await f.locator('#startSession').click();await check('session');
 assert.equal(await f.locator('#positionMode option').count(),6);
 assert.equal(await f.locator('#positionMode option[value=jev]').count(),0);
 await p.evaluate(()=>{data.settings.settings.autoClickModel='split';navigate('sidebar')});
 await check('sidebar');
 await f.locator('#startBal').fill('5000');await f.locator('#startSession').click();await check('session');
 assert.equal(await f.locator('#positionMode').inputValue(),'split');
 assert(await f.locator('#positionMode').isDisabled());
 await p.evaluate(()=>{data.settings.settings.autoClickModel='jev';navigate('sidebar')});
 await check('sidebar');
 await f.locator('#startBal').fill('5000');await f.locator('#startSession').click();await check('session');
 assert.equal(await f.locator('#positionMode').inputValue(),'jev');
 assert(await f.locator('#positionMode').isDisabled());
 await p.click('#settings');await check('monitor');
 assert.equal(await f.locator('[name=budget]').inputValue(),'10000');
 await p.evaluate(()=>data.settings.settings.budget=12000);
 await f.locator('[type=submit]').click();
 await f.locator('#err').filter({hasText:'Settings changed'}).waitFor();
 assert.deepEqual(await p.evaluate(()=>writes),[]);
 await p.click('#settings');await p.waitForTimeout(250);
 await f.locator('[type=submit]').click();await check('sidebar');
 assert.deepEqual(await p.evaluate(()=>writes.map(x=>x[0])),['settings']);
 await p.evaluate(async()=>{
   const assert=(ok,msg)=>{if(!ok)throw Error(msg)};
   captureId='capture1';navigate('live');assert(heightRequest>214&&gameShown,'Live panel size');owned='session1';sessionCanArm=true;
   state.session={id:owned};claims=[];state.capture={status:'live',round:'123456',canExecute:true};emit();
   $('arm').click();
   const observedAt=Date.now();
   const snapshot={round:'123456',balance:5000};
   data['auto-click/decision']={shouldBet:false,reason:'Clock closed'};
   await decide(snapshot,observedAt);
   assert(!writes.some(([k])=>k==='@play'),'Skip submitted an order');
   data['auto-click/decision']={shouldBet:true,claimed:true,round:snapshot.round,observedAt,sessionId:owned,expiresAt:observedAt+3000,cutoff:5,number:11,side:'back',amount:100,minimumOdds:2};
   data['@receipt']={verified:1,finished:true,submittedAt:observedAt+20};
   await decide(snapshot,observedAt);
   assert(journal.pending?.marketRound===snapshot.round,'Missing pending receipt');
   await decide(snapshot,observedAt);
   assert(writes.filter(([k])=>k==='@play').length===1,'Duplicate play');
   snapshot.round='654321';
   data['auto-click/decision']={...data['auto-click/decision'],round:snapshot.round,settledRound:'123456'};
   data['@receipt']={verified:0,finished:true,submittedAt:Date.now()+30};
   await decide(snapshot,observedAt);
   assert(journal.hold?.marketRound===snapshot.round&&!armed,'Missing hold');
   assert(!writes.some(([k])=>k==='auto-click/review'),'Unexpected review');
 });
 assert.deepEqual(errors,[]);
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
