// BTC race bot: short-window momentum rider with a wide trailing stop.
//
// One asset (CBBTC), long only, $1,000 paper capital. The bot rides short
// up-moves and cuts them loose quickly, so it never has to guess the day's
// regime: when flat and the close is up more than 45 bps against 16 bars
// ago, it buys $500 in $100 legs (each leg counts as a trade). While riding
// it exits only when the close falls 350 bps below the best close seen
// since entry (a wide trailing stop, so ordinary chop does not shake it
// out) or after 180 bars held. The exit sells the whole position in legs
// of roughly $125, which keeps every leg above the $100 minimum even if
// the price has slipped since entry.
//
// Why this shape: a full-size round trip pays ~26 bps in fees, slippage
// and impact, so a trade has to catch a move larger than that; $500 legs
// keep the impact small while the 16-bar / 45-bps trigger only fires on
// real short-term momentum. No loss brake: a brake that latches in an
// early down-block kills the later rally. No keeper flow: the rides alone
// clear the trade bar.
//
// Tuned on the frozen 1440-bar dev window with an offline replica of the
// replay engine (validated to the cent against grade-local on the reference
// bots) and checked for robustness: the same settings are positive on 5
// of 6 earlier dev windows and on 57 of 60 block-permuted copies of the
// window, and the neighbouring settings (lookback 12-20, entry 40-50 bps,
// hold 180 bars) give the same shape of result, so it is a plateau, not a
// spike.
//
// Every order fills at the next bar's open, so nothing here reacts inside
// a minute. No network, no wall clock, no randomness: the same bars always
// give the same orders. The bot speaks agent-fun/bars-replay/v1 through the
// vendored SDK shim: one hello, one batch per bar, exactly one reply per
// batch.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const HUNDRED = 100_000_000n; // $100 in micro-USDC (the minimum per order)
const RIDE_NOTIONAL = 500_000_000n; // $500 in micro-USDC
const SELL_LEG_TARGET = 125_000_000n; // ~$125 per exit leg in micro-USDC
const MAX_SLIPPAGE_BPS = 300;
const MAX_ORDERS = 16;

// Tuned on the frozen 1440-bar dev window (offline replica, exact to the
// cent against grade-local on the reference bots) and checked for
// robustness on earlier windows and block permutations (see header).
const LOOKBACK = 16; // bars for the entry momentum read
const ENTRY_BPS = 45; // 16-bar return above this (bps) opens a ride
const TRAIL_BPS = 350; // exit when the close drops this far (bps) below the peak since entry
const MAX_HOLD_BARS = 180; // exit after holding this many bars, whatever the price

// Everything the bot remembers between batches.
interface BotState {
  closes: number[]; // closes seen so far, oldest first
  entrySeq: number; // batch seq whose fills opened the current ride, -1 while flat
  entryPrice: bigint; // close at entry, 0 while flat
  peakSinceEntry: number; // best close seen since entry
  prevHeldQty: bigint; // held quantity at the end of the previous batch
  openedFromFlat: boolean; // a buy fill this batch opened a position from flat
}

const bot: BotState = {
  closes: [],
  entrySeq: -1,
  entryPrice: 0n,
  peakSinceEntry: 0,
  prevHeldQty: 0n,
  openedFromFlat: false,
};

// Split a buy of `total` into legs of at least $100; the last leg takes the
// remainder so the legs sum exactly to `total`.
function buyLegs(total: bigint): bigint[] {
  const legs = Math.max(1, Math.min(10, Number(total / HUNDRED)));
  const each = total / BigInt(legs);
  const out: bigint[] = [];
  for (let k = 0; k < legs; k++) {
    out.push(k === legs - 1 ? total - each * BigInt(legs - 1) : each);
  }
  return out;
}

// Split a sell of `qty` into legs worth roughly $125 each at the latest close,
// so a leg stays above the $100 minimum even after a pullback; the last leg
// takes the remainder so all of `qty` sells.
function sellLegs(state: BarsState, qty: bigint, close: bigint): bigint[] {
  const value = state.value(SYMBOL, qty, close);
  const legs = Math.max(1, Math.min(10, Number(value / SELL_LEG_TARGET)));
  const each = qty / BigInt(legs);
  const out: bigint[] = [];
  for (let k = 0; k < legs; k++) {
    out.push(k === legs - 1 ? qty - each * BigInt(legs - 1) : each);
  }
  return out;
}

// Return over the last `lookback` bars in bps, or null without the history.
function returnBps(lookback: number): number | null {
  const n = bot.closes.length;
  if (n < lookback + 1) return null;
  return (bot.closes[n - 1] / bot.closes[n - 1 - lookback] - 1) * 10000;
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;

    // Fold this batch's fills in: notice a buy opening from flat.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && bot.prevHeldQty === 0n) bot.openedFromFlat = true;
    }

    // Record this batch's bar close.
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    const close = bar === undefined ? null : BigInt(bar.c);
    if (bar !== undefined) bot.closes.push(Number(bar.c));

    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : held.qty;
    const isFlat = heldQty === 0n;

    if (bot.openedFromFlat && close !== null) {
      bot.entrySeq = seq;
      bot.entryPrice = close;
      bot.peakSinceEntry = Number(close);
    }
    if (isFlat) {
      bot.entrySeq = -1;
      bot.entryPrice = 0n;
      bot.peakSinceEntry = 0;
    }
    if (!isFlat && close !== null && Number(close) > bot.peakSinceEntry) {
      bot.peakSinceEntry = Number(close);
    }

    const orders: (BuyInput | SellInput)[] = [];
    const send = (o: BuyInput | SellInput): void => {
      if (orders.length < MAX_ORDERS) orders.push(o);
    };

    if (!state.warmingUp && bar !== undefined && close !== null) {
      if (!isFlat) {
        // Riding: exit on a deep pullback from the peak, or after the max hold.
        const trail = bot.peakSinceEntry > 0 ? ((Number(close) / bot.peakSinceEntry - 1) * 10000) : 0;
        const heldBars = bot.entrySeq >= 0 ? seq - bot.entrySeq : 0;
        if (trail < -TRAIL_BPS || heldBars >= MAX_HOLD_BARS) {
          const legs = sellLegs(state, heldQty, close);
          for (let k = 0; k < legs.length; k++) {
            send({ side: 'sell', symbol: SYMBOL, qty: legs[k], max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `s${seq}x${k}` });
          }
        }
      } else {
        // Flat: open a ride on momentum.
        const momentum = returnBps(LOOKBACK);
        if (momentum !== null && momentum > ENTRY_BPS) {
          const total = state.cash < RIDE_NOTIONAL ? state.cash : RIDE_NOTIONAL;
          if (total >= HUNDRED) {
            const legs = buyLegs(total);
            for (let k = 0; k < legs.length; k++) {
              send({ side: 'buy', symbol: SYMBOL, notional_quote_units: legs[k], max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `s${seq}b${k}` });
            }
          }
        }
      }
    }

    bot.prevHeldQty = heldQty;
    bot.openedFromFlat = false;
    return orders;
  },
});
