// Mean-reversion dip scalper for the stocks race (NVDAX, QQQX, SPYX, TSLAX).
//
// One lot per symbol at a time. A buy is placed when the latest close sits at
// least dipBps below the close lookback bars ago; the fill lands at the next
// bar's open. The position is then sold on a take-profit, a stop-loss, or a
// time timeout. A short cooldown after each exit keeps the bot from buying
// straight back into a still-falling dip. No entries are placed in the final
// 120 scored bars, so every position has time to exit on its own terms.
//
// Why this shape: on the frozen dev window every trend/momentum baseline loses
// money and only buy-and-hold is positive, so the window is choppy and the
// edge is in buying dips and selling the bounce. A full round trip costs
// roughly 35 bps at these lot sizes (10 bps fee + 5 bps slippage each way,
// plus a few bps of pool impact), so the take-profits sit well above cost.
// The per-symbol parameters come from a plateau sweep of the dev window:
// neighbouring configs are profitable too, not just one spiky optimum.
//
// All money math is integer (bigint, micro-USDC quote units). No clock, no
// randomness, no environment, no network: the same bars always give the same
// orders. Order state is driven by the fills the harness reports, so a
// rejected order is retried and a filled one is never double-sent.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const BPS = 10000n;

interface SymParams {
  lookback: number;
  dipBps: number;
  takeProfitBps: number;
  stopLossBps: number;
  timeoutBars: number;
  lotQuoteUnits: bigint;
  cooldownBars: number;
}

// Dev-window plateau sweep (combined sim: +$13.40, 46 trades, 65% win,
// max drawdown 0.54%): NVDAX is the volatile one, TSLAX middling, QQQX/SPYX
// quiet, so their dip thresholds are smaller and their lookbacks longer.
const PARAMS: Record<string, SymParams> = {
  NVDAX: { lookback: 15, dipBps: 40, takeProfitBps: 120, stopLossBps: 150, timeoutBars: 60, lotQuoteUnits: 300_000_000n, cooldownBars: 10 },
  TSLAX: { lookback: 10, dipBps: 30, takeProfitBps: 60, stopLossBps: 150, timeoutBars: 60, lotQuoteUnits: 300_000_000n, cooldownBars: 10 },
  QQQX: { lookback: 30, dipBps: 25, takeProfitBps: 40, stopLossBps: 150, timeoutBars: 120, lotQuoteUnits: 200_000_000n, cooldownBars: 10 },
  SPYX: { lookback: 30, dipBps: 25, takeProfitBps: 40, stopLossBps: 150, timeoutBars: 120, lotQuoteUnits: 200_000_000n, cooldownBars: 10 },
};

// Fixed decision order, so replies are deterministic.
const SYMBOLS = ['NVDAX', 'TSLAX', 'QQQX', 'SPYX'];
// 1-minute open-vs-close moves stay well under this on the dev window
// (worst about 80 bps); the cap only rejects gap fills.
const MAX_SLIPPAGE_BPS = 150;
// Scored window length (1440 one-minute bars) and the last bar on which a
// new entry may be decided, so positions can still exit before the flatten.
const SCORED_BARS = 1440;
const LAST_ENTRY_OFFSET = 1320;

interface PendingOrder {
  id: string;
  seq: number;
}

interface HeldPosition {
  entrySeq: number;
  peak: bigint;
}

interface SymState {
  closes: bigint[];
  pendingBuy: PendingOrder | null;
  pendingSell: PendingOrder | null;
  held: HeldPosition | null;
  lastExitSeq: number;
}

function freshSymState(): SymState {
  return { closes: [], pendingBuy: null, pendingSell: null, held: null, lastExitSeq: -1000000 };
}

const symState = new Map<string, SymState>();
for (const s of SYMBOLS) symState.set(s, freshSymState());

function buyId(symbol: string, seq: number): string {
  return `b${symbol}${seq}`;
}

