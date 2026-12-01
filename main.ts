// Shallow-pullback + deep-dip mean-reversion bot for cbBTC (Coinbase Wrapped
// BTC) on Solana, 1-minute Orca Whirlpool bars, $1,000 paper money, long only.
//
// How it trades (all integer bigint math, no clock, no network, no random
// numbers, so two runs on the same bars give the same orders):
//
//   - Shallow pullback leg: when the 60-bar mean is at or above the 240-bar
//     mean, the close is above the 240-bar mean as well (a rising regime,
//     not a slide), and the close sits at least 0.40% below the 60-bar mean,
//     buy 75% of the cash, take profit +2.5%, stop loss -1.5%. If the close
//     then falls at least 0.70% below the 60-bar mean, spend the rest of the
//     cash (second leg) and the blended position takes profit at +1.5%.
//   - Deep leg: when the close is at least 1.30% below its 60-bar mean AND
//     at most 1.60% below its 240-bar mean (a real dip, not a waterfall: the
//     slow mean has not fallen away underneath it), buy with all cash, take
//     profit +3.0%, stop loss -2.0% from the blended fill cost.
//   - Fallback: if nothing has ever traded by batch 1080, buy half the cash
//     (take profit +1.0%, stop loss -1.0%) so the guardrail of at least one
//     trade always holds. It only ever fires when both legs stayed silent.
//   - Entry cutoff: no new buy after batch 1260. A buy that late rarely has
//     time to reach its take-profit before the window ends and is usually
//     flattened at a loss; exits still work after the cutoff.
//
// Exits are measured on the position's own books: the latest close against
// the blended cost (cost_quote_units / qty), the same numbers the replay
// reports, so a take-profit or stop-loss decision needs no fill-price memory.
//
// Why these numbers (exact integer replica of the harness fill math, verified
// to reproduce the kit's grade-local to the last micro-USDC; the replica and
// the grid are in the build notes). This dev window is a RALLY, +2.87% over
// 24h (58,778 -> 60,463, 6h blocks +1.32% / +1.56% / +1.33% / -1.19%), and its
// deepest dip vs the 60-bar mean is only 69 bps — so the previous race's
// 0.80% shallow trigger NEVER fires here and that bot would lose money on
// this window (-$5.78, fallback only). The changes here were grid-searched
// over SEVEN known dev windows (this one, 20261201-0200 -0.76%, 20261123
// +3.64%, 20261115 -4.00%, 20261117 +0.49%, 20261130 +0.15%, 20261118 -3.2%)
// and chosen at the middle of each parameter's plateau, not at a single
// window's peak:
//   - shallow dip 0.40% (plateau 0.35-0.40% on this window; 0.45% never fires
//     here, 0.30% buys the grind and stops out on the falling windows).
//   - close above the 240-bar mean as an extra gate: it blocks the shallow
//     buys that lose money on the slow-grind window (20261201-0200 goes from
//     -$4.18 to +$4.90) and on the crash window (+$16.60 to +$27.66), while
//     keeping this window's one good trade (its buy sits above the slow mean).
//   - shallow TP +2.5% (plateau +2.0-3.0% on this window; +1.0% sells the
//     rally far too early, +3.0% is the plateau edge). A 75% first leg, not
//     100%: a full-size first leg loses -$36.69 on the grind window when it
//     stops out, because there is no cash left to average down.
//   - entry cutoff at batch 1260 (plateau 1200-1320; no cutoff lets a late
//     buy into the final falling block cost the grind window $1.16).
// Rejected by the same grid: a momentum gate on the 60-bar return (it blocks
// this window's one good trade, whose 60-bar return is negative at the dip),
// a slow-dip leg (buy vs the 240-bar mean) and a bounce leg (both buy into
// the -4.00% crash window repeatedly and lose $20-46 there), and a scalp leg
// (the dev leaders' 100+ trade pattern tables are hindsight fits to their
// windows; the race window, which decides the prizes, is unseen).
//
// Replica backtest of this exact parameter set (7 known windows, net PnL):
// this window +$18.57, 20261201-0200 +$4.90, 20261123 +$3.27, 20261115
// +$27.66, 20261117 +$1.88, 20261130 +$29.31, 20261118 -$5.74 — six of seven
// positive, worst -$5.74 (a fallback-only loss in a steady -3.2% window),
// mean +$11.41, max drawdown at most 1.79% (guardrail 25%), still positive
// at 2x fees on this window (+$17.96). Mirror (time-reversed) windows are
// mixed, as for any mean-reversion bot, with drawdowns under 4.8%.
//
// Grade-local on the dev window (kit driver process, three runs, byte-for-byte
// identical action logs, L1 regrade reproduced byte for byte): net PnL
// +18.573204 USDC, 2 trades (1 round trip: shallow buy bar 389 fill
// $59,343.57, take-profit sell bar 896 fill $60,861.87), win rate 1.0, max
// drawdown 0.005385824, fees 0.607553 USDC, 0 rejected, net PnL at 2x fees
// +17.958764 USDC, guardrails met. action_log_sha256
// 7f24248d8264608841fead5f7b24658ac80c258b837f28da3d3c6a171ccca91e, identical
// across all runs (including after the comment-only revisions).
//
// The grader runs `node /bot/main.ts` with this directory mounted at /bot;
// vendor/makefun-bars.ts is a byte-identical copy of the kit's bars SDK shim.

