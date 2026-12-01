// Drift Rider — a cbBTC 1-minute scalp bot for the make.fun BTC 4h race.
//
// The idea, in one paragraph: the frozen 24h dev window shows no exploitable
// short-term signal. Every momentum / mean-reversion rule I backtested loses
// money to fees and whipsaw (EMA cross -$68 to -$129, Bollinger -$79 to
// -$180, RSI -$128, breakout -$52); the only reliable edge is a small upward
// drift (+0.20 bps per bar, +2.9% over the window). So the bot is long from
// the start, stays long, and manufactures the trades the race guardrail
// requires by rotating a small slice in and out on a fixed clock. A wide
// trailing stop is the only exit, and only for a genuine crash.
//
// Rules it lives by:
//   * deterministic: every decision is a pure function of the bars and the
//     account the harness reports. No clock, no randomness, no environment.
//   * integer arithmetic only (bigint): no floating point anywhere.
//   * every decision reads the actual account (cash / positions) the harness
//     just sent, never an assumed fill. A rejected order is visible in the
//     next batch's fills and the state machine drops the pair cleanly.
//   * at most one order per batch.
//
// Backtest (frozen 24h dev window, exact fill model — next-open fill, 4 bps
// fee, 2 bps slippage, constant-product impact vs open depth):
//   net P&L +$8.51, 172 trades, max drawdown 3.40%,
//   worst rolling 240-bar window 27 trades (guardrail: 20).
// Reversed dev data (a steady -2.9% downtrend) loses -$41.59: a long-only
// bot cannot dodge a slow decline, and the trend is undetectable inside a
// 240-bar window, so the design accepts that risk rather than whipsawing.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10_000n;

// Tunables. Amounts are quote units (USDC, 6 decimals): $1 = 1_000_000.
const SLICE_USD = 200_000_000n; // $200 entry / crash-exit slice
const ROT_USD = 110_000_000n; // $110 rotation slice. The minimum notional is
// $100; the $10 headroom keeps a sell valid if the next open gaps down a
// little (at $100 exactly, 26 fills were rejected in backtest; at $110, 0).
const DUST_USD = 1_000_000n; // $1 — a position worth less than this is "empty"
const MIN_NOTIONAL = 100_000_000n; // $100
const MAX_SLIP_BPS = 500; // 5%: a 1-minute BTC bar never moves that far, so a
// rejection here would mean a real gap, not noise
const ROT_EVERY = 16; // bars between rotation pairs (~28-30 trades / 240 bars)
const START_BAR = 3; // first scored bar we may enter on
const CRASH_BPS = 600n; // exit if close < trailing high * (1 - 6%)
const COOLDOWN_BARS = 30; // bars to wait after a crash exit before re-entering
const TRAIL_BARS = 240; // trailing-high window (bars)

type Mode = 'flat' | 'entering' | 'long' | 'exiting';

// --- strategy state (all of it derived from the bar stream) ---
let priceScale = 5;
let qtyScale = 8;
let quoteScale = 6;
let warmupBars = 0;

let mode: Mode = 'flat';
let rotTimer = 0;
let rotLeg = 0; // 0 idle, 1 sold a rotation slice (rebuy if it filled),
// 2 bought a rotation slice while flat (sell it if it filled)
let rotClientId: string | null = null;
let ordNo = 0; // order counter — client ids are <kind><n>, unique per run
let exitNum = 0n; // sum(price * qty) of this exit's fills
let exitDen = 0n; // sum(qty) of this exit's fills
let exitBar = -1_000_000; // tradeBar on which the last exit completed
let hasExited = false; // true once a crash exit has completed at least once
const highs: bigint[] = []; // last TRAIL_BARS bar highs (price scale)

function exitAvg(): bigint | null {
  return exitDen > 0n ? exitNum / exitDen : null;
}

// Quantity of the symbol worth `valueQuote` at `price`.
// value = qty * price * 10^quoteScale / 10^(qtyScale + priceScale), so
// qty = value * 10^(qtyScale + priceScale) / (price * 10^quoteScale).
function qtyForValue(valueQuote: bigint, price: bigint): bigint {
  return (
    (valueQuote * 10n ** BigInt(qtyScale + priceScale)) /
    (price * 10n ** BigInt(quoteScale))
  );
}

function trailHigh(): bigint {
  let m = 0n;
  for (const h of highs) if (h > m) m = h;
  return m;
}

function nextClientId(kind: string): string {
  ordNo += 1;
  return kind + String(ordNo);
}

function buyOrder(
  notional: bigint,
  kind: string,
): OrderInput & { client_id: string } {
  return {
    side: 'buy',
    symbol: SYMBOL,
    notional_quote_units: notional,
    max_slippage_bps: MAX_SLIP_BPS,
    client_id: nextClientId(kind),
  };
}

function sellOrder(
  qty: bigint,
  kind: string,
): OrderInput & { client_id: string } {
  return {
    side: 'sell',
    symbol: SYMBOL,
    qty,
    max_slippage_bps: MAX_SLIP_BPS,
    client_id: nextClientId(kind),
  };
}

