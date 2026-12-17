'use strict';
const $=id=>document.getElementById(id), frame=document.querySelector('iframe'), nav=document.querySelector('nav');
const tabs={overview:'Overview',live:'Live view',practice:'Practice',predictions:'Predictions',charts:'Charts',odds:'Odds',history:'History'};
const requests=new Map(), deviceId=Mobile.deviceId(), desktopId=Mobile.desktopId();
const methods=[V32.AUTO,...Object.keys(V32.SYSTEMS)];
let alarmed, liveListener;
window.desktop={onState(fn){liveListener=fn;if(state.settings)emit();}};
let serial=0, listeners=[], page='', captureId=null, baseline, typed, loading=false, writing=false, sampling=false;
let lastAt=0, lastAnalytics=0, owned=null, claims=[], receiptsReady=false;
const state={url:'https://ridersexch.com/',capture:{status:'stopped'},values:[],liveValues:[],gaps:[],pastSessions:[],practiceMethods:methods};
function api(path,data){
  return new Promise((resolve,reject)=>{
    const id=++serial;
    requests.set(id,{resolve,reject});
    Mobile.call(id,path,typeof data==='string'?data:data?JSON.stringify(data):'');
  });
}
window.reply=(id,error,value)=>{
  const r=requests.get(id); requests.delete(id);
  if(r)error?r.reject(Error(error)):r.resolve(value);
};
function notice(message=''){
  $('notice').hidden=!message;$('notice').textContent=message;
}
function bets(list){
  const rows=[],back={count:0,amount:0},lay={count:0,amount:0,liability:0};
  let unknown=0;
  for(const c of list){
    if(!c.basket && c.execution?.status==='verified')unknown++;
    for(const [i,l] of (c.basket?.legs||[]).entries()){
      if(c.execution?.legs?.[i]!=='verified'||!(l.amount>0))continue;
      const price=Number(l.price??l.odds)||null;
      rows.push({...l,price,round:c.round,at:c.execution.submittedAt||c.observedAt});
      const total=l.side==='lay'?lay:back;
      total.count++; total.amount+=Number(l.amount);
      if(total===lay && lay.liability!==null)lay.liability=price?lay.liability+l.amount*(price-1):null;
    }
  }
  return {rows,total:rows.length,back,lay,unknown};
}
function allBets(){return [...(journal.history||[]),...claims].sort((a,b)=>(b.execution?.submittedAt||0)-(a.execution?.submittedAt||0));}
let desktopEvents=[];
function updateReceipts(life){
  receiptsReady=!!life;
  if(life){
    claims=life.claims;
    desktopEvents=(life.events||[]).filter(e=>e.execute).slice(0,30);
  }
}
let phoneReading,desktopReading,polling=false;
async function pollOverview(){
  if(page!=='overview'||captureId||document.hidden||polling)return;
  polling=true;
  try{
    const {observation:o}=await api('browser/observation?deviceId='+desktopId);
    if(page!=='overview'||captureId||!o?.snapshot?.round||Math.abs(Date.now()-Number(o.observed_at))>4000)return;
    desktopReading={...o.snapshot,at:Number(o.observed_at)};
    if(state.settings)emit();
    const life=await api('auto-click/lifecycle?deviceId='+desktopId).catch(()=>null);
    if(page!=='overview'||captureId)return;
    updateReceipts(life);
    if(state.settings)emit();
  }catch{/* The displayed clock expires on its own. */}
  finally{polling=false;}
}
setInterval(pollOverview,2000);
function overviewMarket(){
  const reading=captureId?phoneReading:desktopReading;
  if(!reading?.round)return null;
  const {round,at,timer,marketClosed,disconnected}=reading;
  const matches=allBets().filter(c=>c.round===round&&(!state.session||c.sessionId===state.session.id));
  const legs=bets(matches).rows;
  for(const c of matches){
    if(!c.basket&&c.execution?.status==='verified')
      legs.push({side:c.side,number:c.number,amount:c.amount,price:c.price});
  }
  return {round,at,timer:disconnected?null:timer,closed:marketClosed,legs,source:captureId?'Phone':'Desktop',
    unavailable:!receiptsReady,pending:journal.hold?.marketRound===round||
      matches.some(c=>['claimed','partial','uncertain','interrupted','missing-execution'].includes(c.status))};
}
function emit(){
  const hold=journal.hold&&!phase?{...journal.hold,round:journal.hold.marketRound}:claims.find(c=>['review','uncertain','partial','interrupted','missing-execution'].includes(c.status));
  const ac=state.autoClick={configured:!!state.settings?.autoClick,enabled:armed,lastAction:action,receiptHold:!!hold,
    receiptHoldReason:'backend-review',review:hold&&{id:hold.id||hold.round,receipt:{marketRound:hold.round,number:hold.number,basket:hold.basket,
    matched:hold.matched||hold.execution?.legs?.filter(x=>x==='verified')}}};
  state.activity={lastAcceptedAt:lastAt,reviewPositions:hold?.basket?.legs,reviewMatched:ac.review?.receipt?.matched?.length||0,action,calculation,phase,backend:true,...ac,session:!!state.session,capture:state.capture.status,hold:!!hold,
    holdReason:ac.receiptHoldReason,reviewRound:hold?.round,round:state.capture.round,observationIssue:state.capture.issue};
  state.confirmedCount=receiptsReady?JSON.stringify(allBets().map(c=>[c.round,c.status])):null;
  const s={...state};
  if(page==='overview'){
    s.market=overviewMarket();
    s.sessionStatus=s.session?.status;
    s.localCapture=!!captureId;
    s.events=[...mobileEvents,...desktopEvents.map(e=>({...e,source:'Desktop'}))]
      .filter(e=>!s.session?.startedAt||e.at>=s.session.startedAt).sort((a,b)=>b.at-a.at).slice(0,30);
  }
  if(page==='predictions')s.odds=state.calc?.back;
  if(page==='sidebar'&&s.session)s.settings={...s.settings,...s.session.limits};
  liveListener?.(s);
  for(const fn of listeners)fn(s);
  const recent=allBets().find(c=>c.round===state.capture.round&&c.sessionId===state.session?.id);
  const positions=recent?bets([recent]).rows.map(l=>l.side+' P'+l.number+' ₹'+l.amount).join(' · '):'';
  if(page==='live'&&!phase)$('status').textContent=positions||action?.error||action?.note||'';
  $('ready').hidden=!!captureId;
  $('tools').hidden=!captureId;
  $('host').textContent=new URL(state.url).host;
  $('info').hidden=!captureId;
  $('status').hidden=!captureId;
  $('latest').hidden=!captureId;
  $('latest').textContent=state.values.slice(-10).reverse().join('   ')||'Waiting for results';
  renderClock();
  const b=bets(allBets().filter(c=>c.sessionId===state.session?.id));
  $('stakes').textContent=hold?'Review in Controls · '+hold.round:!receiptsReady?'Receipts unavailable':
    'Verified · Back '+b.back.count+' ₹'+b.back.amount+' · Lay '+b.lay.count+' ₹'+b.lay.amount+' · Liability '+(b.lay.liability==null?'—':'₹'+b.lay.liability)+(b.unknown?' · Singles excluded':'');
}
function renderClock(){
  const c=state.capture, pick=(c.liveAuto??state.calc?.liveAuto)?.nextPick;
  const age=Date.now()-(c.timerAt??c.lastSnapshotAt??lastAt);
  const left=age>=0&&age<3000&&Number.isInteger(c.timer)?Math.max(0,c.timer-Math.floor(age/1000))+'s':'–';
  const label=(captureId?c.note||'Reading game':'Start capture in Controls')+
    ($('overlay').checked?(pick?' · Auto P'+pick:'')+' · '+left:'');
  if($('info').textContent!==label)$('info').textContent=label;
}
setInterval(()=>{if(page==='live'&&captureId)renderClock();},150);
async function refresh(force=false){
  if(loading||writing)return;
  loading=true;
  try{
    const [prefs,current,history,rounds,life]=await Promise.all([api('settings'),api('session'),api('session/history'),api('rounds?limit=200'),
      api('auto-click/lifecycle?deviceId='+desktopId).catch(()=>null)]);
    if(writing)return;
    state.settings=prefs.settings;state.features=prefs;state.pastSessions=history.sessions;
    updateReceipts(life);
    const r=current.session;
    if(armed&&(!receiptsReady||r?.id!==owned||!state.settings.autoClick))disarm();
    state.session=r&&{...r,active:true,startedAt:Date.parse(r.started_at),startBalance:Number(r.start_balance),balance:Number(r.balance??r.start_balance)};
    if(r){
      state.session.status=V32.sessionStatus(r.limits,state.session);
      if(state.session.status.reached&&state.settings.alarmSound&&alarmed!==r.id){alarmed=r.id;api('@alarm');}
    }
    const rows=rounds.items.map(x=>x.payload).reverse();
    state.sessionRounds=r?rows.filter(x=>x.t>=state.session.startedAt).length:0;
    if(r&&state.sessionRounds===rows.length&&Number(rounds.total)>rows.length){
      const counts=await api('rounds?limit=1&fromMs='+state.session.startedAt);
      state.sessionRounds=Number(counts.total);
    }
    if(!captureId){state.values=rows.map(x=>x.n);state.total=rounds.total;state.gaps=rows.flatMap((x,i)=>x.gap?[i]:[]);}
    if(force||Date.now()-lastAnalytics>15000){
      const c=await api('history/analytics'+(captureId?'?deviceId='+deviceId:''));
      Object.assign(state,{calc:{...c,...c.exactAll},latest:c.latest,win:c.win,odds:{...c.exactAll?.exact,win:c.win,odd:Object.fromEntries(V32.PLAYERS.map(n=>[n,V32.DECK.filter(v=>(v+n)%2).length/V32.DECK.length]))},oddsAt:c.at,reviewRevision:c.at});
      lastAnalytics=Date.now();
    }
    if(armed&&state.autoClick?.receiptHold&&!phase)disarm();notice();emit();
  }catch(e){if(armed)disarm();notice(e.message);if(state.settings)emit();}
  finally{loading=false;}
}
function navigate(next){
  listeners=[];page=next;
  if(next==='overview')pollOverview();
  const live=next==='live';
  $('live').hidden=!live;frame.hidden=live;
  for(const btn of nav.children)btn.setAttribute('aria-current',String(btn.dataset.page===next));
  if(!live){if(armed)disarm();api('@hide');frame.src=next+'.html';}
  else{emit();api(captureId?'@show':'@hide');fitLive();}
}
function fitLive(){
  if(page!=='live'||!captureId)return;
  const height=$('live').getBoundingClientRect().top+$('liveContent').offsetHeight+16;
  Mobile.resize(Math.ceil(height*devicePixelRatio));
}
const layout=new ResizeObserver(fitLive);
for(const el of [nav,$('notice'),$('liveContent'),document.querySelector('header')])layout.observe(el);
window.addEventListener('resize',fitLive);
function bindOpen(){
  $('open').onclick=async()=>{
    if(captureId||$('open').disabled)return;
    $('open').disabled=true;$('open').textContent='Opening…';
    try{await side('start',{url:state.url});}
    finally{$('open').disabled=false;$('open').textContent='Open game';}
  };
}
for(const [key,title] of Object.entries(tabs)){
  const btn=document.createElement('button');btn.textContent=title;btn.dataset.page=key;
  btn.onclick=()=>{navigate(key);btn.scrollIntoView({inline:'nearest'});};nav.append(btn);
}
$('controls').onclick=()=>navigate('sidebar');
$('settings').onclick=()=>navigate('monitor');
$('overlay').onchange=emit;
bindOpen();
$('exit').onclick=async()=>{
  if(!confirm('Sign out and close the game? Your server session will stay open.'))return;
  disarm();if(captureId)await side('stop');
  api('@logout');
};
window.goBack=()=>navigate(['monitor','session','live'].includes(page)?'sidebar':'overview');
async function sample(){
  if(!captureId||sampling||document.hidden)return;
  sampling=true;
  const id=captureId;
  try{
    const {snapshot,observedAt,canExecute}=await api('@read',state.settings?.autoOpenGame?'yes':'no');
    if(id!==captureId)return;
    if(!snapshot||!Number.isSafeInteger(observedAt)||Math.abs(Date.now()-observedAt)>6000){
      if(armed)disarm();state.capture={status:'waiting',note:'Waiting for a readable round. Sign in and open 32 Cards. Protected frames may be inaccessible.'};emit();return;
    }
    if(observedAt<=lastAt)return;
    const r=await api('browser/observation',{deviceId,captureId:id,attributeRounds:true,observedAt,snapshot});
    if(id!==captureId)return;
    if(!r.accepted||!r.state)throw Error('Capture expired. Stop and restart capture.');
    phoneReading={...snapshot,at:observedAt};lastAt=observedAt;Object.assign(state,r.state);
    if(r.command==='reconnect'&&snapshot.disconnected)await api('@reconnect');
    state.capture.canExecute=canExecute&&snapshot.round===state.capture.round;
    if(armed&&(!state.capture.canExecute||!Number.isFinite(snapshot.balance)))disarm();
    emit();
    if(owned&&owned===state.session?.id&&Number.isFinite(snapshot.balance)&&snapshot.balance!==state.session.balance){
      const result=await api('session/balance',{id:owned,sequence:observedAt,balance:snapshot.balance});
      if(result.stopReason||result.session?.ended_at){
        disarm();if(state.settings.alarmSound)api('@alarm');await refresh();return;
      }
    }
    if(id===captureId&&armed)await decide(snapshot,observedAt);
  }catch(e){if(armed)disarm();if(id===captureId){state.capture.issue=e.message;state.capture.note=e.message;emit();}}
  finally{sampling=false;}
}
async function side(action,d={}){
  try{
    if(action==='start'){
      if(captureId)return;
      const url=new URL(d.url);
      if(url.protocol!=='https:'||url.username||url.password||url.hostname==='monitor.invalid')throw Error('Use an HTTPS game address without credentials.');
      if(!confirm('Open '+url.host+' and send game observations to your account? Stop desktop capture first to avoid duplicate history. Auto-click stays off until explicitly armed.'))return;
      const id=crypto.randomUUID();
      await api('browser/capture',{action:'start',deviceId,captureId:id,url:url.href});
      await api('@open',url.href);
      phoneReading=desktopReading=null;state.url=url.href;captureId=id;lastAt=0;state.capture={status:'starting'};navigate('live');
    }
    if(action==='stop'){disarm();
      const id=captureId;captureId=null;state.capture={status:'stopped'};await api('@stop');emit();
      if(id)await api('browser/capture',{action:'stop',deviceId,captureId:id});
    }
    if(action==='show')navigate('live');
    if(action==='editLimits')navigate('monitor');
    if(action==='sessionStart'){typed=d.typedBalance;navigate('session');}
    if(action==='sessionEnd'&&state.session&&confirm('End this account session on all devices?')){
      await api('session/end',{id:state.session.id});owned=null;await refresh();
    }
    if(action==='setBalance'&&state.session){
      if(!d.balance.trim()||!Number.isFinite(+d.balance)||+d.balance<0)throw Error('Enter a valid balance.');
      if(!confirm('Update the shared session balance to ₹'+d.balance+'?'))return;
      await api('session/balance',{id:state.session.id,sequence:Date.now(),balance:+d.balance});await refresh();
    }
    if(action==='reviewReceipt'&&phase)throw Error('Wait for receipt verification.');
    if(action==='reviewReceipt'&&journal.hold){await reviewPhone(d.id);return {ok:true};}
    if(action==='reviewReceipt')alert('Check My Bet for round '+d.id+'. Complete review on the desktop that holds the receipt.');
    return {ok:true};
  }catch(e){alert(e.message);return {ok:false,error:e.message};}
}
const fields=['budget','lossLimit','profitTarget','timeLimitMin'];
const limits=d=>Object.fromEntries([...fields.map(k=>[k,Number(d[k])]),['riskControls',d.riskControls]]);
async function write(fn){
  if(writing)return {ok:false,error:'Saving…'};
  writing=true;
  try{await fn();return {ok:true};}
  catch(e){return {ok:false,error:e.message};}
  finally{writing=false;}
}
async function fresh(original){
  const p=await api('settings');
  if(JSON.stringify(original)!==JSON.stringify(p.settings))throw Error('Settings changed. Reopen this screen before saving.');
  if(!p.riskControlsSupported)throw Error('Server needs an update for session limits.');
  return p;
}
async function historyQuery({limit,offset,from,to}){
  const q=new URLSearchParams({limit:Math.min(limit,200),offset,includePredictions:1});
  if(from)q.set('fromMs',Date.parse(from+'T00:00:00'));
  if(to)q.set('toMs',Date.parse(to+'T23:59:59.999'));
  const r=await api('rounds?'+q);
  return {ok:true,data:{...r,items:r.items.map(x=>({...x.payload,preds:x.preds}))}};
}
window.connect=w=>{
  const current=page;
  let original,balance;
  const finish=()=>{if(current===page)navigate('sidebar');refresh(true);};
  return {
    onState(fn){listeners.push(fn);if(state.settings)emit();},
    getVersion:async()=>'1.0.8 · Android', side,
    expandOverview(){},historyQuery,historyCsv:()=>api('@csv').catch(e=>alert(e.message)),
    confirmedPage:async offset=>{
      if(!receiptsReady)return null;
      const b=bets(allBets());
      return {...b,rows:b.rows.slice(offset,offset+40),reviews:claims.filter(c=>c.review).map(c=>({
        ...c.review,round:c.round,planned:c.basket?.legs||[c],at:c.review.at||c.observedAt}))};
    },
    strategyReview:async()=>({...await api('history/strategy-review'+(captureId?'?deviceId='+deviceId:'')),source:'backend'}),
    retrain:()=>refresh(true),
    exact:async k=>(await api('odds/exact?'+new URLSearchParams(k))).win,
    practice:(name,d)=>write(async()=>{
      if(name==='start'&&!captureId)throw Error('Start capture in Controls and wait for table odds.');
      const r=await api('practice/'+name,{...d,deviceId});state.practice=r.practice;emit();
    }),
    monitorInit:async()=>{
      const p=await api('settings');original=p.settings;
      return {...original,recoveryControls:p.recoveryControls,splitSupported:p.splitSupported,jevModelSettings:p.jevModelSettings,jevLiveSupported:p.jevLiveSupported,backendAttribution:true};
    },
    monitorSave:d=>write(async()=>{
      const data={...original,...d,...limits(d)};
      const checked=V32.checkSettings(data);if(!checked.ok)throw Error(checked.error);
      if(!confirm('Save shared account settings? '+(data.autoClick?'Auto-click can place real bets on an armed desktop. Arm the phone separately in Live view.':'Auto-click will be off.')))throw Error('Save cancelled.');
      const p=await fresh(original);
      if(data.autoClickAmountMode==='fixed'&&!p.fixedStakeSupported)throw Error('Fixed stakes require a server update.');
      const saved=await api('settings',data);
      if(!saved.settings||saved.settings.autoClick!==data.autoClick||saved.settings.autoClickModel!==data.autoClickModel)throw Error('Save could not be verified. Reload settings.');
      state.settings=saved.settings;finish();
    }),
    sessionInit:async()=>{
      const p=await api('settings');original=p.settings;balance=typed||state.capture.balance;
      if(original.autoClick){
        const label=w.document.createElement('label');label.textContent='Position mode';
        const select=w.document.createElement('select');select.id='positionMode';
        const choices={'':'Single position',independent:'Independent Lay',medium:'Medium · up to 1 Lay',aggressive:'Aggressive · up to 2 Lays',attack:'Attack · up to 3 Lays'};
        if(original.autoClickNumber==='auto'&&!original.autoClickSmartStreak)choices.history='History combinations';
        if(original.autoClickModel==='split'){
          select.add(new w.Option('Probability split · Top 2–4 Back','split'));
          select.disabled=true;
        } else if(original.autoClickModel==='jev'){
          select.add(new w.Option('With JEV · Real bets','jev'));
          select.disabled=true;
        } else for(const [key,text] of Object.entries(choices))select.add(new w.Option(text,key));
        label.append(select);w.document.getElementById('realAutoNote').before(label);
      }
      return {settings:original,backendSessions:true,autoClick:state.autoClick,methods,balance,typed:!!typed};
    },
    sessionSubmit:d=>write(async()=>{
      if(!(balance>0))throw Error('Enter the starting balance in Controls.');
      const positions=original.autoClick && ['split','jev'].includes(original.autoClickModel)?original.autoClickModel:w.document.getElementById('positionMode')?.value;
      if(positions&&positions!=='history'&&!Number.isFinite(original.historyCommissionPct))throw Error('Set the exchange fee in Settings first.');
      if(positions==='split'&&!confirm('Place real bets with probability split? Each eligible round splits ₹'+original.autoClickAmount+' across 2–4 Back bets. This includes rounds where every group has a negative estimated return after fees. You can lose the full round amount. Partial fills are possible.'))throw Error('Start cancelled.');
      if(positions==='jev'){
        const stake=original.autoClickAmountMode==='fixed'?original.autoClickFixedAmount:100;
        if(!confirm('Place real bets with experimental JEV? Up to four Back/Lay bets at ₹'+stake+' each per round. Cap ₹'+original.autoClickAmount+' includes Lay liability. Estimates can be wrong and you can lose money.'))throw Error('Start cancelled.');
      }
      if(!confirm('Start shared session at ₹'+balance+' and save these limits? Phone Auto-click must be armed separately.'+(original.autoClick?' An armed desktop may submit real bets. Lay liability can exceed the stake.':'')))throw Error('Start cancelled.');
      const p=await fresh(original);
      if(positions==='split'&&(!p.splitSupported||!p.negativeSplitSupported))throw Error('Update the server for probability split.');
      if(positions==='jev'&&!p.jevLiveSupported)throw Error('JEV live play is unavailable.');
      if(positions&&!p.pairedLaySupported)throw Error('Update the server for Lay modes.');
      if((await api('session')).session)throw Error('A session is already active.');
      await api('settings/session-limits',limits(d));
      const id=crypto.randomUUID();
      await api(positions?'session/start-positions':'session/start',{id,startBalance:balance,...(positions==='split'?{confirmSplit:true,acceptNegativeSplit:true,splitProtocol:1,splitCap:original.autoClickAmount}:{}),...(positions==='jev'?{confirmJev:true}:{}),...(positions?{positionProtocol:1,positions}:{})});
      owned=id;sessionCanArm=original.autoClick;finish();
    })
  };
};
// Leave room for the capture prompt when the live log has many entries.
const logStyle=document.createElement('style');
logStyle.textContent='ol{max-height:min(22vh,150px)}';
window.addEventListener('DOMContentLoaded',()=>document.querySelector('play-activity').shadowRoot?.append(logStyle));
initArm();navigate('overview');refresh();setInterval(()=>refresh(),12000);setInterval(sample,1100);
