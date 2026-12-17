// The remote game runs in a sandboxed browser view with its own persistent cookies.
const { WebContentsView } = require('electron');
const fs = require('node:fs');
const { createGameControls } = require('./game-controls');

function createEmbedded(captureFile, report, reportNavigation, partition = 'persist:v32-game') {
  const view = new WebContentsView({
    webPreferences: {
      partition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  const wc = view.webContents;
  const capture = fs.readFileSync(captureFile, 'utf8');
  const script = `
    (() => {
      if (!window.__v32Capture) {
        window.__v32EmbeddedReader = true;
        window.__v32Report = snapshot => { window.__v32Pending = {snapshot, at: Date.now()}; };
        ${capture}
      }
      const snapshot = window.__v32Pending;
      window.__v32Pending = undefined;
      return snapshot || null;
    })()
  `;
  const web = url => /^https?:\/\//i.test(url);
  let timer, generation = 0, resultFrame = null;
  const frameReads = new Map();
  const { page, wrap } = createGameControls(wc, () => !!timer && !wc.isDestroyed());
  wc.on('did-finish-load', () => { if (timer) reportNavigation(page); });
  wc.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
    if (timer && isMainFrame) reportNavigation(page);
  });
  const navigate = async url => {
    if (!web(url)) return;
    try { await wc.loadURL(url); }
    catch (error) { if (error.code !== 'ERR_ABORTED') throw error; }
  };

  wc.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  wc.session.setPermissionCheckHandler(() => false);
  wc.on('will-frame-navigate', event => { if (!web(event.url) && event.url !== 'about:blank') event.preventDefault(); });
  wc.on('will-redirect', (event, url) => { if (!web(url)) event.preventDefault(); });
  wc.setWindowOpenHandler(({ url }) => {
    // Keep game links opened via window.open inside the desktop window.
    setImmediate(() => { if (timer && !wc.isDestroyed()) navigate(url).catch(error => console.error('Game navigation:', error.message)); });
    return { action: 'deny' };
  });

  function schedule(epoch) {
    timer = setTimeout(() => {
      if (epoch !== generation || wc.isDestroyed()) return;
      try {
        const frames = wc.mainFrame.framesInSubtree.filter(frame => web(frame.url));
        for (const frame of frameReads.keys()) {
          if (!frames.includes(frame)) frameReads.delete(frame);
        }
        // A media frame can stop answering script requests while the table
        // continues to update. Each frame has at most one read in progress.
        const snapshots = frames.map(frame => {
          const read = frameReads.get(frame) || { pending: false, snapshot: null, url: frame.url };
          const current = read.url === frame.url ? read : { pending: false, snapshot: null, url: frame.url };
          frameReads.set(frame, current);
          const snapshot = current.snapshot?.snapshot, at = current.snapshot?.at;
          current.snapshot = null;
          if (!current.pending) {
            current.pending = true;
            frame.executeJavaScript(script).then(value => {
              current.snapshot = value;
            }).catch(() => {}).finally(() => {
              current.pending = false;
            });
          }
          return { frame, snapshot, at };
        });
        if (epoch === generation) {
          const preferred = snapshots.find(item => item.frame === resultFrame);
          const readable = snapshots.find(item => item.snapshot?.round && item.snapshot.results?.length >= 5);
          const disconnected = preferred?.snapshot?.disconnected ? preferred
            : snapshots.find(item => item.snapshot?.disconnected);
          // An empty update means the active frame has not changed. Keep its
          // ownership until it reports losing the strip or leaves the frame tree.
          const found = disconnected || (preferred && (!preferred.snapshot ||
            preferred.snapshot.results?.length >= 5)
            ? preferred
            : readable || preferred || snapshots.find(item => item.snapshot));
          if (!disconnected && found?.snapshot?.results?.length >= 5) resultFrame = found.frame;
          const snapshot = found?.snapshot;
          if (snapshot && typeof snapshot === 'object') {
            report({
              results: Array.isArray(snapshot.results) ? snapshot.results.slice(0, 200) : null,
              round: typeof snapshot.round === 'string' && /^[a-z0-9_-]{5,40}$/i.test(snapshot.round) ? snapshot.round : null,
              balance: Number.isFinite(snapshot.balance) ? snapshot.balance : null,
              odds: snapshot.odds,
              timer: Number.isFinite(snapshot.timer) ? snapshot.timer : null,
              ridersCard32: [wc.getURL(),found.frame.url].some(address =>
                /^https?:\/\/(?:www\.)?ridersexch\.com\/casino\/card32(?:[/?#]|$)/i.test(address)),
              marketClosed: snapshot.marketClosed === true,
              disconnected: snapshot.disconnected === true,
            }, wrap(found.frame), Math.min(Date.now(),found.at));
          }
        }
      } catch (error) {
        console.error('Embedded capture:', error.message);
      }
      if (epoch === generation) schedule(epoch);
    }, 150);
  }

  const debuggerClient = wc.debugger;
  let previewReceiver = null;
  debuggerClient.on('message', (_event, method, payload) => {
    if (method !== 'Page.screencastFrame') return;
    debuggerClient.sendCommand('Page.screencastFrameAck', { sessionId: payload.sessionId }).catch(() => {});
    previewReceiver?.(payload.data);
  });

  function setPreview(receiver) {
    previewReceiver = receiver;
    if (!receiver) {
      if (debuggerClient.isAttached()) debuggerClient.detach();
      return;
    }
    if (debuggerClient.isAttached()) return;
    try {
      debuggerClient.attach('1.3');
      debuggerClient.sendCommand('Page.startScreencast', {
        format: 'jpeg', quality: 65, maxWidth: 1200, maxHeight: 800, everyNthFrame: 1,
      }).catch(error => {
        if (previewReceiver === receiver) console.error('Game preview:', error.message);
      });
    } catch (error) {
      console.error('Game preview:', error.message);
    }
  }

  function close() {
    clearTimeout(timer);
    timer = null;
    generation++;
    resultFrame = null;
    frameReads.clear();
    if (!wc.isDestroyed()) {
      setPreview(null);
      wc.stop();
      wc.loadURL('about:blank').catch(() => {});
    }
    view.setVisible(false);
  }

  return {
    view, close, page, setPreview,
    get active() { return timer != null; },
    open(url) {
      schedule(++generation);
      return navigate(url);
    },
    destroy() { close(); wc.close(); },
  };
}

module.exports = { createEmbedded };
