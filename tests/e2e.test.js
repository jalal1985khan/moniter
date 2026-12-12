// End-to-end: a real (headless) Chrome opens the demo table served by the monitor, and the
// monitor's captured results are compared with the table's true history. Skipped when no
// Chrome or Edge is installed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {readBetSignals} = require('../lib/clicker');
const {createMonitor} = require('../server');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'v32-e2e-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(check, what, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(200);
  }
}

async function chromeAvailable() {
  try {
    const {chromium} = require('playwright-core');
    for (const channel of ['chrome', 'msedge']) {
      try { const b = await chromium.launch({channel, headless: true}); await b.close(); return true; } catch {}
    }
  } catch {}
  return false;
}

test('the reader refreshes an unchanged closed market after five seconds', async t => {
  const {chromium} = require('playwright-core');
  const browser = await chromium.launch({channel:'chrome', headless:true}).catch(() =>
    chromium.launch({channel:'msedge', headless:true}).catch(() => null));
  if (!browser) return t.skip('Google Chrome / Microsoft Edge not installed');
  try {
    const page = await browser.newPage();
    await page.setContent('<div>Round ID: TEST001</div><div>Last Result</div>' +
      '<div><span>8</span><span>9</span><span>10</span><span>11</span><span>8</span></div>' +
      [8,9,10,11].map(n => `<div>Player ${n} 0 0</div>`).join(''));
    const source = fs.readFileSync(path.join(__dirname, '../lib/capture.js'), 'utf8');
    const snapshots = await page.evaluate(source => {
      const reports = [];
      let now = 100000, scan;
      const originalNow = Date.now, originalInterval = window.setInterval;
      Date.now = () => now;
      window.setInterval = callback => { scan = callback; };
      window.__v32Report = snapshot => reports.push(snapshot);
      try {
        window.eval(source);
        scan();
        now += 4999;
        scan();
        const countBeforeDeadline = reports.length;
        now++;
        scan();
        return {reports, countBeforeDeadline};
      } finally {
        Date.now = originalNow;
        window.setInterval = originalInterval;
      }
    }, source);
    assert.strictEqual(snapshots.countBeforeDeadline, 1);
    assert.strictEqual(snapshots.reports.length, 2);
    assert.strictEqual(snapshots.reports[0].marketClosed, true);
    assert.deepStrictEqual(snapshots.reports[1], snapshots.reports[0]);
  } finally {
    await browser.close();
  }
});

