const {test} = require('node:test');
const assert = require('node:assert/strict');
const {historyReport} = require('../backend/intelligence/history-report');
const fixture = () => [10,11,10,10].map((n,i) => ({n,t:10+i*10,
  quote:{round:'r'+i,t:9+i*10,back:{10:3,11:2}}}));

test('paper agents share pre-result prices, apply commission and use only prior outcomes', () => {
  const report = historyReport(fixture(),10);
  assert.equal(report.windows[0].wins[10],3);
  assert.equal(report.transitions[11][10],1);
  assert.equal(report.paper.eligible,3);
  const {P10,P11,previous} = report.paper.agents;
  assert.equal(P10.netUnits,2.6);
  assert.equal(P11.maxDrawdown,2);
  assert.equal(previous.wins,1);
  assert.equal(previous.maxDrawdown,2);
});
test('gaps, invalid prices, late, conflicting and duplicate quotes do not enter paper scores', () => {
  for (const change of [r=>r.gap=true,r=>r.quote.t=r.t,r=>r.quote.t=9,r=>r.round='other',r=>delete r.quote.back[10]]) {
    const rows = fixture().slice(0,2);
    change(rows[1]);
    assert.equal(historyReport(rows,0).paper.agents.P11.roi,null);
  }
  const rows = fixture();
  rows[1].quote.round = rows[2].quote.round;
  assert.equal(historyReport(rows,0).paper.eligible,1);
  rows[1].gap = true;
  assert.equal(historyReport(rows,0).transitions[10][11],0);
  rows[1].device_id = 'other';
  assert.throws(()=>historyReport(rows,0),/one source/);
  assert.throws(()=>historyReport(fixture().reverse(),0),/ordered/);
  assert.throws(()=>historyReport([],NaN),/commission/);
});

test('interleaved devices isolate repeated IDs and reconcile exclusions', () => {
  const {reportsBySource} = require('../backend/intelligence/history-report');
  const rows = fixture().flatMap(row => ['A','B'].map(device_id => ({...row,device_id})));
  rows[2].quote = rows[4].quote;
  rows[3].gap = true;
  const [a,b] = reportsBySource(rows,0).map(x=>x.report.paper);
  assert.equal(a.exclusions.duplicateQuote,2);
  assert.equal(b.exclusions.duplicateQuote,0);
  assert.equal(b.exclusions.gap,1);
  assert.equal(b.eligible,2);
  for (const paper of [a,b]) assert.equal(Object.values(paper.exclusions).reduce((x,y)=>x+y),paper.excluded);
  assert.throws(()=>reportsBySource(fixture(),0),/device_id/);
});
