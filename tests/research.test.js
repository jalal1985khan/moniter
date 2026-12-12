const test=require('node:test');
const assert=require('node:assert/strict');
const {deal,random}=require('../backend/simulation/card-engine');
const {simulate}=require('../backend/simulation/monte-carlo');
const {backtest}=require('../backend/simulation/backtest');
const {bankroll}=require('../backend/simulation/bankroll');
const {randomness}=require('../backend/intelligence/randomness');
const {calibration}=require('../backend/intelligence/calibration');
const {interval}=require('../backend/intelligence/confidence');
const {rolling}=require('../backend/intelligence/statistics');
function fixture(n) {
  return Array.from({length:n},(_,i)=>({n:8+i%4,t:i*10,quote:{round:'R'+i,t:i*10-1,back:{8:12,9:6,10:3,11:2}}}));
}
test('unique physical cards, tie redraws and convergence to exact odds',()=>{
  const rand=random(84);
  let ties=0;
  for(let i=0;i<200;i++){
    const {hands,totals,winner}=deal(rand);
    const cards=Object.values(hands).flat();
    if(cards.length>4) ties++;
    assert.equal(new Set(cards.map(c=>c.rank+c.suit)).size,cards.length);
    assert.equal(totals[winner],Math.max(...Object.values(totals)));
  }
  assert.ok(ties);
  const result=simulate(30000,42);
  assert.deepEqual(result,simulate(30000,42));
  for(const n in result.exact) assert.ok(Math.abs(result.probabilities[n]-result.exact[n])<0.012);
});
test('randomness respects gaps and exposes deterministic dependencies',()=>{
  const rows=fixture(200);
  assert.equal(randomness(rows).flags.transition,true);
  assert.equal(randomness(rows.map(r=>({...r,gap:true}))).status,'insufficient');
  assert.equal(randomness(rows.map(r=>({...r,n:10}))).flags.frequency,true);
  assert.equal(rolling(rows)[0].observed,10);
  assert.ok(Math.abs(interval(5,10)[0]-0.23659)<0.001);
  assert.equal(interval(0,0),null);
});
test('calibration and bankroll account for commission, drawdown and ruin',()=>{
  const item={pick:10,winner:10,price:3,probabilities:{8:0,9:0,10:0.75,11:0.25}};
  assert.equal(calibration([item]).brier,0.125);
  const loss={...item,winner:11};
  assert.equal(bankroll([loss,item],5,1).played,1);
  assert.equal(bankroll([item,loss],10,2).maxDrawdown,1);
  assert.equal(bankroll([item,loss],10,2).balance,2.8);
});
test('walk-forward comparison is unchanged by holdout outcomes, one price gate for all agents',()=>{
  const rows=fixture(100);
  rows[90].quote.back[8]=null;
  const report=backtest(rows,2);
  assert.equal(report.split,80);
  assert.equal(Object.keys(report.agents).length,9);
  for(const a of Object.values(report.agents)) {
    assert.equal(a.holdout.quoted,19);
    assert.equal(a.walkForward.n,60);
    assert.equal(a.folds.length,4);
    assert.ok(Number.isFinite(a.accuracyRange));
  }
  const changed=backtest(rows.map((r,i)=>i>=80?{...r,n:11}:r),2);
  for(const name in report.agents) assert.deepEqual(report.agents[name].walkForward,changed.agents[name].walkForward);
  assert.equal(changed.agents.P11.holdout.accuracy,1);
  assert.equal(report.agents.previous.holdout.hits,0);
});

test('a spurious development advantage reverses on unseen outcomes',()=>{
  const rows=fixture(100).map((row,i)=>({...row,n:i<80?10:11}));
  const {agents}=backtest(rows,0);
  assert.equal(agents.frequency.validation.patternFailed,true);
  assert.equal(agents.frequency.holdout.hits,0);
  assert.equal(agents.probability.holdout.hits,20);
  assert.equal(agents.historical.holdout.hits,0);
});
