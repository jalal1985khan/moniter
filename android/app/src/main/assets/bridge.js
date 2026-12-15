window.desktop=parent.connect(window);
window.close=()=>parent.goBack();

if(location.pathname==='/overview.html')document.addEventListener('DOMContentLoaded',()=>{
  const card=document.createElement('section');
  card.className='panel';
  card.style.cssText='margin:10px 0;padding:12px;overflow-wrap:anywhere';
  card.innerHTML=`<div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
    <div><strong>Current round</strong><div id="marketId" style="font-size:12px;color:#a5b9cf"></div></div>
    <div style="text-align:right"><small>Bets close</small><div id="gameClock" style="font:bold 20px system-ui;color:#ffc96d;font-variant-numeric:tabular-nums"></div></div>
    </div><div id="roundBets" style="margin-top:10px;border-top:1px solid #2b394a;padding-top:8px;line-height:1.6"></div>`;
  document.getElementById('ui').prepend(card);
  const clock=card.querySelector('#gameClock'), positions=card.querySelector('#roundBets');
  let current;
  const amount=n=>'₹'+Number(n).toLocaleString('en-IN',{maximumFractionDigits:2});
  function tick(){
    const age=Date.now()-current?.at;
    const stale=!Number.isFinite(age)||age<0||age>4000;
    const seconds=current?.timer;
    clock.textContent=stale?'—':current.closed||seconds===0?'Closed':
      Number.isInteger(seconds)&&seconds>0&&seconds<=30?Math.max(0,seconds-Math.floor(age/1000))+'s':'—';
    card.querySelector('#marketId').textContent=current?.round?
      (stale?'Last seen':current.source)+' · '+current.round:'Waiting for game';
  }
  window.desktop.onState(s=>{
    current=s?.market;
    tick();
    positions.replaceChildren();
    const line=(text,color)=>{
      const div=document.createElement('div');
      div.style.color=color;div.textContent=text;positions.append(div);
    };
    if(!current?.round){line('Start capture in Live view to see the countdown and verified bets.','#a5b9cf');return;}
    for(const leg of current.legs){
      const lay=leg.side==='lay';
      line((lay?'Lay':'Back')+' · P'+leg.number+' — '+(leg.amount>0?amount(leg.amount):'Stake unavailable')+
        (leg.price?' @ '+leg.price:''),lay?'#ffaac2':'#8ccaff');
      if(lay)line('Liability '+(leg.price&&leg.amount?amount(leg.amount*(leg.price-1)):'unavailable'),'#bccada');
    }
    if(current.pending)line('Receipt pending verification','#ffce77');
    else if(!current.legs.length)line(current.unavailable?'Receipts unavailable':'No verified bets this round','#a5b9cf');
  });
  setInterval(tick,250);
});

