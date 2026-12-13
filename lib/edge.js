// Core history-based edge detection and 2x bankroll / session limit engine.
// Pure CommonJS module with no network or database I/O.
'use strict';

const game = require('./game');

const PLAYERS = game.PLAYERS; // [8, 9, 10, 11]
const EXACT_WIN = Object.freeze({ ...game.exact().win });

function normalizeCommissionFee(commissionPct) {
  if (commissionPct === null || commissionPct === undefined || commissionPct === '') return 0;
  const pct = Number(commissionPct);
  if (!Number.isFinite(pct) || pct >= 100) return 1;
  if (pct <= 0) return 0;
  return pct / 100;
}

function netBackOdds(odds, fee = 0) {
  const o = Number(odds);
  if (!Number.isFinite(o) || o <= 1) return null;
  if (fee >= 1) return 1;
  return 1 + (o - 1) * (1 - fee);
}

function backEv(prob, odds, fee = 0) {
  const o = Number(odds);
  if (!Number.isFinite(prob) || prob < 0 || prob > 1 || !Number.isFinite(o) || o <= 1) return null;
  if (fee >= 1) return prob - 1;
  return prob * netBackOdds(o, fee) - 1;
}

function layEv(prob, odds, fee = 0) {
  const o = Number(odds);
  if (!Number.isFinite(prob) || prob < 0 || prob > 1 || !Number.isFinite(o) || o <= 1) return null;
  if (fee >= 1) return -prob;
  return ((1 - prob) * (1 - fee)) / (o - 1) - prob;
}

function wilsonBounds(wins, n, z = 3.0) {
  if (!(n > 0)) return { low: 0, high: 1, rate: 0 };
  const p = wins / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return {
    low: Math.max(0, center - margin),
    high: Math.min(1, center + margin),
    rate: p,
  };
}

function sanitizeOddsMap(odds) {
  if (!odds || typeof odds !== 'object' || Array.isArray(odds)) return null;
  const out = {};
  let hasAny = false;
  for (const p of PLAYERS) {
    const raw = odds[p] ?? odds[String(p)];
    if (raw === null || raw === undefined || raw === '') continue;
    const v = Number(raw);
    if (Number.isFinite(v) && v > 1) {
      out[p] = v;
      hasAny = true;
    }
  }
  return hasAny ? out : null;
}

function findLatestQuotedOdds(rounds) {
  let back = null;
  let lay = null;
  if (!Array.isArray(rounds)) return { back, lay };
  for (let i = rounds.length - 1; i >= 0; i--) {
    const row = rounds[i];
    const q = row?.quote;
    if (!q || (row.round != null && q.round != null && row.round !== q.round)) continue;
    if (!back) back = sanitizeOddsMap(q.back);
    if (!lay) lay = sanitizeOddsMap(q.lay);
    if (back && lay) break;
  }
  return { back, lay };
}

function emptyCounts() {
  return { 8: 0, 9: 0, 10: 0, 11: 0 };
}

