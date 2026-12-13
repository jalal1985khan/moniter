const test = require('node:test');
const assert = require('node:assert/strict');
const { decidePlay } = require('../backend/rules');
const game = require('../lib/game');

const now = 1800000000000;
function fixture() {
  return {
    now,
    settings: { autoClick: true, autoClickAmount: 25, autoClickNumber: '11' },
    limits: { budget: 300, lossLimit: 100, profitTarget: 200, timeLimitMin: 10 },
    session: { id: 'session', started_at: now - 10000, start_balance: '1000', balance: '1000' },
    rounds: [8, 9, 10, 11, 10].map((n, i) => ({ n, t: now - 5000 + i * 1000 })),
    observation: { observed_at: now - 200, snapshot: {
      round: 'TABLE1', balance: 1000, results: [8, 9, 10, 11, 10], timer: 18,
      odds: { back: { 8: 12.2, 9: 5.95, 10: 3.2, 11: 2.08 } },
    } },
    request: { deviceId: 'device', sessionId: 'session', round: 'TABLE1', observedAt: now - 200 },
  };
}

for (const [label, change, reason, stop] of [
  ['disabled', x => x.settings.autoClick = false, /disabled/],
  ['unarmed session', x => x.request.sessionArmed = false, /session start/],
  ['newer balance', x => x.session.balance_sequence = now, /balance update/],
  ['already settled', x => x.rounds.at(-1).quote = { round: 'TABLE1' }, /settled/],
  ['zero', x => x.settings.autoClickAmount = 0, /amount/],
  ['invalid amount', x => x.settings.autoClickAmount = Infinity, /amount/],
  ['ended', x => x.session.ended_at = now, /active session/, 'session'],
  ['session changed', x => x.request.sessionId = 'other', /active session/, 'session'],
  ['invalid start', x => x.session.started_at = null, /session state/],
  ['invalid limits', x => x.limits.budget = -1, /limits/],
  ['budget', (x, s) => { x.limits.lossLimit = 0; s.balance = 700; }, /budget/, 'loss'],
  ['loss', (x, s) => s.balance = 900, /loss/, 'loss'],
  ['stored loss', x => x.session.balance = '900', /loss/, 'loss'],
  ['risk', (x, s) => s.balance = 920, /risk/],
  ['profit', (x, s) => s.balance = 1200, /profit/, 'target'],
  ['double', (x, s) => s.balance = 2000, /2x/, 'target2x'],
  ['time', x => x.session.started_at = now - 600000, /time/, 'time'],
  ['hold', x => x.request.receiptHold = true, /My Bet/],
  ['pending', x => x.request.pendingBet = true, /previous/],
  ['gap', x => x.request.resultGap = true, /continuous/],
  ['missing', x => x.observation = null, /stale/],
  ['stale', x => x.observation.observed_at = now - 3000, /stale/],
  ['future', x => x.observation.observed_at = now + 1, /stale/],
  ['closed', (x, s) => s.marketClosed = true, /closed/],
  ['disconnected', (x, s) => s.disconnected = true, /disconnected/],
  ['changed', (x, s) => s.round = 'TABLE2', /changed/],
  ['missing timer', (x, s) => s.timer = null, /clock/],
  ['cutoff', (x, s) => s.timer = 5, /cutoff/],
  ['too early', (x, s) => s.timer = 26, /window/],
  ['strip', (x, s) => s.results = [], /strip/],
  ['bad odds', (x, s) => s.odds.back[11] = 1, /odds/],
  ['missing odds', (x, s) => delete s.odds, /odds/],
  ['unknown player', x => x.settings.autoClickNumber = '12', /target/],
  ['prediction without history', x => { x.settings.autoClickNumber = 'prediction'; x.rounds = []; }, /history/],
  ['streak wait', x => { x.settings.autoClickSmartStreak = true; x.rounds.pop(); }, /waiting/],
  ['streak exposure', x => { x.limits.lossLimit=20; x.settings.autoClickSmartStreak = true; x.rounds.at(-1).n = 11; }, /risk|budget/],
]) {
  test('backend skips ' + label, () => {
    const input = fixture();
    change(input, input.observation.snapshot);
    const result = decidePlay(input);
    assert.equal(result.shouldBet, false);
    assert.match(result.reason, reason);
    if (stop) assert.equal(result.stopReason, stop);
  });
}