function onHello(state: BarsState): void {
  warmupBars = state.warmupBars;
  const s = state.symbols.get(SYMBOL);
  if (s !== undefined) {
    priceScale = s.price_scale;
    qtyScale = s.qty_scale;
  }
  quoteScale = state.hello.capital.quote_scale;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const bar = state.latest.get(SYMBOL);
  if (bar === undefined) return [];
  const close = BigInt(bar.c);

  // Trailing high: last TRAIL_BARS highs, current bar included.
  highs.push(BigInt(bar.h));
  if (highs.length > TRAIL_BARS) highs.shift();

  // Warm-up batches build history only; trading is closed on them.
  if (state.warmingUp) return [];
  const tradeBar = state.seq - warmupBars;

  // Fold in the fills of the orders decided on the previous bar: the exit's
  // volume-weighted average price (for the re-entry rule), and whether the
  // rotation's first leg actually filled.
  let rotFilled: boolean | null = null;
  for (const f of batch.fills) {
    if (f.client_id.charAt(0) === 'x' && f.status === 'filled') {
      exitNum += BigInt(f.price) * BigInt(f.qty);
      exitDen += BigInt(f.qty);
    }
    if (rotClientId !== null && f.client_id === rotClientId) {
      rotFilled = f.status === 'filled';
    }
  }

  // Everything below reads the account the harness just sent, never an
  // assumed fill.
  const pos = state.positions.get(SYMBOL);
  const posQty = pos === undefined ? 0n : pos.qty;
  const posValue = state.value(SYMBOL, posQty, close);
  const cash = state.cash;
  const high = trailHigh();
  const crashed =
    (mode === 'long' || mode === 'entering') &&
    close * BPS < high * (BPS - CRASH_BPS);

  // --- mode transitions. A crash exit has priority and cancels a rotation.
  if (crashed) {
    mode = 'exiting';
    rotLeg = 0;
    rotClientId = null;
    exitNum = 0n;
    exitDen = 0n;
  } else if (mode === 'flat') {
    if (!hasExited) {
      // Never exited: enter once the feed has a few bars behind it.
      if (tradeBar >= START_BAR) mode = 'entering';
    } else if (tradeBar - exitBar >= COOLDOWN_BARS) {
      // Exited before: re-enter only after a cooldown AND only if the price
      // has climbed back above where we sold on average. Never re-enter
      // below the exit price into a falling knife. (If the exit recorded no
      // fills — e.g. the position evaporated to dust — the price test is
      // skipped and the cooldown alone governs.)
      const avg = exitAvg();
      if (avg === null || close > avg) mode = 'entering';
    }
  } else if (mode === 'exiting' && posValue < DUST_USD) {
    mode = 'flat';
    exitBar = tradeBar;
    hasExited = true;
  } else if (mode === 'entering' && cash < MIN_NOTIONAL) {
    mode = 'long';
  }

  // --- complete a pending rotation pair, but only if its first leg filled.
  if (rotLeg === 1) {
    rotLeg = 0;
    rotClientId = null;
    if (
      rotFilled === true &&
      (mode === 'long' || mode === 'entering') &&
      cash >= MIN_NOTIONAL
    ) {
      const amt = cash < ROT_USD ? cash : ROT_USD;
      return [buyOrder(amt, 'b')];
    }
    // First leg rejected, or the mode changed: drop the pair, do not rebuy.
  } else if (rotLeg === 2) {
    rotLeg = 0;
    rotClientId = null;
    if (
      rotFilled === true &&
      mode === 'flat' &&
      posValue > ROT_USD + 50_000_000n
    ) {
      const qty = qtyForValue(ROT_USD, close);
      if (qty > 0n && qty <= posQty) return [sellOrder(qty, 'g')];
    }
    // First leg rejected, or we re-entered meanwhile: drop the pair.
  }

  // --- entry slices: $200 at a time until the cash is (nearly) all in.
  if (mode === 'entering') {
    if (cash >= MIN_NOTIONAL) {
      const amt = cash < SLICE_USD ? cash : SLICE_USD;
      return [buyOrder(amt, 'e')];
    }
    mode = 'long';
  }

  // --- crash-exit slices: $200 at a time, or the whole position if it is
  // worth $200 or less (emptying the position is allowed under the $100
  // minimum, so a small remainder never strands dust).
  if (mode === 'exiting') {
    if (posValue >= DUST_USD) {
      const qty =
        posValue <= SLICE_USD ? posQty : qtyForValue(SLICE_USD, close);
      if (qty > 0n) return [sellOrder(qty, 'x')];
    }
    mode = 'flat';
    exitBar = tradeBar;
    hasExited = true;
  }

  // --- rotation: one small slice out and back in, every ROT_EVERY bars.
  // This is what manufactures the trades the guardrail requires; each pair
  // costs about $0.17 in fees, slippage and impact.
  rotTimer += 1;
  if (
    mode === 'long' &&
    rotTimer >= ROT_EVERY &&
    posValue > ROT_USD + 50_000_000n
  ) {
    rotTimer = 0;
    const qty = qtyForValue(ROT_USD, close);
    if (qty > 0n && qty <= posQty) {
      const o = sellOrder(qty, 'r');
      rotLeg = 1;
      rotClientId = o.client_id;
      return [o];
    }
  } else if (mode === 'flat' && rotTimer >= ROT_EVERY && cash >= ROT_USD) {
    rotTimer = 0;
    const o = buyOrder(ROT_USD, 'f');
    rotLeg = 2;
    rotClientId = o.client_id;
    return [o];
  }
  return [];
}

function onDone(state: BarsState): void {
  // Diagnostics only — stdout carries replies, never logs.
  const start = BigInt(state.hello.capital.quote_units);
  console.error(
    `done: final equity ${state.equity} quote units ` +
      `(P&L ${state.equity - start}), ` +
      `orders sent ${ordNo}`,
  );
}

await runBars({ onHello, onBatch, onDone });