test('end to end with a real browser', async t => {
  if (!(await chromeAvailable())) { t.skip('Google Chrome / Microsoft Edge not installed'); return; }
  const m = createMonitor({port: 0, dataDir: tmp(), profileDir: tmp(), headless: true, demo: true, autoClickRandom: () => 0.5});
  const port = await m.listen();
  const base = `http://localhost:${port}`;
  const post = (p, body = {}) => fetch(base + p, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)}).then(r => r.json());
  const game = () => m.gamePages().find(p => p.url().includes('/demo'));
  const demo = (fn, arg) => game().evaluate(fn, arg);
  const truth = () => demo(() => window.__demo.history.slice());
  const settle = async () => { // Wait until the monitor has read the table's current row.
    const want = await truth();
    await until(() => { const v = m.state().values, k = Math.min(10, v.length, want.length); return k > 0 && v.slice(-k).join() === want.slice(-k).join(); }, 'the monitor to catch up', 8000).catch(() => {});
    await sleep(800);
  };

  try {
    await t.test('dashboard page and settings', async () => {
      assert.match(await (await fetch(base + '/')).text(), /V-32 Live Monitor/);
      assert.strictEqual((await post('/api/settings', {budget: 1000, lossLimit: 200, profitTarget: 0, timeLimitMin: 0, newestSide: 'auto'})).ok, true);
    });

    await t.test('capture goes live on the demo table', async () => {
      assert.strictEqual((await post('/api/start', {url: `${base}/demo?seconds=1`})).ok, true);
      await until(() => m.state().capture.status === 'live', 'capture to go live');
      // Exercise the overlay countdown fallback used by game tables that expose large blue
      // number tiles without a timer/countdown id or class.
      await demo(() => {
        const timer = document.getElementById('timer');
        timer.id = 'unlabeled-clock'; timer.className = '';
        timer.style.cssText = 'position:absolute;right:1px;bottom:1px;background:rgb(30,70,180);color:white;font-size:44px;z-index:100';
        timer.textContent = '27';
      });
      await until(() => m.state().capture.timer === 27, 'the unlabeled blue countdown tile to be captured', 5000);
      // A flip clock: one blue tile per digit ("3" | "0"), each digit drawn twice (top and
      // bottom halves), in elements named like a clock. It must read as 30, not 3 or 0.
      await demo(() => {
        document.getElementById('unlabeled-clock').style.display = 'none';
        const clock = document.createElement('div');
        clock.id = 'flip'; clock.className = 'flip-clock';
        clock.style.cssText = 'position:absolute;right:4px;bottom:4px;display:flex;gap:8px;z-index:100';
        clock.innerHTML = ['3', '0'].map(d => `<div class="flip-clock__digit" style="position:relative;width:40px;height:56px;background:rgb(30,60,90);color:white;font-size:44px">`
          + `<span class="top" style="position:absolute;inset:0">${d}</span><span class="bottom" style="position:absolute;inset:0">${d}</span></div>`).join('');
        document.body.appendChild(clock);
      });
      await until(() => m.state().capture.timer === 30, 'the two-tile flip clock to be read as 30', 5000);
      await demo(() => {
        document.getElementById('flip').remove();
        const timer = document.getElementById('unlabeled-clock');
        timer.id = 'timer'; timer.className = 'timer'; timer.removeAttribute('style');
      });
    });

    await t.test('every live round is captured in order, with no gaps', async () => {
      await until(() => m.state().values.length >= 12, '12 captured rounds', 40000);
      await demo(() => window.__demo.pause(true));
      await settle();
      const s = m.state(), h = await truth();
      assert.deepStrictEqual(s.values, h.slice(-s.values.length), 'captured results match the table');
      assert.deepStrictEqual(s.gaps, [], 'no gaps while live');
      assert.strictEqual(s.capture.side, 'right', 'newest side found automatically');
      assert.match(s.capture.round || '', /^V32C\d+$/);
      assert.deepStrictEqual(s.liveValues, s.values, 'live pick check counts every round since capture started');
    });

    await t.test('several rounds between readings are all caught', async () => {
      const before = m.state().values.length;
      await demo(() => {
        const decoy = document.createElement('div');
        decoy.id = 'hidden-result-template';
        decoy.textContent = 'History template';
        for (let i = 0; i < 20; i++) {
          const item = document.createElement('span');
          item.hidden = true;
          item.textContent = '11';
          decoy.appendChild(item);
        }
        document.getElementById('balls').before(decoy);
        window.__demo.burst(3);
        const results = document.getElementById('balls');
        for (let i = 0; i < 12; i++) {
          const placeholder = document.createElement('span');
          placeholder.hidden = true;
          placeholder.style.display = 'none';
          placeholder.textContent = 'loading';
          results.appendChild(placeholder);
        }
      });
      await settle();
      await demo(() => {
        document.getElementById('hidden-result-template').remove();
        document.querySelectorAll('#balls > [hidden]').forEach(item => item.remove());
      });
      const s = m.state(), h = await truth();
      assert.strictEqual(s.values.length, before + 3);
      assert.deepStrictEqual(s.values, h.slice(-s.values.length));
      assert.deepStrictEqual(s.gaps, []);
    });

    await t.test('more rounds than the row holds are flagged as a gap', async () => {
      const before = m.state().values.length;
      await demo(() => window.__demo.burst(14));
      await settle();
      const s = m.state(), h = await truth();
      assert.strictEqual(s.values.length, before + 10, 'the whole visible row is added');
      assert.deepStrictEqual(s.values.slice(-10), h.slice(-10));
      assert.deepStrictEqual(s.gaps, [before], 'first added result is marked');
    });

    await t.test('inactivity disconnect is reconnected automatically (only the Reconnect button)', async () => {
      await demo(() => {
        const hidden = document.createElement('button');
        hidden.id = 'hidden-reconnect';
        hidden.style.display = 'none';
        hidden.textContent = 'Reconnect';
        document.body.prepend(hidden);
        window.__demo.disconnect();
      });
      await until(async () => (await demo(() => window.__demo.reconnected)) === 1, 'Reconnect to be clicked', 20000);
      await until(() => m.state().capture.reconnects === 1, 'the reconnect to be recorded', 5000);
      assert.strictEqual(m.state().capture.resultGapPending, true);
      for (let i = 0; i < 4 && m.state().capture.resultGapPending; i++) {
        await demo(() => window.__demo.burst(1));
        await sleep(650);
      }
      assert.strictEqual(m.state().capture.resultGapPending, false);
      assert.strictEqual(m.state().recent[0].gap, true);
      await demo(() => document.getElementById('hidden-reconnect').remove());
    });

    await t.test('balance, session and stop-loss alarm', async () => {
      await demo(() => window.__demo.setBalance(1000));
      await until(() => m.state().capture.balance === 1000, 'balance 1000 to be read', 5000);
      assert.strictEqual((await post('/api/session/start', {})).ok, true);
      assert.strictEqual(m.state().session.startBalance, 1000);
      await demo(() => window.__demo.setBalance(900));
      await until(() => m.state().session.status.net === -100, 'net −100', 5000);
      assert.strictEqual(m.state().session.alarm, null, 'no alarm before the stop-loss');
      await demo(() => window.__demo.setBalance(790));
      await until(() => m.state().session.alarm, 'stop-loss alarm', 5000);
      assert.strictEqual(m.state().session.alarm.kind, 'loss');
      await demo(() => window.__demo.setBalance(950)); // Recovering does not clear the alarm.
      await until(() => m.state().capture.balance === 950, 'balance 950', 5000);
      assert.strictEqual(m.state().session.alarm.kind, 'loss');
      await post('/api/alarm/ack', {endSession: true});
      assert.strictEqual(m.state().session, null);
      assert.strictEqual(m.state().pastSessions[0].reason, 'limit: loss');
    });

    await t.test('capturing table odds and clicking number and amount in the game window', async () => {
      // 1. Verify odds are captured from the side-by-side table
      await until(() => m.state().tableOdds && m.state().tableOdds.back, 'table odds to be captured', 10000);
      await until(() => typeof m.state().capture.timer === 'number', 'countdown timer to be captured', 5000);
      assert.ok(m.state().capture.timer >= 0 && m.state().capture.timer <= 60, 'timer countdown value is valid');
      const to = m.state().tableOdds;
      assert.strictEqual(to.back[11], 2.08, 'Player 11 Back odds captured correctly');
      assert.strictEqual(to.lay[11], 2.18, 'Player 11 Lay odds captured correctly');
      assert.strictEqual(to.odd[11], 1.97, 'Player 11 Odd odds captured correctly');

      const beforeHistoryClick = await demo(() => window.__demo.placedBets.length);
      const historyClick = await post('/api/click', {number: 'auto', amount: 20});
      assert.strictEqual(historyClick.ok, false);
      assert.match(historyClick.error, /Collecting|History-based|break-even/);
      assert.strictEqual(await demo(() => window.__demo.placedBets.length), beforeHistoryClick);

      // 2. Manual click on Player 11 with ₹20 (verifies Back odds 2.08 is clicked, stake 20 typed, and Place Bet pressed)
      const clickRes = await post('/api/click', {number: 11, amount: 20});
      assert.strictEqual(clickRes.ok, true);
      assert.strictEqual(clickRes.verified, true, 'the demo My Bet receipt confirms acceptance');
      assert.strictEqual(clickRes.player, 11);
      assert.strictEqual(clickRes.amount, 20);
      assert.strictEqual(clickRes.detail.odds, 2.08, 'clicked the Back odds 2.08, not Lay or Odd/Even');
      const lastBet = await demo(() => window.__demo.lastBet);
      assert.ok(lastBet, 'bet was received and recorded by game table');
      assert.strictEqual(lastBet.player, 11);
      assert.strictEqual(lastBet.amount, 20);

      // A click that does not create a My Bet row must never be reported as a placed bet.
      await demo(() => { window.__demo.lastBet = null; window.__demo.suppressReceipt = true; });
      const noReceipt = await post('/api/click', {number: 11, amount: 20});
      assert.strictEqual(noReceipt.ok, false);
      assert.strictEqual(noReceipt.unconfirmed, true);
      assert.match(noReceipt.error, /My Bet did not confirm/i);
      await demo(() => { window.__demo.suppressReceipt = false; window.__demo.lastBet = null; });
      const retry = await post('/api/click', {number: 11, amount: 20});
      assert.strictEqual(retry.ok, false);
      assert.match(retry.error, /last submission or its result could not be verified/i);
      assert.strictEqual(await demo(() => window.__demo.lastBet), null);
      await post('/api/autoclick/toggle', {enabled: true, amount: 20});
      await post('/api/autoclick/toggle', {enabled: false});

      // A matching bet row can appear late and outside the My Bet box.
      await demo(() => { window.__demo.receiptDelay = 3000; window.__demo.receiptOutside = true; });
      const slow = await post('/api/click', {number: 11, amount: 20});
      assert.strictEqual(slow.ok, true, `a bet listed after 3 s outside the My Bet box is confirmed: ${slow.error}`);
      assert.strictEqual(slow.verified, true);
      await demo(() => { Object.assign(window.__demo, {receiptDelay: 0, receiptOutside: false, debitOnly: true}); });
      const balBefore = await demo(() => Number(document.getElementById('bal').textContent));
      const debit = await post('/api/click', {number: 11, amount: 20});
      assert.strictEqual(debit.unconfirmed, true, 'a balance drop alone cannot identify the bet');
      assert.strictEqual(m.state().autoClick.receiptHold, true);
      await demo(b => { window.__demo.debitOnly = false; window.__demo.setBalance(b); window.__demo.lastBet = null; }, balBefore);
      await post('/api/autoclick/toggle', {enabled: true, amount: 20});
      await post('/api/autoclick/toggle', {enabled: false});

      // The dashboard's one-time button must click the actual bet control and submit the stake.
      // Include a misleading "My Bet" button before an unlabeled BET control: generic substring
      // selectors used to click the tab and claim success without submitting the wager.
      const dashboard = await game().context().newPage();
      dashboard.on('dialog', d => d.accept());
      try {
        await dashboard.goto(base);
        await until(async () => await dashboard.locator('#ovTimer').isVisible(), 'the live countdown overlay to appear', 5000);
        assert.match(await dashboard.locator('#ovTimerSec').innerText(), /^\d+$/);
        // Freeze the demo so its live countdown cannot overwrite the injected snapshots.
        await demo(() => window.__demo.pause(true));
        await sleep(400);
        m.onSnapshot({timer: null});
        await until(async () => !(await dashboard.locator('#ovTimer').isVisible()), 'the countdown overlay to hide when no timer is readable', 5000);
        m.onSnapshot({timer: 27});
        await until(async () => (await dashboard.locator('#ovTimerSec').innerText()) === '27', 'the countdown overlay to show the captured seconds', 5000);
        await dashboard.selectOption('#acNumber', '11');
        await dashboard.locator('#acAmount').fill('20');
        await demo(() => {
          window.__demo.lastBet = null;
          const place = document.getElementById('placeBetBtn');
          place.removeAttribute('id'); place.className = ''; place.textContent = 'BET';
          const decoy = document.createElement('button'); decoy.textContent = 'My Bet'; decoy.id = 'myBetDecoy';
          document.body.prepend(decoy);
        });
        await dashboard.locator('#acClickNow').click();
        try {
          await until(async () => {
            const b = await demo(() => window.__demo.lastBet);
            return b && b.player === 11 && b.amount === 20;
          }, 'the dashboard Bet once now button to submit one bet', 10000);
        } catch (e) {
          const detail = await demo(() => ({lastBet: window.__demo.lastBet, status: document.getElementById('slipStatus').textContent,
            odds: document.querySelector('.btn-back[data-player="11"]').textContent}));
          throw new Error(`${e.message}; action=${JSON.stringify(m.state().autoClick.lastAction)}; game=${JSON.stringify(detail)}; ui=${await dashboard.locator('#acMsg').innerText()}`);
        }
        await until(async () => /Bet confirmed in My Bet: Player 11/.test(await dashboard.locator('#acMsg').innerText()), 'the UI to show the confirmed My Bet receipt', 5000);
        assert.match(await dashboard.locator('#acMsg').innerText(), /Bet confirmed in My Bet: Player 11/);
      } finally {
        await demo(() => {
          document.getElementById('myBetDecoy')?.remove();
          const bet = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'BET');
          if (bet) { bet.id = 'placeBetBtn'; bet.className = 'btn-place'; bet.textContent = 'Place Bet'; }
        });
        await dashboard.close();
      }

      // Drive the local demo clock deterministically. A random value of 0.5 picks 20 seconds remaining.
      const clock = async (round, timer) => {
        await demo(({round, timer}) => {
          window.__demo.pause(true);
          document.getElementById('rid').textContent = round;
          document.getElementById('timer').textContent = String(timer).padStart(2, '0');
        }, {round, timer});
        await until(() => m.state().capture.round === round && m.state().capture.timer === timer,
          `demo countdown ${timer} on ${round}`);
      };
      const expectedPlayer = 11;
      const betCount = () => demo(() => window.__demo.placedBets.length);
      const before = await betCount();

      await post('/api/autoclick/toggle', {enabled: true, number: 'auto', amount: 20});
      await clock('TESTAUTOSKIP', 30);
      await clock('TESTAUTOSKIP', 16);
      await until(() => m.state().autoClick.lastAction?.round === 'TESTAUTOSKIP', 'history strategy skipped');
      assert.strictEqual(await betCount(), before);
      assert.match(m.state().autoClick.lastAction.error, /Collecting|History-based|break-even/);
      assert.strictEqual(m.state().autoClick.lastConfirmedBet, null);

      await clock('TESTROUND01', 30);
      await post('/api/autoclick/toggle', {enabled: true, number: '11', amount: 20});
      await clock('TESTROUND01', 21);
      await sleep(650);
      assert.strictEqual(await betCount(), before);

      await clock('TESTROUND01', 20);
      await until(() => m.state().autoClick.lastAction?.round === 'TESTROUND01', 'timed bet outcome', 12000);
      assert.strictEqual(m.state().autoClick.lastAction.ok, true,
        JSON.stringify(m.state().autoClick.lastAction));
      assert.strictEqual(m.state().autoClick.lastAction.number, expectedPlayer);
      assert.deepStrictEqual(m.state().autoClick.lastConfirmedBet, {number:11, amount:20, round:'TESTROUND01'});
      assert.strictEqual(await betCount(), before + 1);
      await clock('TESTROUND01', 15);
      await sleep(650);
      assert.strictEqual(await betCount(), before + 1, 'the round submits only once');

      await clock('TESTROUND02', 30);
      await clock('TESTROUND02', 5);
      await sleep(650);
      assert.strictEqual(await betCount(), before + 1, 'no submission at the cutoff');

      await demo(() => window.__demo.burst(1));
      const beforeCutoff = m.state().total;
      await demo(() => window.__demo.burst(1));
      await until(() => m.state().total > beforeCutoff, 'results advance before the next timed fixture');
      await clock('TESTROUND03', 30);
      await demo(() => {
        document.getElementById('stakeInput').addEventListener('input', () => {
          document.getElementById('timer').textContent = '05';
        }, {once: true});
      });
      await clock('TESTROUND03', 20);
      await until(() => m.state().autoClick.lastAction?.round === 'TESTROUND03', 'prepared bet cancelled');
      assert.match(m.state().autoClick.lastAction.error, /cutoff/);
      assert.deepStrictEqual(m.state().autoClick.lastConfirmedBet, {number:11, amount:20, round:'TESTROUND01'});
      assert.strictEqual(await betCount(), before + 1, 'no submission after preparing the slip at the cutoff');
      await post('/api/autoclick/toggle', {enabled: false});
    });

    await t.test('compact My Bet rows and loss protection', async () => {
      const signals = () => readBetSignals(game().mainFrame(), 11, 100, {odds: 2.08, side: 'back'});
      const fixture = await demo(() => {
        const node = document.createElement('section');
        node.id = 'receipt-fixture';
        node.innerHTML = '<h3>My Bets</h3><div class="bet-slip"><table><tbody><tr class="back"><td>Player 11</td><td>2.08</td><td>100</td></tr></tbody></table></div>';
        document.body.appendChild(node);
        return node.querySelector('tr').textContent;
      });
      assert.strictEqual(fixture, 'Player 112.08100');
      assert.strictEqual((await signals()).receiptRows, 0, 'a bet-slip row is not a receipt');
      await demo(() => document.querySelector('#receipt-fixture .bet-slip').classList.remove('bet-slip'));
      assert.strictEqual((await signals()).receiptRows, 1, 'the same cells in My Bets count as a receipt');
      await demo(() => document.querySelector('#receipt-fixture').remove());
      assert.strictEqual((await signals()).placedCount, null, 'no Placed Bet tab means no count');
      await demo(() => {
        const tab = document.createElement('span');
        tab.id = 'placed-tab';
        tab.textContent = 'PLACED BET (0)';
        document.body.appendChild(tab);
      });
      assert.strictEqual((await signals()).placedCount, 0);
      await demo(() => { document.getElementById('placed-tab').textContent = 'PLACED BET (1)'; });
      assert.strictEqual((await signals()).placedCount, 1, 'the Placed Bet tab counter is read');
      await demo(() => document.getElementById('placed-tab').remove());

      await post('/api/autoclick/toggle', {enabled: false, pauseAfterLoss: true});
      const confirmed = await post('/api/click', {number: 8, amount: 20});
      assert(confirmed.ok, confirmed.error);
      const total = m.state().total;
      await demo(() => {
        const results = document.getElementById('balls');
        const winner = document.createElement('span');
        winner.textContent = '11';
        results.firstElementChild.remove();
        results.append(winner);
      });
      await until(() => m.state().total > total && m.state().autoClick.waitingForPrediction, 'pause after a confirmed loss');
      assert.match(m.state().autoClick.lastAction.error, /paused after a loss/i);

      await post('/api/autoclick/toggle', {enabled: true, number: '11', amount: 20});
      await demo(() => { window.__demo.suppressReceipt = true; });
      const unconfirmed = await post('/api/click', {number: 11, amount: 20});
      assert.strictEqual(unconfirmed.unconfirmed, true);
      assert.strictEqual(m.state().autoClick.receiptHold, true);
      await post('/api/autoclick/toggle', {enabled: true, number: '11', amount: 20});
      assert.strictEqual(m.state().autoClick.receiptHold, true, 'a redundant enable does not clear the hold');
      await post('/api/autoclick/toggle', {enabled: false});
      await post('/api/autoclick/toggle', {enabled: true, number: '11', amount: 20});
      assert.strictEqual(m.state().autoClick.receiptHold, false, 'explicit re-enable acknowledges the receipt hold');
      await post('/api/autoclick/toggle', {enabled: false, pauseAfterLoss: false});
      await demo(() => { window.__demo.suppressReceipt = false; });
    });

    await t.test('a confirmed bet across a capture gap requires review even with loss pause off', async () => {
      const before = m.state().total;
      const accepted = await post('/api/click', {number: 11, amount: 20});
      assert.strictEqual(accepted.ok, true, accepted.error);
      await demo(() => window.__demo.burst(14));
      await until(() => m.state().gaps.includes(before), 'the missed results to be recorded');
      assert.strictEqual(m.state().autoClick.pauseAfterLoss, false);
      assert.strictEqual(m.state().autoClick.receiptHold, true);
      const retry = await post('/api/click', {number: 11, amount: 20});
      assert.match(retry.error, /last submission or its result could not be verified/i);
    });

    await t.test('live view streams JPEG frames', async () => {
      const ctrl = new AbortController();
      const res = await fetch(base + '/preview', {signal: ctrl.signal});
      const reader = res.body.getReader();
      let buf = Buffer.alloc(0);
      const end = Date.now() + 8000;
      while (!buf.includes(Buffer.from([0xff, 0xd8])) && Date.now() < end) {
        const {value, done} = await reader.read(); if (done) break;
        buf = Buffer.concat([buf, Buffer.from(value)]);
      }
      ctrl.abort();
      assert.ok(buf.includes(Buffer.from([0xff, 0xd8])), 'a JPEG frame arrived');
    });

    await t.test('remote input from the desktop app reaches the game window', async () => {
      // Where the stake box is, as fractions of the page, like the Live view sends them.
      const at = await demo(() => {
        const el = document.getElementById('stakeInput');
        el.value = '100';
        el.scrollIntoView({block: 'center'});
        const r = el.getBoundingClientRect();
        return {x: (r.left + r.width - 4) / innerWidth, y: (r.top + r.height / 2) / innerHeight};
      });
      const clicked = await post('/api/input', {type: 'click', ...at});
      assert.strictEqual(clicked.ok, true, JSON.stringify({at, clicked}));
      assert.strictEqual(await demo(() => document.activeElement && document.activeElement.id), 'stakeInput');
      await post('/api/input', {type: 'key', key: 'End'});
      await post('/api/input', {type: 'text', text: '5'});
      assert.strictEqual(await demo(() => document.getElementById('stakeInput').value), '1005');
      await post('/api/input', {type: 'key', key: 'Backspace'});
      assert.strictEqual(await demo(() => document.getElementById('stakeInput').value), '100');
      assert.strictEqual((await post('/api/input', {type: 'wheel', ...at, dy: 120})).ok, true);
      // Anything else is refused.
      assert.strictEqual((await post('/api/input', {type: 'key', key: 'F12'})).ok, false);
      assert.strictEqual((await post('/api/input', {type: 'click', x: 2, y: 0.5})).ok, false);
      assert.strictEqual((await post('/api/input', {type: 'eval'})).ok, false);
    });

    await t.test('restarting capture marks the break as a gap', async () => {
      await post('/api/stop');
      assert.strictEqual(m.state().capture.status, 'stopped');
      const before = m.state().values.length;
      assert.strictEqual((await post('/api/start', {url: `${base}/demo?seconds=1`})).ok, true);
      await until(() => m.gamePages().find(p => p.url().includes('/demo')), 'the restarted game window');
      await demo(() => window.__demo.pause(false));
      await until(() => m.state().values.length > before, 'a new round after restart', 30000);
      const s = m.state();
      assert.ok(s.gaps.includes(before), 'first round after the restart is marked');
    });
  } finally {
    await m.close();
  }
});
