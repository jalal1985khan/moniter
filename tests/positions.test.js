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

function independent() {
  const x=input();
  x.session.limits.positions='independent';
  x.settings.historyCommissionPct=2;
  x.settings.autoClickAmount=1000;
  x.rounds=Array.from({length:300},(_,i)=>({round:'R'+i,n:11,t:x.now-1000+i}));
  return x;
}
test('independent Lay and Back use separate prices, one cap and verified receipts',async()=>{
  const x=independent(),log=[];
  x.trace=l=>log.push(l);
  const d=decidePlay(x);
  assert.equal(d.round,'COMBO1');
  assert.ok(d.expiresAt>x.now);
  assert.deepEqual(d.basket.legs.map(l=>[l.side,l.number]),[['back',11],['lay',10]]);
  assert.ok(d.basket.reserve<=1000);
  assert.equal(log.filter(l=>l.startsWith('Independent ·')).length,4);
  const filled=await executeBasket(d.basket,async leg=>({ok:true,verified:true,player:leg.number,
    amount:leg.amount,detail:{odds:leg.price},receipt:{via:'receipt table'}}),()=>{});
  assert.equal(filled.matched.length,2);
  x.settings.autoClickAmount=349;
  assert.match(decidePlay(x).reason,/₹100 per bet/);
});
test('independent Lay works when streak waits or the manual Back fails the price test',()=>{
  const x=independent();
  x.rounds.at(-2).n=9;
  x.settings.autoClickSmartStreak=true;
  const d=decidePlay(x);
  assert.deepEqual(d.basket.legs.map(l=>l.side),['lay']);
  x.settings.autoClickSmartStreak=false;
  x.settings.autoClickNumber='10';
  const lay=decidePlay(x);
  assert.deepEqual(lay.basket.legs.map(l=>[l.side,l.number]),[['lay',10]]);
  for(const pick of ['prediction','auto']) {
    x.settings.autoClickNumber=pick;
    assert.ok(decidePlay(x).basket.legs.some(l=>l.side==='lay'));
  }
  delete x.session.limits.positions;
  x.settings.autoClickNumber='10';
  assert.equal(decidePlay(x).side,'back');
});
test('independent Lay requires positive return even after a Back rejection',()=>{
  const x=independent();
  x.observation.snapshot.odds={...odds,lay:{8:90,9:90,10:90,11:90}};
  assert.deepEqual(decidePlay(x).basket.legs.map(l=>l.side),['back']);
  x.settings.autoClickNumber='10';
  assert.match(decidePlay(x).reason,/No eligible/);
});
test('independent Lay respects protocol, session, receipt, timing, history and market gates',()=>{
  for(const change of [
    x=>x.request.positionProtocol=0,x=>x.request.receiptHold=true,x=>x.request.pendingBet=true,
    x=>x.settings.autoClick=false,x=>x.settings.historyCommissionPct=null,
    x=>x.observation.snapshot.timer=5,x=>x.observation.snapshot.marketClosed=true,
    x=>x.observation.snapshot.disconnected=true,x=>x.observation.snapshot.odds={back:odds.back},
    x=>x.session.balance=3000,x=>x.limits.lossLimit=120,
    x=>x.rounds.forEach(r=>r.round='duplicate'),x=>x.rounds.forEach(r=>r.gap=true),
    x=>{x.settings.autoClickPauseAfterLoss=true;x.request.waitingForPrediction=true;}
  ]) {
    const x=independent(); change(x);
    const d=decidePlay(x);
    assert.equal(d.shouldBet,false,String(change));
    assert.ok(d.reason);
  }
});

test('fixed combinations reserve each exact stake and skip the whole round if too large',()=>{
  const x=independent();
  Object.assign(x.settings,{autoClickAmountMode:'fixed',autoClickFixedAmount:200,autoClickAmount:700});
  const d=decidePlay(x);
  assert.deepEqual(d.basket.legs.map(l=>l.amount),[200,200]);
  assert.equal(d.basket.reserve,700);
  x.settings.autoClickAmount=699;
  assert.match(decidePlay(x).reason,/Fixed stake/);
  x.settings.autoClickFixedAmount=99;
  assert.match(decidePlay(x).reason,/at least ₹100/);
});

