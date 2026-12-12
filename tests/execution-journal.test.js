const test=require('node:test');
const assert=require('node:assert/strict');
const {journal,classify}=require('../lib/execution-journal');
test('interrupted telemetry retries after restart without a new submission',async()=>{
  let disk;
  const save=data=>{disk=structuredClone(data);};
  const state={pending:[]};
  const j=journal(state,save,async()=>{throw Error('offline');});
  j.begin({round:'R1234',deviceId:'one',sessionId:'s',observedAt:Date.now()});
  j.submitted(); save(state);
  const reports=[];
  const restored=structuredClone(disk);
  journal(restored,save,async item=>{reports.push(item);return {ok:true};}).recover();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(reports.length,1);
  assert.equal(reports[0].status,'interrupted');
  assert.deepEqual(disk.reports,[]);
  const offline=journal(restored,save,async()=>{throw Error('offline');});
  offline.begin({round:'R2345',observedAt:Date.now()});
  offline.finish('expired');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(disk.reports[0].status,'expired');
  assert.equal(classify({ok:true,verified:true}),'verified');
  assert.equal(classify({attempted:true,error:'timeout'}),'uncertain');
  assert.equal(classify({skipped:true,error:'Clock cutoff'}),'cutoff');
});

test('restart recovers an armed remote session and pending receipt without placing again',async t=>{
  const fs=require('node:fs'), path=require('node:path');
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'v32-recover-'));
  const settings={autoClick:true,autoClickNumber:'11',autoClickAmount:25,autoClickPauseAfterLoss:true};
  const receipt={marketRound:'OLD01',observedAt:1000,number:11,side:'back',amount:25};
  const execution={round:'OLD01',deviceId:'device',sessionId:'session',receivedAt:1100,submittedAt:1200,observedAt:1000};
  for(const [name,data] of Object.entries({settings,session:{settings,startedAt:100,active:true,remoteId:'session',
    startBalance:500,balance:500},'bet-tracking':{pending:[receipt],execution,submitting:false}}))
    fs.writeFileSync(path.join(dir,name+'.json'),JSON.stringify(data));
  const requests=[],telemetry=[];
  const monitor=require('../server').createMonitor({dataDir:dir,embedded:{page:()=>({}),close(){}},
    backendExecution:async e=>{telemetry.push(e);return {ok:true};},
    backendPlay:async request=>{requests.push(request);return {shouldBet:false,settledRound:'OLD01',reason:'Closed'};}});
  t.after(async()=>{await monitor.close();fs.rmSync(dir,{recursive:true,force:true});});
  for(const round of ['NEXT1','NEXT2']) {
    monitor.onSnapshot({round,results:[11,10,9,8,11],timer:0,balance:500});
    await monitor.playObservation({sessionId:'session',observedAt:Date.now(),round});
  }
  assert.equal(telemetry[0].status,'verified');
  assert.equal(requests[0].sessionArmed,true);
  assert.deepEqual(requests[0].receipt,receipt);
  assert.equal(requests[1].receipt,undefined);
  assert.equal(monitor.state().autoClick.lastConfirmedBet,null);
});
