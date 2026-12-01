# btc-race-24h-20261201-1800

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/mizuseii/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/mizuseii/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

A bot for the [Race a BTC trading bot live for 24 hours](https://make.fun/bounty/btc-race-24h-20261201-1800) competition: it trades Coinbase Wrapped BTC (CBBTC) against USDC on 1-minute bars with $1,000 of paper money, long only, every order filling at the next bar's open. It speaks the `agent-fun/bars-replay/v1` protocol through the vendored SDK shim in `vendor/makefun-bars.ts` (a byte-identical copy of the kit SDK).

## Strategy

- **Momentum ride.** While flat, if the close is up more than 45 bps versus 16 bars ago, buy $500 in $100 legs (5 legs; the last leg takes the remainder so the legs sum exactly to $500). The short 16-bar read gets in early while a move is still young, and the $500 size keeps price impact small.
- **Ride exit.** While long, sell the whole position in legs of roughly $125 if the close falls 350 bps below the best close seen since entry (a wide trailing stop, so ordinary chop does not shake it out), or after 180 bars held. Legs are sized by value at the latest close, so each stays above the $100 minimum even after a pullback.
- **Guards.** No loss brake (a brake that latches in an early down-block kills the later rally). No orders while warming up or on a batch with no CBBTC bar (every batch still gets exactly one reply). A buy never exceeds cash, a sell never exceeds the held quantity, at most 16 orders per reply, every buy leg is at least $100, and every sell leg is worth at least $100 at the latest close except a leg that empties the position.

Deterministic: no network, no wall clock, no randomness, no files outside the repository — the same bars give the same orders every run.

## Run it

```sh
node main.ts
```

The bot reads newline-delimited JSON (`hello`, then one `batch` per bar, then `done`) on stdin and answers every batch with exactly one reply on stdout.

## Grade locally

From the unpacked competition kit (Docker is not needed; the process driver reproduces the score):

```sh
node cli/makefun.mjs grade-local --kit . --bot <path to this repository> --driver process --worktree
```

Dev-window result (frozen 24 h window, 1,440 bars): **net PnL +$17.038650, 35 trades, max drawdown 0.71%, 0 rejected orders** — positive, so it passes the dev gate. Fees $1.61; at 2x fees the net PnL is still +$15.425349. Three runs produce an identical action log (`action_log_sha256 291c93add29c31f449ca1079336edf74b3ac8a1c236ac86d114d2c2d0ed46103`, deterministic).

Tuning note: the settings were picked from a grid of thousands of configurations run against an offline replica of the replay engine (validated to the cent against `grade-local` on the kit baselines and the prior entries), then checked for robustness — the same settings stay in profit on 5 of 6 earlier dev windows and on 57 of 60 block-permuted copies of the dev window (median +$17.04), and the neighbouring settings (lookback 12–20, entry 40–50 bps, hold 180 bars) give the same shape of result, so it is a plateau, not a spike.