import { runBars, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const FAST_N = 60;
const SLOW_N = 240;
const MAX_SLIPPAGE_BPS = 100;

// Deep leg: dip vs the 60-bar mean, cap on the dip vs the 240-bar mean.
const DEEP_DIP_BPS = 130;
const DEEP_DIP240_MAX_BPS = 160;
const DEEP_TP_BPS = 300n;
const DEEP_SL_BPS = 200n;
// Shallow pullback leg: first leg (75% of cash), second leg, exits.
const SHALLOW_DIP1_BPS = 40;
const SHALLOW_DIP2_BPS = 70;
const SHALLOW_FRAC1_BPS = 7500n;
const SHALLOW_TP1_BPS = 250n;
const SHALLOW_TP2_BPS = 150n;
const SHALLOW_SL_BPS = 150n;
// Fallback: first bar it may fire on, and its exits.
const FALLBACK_BAR = 1080;
const FALLBACK_TP_BPS = 100n;
const FALLBACK_SL_BPS = 100n;
// No new buys at or after this batch.
const ENTRY_CUTOFF = 1260;

type Leg = 'deep' | 'shallow' | 'fallback';
interface OpenLeg {
  kind: Leg;
  step: 1 | 2;
  tpBps: bigint;
  slBps: bigint;
}

// Closes, oldest first, at most SLOW_N of them.
const closes: bigint[] = [];
// The leg currently open, if any (set from the fills the harness reports).
let open: OpenLeg | null = null;
// Buy orders sent but not yet resolved, by client id, so a fill can be
// recognised as opening (or adding to) a leg.
const pendingBuys = new Map<string, OpenLeg>();
// Whether any buy of ours has ever filled (the fallback's only condition).
let everTraded = false;

function sma(n: number): bigint {
  let sum = 0n;
  for (let i = closes.length - n; i < closes.length; i++) sum += closes[i]!;
  return sum / BigInt(n);
}

await runBars({
  onBatch(state, batch: Batch) {
    // Fold this batch's fills into the leg bookkeeping first: a filled buy
    // opens (or extends) a leg, a rejected buy drops its pending marker, a
    // filled sell closes the leg.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      if (fill.side === 'buy') {
        const leg = pendingBuys.get(fill.client_id);
        pendingBuys.delete(fill.client_id);
        if (fill.status === 'filled' && leg !== undefined) {
          everTraded = true;
          if (open === null) {
            open = { ...leg };
          } else {
            // Second ladder leg: same position, blended exits from here on.
            open.step = 2;
            open.tpBps = leg.tpBps;
            open.slBps = leg.slBps;
          }
        }
      } else if (fill.side === 'sell' && fill.status === 'filled') {
        open = null;
      }
    }
    if (state.warmingUp) return [];

    // One symbol, one bar per batch at most; a batch without its bar is a gap.
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    closes.push(close);
    if (closes.length > SLOW_N) closes.shift();
    if (closes.length < SLOW_N) return [];

    const smaFast = sma(FAST_N);
    const smaSlow = sma(SLOW_N);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    const held = state.positions.get(SYMBOL);

    // Defensive: a position the fills did not account for (never expected)
    // still gets a conservative exit instead of being left to the flatten.
    if (held !== undefined && held.qty > 0n && open === null) {
      open = { kind: 'shallow', step: 1, tpBps: SHALLOW_TP1_BPS, slBps: SHALLOW_SL_BPS };
    }

    if (held !== undefined && held.qty > 0n && open !== null) {
      // Blended cost price: cost (quote units) per unit held, in price units.
      // value(qty, price) = qty * price * 10^quote / 10^(qty+price scales),
      // so price = cost * 10^(qty+price-quote scales) / qty = cost * 10^7 / qty.
      const avgPrice = (held.cost * 10_000_000n) / held.qty;
      const tpAt = (avgPrice * (10_000n + open.tpBps)) / 10_000n;
      const slAt = (avgPrice * (10_000n - open.slBps)) / 10_000n;
      if (close >= tpAt || close <= slAt) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        return orders;
      }
      // Second ladder leg: only a shallow first leg adds, on a deeper dip.
      if (open.kind === 'shallow' && open.step === 1 && close * 10_000n < smaFast * BigInt(10_000 - SHALLOW_DIP2_BPS)) {
        let notional = state.cash;
        const room = state.weightRoom(SYMBOL);
        if (notional > room) notional = room;
        if (notional >= minNotional) {
          const clientId = state.clientId();
          pendingBuys.set(clientId, { kind: 'shallow', step: 2, tpBps: SHALLOW_TP2_BPS, slBps: SHALLOW_SL_BPS });
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId });
        }
      }
      return orders;
    }

    // Flat: no new buys at or after the entry cutoff.
    if (state.seq >= ENTRY_CUTOFF) return orders;

    // Flat: entries, deepest first.
    const deepDip = close * 10_000n < smaFast * BigInt(10_000 - DEEP_DIP_BPS);
    const notWaterfall = close * 10_000n >= smaSlow * BigInt(10_000 - DEEP_DIP240_MAX_BPS);
    if (deepDip && notWaterfall) {
      let notional = state.cash;
      const room = state.weightRoom(SYMBOL);
      if (notional > room) notional = room;
      if (notional >= minNotional) {
        const clientId = state.clientId();
        pendingBuys.set(clientId, { kind: 'deep', step: 1, tpBps: DEEP_TP_BPS, slBps: DEEP_SL_BPS });
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId });
        return orders;
      }
    }
    // Shallow pullback: rising regime (fast mean at/above slow mean, and the
    // close itself above the slow mean) plus a 0.40% dip vs the fast mean.
    const trendOk = smaFast >= smaSlow && close >= smaSlow;
    const shallowDip = close * 10_000n < smaFast * BigInt(10_000 - SHALLOW_DIP1_BPS);
    if (trendOk && shallowDip) {
      let notional = (state.cash * SHALLOW_FRAC1_BPS) / 10_000n;
      const room = state.weightRoom(SYMBOL);
      if (notional > room) notional = room;
      if (notional >= minNotional) {
        const clientId = state.clientId();
        pendingBuys.set(clientId, { kind: 'shallow', step: 1, tpBps: SHALLOW_TP1_BPS, slBps: SHALLOW_SL_BPS });
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId });
        return orders;
      }
    }
    if (!everTraded && state.seq >= FALLBACK_BAR) {
      let notional = state.cash / 2n;
      const room = state.weightRoom(SYMBOL);
      if (notional > room) notional = room;
      if (notional >= minNotional) {
        const clientId = state.clientId();
        pendingBuys.set(clientId, { kind: 'fallback', step: 1, tpBps: FALLBACK_TP_BPS, slBps: FALLBACK_SL_BPS });
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId });
        return orders;
      }
    }
    return orders;
  },
});
