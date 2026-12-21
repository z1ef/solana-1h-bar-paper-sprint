// Solana 1H Bar Paper Sprint bot (bars-replay/v1).
//
// Strategy: three long-only sleeves over the 7-symbol hourly universe, all
// sharing one exit engine and one drawdown brake. The final window is only
// 72 hours and may start with no warm-up, so every signal is computed from
// whatever history has actually arrived and position sizes are tranched.
//
//   1. Washout reversal (main sleeve). After a deep 48h drawdown
//      (close more than 5% below the trailing 48h high, with the 24h return
//      below -3.5% when 24 bars exist), a broad 3h thrust (at least 3
//      symbols up more than 0.8% over 3h) with the symbol's own 3h return
//      clearing a volatility-scaled bar is bought. Size shrinks as the 3h
//      move gets more vertical (extension scaling), so a capitulation spike
//      is never chased at full size. Winners are pyramided once they make a
//      new 12h high in profit.
//   2. Steady-uptrend sleeve. Only when the market itself trends (SOL 12h
//      return above 2%, 24h above 1%, price above its 12h EMA) does the bot
//      buy pullbacks (price above the 24h EMA, at or below the 6h EMA) in
//      symbols with a 12h return above 1.5%, at reduced size.
//   3. Probe sleeve. If 36 tradable bars pass with fewer than 4 filled
//      trades, small positions in the strongest short-term names keep the
//      entry above the contest's minimum-trades guardrail.
//
// Exits (checked every bar, minimum hold 2 bars): a volatility-scaled
// trailing stop from the peak close since entry, a hard stop 5.5% below
// entry cost, a momentum exit when the 6h return falls below -2.2%, and a
// 72-bar maximum hold. A drawdown brake cuts gross exposure to 55% beyond
// 3% equity drawdown and to 25% beyond 6%.
//
// Sizing: inverse-volatility weights capped at 24% of equity per symbol
// (under the 25% contest cap), gross exposure capped at 92% before the
// brake. Everything is deterministic: no clock, no environment, no random.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- parameters

const PARAMS = {
  // washout reversal
  ddWash: -0.05, // close vs trailing-48h high
  ddMinBars: 14, // bars of history before a washout can fire
  washR24: -0.035, // 24h return must be below this when available
  washR6Min: -0.01, // 6h return must be above this (not still in freefall)
  thrustR3: 0.012, // minimum 3h log return for a thrust
  thrustVol: 1.0, // thrust must also clear thrustVol * capped vol * sqrt(3)
  volCap: 0.012, // volatility cap inside the thrust bar (crash vol is inflated)
  breadthMin: 3, // symbols with 3h return above breadthR3
  breadthR3: 0.008,
  washTranche: 0.8, // base fraction of target weight on first entry
  extRef: 0.02, // extension scaling: size *= min(1, extRef / r3)
  // pyramiding
  pyrMinHold: 4, // bars held before an add is allowed
  pyrProfit: 0.005, // position must be at least this far in profit
  pyrR6: 0.008, // 6h return needed for an add
  pyrMaxAdds: 2,
  pyrSize: 0.1, // add size as a fraction of equity
  // exits
  trailMin: 0.04, // trailing stop floor
  trailVol: 3.6, // trailing stop = max(trailMin, trailVol * vol)
  hardStop: 0.055, // exit below entry cost by this fraction
  momExitR6: -0.022, // exit when the 6h return falls below this
  maxHold: 72, // bars
  minHold: 2, // bars before any exit can fire
  cooldown: 6, // bars before re-entering a symbol that was stopped out
  // sizing and brake
  gross: 0.92, // gross exposure cap before the drawdown brake
  maxPos: 5,
  weightCap: 0.24, // per-symbol weight cap (contest cap is 0.25)
  minTicketUsd: 50,
  dd1: 0.03,
  dd1Mult: 0.55,
  dd2: 0.06,
  dd2Mult: 0.25,
  // steady-uptrend sleeve
  trendSolR12: 0.02,
  trendSolR24: 0.01,
  trendR12: 0.015,
  trendFrac: 0.4,
  trendEvery: 3, // bars between trend-sleeve checks
  // probe sleeve
  probeAfter: 36, // tradable bars before probes may fire
  probeMinTrades: 4, // filled trades below which probes fire
  probeAfter2: 48, // second probe wave: tradable bars
  probeMinTrades2: 6, // second wave fires below this many filled trades
  probeEvery: 12, // bars between probe checks
  probeFrac: 0.25,
  // misc
  minHist: 8, // bars before any entry
  maxSlippageBps: 10_000, // fills are model-priced; never reject on the bound
} as const;

const MICRO = 1_000_000; // USDC micro-units per USDC

// ------------------------------------------------------------------- helpers

/** Log return of `closes` over the last `h` bars ending at index `k`, or null. */
function logRet(closes: readonly number[], k: number, h: number): number | null {
  if (k - h < 0) return null;
  const a = closes[k];
  const b = closes[k - h];
  if (!(a > 0) || !(b > 0)) return null;
  return Math.log(a / b);
}

/** Standard deviation of 1-bar log returns over the last up-to-36 bars. */
function volatility(closes: readonly number[], k: number): number {
  const from = Math.max(1, k - 35);
  const rets: number[] = [];
  for (let i = from; i <= k; i++) {
    const r = logRet(closes, i, 1);
    if (r !== null) rets.push(r);
  }
  if (rets.length < 3) return 0.008;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0015);
}

/** Exponential moving average with the given span, seeded at the first close. */
function ema(closes: readonly number[], k: number, span: number): number {
  const alpha = 2 / (span + 1);
  let e = closes[0];
  for (let i = 1; i <= k; i++) e = alpha * closes[i] + (1 - alpha) * e;
  return e;
}

/** Highest close over closes[from..k]. */
function maxClose(closes: readonly number[], from: number, k: number): number {
  let m = closes[from];
  for (let i = from + 1; i <= k; i++) if (closes[i] > m) m = closes[i];
  return m;
}

/** Target weight for a symbol: inverse-volatility, capped. */
function targetWeight(vol: number, grossCap: number): number {
  const w = (grossCap / PARAMS.maxPos) * Math.sqrt(0.008 / Math.max(vol, 0.004));
  return Math.min(PARAMS.weightCap, w);
}

// --------------------------------------------------------------------- state

const closesBySymbol = new Map<string, number[]>();
const peakSinceEntry = new Map<string, number>();
const entrySeq = new Map<string, number>();
const addCount = new Map<string, number>();
const coolUntil = new Map<string, number>();
let peakEquityUsd = 0;
let filledTrades = 0;
let lastTrendSeq = -1_000_000;
let lastProbeSeq = -1_000_000;

// ---------------------------------------------------------------------- main

