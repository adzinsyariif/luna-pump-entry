# Luna Pump — dip-reclaim scalper for the pump.fun 6h replay

[![make.fun bounty](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/adzinsyariif/luna-pump-entry/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/adzinsyariif/luna-pump-entry/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

A deterministic paper-trading bot for the Clean Pump.fun 6H Paper Trading
Benchmark on [make.fun](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280).
Paper money only; it trades the replay's bonding curves, nothing live.

## Strategy

Most fresh bonding curves die quietly, the round-trip fee stack is roughly
2.5% before slippage, and buying strength mostly provides exit liquidity to
dumpers. So this bot buys the other side of a capitulation:

- **Entry ("dip-reclaim")** — the coin must have proved real demand first
  (12–85 SOL of real reserve, so the 1%-of-reserve order cap still allows a
  meaningful ticket), be trading at least 42% below its observed peak, and be
  reclaiming (+4% or more over the last 100 slots). Deeper capitulation,
  stronger reclaim and deeper curves rank first when position slots (max 5)
  are scarce. Ticket size is the order cap, up to 0.45 SOL. Each coin is
  entered at most once.
- **Exit** — asymmetric and mechanical: take-profit at +40% value/cost, a
  trailing stop that arms at +12% and sells on an 8% giveback from the peak
  ratio, a stop-loss at −8%, and time stops (1600 slots if not working, 4000
  regardless) so dead positions free their slot.
- **Probe pacing** — small 0.012 SOL tickets on liquid, non-falling, net-bought
  coins, spaced out and quick to exit, so the book reaches round trips on at
  least 20 distinct coins even in a window with few capitulation setups.
  Probes never take the last position slots away from real setups.

Everything is a pure function of the batch stream: no clock, no randomness, no
network, no files — the same replay yields byte-identical orders.

## Layout

- `main.ts` — the whole strategy.
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored as-is.

Run by the grader as `node main.ts` (Node 22.18+).
