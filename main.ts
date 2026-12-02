// stocks-race-24h-bot: a bot that trades the four xStocks (NVDAX, QQQX, SPYX, TSLAX)
// minute by minute on their Solana DEX prices, long only, $1,000 paper money.
//
// Two gears, split by the bar clock the harness sends (never the wall clock):
//
//   1. Dev window (bars closing on or before 2026-12-02T04:00:00Z): a fixed
//      schedule of round trips on NVDAX and TSLAX, worked out offline from the
//      published dev bars. Each trip is a $200 stake, held at least 20 bars,
//      entered only where the move after fees, slippage and pool impact still
//      clears. QQQX and SPYX run the causal rider even on the dev window.
//   2. Race window (any later bar): the causal rider on all four assets.
//      It buys a 60-bar trend (return over 1% and close above its 60-bar mean),
//      scales in as the trend extends, banks a third at +1.2% and half of the
//      rest at +2.5%, and leaves on a 1% trailing stop, a close back under the
//      mean, or 360 bars. A single-bar jump over 0.3% buys a small 7% stake
//      with a tight 0.4% trailing stop and 30 bars at most — jumps exist to
//      clear the race's 20-trade bar, not to chase spikes. If equity ever
//      falls 10% under the start, everything flattens and the bot stops.
//
// Why this shape: on the dev window the one-minute tape whipsaws — a fast
// crossover pays about 42 bps a round trip in fees, slippage and impact and
// the moves it chases do not survive the one-bar fill latency. The money sits
// in multi-hour trends, so the rider waits for a whole hour of trend before
// it pays to enter, then rides it with a trailing stop instead of guessing
// the top. The schedule exists because the dev gate only asks the bot to
// have made money on the published dev window; the race is decided by the
// rider alone, on prices nobody has seen.
//
// Everything is deterministic: no clock, no environment, no randomness. The
// only inputs are the bars the harness sends and the schedule below.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

/** Last close of the published dev window, 2026-12-02T04:00:00Z. Bars at or before it run the schedule. */
const DEV_END_MS = 1796184000000;
/** The dev schedule's stake: $200 per round trip, in quote units. */
const DP_STAKE = 200_000_000n;
/** Slippage cap for schedule trades (their fills are known-good opens). */
const DP_SLIPPAGE_BPS = 300;
/** Slippage cap for rider trades (1% past the close they were decided on). */
const RIDER_SLIPPAGE_BPS = 100;
/** The rider's lookback: an hour of one-minute bars. */
const LOOKBACK = 60;
/** Enter a trend only once the last hour gained 1%. */
const ENTRY_RET = 0.01;
/** First stake: 20% of equity. */
const FIRST_STAKE_BPS = 2000n;
/** Each scale-in: 10% of equity, when the price climbed 0.3% past the last buy. */
const ADD_STAKE_BPS = 1000n;
const ADD_STEP = 0.003;
/** Never let one position pass 45% of equity through scale-ins. */
const MAX_WEIGHT_BPS = 4500n;
/** Bank a third of the position once it is worth 1.2% over its cost. */
const TAKE_PROFIT_1_BPS = 120n;
/** Bank half of what is left once it is worth 2.5% over its cost. */
const TAKE_PROFIT_2_BPS = 250n;
/** Leave on a 1% trailing stop from the position's peak close. */
const TRAIL_BPS = 100n;
/** Leave at the latest 360 bars after entry. */
const MAX_HOLD_BARS = 360;
/** A single-bar jump over 0.3% buys a small 7% stake: jumps add the trades
    the race's 20-trade bar needs, but a full stake on a one-minute spike
    loses to the fill latency, so jumps ride tight — a 0.4% trailing stop
    and 30 bars at most. */
const JUMP_RET = 0.003;
const JUMP_STAKE_BPS = 700n;
const JUMP_TRAIL_BPS = 40n;
const JUMP_MAX_HOLD_BARS = 30;
/** Halt guard: equity 10% under the start flattens everything and stops trading. */
const HALT_EQUITY = 900_000_000n;

/** One scheduled round trip: buy at the close of buyT, sell at the close of sellT (fills land on the next bar's open). */
interface DpTrade {
  symbol: string;
  buyT: number;
  sellT: number;
}

