'use strict';
// Persist only claim identity and timestamps. A retry reports telemetry, never an order.
function classify(result) {
  if(result?.ok && result.verified) return 'verified';
  if(result?.unconfirmed || result?.attempted) return 'uncertain';
  const message=result?.error||'';
  if(/expired/i.test(message)) return 'expired';
  if(/cutoff/i.test(message)) return 'cutoff';
  if(/round changed/i.test(message)) return 'round-changed';
  if(/market closed/i.test(message)) return 'market-closed';
  if(/cannot read.*clock/i.test(message)) return 'clock-unreadable';
  if(/odds|price/i.test(message)) return 'price-changed';
  return result?.skipped?'context-changed':'failed';
}
function journal(tracking,save,send) {
  let sending=false,retryAt=0;
  async function flush() {
    if(!send || sending || Date.now()<retryAt) return;
    sending=true;
    try {
      while(tracking.reports?.length) {
        const item=tracking.reports[0];
        const ack=await send(item);
        if (!ack?.ok) throw Error('Unacknowledged');
        if (tracking.reports[0]===item) tracking.reports.shift();
        save(tracking);
      }
    } catch {retryAt=Date.now()+10000;}
    finally {sending=false;}
  }
  function finish(status) {
    if (!tracking.execution) return;
    tracking.reports=[...(tracking.reports||[]),{...tracking.execution,status,finishedAt:Date.now()}].slice(-100);
    delete tracking.execution;
    save(tracking);
    void flush();
  }
  return {
    flush,finish,
    begin({round,observedAt,sessionId,deviceId}) {
      if(!send) return;
      tracking.execution={round,observedAt,sessionId,deviceId,receivedAt:Date.now(),submittedAt:null};
      save(tracking);
    },
    submitted() {if(tracking.execution) tracking.execution.submittedAt??=Date.now();},
    recover() {
      if(tracking.execution) {
        const receipt=tracking.pending.find(p=>p.marketRound===tracking.execution.round);
        if(receipt?.basket) tracking.execution.legs=receipt.basket.legs.map(()=>'verified');
        finish(receipt?'verified':'interrupted');
      }
      void flush();
    },
  };
}
module.exports={journal,classify};
