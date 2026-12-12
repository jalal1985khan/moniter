// Headless Chrome tests for the #ov live overlay 3D card reveal animation across
// minimized (min) and expanded (normal, max) modes, mid-flip updates, mode switches,
// rapid consecutive reveals, toggle behavior, and narrow-container CSS hardening.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const V32 = require('../lib/game');
const {createMonitor} = require('../server');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'v32-ov-'));
const ODDS = V32.simulate(20000);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const MATRIX_180 = 'matrix3d(-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1)';

async function until(check, what, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(40);
  }
}

async function launchBrowser() {
  try {
    const {chromium} = require('playwright-core');
    for (const channel of ['chrome', 'msedge']) {
      try { return await chromium.launch({channel, headless: true}); } catch {}
    }
  } catch {}
  return null;
}

function installOverlayProbe(page) {
  return page.evaluate(() => {
    const ov = document.getElementById('ov');
    if (window.__ovObs) window.__ovObs.disconnect();
    const cardIds = new WeakMap();
    let nextId = 1;
    const log = [];
    const tagCard = card => {
      let id = cardIds.get(card);
      if (!id) { id = nextId++; cardIds.set(card, id); }
      return id;
    };
    const obs = new MutationObserver(muts => {
      for (const m of muts) {
        for (const n of m.addedNodes) {
          if (!(n instanceof Element)) continue;
          const cards = n.classList.contains('ov-card') ? [n] : [...n.querySelectorAll('.ov-card')];
          for (const c of cards) {
            log.push({ev: 'card-added', id: tagCard(c), cls: c.className, t: performance.now()});
          }
        }
        for (const n of m.removedNodes) {
          if (!(n instanceof Element)) continue;
          const cards = n.classList.contains('ov-card') ? [n] : [...n.querySelectorAll('.ov-card')];
          for (const c of cards) {
            log.push({ev: 'card-removed', id: cardIds.get(c) || null, cls: c.className, t: performance.now()});
          }
        }
      }
    });
    obs.observe(ov, {childList: true, subtree: true});
    if (!window.__ovListenersBound) {
      window.__ovListenersBound = true;
      for (const type of ['transitionstart', 'transitionend', 'transitioncancel']) {
        ov.addEventListener(type, e => {
          if (e.target instanceof Element && e.target.classList.contains('ov-card') && e.propertyName === 'transform') {
            window.__ovLog.push({ev: type, id: window.__ovTagCard(e.target), cls: e.target.className, t: performance.now()});
          }
        });
      }
    }
    window.__ovObs = obs;
    window.__ovLog = log;
    window.__ovTagCard = tagCard;
    window.__ovResetLog = () => { log.length = 0; };
  });
}

async function readCardState(page) {
  return page.evaluate(() => {
    const ov = document.getElementById('ov');
    const reveal = ov.querySelector('.ov-reveal');
    const card = ov.querySelector('.ov-card');
    const front = ov.querySelector('.ov-card-front');
    const info = ov.querySelector('.ov-reveal-info');
    if (!reveal || !card || !front) return null;
    const cs = getComputedStyle(card);
    const rect = card.getBoundingClientRect();
    const frontRect = front.getBoundingClientRect();
    return {
      ovClass: ov.className,
      ovHidden: ov.hidden,
      cardId: window.__ovTagCard ? window.__ovTagCard(card) : null,
      cardClass: card.className,
      flipped: card.classList.contains('flipped'),
      transform: cs.transform,
      flexShrink: cs.flexShrink,
      rect: {width: Math.round(rect.width), height: Math.round(rect.height)},
      frontRect: {width: Math.round(frontRect.width), height: Math.round(frontRect.height)},
      frontText: front.textContent.trim(),
      infoText: info ? info.textContent.trim() : '',
      revealColor: getComputedStyle(reveal).color,
      ovZIndex: getComputedStyle(ov).zIndex,
      ovText: ov.textContent,
    };
  });
}

