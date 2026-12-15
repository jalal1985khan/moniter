'use strict';

// Account-local receipts. Decisions and planned positions never enter the ledger.
function ledger(store) {
  const rows = store.loadConfirmed?.() || [];
  let saveFailed = false;
  const key = session => session?.remoteId || session?.startedAt;
  function record(session, round, leg, at = Date.now()) {
    if (!round || !['back','lay'].includes(leg.side) || ![8,9,10,11].includes(leg.number) ||
        !Number.isFinite(leg.amount) || leg.amount <= 0) return;
    const price = Number(leg.price);
    const row = {session:key(session)??null, round, at, side:leg.side, number:leg.number,
      amount:leg.amount, price:Number.isFinite(price) && price>1 ? price : null};
    rows.push(row);
    // A logging error must never turn an accepted wager into a retry.
    try { store.appendConfirmed(row); } catch { saveFailed = true; }
  }
  function totals(list) {
    const out={back:{count:0,amount:0},lay:{count:0,amount:0,liability:0}};
    for(const r of list) {
      const side=out[r.side];
      side.count++;
      side.amount=Math.round((side.amount+r.amount)*100)/100;
      if(r.side==='lay') side.liability=r.price==null || side.liability==null ? null :
        Math.round((side.liability+r.amount*(r.price-1))*100)/100;
    }
    return out;
  }
  let cached;
  function summary(session,round) {
    const id=key(session);
    const active=!!session?.active && id!=null;
    if(cached && cached.id===id && cached.active===active && cached.count===rows.length && cached.round===round)
      return cached.view;
    const bets=active ? rows.filter(r=>r.session===id) : [];
    const view={active,round,saveFailed,total:rows.length,...totals(bets),
      current: round ? bets.filter(r=>r.round===round) : []};
    cached={id,active,count:rows.length,round,view};
    return view;
  }
  function page(offset=0) {
    const start=Number.isSafeInteger(offset)&&offset>=0?offset:0;
    const end=Math.max(0,rows.length-start);
    return {total:rows.length,saveFailed,...totals(rows),rows:rows.slice(Math.max(0,end-40),end).reverse()};
  }
  return {record,summary,page};
}
// Manual outcomes describe the whole review. They cannot establish which
// individual legs were filled. Keep these separate from verified totals.
function reviewRow(review) {
  const r=review.receipt;
  const planned=r?.basket?.legs || (r?.number?[r]:[]);
  return {at:review.at,round:r?.marketRound||null,outcome:review.outcome,
    matched:r?.basket ? (r.matched?.length??0) : null,
    planned:planned.map(({side,number,amount})=>({side,number,amount}))};
}
function reviewHistory(tracking) {
  return tracking.reviews ?? (tracking.lastReview?[reviewRow(tracking.lastReview)]:[]);
}
module.exports={ledger,reviewRow,reviewHistory};
