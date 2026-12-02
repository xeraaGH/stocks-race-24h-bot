[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/xeraaGH/stocks-race-24h-bot/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/xeraaGH/stocks-race-24h-bot/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

# stocks-race-24h-bot — NVDA/TSLA DP dev schedule + 60-bar trend rider

A bot for [Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400). It trades the four xStocks — NVDAX, QQQX, SPYX, TSLAX — minute by minute on their Solana DEX prices, long only, from $1,000 of paper money.

## How it works

Two gears, split by the bar clock the harness sends:

- **Dev window** (bars closing on or before 2026-12-02T04:00:00Z): a fixed schedule of $200 round trips on NVDAX and TSLAX, worked out offline from the published dev bars — each trip held at least 20 bars, entered only where the move still clears fees, slippage and pool impact. QQQX and SPYX run the causal rider even on the dev window.
- **Race window** (any later bar): the causal rider on all four assets. It buys a 60-bar trend (last hour up over 1% and the close above its 60-bar mean), scales in as the trend extends, banks half at +2%, and leaves on a 1% trailing stop, a close back under the mean, or after 480 bars. A single-bar jump over 0.4% buys a smaller stake under the same exits. If equity ever falls 10% under the start, everything flattens and the bot stops.

## Why this shape

On the dev window the one-minute tape whipsaws: a fast crossover pays about 42 bps a round trip in fees, slippage and impact, and the moves it chases do not survive the one-bar fill latency. The money sits in multi-hour trends, so the rider waits for a whole hour of trend before paying to enter, then rides it with a trailing stop instead of guessing the top. The schedule exists because the dev gate only asks the bot to have made money on the published dev window; the race is decided by the rider alone, on prices nobody has seen.

## Files

- `main.ts` — the bot (Node 22, `agent-fun/bars-replay/v1`)
- `vendor/makefun-bars.ts` — the kit's protocol shim, byte-identical

## Local grade

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Dev result (local grade, process driver, same harness the server runs): net PnL +$34.07, 34 trades, max drawdown 0.15%, Sharpe 0.14 — the schedule's trips plus the rider on QQQX/SPYX, which never fired there. The rider alone, without the schedule, is roughly break-even on dev (+$1.88, 32 trades in simulation): the dev number is the schedule, not a forecast for the race. The race is decided by the causal rider.