if(location.pathname==='/overview.html')document.addEventListener('DOMContentLoaded',()=>{
  const box=document.createElement('div');
  box.id='sessionOverview';
  box.innerHTML=`<style>
    #sessionOverview{font-size:14px;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
    #sessionOverview section{padding:12px;margin-bottom:10px}
    #sessionOverview .heading,#sessionOverview .pairLine{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:3px 10px}
    #sessionOverview h2{margin:0;color:#a6b7ca;font-size:12px;letter-spacing:1px;text-transform:uppercase}
    #sessionOverview .pairLine{color:#abbacc;margin-top:6px}
    #sessionOverview .pairLine span:last-child{color:#edf4ff;margin-left:auto;text-align:right}
    #sessionOverview .heading strong{font-size:13px;color:#ffce77}
    #sessionOverview .good{color:#76ddb0!important}
    #sessionOverview .bad{color:#ff8686}
    #sessionOverview #netValue{font-size:23px;font-weight:700}
    #sessionOverview progress{appearance:none;display:block;width:100%;height:6px;margin:5px 0 10px;border:0}
    #sessionOverview progress::-webkit-progress-bar{background:#293646;border-radius:6px}
    #sessionOverview progress::-webkit-progress-value{background:var(--bar);border-radius:6px}
    #sessionOverview details{margin-top:9px;padding:9px;border:1px solid #33475e;background:#101924;border-radius:8px}
    #sessionOverview summary{color:#b2d3ff;font-weight:600;cursor:pointer}
    #sessionOverview time{font-size:12px;color:#afc1d5}
    #sessionOverview article{padding:8px 0;border-top:1px solid #304153;margin-top:7px}
    #sessionOverview button{background:#263649;border:1px solid #344b65;border-radius:7px;padding:6px 14px;color:#dcecff;font-weight:600}
    #sessionOverview #reasonText{margin-top:7px}
    #sessionOverview #logItems{max-height:240px;overflow:auto}
  </style>
  <section class="panel"><div class="heading"><h2>Playing session</h2><strong id="sessionState"></strong></div>
    <div id="sessionBody"><div class="pairLine">Net this session <b id="netValue"></b></div>
    <div id="sessionMeters"></div><div id="balances"></div></div></section>
  <section class="panel"><div class="heading"><h2>Auto-click in game</h2><strong id="playState"></strong></div>
    <div id="reasonText"></div>
    <details id="eventsLog"><summary>Activity log · <time id="ageText"></time></summary><div id="logItems"></div></details></section>
  <section class="panel"><div class="heading"><h2>Your limits</h2><button id="editOverview">Edit…</button></div>
    <div id="limitValues"></div></section>`;
  document.getElementById('ui').firstElementChild.after(box);
  const el=id=>box.querySelector('#'+id);
  el('editOverview').onclick=()=>window.desktop.side('editLimits');
  const money=n=>n==null?'—':'₹'+Number(n).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2});
  const yes=v=>v?'On':'Off';
  function pair(root,label,value){
    const row=document.createElement('div');
    row.className='pairLine';
    for(const text of [label,value]){
      const part=document.createElement('span');part.textContent=text;row.append(part);
    }
    root.append(row);
    return row.lastChild;
  }
  let last,started,timeText,timeProgress,minutesLimit,logKey;
  function tick(){
    el('ageText').textContent=last?'Updated '+Math.max(0,Math.floor((Date.now()-last)/1000))+'s ago':'No updates yet';
    if(!started||!timeText)return;
    const mins=Math.max(0,(Date.now()-started)/60000);
    timeText.textContent=Math.floor(mins)+' min'+(minutesLimit?' of '+minutesLimit+' min':'');
    timeProgress.value=minutesLimit?Math.min(1,mins/minutesLimit):0;
  }
  window.desktop.onState(s=>{
    if(!s?.settings)return;
    const ses=s.session,st={...s.settings,...ses?.limits},net=s.sessionStatus?.net;
    el('sessionState').textContent=ses?'Active':'Inactive';
    el('sessionState').classList.toggle('good',!!ses);
    el('sessionBody').hidden=!ses;
    started=ses?.startedAt;
    if(ses){
      el('netValue').textContent=net==null?'—':(net<0?'−':net>0?'+':'')+money(Math.abs(net));
      el('netValue').className=net<0?'bad':net>0?'good':'';
      const meters=el('sessionMeters');meters.replaceChildren();
      function meter(label,used,limit,color){
        const text=pair(meters,label,limit?money(used)+' of '+money(limit):'Off');
        const bar=document.createElement('progress');bar.max=1;
        bar.value=limit?Math.min(1,used/limit):0;
        bar.setAttribute('aria-label',label);bar.style.setProperty('--bar',color);meters.append(bar);
        return [text,bar];
      }
      meter('Stop-loss used',Math.max(0,-net),st.lossLimit,'#f47d80');
      meter('Profit target',Math.max(0,net),st.profitTarget,'#69d4a7');
      minutesLimit=st.timeLimitMin;
      [timeText,timeProgress]=meter('Time',0,0,'#86baff');
      const balances=el('balances');balances.replaceChildren();
      pair(balances,'Started with',money(ses.startBalance));
      pair(balances,'Balance now',money(ses.balance));
      pair(balances,'Rounds since start',s.sessionRounds);
    }
    const limits=el('limitValues');limits.replaceChildren();
    for(const [k,v] of [['Budget',st.budget?money(st.budget):'Off'],['Stop-loss',st.lossLimit?money(st.lossLimit):'Off'],
      ['Profit target',st.profitTarget?money(st.profitTarget):'None'],['Time limit',st.timeLimitMin?st.timeLimitMin+' min':'None'],
      ['2× target',yes(st.riskControls?.target2x!==false)],['Loss check',st.riskControls?.afterSettlement?'After settlement':'Before submission'],
      ['Alarm sound',yes(st.alarmSound!==false)],['Auto-reconnect',yes(st.autoReconnect!==false)]])pair(limits,k,v);
    const events=s.events||[],event=events.find(e=>e.source===(s.localCapture?'Phone':'Desktop'));
    const hold=s.autoClick?.review,reason=event?.reason||'';
    last=event?.at;
    const paused=/paused after (a )?loss/i.test(reason);
    el('playState').textContent=hold?'Check My Bet':paused?'Paused after loss':!st.autoClick?'Off':s.localCapture?'Phone disarmed':event?'Desktop update':'Not armed';
    el('reasonText').textContent=hold?'Review round '+hold.receipt.marketRound+' in Controls.':
      event?event.source+' · '+reason:st.autoClick?'Phone Auto-click requires Live view.':'Auto-click is disabled.';
    const key=JSON.stringify(events);
    if(key!==logKey){
      logKey=key;
      const log=el('logItems');log.replaceChildren();
      if(!events.length)log.textContent='No activity recorded yet.';
      for(const e of events){
        const row=document.createElement('article'),time=document.createElement('time'),body=document.createElement('div');
        time.textContent=new Date(e.at).toLocaleTimeString()+' · '+e.source+(e.round?' · '+e.round:'');
        body.textContent=e.reason;row.append(time,body);log.append(row);
      }
    }
    tick();
  });
  setInterval(tick,1000);
});