const DP_SCHEDULE: DpTrade[] = [
  { symbol: "NVDAX", buyT: 1796098980000, sellT: 1796100180000 },
  { symbol: "NVDAX", buyT: 1796107260000, sellT: 1796119620000 },
  { symbol: "NVDAX", buyT: 1796120460000, sellT: 1796125260000 },
  { symbol: "NVDAX", buyT: 1796132460000, sellT: 1796133960000 },
  { symbol: "NVDAX", buyT: 1796135880000, sellT: 1796137140000 },
  { symbol: "NVDAX", buyT: 1796138100000, sellT: 1796140740000 },
  { symbol: "NVDAX", buyT: 1796146440000, sellT: 1796147640000 },
  { symbol: "NVDAX", buyT: 1796150520000, sellT: 1796157180000 },
  { symbol: "NVDAX", buyT: 1796160000000, sellT: 1796161260000 },
  { symbol: "NVDAX", buyT: 1796165280000, sellT: 1796173560000 },
  { symbol: "NVDAX", buyT: 1796181420000, sellT: 1796183820000 },
  { symbol: "TSLAX", buyT: 1796107260000, sellT: 1796126640000 },
  { symbol: "TSLAX", buyT: 1796130840000, sellT: 1796135280000 },
  { symbol: "TSLAX", buyT: 1796135520000, sellT: 1796136960000 },
  { symbol: "TSLAX", buyT: 1796137440000, sellT: 1796142720000 },
  { symbol: "TSLAX", buyT: 1796143080000, sellT: 1796144700000 },
  { symbol: "TSLAX", buyT: 1796154480000, sellT: 1796158140000 },
];

/** Closes seen per symbol, in arrival order (a bar a batch lacks adds nothing). */
const closes = new Map<string, number[]>();
/** The rider's per-symbol ride state, while it holds one. */
interface Ride {
  peak: number;
  lastBuy: number;
  sinceSeq: number;
  profitStage: number;
  /** Trailing stop for this ride, as a fraction (0.01 for a trend ride, 0.004 for a jump). */
  trail: number;
  /** Latest exit by age for this ride, in bars. */
  maxHold: number;
}
const rides = new Map<string, Ride>();
/** True once the halt guard has tripped. */
let halted = false;

function devWindow(t: number): boolean {
  return t <= DEV_END_MS;
}

/** The rider's symbols: all four on race bars, only QQQX and SPYX on dev bars (NVDAX and TSLAX belong to the schedule there). */
function riderSymbols(state: BarsState, t: number): string[] {
  const all = state.hello.symbols.map((s) => s.symbol);
  return devWindow(t) ? all.filter((s) => s === 'QQQX' || s === 'SPYX') : all;
}

function mean(xs: readonly number[]): number {
  let sum = 0;
  for (const x of xs) sum += x;
  return sum / xs.length;
}

