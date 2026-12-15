// Offline examples using the actual rules and renderer. No network or browser execution.
const fs=require('node:fs');
const {decidePlay}=require('../backend/rules');
const {calculations}=require('../backend/diagnostics/calculations');
function example(round,timer,strong) {
  const now=1800000000000;
  const odds={back:{8:12.2,9:5.95,10:3.2,11:2.08},lay:{8:13.7,9:6.45,10:3.45,11:2.18}};
  const rows=Array.from({length:200},(_,i)=>({round:'D'+i,n:strong?11:[8,9,9,10,10,10,11,11,11,11][i%10],t:i}));
  const report=calculations();
  const result=decidePlay({now,trace:report.trace,settings:{autoClick:true,autoClickNumber:'auto',autoClickAmount:100,historyCommissionPct:2},
    limits:{budget:500,lossLimit:200,profitTarget:500},session:{id:'demo',started_at:now-60000,start_balance:1000,balance:1000,limits:{positions:'history'}},
    rounds:rows,observation:{observed_at:now-100,snapshot:{odds,round,timer,results:[11,9,8,11,10],balance:1000}},
    request:{round,deviceId:'demo',observedAt:now-100,sessionId:'demo',execute:true,positionProtocol:1}});
  return {round,lines:[...report.finish(result),'Offline example · no submission']};
}
const examples=[example('CUTOFF',4,false),example('COMBINATION',18,true),example('PRICE-CHECK',18,false)];
process.stdout.write(`<!doctype html><meta charset="utf-8"><title>Gecko.v2 · Calculation preview</title>
<style>body{max-width:720px;margin:6vh auto;padding:16px;background:#0d131d;color:#e8eef5;font:15px/1.6 system-ui}h1{font-size:24px}p{color:#acc0d4}</style>
<h1>Gecko.v2 · Offline calculation preview</h1>
<p>Synthetic history only. The combination example uses an extreme sample of 200 identical outcomes to exercise every position. Nothing is sent to a game.</p>
<play-activity></play-activity>
<script>let receive;window.desktop={onState:fn=>receive=fn};
const setInterval=()=>{};
${fs.readFileSync(require.resolve('../desktop/activity.js'),'utf8')}
const root=document.querySelector('play-activity').shadowRoot;
for(const [i,r] of ${JSON.stringify(examples)}.entries()){
  const at=Date.now()-(2-i)*60000;
  receive({activity:{backend:true,session:true,configured:true,enabled:true,capture:'live',lastAcceptedAt:at,round:r.round,
    action:{round:r.round,at,error:r.lines.at(-2),skipped:true},calculation:{...r,at}}});
}
root.querySelector('details').open=true;
root.querySelector('.math').open=true;
root.querySelector('ol').style.maxHeight='none';
for(const row of root.querySelectorAll('li')) if(!row.querySelector('.math')) row.remove();
root.querySelector('summary').innerHTML='<strong>Offline examples · expand any calculation</strong><span hidden id="reason"></span><span hidden id="age"></span>';
</script>`);
