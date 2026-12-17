// Gecko.v2 Build desktop app. Capture and game input run on this computer.
const { app, BaseWindow, BrowserWindow, WebContentsView, Menu, Tray, nativeImage, Notification, ipcMain, shell, dialog, clipboard } = require('electron');
require('./browser-privacy').configureBrowserPrivacy(app);
const http = require('http');
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { createHash, randomUUID } = require('crypto');
const { createEmbedded } = require('./embedded');
const runtime = app.isPackaged ? path.join(process.resourcesPath, 'monitor') : path.join(__dirname, '..');
const { createMonitor } = require(path.join(runtime, 'server.js'));
const sampleVisual=require(path.join(runtime,'lib','visual-sampler.js')).sampler();
const apiKey = randomUUID();
const authorization = { Authorization: `Bearer ${apiKey}` };
let localMonitor, localPort, localStartup, game;
let syncTimer, syncGeneration = 0, syncFile, syncState;


const CONFIG_FILE = () => path.join(app.getPath('userData'), 'config.json');
const DEFAULTS = { mode: 'local', sshTarget: '', sshPort: 22, port: 4331, url: 'http://localhost:4331' };
// Your server's details, built into the app (see server.example.json).
const BUILT_IN = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'server.json'), 'utf8')); } catch { return {}; }
})();
const START = { ...DEFAULTS, ...BUILT_IN };

let config = null, win = null, settingsWin = null, tunnel = null, tunnelLog = '';
// The window: a native toolbar on top, the native sidebar on the left and the current tab's native
// screen. notice shows the app's own Connecting / error pages; calc is a hidden blank page that runs
// the bundled game.js and models.js.
let toolbar = null, sidebar = null, notice = null, calc = null, calcReady = false, tray = null, tab = 'dashboard', connected = false;
let sessionWin = null, monitorWin = null, lastState = null, askedSetup = false;
// Retain the existing profile and Chromium session paths across the display rename.
const profile = process.env.V32_USER_DATA || path.join(app.getPath('appData'), 'V-32 Monitor');
fs.mkdirSync(profile, {recursive:true});
app.setPath('userData', profile);
app.setPath('sessionData', profile);
let backendProfileError = null;
const backendProfile = (() => {
  const filename = path.join(app.getPath('userData'), 'backend-client.json');
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (!saved || Array.isArray(saved) || typeof saved !== 'object' ||
        typeof saved.url !== 'string') throw new Error('Invalid profile.');
  } catch (error) {
    if (error.code !== 'ENOENT') backendProfileError = 'Could not read the backend-client.json profile. Check its URL and account token.';
  }
  return {
    url: process.env.V32_BACKEND_URL ?? saved?.url ?? (app.isPackaged ? 'https://api.pokemonplay.space' : undefined),
    token: process.env.V32_BACKEND_TOKEN ?? saved?.token,
    deviceId: process.env.V32_BACKEND_DEVICE_ID ?? saved?.deviceId,
    attribution: process.env.V32_BACKEND_ATTRIBUTION === undefined ? saved?.attribution === true
      : process.env.V32_BACKEND_ATTRIBUTION === '1',
  };
})();
const loginRequired = app.isPackaged || process.env.V32_REQUIRE_LOGIN === '1';
const backendSessions = loginRequired || Boolean(backendProfile.url || backendProfile.token);
const backendAttribution = backendSessions && (loginRequired || backendProfile.attribution);
let loginWin, signedIn = false, loginBusy = false, signedInAccount = null;
let remoteSession = null, remotePastSessions = [], sessionPoll, sessionPollBusy = false, remoteSessionRevision = 0;
let observationInFlight = false, nextObservationAt = 0;
let sentReading = null, queuedReading = null;
let backendCaptureState = null;
let backendCaptureId = null;
// The app's native screens, one view each: { history: WebContentsView, ... }.
// "dashboard" is the Overview tab: the native live view on top, the native overview below it.
const NATIVE = { live: 'live.html', dashboard: 'overview.html', practice: 'practice.html', predictions: 'predictions.html', charts: 'charts.html', odds: 'odds.html', history: 'history.html' };
let natives = {};
const TOOLBAR_H = 52, SIDEBAR_W = 340;
let overviewExpanded = false;

function loadConfig() {
  let saved;
  try { saved = JSON.parse(fs.readFileSync(CONFIG_FILE(), 'utf8')); } catch { return null; }
  const c = { ...START, ...saved };
  // The monitor's port moved from 4330 to 4331: carry settings saved with the old default along.
  if (Number(saved.port) === 4330 && START.port !== 4330) c.port = START.port;
  if (/^http:\/\/(localhost|127\.0\.0\.1):4330\/?$/.test(saved.url || '')) c.url = `http://localhost:${START.port}`;
  return c;
}
function saveConfig(c) {
  fs.mkdirSync(path.dirname(CONFIG_FILE()), { recursive: true });
  fs.writeFileSync(CONFIG_FILE(), JSON.stringify(c, null, 2));
}
function validate(c) {
  if (c.mode === 'local') return null;
  const port = Number(c.port), sshPort = Number(c.sshPort);
  if (c.mode === 'ssh') {
    if (!/^[\w.-]+@[\w.-]+$|^[\w.-]+$/.test(String(c.sshTarget || ''))) return 'Enter the server as user@host (for example monitor@203.0.113.5).';
    if (!(port > 0 && port < 65536)) return 'Enter the monitor port (4331 unless you changed it).';
    if (!(sshPort > 0 && sshPort < 65536)) return 'Enter the SSH port (22 unless you changed it).';
    return null;
  }
  try { const u = new URL(c.url); if (!/^https?:$/.test(u.protocol)) throw 0; } catch { return 'Enter a full address such as http://localhost:4331.'; }
  return null;
}
const dashboardUrl = () => `http://127.0.0.1:${localPort}`;
const localFetch = (url, options = {}) => fetch(url, { ...options, headers: { ...options.headers, ...authorization } });

function restartSync() {
  clearTimeout(syncTimer);
  const epoch = ++syncGeneration;
  stopTunnel();
  if (backendAttribution) return;
  if (!backendSessions && config.mode === 'local') return;
  const remote = { ...config };
  const deviceId = captureDeviceId();
  const key = backendSessions
    ? createHash('sha256').update(JSON.stringify([backendProfile.url, backendProfile.token, deviceId])).digest('hex')
    : remote.mode === 'ssh' ? JSON.stringify([remote.sshTarget, remote.sshPort, remote.port]) : new URL(remote.url).origin;
  const remoteUrl = remote.mode === 'ssh' ? `http://127.0.0.1:${remote.port}` : remote.url;
  const batchSize = 100;
  async function sync() {
    let delay = 5000;
    try {
      const offset = syncState.offsets[key] ?? 0;
      const items = localMonitor.roundsFrom(offset, batchSize);
      if (items.length) {
        if (!backendSessions && remote.mode === 'ssh' && !tunnel) await startTunnel();
        if (epoch !== syncGeneration) return;
        let result;
        if (backendSessions) {
          result = await backendRequest('/v1/rounds', { deviceId, offset, items });
        } else {
          const response = await fetch(new URL('/api/sync/rounds', remoteUrl), {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ source: syncState.source, offset, items }),
          });
          if (!response.ok) throw new Error(`Server returned HTTP ${response.status}`);
          result = await response.json();
        }
        if (result.next !== offset + items.length) throw new Error('Invalid sync acknowledgement');
        if (epoch !== syncGeneration) return;
        const next = { ...syncState, offsets: { ...syncState.offsets, [key]: result.next } };
        fs.writeFileSync(syncFile + '.tmp', JSON.stringify(next), { mode: 0o600 });
        fs.renameSync(syncFile + '.tmp', syncFile);
        syncState = next;
        delay = items.length === batchSize ? 0 : delay;
      }
    } catch (error) {
      console.error('Round sync:', error.message);
      delay = 30000;
    }
    if (epoch === syncGeneration) syncTimer = setTimeout(sync, delay);
  }
  syncTimer = setTimeout(sync, 0);
}

async function listenLocal() {
  const dir = signedInAccount
    ? path.join(app.getPath('userData'), 'accounts', signedInAccount) : app.getPath('userData');
  syncFile = path.join(dir, 'round-sync.json');
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(syncFile)) syncState = JSON.parse(fs.readFileSync(syncFile, 'utf8'));
  else {
    syncState = { source: randomUUID(), offsets: {} };
    fs.writeFileSync(syncFile, JSON.stringify(syncState), { mode: 0o600 });
  }
  localMonitor = createMonitor({
    port: 0, dataDir: path.join(dir, 'monitor-data'), apiKey,
    // Never fall back to the standalone dashboard's betting logic, even offline.
    backendExecution: event => backendRequest('/v1/auto-click/execution',event),
    backendReview: review => backendRequest('/v1/auto-click/review', review),
    backendPlay: async request => {
      decisionStarted = Date.now();
      try { return await backendRequest('/v1/auto-click/decision', request); }
      finally { decisionStarted = 0; }
    },
    embedded: {
      async open(url) {
        const loading = game.open(url);
        showTab('live');
        await loading;
        return game.view.webContents.getURL();
      },
      close() { game?.close(); },
      page() { return game?.active ? game.page : null; },
    },
  });
  localPort = await localMonitor.listen();
}