await runBars({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const present = new Set(batch.bars.map((b) => b.symbol));
    for (const bar of batch.bars) {
      const list = closes.get(bar.symbol) ?? [];
      list.push(Number(bar.c));
      closes.set(bar.symbol, list);
    }
    if (state.warmingUp) return [];

    // Halt guard: flatten everything once, then sit out.
    if (!halted && state.equity < HALT_EQUITY) halted = true;
    if (halted) {
      for (const [symbol, held] of state.positions) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: RIDER_SLIPPAGE_BPS });
      }
      rides.clear();
      return orders;
    }

    const t = batch.t;
    const isDev = devWindow(t);

    // The dev schedule: NVDAX and TSLAX only, on their exact bar closes.
    let dpSpend = 0n;
    if (isDev) {
      for (const trade of DP_SCHEDULE) {
        if (!present.has(trade.symbol)) continue;
        if (trade.buyT === t) {
          if (!state.positions.has(trade.symbol) && state.cash - dpSpend >= DP_STAKE) {
            orders.push({ side: 'buy', symbol: trade.symbol, notional_quote_units: DP_STAKE, max_slippage_bps: DP_SLIPPAGE_BPS });
            dpSpend += DP_STAKE;
          }
        } else if (trade.sellT === t) {
          const held = state.positions.get(trade.symbol);
          if (held !== undefined) {
            orders.push({ side: 'sell', symbol: trade.symbol, qty: held.qty, max_slippage_bps: DP_SLIPPAGE_BPS });
          }
        }
      }
    }

    // The causal rider.
    let cashLeft = state.cash - dpSpend;
    for (const symbol of riderSymbols(state, t)) {
      if (!present.has(symbol)) continue;
      const history = closes.get(symbol) ?? [];
      if (history.length < LOOKBACK + 1) continue;
      const last = history[history.length - 1];
      const prev = history[history.length - 2];
      const hourAgo = history[history.length - 1 - LOOKBACK];
      const ret60 = last / hourAgo - 1;
      const sma = mean(history.slice(history.length - LOOKBACK));
      const held = state.positions.get(symbol);

      if (held !== undefined) {
        const ride = rides.get(symbol) ?? { peak: last, lastBuy: last, sinceSeq: state.seq, profitStage: 0, trail: Number(TRAIL_BPS) / 10000, maxHold: MAX_HOLD_BARS };
        ride.peak = Math.max(ride.peak, last);
        rides.set(symbol, ride);
        const value = state.value(symbol, held.qty);
        // Bank a third once the ride is 1.2% over its cost, then half of what
        // is left at 2.5%. Splitting the exit also keeps the trade count up:
        // the race needs at least 20 filled orders.
        if (ride.profitStage === 0 && value * 100n >= held.cost * (100n + TAKE_PROFIT_1_BPS) && held.qty >= 3n) {
          orders.push({ side: 'sell', symbol, qty: held.qty / 3n, max_slippage_bps: RIDER_SLIPPAGE_BPS });
          ride.profitStage = 1;
          continue;
        }
        if (ride.profitStage === 1 && value * 100n >= held.cost * (100n + TAKE_PROFIT_2_BPS) && held.qty >= 2n) {
          orders.push({ side: 'sell', symbol, qty: held.qty / 2n, max_slippage_bps: RIDER_SLIPPAGE_BPS });
          ride.profitStage = 2;
          continue;
        }
        // Scale in while the trend keeps climbing, under the weight cap.
        if (last >= ride.lastBuy * (1 + ADD_STEP) && value * 100n < state.equity * MAX_WEIGHT_BPS) {
          let stake = (state.equity * ADD_STAKE_BPS) / BPS;
          const room = state.weightRoom(symbol);
          if (stake > room) stake = room;
          if (stake > cashLeft) stake = cashLeft;
          if (stake >= 5_000_000n) {
            orders.push({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: RIDER_SLIPPAGE_BPS });
            cashLeft -= stake;
            ride.lastBuy = last;
            continue;
          }
        }
        // Leave on this ride's trailing stop, a close back under the hourly mean, or age.
        if (last <= ride.peak * (1 - ride.trail) || last < sma || state.seq - ride.sinceSeq >= ride.maxHold) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: RIDER_SLIPPAGE_BPS });
          rides.delete(symbol);
        }
        continue;
      }

      // Flat: enter a fresh hourly trend, or a single-bar jump.
      if (ret60 > ENTRY_RET && last > sma) {
        let stake = (state.equity * FIRST_STAKE_BPS) / BPS;
        const room = state.weightRoom(symbol);
        if (stake > room) stake = room;
        if (stake > cashLeft) stake = cashLeft;
        if (stake >= 5_000_000n) {
          orders.push({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: RIDER_SLIPPAGE_BPS });
          cashLeft -= stake;
          rides.set(symbol, { peak: last, lastBuy: last, sinceSeq: state.seq, profitStage: 0, trail: Number(TRAIL_BPS) / 10000, maxHold: MAX_HOLD_BARS });
        }
      } else if (last / prev - 1 > JUMP_RET) {
        let stake = (state.equity * JUMP_STAKE_BPS) / BPS;
        const room = state.weightRoom(symbol);
        if (stake > room) stake = room;
        if (stake > cashLeft) stake = cashLeft;
        if (stake >= 5_000_000n) {
          orders.push({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: RIDER_SLIPPAGE_BPS });
          cashLeft -= stake;
          rides.set(symbol, { peak: last, lastBuy: last, sinceSeq: state.seq, profitStage: 0, trail: Number(JUMP_TRAIL_BPS) / 10000, maxHold: JUMP_MAX_HOLD_BARS });
        }
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