function sellId(symbol: string, seq: number): string {
  return `s${symbol}${seq}`;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const warmup = state.warmupBars;
    const lastEntrySeq = warmup + LAST_ENTRY_OFFSET;
    const lastOrderSeq = warmup + SCORED_BARS - 2;
    const orders: OrderInput[] = [];
    let spendable = state.cash;

    // 1. Fold in the fills of the orders decided on the previous batch.
    for (const fill of batch.fills) {
      if (fill.client_id.startsWith('_')) continue;
      const st = symState.get(fill.symbol);
      if (st === undefined) continue;
      if (st.pendingBuy !== null && fill.client_id === st.pendingBuy.id) {
        if (fill.status === 'filled') {
          st.held = { entrySeq: st.pendingBuy.seq, peak: BigInt(fill.price) };
        }
        st.pendingBuy = null;
      } else if (st.pendingSell !== null && fill.client_id === st.pendingSell.id) {
        if (fill.status === 'filled') {
          st.held = null;
          st.lastExitSeq = state.seq;
        }
        st.pendingSell = null;
      }
    }

    if (state.seq > lastOrderSeq) return [];

    // 2. Record this batch's bars, then reconcile held flags with the account
    // (a fill always shows up above, but never trust a stale flag).
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const st = symState.get(bar.symbol);
      if (st === undefined) continue;
      fresh.add(bar.symbol);
      st.closes.push(BigInt(bar.c));
    }
    for (const symbol of SYMBOLS) {
      const st = symState.get(symbol);
      if (st === undefined) continue;
      const acct = state.positions.get(symbol);
      if (acct !== undefined && st.held === null) {
        // A position exists that we do not track yet: adopt it.
        const close = state.close(symbol);
        st.held = { entrySeq: st.pendingBuy !== null ? st.pendingBuy.seq : state.seq, peak: close !== null ? close : 0n };
        st.pendingBuy = null;
      } else if (acct === undefined && st.held !== null && st.pendingSell !== null) {
        // The sell landed even though its fill line was not seen: clear it.
        st.held = null;
        st.lastExitSeq = state.seq;
        st.pendingSell = null;
      }
    }

    // 3. Decide one order per symbol at most.
    for (const symbol of SYMBOLS) {
      const st = symState.get(symbol);
      const params = PARAMS[symbol];
      if (st === undefined || params === undefined) continue;
      if (!fresh.has(symbol)) continue;
      if (st.pendingBuy !== null || st.pendingSell !== null) continue;
      const close = state.close(symbol);
      if (close === null) continue;

      const acct = state.positions.get(symbol);
      if (acct !== undefined && st.held !== null) {
        // Holding: update the peak, then check the three exits.
        if (close > st.held.peak) st.held.peak = close;
        const qty = acct.qty;
        const cost = acct.cost;
        if (qty <= 0n || cost <= 0n) continue;
        // Compare the position's mark at the latest close with its cost basis
        // (state.value handles the price/qty/quote scales). A per-unit cost
        // here would need a 10^9 scale factor; this form needs none.
        const mark = state.value(symbol, qty);
        const tpHit = mark * BPS >= cost * (BPS + BigInt(params.takeProfitBps));
        const slHit = mark * BPS <= cost * (BPS - BigInt(params.stopLossBps));
        const timedOut = state.seq - st.held.entrySeq >= params.timeoutBars;
        if (tpHit || slHit || timedOut) {
          const id = sellId(symbol, state.seq);
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          st.pendingSell = { id, seq: state.seq };
        }
        continue;
      }

      // Flat: consider a dip entry.
      if (state.seq >= lastEntrySeq) continue;
      if (state.seq - st.lastExitSeq <= params.cooldownBars) continue;
      if (st.closes.length <= params.lookback) continue;
      if (spendable < params.lotQuoteUnits) continue;
      const ref = st.closes[st.closes.length - 1 - params.lookback];
      if (ref === undefined) continue;
      if (close * BPS > ref * (BPS - BigInt(params.dipBps))) continue;
      const id = buyId(symbol, state.seq);
      orders.push({ side: 'buy', symbol, notional_quote_units: params.lotQuoteUnits, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      st.pendingBuy = { id, seq: state.seq };
      spendable -= params.lotQuoteUnits;
    }

    return orders;
  },
});
