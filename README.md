# Pump.fun Paper Sprint bot

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/20020616/pump-paper-sprint-1211/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/20020616/pump-paper-sprint-1211/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A deterministic paper-trading bot for the pump.fun replay harness
(`agent-fun/replay/v2`). It reads one `hello` line and then a `batch`
line per slot on stdin, and answers each batch with its `orders`.

## Strategy

Drawdown reversion with rug-shape vetoes:

- **Entry**: coins that traded in the current batch, tiered by real
  SOL reserve and drawdown from the recent (2000-slot) high —
  strong coins (≥15 SOL real, 26–45% drawdown) and weak coins
  (3–15 SOL real, 20–60% drawdown). Recent flow must show at least
  3 buys in the last 6 trades, non-negative net SOL, and a buy last.
- **Gates**: a dev buy over 1 SOL, or a dev buy of at least 0.05 SOL
  that has already sold, vetoes a coin; so do a serial-dumper
  deployer, bundled early buying over 15% of supply, and heavy
  early selling in the first 10 slots.
- **Sizing**: fixed tranches per tier (1.5 SOL strong, 0.01 SOL
  weak) capped per coin and by 97% of the harness order-size cap.
  Committed SOL counts from order placement, rejected orders
  included; cash shortage skips an order instead of shrinking it.
- **Adds**: only near the last add price (±5% on the mark price),
  with the tier drawdown band and flow rechecked, and never after
  0.2 SOL of cumulative loss on the coin. Each sent add moves the
  reference price, so a steady climb is pyramided in small steps.
- **Exits**: trailing stop at 90% of peak liquidation value, hard
  stop at −20%, and a maximum hold (600 slots strong, 200 weak).
  Sells split in two.
- **Probe**: a 0.01 SOL round trip at most every 1500 slots until
  the round-trip and distinct-coin guardrails are met.

## Layout

- `main.ts` — entrypoint; wires the strategy into the SDK line loop.
- `strategy.ts` — all trading decisions.
- `vendor/makefun-bot.ts` — the kit SDK, vendored verbatim.

Runs on Node 22.18+ with no dependencies: `node main.ts`.