test('live overlay (#ov) 3D card reveal across minimized and expanded modes', async t => {
  const browser = await launchBrowser();
  if (!browser) { t.skip('Google Chrome / Microsoft Edge not installed'); return; }
  const dataDir = tmp();
  const m = createMonitor({port: 0, dataDir, odds: ODDS});
  const port = await m.listen();
  const base = `http://localhost:${port}`;
  const context = await browser.newContext({viewport: {width: 1280, height: 800}});
  const page = await context.newPage();

  // Rolling 10-result strip helper (newest on the right).
  let strip = [8, 9, 10, 11, 8, 9, 10, 11, 8, 9];
  const pushRound = (winner, round, extra = {}) => {
    strip = strip.slice(1).concat(winner);
    m.onSnapshot({results: strip.slice(), round, ...extra});
  };

  try {
    const cfg = await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({budget: 1000, lossLimit: 200, profitTarget: 0, timeLimitMin: 0, newestSide: 'right'}),
    }).then(r => r.json());
    assert.strictEqual(cfg.ok, true);

    await page.goto(base);
    // Establish initial live baseline with empty S.recent.
    m.onSnapshot({results: strip.slice(), round: 'V32C100', timer: 15, balance: 1000});
    await until(async () => await page.locator('#ov').isVisible(), '#ov to become visible');
    assert.strictEqual(await page.locator('#ov .ov-reveal').count(), 0, 'no reveal before first captured round');
    await installOverlayProbe(page);

    await t.test('minimized mode (min): first round from empty history completes 3D card flip', async () => {
      await page.locator('#ov [data-ov="min"]').click();
      await until(async () => (await page.locator('#ov').getAttribute('class')) === 'ov min', 'minimized mode');
      await page.evaluate(() => window.__ovResetLog());

      pushRound(11, 'V32C101', {timer: 14, balance: 1000});

      const endEv = await until(async () => {
        const log = await page.evaluate(() => window.__ovLog);
        return log.find(e => e.ev === 'transitionend');
      }, 'transitionend in min mode');

      const log = await page.evaluate(() => window.__ovLog);
      const added = log.filter(e => e.ev === 'card-added');
      const starts = log.filter(e => e.ev === 'transitionstart');
      const cancels = log.filter(e => e.ev === 'transitioncancel');
      assert.strictEqual(added.length, 1, `expected 1 card-added, got ${JSON.stringify(log)}`);
      assert.strictEqual(added[0].cls, 'ov-card', 'card must start unflipped');
      assert.strictEqual(starts.length, 1, `expected 1 transitionstart, got ${JSON.stringify(log)}`);
      assert.strictEqual(starts[0].id, added[0].id);
      assert.strictEqual(endEv.id, added[0].id);
      assert.strictEqual(cancels.length, 0, `unexpected transitioncancel: ${JSON.stringify(cancels)}`);

      const st = await readCardState(page);
      assert.strictEqual(st.ovClass, 'ov min');
      assert.strictEqual(st.flipped, true);
      assert.strictEqual(st.transform, MATRIX_180);
      assert.strictEqual(st.frontText, 'P11');
      assert.match(st.infoText, /Player 11/);
      assert.match(st.infoText, /Round V32C101/);
      assert.ok(st.frontRect.width >= 40 && st.frontRect.height >= 55, `front card visible: ${JSON.stringify(st.frontRect)}`);
    });

    await t.test('expanded modes (normal & max): mid-animation timer and balance ticks do not cancel flip', async () => {
      // Normal mode
      await page.locator('#ov [data-ov="normal"]').click();
      await until(async () => (await page.locator('#ov').getAttribute('class')) === 'ov', 'normal mode');
      await page.evaluate(() => window.__ovResetLog());

      pushRound(9, 'V32C102', {timer: 14, balance: 1000});
      await until(async () => (await page.evaluate(() => window.__ovLog)).some(e => e.ev === 'transitionstart'), 'transitionstart in normal mode');

      // Inject concurrent timer and balance ticks mid-flip (~150ms and ~300ms).
      await sleep(150);
      m.onSnapshot({timer: 13, balance: 1050});
      await sleep(150);
      m.onSnapshot({timer: 12, balance: 1050});

      await until(async () => (await page.evaluate(() => window.__ovLog)).some(e => e.ev === 'transitionend'), 'transitionend in normal mode');

      let log = await page.evaluate(() => window.__ovLog);
      let added = log.filter(e => e.ev === 'card-added');
      let cancels = log.filter(e => e.ev === 'transitioncancel');
      assert.strictEqual(added.length, 1, `normal card must not be recreated on timer/balance ticks: ${JSON.stringify(log)}`);
      assert.strictEqual(cancels.length, 0, `unexpected transitioncancel in normal mode: ${JSON.stringify(cancels)}`);

      let st = await readCardState(page);
      assert.strictEqual(st.ovClass, 'ov');
      assert.strictEqual(st.flipped, true);
      assert.strictEqual(st.transform, MATRIX_180);
      assert.strictEqual(st.frontText, 'P9');
      assert.match(st.infoText, /Player 9/);
      assert.match(st.infoText, /Round V32C102/);
      assert.match(st.ovText, /12s/);

      // Max mode
      await page.locator('#ov [data-ov="max"]').click();
      await until(async () => (await page.locator('#ov').getAttribute('class')) === 'ov max', 'max mode');
      await page.evaluate(() => window.__ovResetLog());

      pushRound(10, 'V32C103', {timer: 11, balance: 1120});
      await until(async () => (await page.evaluate(() => window.__ovLog)).some(e => e.ev === 'transitionstart'), 'transitionstart in max mode');
      await sleep(150);
      m.onSnapshot({timer: 10, balance: 1200});

      await until(async () => (await page.evaluate(() => window.__ovLog)).some(e => e.ev === 'transitionend'), 'transitionend in max mode');

      log = await page.evaluate(() => window.__ovLog);
      added = log.filter(e => e.ev === 'card-added');
      cancels = log.filter(e => e.ev === 'transitioncancel');
      assert.strictEqual(added.length, 1, `max card must not be recreated: ${JSON.stringify(log)}`);
      assert.strictEqual(cancels.length, 0);

      st = await readCardState(page);
      assert.strictEqual(st.ovClass, 'ov max');
      assert.strictEqual(st.flipped, true);
      assert.strictEqual(st.transform, MATRIX_180);
      assert.strictEqual(st.frontText, 'P10');
      assert.match(st.infoText, /Player 10/);
      assert.match(st.infoText, /Round V32C103/);
    });

    await t.test('mode switches mid-flip preserve .ov-card, consecutive reveals settle on latest, and auto-clear after 3.6s', async () => {
      // Switch to min mode first
      await page.locator('#ov [data-ov="min"]').click();
      await until(async () => (await page.locator('#ov').getAttribute('class')) === 'ov min', 'min mode');
      await page.evaluate(() => window.__ovResetLog());

      pushRound(8, 'V32C104', {timer: 10, balance: 1200});
      const startEv = await until(async () => (await page.evaluate(() => window.__ovLog)).find(e => e.ev === 'transitionstart'), 'transitionstart for mode-switch test');

      // Switch min -> normal -> max -> min mid-animation
      await sleep(120);
      await page.locator('#ov [data-ov="normal"]').click();
      await until(async () => (await page.locator('#ov').getAttribute('class')) === 'ov', 'switch to normal mid-flip');
      await sleep(100);
      await page.locator('#ov [data-ov="max"]').click();
      await until(async () => (await page.locator('#ov').getAttribute('class')) === 'ov max', 'switch to max mid-flip');
      await sleep(100);
      await page.locator('#ov [data-ov="min"]').click();
      await until(async () => (await page.locator('#ov').getAttribute('class')) === 'ov min', 'switch back to min mid-flip');

      const endEv = await until(async () => (await page.evaluate(() => window.__ovLog)).find(e => e.ev === 'transitionend'), 'transitionend after mode switches');
      const log = await page.evaluate(() => window.__ovLog);
      assert.strictEqual(log.filter(e => e.ev === 'card-added').length, 1, `card must stay mounted across mode switches: ${JSON.stringify(log)}`);
      assert.strictEqual(log.filter(e => e.ev === 'transitioncancel').length, 0);
      assert.strictEqual(endEv.id, startEv.id);
      let st = await readCardState(page);
      assert.strictEqual(st.frontText, 'P8');
      assert.strictEqual(st.transform, MATRIX_180);

      // Consecutive reveals: Round 5 followed quickly (~180ms) by Round 6
      await page.locator('#ov [data-ov="normal"]').click();
      await until(async () => (await page.locator('#ov').getAttribute('class')) === 'ov', 'normal mode for consecutive reveals');
      await page.evaluate(() => window.__ovResetLog());

      pushRound(9, 'V32C105', {timer: 8, balance: 1200});
      await until(async () => (await page.evaluate(() => window.__ovLog)).some(e => e.ev === 'transitionstart'), 'Round 5 transitionstart');
      await sleep(80);
      pushRound(11, 'V32C106', {timer: 7, balance: 1300});

      const finalCardAdded = await until(async () => {
        const added = (await page.evaluate(() => window.__ovLog)).filter(e => e.ev === 'card-added');
        return added.length >= 2 ? added[1] : null;
      }, 'Round 6 card-added');

      await until(async () => {
        const logs = await page.evaluate(() => window.__ovLog);
        return logs.some(e => e.ev === 'transitionend' && e.id === finalCardAdded.id);
      }, 'Round 6 transitionend');

      const logs2 = await page.evaluate(() => window.__ovLog);
      assert.strictEqual(logs2.filter(e => e.ev === 'transitionstart' && e.id === finalCardAdded.id).length, 1);
      assert.strictEqual(logs2.filter(e => e.ev === 'transitioncancel' && e.id === finalCardAdded.id).length, 0);
      st = await readCardState(page);
      assert.strictEqual(st.flipped, true);
      assert.strictEqual(st.transform, MATRIX_180);
      assert.strictEqual(st.frontText, 'P11');
      assert.match(st.infoText, /Player 11/);
      assert.match(st.infoText, /Round V32C106/);

      // Auto-clear after 3.6s timeout
      await until(async () => (await page.locator('#ov .ov-reveal').count()) === 0, 'reveal auto-clear after 3.6s', 5000);
    });

    await t.test('rapid consecutive reveal cancels pending rAFs from previous round', async () => {
      await page.evaluate(() => {
        window.__ovResetLog();
        window.__origRAF = window.requestAnimationFrame.bind(window);
        window.__origCAF = window.cancelAnimationFrame.bind(window);
        window.__rafCancelled = 0;
        window.__rafTimeouts = new Set();
        let holdFirst = true;
        window.requestAnimationFrame = cb => {
          if (holdFirst) {
            holdFirst = false;
            const tid = setTimeout(() => { window.__rafTimeouts.delete(tid); cb(performance.now()); }, 250);
            window.__rafTimeouts.add(tid);
            return tid;
          }
          return window.__origRAF(cb);
        };
        window.cancelAnimationFrame = id => {
          window.__rafCancelled++;
          if (window.__rafTimeouts.has(id)) {
            window.__rafTimeouts.delete(id);
            clearTimeout(id);
            return;
          }
          return window.__origCAF(id);
        };
      });

      try {
        pushRound(8, 'V32C106A', {timer: 6, balance: 1300});
        await until(async () => (await page.evaluate(() => window.__ovLog)).some(e => e.ev === 'card-added'), 'Round A card-added');
        // Trigger Round B while Round A's outer rAF is still pending (<250ms).
        await sleep(20);
        pushRound(10, 'V32C106B', {timer: 5, balance: 1300});

        const secondCard = await until(async () => {
          const added = (await page.evaluate(() => window.__ovLog)).filter(e => e.ev === 'card-added');
          return added.length >= 2 ? added[1] : null;
        }, 'Round B card-added');

        await until(async () => {
          const log = await page.evaluate(() => window.__ovLog);
          return log.some(e => e.ev === 'transitionend' && e.id === secondCard.id);
        }, 'Round B transitionend');

        const result = await page.evaluate(id => ({
          cancelled: window.__rafCancelled,
          log: window.__ovLog.filter(e => e.id === id),
        }), secondCard.id);
        assert.ok(result.cancelled >= 1, `expected pending rAF to be cancelled, got ${result.cancelled}`);
        assert.strictEqual(result.log.find(e => e.ev === 'card-added')?.cls, 'ov-card');
        assert.strictEqual(result.log.filter(e => e.ev === 'transitionstart').length, 1);
        assert.strictEqual(result.log.filter(e => e.ev === 'transitioncancel').length, 0);
        const st = await readCardState(page);
        assert.strictEqual(st.transform, MATRIX_180);
        assert.strictEqual(st.frontText, 'P10');
        assert.match(st.infoText, /Round V32C106B/);
      } finally {
        await page.evaluate(() => {
          if (window.__origRAF) window.requestAnimationFrame = window.__origRAF;
          if (window.__origCAF) window.cancelAnimationFrame = window.__origCAF;
        });
      }
    });

    await t.test('pre-populated history does not replay, toggle off clears, and narrow CSS contrast/stacking', async () => {
      // Open a fresh page when history already exists on the server.
      const page2 = await context.newPage();
      await page2.setViewportSize({width: 520, height: 800});
      try {
        await page2.goto(base);
        await until(async () => await page2.locator('#ov').isVisible(), 'page2 #ov visible');
        // Wait briefly to confirm pre-populated round V32C106 is NOT spuriously animated on load.
        await sleep(250);
        assert.strictEqual(await page2.locator('#ov .ov-reveal').count(), 0, 'existing history must not replay on initial load');

        await installOverlayProbe(page2);
        pushRound(8, 'V32C107', {timer: 6, balance: 1350});
        await until(async () => (await page2.evaluate(() => window.__ovLog)).some(e => e.ev === 'transitionend'), 'page2 Round 7 transitionend');
        const st = await readCardState(page2);
        assert.strictEqual(st.frontText, 'P8');
        assert.strictEqual(st.ovZIndex, '3');
        assert.strictEqual(st.revealColor, 'rgb(238, 242, 246)');
        assert.strictEqual(st.flexShrink, '0');
        assert.deepStrictEqual(st.rect, {width: 42, height: 58});

        // Toggle #ovToggle off clears active reveal; a round arriving while off is not replayed when toggled back on.
        await page2.locator('#ovToggle').uncheck();
        await until(async () => !(await page2.locator('#ov').isVisible()), '#ov hidden after toggle off');
        assert.strictEqual(await page2.locator('#ov .ov-reveal').count(), 0, 'reveal cleared when #ov hides');

        pushRound(10, 'V32C108', {timer: 5, balance: 1350});
        await sleep(250);
        await page2.locator('#ovToggle').check();
        await until(async () => await page2.locator('#ov').isVisible(), '#ov visible after toggle on');
        await sleep(200);
        assert.strictEqual(await page2.locator('#ov .ov-reveal').count(), 0, 'round captured while hidden must not replay on toggle on');
      } finally {
        await page2.close();
      }
    });
  } finally {
    await browser.close();
    await m.close();
    fs.rmSync(dataDir, {recursive: true, force: true});
  }
});
