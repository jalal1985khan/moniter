// Gecko.v2 Build. Opens the game in a Chrome window it controls, reads each finished round
// from the "Last Result" row, streams a live view of the game, and tracks your playing session
// against the budget, stop-loss, profit target and time limit you set. It never bets or types; its only click is the game's Reconnect button after an inactivity disconnect (optional),
// or bets in the game.
const {validBasket,executeBasket}=require('./lib/position-executor');
const {journal,classify}=require('./lib/execution-journal');
const http = require('http');
const { randomUUID } = require('node:crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const V32 = require('./lib/game');
const Clicker = require('./lib/clicker');
const { evaluateBankrollLimits, decideAutoBet } = require('./lib/edge');

// True chances counted exactly over every possible deal. Half the 32 cards are odd (7, 9, J, K),
// so each player's first total is odd exactly half the time.
function exactOdds() {
  const e = V32.exact(), odd = {};
  for (const p of V32.PLAYERS) odd[p] = 0.5;
  return { win: e.win, odd, rounds: e.deals, deals: e.deals, exact: true };
}
const { createStore } = require('./lib/store');

const PUBLIC_DIR = path.join(__dirname, 'public');
const CAPTURE_SCRIPT = path.join(__dirname, 'lib', 'capture.js');
const STAY_VISIBLE_SCRIPT = path.join(__dirname, 'lib', 'stay-visible.js');
const KEEP_RUNNING_ARGS = [
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling',
];
const STATIC = {
  '/gecko.png': ['gecko.png','image/png'],
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/charts.js': ['charts.js', 'text/javascript; charset=utf-8'],
};
const MAX_SENT_ROUNDS = 5000;
const SYNC_SOURCE = /^[a-f0-9-]{36}$/;
const SYNC_ROUND = /^[a-z0-9_-]{1,40}$/i;
const QUOTE_MISSES = new Set(['capture-gap', 'batched-results', 'ambiguous-market', 'expired-quote', 'unreadable-clock', 'no-open-price']);
const CAPTURE_GAP_REASONS = new Set(['disconnect', 'missing-result-strip', 'restart-overlap', 'result-strip-overlap', 'unchanged-result-strip', 'capture-timeout']);

function syncQuote(quote, resultTime) {
  if (!quote || typeof quote.round !== 'string' || !SYNC_ROUND.test(quote.round) ||
      !Number.isSafeInteger(quote.t) || quote.t < 0 || quote.t > resultTime ||
      !Number.isInteger(quote.remaining) || quote.remaining < 6 || quote.remaining > 30) return null;
  const back = Object.fromEntries(V32.PLAYERS.map(player => [player, quote.back?.[player]]));
  if (!Object.values(back).every(value => Number.isFinite(value) && value > 1 && value < 1000)) return null;
  const result = { round: quote.round, t: quote.t, remaining: quote.remaining, back };
  if(V32.PLAYERS.every(n=>Number.isFinite(quote.lay?.[n])&&quote.lay[n]>1&&quote.lay[n]<1000))
    result.lay=Object.fromEntries(V32.PLAYERS.map(n=>[n,quote.lay[n]]));
  const paper = quote.paper;
  if (paper?.version === 1 && paper.action === 'pick' && V32.isPlayer(paper.number) && paper.price === back[paper.number]) {
    result.paper = { version: 1, action: 'pick', number: paper.number, price: paper.price };
    if (Number.isFinite(paper.commissionPct) && paper.commissionPct >= 0 && paper.commissionPct <= 100) {
      result.paper.commissionPct = paper.commissionPct;
    }
  } else if (paper?.version === 1 && paper.action === 'skip') {
    result.paper = { version: 1, action: 'skip' };
    if (Object.values(V32.PAPER_SKIP_REASONS).includes(paper.reason)) result.paper.reason = paper.reason;
  }
  return result;
}

function createMonitor({
  port = 4331,
  dataDir = path.join(__dirname, 'data'),
  store = createStore(dataDir),
  profileDir = path.join(__dirname, 'browser-profile'),
  headless = false,
  embedded = null,
  apiKey = null,
  dataOnly = false,
  launch = null, // Tests pass their own browser launcher.
  demo = false, // Serves /demo, a practice table used only by the end-to-end tests.
  staleMs = 150000, // No new round for this long while live = warn on the dashboard.
  odds = exactOdds(),
  autoClickRandom = Math.random,
  observationState = null,
  decideAutoClick = null,
  backendPlay = null,
  backendReview = null,
  backendExecution = null,
} = {}) {
  let settings = store.loadSettings();
  let rounds = store.loadRounds();
  let session = store.loadSession();
  let desktopAutoClickSession = backendPlay && session?.remoteId && session.settings?.autoClick ? session : null;
  const autoClickEnabled = () => !!settings?.autoClick &&
    (!embedded || (!!session?.active && desktopAutoClickSession === session));
  let practice = store.loadPractice();
  if (!observationState && practice?.active && (practice.marketRound || practice.nextOdds)) {
    practice = { ...practice, marketRound: null, nextOdds: null };
    store.savePractice(practice);
  }
  let tableOdds = store.loadTableOdds(); // The latest odds read from the table: {back, lay, odd, even, at}. // Practice autoplay: pretend bets scored on real results.
  const imported = new Set(rounds.map(row => row.syncId).filter(Boolean));
  let url = store.loadUrl();
  let observedCard32 = false;
  const usesRidersCard32 = () => observedCard32 || /^https?:\/\/(?:www\.)?ridersexch\.com\/casino\/card32(?:[/?#]|$)/i.test(url);
  let capture = { status: 'stopped', note: 'Enter the game address and click Start capture.', lastSnapshotAt: 0, lastRoundAt: 0, round: null, balance: null, timer: null, side: null };
  let lastStrip = null; // The "Last Result" row as last read, in page order.
  let pendingGapReason = null, lastReadableStripAt = 0;
  let briefStripLossAt = null;
  let stripGapTiming = null;
  let context = null, stopping = false, gamePage = null, gameFrame = null;
  let clickInProgress = false, captureGeneration = 0;
  const receiptHoldMessage = backendPlay
    ? 'Auto-click paused. Check My Bet, then choose Review previous bet in the sidebar.'
    : 'Auto-click paused: the last submission or its result could not be verified. Check My Bet before turning Auto-click off and back on.';
  const {ledger,reviewRow,reviewHistory}=require('./lib/confirmed-bets');
  const receipts = ledger(store);
  const betTracking = store.loadBetTracking();
  const executionLog=journal(betTracking, data=>store.saveBetTracking(data),backendExecution);
  executionLog.recover();
  function holdBetForReview(reason, receipt = null, backendHold = null) {
    if (backendPlay) {
      betTracking.review = { id: randomUUID(), reason, receipt, backendHold };
      store.saveBetTracking(betTracking);
    }
    settings ||= {};
    settings.autoClickReceiptHold = true;
    settings.autoClickReceiptHoldReason = reason;
    store.saveSettings(settings);
  }
  if (betTracking.submitting) {
    holdBetForReview('interrupted-submission', betTracking.submission);
    delete betTracking.submission;
    betTracking.submitting = false;
    store.saveBetTracking(betTracking);
  }
  // Restore the journal first if the app closed between the two file writes.
  if (backendPlay && betTracking.review) {
    settings ||= {};
    settings.autoClickReceiptHold = true;
    settings.autoClickReceiptHoldReason = betTracking.review.reason;
  } else if (backendPlay && settings?.autoClickReceiptHold) {
    // Earlier versions kept the reason only. Never infer a receipt from the latest pick.
    holdBetForReview(settings.autoClickReceiptHoldReason || 'unknown');
  }
  let calculation = null;
  function recordStep(round, text) {
    if (calculation?.round === round && calculation.lines.length < 100)
      calculation.lines.push(String(text).slice(0,350));
  }
  let lastAutoClickRound = null, lastAutoClickAction = settings?.autoClickReceiptHold
    ? { ok: false, error: receiptHoldMessage } : null, autoClicking = false;
  let timedRound = null, market = null;
  let lastConfirmedAutoBet = null;
  let roundQuote = null, ambiguousQuote = false;
  let quotedMarketClosedAt = null, nextMarketRound = null;
  let openPriceWithoutClock = false;
  let settledQuoteRound = null;
  const unchangedStripMarkets = new Set();
  let autoClickWaitingForPrediction = !!(settings && settings.autoClickWaitingForPrediction);
  const recoveryTarget = () => settings?.autoClickRecoveryTarget ?? 2;
  let autoClickRecoveryHits = 0;
  const pendingConfirmedBets = betTracking.pending;
  const clients = new Set(), viewers = new Set();
  let frame = null, castPage = null, castSession = null, lastFrameAt = 0, grabbing = false;
  let zeroSince = 0;

  if (observationState) {
    ({
      capture, lastStrip, pendingGapReason, lastReadableStripAt, briefStripLossAt, stripGapTiming,
      market, roundQuote, ambiguousQuote, quotedMarketClosedAt, nextMarketRound, openPriceWithoutClock,
      settledQuoteRound,
    } = observationState);
    zeroSince = observationState.zeroSince ?? 0;
    for (const round of observationState.unchangedStripMarkets) unchangedStripMarkets.add(round);
  }

  // ---------------------------------------------------------------- state sent to the page
  function currentPaperQuote() {
    return capture.status === 'live' && roundQuote && !ambiguousQuote && !nextMarketRound &&
      market?.round === roundQuote.round && market.remaining > 5 ? roundQuote : null;
  }

  function state() {
    const values = rounds.slice(-MAX_SENT_ROUNDS);
    return {
      settings, configured: !!settings, url, capture, odds,
      session: session && { ...session, status: V32.sessionStatus(settings || {}, session) },
      sessionRounds: session && session.active ? rounds.filter(r => r.t >= session.startedAt).length : 0,
      total: rounds.length,
      paperRevision: currentPaperQuote()?.t ?? null,
      liveValues: capture.startedAt ? rounds.filter(r => r.t >= capture.startedAt).map(r => r.n) : [],
      values: values.map(r => r.n),
      gaps: values.map((r, i) => (r.gap ? i : -1)).filter(i => i >= 0),
      recent: rounds.slice(-40).reverse(),
      pastSessions: store.loadFinishedSessions().slice(-30).reverse(),
      practice, practiceMethods: [V32.AUTO, ...Object.keys(V32.SYSTEMS)], tableOdds,
      autoClick: {
        unsettled: !!(pendingConfirmedBets.length || betTracking.submitting || clickInProgress || settings?.autoClickReceiptHold),
        phase: betTracking.submitting ? 'receipt' : autoClicking && clickInProgress ? 'preparing' : null,
        configured: !!settings?.autoClick,
        enabled: autoClickEnabled(),
        number: (settings && settings.autoClickNumber) || 'auto',
        amount: (settings && settings.autoClickAmount > 0) ? settings.autoClickAmount : null,
        pauseAfterLoss: !!(settings && settings.autoClickPauseAfterLoss),
        recoveryTarget: recoveryTarget(),
        waitingForPrediction: autoClickWaitingForPrediction,
        receiptHold: !!settings?.autoClickReceiptHold,
        review: betTracking.review || null,
        receiptHoldReason: settings?.autoClickReceiptHold ? settings.autoClickReceiptHoldReason : null,
        confirmed: receipts.summary(session,capture.round),
        reviewedAt: betTracking.lastReview?.at??null,
        calculation,
        lastAction: lastAutoClickAction,
        lastConfirmedBet: lastConfirmedAutoBet,
      },
    };
  }
  let broadcastTimer = null;
  function broadcast() {
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null;
      const msg = `data: ${JSON.stringify(state())}\n\n`;
      for (const res of clients) res.write(msg);
    }, 100);
  }
  function setAutoClickWaitingForPrediction(waiting) {
    autoClickWaitingForPrediction = !!waiting;
    if (settings) {
      settings.autoClickWaitingForPrediction = autoClickWaitingForPrediction;
      store.saveSettings(settings);
    }
  }
  function trackBetResult(result, number, amount, afterRoundCount, marketRound, side = 'back', observedAt = Date.now()) {
    const betSide = side === 'lay' ? 'lay' : 'back';
    if (result.ok && rounds.length === afterRoundCount) {
      pendingConfirmedBets.push({number: Number(number), amount: Number(amount), side: betSide, afterRoundCount,
        ...(backendPlay ? { marketRound, observedAt } : usesRidersCard32() ? { marketRound: marketRound ?? null } : {})});
    } else if (result.unconfirmed || result.ok) {
      holdBetForReview(result.ok ? 'unmatched-result' : 'unconfirmed-submission',
        betTracking.submission || { number, amount, side: betSide, marketRound, observedAt });
    }
    if (betTracking.submitting || result.ok) {
      betTracking.submitting = false;
      delete betTracking.submission;
      store.saveBetTracking(betTracking);
    }
  }
  function settleConfirmedBets(rows) {
    if (!rows.length) return;
    let history = rounds.map(x => x.n);
    const pendingBefore = pendingConfirmedBets.length;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i], roundIndex = rounds.length + i;
      const wasWaiting = autoClickWaitingForPrediction;
      const signal = wasWaiting ? V32.autoPrediction(history.slice(-1000)) : {};
      let lost = false, unknown = false;
      for (let j = pendingConfirmedBets.length - 1; j >= 0; j--) {
        const bet = pendingConfirmedBets[j];
        if (roundIndex < bet.afterRoundCount) continue;
        pendingConfirmedBets.splice(j, 1);
        const betSide = bet.side === 'lay' ? 'lay' : 'back';
        const requiresMarketId = Object.hasOwn(bet, 'marketRound') || usesRidersCard32();
        if (row.gap || (requiresMarketId && (!bet.marketRound || row.quote?.round !== bet.marketRound))) unknown = true;
        else if (betSide === 'lay' ? row.n === bet.number : row.n !== bet.number) lost = true;
      }
      if (unknown) {
        holdBetForReview('unmatched-result');
        lastAutoClickAction = { at: Date.now(), ok: false, error: receiptHoldMessage };
      }
      const gate = V32.advanceAutoClickLossGate(wasWaiting, {
        pauseAfterLoss: !!(settings && settings.autoClickPauseAfterLoss),
        loss: lost, unknown, prediction: signal.number, result: row.n, gap: !!row.gap,
      });
      if (gate.paused) {
        autoClickRecoveryHits = 0;
        if (!autoClickWaitingForPrediction) setAutoClickWaitingForPrediction(true);
        lastAutoClickAction = {
          at: Date.now(), ok: false, number: null, amount: null,
          error: settings?.autoClickReceiptHold
            ? receiptHoldMessage
            : `Auto-click paused after a loss. Prediction hits: 0/${recoveryTarget()}.`,
        };
      } else if (gate.matched) {
        autoClickRecoveryHits++;
        if (autoClickRecoveryHits >= recoveryTarget()) {
          autoClickRecoveryHits = 0;
          setAutoClickWaitingForPrediction(false);
          lastAutoClickAction = {
            at: Date.now(), ok: true, number: null, amount: null,
            error: null,
            note: 'Prediction target reached. The loss pause has cleared.',
          };
        } else {
          lastAutoClickAction = {
            at: Date.now(), ok: false, number: null, amount: null,
            error: `Auto-click paused after a loss. Prediction hits: ${autoClickRecoveryHits}/${recoveryTarget()}.`,
          };
        }
      } else if (!gate.waiting && autoClickWaitingForPrediction) {
        autoClickRecoveryHits = 0;
        setAutoClickWaitingForPrediction(false);
      }
      history.push(row.n);
    }
    if (pendingConfirmedBets.length !== pendingBefore) store.saveBetTracking(betTracking);
  }
  const setCapture = patch => { capture = { ...capture, ...patch }; broadcast(); };

  // ---------------------------------------------------------------- session and limits
  function saveSession() { store.saveSession(session); }
  function raiseLimitAlarm(reached, reason = null) {
    if (!session || !session.active || !reached) return;
    const isTarget2x = reached === 'target2x';
    const kind = isTarget2x ? 'target' : reached;
    if (!['loss', 'target', 'time'].includes(kind)) return;
    const st = V32.sessionStatus(settings || {}, session);
    if (!session.alarm || session.alarm.kind !== kind || (isTarget2x && !session.alarm.target2x)) {
      session.alarm = {
        kind,
        ...(isTarget2x ? { target2x: true } : {}),
        ...(reason ? { reason } : {}),
        at: Date.now(),
        acknowledged: false,
        net: st ? st.net : (session.balance != null && session.startBalance != null ? session.balance - session.startBalance : null),
        minutes: st ? st.minutes : (session.startedAt ? (Date.now() - session.startedAt) / 60000 : 0),
      };
      saveSession();
    }
  }
  function checkLimits() {
    if (backendPlay) return;
    if (!session || !session.active || !settings) return;
    const st = V32.sessionStatus(settings, session);
    if (st && st.reached) {
      raiseLimitAlarm(st.reached);
      return;
    }
    const bal = session.balance ?? capture.balance;
    if (settings.riskControls?.target2x!==false && Number.isFinite(session.startBalance) && session.startBalance > 0 &&
        Number.isFinite(bal) && bal >= session.startBalance * 2) {
      raiseLimitAlarm('target2x', '2x bankroll target reached.');
      if (embedded) desktopAutoClickSession = null;
    }
  }
  const limitTimer = setInterval(() => { if (session && session.active) { checkLimits(); broadcast(); } }, 5000);

  function startSession(body = {}) {
    if (!settings) return { ok: false, error: 'Set your budget and stop-loss first (⚙ Settings).' };
    if (session && session.active) return { ok: false, error: 'A session is already running.' };
    const typed = body.startBalance === '' || body.startBalance == null ? null : Number(body.startBalance);
    if (typed != null && !(Number.isFinite(typed) && typed >= 0)) return { ok: false, error: 'Enter your balance as a number.' };
    const startBalance = typed != null ? typed : capture.balance;
    if (startBalance == null) return { ok: false, error: 'Your balance could not be read from the game yet. Type it in to start.' };
    const t0 = Date.now();
    session = { active: true, startedAt: t0, startBalance, balance: startBalance, balanceFrom: typed != null ? 'typed' : 'game', alarm: null, settings: { ...settings }, balances: [{ t: t0, b: startBalance }] };
    if (backendPlay) session.remoteId = body.remoteId;
    if (embedded) {
      desktopAutoClickSession = settings.autoClick ? session : null;
      timedRound = null;
      lastConfirmedAutoBet = null;
      if (!settings.autoClickReceiptHold && !autoClickWaitingForPrediction) lastAutoClickAction = null;
    }
    saveSession(); broadcast();
    return { ok: true };
  }
  function setBalance(value, from) {
    if (!session || !session.active || !Number.isFinite(value)) return;
    if (session.balance === value) return;
    session.balance = value; session.balanceFrom = from;
    // Every change, for the win/loss charts (the newest 5,000).
    (session.balances = session.balances || []).push({ t: Date.now(), b: value });
    if (session.balances.length > 5000) session.balances.splice(0, session.balances.length - 5000);
    checkLimits(); saveSession(); broadcast();
  }
  function endSession(reason = 'ended') {
    if (!session || !session.active) return { ok: false, error: 'No session is running.' };
    const st = V32.sessionStatus(settings || {}, session);
    const { balances, ...rest } = session;
    const done = {
      ...rest, active: false, endedAt: Date.now(), reason, net: st ? st.net : null,
      rounds: rounds.filter(r => r.t >= session.startedAt).length
    };
    store.addFinishedSession(done);
    session = null;
    if (embedded) desktopAutoClickSession = null;
    // Practice autoplay runs with the session: ending the session stops it.
    if (practice && practice.active) { practice = { ...practice, active: false, stopped: 'session', stoppedAt: Date.now() }; store.savePractice(practice); }
    store.saveSession(null);
    broadcast();
    return { ok: true };
  }

  // ---------------------------------------------------------------- snapshots from the game
  function onSnapshot(snap, observedAt = Date.now()) {
    if (!snap || typeof snap !== 'object') return;
    const now = observedAt;
    // The address entered at startup may be the lobby. Use only the host-checked table flag.
    observedCard32 = snap.ridersCard32 === true;
    const observedRound = snap.round ? String(snap.round).slice(0, 40) : null;
    const roundChanged = !!(observedRound && observedRound !== capture.round);
    const patch = { lastSnapshotAt: now };
    if (snap.round) patch.round = String(snap.round).slice(0, 40);
    if (snap.disconnected || snap.marketClosed || roundChanged || snap.timer !== undefined) {
      patch.timer = snap.disconnected ? null : snap.marketClosed ? 0 : snap.timer ?? null;
      patch.timerAt = now;
    }
    const o = snap.odds;
    const okTable = t => t && V32.PLAYERS.every(p => Number(t[p]) > 1 && Number(t[p]) < 1000);
    if (o && (okTable(o.back) || okTable(o.odd))) {
      const pick = t => (okTable(t) ? Object.fromEntries(V32.PLAYERS.map(p => [p, Number(t[p])])) : null);
      const next = { back: pick(o.back), lay: pick(o.lay), odd: pick(o.odd), even: pick(o.even) };
      const prev = tableOdds || {};
      for (const k of Object.keys(next)) if (!next[k] && prev[k]) next[k] = prev[k]; // keep a table that's locked now
      const changed = JSON.stringify({ ...next, at: 0 }) !== JSON.stringify({ back: prev.back, lay: prev.lay, odd: prev.odd, even: prev.even, at: 0 });
      tableOdds = { ...next, at: now };
      if (changed) store.saveTableOdds(tableOdds);
    }
    const onTable = !snap.disconnected && Array.isArray(snap.results) && snap.results.filter(v => V32.isPlayer(Number(v))).length >= 5;
    if (onTable) {
      lastReadableStripAt = now;
      if (stripGapTiming && stripGapTiming.readableAt === null) {
        stripGapTiming.readableAt = now;
        if (observedRound !== nextMarketRound) briefStripLossAt = null;
        if (pendingGapReason === 'disconnect') {
          patch.note = 'The results strip is readable again. Waiting for the next result to record the capture gap.';
        }
      }
    }
    const stripMissing = Object.hasOwn(snap, 'results') && !onTable;
    if (stripMissing || snap.disconnected) {
      market = null;
      if (stripGapTiming?.readableAt != null) briefStripLossAt = null;
      if (lastStrip && (roundChanged || snap.disconnected)) {
        const retainQuote = !snap.disconnected && !pendingGapReason && usesRidersCard32() && roundQuote &&
          quotedMarketClosedAt !== null && !ambiguousQuote && observedRound !== roundQuote.round &&
          (!nextMarketRound || nextMarketRound === observedRound) && now - lastReadableStripAt <= 2000;
        pendingGapReason = snap.disconnected ? 'disconnect' : pendingGapReason || 'missing-result-strip';
        if (snap.disconnected && stripGapTiming?.readableAt != null) stripGapTiming = null;
        if (pendingGapReason === 'missing-result-strip' || pendingGapReason === 'disconnect') {
          stripGapTiming ||= { missingAt: now, readableAt: null };
        }
        patch.resultGapPending = true;
        patch.note = 'The result strip was unavailable during a round change or disconnect. Waiting for a readable result.';
        if (retainQuote) {
          briefStripLossAt = now;
          nextMarketRound = observedRound;
        } else {
          briefStripLossAt = null;
          roundQuote = null;
          ambiguousQuote = false;
          quotedMarketClosedAt = null;
          nextMarketRound = null;
        }
      }
    }
    const readingOpenMarket = onTable && observedRound && okTable(o?.back) &&
      Number.isInteger(snap.timer) && snap.timer > 5 && snap.timer <= 30;
    const readingClosedMarket = onTable && observedRound && !okTable(o?.back) &&
      (snap.marketClosed === true || snap.timer === 0);
    if (onTable && observedRound && roundQuote && quotedMarketClosedAt !== null && observedRound !== roundQuote.round) {
      if (nextMarketRound && nextMarketRound !== observedRound) ambiguousQuote = true;
      else nextMarketRound = observedRound;
    }
    // While the page (or the table) is loading, the game can show "Bal: 0". A drop to 0 from a real
    // balance is only believed once it has been showing for 8 seconds; until then it's ignored.
    let balOk = Number.isFinite(snap.balance);
    if (balOk && snap.balance <= 0) {
      if (!zeroSince) zeroSince = now;
      balOk = onTable && now - zeroSince >= 8000;
    } else if (balOk) zeroSince = 0;
    if (balOk) {
      if (snap.balance !== capture.balance) patch.balanceAt = now;
      if ((capture.firstBalance == null || capture.firstBalance <= 0) && onTable && snap.balance > 0) patch.firstBalance = snap.balance; // for "change since capture started"
      patch.balance = snap.balance; setBalance(snap.balance, 'game');
    }
    if (onTable) {
      const strip = snap.results.map(Number).filter(V32.isPlayer);
      // From "stale", only a new round counts as being back (a balance change alone doesn't).
      if (capture.status !== 'live' && capture.status !== 'stale') { patch.status = 'live'; patch.liveAt = now; patch.note = 'Reading results live.'; }
      const side = settings && settings.newestSide !== 'auto' ? settings.newestSide : 'auto';
      const fallback = capture.side || 'right';
      let r;
      const resuming = !lastStrip;
      if (!lastStrip) {
        // First reading after (re)starting capture: line the row up with the saved rounds, so
        // rounds that finished while the monitor was off are added, or the break is marked.
        r = V32.resumeResults(rounds.slice(-30).map(x => x.n), strip, side === 'auto' ? capture.side || 'auto' : side, fallback);
        if (r.gap) { pendingGapReason ||= 'restart-overlap'; r = { added: [], gap: false, side: null }; }
      } else {
        r = V32.newResults(lastStrip, strip, side, fallback);
      }
      if (r.side && side === 'auto') patch.side = r.side;
      lastStrip = strip;
      // Score only the forecast saved before this single, continuous result.
      const prior = resuming ? null : capture.liveAuto;
      if (r.added.length) {
        const stripLossMs = briefStripLossAt === null || stripGapTiming?.readableAt == null
          ? null : stripGapTiming.readableAt - briefStripLossAt;
        const recoveredStrip = stripLossMs !== null && stripLossMs >= 0 && stripLossMs <= 2000 &&
          pendingGapReason === 'missing-result-strip' && observedRound === nextMarketRound &&
          !ambiguousQuote && !r.gap && r.added.length === 1;
        if (recoveredStrip) pendingGapReason = null;
        briefStripLossAt = null;
        const gapReason = pendingGapReason || (r.gap ? 'result-strip-overlap' : null);
        const gapFirst = !!gapReason;
        const unresolvedResultGap = capture.resultGapPending;
        pendingGapReason = null;
        unchangedStripMarkets.clear();
        patch.resultGapPending = false;
        // Rounds found on resume finished while capture was off: their Round IDs aren't known.
        // A Round ID already given to the previous result isn't reused: the row moved before the
        // header changed (for example right after a reconnect), so this result's ID isn't known.
        // RidersExch's header can already show the next market. Use the attributed
        // quote below for its finished round ID, or leave the ID unknown.
        let label = resuming || usesRidersCard32() ? null : (patch.round || capture.round);
        if (label && rounds.length && rounds[rounds.length - 1].round === label) label = null;
        const rows = r.added.map((n, i) => ({ n, t: now, round: i === r.added.length - 1 ? label : null, ...(gapFirst && i === 0 ? { gap: true, gapReason } : {}) }));
        if (recoveredStrip) rows[0].stripRecoveryMs = stripLossMs;
        if ((gapReason === 'missing-result-strip' || gapReason === 'disconnect') &&
            stripGapTiming?.readableAt >= stripGapTiming?.missingAt) {
          rows[0].stripUnavailableMs = stripGapTiming.readableAt - stripGapTiming.missingAt;
        }
        stripGapTiming = null;
        // RidersExch can advance its header before either the new odds or clock is readable.
        const delayedResult = quotedMarketClosedAt !== null && observedRound !== roundQuote?.round &&
          nextMarketRound === observedRound && (readingOpenMarket || readingClosedMarket || usesRidersCard32());
        const quoteCurrent = roundQuote && (now - roundQuote.t <= 75000 ||
          (quotedMarketClosedAt !== null && (observedRound === roundQuote.round || delayedResult) &&
            now - quotedMarketClosedAt <= staleMs));
        if (!resuming && !gapFirst && rows.length === 1 && roundQuote && !ambiguousQuote &&
            (!nextMarketRound || delayedResult) && quoteCurrent) {
          rows[0].round = roundQuote.round;
          rows[0].quote = roundQuote;
          settledQuoteRound = roundQuote.round;
        } else {
          const reason = resuming || gapFirst ? 'capture-gap'
            : rows.length > 1 ? 'batched-results'
            : ambiguousQuote || (nextMarketRound && !delayedResult) ? 'ambiguous-market'
            : roundQuote ? 'expired-quote'
            : openPriceWithoutClock ? 'unreadable-clock' : 'no-open-price';
          for (const row of rows) row.quoteMiss = reason;
          if (reason === 'expired-quote' || reason === 'ambiguous-market') {
            rows[0].quoteMissDetail = {
              quoteAgeSeconds: Math.round((now - roundQuote.t) / 1000),
              observedClose: quotedMarketClosedAt !== null,
              sameMarket: observedRound === roundQuote.round,
              nextMarketOpen: !!readingOpenMarket,
              ...(reason === 'ambiguous-market' ? {
                quotedRound: roundQuote.round,
                firstSuccessor: nextMarketRound,
                observedRound,
                nextMarketClosed: !!readingClosedMarket,
                conflictingMarket: ambiguousQuote,
              } : {}),
            };
          }
        }
        roundQuote = null;
        ambiguousQuote = false;
        quotedMarketClosedAt = null;
        nextMarketRound = null;
        openPriceWithoutClock = false;
        if (!backendPlay) settleConfirmedBets(rows);
        // Practice autoplay settles its pretend bet on each new result, in order.
        if (practice && practice.active) {
          let hist = rounds.map(x => x.n);
          for (const row of rows) {
            const quote = row.quote;
            const matched = quote && quote.round === practice.marketRound && quote.t >= practice.startedAt;
            practice = V32.practiceStep({ ...practice, nextOdds: matched ? quote.back[practice.nextPick] : null },
              hist, row.n, { gap: !!row.gap, round: matched ? quote.round : row.round, now });
            practice.marketRound = null;
            hist = hist.concat(row.n);
            if (!practice.active) break;
          }
          store.savePractice(practice);
        }
        rounds.push(...rows);
        store.appendRounds(rows);
        patch.lastRoundAt = now;
        if (capture.status === 'stale') { patch.status = 'live'; patch.note = 'Rounds are arriving again.'; }
        if (recoveredStrip) patch.note = 'The result strip recovered within the same market transition.';
        else if (unresolvedResultGap) patch.note = 'Results are moving again. The first new result is marked after a capture gap.';
        else if (gapFirst) patch.note = r.gap
          ? `More rounds passed than the row holds; the whole row was added and marked as a gap (${new Date(now).toLocaleTimeString()}).`
          : 'Capture restarted: rounds played while it was off are missing, so the first new result is marked as a gap.';
        else if (/gap|restarted/.test(capture.note || '')) patch.note = 'Reading results live.';
      }
      if (!prior || r.added.length || prior.total !== rounds.length) {
        const previous = prior?.total === rounds.length - 1 && r.added.length === 1 &&
          !rounds.at(-1)?.gap && !snap.disconnected ? prior.nextPick : null;
        const history = rounds.slice(-1000).map(row => row.n);
        const choice = V32.autoChoose(history);
        patch.liveAuto = {
          total: rounds.length, nextPick: history.length ? V32.SYSTEMS[choice.method](history) : null,
          nextMethod: choice.method, rounds: Math.max(0,choice.rounds), hitRate: choice.hitRate,
          lastAuto: previous, aN: (prior?.aN || 0) + Number(previous != null),
          aHits: (prior?.aHits || 0) + Number(previous != null && previous === history.at(-1)),
        };
      }
    }

    // A countdown and unlocked odds must come from the same table reading.
    if (roundChanged) market = null;
    if (onTable && observedRound) {
      if (!patch.lastRoundAt && roundQuote && !nextMarketRound && !ambiguousQuote &&
          observedRound === roundQuote.round && readingClosedMarket &&
          now - (quotedMarketClosedAt ?? roundQuote.t) <= staleMs) quotedMarketClosedAt = now;
      if (okTable(o?.back) && !Number.isInteger(snap.timer) && !patch.lastRoundAt) openPriceWithoutClock = true;
      market = okTable(o?.back) && Number.isInteger(snap.timer) && snap.timer >= 0 && snap.timer <= 30
        ? { round: observedRound, remaining: snap.timer, at: now }
        : null;
      if (market?.remaining > 5 && !patch.lastRoundAt && observedRound !== settledQuoteRound &&
          !capture.resultGapPending) {
        unchangedStripMarkets.add(observedRound);
        // The header may lead the results panel by a round. Several distinct open
        // markets without a result shift are evidence of an unresolved capture gap.
        if (unchangedStripMarkets.size >= 4) {
          pendingGapReason ||= 'unchanged-result-strip';
          patch.resultGapPending = true;
          patch.note = 'Several rounds opened without a readable result change. Auto-click is paused until results can be read again.';
          roundQuote = null;
          ambiguousQuote = false;
          quotedMarketClosedAt = null;
          nextMarketRound = null;
        }
      }
      if (market?.remaining > 5 && !patch.lastRoundAt && observedRound !== settledQuoteRound &&
          !pendingGapReason && !capture.resultGapPending && !patch.resultGapPending) {
        if (!roundQuote) {
          const back = Object.fromEntries(V32.PLAYERS.map(p => [p, Number(o.back[p])]));
          const { next: paper, paperEvidence } = V32.reviewQuotedRounds(
            rounds.filter(row => !row.syncId), back, settings?.historyCommissionPct ?? null, odds.exact ? odds.win : null
          );
          roundQuote = { round: observedRound, t: now, remaining: market.remaining, back, ...(okTable(o.lay)?{lay:{...o.lay}}:{}), paper, paperEvidence };
          store.savePaperDecision(roundQuote);
          if (practice?.active) {
            practice = { ...practice, marketRound: observedRound, nextOdds: back[practice.nextPick] ?? null };
            store.savePractice(practice);
          }
        } else if (roundQuote.round !== observedRound && quotedMarketClosedAt === null) {
          ambiguousQuote = true;
        }
      }
    }
    if (practice?.active && practice.marketRound &&
        (ambiguousQuote || patch.resultGapPending || !roundQuote || roundQuote.round !== practice.marketRound)) {
      practice = { ...practice, marketRound: null, nextOdds: null };
      store.savePractice(practice);
    }
    setCapture(patch);
    if (settings?.autoClick) checkAndTriggerAutoClick();
  }

  // ---------------------------------------------------------------- live view of the game
  function writeFrame(res, jpeg) {
    if (res.writableNeedDrain) return;
    res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`);
    res.write(jpeg); res.write('\r\n');
  }
  function pushFrame(jpeg) {
    frame = jpeg; lastFrameAt = Date.now();
    for (const res of viewers) writeFrame(res, jpeg);
  }
  // The screencast only sends a picture when the page repaints; fill quiet moments with a screenshot.
  const grabTimer = setInterval(async () => {
    if (!viewers.size || !castPage || grabbing || Date.now() - lastFrameAt < 1000) return;
    grabbing = true;
    try { pushFrame(await castPage.screenshot({ type: 'jpeg', quality: 50, scale: 'css', timeout: 1500 })); } catch { }
    finally { grabbing = false; }
  }, 600);

  // Remote input from the desktop app's Live view: you log in and open the table without seeing the
  // server's own browser window. x and y are fractions (0-1) of the picture, so the picture's size
  // doesn't matter. Only the page being shown is touched.
  const INPUT_KEYS = new Set(['Enter', 'Backspace', 'Delete', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Space']);
  async function remoteInput(b) {
    const page = castPage;
    if (!page) return { ok: false, error: 'The game window is not open. Click Start capture first.' };
    const at = async () => {
      const x = Number(b.x), y = Number(b.y);
      if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) throw Object.assign(new Error('Bad position'), { statusCode: 400 });
      const [w, h] = await page.evaluate(() => [innerWidth, innerHeight]);
      return [Math.round(x * w), Math.round(y * h)];
    };
    switch (b.type) {
      case 'click': {
        const [x, y] = await at();
        await page.mouse.click(x, y, { button: b.button === 'right' ? 'right' : 'left', clickCount: b.double ? 2 : 1 });
        break;
      }
      case 'wheel': {
        const [x, y] = await at();
        const clamp = v => Math.max(-2000, Math.min(2000, Number(v) || 0));
        await page.mouse.move(x, y);
        await page.mouse.wheel(clamp(b.dx), clamp(b.dy));
        break;
      }
      case 'key': {
        if (!INPUT_KEYS.has(b.key)) return { ok: false, error: 'That key is not supported.' };
        await page.keyboard.press(b.key === 'Space' ? ' ' : b.key);
        break;
      }
      case 'text': {
        const text = String(b.text || '');
        if (!text || text.length > 500) return { ok: false, error: 'Type up to 500 characters at a time.' };
        await page.keyboard.insertText(text);
        break;
      }
      case 'back': await page.goBack({ timeout: 8000 }).catch(() => { }); break;
      case 'reload': await page.reload({ timeout: 15000 }).catch(() => { }); break;
      default: return { ok: false, error: 'Unknown input.' };
    }
    lastFrameAt = 0;   // let the next grab show the result straight away
    return { ok: true };
  }

  // Watchdog: if the table stops producing rounds (logged out, table closed, connection lost),
  // say so on the dashboard so you can fix it before missing much.
  const staleTimer = setInterval(() => {
    if (capture.status === 'waiting' && capture.startedAt &&
        Date.now() - capture.startedAt > staleMs && !capture.waitingWarning) {
      setCapture({
        waitingWarning: true,
        note: 'No result strip has been read since capture started. Open the game window and check that you are signed in and on 32 Cards.',
      });
      return;
    }
    if (capture.status !== 'live' && capture.status !== 'stale') return;
    const since = Math.max(capture.lastRoundAt || 0, capture.liveAt || 0);
    const now = Date.now();
    const lostReadings = now - lastReadableStripAt > staleMs && !capture.resultGapPending;
    if (since && now - since > staleMs && (capture.status === 'live' || lostReadings)) {
      if (lostReadings) {
        pendingGapReason ||= 'capture-timeout';
        market = null;
        roundQuote = null;
        ambiguousQuote = false;
        quotedMarketClosedAt = null;
        nextMarketRound = null;
        if (practice?.active && practice.marketRound) {
          practice = { ...practice, marketRound: null, nextOdds: null };
          store.savePractice(practice);
        }
      }
      setCapture({ status: 'stale', staleAt: capture.status === 'stale' ? capture.staleAt : now,
        ...(lostReadings ? { resultGapPending: true } : {}),
        note: `No new round for ${Math.round((now - since) / 60000)} min. The game may have logged you out or left the table: check the game window (Show game window).` });
    }
  }, Math.min(5000, staleMs));

  // Keep-awake: the game signs you out ("Disconnection due to inactivity") after a few minutes
  // without mouse movement. Every 40 s the pointer is moved by one pixel over the game picture.
  // It never clicks or types. The desktop app's game view counts too.
  let nudge = 0;
  const awakeTimer = setInterval(async () => {
    const page = embedded?.page() || (context ? gamePage || castPage : null);
    if (!page?.mouse) return;
    try { nudge ^= 1; await page.mouse.move(320 + nudge, 320 + nudge); } catch { }
  }, 40000);

  let ownPageWarnedAt = 0;

  // Auto-reconnect: when the game shows "Disconnection due to inactivity", click that dialog's own
  // "Reconnect" button, and nothing else. At most once every 15 s and 20 times an hour; can be
  // turned off in Settings. This is the only click the monitor ever makes.
  let reconnectAt = 0, reconnects = [], reconnecting = false;

  // Auto-open: on Broplay's Virtual Games list, search "32" and click the VR 32 Cards tile from
  // MAC88 (its picture comes from /mac88/), so you don't have to. Only on that list page, only while
  // no results are being read, and at most once every 20 s. Can be turned off in Settings.
  const TILE = 'img[alt="VR 32 Cards"][src*="/mac88/"]';
  let openingAt = 0;
  async function autoOpenGame(page) {
    if (settings && settings.autoOpenGame === false) return;
    if ((!context && !embedded?.page()) || capture.status === 'live' || Date.now() - openingAt < 20000) return;
    let u = '';
    try { u = page.url(); } catch { return; }
    if (!/broplay247\.com\/virtual-games/i.test(u)) return;
    openingAt = Date.now();
    try {
      let tile = page.locator(TILE).first();
      if (!(await tile.count())) {
        const search = page.locator('input[placeholder="Search game"]').first();
        await search.fill('32', { timeout: 5000 });
        await tile.waitFor({ state: 'attached', timeout: 8000 });
      }
      await tile.scrollIntoViewIfNeeded({ timeout: 5000 });
      await tile.click({ timeout: 5000 });
      setCapture({ note: 'Opened VR 32 Cards (MAC88) from the Virtual Games list automatically.' });
    } catch {
      setCapture({ note: "Couldn't open VR 32 Cards automatically. Click it in the game window (Virtual Game → search 32 → VR 32 Cards, MAC88)." });
    }
  }
  function watchForGamesList(page) {
    page.on('framenavigated', f => { if (f === page.mainFrame()) setTimeout(() => autoOpenGame(page), 4000); });
    page.on('load', () => setTimeout(() => autoOpenGame(page), 4000));
  }
  async function reconnect(frame) {
    const now = Date.now();
    if (settings && settings.autoReconnect === false) {
      setCapture({ note: 'The game disconnected you for inactivity. Click Reconnect in the game window (auto-reconnect is off in Settings).' });
      return;
    }
    reconnects = reconnects.filter(t => now - t < 3600000);
    if (reconnecting || now - reconnectAt < 15000) return;
    if (reconnects.length >= 20) { setCapture({ note: 'The game keeps disconnecting; auto-reconnect paused for this hour. Click Reconnect in the game window.' }); return; }
    reconnecting = true;
    try {
      const controls = frame.getByText('Reconnect', { exact: true });
      const count = await controls.count();
      let button = null;
      for (let i = 0; i < count; i++) {
        const candidate = controls.nth(i);
        if (await candidate.isVisible()) {
          button = candidate;
          break;
        }
      }
      if (!button) throw new Error('No visible Reconnect button');
      await button.click({ timeout: 5000 });
      reconnectAt = now; // a successful click waits 15 s before the next; a failed one retries
      reconnects.push(now);
      setCapture({ reconnects: (capture.reconnects || 0) + 1, lastReconnectAt: now,
        ...(stripGapTiming?.readableAt == null ? { note: 'Clicked Reconnect. Waiting for the results strip to become readable.' } : {}),
      });
    } catch (e) {
      setCapture({ note: 'The game disconnected for inactivity and the Reconnect button could not be clicked yet; retrying. You can also click it in the game window.' });
    } finally { reconnecting = false; }
  }

  // ---------------------------------------------------------------- in-game number and amount clicker
  async function clickGameNumberAndAmount(number, amount, side = 'back', submissionTimeLeft, expectedRound, minimumOdds = null, maximumOdds = null, cutoff = 5, combination = null) {
    const page = embedded?.page() || gamePage || castPage || context?.pages()[0];
    if (!page || stopping) return { ok: false, error: 'The game window is not open. Start capture first.' };
    if (clickInProgress) return { ok: false, error: 'A game action is already in progress.' };
    const receiptSession = session;
    clickInProgress = true;
    if (autoClicking) broadcast();
    try {
      const targetFrame = await Clicker.findGameFrame(page, gameFrame);
      if (!targetFrame) return { ok: false, error: 'The game frame could not be found in the browser window.' };
      recordStep(expectedRound, `Preparing · ${side} P${number} · ₹${amount} · expected price ${side==='lay'?maximumOdds:minimumOdds}`);
      const response = await Clicker.executeClick(targetFrame, number, amount, {
        odds: tableOdds, side, submissionTimeLeft, expectedRound, minimumOdds, maximumOdds, cutoff, strictReceipt:!!combination,
        beforeSubmit() {
          if (backendPlay) betTracking.submission = { ...combination, number, amount, side, marketRound: expectedRound, observedAt: betTracking.execution?.observedAt ?? Date.now() };
          recordStep(expectedRound, `Submission check passed · ${side} P${number} · awaiting receipt`);
          executionLog.submitted();
          betTracking.submitting = true;
          broadcast();
          store.saveBetTracking(betTracking);
        },
      });
      if (!combination && response.ok && response.verified)
        receipts.record(receiptSession,expectedRound,{side,number:Number(number),amount:Number(amount),price:response.detail?.odds});
      recordStep(expectedRound, `Receipt · ${side} P${number} · ${classify(response)} · ${response.receipt?.via || response.error || 'no evidence reported'}`);
      return response;
    } catch (error) {
      recordStep(expectedRound, 'Execution interrupted · receipt uncertain');
      return { ok: false, error: error.message, unconfirmed: true };
    } finally {
      clickInProgress = false;
    }
  }

  function chooseHistoryBet() {
    const quote = currentPaperQuote();
    const paper = quote?.paper;
    const commission = settings?.historyCommissionPct ?? null;
    if (commission === 100) {
      return { error: 'History-based bet skipped: a 100% exchange fee leaves no profit on a win.' };
    }
    if (paper?.action === 'pick' && quote.paperEvidence?.lowerReturn > 0 &&
        (paper.commissionPct ?? null) === commission) {
      return { number: paper.number, minimumOdds: paper.price };
    }
    return { error: paper?.reason || 'History-based bet skipped: no qualifying recent paper return at the configured fee.' };
  }

  function choosePredictionBet() {
    if (!rounds.length) return { error: 'Prediction-based bet skipped: no rounds captured yet.' };
    const history = rounds.map(x => x.n);
    const pickMethod = V32.SYSTEMS[V32.autoChoose(history).method];
    const num = typeof pickMethod === 'function' ? pickMethod(history) : null;
    return [8, 9, 10, 11].includes(num) ? { number: num } : { error: 'Prediction-based bet skipped: no prediction pick.' };
  }

  function chooseClick(number, amount) {
    const amt = Number(amount);
    if (!(amt > 0)) return { error: 'enter the amount to bet (₹).' };
    if (!number || number === 'auto') {
      return { ...chooseHistoryBet(), amount: amt };
    }
    if (number === 'prediction') return { ...choosePredictionBet(), amount: amt };
    const num = Number(number);
    if (![8, 9, 10, 11].includes(num)) return { error: 'choose Player 8, 9, 10 or 11.' };
    return { number: num, amount: amt };
  }

  function betSubmissionWindow(roundKey, minimumOdds, automated, stake, options = {}) {
    const {
      number = null,
      side = 'back',
      maximumOdds = null,
      paperQuoteRequired = false,
    } = options || {};
    const effectiveMinOdds = options?.minimumOdds !== undefined ? options.minimumOdds : minimumOdds;
    const isLay = side === 'lay';
    const generation = captureGeneration;
    const startedSession = session;
    return () => {
      if (generation !== captureGeneration || stopping ||
          (automated && (!autoClickEnabled() || (embedded && startedSession !== session))) ||
          capture.status !== 'live' || pendingGapReason || capture.resultGapPending || capture.round !== roundKey || market?.round !== roundKey) return 0;
      if (paperQuoteRequired && (currentPaperQuote()?.round !== roundKey ||
          (roundQuote.paper?.commissionPct ?? null) !== (settings?.historyCommissionPct ?? null))) return 0;
      const num = number != null ? Number(number) : null;
      if (num != null) {
        if (isLay) {
          if (maximumOdds != null && !(tableOdds?.lay?.[num] <= maximumOdds)) return 0;
        } else if (effectiveMinOdds != null && !(tableOdds?.back?.[num] >= effectiveMinOdds)) {
          return 0;
        }
      }
      if (settings?.autoClickReceiptHold || (settings?.autoClickPauseAfterLoss && autoClickWaitingForPrediction)) return 0;
      if (session?.active && V32.sessionStatus(settings, session)?.reached) return 0;
      if (automated) {
        const liveOdds = num != null ? (isLay ? tableOdds?.lay?.[num] : tableOdds?.back?.[num]) : null;
        const limit = evaluateBankrollLimits({
          settings,
          session,
          balance: capture.balance,
          stake,
          side,
          odds: liveOdds,
        });
        if (!limit.allowed) return 0;
      }
      const age = Date.now() - market.at;
      if (age > 1750 || market.remaining <= 5) return 0;
      return Math.max(0, (market.remaining - 5) * 1000 - age);
    };
  }

  async function executePlay({ num, amt, side, submissionTimeLeft, roundKey, minimumOdds, maximumOdds,
    generation, betSession, afterRoundCount, cutoff, observedAt }) {
    const res = await clickGameNumberAndAmount(num, amt, side, submissionTimeLeft, roundKey, minimumOdds, maximumOdds, cutoff);
    trackBetResult(res, num, amt, afterRoundCount, roundKey, side, observedAt);
    if (res.ok && res.verified && generation === captureGeneration && (!embedded || session === betSession)) {
      lastConfirmedAutoBet = side === 'lay'
        ? { number: num, amount: amt, round: roundKey, side: 'lay' }
        : { number: num, amount: amt, round: roundKey };
    }
    lastAutoClickAction = {
      at: Date.now(),
      round: roundKey,
      number: num,
      amount: amt,
      ...(side === 'lay' ? { side: 'lay' } : {}),
      ok: res.ok,
      error: settings?.autoClickReceiptHold ? receiptHoldMessage : res.ok ? null : res.error,
      detail: res,
    };
    if (res.ok && !settings?.autoClickReceiptHold) {
      setCapture({ note: `Auto-click confirmed in My Bet: Player ${num} (${side === 'lay' ? 'Lay' : 'Back'}), ₹${amt}, game round ${roundKey}.` });
    }
  }

  // Main-process only. The native confirmation is tied to the displayed hold
  // and session, so a stale dialog cannot release a newer receipt.
  async function resolveReview(id, outcome, sessionStartedAt) {
    const review = betTracking.review;
    if (!backendPlay || !review || review.id !== id || !settings?.autoClickReceiptHold ||
        sessionStartedAt !== session?.startedAt || clickInProgress || autoClicking || betTracking.submitting ||
        !['won', 'lost', 'void'].includes(outcome)) {
      return { ok: false, error: 'The session or receipt changed. Review the current status again.' };
    }
    const backendHold = review.backendHold ?? null;
    const claim=review.receipt?.marketRound && Number.isSafeInteger(review.receipt.observedAt)
      ? {round:review.receipt.marketRound,observedAt:review.receipt.observedAt} : undefined;
    const ack = await backendReview?.({ id, outcome, backendHold, claim });
    if (ack?.conflict && backendHold && review === betTracking.review &&
        ack.backendHold !== backendHold && /^[a-f0-9]{64}$/.test(ack.backendHold)) {
      holdBetForReview('backend-review', null, ack.backendHold);
      broadcast();
    }
    if (!ack?.ok || ack.review?.id !== id || ack.review.outcome !== outcome ||
        ack.review.backendHold !== backendHold || review !== betTracking.review ||
        sessionStartedAt !== session?.startedAt || !settings?.autoClickReceiptHold ||
        clickInProgress || autoClicking || betTracking.submitting) {
      return { ok: false, error: 'Review not confirmed. Auto-click remains paused. Check My Bet again.' };
    }
    const at = Date.now();
    const lost = outcome === 'lost' && settings.autoClickPauseAfterLoss;
    const next = { ...betTracking, lastReview: { ...review, outcome, at } };
    next.reviews=[...reviewHistory(betTracking),reviewRow(next.lastReview)].slice(-100);
    delete next.review;
    if (lost) next.lossAt = at;
    const updated = { ...settings, autoClickReceiptHold: false,
      autoClickWaitingForPrediction: !!(lost || autoClickWaitingForPrediction) };
    delete updated.autoClickReceiptHoldReason;
    store.saveSettings(updated);
    store.saveBetTracking(next);
    settings = updated;
    Object.assign(betTracking, next);
    delete betTracking.review;
    autoClickWaitingForPrediction = updated.autoClickWaitingForPrediction;
    // Do not submit on the market visible while the user was reviewing.
    lastAutoClickRound = capture.round;
    lastAutoClickAction = { ok: true, at, round: capture.round,
      note: autoClickWaitingForPrediction ? `Review saved. Prediction hits: 0/${recoveryTarget()}.`
        : 'Review saved. Waiting for the next round.' };
    broadcast();
    return { ok: true };
  }

  // Called only after the observation endpoint acknowledges this device's snapshot.
  // The desktop checks response identity and cancels stale work, never selecting a bet.
  async function playObservation(observation, isCurrent = () => true) {
    void executionLog.flush();
    const roundKey = observation.round;
    if (!backendPlay || settings?.autoClickReceiptHold || !embedded?.page() || autoClicking || clickInProgress ||
        !roundKey || lastAutoClickRound === roundKey || !session?.active || !settings) return;
    const generation = captureGeneration, betSession = session, config = settings;
    const afterRoundCount = rounds.length;
    const current = () => isCurrent() && generation === captureGeneration && !stopping &&
      session === betSession && (!session.remoteId || session.remoteId === observation.sessionId) &&
      settings === config && capture.round === roundKey &&
      rounds.length === afterRoundCount;
    if (!current()) return;
    autoClicking = true;
    try {
      const requestedAt = Date.now();
      const decision = await backendPlay({
        calculations:true,
        ...observation, execute: true, positionProtocol:1, splitProtocol:1, sessionArmed: desktopAutoClickSession === session,
        receiptHold: !!settings.autoClickReceiptHold,
        receipt: pendingConfirmedBets[0],
        pendingBet: pendingConfirmedBets.length > 1,
        lossAt: betTracking.lossAt,
        waitingForPrediction: autoClickWaitingForPrediction && betTracking.lossAt == null,
        resultGap: !!(observation.resultGap || pendingGapReason || capture.resultGapPending),
      });
      const at = Date.now();
      calculation = {at,round:roundKey,lines:[
        `Decision API · ${at-requestedAt} ms · observation age at response ${at-observation.observedAt} ms`,
        ...(Array.isArray(decision?.calculations) ? decision.calculations.slice(0,74).filter(x=>typeof x==='string').map(x=>x.slice(0,350))
          : ['Detailed calculations unavailable from this server.',decision?.reason || (decision?.shouldBet?'Approved':'No approval')]),
      ]};
      if (!current()) {
        recordStep(roundKey,'Cancelled · desktop context changed before execution');
        if (decision?.claimed && decision.round===roundKey && decision.observedAt===observation.observedAt &&
            decision.sessionId===observation.sessionId) {
          executionLog.begin(observation);
          executionLog.finish('context-changed');
        }
        return;
      }
      if (decision?.reason === 'Check My Bet before resuming auto-click.' && !decision.reviewReceipt) {
        lastAutoClickAction = { at: Date.now(), round: roundKey, ok: false,
          error: 'Server review pending. Update the backend to review the earlier wager.' };
        return;
      }
      if (decision?.reviewReceipt) {
        if (decision.combinationReview) {
          const recovered=decision.combinationReview;
          if(pendingConfirmedBets[0]?.marketRound===recovered.marketRound) pendingConfirmedBets.shift();
          holdBetForReview('combination-incomplete',recovered);
        } else if (decision.backendHold) holdBetForReview('backend-review', null, decision.backendHold);
        else holdBetForReview('unmatched-result', pendingConfirmedBets.shift());
        lastAutoClickAction = { at: Date.now(), round: roundKey, ok: false, error: decision.reason || receiptHoldMessage };
        return;
      }
      const settled = decision?.settledRound && decision.settledRound === pendingConfirmedBets[0]?.marketRound;
      if (settled) pendingConfirmedBets.shift();
      if (decision && Object.hasOwn(decision, 'lossAt') && decision.lossAt !== betTracking.lossAt) {
        betTracking.lossAt = decision.lossAt;
        store.saveBetTracking(betTracking);
        setAutoClickWaitingForPrediction(decision.lossAt != null);
      } else if (settled) store.saveBetTracking(betTracking);
      if (decision?.shouldBet !== true) {
        if (decision?.stopReason) raiseLimitAlarm(decision.stopReason, decision.reason);
        const reason = decision?.reason || 'Backend decision unavailable.';
        const legacy = 'This bet risk exceeds the remaining session loss budget.';
        const riskBlocked = reason.startsWith(legacy);
        // Older servers omit the evaluated liability. Label settings separately.
        const error = reason === legacy
          ? 'Risk exceeds remaining loss allowance. Base stake ₹'+config.autoClickAmount+
            ' · session stop-loss ₹'+(betSession.settings?.lossLimit || '—')+'.'
          : reason;
        lastAutoClickAction = { at: Date.now(), round: roundKey, ok: false,
          stopReason: decision?.stopReason, riskBlocked, error };
        return;
      }
      const { number: num, amount: amt, side, minimumOdds, maximumOdds, expiresAt, cutoff } = decision;
      const price = side === 'lay' ? maximumOdds : minimumOdds;
      const basket=decision.basket;
      const validInstruction=decision.mode==='positions'?validBasket(basket):
        !basket && V32.isPlayer(num) && Number.isFinite(amt) && amt>0 &&
        ['back','lay'].includes(side) && Number.isFinite(price) && price>1;
      if (pendingConfirmedBets.length || decision.claimed !== true || decision.round !== roundKey || decision.sessionId !== observation.sessionId ||
          decision.observedAt !== observation.observedAt || !Number.isFinite(expiresAt) ||
          !Number.isInteger(cutoff) || cutoff < 0 || !validInstruction) {
        throw new Error('Invalid or mismatched backend decision.');
      }
      const submissionTimeLeft = () => {
        const now = Date.now();
        if (capture.round !== roundKey) submissionTimeLeft.reason = 'Round changed.';
        else if (!current()) submissionTimeLeft.reason = 'Session, capture, settings or results changed.';
        else if (market?.round !== roundKey) submissionTimeLeft.reason = 'Live market no longer matches the approved round.';
        else if (settings.autoClickReceiptHold) submissionTimeLeft.reason = 'Previous receipt needs review.';
        else if (now >= expiresAt) submissionTimeLeft.reason =
          `Backend approval expired. Observation age ${now - observation.observedAt} ms, validity ${expiresAt - observation.observedAt} ms.`;
        else return expiresAt - now;
        return 0;
      };
      recordStep(roundKey,`Claim validated · ${expiresAt-Date.now()} ms remaining · cutoff ${cutoff}s`);
      executionLog.begin(observation);
      // A bound claim is consumed even when it arrives too late to use.
      lastAutoClickRound = roundKey;
      if (!submissionTimeLeft()) {
        lastAutoClickAction = { at: Date.now(), round: roundKey, ok: false, skipped: true,
          error: submissionTimeLeft.reason + ' No bet submitted.' };
        recordStep(roundKey,lastAutoClickAction.error);
        executionLog.finish(classify(lastAutoClickAction));
        return;
      }
      if (basket) {
        const receipt={marketRound:roundKey,observedAt:observation.observedAt,basket,matched:[],
          number:basket.legs[0].number,side:basket.legs[0].side,afterRoundCount};
        const result=await executeBasket(basket,leg=>clickGameNumberAndAmount(
          leg.number,leg.amount,leg.side,submissionTimeLeft,roundKey,
          leg.side==='back'?leg.price:null,leg.side==='lay'?leg.price:null,cutoff,receipt
        ),matched=>{
          receipts.record(betSession,roundKey,matched.at(-1));
          receipt.matched=matched;
          broadcast();
          betTracking.submission={...receipt};
          store.saveBetTracking(betTracking);
        });
        const complete=result.ok && current();
        if(complete) pendingConfirmedBets.push(receipt);
        else if(result.unconfirmed || result.ok) holdBetForReview('combination-incomplete',receipt);
        betTracking.submitting=false;
        delete betTracking.submission;
        store.saveBetTracking(betTracking);
        const summary=result.matched.map(l=>l.side+' P'+l.number+' ₹'+l.amount).join(', ');
        lastAutoClickAction={at:Date.now(),round:roundKey,ok:complete,detail:result,
          ...(complete?{combination:summary}:{error:result.error||receiptHoldMessage})};
        const status=complete?'verified':result.matched.length?'partial':classify(result);
        if(betTracking.execution) betTracking.execution.legs=basket.legs.map((_,i)=>
          i<result.matched.length?'verified':i===result.matched.length?classify(result):'not-attempted');
        recordStep(roundKey,`Combination · ${result.matched.length}/${basket.legs.length} receipts verified · ${status}`);
        if (!complete) recordStep(roundKey,result.error||receiptHoldMessage);
        executionLog.finish(status);
        return;
      }
      await executePlay({ num, amt, side, submissionTimeLeft, roundKey, minimumOdds, maximumOdds,
        generation, betSession, afterRoundCount, cutoff, observedAt: observation.observedAt });
      executionLog.finish(classify(lastAutoClickAction?.detail));
    } catch (error) {
      if (calculation?.round===roundKey && calculation?.at>=observation.observedAt)
        recordStep(roundKey,'Execution error · '+error.message);
      else calculation={at:Date.now(),round:roundKey,lines:['Decision request failed · '+error.message]};
      executionLog.finish(betTracking.submitting?'uncertain':'failed');
      lastAutoClickAction = { at: Date.now(), round: roundKey, ok: false, failed: true, error: error.message };
    } finally {
      autoClicking = false;
      broadcast();
    }
  }

  async function checkAndTriggerAutoClick() {
    if (backendPlay) return;
    if (!autoClickEnabled() || (!context && !embedded?.page()) || stopping) return;

    if (settings.autoClickReceiptHold || ((settings.autoClickPauseAfterLoss || usesRidersCard32()) && pendingConfirmedBets.length)) return;
    if (settings.autoClickPauseAfterLoss && autoClickWaitingForPrediction) {
      lastAutoClickAction = {
        at: Date.now(), ok: false,
        error: `Auto-click paused after a loss. Prediction hits: ${autoClickRecoveryHits}/${recoveryTarget()}.`,
      };
      broadcast();
      return;
    }

    const now = Date.now();
    const roundKey = capture.round;
    if (!roundKey || capture.status !== 'live' || pendingGapReason || capture.resultGapPending || market?.round !== roundKey ||
        market.remaining <= 5 || now - market.at > 1750 || lastAutoClickRound === roundKey) return;

    if (timedRound?.round !== roundKey) {
      if (market.remaining < 25) return;
      // Start somewhere between 25 and 14 seconds left. Opening the slip, typing the stake and
      // pressing Place Bet takes several seconds, and submission stops at 5 seconds left, so a
      // later start often ran out of time.
      timedRound = { round: roundKey, target: 14 + Math.floor(autoClickRandom() * 12) };
    }
    if (market.remaining > timedRound.target || autoClicking) return;

    if (session && session.active) {
      const st = V32.sessionStatus(settings, session);
      if (st && st.reached) {
        raiseLimitAlarm(st.reached);
        lastAutoClickAction = {
          at: now,
          round: roundKey,
          ok: false,
          stopReason: st.reached,
          error: `Auto-click paused: session ${st.reached} limit reached.`,
        };
        broadcast();
        return;
      }
    }

    const baseLimit = evaluateBankrollLimits({
      settings,
      session,
      balance: capture.balance,
      stake: settings.autoClickAmount,
      now,
    });
    if (!baseLimit.allowed) {
      if (baseLimit.reached) {
        raiseLimitAlarm(baseLimit.reached, baseLimit.reason);
        if (embedded && baseLimit.reached === 'target2x') desktopAutoClickSession = null;
      }
      lastAutoClickAction = {
        at: now,
        round: roundKey,
        ok: false,
        ...(baseLimit.reached ? { stopReason: baseLimit.reached } : {}),
        error: baseLimit.reason,
      };
      broadcast();
      return;
    }

    autoClicking = true;
    const generation = captureGeneration;
    const betSession = session;
    const afterRoundCount = rounds.length;
    try {
      let num, amt, side = 'back', minimumOdds = null, maximumOdds = null;
      if (typeof decideAutoClick === 'function') {
        const decision = await decideAutoClick({
          remaining: market.remaining,
          back: tableOdds?.back || null,
          lay: tableOdds?.lay || null,
          balance: capture.balance,
          settings,
          session,
        });
        if (generation !== captureGeneration || stopping || !autoClickEnabled() ||
            (embedded && session !== betSession) || capture.round !== roundKey ||
            capture.status !== 'live' || pendingGapReason || capture.resultGapPending ||
            market?.round !== roundKey || market.remaining <= 5 ||
            Date.now() - market.at > 1750 || lastAutoClickRound === roundKey) {
          return;
        }
        if (!decision || !decision.shouldBet) {
          lastAutoClickRound = roundKey;
          if (decision?.stopReason) {
            raiseLimitAlarm(decision.stopReason, decision.reason);
            if (embedded && decision.stopReason === 'target2x') desktopAutoClickSession = null;
          }
          lastAutoClickAction = {
            at: Date.now(),
            round: roundKey,
            ok: false,
            ...(decision?.stopReason ? { stopReason: decision.stopReason } : {}),
            error: decision?.reason || 'No eligible bet for this round.',
          };
          return;
        }
        num = Number(decision.number);
        amt = Number(decision.amount ?? settings.autoClickAmount);
        side = decision.side === 'lay' ? 'lay' : 'back';
        minimumOdds = decision.minimumOdds ?? null;
        maximumOdds = decision.maximumOdds ?? null;
      } else {
        let targetNumber = settings.autoClickNumber, targetAmount = settings.autoClickAmount;
        if (!targetNumber || targetNumber === 'auto') {
          const localDecision = decideAutoBet({
            settings,
            session,
            balance: capture.balance,
            remaining: market.remaining,
            rounds: rounds.filter(row => !row.syncId),
            back: tableOdds?.back || null,
            lay: tableOdds?.lay || null,
            commissionPct: settings?.historyCommissionPct ?? null,
          });
          if (!localDecision.shouldBet) {
            lastAutoClickRound = roundKey;
            if (localDecision.stopReason) {
              raiseLimitAlarm(localDecision.stopReason, localDecision.reason);
              if (embedded && localDecision.stopReason === 'target2x') desktopAutoClickSession = null;
            }
            const rawReason = localDecision.reason || 'No eligible bet for this round.';
            const error = localDecision.stopReason || /Collecting|History-based|break-even|100% exchange fee leaves no profit/i.test(rawReason)
              ? rawReason
              : `History-based bet skipped: ${rawReason}`;
            lastAutoClickAction = {
              at: Date.now(),
              round: roundKey,
              ok: false,
              ...(localDecision.stopReason ? { stopReason: localDecision.stopReason } : {}),
              error,
            };
            return;
          }
          num = localDecision.number;
          amt = localDecision.amount;
          side = localDecision.side === 'lay' ? 'lay' : 'back';
          minimumOdds = localDecision.minimumOdds ?? null;
          maximumOdds = localDecision.maximumOdds ?? null;
        } else if (targetNumber === 'prediction') {
          const predictionBet = choosePredictionBet();
          if (predictionBet.error) {
            lastAutoClickRound = roundKey;
            lastAutoClickAction = { at: Date.now(), round: roundKey, ok: false, error: predictionBet.error };
            return;
          }
          num = predictionBet.number;
          amt = Number(targetAmount);
        } else {
          if (settings.autoClickSmartStreak) {
            const step = V32.smartStreakStep(rounds.map(x => x.n), settings.autoClickAmount, {
              trigger: settings.autoClickSmartStreakTrigger,
              mult: settings.autoClickSmartStreakMult,
            });
            if (step && step.action === 'wait') {
              lastAutoClickAction = { at: Date.now(), round: roundKey, ok: false, error: step.reason };
              return;
            }
            if (step && step.action === 'bet') {
              targetNumber = step.number;
              targetAmount = step.amount;
            }
          }
          const pick = chooseClick(targetNumber, targetAmount);
          if (pick.error) {
            lastAutoClickAction = { at: Date.now(), round: roundKey, ok: false, error: `Auto-click paused: ${pick.error}` };
            return;
          }
          num = pick.number;
          amt = pick.amount;
        }
      }

      if (![8, 9, 10, 11].includes(num) || !(amt > 0)) {
        lastAutoClickAction = { at: Date.now(), round: roundKey, ok: false, error: 'Auto-click paused: choose Player 8, 9, 10 or 11 and an amount above 0.' };
        return;
      }

      const liveOdds = side === 'lay' ? (tableOdds?.lay?.[num] ?? maximumOdds) : (tableOdds?.back?.[num] ?? minimumOdds);
      const betLimit = evaluateBankrollLimits({
        settings,
        session,
        balance: capture.balance,
        stake: amt,
        side,
        odds: liveOdds,
      });
      if (!betLimit.allowed) {
        if (betLimit.reached) {
          raiseLimitAlarm(betLimit.reached, betLimit.reason);
          if (embedded && betLimit.reached === 'target2x') desktopAutoClickSession = null;
        }
        lastAutoClickAction = {
          at: Date.now(),
          round: roundKey,
          number: num,
          amount: amt,
          ok: false,
          ...(betLimit.reached ? { stopReason: betLimit.reached } : {}),
          error: betLimit.reason,
        };
        return;
      }

      lastAutoClickRound = roundKey;
      const submissionTimeLeft = betSubmissionWindow(roundKey, minimumOdds, true, amt, {
        number: num,
        side,
        minimumOdds,
        maximumOdds,
        paperQuoteRequired: false,
      });
      await executePlay({ num, amt, side, submissionTimeLeft, roundKey, minimumOdds, maximumOdds,
        generation, betSession, afterRoundCount });
    } catch (e) {
      lastAutoClickRound = roundKey;
      lastAutoClickAction = {
        at: Date.now(),
        round: roundKey,
        ok: false,
        error: e.message,
      };
    } finally {
      autoClicking = false;
      broadcast();
    }
  }
  function isOwnPage(u) {
    try {
      const x = new URL(u);
      if (!['localhost', '127.0.0.1', '[::1]'].includes(x.hostname)) return false;
      if (demo && x.pathname === '/demo') return false; // the tests' practice table
      return !boundPort || x.port === String(boundPort);
    } catch { return false; }
  }

  async function keepFocused(page) {
    try {
      const s = await page.context().newCDPSession(page);
      await s.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    } catch { }
  }
  let screencastActive = false;
  async function syncScreencast() {
    if (!castSession) { screencastActive = false; return; }
    const want = viewers.size > 0;
    if (want === screencastActive) return;
    screencastActive = want;
    try {
      if (want) {
        await castSession.send('Page.startScreencast', { format: 'jpeg', quality: 48, maxWidth: 960, maxHeight: 540, everyNthFrame: 2 });
      } else {
        await castSession.send('Page.stopScreencast');
      }
    } catch { screencastActive = false; }
  }
  async function watchPage(page) {
    if (castPage === page || !context) return;
    const old = castSession;
    castPage = page; castSession = null; screencastActive = false;
    if (old) old.detach().catch(() => { });
    try {
      const s = await page.context().newCDPSession(page);
      s.on('Page.screencastFrame', ({ data, sessionId }) => {
        s.send('Page.screencastFrameAck', { sessionId }).catch(() => { });
        if (castSession === s && viewers.size > 0) pushFrame(Buffer.from(data, 'base64'));
      });
      castSession = s;
      await syncScreencast();
    } catch { }
    page.on('close', () => {
      if (castPage !== page || !context) return;
      castPage = null;
      const next = gamePage || context.pages().at(-1);
      if (next) watchPage(next);
    });
  }

  // ---------------------------------------------------------------- the game window
  async function openBrowser() {
    if (launch) return launch();
    const { chromium } = require('playwright-core');
    const options = { headless, viewport: null, args: ['--no-first-run', '--no-default-browser-check', ...KEEP_RUNNING_ARGS] };
    const errors = [];
    for (const channel of ['chrome', 'msedge', undefined]) {
      try { return await chromium.launchPersistentContext(profileDir, { ...options, channel }); }
      catch (e) { errors.push(String(e.message || e).split('\n')[0]); }
    }
    throw new Error(`Could not open Google Chrome or Microsoft Edge. Install Google Chrome and try again. (${errors[0]})`);
  }

  async function start(rawUrl) {
    let u;
    try { u = new URL(String(rawUrl || '').trim()); } catch { }
    if (!u || !['http:', 'https:'].includes(u.protocol)) return { ok: false, error: 'Enter the full game address, starting with https://' };
    if (embedded || context) await stop('');
    url = u.href; store.saveUrl(url);
    lastStrip = null;
    setCapture({ status: 'starting', liveAuto:null, timer:null, note: 'Opening the game window…', url, lastSnapshotAt: 0, lastRoundAt: 0, waitingWarning: false, startedAt: Date.now(), firstBalance: null });
    if (embedded) {
      setCapture({ status: 'waiting', note: 'Open the game in the Live tab to capture results.' });
      try {
        const landed = await embedded.open(url);
        if (capture.status === 'waiting' && usesRidersCard32() &&
            /^https?:\/\/(?:www\.)?ridersexch\.com\/(?:[?#].*)?$/i.test(landed || '')) {
          setCapture({ note: 'RidersExch opened its homepage. Sign in if prompted, then open 32 Cards in the Live tab to capture results.' });
        }
        return { ok: true };
      } catch (e) {
        setCapture({ status: 'error', note: e.message });
        return { ok: false, error: e.message };
      }
    }
    try { context = await openBrowser(); }
    catch (e) { context = null; setCapture({ status: 'error', note: e.message }); return { ok: false, error: e.message }; }
    const ctx = context;
    ctx.on('close', () => {
      if (context === ctx) context = null;
      castPage = null; frame = null;
      if (!stopping) setCapture({ status: 'stopped', note: 'The game window was closed. Click Start capture to open it again.' });
    });
    await ctx.exposeBinding('__v32Report', (src, snap) => {
      // Never read the monitor's own pages (the dashboard shows results, balances and tables that
      // would look like a game). Only the game is read.
      let frameUrl = '';
      try { frameUrl = src.frame ? src.frame.url() : src.page.url(); } catch { }
      if (isOwnPage(frameUrl)) {
        if (Date.now() - ownPageWarnedAt > 10000) {
          ownPageWarnedAt = Date.now();
          setCapture({ note: 'The game window is showing this monitor, not the game. Open V-32 Cards in that window (Virtual Game → V-32 Cards); this dashboard is not read.' });
        }
        return;
      }
      if (snap && Array.isArray(snap.results) && src.page && src.page !== gamePage) {
        gamePage = src.page;
        watchPage(gamePage);
        // The table's address is shown but not saved: on Broplay, opening it directly sends you
        // to the logged-out home page, so the start address stays the one you entered.
        try { setCapture({ gameUrl: gamePage.url() }); } catch { }
      }
      if (snap && snap.disconnected && src.frame) reconnect(src.frame);
      if (src.frame) gameFrame = src.frame;
      onSnapshot(snap);
    });
    await ctx.addInitScript({ path: STAY_VISIBLE_SCRIPT });
    await ctx.addInitScript({ path: CAPTURE_SCRIPT });
    const page = ctx.pages()[0] || await ctx.newPage();
    keepFocused(page); watchPage(page); watchForGamesList(page);
    ctx.on('page', p => { keepFocused(p); watchForGamesList(p); if (!gamePage) watchPage(p); });
    setCapture({ status: 'waiting', note: 'Game window open. Log in if asked and open V-32 Cards; results appear here as rounds finish.' });
    page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => {
      if (context === ctx && capture.status === 'waiting') setCapture({ note: `The page did not load (${String(e.message).split('\n')[0]}). Check the address, or load it in the game window.` });
    });
    return { ok: true };
  }

  // Brings the monitor's own game window to the front, so it is easy to tell apart from other browsers.
  async function showWindow() {
    const page = gamePage || castPage || (context && context.pages().at(-1));
    if (!page) return { ok: false, error: 'The game window is not open. Click Start capture first.' };
    try { await page.bringToFront(); } catch { }
    return { ok: true, pages: context ? context.pages().map(p => p.url()) : [] };
  }

  async function stop(note = 'Capture stopped.') {
    captureGeneration++;
    lastConfirmedAutoBet = null;
    briefStripLossAt = null;
    stripGapTiming = null;
    lastReadableStripAt = 0;
    market = null;
    roundQuote = null;
    ambiguousQuote = false;
    quotedMarketClosedAt = null;
    nextMarketRound = null;
    openPriceWithoutClock = false;
    unchangedStripMarkets.clear();
    if (practice?.active && (practice.marketRound || practice.nextOdds)) {
      practice = { ...practice, marketRound: null, nextOdds: null };
      store.savePractice(practice);
    }
    const ctx = context;
    context = null; castPage = null; castSession = null; gamePage = null; gameFrame = null; frame = null; lastStrip = null;
    stopping = true;
    try { if (embedded) await embedded.close(); else if (ctx) await ctx.close(); } catch { } finally { stopping = false; }
    setCapture({ status: 'stopped', resultGapPending: false, note });
    return { ok: true };
  }

  // ---------------------------------------------------------------- HTTP
  function readJson(req) {
    return new Promise((resolve, reject) => {
      let body = '';
      req.on('data', c => { body += c; if (body.length > 1e5) { reject(Object.assign(new Error('Too large'), { statusCode: 413 })); req.destroy(); } });
      req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch { reject(Object.assign(new Error('Bad JSON'), { statusCode: 400 })); } });
    });
  }
  function csv() {
    const lines = ['time,winner,round_id,gap'];
    for (const r of rounds) lines.push(`${new Date(r.t).toISOString()},${r.n},${r.round || ''},${r.gap ? 1 : 0}`);
    return lines.join('\n') + '\n';
  }

  let boundPort = port;
  async function handle(req, res) {
    // Local use only: other websites can't drive it (checked by Host, and by Origin on POST).
    const host = String(req.headers.host || '');
    const allowed = [`localhost:${boundPort}`, `127.0.0.1:${boundPort}`];
    if (apiKey && req.headers.authorization !== `Bearer ${apiKey}`) { res.writeHead(401).end(); return; }
    if (!allowed.includes(host)) { res.writeHead(403).end('forbidden'); return; }
    if (req.method === 'POST' && req.headers.origin && !allowed.map(h => `http://${h}`).includes(req.headers.origin)) { res.writeHead(403).end('forbidden'); return; }
    const { pathname } = new URL(req.url, `http://${host}`);
    const json = (code, body) => res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));

    if (req.method === 'GET') {
      if (demo && pathname === '/demo') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return fs.createReadStream(path.join(PUBLIC_DIR, 'demo.html')).pipe(res);
      }
      if (STATIC[pathname]) {
        const [file, type] = STATIC[pathname];
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
        return fs.createReadStream(path.join(PUBLIC_DIR, file)).pipe(res);
      }
      if (pathname === '/models.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        return fs.createReadStream(path.join(__dirname, 'lib', 'models.js')).pipe(res);
      }
      if (pathname === '/game.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        return fs.createReadStream(path.join(__dirname, 'lib', 'game.js')).pipe(res);
      }
      if (pathname === '/api/state') return json(200, state());
      if (pathname === '/api/history/strategy-review') {
        const source = new URL(req.url, `http://${host}`).searchParams.get('source');
        if (source !== null && !SYNC_SOURCE.test(source)) return json(400, { ok: false, error: 'Invalid round source.' });
        let reviewRows = rounds.filter(row => !row.syncId);
        if (source) {
          const prefix = `${source}:`;
          const index = row => Number(row.syncId.slice(prefix.length));
          reviewRows = rounds.filter(row => row.syncId?.startsWith(prefix)).sort((a, b) => index(a) - index(b))
            .map((row, i, rows) => index(row) !== (i ? index(rows[i - 1]) + 1 : 0) ? { ...row, gap: true } : row);
        }
        return json(200, { ...V32.reviewQuotedRounds(reviewRows, null, settings?.historyCommissionPct ?? null, odds.win),
          currentPaper: !source ? currentPaperQuote()?.paper ?? null : null });
      }
      if (pathname === '/api/history') {
        const u = new URL(req.url, `http://${host}`);
        const fromStr = u.searchParams.get('from');
        const toStr = u.searchParams.get('to');
        const limit = Math.min(500, Math.max(1, Number(u.searchParams.get('limit')) || 50));
        const offset = Math.max(0, Number(u.searchParams.get('offset')) || 0);
        const excludeLatest = u.searchParams.has('excludeLatest') ? Math.max(0, Number(u.searchParams.get('excludeLatest')) || 0) : 10;
        const fromMs = fromStr ? new Date(fromStr + 'T00:00:00').getTime() : null;
        const toMs = toStr ? new Date(toStr + 'T23:59:59.999').getTime() : null;
        const poolEnd = Math.max(0, rounds.length - excludeLatest);
        const matched = [];
        for (let i = poolEnd - 1; i >= 0; i--) {
          const r = rounds[i];
          if (fromMs != null && !Number.isNaN(fromMs) && r.t < fromMs) continue;
          if (toMs != null && !Number.isNaN(toMs) && r.t > toMs) continue;
          matched.push({ r, idx: i });
        }
        const page = matched.slice(offset, offset + limit).map(({ r, idx }) => {
          const isBoundary = row => row.gap || (row.round && row.quote?.round && row.round !== row.quote.round);
          if (isBoundary(r)) return { ...r, preds: null };
          const prefix = r.syncId?.slice(0, r.syncId.lastIndexOf(':') + 1);
          let expectedOffset = prefix ? Number(r.syncId.slice(prefix.length)) - 1 : null;
          const hist = [];
          for (let i = idx - 1; i >= 0 && hist.length < 200; i--) {
            const previous = rounds[i];
            if (prefix ? !previous.syncId?.startsWith(prefix) : previous.syncId) continue;
            if (isBoundary(previous) || (prefix && Number(previous.syncId.slice(prefix.length)) !== expectedOffset)) break;
            hist.push(previous.n);
            if (prefix) expectedOffset--;
          }
          if (!hist.length) return { ...r, preds: null };
          hist.reverse();
          const auto = V32.autoChoose(hist);
          return {
            ...r,
            preds: {
              auto: V32.SYSTEMS[auto.method](hist),
              autoMethod: auto.method.replace('Always ', ''),
              hot: V32.SYSTEMS['Hottest in last 20'](hist),
              rep: V32.SYSTEMS['Repeat last winner'](hist),
              pat: V32.SYSTEMS['Pattern: after the last 2 results'](hist),
            },
          };
        });
        return json(200, { total: matched.length, offset, limit, items: page });
      }
      if (pathname === '/api/rounds.csv') {
        return res.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="Gecko.v2-rounds.csv"' }).end(csv());
      }
      if (pathname === '/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.write(`data: ${JSON.stringify(state())}\n\n`);
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return;
      }
      if (pathname === '/preview') {
        res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        viewers.add(res);
        syncScreencast();
        if (frame) writeFrame(res, frame);
        req.on('close', () => { viewers.delete(res); syncScreencast(); });
        return;
      }
    }
    if (req.method === 'POST') {
      const body = await readJson(req);
      if (pathname === '/api/sync/rounds' && !embedded) {
        const { source, offset, items } = body || {};
        if (typeof source !== 'string' || !SYNC_SOURCE.test(source) || !Number.isSafeInteger(offset) || offset < 0 ||
            !Array.isArray(items) || !items.length || items.length > 200 || !Number.isSafeInteger(offset + items.length) ||
            items.some(row => !row || !V32.isPlayer(row.n) || !Number.isSafeInteger(row.t) || row.t < 0 || row.t > 8640000000000000 ||
              (row.round != null && (typeof row.round !== 'string' || !SYNC_ROUND.test(row.round))) ||
              (row.quote != null && !syncQuote(row.quote, row.t)))) {
          return json(400, { ok: false, error: 'Invalid round batch.' });
        }
        const rows = items.map((row, i) => ({
          n: row.n, t: row.t, round: row.round ?? null,
          ...(row.gap === true ? {
            gap: true,
            ...(CAPTURE_GAP_REASONS.has(row.gapReason) ? { gapReason: row.gapReason } : {}),
            ...((row.gapReason === 'missing-result-strip' || row.gapReason === 'disconnect') && Number.isSafeInteger(row.stripUnavailableMs) &&
                row.stripUnavailableMs >= 0 && row.stripUnavailableMs <= row.t
              ? { stripUnavailableMs: row.stripUnavailableMs } : {}),
          } : {}),
          ...(row.quote ? { quote: syncQuote(row.quote, row.t) } : {}),
          ...(row.gap !== true && Number.isInteger(row.stripRecoveryMs) && row.stripRecoveryMs >= 0 && row.stripRecoveryMs <= 2000
            ? { stripRecoveryMs: row.stripRecoveryMs } : {}),
          ...(!row.quote && QUOTE_MISSES.has(row.quoteMiss) ? { quoteMiss: row.quoteMiss } : {}),
          syncId: `${source}:${offset + i}`,
        })).filter(row => !imported.has(row.syncId));
        if (rows.length) {
          store.appendRounds(rows);
          for (const row of rows) imported.add(row.syncId);
          rounds.push(...rows);
          broadcast();
        }
        return json(200, { ok: true, next: offset + items.length });
      }
      if (dataOnly) return json(403, { ok: false, error: 'This server accepts round sync only.' });
      if (pathname === '/api/start') return json(200, await start(body.url));
      if (pathname === '/api/stop') return json(200, await stop());
      if (pathname === '/api/show') return json(200, await showWindow());
      if (pathname === '/api/input') { const r = await remoteInput(body); return json(r.ok ? 200 : 400, r); }
      if (pathname === '/api/settings') {
        const r = V32.checkSettings({historyCommissionPct: settings?.historyCommissionPct,
          autoClickRecoveryTarget:settings?.autoClickRecoveryTarget, ...body});
        if (!r.ok) return json(400, r);
        const reset = body.resetRecovery===true && !body.syncOnly;
        if(reset && (!r.settings.autoClickPauseAfterLoss || (backendPlay && !Number.isSafeInteger(body.recoveryResetAt))))
          return json(400,{ok:false,error:'Enable pause after loss and confirm the reset on the server.'});
        if(reset) {
          autoClickRecoveryHits=0;
          betTracking.lossAt=backendPlay ? body.recoveryResetAt : Date.now();
          store.saveBetTracking(betTracking);
          lastAutoClickAction={at:Date.now(),round:capture.round,ok:false,
            error:'Pause restarted. Prediction hits: 0/'+(r.settings.autoClickRecoveryTarget??2)+'.'};
        }
        const wasWaiting = reset || autoClickWaitingForPrediction;
        const receiptHold = !!settings?.autoClickReceiptHold && (reset ||
          !(embedded && !backendPlay && !body.syncOnly && !settings.autoClick && r.settings.autoClick));
        settings = {...r.settings, autoClickReceiptHold: receiptHold,
          ...(receiptHold && settings.autoClickReceiptHoldReason ? {autoClickReceiptHoldReason: settings.autoClickReceiptHoldReason} : {}),
          autoClickWaitingForPrediction: wasWaiting && r.settings.autoClickPauseAfterLoss};
        autoClickWaitingForPrediction = settings.autoClickWaitingForPrediction;
        store.saveSettings(settings);
        if (session && session.active) { session.alarm = null; checkLimits(); saveSession(); }
        broadcast();
        if (settings.autoClick && settings.autoClickAmount > 0) {
          setTimeout(() => checkAndTriggerAutoClick(), 100);
        }
        return json(200, { ok: true });
      }
      if (pathname === '/api/practice/start') {
        const c = V32.checkPractice(body);
        if (!c.ok) return json(400, c);
        if (!tableOdds || !tableOdds.back) return json(400, { ok: false, error: "The table's odds haven't been read yet. Open V-32 Cards and wait until betting opens (the odds show instead of locks)." });
        practice = V32.newPractice(c.practice, rounds.map(x => x.n), Date.now());
        store.savePractice(practice); broadcast();
        return json(200, { ok: true });
      }
      if (pathname === '/api/practice/stop') {
        if (practice && practice.active) { practice = { ...practice, active: false, stopped: 'you', stoppedAt: Date.now() }; store.savePractice(practice); broadcast(); }
        return json(200, { ok: true });
      }
      if (pathname === '/api/session/start') { const r = startSession(body); return json(r.ok ? 200 : 400, r); }
      if (pathname === '/api/session/end') { const r = endSession(body.reason || 'ended'); return json(r.ok ? 200 : 400, r); }
      if (pathname === '/api/session/balance') {
        const v = Number(body.balance);
        if (!(Number.isFinite(v) && v >= 0)) return json(400, { ok: false, error: 'Enter your balance as a number.' });
        if (!session || !session.active) return json(400, { ok: false, error: 'No session is running.' });
        setBalance(v, 'typed');
        return json(200, { ok: true });
      }
      if (pathname === '/api/alarm/ack') {
        if (session && session.alarm) {
          session.alarm.acknowledged = true; saveSession();
          // A reached stop-loss, budget or time limit ends the session once you confirm you stopped.
          if (body.endSession) endSession(`limit: ${session.alarm.kind}`);
          broadcast();
        }
        return json(200, { ok: true });
      }
      if (pathname === '/api/click') {
        if (settings?.autoClickReceiptHold) return json(409, { ok: false, error: receiptHoldMessage });
        const pick = chooseClick(body.number, body.amount);
        if (pick.error) return json(400, { ok: false, error: pick.error[0].toUpperCase() + pick.error.slice(1) });
        const num = pick.number, amt = pick.amount;
        const afterRoundCount = rounds.length;
        const marketRound = capture.round;
        const timeLeft = pick.minimumOdds ? betSubmissionWindow(marketRound, pick.minimumOdds, false, amt, {
          number: num,
          side: 'back',
          minimumOdds: pick.minimumOdds,
          paperQuoteRequired: true,
        }) : undefined;
        const res = await clickGameNumberAndAmount(num, amt, 'back', timeLeft, marketRound, pick.minimumOdds);
        trackBetResult(res, num, amt, afterRoundCount, capture.round === marketRound ? marketRound : null);
        lastAutoClickAction = {
          at: Date.now(),
          round: capture.round || 'manual',
          number: num,
          amount: amt,
          ok: res.ok,
          error: settings?.autoClickReceiptHold ? receiptHoldMessage : res.ok ? null : res.error,
          detail: res,
        };
        broadcast();
        return json(res.ok ? 200 : 400, res);
      }
      if (pathname === '/api/autoclick' || pathname === '/api/autoclick/toggle') {
        if (!settings) settings = store.loadSettings() || {};
        const resumeAfterReview = !backendPlay && body.enabled === true && !settings.autoClick && settings.autoClickReceiptHold;
        if (body.enabled !== undefined) settings.autoClick = !!body.enabled;
        if (body.number !== undefined) settings.autoClickNumber = String(body.number);
        if (body.amount !== undefined) settings.autoClickAmount = Number(body.amount) > 0 ? Number(body.amount) : null;
        if (body.pauseAfterLoss !== undefined) settings.autoClickPauseAfterLoss = !!body.pauseAfterLoss;
        if (body.dualBet !== undefined) settings.autoClickDualBet = !!body.dualBet;
        if (!settings.autoClickPauseAfterLoss && autoClickWaitingForPrediction) setAutoClickWaitingForPrediction(false);
        if (settings.autoClick && !(settings.autoClickAmount > 0)) { settings.autoClick = false; return json(400, { ok: false, error: 'Enter the amount to bet (₹) before turning auto-click on.' }); }
        if (resumeAfterReview) {
          settings.autoClickReceiptHold = false;
          delete settings.autoClickReceiptHoldReason;
          lastAutoClickAction = null;
        }
        store.saveSettings(settings);
        broadcast();
        if (settings.autoClick) {
          setTimeout(() => checkAndTriggerAutoClick(), 100);
        }
        return json(200, { ok: true, settings });
      }
    }
    return json(404, { ok: false, error: 'Not found' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(e => {
      if (res.headersSent) return res.destroy();
      res.writeHead(e.statusCode || 500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: false, error: e.statusCode ? e.message : 'Request failed. Check the server log.' }));
      if (!e.statusCode) console.error(e);
    });
  });

  return {
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => { boundPort = server.address().port; resolve(boundPort); });
    }),
    close: async ({ preserveObservation = false } = {}) => {
      clearInterval(grabTimer); clearInterval(limitTimer); clearInterval(staleTimer); clearInterval(awakeTimer);
      for (const res of [...clients, ...viewers]) res.end();
      if (!preserveObservation) await stop('');
      clearTimeout(broadcastTimer);
      await new Promise(r => server.close(r));
    },
    onSnapshot, state, start, stop, isOwnPage,
    observationState: () => ({
      capture, lastStrip, pendingGapReason, lastReadableStripAt, briefStripLossAt, stripGapTiming,
      market, roundQuote, ambiguousQuote, quotedMarketClosedAt, nextMarketRound, openPriceWithoutClock,
      settledQuoteRound, zeroSince, unchangedStripMarkets: [...unchangedStripMarkets],
    }),
    onEmbeddedSnapshot(snap, frame, observedAt) {
      if (!embedded?.page() || stopping) return;
      if (snap.results?.length >= 5) gameFrame = frame;
      if (snap.disconnected) reconnect(frame);
      onSnapshot(snap, observedAt);
    },
    onEmbeddedReconnect(frame) {
      if (embedded?.page() && !stopping && frame) return reconnect(frame);
    },
    onEmbeddedNavigation: page => setTimeout(() => autoOpenGame(page), 4000),
    confirmedPage: offset=>({...receipts.page(offset),reviews:reviewHistory(betTracking).slice().reverse()}),
    roundsFrom: (offset, limit) => rounds.slice(offset, offset + limit),
    gamePages: () => (context ? context.pages() : []), // For the end-to-end tests.
    clickNumberAndAmount: (num, amt) => clickGameNumberAndAmount(num, amt),
    triggerAutoClick: checkAndTriggerAutoClick, playObservation, resolveReview,
  };
}

module.exports = { createMonitor };

if (require.main === module) {
  const port = Number(process.env.PORT) || 4331;
  const monitor = createMonitor({ port, headless: process.env.MONITOR_HEADLESS === '1', dataOnly: process.env.MONITOR_DATA_ONLY === '1' });
  monitor.listen().then(p => {
    const link = `http://localhost:${p}`;
    console.log(`Gecko.v2 Build is running at ${link}  (press Ctrl+C to quit)`);
    if (process.env.MONITOR_NO_OPEN !== '1' && process.env.MONITOR_DATA_ONLY !== '1') {
      const [cmd, args] = process.platform === 'darwin' ? ['open', [link]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', link]] : ['xdg-open', [link]];
      try { spawn(cmd, args, { stdio: 'ignore', detached: true }).unref(); } catch { }
    }
  }).catch(e => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${port} is busy. Is the monitor already running? Open http://localhost:${port}` : e);
    process.exit(1);
  });
  let quitting = false;
  const quit = () => {
    if (quitting) process.exit(0);
    quitting = true;
    console.log('Closing… (press Ctrl+C again to force)');
    setTimeout(() => process.exit(0), 5000).unref();
    monitor.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', quit);
  process.on('SIGTERM', quit);
}
