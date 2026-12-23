import { runBars, BarsState } from './vendor/makefun-bars.ts';

// ============================================================
// Types
// ============================================================

interface PositionMeta {
  entrySeq: number;
  entryPrice: number;    // raw fill price as number
  peakPrice: number;
  probe: boolean;
}

interface PendingEntryMeta {
  sleeve: 'washout' | 'rebound' | 'trend' | 'probe';
  probe: boolean;
}

// ============================================================
// Global state
// ============================================================

const closes = new Map<string, number[]>();
const positionMeta = new Map<string, PositionMeta>();
const pendingSymbols = new Set<string>();
const pendingEntryMeta = new Map<string, PendingEntryMeta>();
let filledCount = 0;
let lastProbeSeq = -1000;
let probeCount = 0;

// ============================================================
// Helpers
// ============================================================

function ret(symbol: string, n: number): number | null {
  const arr = closes.get(symbol);
  if (!arr || arr.length <= n) return null;
  const last = arr[arr.length - 1];
  const prev = arr[arr.length - 1 - n];
  return last / prev - 1;
}

function rsi7(symbol: string): number | null {
  const arr = closes.get(symbol);
  if (!arr || arr.length < 8) return null;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= 7; i++) {
    const change = arr[arr.length - i] / arr[arr.length - i - 1] - 1;
    if (change >= 0) avgGain += change;
    else avgLoss -= change;
  }
  avgGain /= 7;
  avgLoss /= 7;
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  return 100 * avgGain / (avgGain + avgLoss);
}

function breadth(state: BarsState): number {
  let count = 0;
  for (const sym of state.symbols.keys()) {
    const r = ret(sym, 12);
    if (r !== null && r > 0) count++;
  }
  return count;
}

function canOpenPosition(state: BarsState): boolean {
  return state.positions.size + pendingSymbols.size < state.hello.caps.max_open_positions;
}

// ============================================================
// Bot implementation
// ============================================================

