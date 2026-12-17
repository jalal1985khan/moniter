'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {pathToFileURL}=require('node:url');
const {chromium}=require('playwright-core');
const {createMonitor}=require('../server');
const game=require('../lib/game');

test('capture scores the prior Auto pick once and excludes batches and gaps',async t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'forecast-test-'));
  const strip=[10,10,8,10,10,10,11,9,10,8];
  const history=[...Array(40).fill(10),...strip];
  fs.writeFileSync(path.join(dataDir,'rounds.ndjson'),history.map((n,t)=>JSON.stringify({n,t})).join('\n')+'\n');
  fs.writeFileSync(path.join(dataDir,'settings.json'),JSON.stringify({newestSide:'right'}));
  const m=createMonitor({dataDir,port:0,odds:game.simulate(1000)});
  t.after(async()=>{await m.close();fs.rmSync(dataDir,{recursive:true,force:true});});
  function tick(results,extra={}){
    m.onSnapshot({round:'GAME001',timer:15,results,...extra});
    return m.state().capture.liveAuto;
  }
  const first=tick(strip);
  assert.equal(first.nextPick,10);
  assert.equal(first.aN,0);
  const one=[...strip.slice(1),11];
  const miss=tick(one);
  assert.equal(miss.lastAuto,10);
  assert.equal(miss.aN,1);
  assert.equal(miss.aHits,0);
  assert.deepEqual(tick(one,{timer:14}),miss);
  const two=[...one.slice(1),10];
  assert.equal(tick(two).aHits,1);
  const batch=tick([...two.slice(2),9,11]);
  assert.equal(batch.aN,2);
  assert.equal(batch.lastAuto,null);
  const gap=tick([8,8,9,9,8,8,9,9,8,8]);
  assert.equal(gap.aN,2);
  assert.equal(gap.lastAuto,null);
  tick(null,{round:'GAME002',timer:undefined});
  assert.equal(m.state().capture.timer,null);
});

test('desktop overview and countdown reflect server pick, sample age and stale data', async t=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>{
    const listeners=[];
    window.desktop={onState:f=>listeners.push(f),onPreview:()=>{}};
    window.now=1700000000000;
    Date.now=()=>window.now;
    window.emit=(timer=12)=>listeners.forEach(f=>f({
      capture:{status:'live',timer,timerAt:1700000000000},
      values:[11],total:50,liveValues:1,liveBestHits:1,win:{8:.08,9:.15,10:.30,11:.47},
      liveAuto:{nextPick:10,nextMethod:'Always Player 10',lastAuto:10,aHits:1,aN:3}
    }));
  });
  const load=name=>page.goto(pathToFileURL(path.resolve(__dirname,'../desktop/'+name+'.html')).href);
  await load('overview');await page.evaluate(()=>emit());
  assert.equal(await page.locator('#lcNext').textContent(),'Player 10');
  assert.match(await page.locator('#lcLastRes').textContent(),/Miss.*P10/);
  assert.equal(await page.locator('#lcRate').textContent(),'33.3%');
  await load('live');await page.evaluate(()=>emit());
  assert.equal(await page.locator('#tDigits').textContent(),'12');
  await page.evaluate(()=>window.now+=2100);
  await page.waitForFunction(()=>document.querySelector('#tDigits').textContent==='10',null,{timeout:1500});
  await page.evaluate(()=>window.now+=900);
  await page.locator('#timer').waitFor({state:'hidden',timeout:1500});
  assert.deepEqual(errors,[]);
});

test('desktop preserves original scan time and coalesces delayed updates without crossing captures',async()=>{
  const vm=require('node:vm');
  const source=fs.readFileSync(require.resolve('../desktop/main.js'),'utf8');
  const calls=[],resolvers=[];
  const ctx={
    backendAttribution:true,backendSessions:true,syncState:{},backendCaptureId:'capture1',
    observationInFlight:false,queuedReading:null,nextObservationAt:0,observationIssue:'',
    game:null,remoteSession:null,sendSidebar(){},sendNative(){},captureDeviceId:()=> 'device1',
    backendRequest(url,body){calls.push(body);return new Promise(resolve=>resolvers.push(resolve));}
  };
  vm.runInNewContext(source.slice(source.indexOf('async function reportBrowserObservation'),source.indexOf('function setRemoteSession')),ctx);
  const start=Date.now()-1200;
  const report=(timer,offset)=>ctx.reportBrowserObservation({round:'GAME001',timer},null,start+offset);
  const pending=report(15,0);
  await report(14,400);await report(13,800);
  assert.equal(calls.length,1);
  resolvers.shift()({accepted:true});await pending;
  assert.deepEqual(calls.map(c=>[c.snapshot.timer,c.observedAt]),[[15,start],[13,start+800]]);
  await report(12,1000);
  ctx.backendCaptureId='capture2';
  resolvers.shift()({accepted:true});await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.length,2);
  assert.equal(ctx.observationInFlight,false);
});
