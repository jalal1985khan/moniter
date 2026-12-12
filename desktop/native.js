// Shared helpers for the app's native screens: formatting, player balls and small SVG charts.
(function () {
  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const money = v => v == null ? '–' : (v < 0 ? '−' : '') + '₹' + Math.abs(Number(v)).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const sgnMoney = v => (v > 0 ? '+' : v < 0 ? '−' : '') + money(Math.abs(v));
  const shortMoney = v => (v < 0 ? '−' : '') + '₹' + Math.abs(v).toLocaleString('en-IN', { maximumFractionDigits: 0 });
  const pct = x => x == null ? '–' : (x * 100).toFixed(1) + '%';
  const ball = (n, gap) => `<span class="ball${gap ? ' gap' : ''}" data-n="${Number(n)}">${Number(n)}</span>`;
  const hit = ok => `<span class="hit ${ok ? 'ok' : 'no'}" aria-label="${ok ? 'hit' : 'miss'}">${ok ? '✓' : '✗'}</span>`;
  const clock = t => new Date(t).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const when = t => new Date(t).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const PLAYERS = [8, 9, 10, 11];
  const COLOR = { 8: 'var(--p8)', 9: 'var(--p9)', 10: 'var(--p10)', 11: 'var(--p11)', win: 'var(--win)', loss: 'var(--loss)' };

  // Round tick values covering lo..hi.
  function ticks(lo, hi, n = 4) {
    if (lo === hi) { lo -= 1; hi += 1; }
    const raw = (hi - lo) / n, mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = [1, 2, 2.5, 5, 10].map(k => k * mag).find(s => s >= raw) || raw;
    const out = [];
    for (let v = Math.floor(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(+v.toFixed(10));
    if (out[out.length - 1] < hi) out.push(out[out.length - 1] + step);
    return out;
  }

  function frame(el, W, H, body) {
    el.classList.add('chart');
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img">${body}</svg><div class="chart-tip" hidden></div>`;
    return { svg: el.querySelector('svg'), tipEl: el.querySelector('.chart-tip') };
  }
  function showTip(el, tipEl, svg, W, px, rows) {
    const r = svg.getBoundingClientRect();
    tipEl.hidden = false;
    tipEl.innerHTML = rows.map(([a, b]) => `<div><b>${esc(a)}</b> <span>${esc(b)}</span></div>`).join('');
    tipEl.style.left = Math.min(r.width - 170, Math.max(0, px * (r.width / W) + 12)) + 'px';
    tipEl.style.top = '6px';
  }
  const empty = (el, text) => { el.classList.remove('chart'); el.innerHTML = `<div class="chart-empty">${esc(text)}</div>`; };

  // points: [{x, y}], refs: [{y, label, cls: 'loss' | 'win'}].
  function line(el, { points = [], refs = [], step = false, height = 170, yFmt = String, xFmt = String, tip, emptyText = 'No data yet.', color = 'var(--accent)', yMin, yMax, includeZero = false }) {
    if (points.length < 2) return empty(el, emptyText);
    const W = Math.max(280, el.clientWidth || 600), H = height, L = 60, R = 96, T = 10, B = 22;
    const ys = points.map(p => p.y).concat(refs.map(r => r.y));
    let lo = Math.min(...ys), hi = Math.max(...ys);
    if (includeZero) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
    if (yMin != null) lo = yMin;
    if (yMax != null) hi = Math.max(yMax, hi);
    const tk = ticks(lo, hi), y0 = tk[0], y1 = tk[tk.length - 1];
    const x0 = points[0].x, x1 = points[points.length - 1].x;
    const X = x => L + (W - L - R) * (x1 === x0 ? 0 : (x - x0) / (x1 - x0));
    const Y = y => T + (H - T - B) * (1 - (y - y0) / (y1 - y0 || 1));
    let d = `M${X(points[0].x)},${Y(points[0].y)}`;
    for (let i = 1; i < points.length; i++) d += step ? `H${X(points[i].x)}V${Y(points[i].y)}` : `L${X(points[i].x)},${Y(points[i].y)}`;
    const last = points[points.length - 1];
    const { svg, tipEl } = frame(el, W, H, `
      ${tk.map(v => `<line x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}" class="${v === 0 ? 'base' : 'grid'}"/><text x="${L - 8}" y="${Y(v) + 4}" text-anchor="end" class="ax">${esc(yFmt(v))}</text>`).join('')}
      ${refs.map(r => `<line x1="${L}" x2="${W - R}" y1="${Y(r.y)}" y2="${Y(r.y)}" class="ref ${r.cls || ''}"/><text x="${W - R + 6}" y="${Y(r.y) + 4}" class="reflbl ${r.cls || ''}">${esc(r.label)}</text>`).join('')}
      <text x="${L}" y="${H - 6}" class="ax">${esc(xFmt(x0))}</text><text x="${W - R}" y="${H - 6}" text-anchor="end" class="ax">${esc(xFmt(x1))}</text>
      <path d="${d}" class="ln" style="stroke:${color}"/>
      <circle r="3.5" cx="${X(last.x)}" cy="${Y(last.y)}" class="dot" style="fill:${color}"/>
      <line class="cur" y1="${T}" y2="${H - B}" x1="-10" x2="-10"/><circle class="dot hov" r="3.5" cx="-10" cy="-10" style="fill:${color}"/>`);
    const cur = svg.querySelector('.cur'), dot = svg.querySelector('.hov');
    svg.onmousemove = e => {
      const r = svg.getBoundingClientRect(), mx = (e.clientX - r.left) * (W / r.width);
      let best = 0;
      for (let i = 1; i < points.length; i++) if (Math.abs(X(points[i].x) - mx) < Math.abs(X(points[best].x) - mx)) best = i;
      const p = points[best], px = X(p.x);
      cur.setAttribute('x1', px); cur.setAttribute('x2', px); dot.setAttribute('cx', px); dot.setAttribute('cy', Y(p.y));
      showTip(el, tipEl, svg, W, px, tip ? tip(best) : [[yFmt(p.y), xFmt(p.x)]]);
    };
    svg.onmouseleave = () => { tipEl.hidden = true; cur.setAttribute('x1', -10); cur.setAttribute('x2', -10); dot.setAttribute('cx', -10); };
  }

  // bars: [{value, label, color?, expected?, tip: [[a, b], ...]}]. Without a color, positive bars
  // are wins and negative bars losses.
  function bars(el, { bars: data = [], yFmt = String, height = 170, emptyText = 'No data yet.', showLabels = false, yMax }) {
    if (!data.length) return empty(el, emptyText);
    const W = Math.max(280, el.clientWidth || 600), H = height, L = 60, R = 12, T = 10, B = showLabels ? 26 : 10;
    const vals = data.flatMap(b => [b.value, b.expected != null ? b.expected : b.value]);
    const tk = ticks(Math.min(0, ...vals), Math.max(0, ...vals, yMax || 0)), y0 = tk[0], y1 = tk[tk.length - 1];
    const Y = v => T + (H - T - B) * (1 - (v - y0) / (y1 - y0 || 1));
    const band = (W - L - R) / data.length, w = Math.max(1, Math.min(band - 2, showLabels ? 56 : 24));
    const { svg, tipEl } = frame(el, W, H, `
      ${tk.map(v => `<line x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}" class="${v === 0 ? 'base' : 'grid'}"/><text x="${L - 8}" y="${Y(v) + 4}" text-anchor="end" class="ax">${esc(yFmt(v))}</text>`).join('')}
      ${data.map((b, i) => {
        const x = L + i * band + (band - w) / 2, top = Math.min(Y(0), Y(b.value)), h = Math.max(1, Math.abs(Y(b.value) - Y(0)));
        const color = b.color || (b.value >= 0 ? COLOR.win : COLOR.loss);
        return `<rect x="${x}" y="${top}" width="${w}" height="${h}" rx="2" style="fill:${color}" class="bar" data-i="${i}"/>`
          + (b.expected != null ? `<line x1="${x - 4}" x2="${x + w + 4}" y1="${Y(b.expected)}" y2="${Y(b.expected)}" class="expect"/>` : '')
          + (showLabels ? `<text x="${x + w / 2}" y="${H - 8}" text-anchor="middle" class="ax">${esc(b.label)}</text>` : '');
      }).join('')}`);
    const rects = svg.querySelectorAll('.bar');
    svg.onmousemove = e => {
      const r = svg.getBoundingClientRect(), mx = (e.clientX - r.left) * (W / r.width);
      const i = Math.floor((mx - L) / band);
      rects.forEach((x, k) => x.classList.toggle('on', k === i));
      if (i < 0 || i >= data.length) { tipEl.hidden = true; return; }
      showTip(el, tipEl, svg, W, L + i * band + band / 2, data[i].tip || [[yFmt(data[i].value), data[i].label]]);
    };
    svg.onmouseleave = () => { tipEl.hidden = true; rects.forEach(x => x.classList.remove('on')); };
  }

  window.N = { esc, money, sgnMoney, shortMoney, pct, ball, hit, clock, when, line, bars, PLAYERS, COLOR };
})();
