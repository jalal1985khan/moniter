// Only sessions started here may be armed. Never restore arming on restart.
const journal=JSON.parse(Mobile.journal()||'{}');
let armed=false,epoch=0,action,calculation,phase,sessionCanArm=false;
function persist(){
  if(!Mobile.save(JSON.stringify(journal))){
    disarm();throw Error('Could not save receipt state. Check My Bet.');
  }
}
function disarm(){
  armed=false;epoch++;$('arm').textContent='Arm Auto-click';
  api('@cancel').catch(()=>{});
}
window.disarm=disarm;
const mobileEvents=[];
function setAction(round,message,ok=false){
  if(mobileEvents[0]?.reason!==message||mobileEvents[0]?.round!==round){
    mobileEvents.unshift({at:Date.now(),source:'Phone',round,reason:message});
    mobileEvents.length=Math.min(30,mobileEvents.length);
  }
  action={round,at:Date.now(),ok,...(ok?{note:message}:{error:message,skipped:true})};
  $('status').textContent=message;
}
function initArm(){
  $('arm').onclick=()=>{
    if(armed){disarm();emit();return;}
    if(!captureId||state.capture.status!=='live'||!state.capture.canExecute)return alert('Wait for a readable top-level 32 Cards market. Embedded frames support manual play only.');
    if(!sessionCanArm||!owned||state.session?.id!==owned||!state.settings.autoClick)return alert('Enable Auto-click in Settings and start a new session from this phone first.');
    if(!receiptsReady||state.autoClick.receiptHold||journal.hold||phase)return alert('Check receipt status in Controls first.');
    if(!confirm('Arm REAL bets on '+new URL(state.url).host+'? Round cap ₹'+state.settings.autoClickAmount+'. Lay losses can exceed the stake. Stop desktop play and do not touch the slip. Leaving Live view disarms this phone.'))return;
    armed=true;epoch++;$('arm').textContent='Disarm';setAction(null,'Armed · waiting for a fresh market',true);emit();
  };
}
async function reviewPhone(id){
  const hold=journal.hold;
  if(phase||!hold||hold.id!==id)throw Error('The receipt changed. Refresh Controls.');
  const answer=prompt('Check My Bet for round '+hold.marketRound+'. Enter won, lost or void only after verifying the entire position. Cancel to stay paused.');
  if(!answer)return;
  const outcome=answer.trim().toLowerCase();
  if(!['won','lost','void'].includes(outcome))throw Error('Choose won, lost or void.');
  if(!confirm('Record '+outcome+' for '+hold.marketRound+'? This resolves the hold.'))return;
  const result=await api('auto-click/review',{id,outcome,backendHold:null,claim:{round:hold.marketRound,observedAt:hold.observedAt}});
  if(!result.ok||journal.hold?.id!==id)throw Error('Review could not be verified.');
  if(outcome==='lost')journal.lossAt=result.review.at;
  delete journal.hold;delete journal.pending;persist();emit();
}
async function decide(snapshot,observedAt){
  const sessionId=owned,round=snapshot.round,version=epoch;
  const current=()=>armed&&epoch===version&&page==='live'&&owned===sessionId&&state.session?.id===sessionId&&
    !document.hidden&&!state.autoClick.receiptHold&&state.capture.status==='live'&&state.capture.canExecute;
  if(!current()||journal.hold||phase||journal.lastRound===round||!Number.isFinite(snapshot.balance))return;
  const identity={deviceId,sessionId,round,observedAt};
  const d=await api('auto-click/decision',{...identity,execute:true,sessionArmed:true,calculations:true,
    positionProtocol:1,splitProtocol:1,receipt:journal.pending,lossAt:journal.lossAt,resultGap:!!state.capture.resultGapPending});
  const receivedAt=Date.now();
  calculation={at:receivedAt,round,lines:d.calculations||[d.reason||'No details']};
  if(d.settledRound&&d.settledRound===journal.pending?.marketRound)delete journal.pending;
  if('lossAt' in d)journal.lossAt=d.lossAt;
  if(d.reviewReceipt){
    const receipt=d.combinationReview||journal.pending;
    if(receipt)journal.hold={...receipt,id:crypto.randomUUID()};
    disarm();
  }
  persist();
  if(!d.shouldBet){
    if(d.stopReason){disarm();if(state.settings.alarmSound)api('@alarm');}
    setAction(round,d.reason||'No approval');emit();return;
  }
  const legs=d.basket?.legs||[{number:d.number,amount:d.amount,side:d.side,price:d.side==='lay'?d.maximumOdds:d.minimumOdds}];
  const valid=d.claimed===true&&d.sessionId===sessionId&&d.observedAt===observedAt&&d.round===round&&
    Number.isSafeInteger(d.expiresAt)&&d.expiresAt<=observedAt+3000&&Number.isInteger(d.cutoff)&&d.cutoff>=0&&
    (d.basket?d.mode==='positions'&&window.basketValidator(d.basket):V32.isPlayer(d.number)&&['back','lay'].includes(d.side)&&
    Number.isFinite(d.amount)&&d.amount>0&&Number.isFinite(legs[0].price)&&legs[0].price>1);
  if(!valid||journal.pending){disarm();throw Error('Mismatched approval. Check My Bet.');}
  const receipt={id:crypto.randomUUID(),marketRound:round,observedAt,basket:d.basket,...legs[0],matched:[]};
  let result={finished:true,verified:0,submittedAt:null},status='context-changed';
  journal.lastRound=round;
  try{
    if(current()&&receivedAt<d.expiresAt){
      journal.hold=receipt;persist();
      phase='preparing';status='uncertain';
      setAction(round,'Preparing '+legs.map(l=>l.side+' P'+l.number+' ₹'+l.amount).join(' + '),true);
      await api('@play',{origin:new URL(state.url).origin,round,expiresAt:d.expiresAt,cutoff:d.cutoff,legs});
      phase='receipt';
      const end=receivedAt+11000;
      do{
        await new Promise(resolve=>setTimeout(resolve,180));
        result=await api('@receipt');
        if(Date.now()>end)throw Error('Receipt check timed out.');
      }while(!result.finished);
      if(!Number.isInteger(result.verified)||result.verified<0||result.verified>legs.length||
        (result.submittedAt!=null&&(!Number.isSafeInteger(result.submittedAt)||result.submittedAt<receivedAt||result.submittedAt>Date.now()))||
        (result.verified&&!result.submittedAt))throw Error('Invalid receipt.');
      receipt.matched=legs.slice(0,result.verified);
      status=result.verified===legs.length?'verified':result.verified?'partial':result.submittedAt?'uncertain':'failed';
      if(result.verified){
        const entry={sessionId,round,execution:{submittedAt:result.submittedAt,legs:receipt.matched.map(()=>'verified')},basket:{legs:receipt.matched}};
        journal.history=[entry,...(journal.history||[])].slice(0,300);
      }
      persist();
    }else if(receivedAt>=d.expiresAt)status='expired';
    await api('auto-click/execution',{...identity,receivedAt,finishedAt:Date.now(),submittedAt:result.submittedAt,status,
      legs:legs.map((_,i)=>i<result.verified?'verified':status==='failed'?'failed':'not-attempted')});
    if(status==='verified'){
      journal.pending=receipt;delete journal.hold;
      setAction(round,'Verified '+legs.map(l=>l.side+' P'+l.number+' ₹'+l.amount).join(' + '),true);
    }else if(['failed','expired','context-changed'].includes(status)){
      delete journal.hold;setAction(round,status==='failed'?'Slip unavailable or market changed. No submission.':'Approval expired or context changed.');
    }else{disarm();setAction(round,'Check My Bet for '+round);}
    persist();
  }catch(e){disarm();setAction(round,e.message+' Check My Bet.');}
  finally{phase=null;emit();}
}
