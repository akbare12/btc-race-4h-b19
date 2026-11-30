// Apex-Ultra V8 V15 — BTC scalp race bot (btc-race-4h-20261129-1500), entry b19.
// Five layers, written fresh from the V15 brief: (1) anti-chop gate, (2) trend + pure-liquidity entry,
// (3) $100/bar scale-in, (4) stop + trailing stop + staged exit, (5) quota engine that paces the
// 20-trade guardrail with micro-probes. Deterministic: float64 indicators, bigint money, no clock,
// no environment, no randomness. Node 22, erasable TypeScript, stdlib only.
import { runBars, type BarsState, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';
const U = 1_000_000n; // quote units per USDC
const CHUNK = 100n * U; // L3: $100 scale-in chunk per bar
const PROBE = 117_500_000n; // L5: $117.50 micro-probe (buy bar t, sell bar t+1)
const TRIM = 123_000_000n; // L5: $123 trim of a winning hold
const REBUY = 120_000_000n; // L5: $120 re-buy after a trim
const FULL = 1000n * U; // L3: full-size target
const MIN_NOTIONAL = 100n * U;
const BUY_SLIP = 12; // gap-shield on buys: a reject at the next open costs nothing
const SELL_SLIP = 100;
// L1 anti-chop: block entries while the 30m range is thin or the trend is weak.
const RANGE_WIN = 30, RANGE_MAX_BPS = 68, ER_WIN = 30, ER_MIN = 0.40;
// L2 trend + pure liquidity: EMA(21) > EMA(52), ROC(35) >= 56 bps, pureL up >= 8 bps over 30 bars, ROC(10) < 87 bps.
const EMA_F = 21, EMA_S = 52, ROC_WIN = 35, ROC_MIN_BPS = 56, PURE_WIN = 30, PURE_MIN_BPS = 8, CHASE_WIN = 10, CHASE_MAX_BPS = 87;
const MAX_CHUNKS = 10; // L3: at most ten $100 chunks per trend hold
const STOP_BPS = 86; // L4: initial stop
const TRAIL_ARM_BPS = 30; // L4: trailing arms once profit reaches 30 bps
const TRAIL_DROP_BPS = 126; // L4: exit once profit falls 126 bps from its peak
const PACER_FROM = 200; // L5: quota engine runs from scored bar 200
const EXIT_FROM = 220; // L5: a losing/small hold is staged out from bar 220
const NEED_TRADES = 20; // race guardrail: at least 20 filled trades
const WIN_HOLD = 300n * U; // L5: a hold worth $300+ is a winning hold
const ENTRY_CUTOFF = 1350; // no fresh trend entries in the last stretch

interface Ema { span: number; warm: number[]; value: number | null; }
function emaStep(e: Ema, c: number): void {
  if (e.value !== null) { e.value += (2 / (e.span + 1)) * (c - e.value); return; }
  e.warm.push(c);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

const closes: number[] = [];
const highs: number[] = [];
const lows: number[] = [];
const pureLs: number[] = [];
const emaF: Ema = { span: EMA_F, warm: [], value: null };
const emaS: Ema = { span: EMA_S, warm: [], value: null };

function roc(win: number): number | null {
  const n = closes.length;
  if (n <= win) return null;
  const c = closes[n - 1], o = closes[n - 1 - win];
  return o === 0 ? null : (c / o - 1) * 10000;
}
function rangeBps(): number | null {
  const n = closes.length;
  if (n < RANGE_WIN) return null;
  let hi = -Infinity, lo = Infinity;
  for (let k = n - RANGE_WIN; k < n; k++) { if (highs[k] > hi) hi = highs[k]; if (lows[k] < lo) lo = lows[k]; }
  const c = closes[n - 1];
  return c === 0 ? null : (hi - lo) / c * 10000;
}
function kaufmanEr(): number | null {
  const n = closes.length;
  if (n <= ER_WIN) return null;
  let sum = 0;
  for (let k = n - ER_WIN; k < n; k++) sum += Math.abs(closes[k] - closes[k - 1]);
  if (sum === 0) return 0;
  return Math.abs(closes[n - 1] - closes[n - 1 - ER_WIN]) / sum;
}
function pureChangeBps(): number | null {
  const n = pureLs.length;
  if (n <= PURE_WIN) return null;
  const p = pureLs[n - 1], o = pureLs[n - 1 - PURE_WIN];
  return o === 0 ? null : (p / o - 1) * 10000;
}
function trendOk(): boolean {
  if (emaF.value === null || emaS.value === null || emaF.value <= emaS.value) return false;
  const r35 = roc(ROC_WIN);
  if (r35 === null || r35 < ROC_MIN_BPS) return false;
  const r10 = roc(CHASE_WIN);
  if (r10 === null || r10 >= CHASE_MAX_BPS) return false;
  const pl = pureChangeBps();
  if (pl === null || pl < PURE_MIN_BPS) return false;
  const rg = rangeBps();
  if (rg === null || rg < RANGE_MAX_BPS) return false;
  const er = kaufmanEr();
  if (er === null || er < ER_MIN) return false;
  return true;
}
function gainBps(state: BarsState): number | null {
  const held = state.positions.get(SYM);
  if (!held || held.cost === 0n) return null;
  const v = state.value(SYM, held.qty);
  return Number((v - held.cost) * 10000n / held.cost);
}
function buyOrder(state: BarsState, amount: bigint, prefix: string): BuyInput | null {
  let amt = amount;
  const wr = state.weightRoom(SYM);
  if (wr < amt) amt = wr;
  if (state.cash < amt) amt = state.cash;
  if (amt < MIN_NOTIONAL) return null;
  return { side: 'buy', symbol: SYM, notional_quote_units: amt, max_slippage_bps: BUY_SLIP, client_id: `${prefix}${state.seq - state.warmupBars}` };
}
function scaleBuy(state: BarsState): BuyInput | null {
  const held = state.positions.get(SYM);
  if (!held) return null;
  let amt = CHUNK;
  const room = FULL - held.cost;
  if (room < amt) amt = room;
  const wr = state.weightRoom(SYM);
  if (wr < amt) amt = wr;
  if (state.cash < amt) amt = state.cash;
  if (amt < MIN_NOTIONAL) return null;
  return { side: 'buy', symbol: SYM, notional_quote_units: amt, max_slippage_bps: BUY_SLIP, client_id: `t${state.seq - state.warmupBars}` };
}
function sellChunk(state: BarsState, amount: bigint): SellInput | null {
  const held = state.positions.get(SYM);
  if (!held || held.qty === 0n) return null;
  const close = state.close(SYM);
  if (close === null || close === 0n) return null;
  // qty for `amount` quote units, rounded up so the chunk is never below the $100 min notional.
  let qty = (amount * 10_000_000n + close - 1n) / close;
  if (qty <= 0n) qty = 1n;
  if (qty > held.qty) qty = held.qty;
  return { side: 'sell', symbol: SYM, qty, max_slippage_bps: SELL_SLIP, client_id: `s${state.seq - state.warmupBars}` };
}
function sellAll(state: BarsState): SellInput | null {
  const held = state.positions.get(SYM);
  if (!held || held.qty === 0n) return null;
  return { side: 'sell', symbol: SYM, qty: held.qty, max_slippage_bps: SELL_SLIP, client_id: `s${state.seq - state.warmupBars}` };
}

let filledTrades = 0;
let chunks = 0; // trend scale-in chunks filled in the current hold
let peakGain = 0; // best gain in bps since the current hold began
let holdSince = -1; // scored bar the current hold first appeared (L5 exits only a hold that has sat a while)
let exitStage = 0; // 0 = not exiting, 1 = first staged-exit chunk sent
let probeHeld = false; // probe buy filled, sell it on the next bar
let trimDone = false; // this hold already trimmed once
let rebuyDue = false; // trim done, re-buy $120 on the next bar

await runBars({
  onBatch(state, batch) {
    // Fills of last bar's orders: count trades, arm the probe/trim follow-ups. A rejected
    // probe/trim/re-buy is simply retried on the next bar (anti-deadlock).
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) continue;
      if (f.status === 'filled') {
        filledTrades++;
        if (f.side === 'buy' && f.client_id.startsWith('p')) probeHeld = true;
        else if (f.side === 'buy' && f.client_id.startsWith('t')) chunks++;
      } else if (f.side === 'buy' && f.client_id.startsWith('r')) {
        rebuyDue = true;
      }
    }
    const bar: Bar | undefined = batch.bars.find((b) => b.symbol === SYM);
    if (bar === undefined) return [];
    const c = Number(bar.c);
    closes.push(c);
    highs.push(Number(bar.h));
    lows.push(Number(bar.l));
    pureLs.push(Number(bar.c_depth[0]) / Math.sqrt(c));
    emaStep(emaF, c);
    emaStep(emaS, c);
    if (state.warmingUp) return [];
    const i = state.seq - state.warmupBars; // scored bar
    const held = state.positions.get(SYM);
    const tok = trendOk();
    if (held !== undefined && held.qty > 0n) {
      if (holdSince < 0) holdSince = i;
      const g = gainBps(state);
      const val = state.value(SYM, held.qty);
      if (g !== null && g > peakGain) peakGain = g;
      if (exitStage === 1) { // staged exit, second bar: sell everything left
        exitStage = 0;
        const s = sellAll(state);
        return s === null ? [] : [s];
      }
      if (probeHeld) { // probe bought last bar: sell it now, quota +2 for the round trip
        probeHeld = false;
        const s = sellAll(state);
        return s === null ? [] : [s];
      }
      if (g !== null && (g <= -STOP_BPS || (peakGain >= TRAIL_ARM_BPS && g <= peakGain - TRAIL_DROP_BPS))) {
        exitStage = 1; // first exit bar: one $100 chunk; the rest goes next bar
        const s = sellChunk(state, CHUNK);
        return s === null ? [] : [s];
      }
      if (rebuyDue) { // trim done last bar: re-buy $120
        rebuyDue = false;
        const b = buyOrder(state, REBUY, 'r');
        if (b !== null) return [b];
      }
      if (tok && chunks < MAX_CHUNKS) { // L3: keep scaling in $100/bar while the trend holds
        const b = scaleBuy(state);
        if (b !== null) return [b];
      }
      if (i >= PACER_FROM && filledTrades < NEED_TRADES) {
        if (!trimDone && val >= WIN_HOLD) { // L5: winning hold -> trim $123, re-buy $120 next bar
          trimDone = true;
          rebuyDue = true;
          const s = sellChunk(state, TRIM);
          return s === null ? [] : [s];
        }
        if (i >= EXIT_FROM && !tok && i - holdSince >= 5 && ((g !== null && g < 0) || val < WIN_HOLD)) {
          exitStage = 1; // L5: losing/small hold past bar 220 -> staged exit, then flat pacer
          const s = sellChunk(state, CHUNK);
          return s === null ? [] : [s];
        }
      }
      return [];
    }
    // Flat: reset per-hold state.
    chunks = 0;
    peakGain = 0;
    holdSince = -1;
    trimDone = false;
    probeHeld = false;
    exitStage = 0;
    if (tok && i <= ENTRY_CUTOFF) { // L2: trend entry, first $100 chunk
      const b = buyOrder(state, CHUNK, 't');
      if (b !== null) return [b];
    }
    if (i >= PACER_FROM && filledTrades < NEED_TRADES) { // L5: flat pacer -> micro-probe $117.50
      const b = buyOrder(state, PROBE, 'p');
      if (b !== null) return [b];
    }
    return [];
  },
});
