[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/Alim-14-code/u-bryanphan-solana-1h-bar-paper-fa2d5333-r1/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/Alim-14-code/u-bryanphan-solana-1h-bar-paper-fa2d5333-r1/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)

# u-bryanphan-solana-1h-bar-paper-fa2d5333-r1

Deterministic paper-trading bot for the 1-hour bar Solana competition. Cash-default strategy with three entry sleeves (deep-washout, rebound, trend) and disciplined exits (TP/SL, RSI, trailing stop, stale timeout). Guardrail probes ensure minimum trade count.

## Strategy

- **Deep-washout sleeve**: 24h return ≤ -5% and RSI₇ ≤ 48 → buy 24% equity (deepest washout first)
- **Rebound sleeve**: 24h return ≤ -7%, 3h return > 0, RSI₇ ∈ [40, 62] → buy 22% equity
- **Trend sleeve**: breadth ≥ 4, 12h return ≥ 2.5%, 6h return > 0, RSI₇ ∈ [55, 70] → buy 18% equity
- Priority: washout > rebound > trend; a symbol qualifies for only its highest-priority sleeve
- Max 3 buys per batch, max 5 open+pending positions, per-symbol weight cap 25%
- **Exits** (full position): TP 5%/SL -5% (probe: ±2%), RSI ≥ 76, trailing stop (3% peak then 1.8% pullback), stale ≥ 30 bars
- **Guardrail probe**: after bar 36 if < 8 fills, buy 5% equity of best ret6 symbol (max 6 probes, 4-bar cooldown)

## Run

```bash
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout.