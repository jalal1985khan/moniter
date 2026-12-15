const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDecisionLog } = require('../backend/diagnostics/decision-log');

test('P11 skips count execution polls separately from previews and omit sensitive fields', () => {
  const journal = createDecisionLog();
  const state = { settings:{autoClickNumber:'11'}, backendHold:'secret',
    observation:{observed_at:'900', snapshot:{round:'ROUND-1', timer:4, balance:98765}} };
  for (const execute of [true,false,true]) {
    journal.record('a',{execute,receipt:'secret'},state,{shouldBet:false,reason:'Clock cutoff'},1000);
  }
  journal.record('a',{execute:true},null,{stopReason:'time'},1100);
  const report = journal.read('a');
  assert.deepEqual(report.blockedRequests,[{reason:'Clock cutoff',count:2},{reason:'time',count:1}]);
  assert.equal(report.events[0].outcome,'stop');
  assert.deepEqual(report.events[1],{at:1000,execute:true,strategy:'P11',round:'ROUND-1',
    timer:4,observationAgeMs:100,outcome:'skip',player:null,reason:'Clock cutoff'});
  assert.doesNotMatch(JSON.stringify(report),/secret|98765/);
  assert.deepEqual(journal.read('b').events,[]);
});

test('recent diagnostic windows evict old polls and least recently written accounts', () => {
  const journal = createDecisionLog({maxAccounts:2,capacity:2});
  for (const [i,id] of ['a','b','a','a','c'].entries()) journal.record(id,{},null,{},i);
  assert.deepEqual(journal.read('a').events.map(e=>e.at),[3,2]);
  assert.deepEqual(journal.read('b').events,[]);
});

test('a duplicate poll preserves the claim and previews do not count as execution rounds', () => {
  const log = createDecisionLog();
  const state = {observation:{snapshot:{round:'R1'}}};
  log.record('a',{execute:true},state,{shouldBet:true,claimed:true,reason:'Approved'});
  log.record('a',{execute:true},state,{shouldBet:false,reason:'Duplicate'});
  log.record('a',{},state,{shouldBet:true});
  assert.deepEqual(log.read('a').rounds,[{round:'R1',polls:2,outcome:'claimed',reason:'Approved'}]);
});

test('single stakes appear only for verified executions, without turning price limits into fills', async()=>{
  const {lifecycle}=require('../backend/diagnostics/lifecycle');
  const rows=['verified','uncertain'].map((status,i)=>({
    round_id:'test-'+i,observed_at:Date.now(),matches:[],
    instruction:{number:11,side:'lay',amount:1000,maximumOdds:3,execution:{status}}
  }));
  const db={query:async sql=>({rows:sql.includes('monitor_play_claims')?rows:[]})};
  const [verified,uncertain]=await lifecycle(db,'account','device');
  assert.equal(verified.amount,1000);
  assert.equal(verified.price,undefined);
  assert.equal(uncertain.amount,undefined);
});