// ------------------------------------------------------------------ SSH tunnel
function portOpen(port) {
  return new Promise(resolve => {
    const s = net.connect({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
    s.setTimeout(800, () => { s.destroy(); resolve(false); });
  });
}
function stopTunnel() {
  if (tunnel) { tunnel.removeAllListeners('exit'); tunnel.kill(); tunnel = null; }
}
async function startTunnel() {
  stopTunnel();
  const port = Number(config.port);
  if (await portOpen(port)) {
    throw new Error(`Port ${port} on this Mac is already in use (is a monitor or another tunnel already running here?). Stop it, or use "Direct address" with http://localhost:${port}.`);
  }
  tunnelLog = '';
  tunnel = spawn('ssh', [
    '-N', '-p', String(Number(config.sshPort)),
    '-o', 'BatchMode=yes',               // never hang on a password prompt: use your SSH key
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3',
    '-o', 'StrictHostKeyChecking=accept-new',
    ...(process.platform === 'darwin' ? ['-o', 'UseKeychain=yes', '-o', 'AddKeysToAgent=yes'] : []),
    '-L', `${port}:127.0.0.1:${port}`,
    String(config.sshTarget),
  ]);
  tunnel.stderr.on('data', d => { tunnelLog = (tunnelLog + d).slice(-2000); });
  const proc = tunnel;
  // Wait for the forwarded port to answer, or for ssh to give up.
  for (let i = 0; i < 40; i++) {
    if (proc.exitCode != null) break;
    if (await portOpen(port)) {
      proc.on('exit', () => { if (tunnel === proc) tunnel = null; });
      return;
    }
    await new Promise(r => setTimeout(r, 250));
  }
  const why = tunnelLog.trim().split('\n').pop() || 'ssh did not connect in time.';
  stopTunnel();
  if (/Permission denied/i.test(tunnelLog)) {
    const key = defaultKey();
    if (key && keyReady(key)) {
      throw new Error(`The server refused the login for ${config.sshTarget}. Check the user name in Server settings, and that this Mac's key (${path.basename(key)}.pub) is in the server's ~/.ssh/authorized_keys.`);
    }
    const err = new Error(key
      ? `Your SSH key (${path.basename(key)}) is locked with a passphrase. Enter it once and your Mac's keychain will remember it.`
      : `The server did not accept a login for ${config.sshTarget}. This Mac has no SSH key in ~/.ssh, or the server doesn't know it yet.`);
    err.need = key ? 'passphrase' : null;
    throw err;
  }
  if (/timed out|No route|Could not resolve/i.test(tunnelLog)) {
    throw new Error(`Can't reach the server ${config.sshTarget}. Check your internet connection and that the server is running. (${why})`);
  }
  throw new Error(`Could not open the SSH tunnel to ${config.sshTarget}: ${why}`);
}

// The SSH key ssh uses by default, if this Mac has one.
function defaultKey() {
  const dir = path.join(app.getPath('home'), '.ssh');
  for (const name of ['id_ed25519', 'id_ecdsa', 'id_rsa']) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

// True when ssh can use the key without asking: it has no passphrase, or it is loaded in the agent.
function keyReady(key) {
  const { execFileSync } = require('child_process');
  try { execFileSync('ssh-keygen', ['-y', '-P', '', '-f', key], { stdio: 'ignore', timeout: 5000 }); return true; } catch {}
  try {
    const fp = execFileSync('ssh-keygen', ['-lf', key + '.pub'], { encoding: 'utf8', timeout: 5000 }).split(/\s+/)[1];
    const loaded = execFileSync('ssh-add', ['-l'], { encoding: 'utf8', timeout: 5000 });
    return !!fp && loaded.includes(fp);
  } catch { return false; }
}

// Saves the key's passphrase in the macOS keychain with `ssh-add --apple-use-keychain`. The
// passphrase goes to ssh-add through a one-off askpass helper and is never written to disk.
function unlockKey(passphrase) {
  return new Promise(resolve => {
    const key = defaultKey();
    if (!key) return resolve({ ok: false, error: 'No SSH key found in ~/.ssh.' });
    const helper = path.join(app.getPath('userData'), 'askpass.sh');
    fs.mkdirSync(path.dirname(helper), { recursive: true });
    // Answers only the first prompt: ssh-add asks again after a wrong passphrase, and the empty
    // second answer makes it stop at once instead of looping.
    const asked = path.join(app.getPath('userData'), `askpass-${process.pid}-${Date.now()}`);
    fs.writeFileSync(helper, '#!/bin/sh\nif [ -e "$V32_SSH_ASKED" ]; then echo; exit 0; fi\n: > "$V32_SSH_ASKED"\nprintf "%s\\n" "$V32_SSH_PASS"\n', { mode: 0o700 });
    const args = process.platform === 'darwin' ? ['--apple-use-keychain', key] : [key];
    const p = spawn('ssh-add', args, {
      env: { ...process.env, SSH_ASKPASS: helper, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: process.env.DISPLAY || ':0', V32_SSH_PASS: passphrase, V32_SSH_ASKED: asked },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { out += d; });
    const timer = setTimeout(() => p.kill(), 10000);
    p.on('exit', code => {
      clearTimeout(timer);
      fs.rmSync(asked, { force: true });
      resolve(code === 0 ? { ok: true } : { ok: false, error: (!out.trim() || /bad passphrase|incorrect|empty passphrase|failed/i.test(out)) ? 'That passphrase is not right. Try again.' : (out.trim().split('\n').pop() || 'The key could not be unlocked.') });
    });
  });
}

// ------------------------------------------------------------------ live status from the server
// The app follows the server's own /events stream (the same one the dashboard uses) and keeps a
// short summary for the toolbar and the menu-bar item.
let status = { connected: false };
let events = null, eventsRetry = null;

function summarize(st) {
  const c = st.capture || {};
  const s = st.session && st.session.status;
  return {
    connected: true,
    capture: c.status || 'stopped',             // stopped | starting | waiting | live | stale
    note: c.note || '',
    balance: c.balance,
    timer: c.timer,
    url: st.url || '',
    practiceActive: st.practice?.active === true,
    confirmed: st.autoClick?.confirmed,
    limit: s && s.reached ? s.reached : null,    // a session limit reached (loss / profit / time)
  };
}

function stopEvents() {
  clearTimeout(eventsRetry);
  if (events) { events.destroy(); events = null; }
}

function followEvents() {
  stopEvents();
  if (!connected) return;
  const base = new URL(dashboardUrl());
  const req = http.get({ host: base.hostname, port: base.port || 80, path: '/events', headers: { Accept: 'text/event-stream', ...authorization } }, res => {
    if (res.statusCode !== 200) { res.resume(); return retry(); }
    res.setEncoding('utf8');
    let buf = '';
    res.on('data', chunk => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const data = block.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5)).join('\n');
        if (!data) continue;
        try { const st = JSON.parse(data); lastState = st; sendSidebar(); sendNatives(); setStatus(summarize({ ...st, ...backendCaptureState })); firstSetup(st); refreshCalc(); handleAlarm(st); handlePractice(st); } catch {}
      }
    });
    res.on('end', retry);
    res.on('error', retry);
  });
  req.on('error', retry);
  events = req;
  function retry() {
    if (events !== req) return;
    events = null;
    if (connected) eventsRetry = setTimeout(followEvents, 2000);
  }
}

// Only forward display fields. Never send a request body, page contents or authentication data to the log.
let lastAcceptedAt = 0, observationIssue = '', sessionIssue = false, decisionStarted = 0;
function activitySnapshot(st) {
  const ac = st.autoClick || {}, action = ac.lastAction, capture = st.capture || {};
  return {
    riskBlocked: !!(ac.enabled && action?.riskBlocked && action.round===capture.round && !ac.receiptHold && !ac.waitingForPrediction),
    calculation: ac.calculation,
    reviewPositions: ac.review?.receipt?.basket?.legs?.slice(0,4).map(l=>({side:l.side,number:l.number,amount:l.amount,price:l.price})),
    reviewSide: ac.review?.receipt?.side, reviewNumber: ac.review?.receipt?.number, reviewAmount: ac.review?.receipt?.amount,
    reviewMatched: ac.review?.receipt?.matched?.length,
    reviewCount: ac.review?.receipt?.basket?.legs?.length,
    backend: backendSessions, session: !!(backendSessions ? remoteSession : st.session?.active),
    configured: ac.configured, enabled: ac.enabled, hold: ac.receiptHold, holdReason: ac.receiptHoldReason,
    reviewRound: ac.review?.receipt?.marketRound, waiting: ac.waitingForPrediction, round: capture.round, capture: capture.status,
    lastAcceptedAt, observationIssue, sessionIssue, decisionStarted, phase: ac.phase,
    action: action && { at: action.at, round: action.round, ok: action.ok,
      note: action.note, combination:action.combination, error: action.error?.slice(0, 350), stop: action.stopReason, number: action.number,
      amount: action.amount, side: action.side, attempted: !!action.detail?.attempted, skipped: action.skipped || action.detail?.skipped,
      failed: action.failed || (!!action.detail && !action.ok && !action.detail.skipped) },
  };
}

// What the native sidebar needs from the server's state.
function sendSidebar() {
  if (!sidebar) return;
  const st = connected && lastState ? { ...lastState, ...backendCaptureState } : null;
  sidebar.webContents.send('state', st && {
    url: st.url, capture: st.capture, settings: remoteSession ? { ...st.settings, ...remoteSession.limits } : st.settings,
    session: backendSessions ? remoteSession : st.session,
    sessionRounds: st.sessionRounds, autoClick: st.autoClick, activity: activitySnapshot(st),
  });
}