test('deterministic fixed, prediction and streak decisions bind the session, clock and price', () => {
  const input = fixture();
  input.session.started_at = now - 599500;
  const fixed = decidePlay(input);
  assert.deepEqual(fixed, decidePlay(input));
  assert.equal(fixed.shouldBet, true);
  assert.equal(fixed.minimumOdds, 2.08);
  assert.equal(fixed.expiresAt, now + 500);
  assert.equal(fixed.round, input.request.round);
  input.settings.autoClickNumber = 'prediction';
  assert.equal(decidePlay(input).number, game.autoPrediction(input.rounds.map(r => r.n)).number);
  input.settings.autoClickSmartStreak = true;
  input.settings.autoClickSmartStreakMult = 3;
  input.rounds.at(-1).n = 11;
  const streak = decidePlay(input);
  assert.equal(streak.amount, 25);
  assert.equal(streak.number, 11);
});

test('backend matches a Lay loss to the quoted market and requires two later hits', () => {
  const x = fixture();
  x.settings.autoClickPauseAfterLoss = true;
  x.request.receipt = { number: 10, side: 'lay', marketRound: 'PREV1', observedAt: now - 1500 };
  assert.equal(decidePlay(x).reviewReceipt, true);
  x.rounds.at(-1).quote = { round: 'PREV1' };
  const settled = decidePlay(x);
  assert.equal(settled.settledRound, 'PREV1');
  assert.equal(settled.lossAt, now - 1000);
  delete x.request.receipt;
  x.request.lossAt = settled.lossAt;
  for (let i = 0; i < 2; i++) {
    assert.equal(decidePlay(x).shouldBet, false);
    x.rounds.push({ n: game.autoPrediction(x.rounds.map(r => r.n)).number, t: now - 900 + i });
  }
  assert.equal(decidePlay(x).shouldBet, true);
  assert.equal(decidePlay(x).lossAt, null);
});

test('history mode uses live side bounds and checks Lay liability', () => {
  const x = fixture();
  x.settings.autoClickNumber = 'auto';
  const odds = x.observation.snapshot.odds;
  odds.lay = { 8: 7, 9: 6.3, 10: 3.5, 11: 2.18 };
  x.settings.autoClickAmount=1000;
  x.limits.budget=1000;
  x.limits.lossLimit = 600;
  const lay = decidePlay(x);
  assert.equal(lay.side, 'lay', lay.reason);
  assert.equal(lay.maximumOdds, 7);
  assert.equal(lay.amount,100);
  x.settings.autoClickAmount=599;
  assert.match(decidePlay(x).reason,/Lay liability/);
  x.settings.autoClickAmount=1000;
  x.limits.lossLimit = 100;
  const rejected = decidePlay(x);
  assert.equal(rejected.shouldBet, false);
  assert.match(rejected.reason, /risk/);
  delete odds.lay;
  odds.back[11] = 2.5;
  const back = decidePlay(x);
  assert.equal(back.side, 'back', back.reason);
  assert.equal(back.minimumOdds, 2.5);
});

test('a unique delayed quote can settle the previous bet, while conflicting or missing evidence cannot', () => {
  const x = fixture();
  x.request.receipt = { number: 11, side: 'back', marketRound: 'PREV1', observedAt: now - 2500 };
  x.rounds.at(-1).quote = {round:'PREV1'};
  assert.equal(decidePlay(x).settledRound, 'PREV1');
  x.rounds.at(-2).quote = {round:'PREV1'};
  assert.equal(decidePlay(x).reviewReceipt, true);
  delete x.rounds.at(-2).quote;
  x.rounds.at(-1).gap = true;
  assert.equal(decidePlay(x).reviewReceipt, true);
  x.rounds = [];
  assert.match(decidePlay(x).reason, /Waiting/);
  x.request.receipt.observedAt = now - 150000;
  assert.equal(decidePlay(x).reviewReceipt, true);
});