function paired(mode,cap=1000) {
  const x=independent();
  x.session.limits.positions=mode;
  x.settings.autoClickAmount=cap;
  x.settings.autoClickAmountMode='fixed';
  x.settings.autoClickFixedAmount=100;
  x.limits={budget:4000,lossLimit:3000};
  x.observation.snapshot.odds={back:odds.back,lay:{8:13.7,9:6.45,10:3.45,11:2.18}};
  return x;
}
test('paired modes rank other players and include only positions that fit the cap',()=>{
  for(const [mode,cap,numbers,reserve] of [
    ['medium',1000,[11,10],345],['aggressive',1000,[11,10,9],890],
    ['attack',1000,[11,10,9],890],['attack',2160,[11,10,9,8],2160],
    ['attack',344,[11],100],['attack',345,[11,10],345]
  ]) {
    const x=paired(mode,cap),lines=[];
    x.trace=l=>lines.push(l);
    const d=decidePlay(x);
    assert.ok(d.shouldBet,d.reason);
    assert.deepEqual(d.basket.legs.map(l=>l.number),numbers);
    assert.equal(d.basket.reserve,reserve);
    assert.equal(d.basket.legs[0].side,'back');
    assert.ok(d.basket.legs.slice(1).every(l=>l.side==='lay'&&l.amount===100));
    assert.equal(lines.filter(l=>l.startsWith('Lay P')).length,3);
    if(cap===1000 && mode==='attack') assert.match(lines.join(' '),/exceeds round cap/);
  }
});
test('paired strategy follows a new Back target and never forces a Lay after a loss',()=>{
  const x=paired('attack');
  x.settings.autoClickNumber='10';
  x.rounds.forEach(r=>r.n=10);
  const d=decidePlay(x);
  assert.deepEqual(d.basket.legs.map(l=>l.number),[10,11,9]);
  assert.equal(d.basket.reserve,763);
  x.rounds=x.rounds.slice(0,99);
  assert.equal(decidePlay(x).basket.legs.length,1);
  x.rounds=Array.from({length:300},(_,i)=>({n:[8,9,10,11][i%4],round:'M'+i}));
  x.settings.historyCommissionPct=100;
  assert.equal(decidePlay(x).basket.legs.length,1);
});
test('paired Auto works with Smart Streak and respects clock, holds, limits and strategy waits',()=>{
  const x=paired('attack');
  x.settings.autoClickAmountMode='auto';
  x.settings.autoClickSmartStreak=true;
  x.rounds.at(-2).n=10;
  x.settings.autoClickSmartStreakTrigger=2;
  const d=decidePlay(x);
  assert.ok(d.shouldBet,d.reason);
  assert.equal(d.basket.target,11);
  assert.ok(d.basket.reserve<=1000);
  x.settings.autoClickSmartStreakTrigger=3;
  assert.equal(decidePlay(x).shouldBet,false);
  for(const change of [y=>y.request.receiptHold=true,y=>y.request.positionProtocol=0,
    y=>y.observation.snapshot.timer=5,y=>y.observation.snapshot.marketClosed=true,
    y=>y.limits.lossLimit=500,y=>y.settings.historyCommissionPct=null,
    y=>y.observation.snapshot.odds={back:odds.back},
    y=>{y.settings.autoClickPauseAfterLoss=true;y.request.waitingForPrediction=true;}]) {
    const y=paired('attack'); change(y);
    assert.equal(decidePlay(y).shouldBet,false,String(change));
  }
});

test('live JEV requires explicit consent and honors shared execution gates',()=>{
  function ready(){
    const x=input();
    x.jevLiveEnabled=true;
    x.session.limits={positions:'jev',confirmJev:true};
    x.request.sessionArmed=true;
    Object.assign(x.settings,{autoClickNumber:'auto',historyCommissionPct:2});
    x.observation.snapshot.odds={...odds,back:{...odds.back,11:3}};
    return x;
  }
  const x=ready();
  const d=decidePlay(x);
  assert.equal(d.mode,'positions',d.reason);
  assert.equal(d.expiresAt,x.now+2999);
  assert.equal(d.basket.fee,2);
  assert.ok(d.basket.legs.every(l=>l.amount===100));
  assert.ok(d.basket.reserve<=x.settings.autoClickAmount);
  Object.assign(x.settings,{autoClickAmountMode:'fixed',autoClickFixedAmount:200});
  assert.ok(decidePlay(x).basket.legs.every(l=>l.amount===200));
  for(const change of [
    x=>delete x.jevLiveEnabled,x=>delete x.session.limits.confirmJev,x=>delete x.request.sessionArmed,
    x=>delete x.request.positionProtocol,x=>delete x.request.execute,x=>delete x.settings.historyCommissionPct,
    x=>x.settings.autoClickSmartStreak=true,x=>x.settings.autoClick=false,x=>x.request.receiptHold=true,
    x=>x.now+=3000,x=>x.limits.lossLimit=90,x=>x.observation.snapshot.timer=5,
    x=>x.observation.snapshot.marketClosed=true,x=>delete x.observation.snapshot.odds.lay,
    x=>x.observation.snapshot.odds={back:{8:1.1,9:1.1,10:1.1,11:1.1},lay:{8:99,9:99,10:99,11:99}}
  ]){
    const y=ready();change(y);
    const result=decidePlay(y);
    assert.ok(result.shouldBet===false && result.reason && !result.basket,String(change));
  }
});