// What each native screen needs from the server's state (null = not connected).
const NATIVE_DATA = {
  live: st => {
    const c = st.capture || {}, win = (st.odds && st.odds.win) || null, live = st.liveValues || [];
    const best = win ? [8, 9, 10, 11].reduce((a, b) => (win[b] > win[a] ? b : a)) : null;
    const P = st.practice;
    return { embedded: true, activity: activitySnapshot(st), capture: { status: c.status, timer: c.timer, timerAt:c.timerAt ?? c.lastSnapshotAt, balance: c.balance },
      confirmed: st.autoClick?.confirmed, receiptHold: st.autoClick?.receiptHold,
      values: (st.values || []).slice(-21), total: st.total, latest: st.recent && st.recent[0],
      liveValues: live.length, liveBestHits: live.filter(v => v === best).length, win,
      back: (st.odds && st.odds.back) || (st.tableOdds && st.tableOdds.back) || null, tableOdds: st.tableOdds,
      practice: P && { ...P, bets: (P.bets || []).slice(-3), curve: undefined }, liveAuto: c.liveAuto ?? lastCalc?.liveAuto };
  },
  dashboard: st => ({ liveAuto:st.capture?.liveAuto ?? lastCalc?.liveAuto, odds: { win: st.odds && st.odds.win }, values: (st.values || []).slice(-1), liveValues: st.liveValues, total: st.total, latest: lastCalc && lastCalc.latest }),
  charts: st => ({ session: st.session, settings: st.settings, values: st.values, total: st.total, win: st.odds && st.odds.win, pastSessions: st.pastSessions }),
  odds: st => ({ odds: st.odds, calc: lastCalc && lastExact && { obs: lastCalc.obs, exact: lastExact.exact, cardNames: lastExact.cardNames } }),
  history: st => ({ reviewedAt:st.autoClick?.reviewedAt, confirmedCount:st.autoClick?.confirmed?.total, values: st.values, gaps: st.gaps, total: st.total, pastSessions: st.pastSessions }),
  practice: st => ({ practice: st.practice, practiceMethods: st.practiceMethods, settings: st.settings,
    balance: st.capture && st.capture.balance, odds: { win: st.odds && st.odds.win } }),
  predictions: st => ({
    calc: lastCalc, win: backendSessions ? lastCalc?.win : st.odds?.win,
    odds: backendSessions ? lastCalc?.back : st.tableOdds?.back, oddsAt: backendSessions ? lastCalc?.at : st.tableOdds?.at,
    reviewRevision: backendSessions ? Math.floor(Date.now() / 5000)
      : `${st.total}:${st.paperRevision ?? ''}:${st.settings?.historyCommissionPct ?? ''}`,
  }),
};
function sendNative(name) {
  const v = natives[name];
  if (!v || v.webContents.isDestroyed()) return;
  const st = connected && lastState ? { ...lastState, ...backendCaptureState } : null;
  v.webContents.send('state', st && NATIVE_DATA[name](backendSessions ? {
    ...st, session: remoteSession, pastSessions: remotePastSessions,
    settings: remoteSession ? { ...st.settings, ...remoteSession.limits } : st.settings,
  } : st));
}
function sendNatives() { for (const name of Object.keys(NATIVE)) sendNative(name); }

// The prediction numbers are worked out by the server's own game.js and models.js, which the
// (sandboxed) dashboard page has loaded; the Predictions screen only draws the result.
let lastCalc = null, lastExact = null, calcKey = null, calcBusy = false, calcAgain = false;
const CALC_JS = (values, win, odds, recent, withExact, liveN) => `((values, win, odds, recent, withExact, liveN) => {
  if (!window.V32 || !window.V32Models) return null;
  const scored = values.slice(-1000);
  const bt = V32.backtest(scored, win, odds || undefined);
  // Latest rounds: each pick made from the rounds before that row only (recent is newest first).
  const latest = [];
  recent.slice(0, 10).forEach((r, i) => {
    const idx = values.length - 1 - i;
    if (idx < 1 || values[idx] !== r.n) return;
    const h = values.slice(0, idx), a = V32.autoChoose(h);
    latest.push({ t: r.t, round: r.round, gap: !!r.gap, n: r.n, auto: V32.SYSTEMS[a.method](h), autoMethod: a.method.replace('Always ', ''),
      hot: V32.SYSTEMS['Hottest in last 20'](h), rep: V32.SYSTEMS['Repeat last winner'](h), pat: V32.SYSTEMS['Pattern: after the last 2 results'](h) });
  });
  const f = V32.fairness(values, win);
  const obs = { n: values.length, counts: V32.counts(values), runs: V32.longestStreaks(values), chi: f.chi, unusual: !!f.unusual };
  const t0 = performance.now();
  const lab = V32Models.train(values, { prior: win, odds });
  // Capture tracks the previous pick incrementally. Never replay the session on timer ticks.
  const nextAuto = V32.autoChoose(scored);
  const liveAuto = {nextPick:scored.length ? V32.SYSTEMS[nextAuto.method](scored) : null,
    nextMethod:nextAuto.method,hitRate:nextAuto.hitRate,rounds:nextAuto.rounds,aN:0,aHits:0,lastAuto:null};
  const out = { scored: scored.length, bt, lab, latest, obs, liveAuto, real: values.length, ms: performance.now() - t0, at: Date.now() };
  if (withExact) out.exactAll = { exact: V32.exact(), cardNames: V32.CARD_NAMES };
  return out;
})(${JSON.stringify(values)}, ${JSON.stringify(win)}, ${JSON.stringify(odds)}, ${JSON.stringify(recent)}, ${withExact}, ${Number(liveN) || 0})`;
async function refreshCalc(force = false) {
  const st = lastState;
  if (!st || !connected || (!backendSessions && (!calcReady || !st.odds))) return;
  const values = st.values || [], odds = (st.tableOdds && st.tableOdds.back) || null;
  const liveN = (st.liveValues || []).length;
  const key = `${values.length}:${values[values.length - 1]}:${st.tableOdds && st.tableOdds.at}:${liveN}`;
  const backendKey = [captureDeviceId(),backendCaptureState?.total ?? st.total,Math.floor(Date.now()/15000)].join(':');
  if (backendSessions && !force && backendKey === calcKey) return;
  if (!backendSessions && !force && key === calcKey) return;
  if (calcBusy) { calcAgain = true; return; }
  calcBusy = true;
  try {
    const recent = (st.recent || []).slice(0, 10).map(r => ({ t: r.t, n: r.n, round: r.round, gap: r.gap }));
    const deviceId = captureDeviceId();
    const query = deviceId ? '?' + new URLSearchParams({ deviceId }) : '';
    const r = backendSessions ? await backendRequest('/v1/history/analytics' + query)
      : await calc.webContents.executeJavaScript(CALC_JS(values, st.odds.win, odds, recent, !lastExact, liveN));
    if (r) {
      if (r.exactAll) { lastExact = r.exactAll; delete r.exactAll; }
      lastCalc = r; calcKey = backendSessions ? backendKey : key;
      for (const n of ['predictions', 'dashboard', 'odds', 'live']) sendNative(n);
    }
  } catch {} finally {
    calcBusy = false;
    if (calcAgain) { calcAgain = false; refreshCalc(); }
  }
}
ipcMain.handle('predictions:retrain', () => refreshCalc(true));
// What-if on the Odds tab: exact chances with some cards known, from the server's game.js.
ipcMain.handle('odds:exact', async (_e, known = {}) => {
  const k = {};
  for (const p of [8, 9, 10, 11]) { const v = Number(known[p]); if (Number.isInteger(v) && v >= 6 && v <= 13) k[p] = v; }
  if (backendSessions) {
    try { return (await backendRequest('/v1/odds/exact?' + new URLSearchParams(k))).win; }
    catch { return null; }
  }
  if (!calcReady) return null;
  try { return await calc.webContents.executeJavaScript(`(() => { const r = window.V32 && V32.exact(${JSON.stringify(k)}); return r ? r.win : null; })()`); }
  catch { return null; }
});
// Clicks, scrolling and typing on the game from the Live view, passed to the server's game window.
const INPUT_TYPES = new Set(['click', 'wheel', 'key', 'text', 'back', 'reload']);
ipcMain.handle('game:input', async (_e, d = {}) => {
  if (!d || !INPUT_TYPES.has(d.type)) return { ok: false };
  const body = { type: d.type };
  for (const k of ['x', 'y', 'dx', 'dy']) if (d[k] != null) body[k] = Number(d[k]);
  if (d.type === 'click') { body.button = d.button === 'right' ? 'right' : 'left'; body.double = !!d.double; }
  if (d.type === 'key') body.key = String(d.key || '').slice(0, 20);
  if (d.type === 'text') body.text = String(d.text || '').slice(0, 500);
  try { await post('/api/input', body); return { ok: true }; }
  catch (e) { return { ok: false, error: e.message || String(e) }; }
});
ipcMain.handle('practice:act', async (_e, name, d = {}) => {
  try {
    if (backendAttribution && ['start', 'stop'].includes(name)) {
      const { practice } = await backendRequest('/v1/practice/' + name, { ...d, deviceId: captureDeviceId() });
      backendCaptureState = { ...backendCaptureState, practice };
      if (lastState) setStatus(summarize({ ...lastState, ...backendCaptureState }));
      sendNative('practice');
      sendNative('live');
      return { ok: true };
    }
    if (name === 'start') await post('/api/practice/start', d);
    else if (name === 'stop') await post('/api/practice/stop');
    else return { ok: false };
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message || String(e) }; }
});

// With no limits saved on the server yet, open Monitor settings once, as the dashboard did.
function firstSetup(st) {
  if (askedSetup || st.configured) return;
  askedSetup = true;
  openMonitor();
}

const soundOn = () => !!(lastState && lastState.settings && lastState.settings.alarmSound !== false);
const beeps = n => { for (let i = 0; i < n; i++) setTimeout(() => shell.beep(), i * 400); };

