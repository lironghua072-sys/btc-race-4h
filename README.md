[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/lironghua072-sys/btc-race-4h/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/lironghua072-sys/btc-race-4h/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

# Drift Rider — a cbBTC 1-minute scalp bot

Entry for the make.fun competition **BTC scalp race on 1-minute bars**
(`btc-race-4h-20261201-1000`): race a trading bot live for 4 hours on
Coinbase Wrapped BTC (cbBTC) 1-minute bars, $1,000 paper money, ranked by
net P&L, top 50 split $100.

## The idea

The frozen 24h dev window shows **no exploitable short-term signal**. Every
momentum / mean-reversion rule I backtested loses money to fees and whipsaw:

| strategy | dev P&L |
| --- | --- |
| EMA cross (5,15) / (8,21) / (12,26) | −$129 / −$74 / −$69 |
| Bollinger (20, 2σ) | −$79 to −$180 |
| RSI (14, 30/70) | −$128 |
| breakout (30-bar high / 15-bar low) | −$52 |
| dip-buy + take-profit / stop-loss | −$108 to −$320 |

Per-bar log returns are mean +0.20 bps, std 7.48 bps; conditional next-bar
means after big moves, streaks, RSI extremes, depth and time-of-day are all
≈ 0. The only reliable edge is the **small upward drift (+0.20 bps/bar,
+2.9% over the window)**. So the bot is long from the start, stays long, and
manufactures the trades the race guardrail requires by rotating a small
slice in and out on a fixed clock. A wide trailing stop is the only exit,
and only for a genuine crash.

## How it works (`main.ts`)

- **Enter early:** from bar 3, buy $1,000 in $200 slices over 5 bars
  (slicing cuts entry impact vs one $1,000 buy). No trend signal — waiting
  for one sacrifices drift.
- **Stay long.** No exits except the crash stop.
- **Crash stop:** if the close falls 6% below the trailing 240-bar high,
  slice out in $200 slices. Re-enter only after a 30-bar cooldown AND only
  if the close has climbed back above the exit's volume-weighted average
  price — never re-enter below the exit price into a falling knife.
- **Trade-count engine:** while long, every 16 bars sell a $110 slice and
  rebuy it the next bar (a "rotation pair" = 2 trades); while flat, every
  16 bars buy $110 then sell it the next bar. The $110 size (not $100) keeps
  a sell valid if the next open gaps down a little — at $100 exactly, 26
  fills were rejected in backtest; at $110, zero.
- **Fill-driven, not clock-driven:** a rotation's second leg is only sent
  if the first leg actually filled (checked in the next batch's fills); a
  rejection drops the pair cleanly instead of leaving the bot
  under-invested. Every decision reads the account the harness just sent,
  never an assumed fill.
- **Deterministic, integer-only:** no clock, no randomness, no environment;
  all arithmetic is `bigint`. Two runs on the same data produce identical
  orders. `max_slippage_bps` is 500 (5%) on every order.

## Backtest (frozen 24h dev window, exact fill model)

Next-open fill, 4 bps fee, 2 bps slippage, constant-product impact vs open
depth:

| metric | dev window |
| --- | --- |
| net P&L | **+$8.51** |
| trades | 172 |
| max drawdown | 3.40% |
| worst rolling 240-bar window | **27 trades** (guardrail: 20) |
| rejected fills | 0 |

Each standalone 4h slice as its own window: P&L −$6.66 to +$10.70,
30 trades each, max drawdown ≤ 1.56%.

Reversed dev data (a steady −2.9% downtrend) loses −$41.59: a long-only bot
cannot dodge a slow decline, and the trend is undetectable inside a 240-bar
window, so the design accepts that risk rather than whipsawing.

## Files

- `main.ts` — the bot (hand-written, erasable TypeScript, stdlib only).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` wire shim,
  copied byte-for-byte (excluded from authorship counts).

## Run

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

## License

MIT — see `LICENSE`.