function splitInput(count=4,cap=1000){
  const x=input();
  x.session.limits={positions:'split',confirmSplit:true,splitCap:cap};
  Object.assign(x.request,{sessionArmed:true,splitProtocol:1});
  Object.assign(x.settings,{autoClickNumber:'auto',autoClickAmountMode:'auto',autoClickAmount:cap,historyCommissionPct:2,autoClickModel:'split'});
  x.rounds=[{round:'prior',n:11,t:x.now-1234}];
  x.observation.snapshot.odds={back:{8:count===4?30:3,9:count>=3?14:3,10:4,11:3}};
  return x;
}
test('probability split compares 2–4 Back groups with one confirmed maximum',async()=>{
  for(const count of [2,3,4]){
    const d=decidePlay(splitInput(count));
    assert.ok(d.shouldBet,d.reason);
    const b=d.basket;
    assert.deepEqual(b.legs.map(l=>l.number),[11,10,9,8].slice(0,count));
    assert.equal(b.legs.reduce((s,l)=>s+l.amount,0),1000);
    assert.ok(b.legs.every((l,i)=>l.side==='back'&&l.amount>=100&&(!i||l.amount<b.legs[i-1].amount)));
    const receipt=l=>({ok:true,verified:true,receipt:{via:'receipt table'},detail:{odds:l.price},player:l.number,amount:l.amount});
    assert.ok((await executeBasket(b,receipt,()=>{})).ok);
    let calls=0;
    const partial=await executeBasket(b,l=>++calls===1?receipt(l):{ok:false},()=>{});
    assert.ok(partial.unconfirmed&&calls===2&&partial.matched.length===1);
    await assert.rejects(executeBasket({...b,reserve:999},receipt,()=>{}),/Invalid/);
    await assert.rejects(executeBasket({...b,legs:[b.legs[0],b.legs[0]]},receipt,()=>{}),/Invalid/);
  }
  for(const cap of [200,299,300,399,401,999]){
    const d=decidePlay(splitInput(4,cap));
    assert.ok(d.shouldBet,d.reason);
    assert.ok(d.basket.legs.every(l=>l.amount>=100));
    assert.equal(d.basket.legs.reduce((s,l)=>s+l.amount,0),cap);
  }
});
test('split skips incompatible sessions, negative estimates, stale history and risk failures',()=>{
  for(const change of [x=>delete x.request.splitProtocol,x=>delete x.request.sessionArmed,x=>delete x.session.limits.confirmSplit,
    x=>x.settings.autoClickAmount=500,x=>x.settings.historyCommissionPct=null,x=>x.settings.autoClickAmountMode='fixed',
    x=>x.settings.autoClickSmartStreak=true,x=>x.settings.autoClickNumber='11',x=>x.rounds=[],
    x=>x.rounds[0].t=x.now+1,x=>x.rounds[0].round='COMBO1',x=>x.observation.snapshot.timer=0,
    x=>x.limits.lossLimit=5,x=>x.observation.snapshot.odds.back={8:2,9:2,10:2,11:2}]){
    const x=splitInput(2); change(x);
    const d=decidePlay(x);
    assert.ok(d.shouldBet===false&&d.reason&&!d.basket,String(change));
  }
});
test('split follows changed historical ranks and settles the combined result',()=>{
  const x=splitInput();
  x.rounds=Array.from({length:80},(_,i)=>({round:'r'+i,n:8,t:x.now-5000+i}));
  const d=decidePlay(x);
  assert.ok(d.shouldBet,d.reason);
  assert.equal(d.basket.target,8);
  const pending={...d.basket.legs[0],basket:d.basket,marketRound:d.round,observedAt:d.observedAt};
  for(const n of [8,9,10,11]){
    const settled=reconcile(pending,[{t:x.now,n,quote:{round:d.round}}],x.now);
    assert.equal(settled.net,d.basket.net[n]);
    assert.equal(settled.lost,d.basket.net[n]<0);
  }
  x.rounds=[...x.rounds,...x.rounds,{round:'gap',gap:true,n:8,t:x.now-500}];
  assert.match(decidePlay(x).reason,/waiting for attributed/);
});

test('only explicitly confirmed split sessions can select the highest negative return',()=>{
  const x=splitInput();
  x.observation.snapshot.odds.back={8:2,9:2,10:2,11:2};
  x.request.acceptNegativeSplit=true;
  assert.equal(decidePlay(x).shouldBet,false);
  x.session.limits.acceptNegativeSplit=true;
  const d=decidePlay(x);
  assert.ok(d.shouldBet&&d.basket.ev<0,d.reason);
  assert.equal(d.basket.legs.length,2);
  assert.equal(d.basket.reserve,1000);
  assert.match(d.reason,/estimated net ₹-/);
  x.limits.lossLimit=10;
  assert.equal(decidePlay(x).shouldBet,false);
  x.limits.lossLimit=1950;
  x.observation.snapshot.timer=0;
  assert.equal(decidePlay(x).shouldBet,false);
});