test('a reviewed loss survives a missing desktop acknowledgment until two new hits', () => {
  const x = fixture();
  x.settings.autoClickPauseAfterLoss = true;
  x.settings.receiptReview = { outcome:'lost', at:now-1000 };
  for (let count=0; count<2; count++) {
    const decision = decidePlay(x);
    assert.equal(decision.shouldBet,false);
    assert.equal(decision.lossAt,now-1000);
    x.rounds.push({n:game.autoPrediction(x.rounds.map(r => r.n)).number,t:now-900+count});
  }
  assert.equal(decidePlay(x).shouldBet,true);
});

test('custom recovery goals count only hits after reset, without clearing a receipt hold',()=>{
  for(const target of [1,3,5]){
    const x=fixture();
    Object.assign(x.settings,{autoClickPauseAfterLoss:true,autoClickRecoveryTarget:target,recoveryResetAt:now-500});
    x.request.lossAt=now-5000;
    x.rounds.push({t:now-490,n:11,gap:true});
    for(let i=0;i<target;i++){
      const d=decidePlay(x);
      assert.equal(d.shouldBet,false);
      assert.equal(d.lossAt,now-500);
      assert.deepEqual(d.recovery,{hits:i,target});
      x.rounds.push({t:now-400+i,n:game.autoPrediction(x.rounds.map(r=>r.n)).number});
    }
    x.request.receiptHold=true;
    assert.match(decidePlay(x).reason,/Check My Bet/);
    x.request.receiptHold=false;
    assert.equal(decidePlay(x).shouldBet,true);
  }
  for(const target of [0,-2,101,1.5,true,'abc']){
    assert.equal(game.checkSettings({budget:100,lossLimit:20,autoClickRecoveryTarget:target}).ok,false);
  }
});

test('risk block explains the actual remaining allowance and re-evaluates new readings',()=>{
  const x=fixture();
  x.settings.autoClickAmount=1000;
  x.session.start_balance=x.session.balance=x.observation.snapshot.balance=100515;
  x.limits.budget=100000;
  x.limits.lossLimit=500;
  x.rounds=Array.from({length:200},(_,i)=>({round:String(i),n:11}));
  const blocked=decidePlay(x);
  assert.equal(blocked.shouldBet,false);
  assert.match(blocked.reason,/Required ₹1000.00 · remaining ₹500.00/);
  x.observation.snapshot.balance=100465;
  x.session.balance=100465;
  assert.match(decidePlay(x).reason,/remaining ₹450.00/);
  x.settings.autoClickSmartStreak=false;
  x.settings.autoClickAmount=450;
  assert.equal(decidePlay(x).shouldBet,true);
});

test('after-settlement mode allows full stake and stops at a settled loss, even if it overshoots',()=>{
  const {sessionStop}=require('../backend/rules');
  const x=fixture();
  x.session.start_balance=x.session.balance=x.observation.snapshot.balance=100515;
  x.settings.autoClickAmount=1000;
  const flags={budget:true,lossLimit:true,profitTarget:false,timeLimitMin:false,target2x:false,afterSettlement:true};
  const checked=game.checkSettings({budget:100000,lossLimit:500,profitTarget:5,timeLimitMin:1,riskControls:flags});
  assert.equal(checked.ok,true);
  x.limits=x.session.limits=checked.settings;
  x.rounds=Array.from({length:200},(_,i)=>({round:String(i),n:11}));
  assert.equal(decidePlay(x).amount,1000);
  assert.equal(sessionStop(x.session,100016,now),null);
  assert.equal(sessionStop(x.session,100015,now),'loss');
  assert.equal(sessionStop(x.session,99515,now),'loss');
  assert.equal(sessionStop(x.session,201030,now+3600000),null);
  x.observation.snapshot.balance=99515;
  assert.equal(decidePlay(x).stopReason,'loss');
  x.observation.snapshot.balance=100515;
  x.settings.autoClickAmount=101000;
  assert.equal(decidePlay(x).shouldBet,false);
  x.settings.autoClickAmount=1000;
  x.request.receiptHold=true;
  assert.equal(decidePlay(x).shouldBet,false);
  x.request.receiptHold=false;
  x.observation.snapshot.timer=4;
  assert.equal(decidePlay(x).shouldBet,false);
});
test('each session limit works independently with unrelated limits disabled',()=>{
  const {sessionStop}=require('../backend/rules');
  const flags={budget:false,lossLimit:false,profitTarget:false,timeLimitMin:false,target2x:false,afterSettlement:true};
  for(const [key,balance,reason] of [['budget',900,'loss'],['lossLimit',900,'loss'],['profitTarget',1100,'target'],['target2x',2000,'target2x'],['timeLimitMin',1000,'time'],[null,2000,null]]){
    const checked=game.checkSettings({budget:100,lossLimit:100,profitTarget:100,timeLimitMin:1,
      riskControls:key?{...flags,[key]:true}:flags});
    assert.ok(checked.ok);
    assert.equal(sessionStop({...fixture().session,limits:checked.settings},balance,now+60000),reason);
  }
  assert.equal(game.checkSettings({budget:20,lossLimit:10,riskControls:{afterSettlement:true}}).ok,false);
});

test('automatic sizing uses attributed history and prices, never a loss multiplier',()=>{
  const x=fixture();
  x.settings.autoClickAmount=1000;
  x.limits={};
  const logs=[];
  x.trace=line=>logs.push(line);
  assert.equal(decidePlay(x).amount,100);
  x.rounds=Array.from({length:1000},(_,i)=>({round:String(i),n:i<600?11:10}));
  const mid=decidePlay(x).amount;
  assert.ok(mid>100 && mid<1000);
  x.session.balance=x.observation.snapshot.balance=900;
  assert.equal(decidePlay(x).amount,mid);
  x.settings.historyCommissionPct=50;
  assert.equal(decidePlay(x).amount,100);
  assert.ok(logs.some(line=>line.includes('Automatic stake')));
  x.rounds=Array.from({length:200},()=>({round:'same',n:11}));
  assert.equal(decidePlay(x).amount,100);
});

test('fixed stakes stay exact through streaks, history changes and limit checks',()=>{
  const x=fixture();
  Object.assign(x.settings,{autoClickAmountMode:'fixed',autoClickFixedAmount:350,autoClickAmount:1000,
    autoClickSmartStreak:true,autoClickSmartStreakTrigger:2,autoClickSmartStreakMult:10});
  x.limits={lossLimit:450};
  x.rounds.at(-1).n=11;
  assert.equal(decidePlay(x).amount,350);
  x.rounds=Array.from({length:200},(_,i)=>({n:11,round:'r'+i}));
  assert.equal(decidePlay(x).amount,350);
  x.limits.lossLimit=349;
  assert.equal(decidePlay(x).shouldBet,false);
  for(const amount of [0,1.5,1001,NaN]) {
    const bad={...x.settings,autoClickFixedAmount:amount};
    assert.equal(game.checkSettings(bad).ok,false);
  }
  x.settings.autoClickAmountMode='auto';
  x.settings.autoClickSmartStreak=false;
  x.rounds=[];
  assert.equal(decidePlay(x).amount,100);
});

test('fixed single Lay uses exact stake and respects liability cap',()=>{
  const x=fixture();
  Object.assign(x.settings,{autoClickAmountMode:'fixed',autoClickFixedAmount:100,autoClickAmount:600,autoClickNumber:'auto'});
  x.limits={lossLimit:1000};
  x.observation.snapshot.odds.lay={8:7,9:6.3,10:3.5,11:2.18};
  const d=decidePlay(x);
  assert.equal(d.side,'lay');
  assert.equal(d.amount,100);
  x.settings.autoClickAmount=599;
  assert.match(decidePlay(x).reason,/Fixed stake/);
});
