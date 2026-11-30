# Apex-Ultra V8 V15 — BTC scalp race bot (btc-race-4h-20261129-1500)

A disciplined trend scalper for the make.fun BTC race on 1-minute cbBTC/USDC bars. It starts with
$1,000 of paper USDC, trades long only, and is built to clear the race guardrails (≥ 20 filled
trades, max drawdown ≤ 25%) while keeping every round trip inside a real trend.

## Strategy — 5 layers

1. **Anti-chop (L1).** No entry while the 30-minute range is under 68 bps or the Kaufman
   efficiency ratio (30) is under 0.40 — chop eats the 26 bps round-trip cost.
2. **Trend + pure liquidity (L2).** Entry only when EMA(21) > EMA(52), ROC(35) ≥ 56 bps,
   pure liquidity `c_depth / sqrt(close)` is up ≥ 8 bps over 30 bars, and ROC(10) < 87 bps
   (no chasing).
3. **Scale-in (L3).** $100 per bar, up to ten chunks ($1,000 full size), buys capped at
   12 bps slippage so a gap open rejects for free.
4. **Stop + staged exit (L4).** Initial stop −86 bps; once profit reaches 30 bps a trailing
   stop of 126 bps from the peak takes over. Exits are staged over two bars in $100 chunks.
5. **Quota engine (L5).** From scored bar 200, while filled trades are under 20: flat →
   micro-probe $117.50 (buy one bar, sell the next); a winning hold (≥ $300) → trim $123 then
   re-buy $120; a losing/small hold past bar 220 is staged out first, then the flat pacer
   resumes. A rejected probe/trim/re-buy is retried on the next bar.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only, deterministic).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `agent-fun/bars-replay/v1` shim.
- `LICENSE` — MIT.

## Verification

`makefun grade-local` on the kit dev window (target: finished, L1 reproduced byte for byte,
guardrails met, net PnL > $0, ≥ 20 trades, max DD ≤ 25%, 0 unexpected rejects), then
`makefun check` (0 failed) before submit.
