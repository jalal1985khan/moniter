// Display only. The journal belongs to this window and is discarded on exit.
(() => {
  const host = document.querySelector('play-activity');
  const root = host.attachShadow({mode:'open'});
  root.innerHTML = `
    <style>
      :host{display:block;min-width:0;margin-top:8px;color:#e8eef5;font:12px/1.45 -apple-system,system-ui,sans-serif;--tone:#a7caff}
      :host([overlay]){position:relative;z-index:8;flex:none;margin:0 0 7px}
      :host([tone="good"]){--tone:#7de2b1}
      :host([tone="warn"]){--tone:#ffcf79}
      :host([tone="error"]){--tone:#ff9990}
      details{border-radius:8px;background:#101924;border:1px solid #304052}
      summary{display:flex;align-items:center;flex-wrap:wrap;gap:3px 8px;padding:7px 9px;cursor:pointer;list-style:none}
      summary::-webkit-details-marker{display:none}
      summary:hover{background:#ffffff08}
      summary:focus-visible{outline:2px solid #6eafff;border-radius:7px}
      strong{color:var(--tone);font-size:12px}
      strong::before{content:'';display:inline-block;width:7px;height:7px;background:currentColor;border-radius:50%;margin-right:6px}
      #reason{order:3;flex:1 1 100%;overflow-wrap:anywhere}
      #age,time,small{font-size:11px;color:#acc0d4;font-variant-numeric:tabular-nums}
      #age{order:4}
      b{margin-left:auto;color:#bad7fc;font-weight:600;white-space:nowrap}
      b::after{content:' ▾'} details[open] b::after{content:' ▴'}
      section{padding:0 10px 6px;background:#101924;border-radius:0 0 8px 8px}
      :host([overlay]) section{position:absolute;top:calc(100% - 2px);right:0;width:min(460px,100%);box-sizing:border-box;border:1px solid #304052;box-shadow:0 14px 30px #0008}
      header{display:flex;align-items:center;justify-content:space-between;padding:7px 0}
      button{font:inherit;color:#bad7fc;background:none;border:0;cursor:pointer}
      ol{padding:0;margin:0;list-style:none;max-height:min(35vh,260px);overflow:auto;overscroll-behavior:contain;user-select:text;-webkit-user-select:text}
      li{border-top:1px solid #293645;padding:7px 0;overflow-wrap:anywhere}
      .math{margin-top:5px;border:1px solid #304052;border-radius:6px}
      .math summary{color:#a7caff;font-weight:600}
      .math summary::before{content:'▸'} .math[open] summary::before{content:'▾'}
      .math div{padding:5px 8px;border-top:1px solid #293645;font-variant-numeric:tabular-nums}
      .math div:last-child{color:#ffda93}
      time{display:block;margin-bottom:2px}
      @media(min-width:550px){
        :host([overlay]) #reason{order:0;flex:1 1 100px;white-space:nowrap;text-overflow:ellipsis;overflow:hidden}
        :host([overlay]) #age{order:0}
      }
    </style>
    <details><summary><strong>Starting</strong><span id="reason">Connecting to monitor</span><span id="age"></span><b>Activity log</b></summary>
    <section><header><small>Latest activity · local time</small><button type="button">Clear log</button></header><ol aria-label="Auto-click activity"></ol></section></details>`;
  const el = selector => root.querySelector(selector);
  let state, previous = '', lastEvent = '', initialized = false;
  const seconds = t => Math.max(0, Math.floor((Date.now() - t) / 1000));
  function log(label, message, round, at = Date.now()) {
    const key = JSON.stringify([label, message, round]);
    if (key === lastEvent) return;
    lastEvent = key;
    const row = document.createElement('li'), time = document.createElement('time');
    time.textContent = new Date(at).toLocaleTimeString('en-GB') + (round ? ' · Round ' + round : '');
    row.append(time, document.createTextNode(label + ' · ' + message));
    const list = el('ol');
    list.prepend(row);
    if (list.children.length > 60) list.lastElementChild.remove();
  }
  // Keep snapshots in this window only. Later receipt steps update the same decision.
  let previousReport, panel;
  function report(r) {
    if (!r?.at || !Array.isArray(r.lines) || !r.lines.length) return;
    const key = JSON.stringify([r.round,r.at]);
    const list = el('ol');
    if (previousReport !== key) {
      previousReport = key;
      const row = document.createElement('li'), time = document.createElement('time');
      time.textContent = new Date(r.at).toLocaleTimeString('en-GB')+' · Round '+r.round;
      panel = document.createElement('details');
      panel.className = 'math';
      panel.append(document.createElement('summary'));
      row.append(time,panel);
      list.prepend(row);
      if(list.children.length>60) list.lastElementChild.remove();
    }
    if (!panel?.isConnected) return;
    const count = panel.children.length-1;
    if(count===r.lines.length) return;
    panel.firstChild.textContent = 'Calculations ('+r.lines.length+') · '+r.lines.at(-1);
    for(const line of r.lines.slice(count)) {
      const div = document.createElement('div');
      div.textContent = line;
      panel.append(div);
    }
  }
  function status(s) {
    if (!s) return ['Offline','Waiting for the local monitor.','error'];
    if (s.hold && s.action?.error?.includes('Check My Bet.') && !s.action.error.includes('Auto-click paused')) return ['Paused',s.action.error,'warn'];
    if (s.hold) return ['Paused', (s.reviewRound ? 'Earlier round ' + s.reviewRound + ' · ' : '') + (({
      'combination-incomplete': 'Combination incomplete · '+(s.reviewMatched??0)+'/'+(s.reviewCount??'?')+' receipts verified. Check My Bet.',
      'backend-review': 'An earlier server wager needs review. Check My Bet in the sidebar.',
      'unmatched-result':'Earlier bet unresolved. Check My Bet, then review it in the sidebar.',
      'interrupted-submission':'Submission interrupted. Check My Bet.',
      'unconfirmed-submission':'No receipt confirmed. Check My Bet.',
    })[s.holdReason] || 'Check the previous wager in My Bet.'), 'warn'];
    if (s.phase === 'receipt') return ['Verifying','Waiting for the My Bet receipt.','warn'];
    if (s.phase === 'preparing') return ['Approved','Preparing the bet slip.','good'];
    if (!s.backend) return ['Offline','No backend configured.','error'];
    if (s.sessionIssue) return ['Retrying','Could not sync the backend session.','error'];
    if (s.capture === 'stopped') return ['Idle','Capture is stopped.'];
    if (s.observationIssue) return ['Retrying',s.observationIssue,'error'];
    if (s.capture === 'error') return ['Error','Game capture failed.','error'];
    if (!s.configured) return ['Off','Auto-click is disabled.'];
    if (!s.session) return ['Waiting','No active session.'];
    if (!s.enabled) return ['Waiting','Auto-click is not armed for this session.'];
    if (s.capture === 'stale' || (s.lastAcceptedAt && seconds(s.lastAcceptedAt) >= 15))
      return ['Stale','No recent game updates. Check the game window.','warn'];
    if (!s.lastAcceptedAt || !s.round) return ['Waiting','Waiting for a readable game round.'];
    if (s.riskBlocked && s.action?.error) return ['Skipped',s.action.error+' No bet submitted. Monitoring continues.','warn'];
    if (s.decisionStarted && seconds(s.decisionStarted) >= 2) return ['Checking','Waiting for the decision API.'];
    const a = s.action;
    if (a?.round === s.round && a.at) {
      if (a.note) return ['Reviewed',a.note,'good'];
      if (a.ok && a.combination) return ['Confirmed',a.combination+' · Waiting for result.','good'];
      if (a.ok && a.number) return ['Confirmed', (a.side === 'lay' ? 'Lay' : 'Back') + ' P' + a.number + ' · ₹' + a.amount + ' · Waiting for result.','good'];
      if (a.stop) return ['Stopped',a.error || 'Session limit reached.','warn'];
      if (a.error) {
        if (a.skipped && !a.attempted && !a.failed) return ['Skipped',a.error,'warn'];
        if (a.failed || a.attempted || /failed|unavailable|invalid or mismatched|expired|timed out|timeout|backend answered/i.test(a.error)) return ['Error',a.error,'error'];
        return [s.waiting || /paused/i.test(a.error) ? 'Paused' : /waiting/i.test(a.error) ? 'Waiting' : 'Skipped',a.error,'warn'];
      }
    }
    return s.waiting ? ['Paused','Waiting for the configured prediction hits.','warn'] : ['Waiting','No decision yet for this round.'];
  }
  function render() {
    const [label, message, tone] = status(state);
    const round = state?.hold ? state.reviewRound : state?.round;
    const key = JSON.stringify([label,message,round]);
    if (previous !== key) {
      previous = key;
      host.setAttribute('tone',tone || 'info');
      el('strong').textContent = label;
      el('#reason').textContent = message;
      el('summary').title = message;
      log(label,message,round);
    }
    const age = state?.lastAcceptedAt;
    el('#age').textContent = state?.observationIssue ? 'Update failed' : age && state.capture !== 'stopped' ? 'Last update ' + seconds(age) + 's ago' : '';
  }
  el('button').onclick = () => { el('ol').replaceChildren(); lastEvent = ''; previous = ''; render(); };
  window.desktop.onState(s => {
    const next = s?.activity;
    if (next?.observationIssue && next.observationIssue !== state?.observationIssue)
      log('Retrying', next.observationIssue, next.round);
    if (next?.sessionIssue && !state?.sessionIssue)
      log('Retrying', 'Could not sync the backend session.', next.round);
    if (next?.lastAcceptedAt && (!state?.lastAcceptedAt || state.observationIssue))
      log('Connected', 'Backend accepted the game reading.', next.round, next.lastAcceptedAt);
    // A new round can arrive while the previous slip is being checked.
    const action = next?.action;
    if (action?.skipped && action.round !== next.round && action.at !== state?.action?.at)
      log('Skipped', action.error, action.round, action.at);
    // Do not displace the activity history with identical risk skips every second.
    if (!next?.riskBlocked || !state?.riskBlocked || next.round!==state.round ||
        next.action?.error!==state.action?.error) report(next?.calculation);
    if(next?.hold && (!state?.hold || state.reviewRound!==next.reviewRound || state.holdReason!==next.holdReason)) {
      const receipt = next.reviewPositions?.map((leg,i)=>
        leg.side+' P'+leg.number+' ₹'+leg.amount+' @ '+leg.price+' ('+
        (i<next.reviewMatched?'verified':'unverified')+')').join(', ') ||
        (next.reviewNumber ? (next.reviewSide||'unknown side')+' P'+next.reviewNumber+' ₹'+(next.reviewAmount??'?') : 'No local receipt details');
      log('Recovery',receipt+'. New decisions blocked pending review. A recent winner cannot settle another round.',next.reviewRound);
    }
    initialized = true;
    state = next;
    render();
  });
  setInterval(() => { if (initialized) render(); }, 1000);
})();