function evaluateHistoryEdge(options = {}) {
  const {
    rounds = [],
    back = null,
    lay = null,
    commissionPct = null,
    pick = 'auto',
    minSampleSize = 100,
    zThreshold = 3.0,
    minEvEdge = 0.005,
  } = options || {};

  const trace = options?.trace;
  const pct = n => Number.isFinite(n) ? (n*100).toFixed(3)+'%' : '—';
  const rows = Array.isArray(rounds) ? rounds : [];
  const fee = normalizeCommissionFee(commissionPct);
  const pickStr = pick == null ? 'auto' : String(pick);
  const eligiblePlayers = ['8', '9', '10', '11'].includes(pickStr)
    ? [Number(pickStr)]
    : PLAYERS.slice();

  const liveBack = sanitizeOddsMap(back);
  const liveLay = sanitizeOddsMap(lay);
  const hasLiveBack = liveBack !== null;
  const hasLiveLay = liveLay !== null;
  const fallbackQuoted = (!hasLiveBack || !hasLiveLay) ? findLatestQuotedOdds(rows) : { back: null, lay: null };
  const resolvedBack = liveBack || fallbackQuoted.back;
  const resolvedLay = liveLay || fallbackQuoted.lay;

  // Partition rounds by device_id while preserving order within each device, and identify
  // disputed quote.round values (same quote.round mapping to different winners).
  const byDevice = new Map();
  const winnersByMarket = new Map();
  const disputedMarkets = new Set();

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const deviceId = row.device_id != null && String(row.device_id) !== '' ? String(row.device_id) : 'default';
    if (!byDevice.has(deviceId)) byDevice.set(deviceId, []);
    byDevice.get(deviceId).push(row);

    const qid = row.quote?.round;
    if (!row.gap && typeof qid === 'string' && (row.round == null || row.round === qid) && game.isPlayer(row.n)) {
      if (winnersByMarket.has(qid) && winnersByMarket.get(qid) !== row.n) {
        disputedMarkets.add(qid);
      }
      winnersByMarket.set(qid, row.n);
    }
  }

  // Stationary sample (Detector B): aggregate all valid non-disputed rounds across devices and gaps,
  // deduplicating identical quote.round records.
  const stationaryWinners = [];
  const stationaryCounts = emptyCounts();
  const seenStationaryQuotes = new Set();

  // Sequential uninterrupted segments per device (Detector C) and valid quoted winners (Detector A).
  const deviceSegments = new Map(); // deviceId -> Array<Array<number>>
  const deviceTail = new Map(); // deviceId -> { deviceId, lastWinner, streak, latestTime, latestOrder }
  let orderCounter = 0;

  for (const [deviceId, deviceRows] of byDevice.entries()) {
    const seenDeviceQuotes = new Set();
    const segments = [];
    let currentSegment = [];

    for (const row of deviceRows) {
      orderCounter++;
      const qid = row.quote?.round;
      const conflictingRoundId =
        (row.round != null && qid != null && row.round !== qid) ||
        (typeof qid === 'string' && disputedMarkets.has(qid));

      if (typeof qid === 'string' && !conflictingRoundId && !row.gap) {
        if (seenDeviceQuotes.has(qid)) continue;
        seenDeviceQuotes.add(qid);
      }

      if (!game.isPlayer(row.n) || conflictingRoundId) {
        if (currentSegment.length) {
          segments.push(currentSegment);
          currentSegment = [];
        }
        deviceTail.set(deviceId, null);
        continue;
      }

      // Valid non-disputed winner for stationary stats
      if (typeof qid !== 'string' || !seenStationaryQuotes.has(qid)) {
        if (typeof qid === 'string') seenStationaryQuotes.add(qid);
        stationaryWinners.push(row.n);
        stationaryCounts[row.n]++;
      }

      // Gap breaks the prior sequential segment BEFORE this row, then starts a new segment with this row
      if (row.gap === true) {
        if (currentSegment.length) segments.push(currentSegment);
        currentSegment = [row.n];
      } else {
        currentSegment.push(row.n);
      }

      let streak = 1;
      for (let i = currentSegment.length - 2; i >= 0 && currentSegment[i] === row.n; i--) {
        streak++;
      }
      deviceTail.set(deviceId, {
        deviceId,
        lastWinner: row.n,
        streak,
        latestTime: Number.isFinite(Number(row.t)) ? Number(row.t) : null,
        latestOrder: orderCounter,
      });
    }

    if (currentSegment.length) {
      segments.push(currentSegment);
    }
    deviceSegments.set(deviceId, segments);
  }

  // Identify the active device's current state (from the most recent valid round across devices)
  let activeTail = null;
  for (const tail of deviceTail.values()) {
    if (!tail) continue;
    if (!activeTail) {
      activeTail = tail;
    } else if (tail.latestTime !== null && activeTail.latestTime !== null) {
      if (tail.latestTime > activeTail.latestTime ||
          (tail.latestTime === activeTail.latestTime && tail.latestOrder > activeTail.latestOrder)) {
        activeTail = tail;
      }
    } else if (tail.latestOrder > activeTail.latestOrder) {
      activeTail = tail;
    }
  }

  const sampleSize = stationaryWinners.length;
  const chiSquare = sampleSize >= 50 ? game.fairness(stationaryWinners, EXACT_WIN).chi : null;

  // Compute best exact 32-card EV across eligible players and available odds
  let bestExactEv = null;
  for (const p of eligiblePlayers) {
    const w = EXACT_WIN[p];
    if (resolvedBack && resolvedBack[p] > 1) {
      const ev = backEv(w, resolvedBack[p], fee);
      if (ev !== null && (bestExactEv === null || ev > bestExactEv)) bestExactEv = ev;
    }
    if (resolvedLay && resolvedLay[p] > 1) {
      const ev = layEv(w, resolvedLay[p], fee);
      if (ev !== null && (bestExactEv === null || ev > bestExactEv)) bestExactEv = ev;
    }
  }

  // Count quoted uninterrupted rounds across per-device streams (for diagnostics even when odds absent)
  let quotedRounds = 0;
  const deviceReviews = [];
  for (const [deviceId, deviceRows] of byDevice.entries()) {
    const review = game.reviewQuotedRounds(
      deviceRows,
      resolvedBack,
      commissionPct === undefined ? null : commissionPct,
      EXACT_WIN
    );
    quotedRounds += review.quoted || 0;
    deviceReviews.push({ deviceId, deviceRows, review });
  }

  const diagnostics = {
    sampleSize,
    quotedRounds,
    chiSquare,
    bestExactEv,
  };

  trace?.(`History · ${sampleSize} samples · ${quotedRounds} quoted · χ² ${chiSquare?.toFixed(2)??'—'} · minimum ${minSampleSize} for bias · fee ${pct(fee)}`);
  trace?.(`Tests · EV > ${pct(minEvEdge)} · bias needs z ≥ ${zThreshold} Back or ≤ -${zThreshold} Lay · Wilson bounds use z = ${zThreshold}`);
  trace?.('EV · Back per stake = p × [1 + (price − 1) × (1 − fee)] − 1 · Lay per liability = (1 − p) × (1 − fee) / (price − 1) − p');
  if (fee >= 1) {
    return {
      shouldBet: false,
      number: null,
      side: null,
      odds: null,
      minimumOdds: null,
      maximumOdds: null,
      expectedEv: null,
      edgeType: 'none',
      method: null,
      candidates: [],
      reason: '100% exchange fee leaves no profit on a win.',
      diagnostics,
    };
  }

  if (!resolvedBack && !resolvedLay) {
    return {
      shouldBet: false,
      number: null,
      side: null,
      odds: null,
      minimumOdds: null,
      maximumOdds: null,
      expectedEv: null,
      edgeType: 'none',
      method: null,
      candidates: [],
      reason: 'Market odds are unavailable to confirm positive EV.',
      diagnostics,
    };
  }

  const rawCandidates = [];

  // --------------------------------------------------------------------------
  // Detector A: Quoted Walk-Forward Strategy Edge (V32.reviewQuotedRounds)
  // Scoped strictly to activeTail.deviceId when activeTail is present.
  // --------------------------------------------------------------------------
  if (resolvedBack && activeTail) {
    for (const { deviceId, deviceRows, review } of deviceReviews) {
      if (deviceId !== activeTail.deviceId) continue;
      trace?.('Walk-forward · '+(review?.next?.action??'no pick')+' · '+(review?.next?.reason??''));
      if (review?.next?.action !== 'pick') continue;
      const num = Number(review.next.number);
      const price = Number(review.next.price);
      if (!eligiblePlayers.includes(num) || !Number.isFinite(price) || price <= 1) continue;

      // Recompute the recent quoted winners window (up to 200) matching reviewQuotedRounds
      const sample = deviceRows.slice(-1000);
      const quotedWinners = [];
      const seenQ = new Set();
      for (const row of sample) {
        const q = row?.quote;
        const conflicting =
          (row?.round != null && q?.round != null && row.round !== q.round) ||
          disputedMarkets.has(q?.round);
        if (seenQ.has(q?.round) && !conflicting && !row?.gap) continue;
        const valid =
          !row?.gap &&
          !conflicting &&
          game.isPlayer(row?.n) &&
          typeof q?.round === 'string' &&
          Number.isFinite(q.t) &&
          q.t <= row.t &&
          PLAYERS.every(p => Number.isFinite(q.back?.[p]) && q.back[p] > 1);
        if (valid) {
          seenQ.add(q.round);
          quotedWinners.push(row.n);
        }
      }
      const recent = quotedWinners.slice(-200);
      trace?.(`Walk-forward · P${num} · ${recent.length} quoted observations, need ${minSampleSize}`);
      if (recent.length < minSampleSize) continue;
      const wins = recent.filter(w => w === num).length;
      const { low: pLow } = wilsonBounds(wins, recent.length, zThreshold);
      const ev = backEv(pLow, price, fee);
      const exactBackEv = backEv(EXACT_WIN[num], price, fee);
      trace?.(`Walk-forward · ${wins}/${recent.length} · lower ${pct(pLow)} · EV ${pct(ev)} · exact EV ${pct(exactBackEv)} · both must exceed 0`);
      if (ev !== null && ev > 0 && exactBackEv !== null && exactBackEv > 0) {
        rawCandidates.push({
          number: num,
          side: 'back',
          odds: price,
          minimumOdds: price,
          maximumOdds: null,
          expectedEv: ev,
          edgeType: 'strategy',
          method: `Quoted strategy: ${review.next.method}`,
        });
      }
    }
  }

  // --------------------------------------------------------------------------
  // Stationary z-stats vs exact 32-card probabilities (used by B and D)
  // --------------------------------------------------------------------------
  const zVsExact = {};
  if (sampleSize >= minSampleSize) {
    for (const p of PLAYERS) {
      const w = EXACT_WIN[p];
      const pHat = stationaryCounts[p] / sampleSize;
      const se = Math.sqrt((w * (1 - w)) / sampleSize);
      zVsExact[p] = se > 0 ? (pHat - w) / se : 0;
    }
  }

  // --------------------------------------------------------------------------
  // Detector B: Stationary Player Bias Edge
  // --------------------------------------------------------------------------
  if (sampleSize >= minSampleSize) {
    for (const p of eligiblePlayers) {
      const { low: pLow, high: pHigh } = wilsonBounds(stationaryCounts[p], sampleSize, zThreshold);
      const z = zVsExact[p];
      trace?.(`Bias P${p} · ${stationaryCounts[p]}/${sampleSize} · z ${z.toFixed(3)} · bounds ${pct(pLow)}–${pct(pHigh)} · Back EV ${pct(backEv(pLow,resolvedBack?.[p],fee))} · Lay EV ${pct(layEv(pHigh,resolvedLay?.[p],fee))}`);

      if (resolvedBack && resolvedBack[p] > 1) {
        const price = resolvedBack[p];
        const ev = backEv(pLow, price, fee);
        if (ev !== null && ev > minEvEdge && z >= zThreshold) {
          rawCandidates.push({
            number: p,
            side: 'back',
            odds: price,
            minimumOdds: price,
            maximumOdds: null,
            expectedEv: ev,
            edgeType: 'bias',
            method: `Stationary frequency bias (Player ${p}, z=${z.toFixed(2)})`,
          });
        }
      }

      if (resolvedLay && resolvedLay[p] > 1) {
        const price = resolvedLay[p];
        const ev = layEv(pHigh, price, fee);
        if (ev !== null && ev > minEvEdge && z <= -zThreshold) {
          rawCandidates.push({
            number: p,
            side: 'lay',
            odds: price,
            minimumOdds: null,
            maximumOdds: price,
            expectedEv: ev,
            edgeType: 'bias',
            method: `Stationary frequency deficit (Lay Player ${p}, z=${z.toFixed(2)})`,
          });
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // Detector C: Sequential / Conditional Transition Edge (Markov lag-1 & streak)
  // Scoped strictly to uninterrupted segments of activeTail.deviceId.
  // --------------------------------------------------------------------------
  const activeSegments = activeTail ? (deviceSegments.get(activeTail.deviceId) || []) : [];
  const totalTransitions = activeSegments.reduce((sum, seg) => sum + Math.max(0, seg.length - 1), 0);
  trace?.(`Transitions · ${totalTransitions} uninterrupted pairs, need ${minSampleSize}`);
  if (activeTail && totalTransitions >= minSampleSize) {
    {
      const activeLag1Key = `lag1:${activeTail.lastWinner}`;
      const activeStreakBucket = Math.min(activeTail.streak, 3);
      const activeStreakKey = `streak:${activeTail.lastWinner}:${activeStreakBucket}`;
      const activeConditions = [
        { key: activeLag1Key, label: `after Player ${activeTail.lastWinner}` },
        {
          key: activeStreakKey,
          label: activeStreakBucket >= 3
            ? `after Player ${activeTail.lastWinner} 3+ streak`
            : `after Player ${activeTail.lastWinner} ${activeStreakBucket}x streak`,
        },
      ];

      // Strictly causal walk-forward accumulation within uninterrupted active-device segments
      const condStats = new Map();
      const bumpCond = (key, winner) => {
        let entry = condStats.get(key);
        if (!entry) {
          entry = { total: 0, wins: emptyCounts() };
          condStats.set(key, entry);
        }
        entry.total++;
        entry.wins[winner]++;
      };

      for (const seg of activeSegments) {
        if (seg.length < 2) continue;
        let runLen = 1;
        for (let i = 1; i < seg.length; i++) {
          const prev = seg[i - 1];
          const curr = seg[i];
          const streakBucket = Math.min(runLen, 3);
          bumpCond(`lag1:${prev}`, curr);
          bumpCond(`streak:${prev}:${streakBucket}`, curr);
          runLen = curr === prev ? runLen + 1 : 1;
        }
      }

      for (const cond of activeConditions) {
        const stats = condStats.get(cond.key);
        trace?.(`History ${cond.label} · ${stats?.total??0} observations, need 50`);
        if (!stats || stats.total < 50) continue;
        const nCond = stats.total;

        for (const p of eligiblePlayers) {
          const wins = stats.wins[p];
          const pCondHat = wins / nCond;
          const w = EXACT_WIN[p];
          const se = Math.sqrt((w * (1 - w)) / nCond);
          const zCond = se > 0 ? (pCondHat - w) / se : 0;
          const { low: pCondLow, high: pCondHigh } = wilsonBounds(wins, nCond, zThreshold);
          trace?.(`P${p} · ${wins}/${nCond} · z ${zCond.toFixed(3)} · bounds ${pct(pCondLow)}–${pct(pCondHigh)} · Back EV ${pct(backEv(pCondLow,resolvedBack?.[p],fee))} · Lay EV ${pct(layEv(pCondHigh,resolvedLay?.[p],fee))}`);

          if (resolvedBack && resolvedBack[p] > 1) {
            const price = resolvedBack[p];
            const ev = backEv(pCondLow, price, fee);
            if (ev !== null && ev > minEvEdge && zCond >= zThreshold) {
              rawCandidates.push({
                number: p,
                side: 'back',
                odds: price,
                minimumOdds: price,
                maximumOdds: null,
                expectedEv: ev,
                edgeType: 'pattern',
                method: `Sequential pattern (${cond.label} -> Player ${p}, z=${zCond.toFixed(2)})`,
              });
            }
          }

          if (resolvedLay && resolvedLay[p] > 1) {
            const price = resolvedLay[p];
            const ev = layEv(pCondHigh, price, fee);
            if (ev !== null && ev > minEvEdge && zCond <= -zThreshold) {
              rawCandidates.push({
                number: p,
                side: 'lay',
                odds: price,
                minimumOdds: null,
                maximumOdds: price,
                expectedEv: ev,
                edgeType: 'pattern',
                method: `Sequential pattern (${cond.label} -> Lay Player ${p}, z=${zCond.toFixed(2)})`,
              });
            }
          }
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // Detector D: Direct Positive-EV Odds Mispricing (live odds explicitly supplied)
  // --------------------------------------------------------------------------
  if (hasLiveBack || hasLiveLay) {
    for (const p of eligiblePlayers) {
      const w = EXACT_WIN[p];
      const hasBiasCheck = sampleSize >= minSampleSize;

      trace?.(`Model P${p} · p ${pct(w)} · Back EV ${pct(backEv(w,liveBack?.[p],fee))} · Lay EV ${pct(layEv(w,liveLay?.[p],fee))} · ${!hasBiasCheck?'bias test inactive':zVsExact[p]<=-2.5?'Back blocked by bias':zVsExact[p]>=2.5?'Lay blocked by bias':'bias clear'}`);
      if (hasLiveBack && liveBack[p] > 1) {
        const price = liveBack[p];
        const ev = backEv(w, price, fee);
        const noAdverseBias = !hasBiasCheck || zVsExact[p] > -2.5;
        if (ev !== null && ev > minEvEdge && noAdverseBias) {
          rawCandidates.push({
            number: p,
            side: 'back',
            odds: price,
            minimumOdds: price,
            maximumOdds: null,
            expectedEv: ev,
            edgeType: 'odds-ev',
            method: `Exact 32-card odds mispricing (Back Player ${p})`,
          });
        }
      }

      if (hasLiveLay && liveLay[p] > 1) {
        const price = liveLay[p];
        const ev = layEv(w, price, fee);
        const noAdverseBias = !hasBiasCheck || zVsExact[p] < 2.5;
        if (ev !== null && ev > minEvEdge && noAdverseBias) {
          rawCandidates.push({
            number: p,
            side: 'lay',
            odds: price,
            minimumOdds: null,
            maximumOdds: price,
            expectedEv: ev,
            edgeType: 'odds-ev',
            method: `Exact 32-card odds mispricing (Lay Player ${p})`,
          });
        }
      }
    }
  }

  // Deduplicate by (number, side) keeping highest expectedEv, then sort descending by expectedEv
  const dedupedMap = new Map();
  for (const c of rawCandidates) {
    const key = `${c.number}:${c.side}`;
    const existing = dedupedMap.get(key);
    if (!existing || c.expectedEv > existing.expectedEv) {
      dedupedMap.set(key, c);
    }
  }
  const candidates = Array.from(dedupedMap.values()).sort((a, b) => {
    if (b.expectedEv !== a.expectedEv) return b.expectedEv - a.expectedEv;
    if (a.side !== b.side) return a.side === 'back' ? -1 : 1;
    return b.number - a.number;
  });

  trace?.('Ranked by EV · '+(candidates.map(c=>c.side+' P'+c.number+' '+pct(c.expectedEv)).join(', ')||'no qualifying positions'));
  if (!candidates.length) {
    const reason = sampleSize < minSampleSize
      ? 'Collecting rounds and no positive-EV market odds detected.'
      : 'No statistically supported or positive-EV edge detected.';
    return {
      shouldBet: false,
      number: null,
      side: null,
      odds: null,
      minimumOdds: null,
      maximumOdds: null,
      expectedEv: null,
      edgeType: 'none',
      method: null,
      candidates: [],
      reason,
      diagnostics,
    };
  }

  const top = candidates[0];
  return {
    shouldBet: true,
    number: top.number,
    side: top.side,
    odds: top.odds,
    minimumOdds: top.minimumOdds,
    maximumOdds: top.maximumOdds,
    expectedEv: top.expectedEv,
    edgeType: top.edgeType,
    method: top.method,
    candidates,
    reason: `Edge detected via ${top.method} (EV +${(top.expectedEv * 100).toFixed(2)}%).`,
    diagnostics,
  };
}

function pickDefined(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null && v !== '') out[k] = v;
  }
  return out;
}

function parseTimestampMs(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  const num = Number(raw);
  if (Number.isFinite(num)) return num;
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : null;
}

function evaluateBankrollLimits(options = {}) {
  const {
    settings = {},
    limits = {},
    session = null,
    balance = undefined,
    stake,
    limitsOnly = false,
    side = 'back',
    odds = null,
    targetMultiplier = 2,
    now = Date.now(),
  } = options || {};

  const activeSession = session && session.active !== false && session.ended_at == null ? session : null;
  const rawStart = activeSession?.startBalance ?? activeSession?.start_balance ?? null;
  const startBalance = rawStart !== null && rawStart !== undefined && rawStart !== '' && Number.isFinite(Number(rawStart))
    ? Number(rawStart)
    : null;
  const mult = Number.isFinite(Number(targetMultiplier)) && Number(targetMultiplier) > 0 ? Number(targetMultiplier) : 2;
  const controls = limits?.riskControls ?? activeSession?.limits?.riskControls ?? settings?.riskControls;
  const targetBalance = controls?.target2x!==false && startBalance !== null && startBalance > 0 ? startBalance * mult : null;

  const stakeNum = typeof stake === 'boolean' || stake === null || stake === '' ? NaN : Number(stake);
  if (!limitsOnly && (!Number.isFinite(stakeNum) || stakeNum <= 0)) {
    return {
      allowed: false,
      reached: null,
      reason: 'Auto-click amount must be greater than 0.',
      targetBalance,
      remainingLossBudget: null,
    };
  }

  let bal = null;
  if (balance !== undefined && balance !== null) {
    const explicitBal = typeof balance === 'boolean' || balance === '' ? NaN : Number(balance);
    if (!Number.isFinite(explicitBal) || explicitBal < 0) {
      return {
        allowed: false,
        reached: null,
        reason: 'Available balance is invalid or negative.',
        targetBalance,
        remainingLossBudget: null,
      };
    }
    bal = explicitBal;
  } else {
    const fallbackBal = activeSession?.balance ?? startBalance;
    if (fallbackBal !== null && fallbackBal !== undefined && fallbackBal !== '') {
      const parsedBal = typeof fallbackBal === 'boolean' ? NaN : Number(fallbackBal);
      if (!Number.isFinite(parsedBal) || parsedBal < 0) {
        return {
          allowed: false,
          reached: null,
          reason: 'Session balance is invalid or negative.',
          targetBalance,
          remainingLossBudget: null,
        };
      }
      bal = parsedBal;
    }
  }

  const mergedLimits = {
    ...pickDefined(settings),
    ...pickDefined(activeSession?.limits),
    ...pickDefined(limits),
  };
  const positiveLimit = v => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const budget = positiveLimit(mergedLimits.budget);
  const lossLimit = positiveLimit(mergedLimits.lossLimit);
  const profitTarget = positiveLimit(mergedLimits.profitTarget);
  const timeLimitMin = positiveLimit(mergedLimits.timeLimitMin);

  const lossCap = Math.min(lossLimit > 0 ? lossLimit : Infinity, budget > 0 ? budget : Infinity);
  const net = startBalance !== null && bal !== null ? bal - startBalance : null;

  let remainingLossBudget = null;
  if (Number.isFinite(lossCap)) {
    if (startBalance !== null && bal !== null) {
      remainingLossBudget = Math.max(0, bal - (startBalance - lossCap));
    } else {
      remainingLossBudget = lossCap;
    }
  }

  // 1. 2x Bankroll Target
  if (targetBalance !== null && bal !== null && bal >= targetBalance) {
    return {
      allowed: false,
      reached: 'target2x',
      reason: '2x bankroll target reached.',
      targetBalance,
      remainingLossBudget,
    };
  }

  // 2. Configured session limits
  if (profitTarget > 0 && net !== null && net >= profitTarget) {
    return {
      allowed: false,
      reached: 'target',
      reason: 'Session profit target reached.',
      targetBalance,
      remainingLossBudget,
    };
  }
  if (lossLimit > 0 && net !== null && -net >= lossLimit) {
    return {
      allowed: false,
      reached: 'loss',
      reason: 'Session stop-loss limit reached.',
      targetBalance,
      remainingLossBudget,
    };
  }
  if (budget > 0 && net !== null && -net >= budget) {
    return {
      allowed: false,
      reached: 'loss',
      reason: 'Session budget limit reached.',
      targetBalance,
      remainingLossBudget,
    };
  }
  if (timeLimitMin > 0 && activeSession) {
    const startedMs = parseTimestampMs(activeSession.startedAt ?? activeSession.started_at);
    if (startedMs !== null) {
      const elapsedMin = Math.max(0, (now - startedMs) / 60000);
      if (elapsedMin >= timeLimitMin) {
        return {
          allowed: false,
          reached: 'time',
          reason: 'Session time limit reached.',
          targetBalance,
          remainingLossBudget,
        };
      }
    }
  }

  if (limitsOnly) return { allowed: true, reached: null, reason: null, targetBalance, remainingLossBudget };

  // 3. Risk & Affordability
  const oddsNum = Number(odds);
  const risk = side === 'lay' && Number.isFinite(oddsNum) && oddsNum > 1
    ? stakeNum * (oddsNum - 1)
    : stakeNum;

  if (bal !== null) {
    if (bal < risk) {
      return {
        allowed: false,
        reached: null,
        reason: side === 'lay'
          ? `Lay liability (₹${Math.round(risk * 100) / 100}) exceeds available balance (₹${bal}).`
          : `Game balance (₹${bal}) is lower than stake (₹${stakeNum}).`,
        targetBalance,
        remainingLossBudget,
      };
    }
    if (controls?.afterSettlement!==true && Number.isFinite(lossCap) && startBalance !== null && bal - risk < startBalance - lossCap - 1e-9) {
      return {
        allowed: false,
        reached: null,
        reason: `This bet risk exceeds the remaining session loss budget. Required ₹${risk.toFixed(2)} · remaining ₹${remainingLossBudget.toFixed(2)}.`,
        targetBalance,
        remainingLossBudget,
      };
    }
  }

  return {
    allowed: true,
    reached: null,
    reason: null,
    targetBalance,
    remainingLossBudget,
  };
}

function decideAutoBet(options = {}) {
  const {
    settings = {},
    limits = {},
    session = null,
    balance = undefined,
    remaining = undefined,
    rounds = [],
    back = null,
    lay = null,
    commissionPct = undefined,
    minSampleSize = 100,
    zThreshold = 3.0,
    minEvEdge = 0.005,
    targetMultiplier = 2,
    now = Date.now(),
  } = options || {};

  const s = settings || {};
  const activeSession = session && session.active !== false && session.ended_at == null ? session : null;
  const rawStart = activeSession?.startBalance ?? activeSession?.start_balance ?? null;
  const startBalance = rawStart !== null && rawStart !== undefined && rawStart !== '' && Number.isFinite(Number(rawStart))
    ? Number(rawStart)
    : null;
  const mult = Number.isFinite(Number(targetMultiplier)) && Number(targetMultiplier) > 0 ? Number(targetMultiplier) : 2;
  const controls = limits?.riskControls ?? activeSession?.limits?.riskControls ?? s.riskControls;
  const defaultTargetBalance = controls?.target2x!==false && startBalance !== null && startBalance > 0 ? startBalance * mult : null;

  if (s.autoClick !== true) {
    return {
      shouldBet: false,
      number: null,
      amount: null,
      side: null,
      mode: null,
      minimumOdds: null,
      maximumOdds: null,
      reason: 'Auto-click is disabled.',
      stopReason: null,
      targetBalance: defaultTargetBalance,
      edge: null,
    };
  }

  const stake = typeof s.autoClickAmount === 'boolean' || s.autoClickAmount === null || s.autoClickAmount === ''
    ? NaN
    : Number(s.autoClickAmount);
  if (!Number.isFinite(stake) || stake <= 0) {
    return {
      shouldBet: false,
      number: null,
      amount: null,
      side: null,
      mode: null,
      minimumOdds: null,
      maximumOdds: null,
      reason: 'Auto-click amount must be greater than 0.',
      stopReason: null,
      targetBalance: defaultTargetBalance,
      edge: null,
    };
  }

  if (remaining !== undefined && remaining !== null && remaining !== '') {
    const remNum = Number(remaining);
    if (Number.isFinite(remNum) && remNum <= 2) {
      return {
        shouldBet: false,
        number: null,
        amount: null,
        side: null,
        mode: null,
        minimumOdds: null,
        maximumOdds: null,
        reason: 'Betting clock reached the 2s cutoff.',
        stopReason: null,
        targetBalance: defaultTargetBalance,
        edge: null,
      };
    }
  }

  const preLimit = evaluateBankrollLimits({
    settings: s,
    limits,
    session,
    balance,
    stake,
    side: 'back',
    odds: null,
    targetMultiplier,
    now,
  });

  if (!preLimit.allowed) {
    return {
      shouldBet: false,
      number: null,
      amount: null,
      side: null,
      mode: null,
      minimumOdds: null,
      maximumOdds: null,
      reason: preLimit.reason,
      stopReason: preLimit.reached,
      targetBalance: preLimit.targetBalance,
      edge: null,
    };
  }

  const pickStr = s.autoClickNumber == null ? 'auto' : String(s.autoClickNumber);
  const mode = ['8', '9', '10', '11'].includes(pickStr)
    ? 'fixed'
    : (pickStr === 'prediction' ? 'prediction' : 'auto');
  const effectiveCommission = commissionPct !== undefined ? commissionPct : (s.historyCommissionPct ?? null);

  const edge = evaluateHistoryEdge({
    trace: options?.trace,
    rounds,
    back,
    lay,
    commissionPct: effectiveCommission,
    pick: pickStr,
    minSampleSize,
    zThreshold,
    minEvEdge,
  });

  if (!edge.shouldBet || !edge.candidates.length) {
    return {
      shouldBet: false,
      number: null,
      amount: null,
      side: null,
      mode,
      minimumOdds: null,
      maximumOdds: null,
      reason: edge.reason,
      stopReason: null,
      targetBalance: preLimit.targetBalance,
      edge,
    };
  }

  let selected = null;
  let firstRejectedLimit = null;
  for (const cand of edge.candidates) {
    if (options?.backOnly && cand.side!=='back') continue;
    const candLimit = evaluateBankrollLimits({
      settings: s,
      limits,
      session,
      balance,
      stake,
      side: cand.side,
      odds: cand.odds,
      targetMultiplier,
      now,
    });
    options?.trace?.(`Risk · ${cand.side} P${cand.number} @ ${cand.odds} · liability ₹${(stake*(cand.side==='lay'?cand.odds-1:1)).toFixed(2)} · ${candLimit.allowed?'pass':candLimit.reason}`);
    if (candLimit.allowed) {
      selected = cand;
      break;
    }
    if (!firstRejectedLimit) firstRejectedLimit = candLimit;
  }

  if (!selected) {
    return {
      shouldBet: false,
      number: null,
      amount: null,
      side: null,
      mode,
      minimumOdds: null,
      maximumOdds: null,
      reason: firstRejectedLimit?.reason || preLimit.reason || (options?.backOnly?'No eligible historical Back candidate.':'Bet exceeds bankroll limits.'),
      stopReason: firstRejectedLimit?.reached || null,
      targetBalance: firstRejectedLimit?.targetBalance ?? preLimit.targetBalance,
      edge,
    };
  }

  return {
    shouldBet: true,
    number: selected.number,
    amount: stake,
    side: selected.side,
    mode,
    minimumOdds: selected.minimumOdds,
    maximumOdds: selected.maximumOdds,
    reason: `Bet approved via ${selected.method} (EV +${(selected.expectedEv * 100).toFixed(2)}%).`,
    stopReason: null,
    targetBalance: preLimit.targetBalance,
    edge,
  };
}

module.exports = {
  PLAYERS,
  EXACT_WIN,
  normalizeCommissionFee,
  netBackOdds,
  backEv,
  layEv,
  wilsonBounds,
  evaluateHistoryEdge,
  evaluateBankrollLimits,
  decideAutoBet,
};