// A session limit reached: a native alert with the same two choices as the dashboard, and the alarm
// sound repeating until you answer (if Sound an alarm is on).
let alarmKey = '', alarmBeep = null;
function handleAlarm(st) {
  const ses = st.session, a = ses && ses.alarm, on = !!(a && !a.acknowledged);
  const key = a ? `${a.kind}${a.target2x ? ':2x' : ''}${a.at}${a.acknowledged}` : '';
  if (key === alarmKey) return;
  alarmKey = key;
  clearInterval(alarmBeep); alarmBeep = null;
  if (!on) return;
  const net = a.net != null ? a.net : ses.status && ses.status.net;
  const targetMsg = a.target2x
    ? ['2x bankroll target reached.', `You are up ${money(net)} and reached at least 2x your starting balance. Time to stop and keep it.`]
    : ['Profit target reached.', `You are up ${money(net)}. This is your planned point to stop and keep it.`];
  const [title, detail] = {
    loss: ['Stop-loss reached. Stop playing now.', `You were down ${money(net != null ? -net : null)} when it was reached. Turn off any Auto Play in the game and walk away.`],
    target: targetMsg,
    target2x: targetMsg,
    time: ['Time limit reached.', `You have played ${Math.round(a.minutes || 0)} minutes. Time to stop.`],
  }[a.kind] || ['Limit reached', ''];
  notify(title, detail);
  if (st.settings && st.settings.alarmSound) { shell.beep(); alarmBeep = setInterval(() => shell.beep(), 1200); }
  if (!win) return;
  showWindow();
  dialog.showMessageBox(win, { type: 'warning', message: title, detail, buttons: ['End session', 'Keep playing'], defaultId: 0, cancelId: 1 })
    .then(async r => {
      clearInterval(alarmBeep); alarmBeep = null;
      if (r.response === 0 && backendSessions && remoteSession) {
        await backendRequest('/v1/session/end', { id: remoteSession.id }).catch(() => {});
        setRemoteSession(null);
      }
      return post('/api/alarm/ack', { endSession: r.response === 0 });
    })
    .catch(() => {});
}

// Practice autoplay stopping by itself (stop-loss, target, round limit): a notification and two beeps.
const PRACTICE_STOP = { loss: 'Stopped: stop-loss reached', target: 'Stopped: profit target reached', broke: 'Stopped: pretend balance too low for the next stake', rounds: 'Stopped: round limit reached' };
let pracStopSeen = null;
function handlePractice(st) {
  const P = st.practice, at = P && P.stopped ? P.stoppedAt || 0 : 0;
  if (pracStopSeen === null) { pracStopSeen = at; return; }
  if (at === pracStopSeen) return;
  pracStopSeen = at;
  if (!PRACTICE_STOP[P && P.stopped]) return;
  notify('Practice autoplay stopped', PRACTICE_STOP[P.stopped]);
  if (soundOn()) beeps(2);
}

function setStatus(next) {
  const prev = status;
  status = next;
  if (toolbar) toolbar.webContents.send('status', { ...status, tab });
  updateTray();
  // A native notification when capture goes stale or a session limit is reached.
  if (next.connected && prev.connected && next.capture === 'stale' && prev.capture !== 'stale') {
    notify('No new rounds', next.note || 'Capture went stale. Check the game.');
    if (soundOn()) beeps(3);
  }
}

function notify(title, body) {
  if (Notification.isSupported()) new Notification({ title: `Gecko.v2 Build: ${title}`, body }).show();
}

const money = n => n == null ? '' : '₹' + Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const CAPTURE_LABEL = { stopped: 'Stopped', starting: 'Starting', waiting: 'Waiting', live: 'Live', stale: 'No new rounds' };

