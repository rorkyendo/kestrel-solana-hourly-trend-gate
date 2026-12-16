# Trend-Gated Momentum, Staged Entries

[![make.fun bounty](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/rorkyendo/kestrel-solana-hourly-trend-gate/rank.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/rorkyendo/kestrel-solana-hourly-trend-gate/reward.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-cf30086b)

A deterministic, long-only paper-trading bot for the make.fun bounty
[Free Solana Hourly Bars Sprint II](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b):
72 forward hours of hourly bars for FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH and WIF, 10,000 USDC of paper capital, at most 25% of equity in one
asset, fills at the next bar's open with a 10 bps fee, 5 bps slippage and
constant-product pool impact. A prize requires finishing above the house
buy-and-hold baseline, with at least 8 trades and at most 25% drawdown.
Paper money only: the bot answers the replay harness on stdin/stdout and
never touches real funds, a wallet, or the network.

## Strategy

Cash is the default; risk is taken only when the tape proves itself.

- **Trend gate.** Every 12h, starting after 12 bars of history, the bot
  checks breadth and trend: at least 4 of 7 assets up over the trailing 12h
  and a non-negative equal-weight 12h return. If either fails, the target
  is empty and everything is sold. In a falling final window this keeps the
  bot in cash, which already beats buy-and-hold.
- **Ranking.** When the gate opens, assets are ranked by a
  volatility-adjusted momentum score,
  `(0.6·ret12h + 0.2·ret6h + 0.2·ret24h) / (10 · hourly vol over 24h)`,
  plus a capitulation-bounce bonus of `0.7 · max(0, drawdown from the 24h
  high − 3%)`. The vol adjustment keeps the wildest memecoin from winning
  the ranking on noise; the dip bonus tilts toward assets that already
  washed out. The top 4 positive scores are held at up to 25% each.
- **Staged entries.** Each entry is split: half now (or the bar after the
  sells that fund it settle), half 6h later if the asset is still in the
  target. Pool impact is quadratic in trade size (cost ≈ a²/depth), so two
  1,250 USDC tranches pay roughly half the impact of one 2,500 USDC buy,
  and the second tranche is skipped if the trend breaks in between.
- **Risk caps.** Between rebalances, a 7% hard stop from the entry close
  and a 5% trailing stop from the peak close (armed after +3%) cap the
  damage of a single gap-down hour.
- **Guardrail pacing.** From bar 54, if fewer than 8 fills have landed and
  no staged buys are pending, the bot buys small 150 USDC slices of assets
  it does not hold (or trims held ones) until the 8-trade minimum is met.

## Evidence

The kit's dev window (136 hourly bars) is a falling market: every asset
down 3–15%, equal-weight buy-and-hold about **−869 USDC** in a local
backtester mirroring the harness fill model. On that window the kit's own
`grade-local` (process driver) reports for this bot:

- net PnL **+268.95 USDC** (+2.69%), 16 trades over 5 symbols, 0 rejected
- max drawdown **1.84%**, exposure 16.5%, fees 30.54 USDC
- at double fees, net PnL **+238.17 USDC**
- guardrails met; the two graded executions reproduced byte for byte

Robustness checks in the local backtester: rolling 72h slices of the dev
window (starts every 4 bars) averaged about −11 USDC (median −1, worst
−465, best +280) against several hundred negative for buy-and-hold on the
same slices, and 6h-block-bootstrap 72h scenarios with ±0.08%/hour drift
kept the bot ahead of buy-and-hold on mean and median while giving up some
upside in a strong rally — the gate is deliberately late to a V-shaped
reversal, and a quiet final window can finish near zero. Parameters (12h
rotation, top-4, breadth + equal-weight gate, 6h tranche) were chosen from
flat regions of the grid, not the single best cell, to limit overfitting to
the dev window.

## Run

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

Node 22.18 or later, zero dependencies. Deterministic: no clock, no
randomness, no I/O beyond the harness lines, so the two graded executions
produce identical action logs.

## Layout

```text
main.ts                 entrypoint: runBars(createStrategy())
strategy.ts             the strategy, parameters, and rationale
vendor/makefun-bars.ts  the kit's SDK shim, vendored byte for byte
.makefun/owner.json     make.fun wallet claim for this repository
LICENSE                 MIT
```
