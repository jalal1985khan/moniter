'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {planPositions,historyPlan,returnsFor}=require('../backend/positions');
const {comparePositions}=require('../backend/simulation/positions');
const {decidePlay}=require('../backend/rules');
const {executeBasket}=require('../lib/position-executor');
const {reconcile}=require('../backend/diagnostics/reconciliation');
const odds={back:{8:11,9:5,10:3,11:2.08},lay:{8:12,9:6,10:3.5,11:2.18}};
const plan={back:true,lay:'others'};
function input() {
  const now=1800000000000;
  return {now,settings:{autoClick:true,autoClickNumber:'11',autoClickAmount:1950},
    limits:{budget:3000,lossLimit:1950},session:{id:'session',started_at:now-1000,start_balance:5000,balance:5000,
      limits:{positions:plan}},rounds:[],observation:{observed_at:now-1,snapshot:{
        odds,round:'COMBO1',timer:18,results:[11,9,8,11,10],balance:5000}},
    request:{round:'COMBO1',deviceId:'dev',observedAt:now-1,sessionId:'session',execute:true,positionProtocol:1}};
}
test('all four outcomes, partial-fill exposure, net commission and all subsets',()=>{
  const b=planPositions(11,plan,odds,1950);
  assert.deepEqual(b.net,{8:-1000,9:-400,10:-150,11:408});
  assert.equal(b.reserve,1950);
  assert.equal(b.worstLoss,1000);
  assert.equal(returnsFor(b.legs,5)[11],387.6);
  for(const n of [8,9,10,11]) {
    const scores=comparePositions([{n,t:1},{n,t:3,quote:{...odds,t:2,round:'ONE'}}],n,100);
    assert.equal(scores.length,15);
    assert.ok(scores.every(s=>s.net>0 && s.rounds===1 && s.exposure<=100));
    const basket=planPositions(n,plan,odds,100);
    for(let mask=1;mask<16;mask++) {
      const net=returnsFor(basket.legs.filter((_,i)=>mask&(1<<i)));
      assert.ok(Math.min(...Object.values(net))>=-100);
    }
  }
});
test('session and protocol gates fail closed, original single play stays available',()=>{
  const x=input();
  assert.equal(decidePlay(x).basket.legs.length,4);
  for(const mutate of [
    x=>delete x.request.positionProtocol,x=>x.observation.snapshot.timer=5,
    x=>x.session.balance=499,x=>x.settings.autoClickAmount=1,
    x=>x.observation.snapshot.odds={back:odds.back},
    x=>x.session.limits.positions={back:true,lay:[11]},
    x=>x.session.limits.positions={back:false,lay:[8,8]},
    x=>x.observation.snapshot.marketClosed=true,x=>x.request.receiptHold=true]) {
    const y=input();mutate(y);
    assert.equal(decidePlay(y).shouldBet,false);
    assert.ok(decidePlay(y).reason);
  }
  delete x.session.limits.positions;
  assert.equal(decidePlay(x).number,11);
});
test('history selects one, two or three Lays and skips without sufficient evidence',()=>{
  const rows=Array.from({length:200},(_,i)=>({n:11,round:'H'+i}));
  for(let k=1;k<=3;k++) {
    const prices={...odds,lay:{8:12,9:k>=2?6:100,10:k>=3?3.5:100,11:2.18}};
    const s=historyPlan(rows,prices,2);
    assert.equal(s.target,11);
    assert.equal(s.plan.lay.length,k);
    const x=input();
    x.session.limits.positions='history';
    x.rounds=rows;
    x.observation.snapshot.odds=prices;
    const d=decidePlay(x); assert.ok(d.basket,d.reason); assert.equal(d.basket.legs.length,k+1);
  }
  assert.throws(()=>historyPlan(rows.slice(0,30),odds,0),/100/);
  assert.throws(()=>historyPlan([...rows,rows[0]],odds,0),/Duplicate/);
});
test('partial execution stops on weak evidence, reconciliation uses aggregate P&L',async()=>{
  const basket=planPositions(11,plan,odds,100);
  let clicks=0;
  const result=await executeBasket(basket,async l=>({ok:true,verified:true,player:l.number,amount:l.amount,
    detail:{odds:l.price},receipt:{via:++clicks===1?'receipt table':'placed bet count'}}),()=>{});
  assert.equal(clicks,2);
  assert.equal(result.unconfirmed,true);
  assert.equal(result.matched.length,1);
  const lay=planPositions(11,{back:false,lay:[8,9]},odds,100);
  const outcome=reconcile({number:8,side:'lay',marketRound:'M',observedAt:1,basket:lay},[{n:9,t:2,quote:{round:'M'}}],3);
  assert.equal(outcome.lost,true);
});

test('calculation reports explain actual gates and leave decisions unchanged',()=>{
  const {calculations}=require('../backend/diagnostics/calculations');
  function inspect(x) {
    const report=calculations();
    const original=decidePlay(x);
    const result=decidePlay({...x,trace:report.trace});
    assert.deepEqual(result,original);
    const log=report.finish(result).join('\n');
    assert.ok(log.includes(result.reason));
    assert.doesNotMatch(log,/private-device/);
    return log;
  }
  const x=input();
  x.request.deviceId='private-device';
  x.settings.autoClickNumber='auto';
  x.session.limits.positions='history';
  x.rounds=Array.from({length:200},(_,i)=>({round:'A'+i,t:i,n:11,device_id:'private-device'}));
  const log=inspect(x);
  for(const name of ['Model P8','Model P11','Lay EV','Bias P11','Transitions','Combination sample','Reserve','Projected net'])
    assert.ok(log.includes(name),name+' missing from '+log);
  x.observation.snapshot.timer=5;
  assert.match(inspect(x),/not evaluated/);
  assert.doesNotMatch(inspect(x),/Model P11/);
  x.request.receipt={marketRound:'OLD',observedAt:1,number:9,side:'lay'};
  x.rounds=[{n:11,t:2,quote:{round:'OLD'}}];
  assert.match(inspect(x),/Recovery · round OLD · winner P11/);
});

test('combination enforces the minimum per leg and reserves every Lay liability',()=>{
  const x=input();
  x.settings.autoClickAmount=1000;
  assert.match(decidePlay(x).reason,/₹100 per bet/);
  x.session.limits.positions={back:true,lay:[10]};
  const b=decidePlay(x).basket;
  assert.deepEqual(b.legs.map(l=>l.amount),[100,100]);
  assert.equal(b.reserve,350);
  x.rounds=Array.from({length:300},(_,i)=>({round:String(i),n:11}));
  const strong=decidePlay(x).basket;
  assert.ok(strong.reserve<=1000 && strong.reserve>350);
});