// ------------------------------------------------------------------ actions (toolbar, menus, tray)
async function post(pathname, body = {}) {
  const res = await localFetch(new URL(pathname, dashboardUrl()), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  let data = {};
  try { data = await res.json(); } catch {}
  if (!res.ok || data.ok === false) throw new Error(data.error || data.note || `The server answered ${res.status}.`);
  return data;
}

async function act(name) {
  try {
    switch (name) {
      case 'start':
        if (!status.url) { showTab('dashboard'); throw new Error('Enter the game address in the sidebar\'s Game window box first.'); }
        await startCapture(status.url); break;
      case 'stop': await stopCapture(); break;
      case 'show': showWindow(); showTab('live'); break;   // the game is shown inside the app, never as the server's own window
      case 'settings': openMonitor(); break;
      case 'server': openSettings(); break;
      case 'reconnect': connect(); break;
      case 'reload': if (game?.active && tab === 'live') { game.view.webContents.reload(); break; } for (const v of Object.values(natives)) v.webContents.reload(); sidebar.webContents.reload(); break;
      default: if (TABS.includes(name)) showTab(name);
    }
  } catch (e) {
    if (win) dialog.showMessageBox(win, { type: 'warning', message: 'Gecko.v2 Build', detail: e.message || String(e) });
  }
}

// ------------------------------------------------------------------ sidebar actions
// Real bets always go through a native confirmation first, as in the dashboard.
async function confirmBox(message, detail, ok) {
  const r = await dialog.showMessageBox(win, { type: 'warning', message, detail, buttons: [ok, 'Cancel'], defaultId: 1, cancelId: 1 });
  return r.response === 0;
}
const pickLabel = n => n === 'auto' ? 'a qualifying history-based pick' : n === 'prediction' ? 'the prediction pick' : `Player ${n}`;

function captureDeviceId() {
  return backendProfile.deviceId || syncState?.source;
}

async function startCapture(url) {
  lastAcceptedAt = 0; observationIssue = '';
  if (!backendAttribution) return post('/api/start', { url });
  const captureId = randomUUID(), deviceId = captureDeviceId();
  await backendRequest('/v1/browser/capture', { action: 'start', deviceId, captureId, url });
  backendCaptureId = captureId;
  backendCaptureState = null;
  nextObservationAt = 0;
  try {
    return await post('/api/start', { url });
  } catch (error) {
    backendCaptureId = null;
    await backendRequest('/v1/browser/capture', { action: 'stop', deviceId, captureId }).catch(console.error);
    throw error;
  }
}

async function stopCapture() {
  const captureId = backendCaptureId;
  backendCaptureId = null;
  backendCaptureState = null;
  await post('/api/stop');
  if (captureId) await backendRequest('/v1/browser/capture', { action: 'stop', deviceId: captureDeviceId(), captureId });
}

async function sideAct(name, data = {}) {
  const st = lastState || {};
  try {
    switch (name) {
      case 'start': {
        const url = String(data.url || '').trim();
        if (!/^https?:\/\//i.test(url)) throw new Error('Enter the full game address (starting with https://).');
        await startCapture(url); return { ok: true };
      }
      case 'stop': await stopCapture(); return { ok: true };
      case 'show': showTab('live'); return { ok: true };
      case 'sessionStart': openSession(Number(data.typedBalance) || null); return { ok: true };
      case 'reviewReceipt': {
        const current = localMonitor?.state();
        const review = current?.autoClick?.review;
        if (!review || review.id !== data.id) return { ok: false };
        const receipt = review.receipt;
        const description = receipt?.basket
          ? 'Round '+receipt.marketRound+' · Check every position and the combined net result. Confirmed '+
            (receipt.matched?.length??0)+'/'+receipt.basket.legs.length+' · Planned '+
            receipt.basket.legs.map(l=>l.side+' P'+l.number+' ₹'+l.amount).join(', ')
          : receipt
          ? [receipt.marketRound && 'Round ' + receipt.marketRound,
             receipt.number && (receipt.side === 'lay' ? 'Lay' : 'Back') + ' P' + receipt.number,
             receipt.amount && '₹' + receipt.amount,
             receipt.observedAt && new Date(receipt.observedAt).toLocaleString()].filter(Boolean).join(' · ')
          : review.backendHold
            ? 'The server has an unresolved wager from an earlier import. No round ID is available.'
            : 'The previous app version did not save the wager details.';
        const { response } = await dialog.showMessageBox(win, {
          type: 'question', message: 'What did My Bet show for the earlier wager?',
          detail: description + '\n\nUse the settled wager history. If the bet is still open or you cannot identify it, keep Auto-click paused.',
          buttons: ['Keep paused', 'Won', 'Lost', 'Void or never placed'], cancelId: 0, defaultId: 0,
        });
        const outcome = [null, 'won', 'lost', 'void'][response];
        if (!outcome) return { ok: false };
        const resultLabel = { won: 'won', lost: 'lost', void: 'void or never placed' }[outcome];
        const detail = outcome === 'lost' && current.autoClick.pauseAfterLoss
          ? 'Auto-click will wait for the configured number of prediction hits before considering another wager.'
          : 'If enabled, Auto-click may place real wagers from the next eligible round.';
        if (!await confirmBox('Record the previous wager as ' + resultLabel + '?',
            detail + ' This will not change your balance or place a bet now.', 'Confirm review')) return { ok: false };
        const result = await localMonitor.resolveReview(review.id, outcome, current.session?.startedAt);
        if (!result.ok) throw new Error(result.error);
        return result;
      }
      case 'sessionEnd':
        if (!await confirmBox('End this session?', backendSessions ? 'This closes the session on the backend.' : 'It is saved under Past sessions.', 'End session')) return { ok: false };
        if (backendSessions) {
          if (!remoteSession) throw new Error('There is no active backend session.');
          await backendRequest('/v1/session/end', { id: remoteSession.id });
          setRemoteSession(null);
          await post('/api/session/end', { reason: 'ended' }).catch(() => {});
          return { ok: true };
        }
        await post('/api/session/end', { reason: 'ended' }); return { ok: true };
      case 'setBalance':
        if (backendSessions) {
          if (!remoteSession) throw new Error('There is no active backend session.');
          const { session } = await backendRequest('/v1/session/balance', {
            id: remoteSession.id, balance: Number(data.balance), sequence: Date.now(),
          });
          setRemoteSession(session);
          if (session && !session.ended_at) {
            await post('/api/session/balance', { balance: Number(data.balance) }).catch(() => {});
          } else {
            await post('/api/session/end', { reason: session?.end_reason || 'ended' }).catch(() => {});
          }
          return { ok: true };
        }
        await post('/api/session/balance', { balance: data.balance }); return { ok: true };
      case 'editLimits': act('settings'); return { ok: true };
    }
  } catch (e) {
    if (win) dialog.showMessageBox(win, { type: 'warning', message: 'Gecko.v2 Build', detail: e.message || String(e) });
    return { ok: false };
  }
  return { ok: false };
}

const sessionLimitFields = ['budget', 'lossLimit', 'profitTarget', 'timeLimitMin'];
async function backendRequest(pathname, body, format = 'json') {
  const { url: base, token } = backendProfile;
  if (base || token) {
    const login = pathname === '/v1/auth/login';
    if (!base || (!login && !/^[0-9a-f]{64}$/.test(token || ''))) {
      throw new Error('Configure the backend URL and account token together.');
    }
    const endpoint = new URL(pathname, base);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
    if (endpoint.protocol !== 'https:' && !(loopback && endpoint.protocol === 'http:')) {
      throw new Error('The backend URL must use HTTPS.');
    }
    const response = await fetch(endpoint, {
      method: body ? 'POST' : 'GET',
      headers: { ...(login ? {} : { Authorization: `Bearer ${token}` }), 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (response.ok && format === 'text') return response.text();
    const result = await response.json().catch(() => null);
    if (pathname === '/v1/auto-click/review' && response.status === 409 && result?.conflict) return result;
    if (!response.ok) throw new Error(result?.error || `The backend answered ${response.status}.`);
    if (!result) throw new Error('The backend returned an invalid response.');
    return result;
  }
  return null;
}

async function backendSessionLimits(settings) {
  const body = settings && Object.fromEntries(sessionLimitFields.map(key => [key, Number(settings[key] ?? 0)]));
  if (settings?.riskControls) {
    if (backendSessions && !(await backendRequest('/v1/settings')).riskControlsSupported)
      throw Error('Update the backend before saving session risk controls.');
    body.riskControls=settings.riskControls;
  }
  const result = await backendRequest('/v1/settings/session-limits', body);
  return result?.limits;
}

async function reportBrowserObservation(snapshot, frame, observedAt = Date.now()) {
  const captureId = backendCaptureId;
  if (backendAttribution && !captureId) return;
  if (!backendSessions || !syncState) return;
  if (observationInFlight) {
    queuedReading = {snapshot,frame,observedAt,captureId};
    return;
  }
  if (backendAttribution && game?.active) {
    const wc=game.view.webContents;
    const check=async()=>{
      if(backendCaptureId!==captureId || wc.isDestroyed()) return false;
      const live=await frame.evaluate(()=>window.__v32ReadMarket?.());
      return live?.round===snapshot.round && (!live.open || live.timer===0);
    };
    sampleVisual(snapshot,captureId,()=>wc.capturePage(),check,proof=>{
      if(backendCaptureId===captureId) return backendRequest('/v1/browser/verification',{
        deviceId:captureDeviceId(), captureId, proof,
      });
    })?.catch(()=>console.warn('Visual verification unavailable.'));
  }
  // A table transition can last less than the normal one-second polling interval.
  const reading = JSON.stringify([captureId,snapshot.round,snapshot.marketClosed,snapshot.disconnected,snapshot.results,snapshot.timer]);
  if (observedAt < nextObservationAt && (observationIssue || reading===sentReading)) return;
  sentReading=reading;
  observationInFlight = true;
  nextObservationAt = observedAt + 1000;
  try {
    const result = await backendRequest('/v1/browser/observation', {
      deviceId: captureDeviceId(), observedAt, snapshot, captureId,
      attributeRounds: backendAttribution,
    });
    if (captureId !== backendCaptureId) return;
    observationIssue = result.accepted ? '' : 'Browser update rejected. Waiting for a fresh reading.';
    if (result.accepted) lastAcceptedAt = observedAt;
    if (!result.accepted || !backendAttribution) { sendSidebar(); sendNative('live'); }
    if (result.accepted && remoteSession) {
      const sessionId = remoteSession.id;
      void localMonitor?.playObservation({
        deviceId: captureDeviceId(), observedAt, round: snapshot.round, sessionId,
        resultGap: !!result.state?.capture?.resultGapPending,
      }, () => remoteSession?.id === sessionId && captureId === backendCaptureId);
    }
    if (backendAttribution && captureId === backendCaptureId && result.state) {
      const changed = backendCaptureState?.total !== result.state.total;
      backendCaptureState = result.state;
      if (changed) void refreshCalc();
      if (lastState) setStatus(summarize({ ...lastState, ...backendCaptureState }));
      sendSidebar();
      sendNatives();
      if (result.command === 'reconnect' && snapshot.disconnected && Date.now() - observedAt < 3000) {
        await localMonitor?.onEmbeddedReconnect(frame);
      }
    }
  } catch (error) {
    if (captureId !== backendCaptureId) return;
    observationIssue = 'Browser update failed. Retrying on the next reading after 5s.';
    sendSidebar(); sendNative('live');
    nextObservationAt = Date.now() + 5000;
    console.error('Browser observation:', error.message);
  } finally {
    observationInFlight = false;
    const next=queuedReading;
    queuedReading=null;
    if(next && next.captureId===backendCaptureId && next.observedAt>observedAt && Date.now()-next.observedAt<3000)
      void reportBrowserObservation(next.snapshot,next.frame,next.observedAt);
  }
}

function setRemoteSession(session) {
  remoteSessionRevision++;
  remoteSession = session && !session.ended_at ? {
    ...session, active: true, startedAt: Date.parse(session.started_at),
    startBalance: Number(session.start_balance), balance: Number(session.balance ?? session.start_balance),
  } : null;
  if (remoteSession) {
    const { balance, startBalance, startedAt, limits } = remoteSession;
    const net = balance - startBalance;
    remoteSession.status = {
      net, minutes: (Date.now() - startedAt) / 60000,
      lossUsed: limits.lossLimit ? Math.max(0, -net) / limits.lossLimit : 0,
      targetDone: limits.profitTarget ? Math.max(0, net) / limits.profitTarget : 0,
    };
  }
  sendSidebar();
  sendNative('live');
  sendNative('charts');
}

async function syncLocalSession(remote, fallbackStartBalance = null, fallbackLimits = null) {
  if (!backendSessions || !localMonitor) return;
  const localSession = localMonitor.state()?.session;
  if (!remote || remote.ended_at) {
    if (localSession?.active) {
      await post('/api/session/end', { reason: remote?.end_reason || 'ended' }).catch(() => {});
    }
    return;
  }
  const startBalance = Number(remote.start_balance ?? remote.startBalance ?? fallbackStartBalance);
  if (localSession?.active && localSession.remoteId !== remote.id) {
    await post('/api/session/end', { reason: 'replaced' });
  }
  if (!localSession?.active || localSession.remoteId !== remote.id) {
    if (!Number.isFinite(startBalance) || startBalance < 0) return;
    const { settings: baseSettings } = await backendRequest('/v1/settings');
    if (remoteSession?.id !== remote.id) return;
    const limits = (remote.limits && typeof remote.limits === 'object') ? remote.limits : (fallbackLimits || {});
    await post('/api/settings', { ...baseSettings, ...limits, syncOnly: true });
    await post('/api/session/start', { startBalance, remoteId: remote.id });
  }
  const bal = Number(remote.balance);
  if (Number.isFinite(bal) && bal >= 0 && localMonitor.state()?.session?.balance !== bal) {
    await post('/api/session/balance', { balance: bal }).catch(() => {});
  }
}

async function refreshBackendSession() {
  if (sessionPollBusy) return;
  sessionPollBusy = true;
  const revision = remoteSessionRevision;
  try {
    let { session } = await backendRequest('/v1/session');
    if (revision !== remoteSessionRevision) return;
    const capture = (backendAttribution ? backendCaptureState : lastState)?.capture;
    // The exchange can debit an open stake before reporting the result.
    const pending = session?.limits?.riskControls?.afterSettlement && lastState?.autoClick?.unsettled;
    if (session && !pending && capture?.status === 'live' && Number.isFinite(capture.balance) &&
        capture.lastSnapshotAt > Math.max(Number(session.balance_sequence), Date.parse(session.started_at))) {
      ({ session } = await backendRequest('/v1/session/balance', {
        id: session.id, balance: capture.balance, sequence: capture.lastSnapshotAt,
      }));
    }
    if (revision === remoteSessionRevision) {
      sessionIssue = false;
      setRemoteSession(session);
      await syncLocalSession(session);
    }
    const history = await backendRequest('/v1/session/history');
    remotePastSessions = history.sessions;
    sendNative('charts');
    sendNative('history');
  } catch (error) {
    sessionIssue = true;
    sendSidebar(); sendNative('live');
    console.error('Backend session:', error.message);
  } finally {
    sessionPollBusy = false;
  }
}

// ------------------------------------------------------------------ start-session sheet
let sessionTyped = null, pendingRemoteStart = null;
function openSession(typed) {
  if (sessionWin && !sessionWin.isDestroyed()) { sessionWin.focus(); return; }
  sessionTyped = typed;
  sessionWin = new BrowserWindow({
    width: 560, height: 750, minHeight: 460, resizable: true, title: 'Start session', parent: win || undefined, modal: !!win,
    backgroundColor: '#151c25', show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  sessionWin.setMenuBarVisibility(false);
  sessionWin.loadFile(path.join(__dirname, 'session.html'));
  sessionWin.once('ready-to-show', () => sessionWin.show());
  sessionWin.on('closed', () => { sessionWin = null; pendingRemoteStart = null; });
}

ipcMain.handle('session:init', async () => {
  const st = lastState || {}, c = (backendAttribution ? backendCaptureState : st)?.capture || {};
  const live = c.balance > 0 && ['live', 'stale'].includes(c.status);
  const limits = await backendSessionLimits();
  const preferences = backendSessions ? (await backendRequest('/v1/settings')).settings : st.settings;
  return { settings: limits ? { ...preferences, ...limits } : preferences, backendSessions, autoClick: st.autoClick, practice: st.practice, methods: st.practiceMethods || [], balance: live ? c.balance : sessionTyped, typed: !live };
});

// The same three steps as the dashboard: save the limits, start autoplay if asked, start the session.
ipcMain.handle('session:submit', async (_e, d) => {
  const st = lastState || {}, c = (backendAttribution ? backendCaptureState : st)?.capture || {};
  const liveBal = c.balance > 0 && ['live', 'stale'].includes(c.status);
  if (!liveBal && !(sessionTyped > 0)) return { ok: false, error: "Your balance can't be read from the game yet. Type it in the sidebar's Starting balance box, then try again." };
  const startBal = liveBal ? c.balance : sessionTyped;
  try {
    if (backendSessions) {
      const limits = await backendSessionLimits(d);
      if(!pendingRemoteStart) {
        const {settings,pairedLaySupported,jevLiveSupported,splitSupported,negativeSplitSupported}=await backendRequest('/v1/settings');
        let positions;
        if(settings.autoClick) {
          const history=settings.autoClickNumber==='auto' && !settings.autoClickSmartStreak;
          if(settings.autoClickModel==='split'){
            if(!splitSupported||!negativeSplitSupported) return {ok:false,error:'Update the server before starting probability split.'};
            const choice=await dialog.showMessageBox(sessionWin||win,{
              type:'warning',message:'Place real bets with probability split?',
              detail:'Each eligible round splits ₹'+settings.autoClickAmount+' across 2–4 Back bets. This includes rounds where every group has a negative estimated return after fees. You can lose the full round amount. Partial fills can leave you exposed.',
              buttons:['Cancel','Place real bets'],defaultId:0,cancelId:0,
            });
            if(choice.response!==1) return {ok:false,error:'Session start cancelled.'};
            positions='split';
          } else if(settings.autoClickModel==='jev'){
            if(!history||!jevLiveSupported) return {ok:false,error:'JEV is unavailable. Review Monitor settings.'};
            if(!Number.isFinite(settings.historyCommissionPct)) return {ok:false,error:'Select the exchange fee in Monitor settings first.'};
            const stake=settings.autoClickAmountMode==='fixed'?settings.autoClickFixedAmount:100;
            const choice=await dialog.showMessageBox(sessionWin||win,{
              type:'warning',message:'Place real bets with experimental JEV?',
              detail:'Up to four Back/Lay bets per round at ₹'+stake+' each. Round cap ₹'+settings.autoClickAmount+' includes Lay liability. JEV can lose money even when estimated returns are positive.',
              buttons:['Cancel','Place real bets'],defaultId:0,cancelId:0,
            });
            if(choice.response!==1) return {ok:false,error:'Session start cancelled.'};
            positions='jev';
          } else {
            const {response}=await dialog.showMessageBox(sessionWin||win,{
              type:'warning',message:'Choose how to start this session',
              detail:'Back + Lay keeps your Back strategy and checks the other three players. Independent Lay can also play when Back waits.'+
                (history?' History combinations can place up to four positions.':'')+
                (settings.autoClickAmountMode==='fixed'?' Fixed stake ₹'+settings.autoClickFixedAmount+' per bet.':'')+
                ' Round cap ₹'+settings.autoClickAmount+' includes Lay liability. A Lay can lose more than its stake. Estimates are unverified.',
              buttons:['Cancel','Single position','Independent Lay','Back + Lay',...(history?['Back and Lay combinations']:[])],defaultId:0,cancelId:0,
            });
            if(response===0) return {ok:false,error:'Session start cancelled.'};
            if(response===3 && !pairedLaySupported)
              return {ok:false,error:'Update the backend before starting Back + Lay.'};
            if((response===2 || response===3) && !Number.isFinite(settings.historyCommissionPct))
              return {ok:false,error:'Select the exchange fee or No fee in Monitor settings before starting Lay play.'};
            if(response===2) positions='independent';
            if(response===3) {
              const choice=await dialog.showMessageBox(sessionWin||win,{
                type:'warning',message:'Back + Lay mode',
                detail:'Medium adds up to 1 Lay, Aggressive up to 2 and Attack up to 3. Only qualifying Lays that fit the round maximum are added. Back can play alone. More positions increase exposure and do not guarantee faster profit.',
                buttons:['Cancel','Medium','Aggressive','Attack'],defaultId:0,cancelId:0,
              });
              positions=[null,'medium','aggressive','attack'][choice.response];
              if(!positions) return {ok:false,error:'Session start cancelled.'};
            }
            if(history && response===4) positions='history';
          }
        }
        pendingRemoteStart={id:randomUUID(),startBalance:startBal,...(positions==='jev'?{confirmJev:true}:{}),
          ...(positions==='split'?{confirmSplit:true,acceptNegativeSplit:true,splitProtocol:1,splitCap:settings.autoClickAmount}:{}),
          ...(positions?{positionProtocol:1,positions}:{})};
      }
      const { session } = await backendRequest(pendingRemoteStart.positions?
        '/v1/session/start-positions':'/v1/session/start',pendingRemoteStart);
      pendingRemoteStart = null;
      setRemoteSession(session);
      if (localMonitor?.state()?.session?.active) {
        await post('/api/session/end', { reason: 'replaced' }).catch(() => {});
      }
      await syncLocalSession(session, startBal, limits || Object.fromEntries(sessionLimitFields.map(key => [key, Number(d[key] ?? 0)])));
      if (sessionWin) sessionWin.close();
      return { ok: true };
    }
    if (d.autoplay && !(Number(d.stake) > 0)) return { ok: false, error: 'Enter the pretend stake per round for autoplay (or untick autoplay).' };
    const limits = await backendSessionLimits(d) ?? Object.fromEntries(sessionLimitFields.map(key => [key, d[key]]));
    await post('/api/settings', { ...(st.settings || { alarmSound: true, autoReconnect: true, newestSide: 'auto' }), ...limits });
    if (d.autoplay) {
      if (st.practice && st.practice.active) await post('/api/practice/stop');
      await post('/api/practice/start', { method: d.method, stake: d.stake, startBalance: startBal, stopLoss: d.lossLimit, target: d.profitTarget, maxRounds: d.maxRounds, progression: d.progression });
    }
    try { await post('/api/session/start', liveBal ? {} : { startBalance: sessionTyped }); }
    catch (e) { if (d.autoplay) await post('/api/practice/stop').catch(() => {}); throw e; }
  } catch (e) { return { ok: false, error: e.message || String(e) }; }
  if (sessionWin) sessionWin.close();
  return { ok: true };
});

// ------------------------------------------------------------------ monitor settings (native)
function openMonitor() {
  if (!connected) { openSettings(); return; }
  if (monitorWin && !monitorWin.isDestroyed()) { monitorWin.focus(); return; }
  monitorWin = new BrowserWindow({
    width: 560, height: 720, minHeight: 420, resizable: true, minimizable: false, maximizable: false, fullscreenable: false,
    title: 'Monitor settings', parent: win || undefined, modal: !!win, backgroundColor: '#151c25', show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  monitorWin.setMenuBarVisibility(false);
  monitorWin.loadFile(path.join(__dirname, 'monitor.html'));
  monitorWin.once('ready-to-show', () => monitorWin.show());
  monitorWin.on('closed', () => { monitorWin = null; });
}

ipcMain.handle('monitor:init', async () => {
  if (backendSessions) {
    const { settings, recoveryControls, splitSupported, jevModelSettings, jevLiveSupported } = await backendRequest('/v1/settings');
    return { ...settings, backendAttribution, splitSupported, jevModelSettings, jevLiveSupported, recoveryControls:!!recoveryControls };
  }
  const settings = lastState?.settings || null;
  const limits = await backendSessionLimits();
  return limits ? { ...settings, ...limits } : settings;
});
ipcMain.handle('monitor:save', async (_e, d) => {
  if (!backendSessions && d.autoClickAmountMode==='fixed') return {ok:false,error:'Fixed stakes require a backend session.'};
  const was = !!(lastState && lastState.settings && lastState.settings.autoClick);
  // Turning auto-click on places real bets, so it gets the same native confirmation as the sidebar.
  if (d.autoClick && !was && !await confirmBox('Enable Auto-click for new sessions?', `Starting a new session allows Auto-click to place real bets on ${d.autoClickModel==='split'?'probability-weighted Back bets':d.autoClickModel==='jev'?'experimental JEV Back/Lay combinations':pickLabel(d.autoClickNumber)} up to ₹${Number(d.autoClickAmount)} per eligible round.`, 'Turn on')) return { ok: false };
  if (backendSessions) {
    try {
      const limits = Object.fromEntries(sessionLimitFields.map(key => [key, Number(d[key] ?? 0)]));
      if (d.autoClickAmountMode==='fixed' || d.riskControls || d.resetRecovery || Number(d.autoClickRecoveryTarget ?? 2)!==2) {
        const info = await backendRequest('/v1/settings');
        if (d.autoClickAmountMode==='fixed' && !info.fixedStakeSupported) throw Error('Update the backend before saving a fixed stake.');
        if (d.riskControls && !info.riskControlsSupported) throw Error('Update the backend before saving session risk controls.');
        if (!info.recoveryControls) throw Error('Update the backend before changing the pause or resetting it.');
      }
      const {settings:saved} = await backendRequest('/v1/settings', { ...d, ...limits });
      if(d.autoClickModel && saved?.autoClickModel!==d.autoClickModel) throw Error('Server did not confirm the decision model.');
      if (d.autoClickAmountMode==='fixed' && (saved?.autoClickAmountMode!=='fixed' || saved.autoClickFixedAmount!==Number(d.autoClickFixedAmount))) throw Error('Server did not confirm the fixed stake.');
      if (d.resetRecovery && !Number.isSafeInteger(saved?.recoveryResetAt)) throw Error('The server did not confirm the pause reset.');
      await post('/api/settings', { ...d, ...limits, recoveryResetAt:saved?.recoveryResetAt });
      if (monitorWin) monitorWin.close();
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }
  try {
    const limits = await backendSessionLimits(d);
    await post('/api/settings', { ...d, ...limits });
  }
  catch (e) { return { ok: false, error: e.message || String(e) }; }
  if (monitorWin) monitorWin.close();
  return { ok: true };
});

// ------------------------------------------------------------------ history (native)
ipcMain.handle('history:confirmed', (event,offset) => {
  if (event.sender !== natives.history?.webContents || !connected) return null;
  return localMonitor?.confirmedPage(offset) ?? null;
});

ipcMain.handle('history:strategy-review', async event => {
  if (event.sender.id !== natives.predictions?.webContents.id || !connected) return null;
  const deviceId = captureDeviceId();
  const query = deviceId ? '?' + new URLSearchParams({ deviceId }) : '';
  const review = await backendRequest('/v1/history/strategy-review' + query);
  if (review) return { ...review, source: 'backend' };
  const response = await localFetch(new URL('/api/history/strategy-review', dashboardUrl()));
  return response.ok ? response.json() : null;
});

ipcMain.handle('history:query', async (_e, q = {}) => {
  const u = new URL('/api/history', dashboardUrl());
  u.searchParams.set('limit', String(Math.min(500, Math.max(1, Number(q.limit) || 50))));
  u.searchParams.set('offset', String(Math.max(0, Number(q.offset) || 0)));
  u.searchParams.set('excludeLatest', '0');
  for (const k of ['from', 'to']) if (/^\d{4}-\d{2}-\d{2}$/.test(String(q[k] || ''))) u.searchParams.set(k, q[k]);
  try {
    if (backendSessions) {
      const query = new URLSearchParams({
        limit: String(Math.min(200, Number(u.searchParams.get('limit')))),
        offset: u.searchParams.get('offset'),
        includePredictions: '1',
      });
      for (const [key, time] of [['from', '00:00:00'], ['to', '23:59:59.999']]) {
        const day = u.searchParams.get(key);
        const ms = day ? Date.parse(`${day}T${time}`) : NaN;
        if (Number.isFinite(ms)) query.set(`${key}Ms`, String(ms));
      }
      const result = await backendRequest(`/v1/rounds?${query}`);
      return { ok: true, data: { ...result, items: result.items.map(row => ({ ...row.payload, preds: row.preds })) } };
    }
    const res = await localFetch(u);
    if (!res.ok) throw new Error(`The server answered ${res.status}.`);
    return { ok: true, data: await res.json() };
  } catch (e) { return { ok: false, error: e.message || String(e) }; }
});

ipcMain.handle('history:csv', async () => {
  try {
    let text;
    if (backendSessions) {
      text = await backendRequest('/v1/rounds.csv', undefined, 'text');
    } else {
      const res = await localFetch(new URL('/api/rounds.csv', dashboardUrl()));
      if (!res.ok) throw new Error(`The server answered ${res.status}.`);
      text = await res.text();
    }
    const d = new Date(), stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const r = await dialog.showSaveDialog(win, { title: 'Save captured rounds', defaultPath: path.join(app.getPath('downloads'), `Gecko.v2-rounds-${stamp}.csv`), filters: [{ name: 'CSV', extensions: ['csv'] }] });
    if (r.canceled || !r.filePath) return { ok: false };
    fs.writeFileSync(r.filePath, text);
    shell.showItemInFolder(r.filePath);
    return { ok: true };
  } catch (e) {
    if (win) dialog.showMessageBox(win, { type: 'warning', message: 'Gecko.v2 Build', detail: `Could not download the CSV: ${e.message || e}` });
    return { ok: false };
  }
});

// ------------------------------------------------------------------ tabs
// Native screens share local monitor state. The game has its own sandboxed view.
const TABS = ['dashboard', 'live', 'practice', 'predictions', 'charts', 'odds', 'history'];   // toolbar order

function showTab(name) {
  if (!notice || !TABS.includes(name)) return;
  if (!connected && name !== 'dashboard') name = 'dashboard';
  tab = name;
  // Overview shows the live view on top of the overview screen.
  for (const [n, v] of Object.entries(natives)) v.setVisible(connected && (n === name || (n === 'live' && name === 'dashboard')));
  notice.setVisible(!connected);
  game?.view.setVisible(connected && game.active && name === 'live');
  game?.setPreview(connected && game.active && name === 'dashboard' ? data => {
    const target = natives.live?.webContents;
    if (target && !target.isDestroyed()) target.send('game:preview', `data:image/jpeg;base64,${data}`);
  } : null);
  layout();
  if (toolbar) toolbar.webContents.send('status', { ...status, tab });
}

// Bundled calculation scripts run in a hidden sandboxed view.
async function loadMaths() {
  calcReady = false;
  const get = async p => {
    const res = await localFetch(new URL(p, dashboardUrl()));
    if (!res.ok) throw new Error(`The monitor didn't send ${p} (it answered ${res.status}).`);
    return res.text();
  };
  const [game, models] = await Promise.all([get('/game.js'), get('/models.js')]);
  await calc.webContents.loadURL('about:blank');
  const ok = await calc.webContents.executeJavaScript(`${game}\n;\n${models}\n;!!(window.V32 && window.V32Models)`);
  if (!ok) throw new Error("The monitor's game.js or models.js didn't load.");
  calcReady = true;
}

// ------------------------------------------------------------------ windows
function showError(message, need = null) {
  if (!win || notice.webContents.isDestroyed()) return;
  setConnected(false);
  notice.webContents.loadFile(path.join(__dirname, 'error.html'), { query: { message, need: need || '', target: config ? config.sshTarget || config.url : '' } });
}

function setConnected(on) {
  connected = on;
  if (on) { followEvents(); showTab(tab); refreshCalc(true); }
  else { stopEvents(); calcReady = false; lastState = null; alarmKey = ''; clearInterval(alarmBeep); alarmBeep = null; pracStopSeen = null; askedSetup = false; lastCalc = calcKey = null; sendSidebar(); sendNatives(); setStatus({ connected: false }); showTab('dashboard'); }
}

async function connect() {
  if (!win) createMainWindow();
  setConnected(false);
  try {
    if (backendProfileError) throw new Error(backendProfileError);
    await notice.webContents.loadFile(path.join(__dirname, 'loading.html'), { query: { target: 'Local monitor' } });
    if (!localStartup) localStartup = listenLocal();
    await localStartup;
    await loadMaths();
    setConnected(true);
    restartSync();
    if (backendSessions && !sessionPoll) {
      refreshBackendSession();
      sessionPoll = setInterval(refreshBackendSession, 5000);
    }
  } catch (e) {
    showError(e.message || String(e), e.need);
  }
}

const WEB_PREFS = {
  preload: path.join(__dirname, 'preload.js'),
  contextIsolation: true, nodeIntegration: false, sandbox: true,
};

function guard(view) {
  const wc = view.webContents;
  // The app's screens never navigate away; links open in your normal browser.
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => {
    if (url.startsWith('file:')) return;
    e.preventDefault();
    if (/^https?:/.test(url)) shell.openExternal(url);
  });
}

function layout() {
  if (!win) return;
  const { width, height } = win.getContentBounds();
  toolbar.setBounds({ x: 0, y: 0, width, height: TOOLBAR_H });
  const h = Math.max(0, height - TOOLBAR_H);
  sidebar.setBounds({ x: 0, y: TOOLBAR_H, width: SIDEBAR_W, height: h });
  const body = { x: SIDEBAR_W, y: TOOLBAR_H, width: Math.max(0, width - SIDEBAR_W), height: h };
  notice.setBounds(body);
  // The game is a separate native view above live.html. Leave its receipt strip visible.
  const strip = tab === 'live' && game?.active ? 58 : 0;
  game?.view.setBounds({...body,y:body.y+strip,height:Math.max(0,h-strip)});
  for (const v of Object.values(natives)) v.setBounds(body);
  if (tab === 'dashboard' && natives.live && natives.dashboard) {
    const footerHeight = overviewExpanded ? Math.round(Math.min(body.height * 0.43, 330)) : 86;
    const liveH = Math.max(0, body.height - footerHeight);
    natives.live.setBounds({ ...body, height: liveH });
    natives.dashboard.setBounds({ ...body, y: body.y + liveH, height: Math.max(0, body.height - liveH) });
  }
}

ipcMain.handle('overview:expand', (event, expanded) => {
  if (event.sender !== natives.dashboard?.webContents) return;
  overviewExpanded = expanded === true;
  layout();
});

function createMainWindow() {
  overviewExpanded = false;
  win = new BaseWindow({
    width: 1480, height: 920, minWidth: 1120, minHeight: 640,
    title: 'Gecko.v2 Build', backgroundColor: '#0e1319',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 16, y: 18 },
  });
  toolbar = new WebContentsView({ webPreferences: WEB_PREFS });
  sidebar = new WebContentsView({ webPreferences: WEB_PREFS });
  notice = new WebContentsView({ webPreferences: WEB_PREFS });
  // No preload: the server's scripts get nothing beyond a blank, sandboxed page.
  calc = new WebContentsView({ webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
  natives = Object.fromEntries(Object.keys(NATIVE).map(n => [n, new WebContentsView({ webPreferences: WEB_PREFS })]));
  for (const v of [calc, notice, ...Object.values(natives), sidebar, toolbar]) { v.setBackgroundColor('#0e1319'); win.contentView.addChildView(v); }
  game = createEmbedded(path.join(runtime, 'lib', 'capture.js'),
    (snapshot, frame, observedAt) => {
      localMonitor?.onEmbeddedSnapshot(snapshot, frame, observedAt);
      reportBrowserObservation(snapshot, frame, observedAt);
    },
    page => localMonitor?.onEmbeddedNavigation(page),
    signedInAccount ? `persist:v32-game-${signedInAccount}` : undefined);
  game.view.setVisible(false);
  win.contentView.addChildView(game.view);
  calc.setVisible(false);
  calc.webContents.on('will-navigate', e => e.preventDefault());
  calc.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  sidebar.webContents.loadFile(path.join(__dirname, 'sidebar.html'));
  sidebar.webContents.on('did-finish-load', sendSidebar);
  for (const [n, v] of Object.entries(natives)) {
    v.webContents.loadFile(path.join(__dirname, NATIVE[n]));
    v.webContents.on('did-finish-load', () => sendNative(n));
    guard(v);
    v.setVisible(false);
  }
  guard(notice); guard(sidebar); guard(toolbar);
  toolbar.webContents.loadFile(path.join(__dirname, 'toolbar.html'));
  toolbar.webContents.on('did-finish-load', () => toolbar.webContents.send('status', { ...status, tab }));

  layout();
  win.on('resize', layout);
  win.on('closed', () => {
    if (localMonitor) localMonitor.stop().catch(console.error);
    game?.destroy();
    game = null;
    win = toolbar = sidebar = notice = calc = null;
    natives = {};
    setConnected(false);
  });
}

function showWindow() {
  if (!win) connect();
  else { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
}

// ------------------------------------------------------------------ menu-bar item
let trayKey = '';
function updateTray() {
  if (!tray) return;
  const s = status;
  const title = !s.connected ? ' Not connected'
    : ` ${s.capture === 'live' ? '●' : s.capture === 'stale' ? '▲' : '○'} ${s.balance != null ? money(s.balance) : CAPTURE_LABEL[s.capture] || ''}${s.timer != null && s.capture === 'live' ? ` · ${s.timer}s` : ''}`;
  if (process.platform === 'darwin') tray.setTitle(title, { fontType: 'monospacedDigit' });
  tray.setToolTip(`Gecko.v2 Build:${title}`);
  const key = [s.connected, s.capture].join();
  if (key === trayKey) return;
  trayKey = key;
  const running = ['starting', 'waiting', 'live', 'stale'].includes(s.capture);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: s.connected ? `Capture: ${CAPTURE_LABEL[s.capture] || s.capture}` : 'Not connected to the server', enabled: false },
    { type: 'separator' },
    { label: 'Show Gecko.v2 Build', click: showWindow },
    { label: 'Live view', enabled: s.connected, click: () => { showWindow(); showTab('live'); } },
    { type: 'separator' },
    { label: running ? 'Stop capture' : 'Start capture', enabled: s.connected, click: () => act(running ? 'stop' : 'start') },
    { label: 'Show game window', enabled: s.connected && running, click: () => act('show') },
    { type: 'separator' },
    { label: 'Reconnect to server', click: () => { showWindow(); connect(); } },
    { label: 'Quit Gecko.v2 Build', role: 'quit' },
  ]));
}

function createTray() {
  tray = new Tray(nativeImage.createFromPath(path.join(__dirname,'gecko.png')).resize({width:18,height:18}));
  updateTray();
}

function openSettings() {
  if (settingsWin && !settingsWin.isDestroyed()) { settingsWin.focus(); return; }
  settingsWin = new BrowserWindow({
    width: 520, height: 560, resizable: false, title: 'Server settings',
    parent: win || undefined, modal: !!win, backgroundColor: '#0e1319',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  settingsWin.setMenuBarVisibility(false);
  settingsWin.loadFile(path.join(__dirname, 'settings.html'));
  settingsWin.on('closed', () => { settingsWin = null; });
}

ipcMain.handle('app:version', () => app.getVersion());
ipcMain.handle('config:get', () => config || START);
ipcMain.handle('key:unlock', async (_e, passphrase) => {
  const r = await unlockKey(String(passphrase || ''));
  if (r.ok) connect();
  return r;
});
ipcMain.handle('app:copy', (_e, text) => { clipboard.writeText(String(text)); return true; });
ipcMain.handle('config:save', async (_e, next) => {
  const c = { ...START, ...next, port: Number(next.port), sshPort: Number(next.sshPort) };
  const err = validate(c);
  if (err) return { ok: false, error: err };
  config = c;
  saveConfig(c);
  if (settingsWin) settingsWin.close();
  connect();
  return { ok: true };
});
ipcMain.handle('app:retry', () => connect());
ipcMain.handle('app:settings', () => openSettings());
ipcMain.handle('toolbar:act', (_e, name) => act(String(name)));
ipcMain.handle('side:act', (event, name, data) => {
  if (event.sender !== sidebar?.webContents) return { ok: false };
  return sideAct(String(name), data || {});
});

function buildMenu() {
  const isMac = process.platform === 'darwin';
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(isMac ? [{ label: app.name, submenu: [
      { role: 'about' }, { type: 'separator' },
      { label: 'Server settings…', accelerator: 'Cmd+,', click: openSettings },
      { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
      { type: 'separator' }, { role: 'quit' },
    ] }] : []),
    { role: 'editMenu' },
    { label: 'View', submenu: [
      ...[['Overview', 'dashboard'], ['Live view', 'live'], ['Practice', 'practice'], ['Predictions', 'predictions'],
        ['Charts', 'charts'], ['Odds', 'odds'], ['History', 'history']]
        .map(([label, t], i) => ({ label, accelerator: `CmdOrCtrl+${i + 1}`, click: () => act(t) })),
      { type: 'separator' },
      { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => act('reload') },
      { label: 'Reconnect to server', accelerator: 'CmdOrCtrl+Shift+R', click: () => connect() },
      { type: 'separator' }, { role: 'togglefullscreen' },
      { label: 'Developer tools', accelerator: 'Alt+CmdOrCtrl+I', click: () => { const v = natives[tab]; if (v) v.webContents.toggleDevTools(); } },
    ] },
    { label: 'Capture', submenu: [
      { label: 'Start capture', accelerator: 'CmdOrCtrl+Enter', click: () => act('start') },
      { label: 'Stop capture', accelerator: 'CmdOrCtrl+.', click: () => act('stop') },
      { label: 'Show game window', click: () => act('show') },
      { type: 'separator' },
      { label: 'Monitor settings…', click: () => act('settings') },
    ] },
    { role: 'windowMenu' },
  ]));
}

// For testing only: keep settings in another folder.

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (loginRequired && !signedIn) loginWin?.focus();
    else if (app.isReady()) showWindow();
  });
  app.whenReady().then(() => {
    return loginRequired ? openLogin() : launchDesktop();
  });
}

function openLogin() {
  loginWin = new BrowserWindow({
    title: 'Sign in to Gecko.v2 Build', width: 430, height: 390, resizable: false,
    backgroundColor: '#111821', webPreferences: WEB_PREFS,
  });
  guard(loginWin);
  loginWin.loadFile(path.join(__dirname, 'login.html'));
  loginWin.on('closed', () => { loginWin = null; if (!signedIn) app.quit(); });
}

ipcMain.handle('auth:login', async (event, credentials) => {
  if (!loginWin || event.sender !== loginWin.webContents || loginBusy || signedIn) return { ok: false };
  loginBusy = true;
  try {
    const result = await backendRequest('/v1/auth/login', credentials);
    const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
    if (!/^[0-9a-f]{64}$/.test(result?.token || '') ||
        !uuid.test(result?.deviceId || '') || !uuid.test(result?.accountId || '')) {
      throw new Error('Invalid sign-in response.');
    }
    signedInAccount = result.accountId;
    backendProfile.token = result.token;
    backendProfile.deviceId = result.deviceId;
    signedIn = true;
    launchDesktop();
    loginWin.close();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  } finally { loginBusy = false; }
});

function launchDesktop() {
  buildMenu();
  createTray();
  config = loadConfig();
  if (!config || validate(config)) config = validate(START) ? { ...DEFAULTS } : { ...START };
  connect().then(async () => {
    const requested = process.argv.find(arg => arg.startsWith('--game-url='));
    if (requested && connected) {
      const result = await sideAct('start', { url: requested.slice('--game-url='.length) });
      if (!result.ok) dialog.showErrorBox('Could not open the game', result.error || result.message);
    }
  });
  app.on('activate', showWindow);
}
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', () => {
  syncGeneration++;
  clearTimeout(syncTimer);
  stopEvents();
  stopTunnel();
});
process.on('uncaughtException', e => { dialog.showErrorBox('Gecko.v2 Build', String(e && e.stack || e)); });