await runBars({
  onBatch(state: BarsState, batch) {
    // Record closes (warm-up bars included: they are history to trade on).
    for (const { symbol, price_scale } of state.hello.symbols) {
      const raw = state.close(symbol);
      const arr = closesBySymbol.get(symbol) ?? [];
      if (raw !== null) arr.push(Number(raw) / 10 ** price_scale);
      else if (arr.length > 0) arr.push(arr[arr.length - 1]);
      closesBySymbol.set(symbol, arr);
    }
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;

    const seq = batch.seq;
    const equityUsd = Number(state.equity) / MICRO;
    if (equityUsd > peakEquityUsd) peakEquityUsd = equityUsd;
    const drawdown = peakEquityUsd > 0 ? (peakEquityUsd - equityUsd) / peakEquityUsd : 0;

    let grossCap = PARAMS.gross;
    if (drawdown > PARAMS.dd2) grossCap *= PARAMS.dd2Mult;
    else if (drawdown > PARAMS.dd1) grossCap *= PARAMS.dd1Mult;

    const symbols = state.hello.symbols.map((s) => s.symbol);
    const closes = new Map<string, number[]>();
    const vols = new Map<string, number>();
    for (const s of symbols) {
      const c = closesBySymbol.get(s) ?? [];
      closes.set(s, c);
      vols.set(s, c.length > 0 ? volatility(c, c.length - 1) : 0.008);
    }
    const kOf = (s: string) => (closes.get(s)?.length ?? 1) - 1;
    const pxOf = (s: string) => {
      const c = closes.get(s) ?? [];
      return c.length > 0 ? c[c.length - 1] : 0;
    };

    const orders: OrderInput[] = [];
    const sold = new Set<string>();

    // ------------------------------------------------------------- exits
    for (const [symbol, pos] of state.positions) {
      const px = pxOf(symbol);
      if (px > 0) {
        const prev = peakSinceEntry.get(symbol) ?? px;
        peakSinceEntry.set(symbol, Math.max(prev, px));
      }
      const held = seq - (entrySeq.get(symbol) ?? seq);
      if (held < PARAMS.minHold || px <= 0) continue;
      const k = kOf(symbol);
      const trail = Math.max(PARAMS.trailMin, PARAMS.trailVol * (vols.get(symbol) ?? 0.008));
      const peak = peakSinceEntry.get(symbol) ?? px;
      const r6 = logRet(closes.get(symbol) ?? [], k, 6);
      const valueUsd = Number(state.value(symbol, pos.qty)) / MICRO;
      const costUsd = Number(pos.cost) / MICRO;
      const belowHardStop = costUsd > 0 && valueUsd < costUsd * (1 - PARAMS.hardStop);
      if (
        px < peak * (1 - trail) ||
        belowHardStop ||
        (r6 !== null && r6 < PARAMS.momExitR6) ||
        held >= PARAMS.maxHold
      ) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: PARAMS.maxSlippageBps });
        sold.add(symbol);
        coolUntil.set(symbol, seq + PARAMS.cooldown);
        peakSinceEntry.delete(symbol);
        entrySeq.delete(symbol);
        addCount.delete(symbol);
      }
    }

    if (state.warmingUp) return orders;
    const tradableBars = seq - state.warmupBars;
    const barsSeen = Math.max(...symbols.map((s) => closes.get(s)?.length ?? 0));
    if (barsSeen < PARAMS.minHist || equityUsd <= 0) return orders;

    // ------------------------------------------------------------ sizing
    const heldNow: string[] = [];
    let exposureUsd = 0;
    for (const [symbol, pos] of state.positions) {
      if (sold.has(symbol)) continue;
      heldNow.push(symbol);
      exposureUsd += Number(state.value(symbol, pos.qty)) / MICRO;
    }

    const buy = (symbol: string, frac: number): void => {
      if (heldNow.length >= PARAMS.maxPos) return;
      const roomUsd = grossCap * equityUsd - exposureUsd;
      if (roomUsd < PARAMS.minTicketUsd) return;
      const w = targetWeight(vols.get(symbol) ?? 0.008, grossCap);
      let amtUsd = Math.min(frac * w * equityUsd, roomUsd);
      const weightRoomUsd = Number(state.weightRoom(symbol)) / MICRO;
      amtUsd = Math.min(amtUsd, weightRoomUsd);
      if (amtUsd < PARAMS.minTicketUsd) return;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(Math.floor(amtUsd * MICRO)),
        max_slippage_bps: PARAMS.maxSlippageBps,
      });
      heldNow.push(symbol);
      exposureUsd += amtUsd;
      entrySeq.set(symbol, seq);
      peakSinceEntry.set(symbol, pxOf(symbol));
      addCount.set(symbol, 0);
    };

    const r3Of = (s: string) => logRet(closes.get(s) ?? [], kOf(s), 3);
    const breadth = symbols.filter((s) => {
      const r3 = r3Of(s);
      return r3 !== null && r3 > PARAMS.breadthR3;
    }).length;

    // ------------------------------------------- sleeve 1: washout reversal
    if (barsSeen >= PARAMS.ddMinBars + 1 && breadth >= PARAMS.breadthMin) {
      const candidates: { symbol: string; r3: number }[] = [];
      for (const s of symbols) {
        if (heldNow.includes(s) || seq < (coolUntil.get(s) ?? -1)) continue;
        const c = closes.get(s) ?? [];
        const k = kOf(s);
        if (k < PARAMS.ddMinBars) continue;
        const hi = maxClose(c, Math.max(0, k - 47), k);
        const ddFromHigh = hi > 0 ? c[k] / hi - 1 : 0;
        const r3 = r3Of(s);
        const r6 = logRet(c, k, 6);
        const r24 = logRet(c, k, 24);
        const thrustBar = Math.max(
          PARAMS.thrustR3,
          PARAMS.thrustVol * Math.min(vols.get(s) ?? 0.008, PARAMS.volCap) * Math.sqrt(3),
        );
        if (
          ddFromHigh < PARAMS.ddWash &&
          r3 !== null &&
          r3 > thrustBar &&
          r6 !== null &&
          r6 > PARAMS.washR6Min &&
          (r24 === null || r24 < PARAMS.washR24)
        ) {
          candidates.push({ symbol: s, r3 });
        }
      }
      candidates.sort((a, b) => b.r3 - a.r3);
      for (const { symbol, r3 } of candidates) {
        const extScale = Math.min(1, PARAMS.extRef / Math.max(r3, 0.005));
        buy(symbol, PARAMS.washTranche * extScale);
      }
    }

    // ------------------------------------------------- pyramiding of winners
    for (const s of [...heldNow]) {
      if (sold.has(s)) continue;
      if ((addCount.get(s) ?? 0) >= PARAMS.pyrMaxAdds) continue;
      if (seq - (entrySeq.get(s) ?? seq) < PARAMS.pyrMinHold) continue;
      const pos = state.positions.get(s);
      if (!pos) continue;
      const c = closes.get(s) ?? [];
      const k = kOf(s);
      const px = pxOf(s);
      const hi12 = k >= 1 ? maxClose(c, Math.max(0, k - 12), k - 1) : px;
      const r6 = logRet(c, k, 6);
      const valueUsd = Number(state.value(s, pos.qty)) / MICRO;
      const costUsd = Number(pos.cost) / MICRO;
      if (
        px >= hi12 &&
        r6 !== null &&
        r6 > PARAMS.pyrR6 &&
        costUsd > 0 &&
        valueUsd > costUsd * (1 + PARAMS.pyrProfit)
      ) {
        const roomUsd = grossCap * equityUsd - exposureUsd;
        const amtUsd = Math.min(PARAMS.pyrSize * equityUsd, roomUsd, Number(state.weightRoom(s)) / MICRO);
        if (amtUsd >= PARAMS.minTicketUsd) {
          orders.push({
            side: 'buy',
            symbol: s,
            notional_quote_units: BigInt(Math.floor(amtUsd * MICRO)),
            max_slippage_bps: PARAMS.maxSlippageBps,
          });
          exposureUsd += amtUsd;
          addCount.set(s, (addCount.get(s) ?? 0) + 1);
        }
      }
    }

    // ------------------------------------------- sleeve 2: steady uptrend
    if (seq - lastTrendSeq >= PARAMS.trendEvery) {
      const solC = closes.get('SOL') ?? [];
      const solK = kOf('SOL');
      const solR12 = logRet(solC, solK, 12);
      const solR24 = logRet(solC, solK, 24);
      const solPx = pxOf('SOL');
      if (
        solR12 !== null &&
        solR24 !== null &&
        solR12 > PARAMS.trendSolR12 &&
        solR24 > PARAMS.trendSolR24 &&
        solPx > ema(solC, solK, 12)
      ) {
        lastTrendSeq = seq;
        const candidates: { symbol: string; r12: number }[] = [];
        for (const s of symbols) {
          if (heldNow.includes(s) || seq < (coolUntil.get(s) ?? -1)) continue;
          const c = closes.get(s) ?? [];
          const k = kOf(s);
          const px = pxOf(s);
          const r12 = logRet(c, k, 12);
          const r3 = r3Of(s);
          if (
            px > ema(c, k, 24) &&
            px < ema(c, k, 6) * 1.003 &&
            r12 !== null &&
            r12 > PARAMS.trendR12 &&
            r3 !== null &&
            r3 > -0.004
          ) {
            candidates.push({ symbol: s, r12 });
          }
        }
        candidates.sort((a, b) => b.r12 - a.r12);
        for (const { symbol } of candidates.slice(0, 3)) buy(symbol, PARAMS.trendFrac);
      }
    }

    // -------------------------------------------------- sleeve 3: probes
    // Two waves: from 36 tradable bars while filled trades are below 4, and
    // a second wave from 48 bars while they are below 6, so a quiet window
    // still clears the 8-trade guardrail once exits and flattening land.
    const probeDue =
      (tradableBars >= PARAMS.probeAfter && filledTrades < PARAMS.probeMinTrades) ||
      (tradableBars >= PARAMS.probeAfter2 && filledTrades < PARAMS.probeMinTrades2);
    if (probeDue && seq - lastProbeSeq >= PARAMS.probeEvery) {
      lastProbeSeq = seq;
      const candidates: { symbol: string; r12: number }[] = [];
      for (const s of symbols) {
        if (heldNow.includes(s) || seq < (coolUntil.get(s) ?? -1)) continue;
        const c = closes.get(s) ?? [];
        const k = kOf(s);
        const r6 = logRet(c, k, 6);
        const r12 = logRet(c, k, 12);
        if (r6 !== null && r6 > 0.003 && r12 !== null && r12 > 0 && pxOf(s) > ema(c, k, 12)) {
          candidates.push({ symbol: s, r12 });
        }
      }
      candidates.sort((a, b) => b.r12 - a.r12);
      for (const { symbol } of candidates.slice(0, 3)) buy(symbol, PARAMS.probeFrac);
    }

    return orders;
  },
});