await runBars({
  onBatch(state, batch) {
    // 1. Record closes from batch.bars
    for (const bar of batch.bars) {
      let arr = closes.get(bar.symbol);
      if (!arr) {
        arr = [];
        closes.set(bar.symbol, arr);
      }
      arr.push(Number(BigInt(bar.c)));
    }

    // 2. Process fills
    for (const fill of batch.fills) {
      if (fill.status === 'filled') {
        if (fill.side === 'buy') {
          const meta = pendingEntryMeta.get(fill.symbol);
          positionMeta.set(fill.symbol, {
            entrySeq: batch.seq,
            entryPrice: Number(BigInt(fill.price)),
            peakPrice: Number(BigInt(fill.price)),
            probe: meta?.probe ?? false,
          });
          if (meta?.probe) probeCount++;
          filledCount++;
        } else if (fill.side === 'sell') {
          positionMeta.delete(fill.symbol);
          filledCount++;
        }
        pendingSymbols.delete(fill.symbol);
        pendingEntryMeta.delete(fill.symbol);
      } else if (fill.status === 'rejected') {
        pendingSymbols.delete(fill.symbol);
        pendingEntryMeta.delete(fill.symbol);
      }
    }

    // 3. Warmup guard
    if (state.warmingUp) {
      return [];
    }

    const orders: OrderInput[] = [];

    // ============================================================
    // EXITS first
    // ============================================================
    for (const [symbol, pos] of state.positions) {
      if (pendingSymbols.has(symbol)) continue;
      const meta = positionMeta.get(symbol);
      if (!meta) continue;
      const bar = state.latest.get(symbol);
      if (!bar) continue;
      const close = Number(BigInt(bar.c));
      const pnl = close / meta.entryPrice - 1;
      if (close > meta.peakPrice) meta.peakPrice = close;

      let shouldSell = false;
      const isProbe = meta.probe;

      // TP / SL
      if (isProbe) {
        if (pnl >= 0.02 || pnl <= -0.02) shouldSell = true;
      } else {
        if (pnl >= 0.05 || pnl <= -0.05) shouldSell = true;
      }
      // RSI exit
      const rsi = rsi7(symbol);
      if (rsi !== null && rsi >= 76) shouldSell = true;
      // Trailing stop
      const fromPeak = meta.peakPrice / meta.entryPrice - 1;
      if (fromPeak >= 0.03 && close <= meta.peakPrice * 0.982) shouldSell = true;
      // Stale
      if (batch.seq - meta.entrySeq >= 30) shouldSell = true;

      if (shouldSell) {
        const qty = pos.qty;
        if (qty > 0n) {
          orders.push({
            side: 'sell',
            symbol,
            qty,
            max_slippage_bps: 300,
          });
          pendingSymbols.add(symbol);
        }
      }
    }

    // ============================================================
    // ENTRIES
    // ============================================================
    const held = new Set(state.positions.keys());
    const maxBuysPerBatch = 3;
    const maxOpenPlusPending = state.hello.caps.max_open_positions;
    let buysThisBatch = 0;
    let regularEntrySent = false;

    // Helper to compute buy notional
    function computeNotional(equity: bigint, sizeBps: number, weightRoom: bigint, cash: bigint): bigint {
      // size fraction as basis points of equity
      const equityPart = (equity * BigInt(sizeBps)) / 10000n;
      const weightPart = (weightRoom * 99n) / 100n;
      const cashPart = (cash * 98n) / 100n;
      let notional = equityPart;
      if (weightPart < notional) notional = weightPart;
      if (cashPart < notional) notional = cashPart;
      // Also clamp to max weight bps directly
      const maxWeight = (state.equity * BigInt(state.hello.caps.max_weight_bps)) / 10000n;
      if (maxWeight < notional) notional = maxWeight;
      return notional;
    }

    // Build candidates for each sleeve
    type Candidate = { symbol: string; ret24: number; ret12: number; ret6: number; ret3: number; rsi: number };
    const washoutCandidates: Candidate[] = [];
    const reboundCandidates: Candidate[] = [];
    const trendCandidates: Candidate[] = [];

    const br = breadth(state);

    for (const sym of state.symbols.keys()) {
      if (held.has(sym) || pendingSymbols.has(sym)) continue;
      const r24 = ret(sym, 24);
      const r12 = ret(sym, 12);
      const r6 = ret(sym, 6);
      const r3 = ret(sym, 3);
      const rsi = rsi7(sym);
      if (r24 === null || r12 === null || r6 === null || r3 === null || rsi === null) continue;

      // Deep-washout sleeve
      if (r24 <= -0.05 && rsi <= 48) {
        washoutCandidates.push({ symbol: sym, ret24: r24, ret12: r12, ret6: r6, ret3: r3, rsi });
      }
      // Rebound sleeve
      else if (r24 <= -0.07 && r3 > 0 && rsi >= 40 && rsi <= 62) {
        reboundCandidates.push({ symbol: sym, ret24: r24, ret12: r12, ret6: r6, ret3: r3, rsi });
      }
      // Trend sleeve
      else if (br >= 4 && r12 >= 0.025 && r6 > 0 && rsi >= 55 && rsi <= 70) {
        trendCandidates.push({ symbol: sym, ret24: r24, ret12: r12, ret6: r6, ret3: r3, rsi });
      }
    }

    // Sort: washout by ret24 asc, rebound by ret24 asc, trend by ret12 desc
    washoutCandidates.sort((a, b) => a.ret24 - b.ret24);
    reboundCandidates.sort((a, b) => a.ret24 - b.ret24);
    trendCandidates.sort((a, b) => b.ret12 - a.ret12);

    // Priority: washout, then rebound, then trend
    const allCandidates: Candidate[] = [
      ...washoutCandidates,
      ...reboundCandidates,
      ...trendCandidates,
    ];

    for (const c of allCandidates) {
      if (buysThisBatch >= maxBuysPerBatch) break;
      if (!canOpenPosition(state)) break;

      let sleeve: 'washout' | 'rebound' | 'trend';
      if (washoutCandidates.some(w => w.symbol === c.symbol)) sleeve = 'washout';
      else if (reboundCandidates.some(w => w.symbol === c.symbol)) sleeve = 'rebound';
      else sleeve = 'trend';

      const sizeBps = sleeve === 'washout' ? 2400 : sleeve === 'rebound' ? 2200 : 1800;
      const weightRoom = state.weightRoom(c.symbol);
      const notional = computeNotional(state.equity, sizeBps, weightRoom, state.cash);

      if (notional < 2_000_000n) continue; // 2 USDC min

      orders.push({
        side: 'buy',
        symbol: c.symbol,
        notional_quote_units: notional,
        max_slippage_bps: 300,
      });
      pendingSymbols.add(c.symbol);
      pendingEntryMeta.set(c.symbol, { sleeve, probe: false });
      buysThisBatch++;
      regularEntrySent = true;
    }

    // ============================================================
    // Guardrail probe
    // ============================================================
    const scoredSeq = batch.seq - state.warmupBars;
    const hasProbeOpenOrPending = Array.from(positionMeta.values()).some(m => m.probe) ||
                                   Array.from(pendingEntryMeta.values()).some(m => m.probe);

    if (scoredSeq >= 36 && filledCount < 8 && !hasProbeOpenOrPending &&
        batch.seq - lastProbeSeq >= 4 && !regularEntrySent && probeCount < 6) {
      // Find symbol with highest ret6 among not held/pending
      let bestSym: string | null = null;
      let bestRet6 = -Infinity;
      for (const sym of state.symbols.keys()) {
        if (held.has(sym) || pendingSymbols.has(sym)) continue;
        const r6 = ret(sym, 6);
        if (r6 !== null) {
          if (r6 > bestRet6 || (r6 === bestRet6 && sym < (bestSym ?? '~'))) {
            bestRet6 = r6;
            bestSym = sym;
          }
        }
      }
      // If none has ret6, use SOL if present and not held/pending
      if (bestSym === null && state.symbols.has('SOL') && !held.has('SOL') && !pendingSymbols.has('SOL')) {
        bestSym = 'SOL';
      }
      if (bestSym && canOpenPosition(state)) {
        const weightRoom = state.weightRoom(bestSym);
        const notional = computeNotional(state.equity, 500, weightRoom, state.cash); // 5% = 500 bps
        if (notional >= 2_000_000n) {
          orders.push({
            side: 'buy',
            symbol: bestSym,
            notional_quote_units: notional,
            max_slippage_bps: 300,
          });
          pendingSymbols.add(bestSym);
          pendingEntryMeta.set(bestSym, { sleeve: 'probe', probe: true });
          lastProbeSeq = batch.seq;
          probeCount++;
        }
      }
    }

    return orders;
  },
});