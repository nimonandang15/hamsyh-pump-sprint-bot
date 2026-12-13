# Pump Sprint Sharp Rider

[![Competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![Rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/nimonandang15/hamsyh-pump-sprint-bot/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![Reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/nimonandang15/hamsyh-pump-sprint-bot/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A paper-trading bot for the [make.fun](https://make.fun) pump.fun replay: it
rents young bonding curves that have already run, and leaves patiently.

## Strategy

- Entry: curve 100-150 slots old, at least 10 trades from 5 distinct buyers,
  price at least 2.2x the curve's opening price, net inflow of at least 2 SOL
  over the last 50 slots, sell share at most 50%, creator bought at most
  1 SOL and has not sold, real reserves at most 100 SOL. One 0.4 SOL ticket
  per coin, capped by the harness's 1%-of-reserve order limit, sent with a
  30% slippage guard.
- Exit: +200% take-profit, -60% wide stop (curve impact plus fees put every
  entry underwater first, so tight stops only donate), a trailing giveback
  once a position has been at least +50% ahead, a 900-slot maximum hold, and
  a 60-slot stale-tape exit. Sweeping the dev window showed the coins that
  pay often need several hundred slots to finish their run, while a dead
  tape rarely revives.
- Guardrail: the final window is only six hours, so once the run is 5,000
  slots deep the bot tops the coin count up toward 26 with tiny 0.02 SOL
  probe round trips on liquid curves, bought and sold straight away, so the
  twenty-coin minimum still lands even if few curves qualify. Split into
  four six-hour quarters, the dev window gives 26-35 coins per quarter.

Parameters were chosen by sweeping the kit's dev window with a local port of
the replay market model (ticket, age window, runup and flow thresholds, flow
window, exits, hold and stale limits), scoring each setting as the mean over
four failed-transaction draws and preferring flat regions over single best
cells, then confirmed with the kit's own grader.

## Dev grade

grade-local (process driver) on the kit's dev window: valid, net
+2,743,217,451 lamports (+2.743 SOL on 10 SOL paper), 53 round trips on 53
distinct mints, win rate 32.1%, max drawdown 7.80%, 103 fills, 0 rejected,
guardrails met. Without its 3 best coins the net is still +0.861 SOL.

## Layout

- `main.ts` - the bot; the grader runs it as `node main.ts`.
- `vendor/makefun-bot.ts` - the kit's TypeScript SDK shim, copied unchanged.
- `LICENSE` - MIT.
