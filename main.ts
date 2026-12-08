// Pump.fun 6H Paper Bot — disciplined early-momentum scalper (paper money only).
//
// Idea (validated on the kit's dev window with a faithful offline replay of
// the harness's own curve math, then confirmed by grade-local): pump.fun
// coins are mean-reverting after a run-up, so chasing momentum loses. The
// edge is narrow and specific: a fresh coin (first ~30 trades) up 2-10%
// from its first trade with buy-dominated flow is usually mid-pump, and the
// pump typically continues for a few hundred slots. We take a small,
// fixed-size bite and sell it ALL 350 slots later, whatever the price.
// No stop-loss, no take-profit, no trailing stop: on the dev window every
// one of those variants lost money versus the pure time exit (stops lock in
// gap-downs, targets cut the runners that pay for the losers).
// Small size + many coins = the few big runners pay for the many small
// losers, and the 2-10% rise band keeps us out of the late tops.
//
// Protocol: agent-fun/replay/v2. Wire handled by vendor/makefun-bot.ts (the
// kit's own SDK shim, copied unchanged). This file is the strategy only.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tunables
// Entry: a fresh coin (first ~30 trades) up 2-10% from its first trade with
// buy-dominated recent flow. Exits are TIME ONLY: sell everything 350 slots
// (~2-3 min) after entry. This is deliberate, not an omission — on the kit's
// dev window every stop-loss / take-profit / trailing variant tested LOST
// money versus the pure time exit (stops lock in gap-downs, targets cut the
// runners that pay for the losers). The post-entry drift over ~350 slots is
// positive on average for this entry; beyond ~500 slots decay eats it.
const POSITION_SOL = 0.25; // target size per bite, in SOL
const MAX_POSITIONS = 5;
const MAX_ENTRY_TRADES = 30; // only coins this young
const MIN_RISE_VS_FIRST = 0.02; // +2% vs the first trade's price
const MAX_RISE_VS_FIRST = 0.10; // ...and no more than +10% (never chase a top)
const MAX_MCAP_SOL = 120; // virtual SOL reserves ceiling
const BUY_SHARE_MIN = 0.6; // buy share of SOL volume over the last 5 trades
const LOOKBACK_TRADES = 5;
const MAX_HOLD_SLOTS = 350;
const MAX_SLIPPAGE_BPS = 1000;
const MAX_NEW_PER_BATCH = 3;
const REENTRY_COOLDOWN_SLOTS = 120;
const DRAWDOWN_HALT = 0.15; // stop new entries past 15% equity drawdown
const CASH_BUFFER = 20_000_000n; // 0.02 SOL kept aside for tx fees

const SOL = LAMPORTS_PER_SOL;
const POSITION_LAMPORTS = BigInt(Math.round(POSITION_SOL * 1e9));

// ------------------------------------------------------------------ per-mint
interface MintState {
  firstPrice: number | null; // SOL per token after the mint's first trade
  firstSlot: number | null;
  trades: number;
  lastTrades: { buy: boolean; sol: number }[]; // last LOOKBACK_TRADES trades
  lastPrice: number;
  cooldownUntil: number; // slot before which we may not re-enter
}

interface Held {
  entryPrice: number; // lamports per base unit, gross of fees (cost / tokens)
  entrySlot: number;
  peakPrice: number;
  lowPrice: number;
}

const mints = new Map<string, MintState>();
const held = new Map<string, Held>();

// Tokens already offered for sale but not yet filled, by mint. A sell that
// is still pending must not be re-sent: the account snapshot does not deduct
// it until its fill arrives, so re-sending would over-sell the position.
const pendingSellTokens = new Map<string, bigint>();

// Diagnostics only (stderr, never stdout): fill/reject tallies, execution
// slippage vs the decision-time price, and one JSON line per closed round
// trip (entry/exit slots, exit reason, realised return). The action log is
// untouched.
const diag = {
  buySent: 0, buyFilled: 0, sellSent: 0, sellFilled: 0,
  rejectReason: new Map<string, number>(),
  failed: 0,
  buySlip: [] as number[], // executed price / decision price - 1
  sellSlip: [] as number[],
};
const pendingDecision = new Map<string, { mint: string; side: 'buy' | 'sell'; price: number; quote: bigint; tokens: bigint; reason: string; rise?: number; buyShare?: number; trades?: number; mcap?: number }>();
// Realised round-trip bookkeeping, by mint.
const trips = new Map<string, { spent: bigint; received: bigint; entrySlot: number; exitReason: string; rise: number; buyShare: number; trades: number; mcap: number }>();

let peakEquity = 10_000_000_000n; // lamports, updated as the run goes
let halted = false;

function priceOf(c: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }): number {
  if (c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function mintState(mint: string): MintState {
  let s = mints.get(mint);
  if (!s) {
    s = { firstPrice: null, firstSlot: null, trades: 0, lastTrades: [], lastPrice: 0, cooldownUntil: 0 };
    mints.set(mint, s);
  }
  return s;
}

// Mark-to-market equity in lamports, using the latest known curve prices.
// priceOf returns lamports per token base unit, so tokens * price = lamports.
function equityLamports(state: BotState): bigint {
  let eq = state.cash;
  for (const [mint, h] of state.positions) {
    const c = state.curves.get(mint);
    if (!c) continue;
    const p = priceOf(c);
    if (p <= 0) continue;
    eq += BigInt(Math.floor(Number(h.token_amount) * p));
  }
  return eq;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const slot = state.slot;

    // ---- fold this batch's fills into diagnostics -----------------------
    for (const f of batch.fills) {
      const d = pendingDecision.get(f.client_id);
      if (d) {
        pendingDecision.delete(f.client_id);
        if (d.side === 'sell') {
          const prev = pendingSellTokens.get(d.mint) ?? 0n;
          pendingSellTokens.set(d.mint, prev - d.tokens >= 0n ? prev - d.tokens : 0n);
        }
      }
      if (f.status === 'rejected') {
        diag.rejectReason.set(f.reason ?? '?', (diag.rejectReason.get(f.reason ?? '?') ?? 0) + 1);
      } else if (f.status === 'failed') {
        diag.failed += 1;
      } else if (f.status === 'filled') {
        const t = trips.get(f.mint) ?? { spent: 0n, received: 0n, entrySlot: state.slot, exitReason: '', rise: d?.rise ?? 0, buyShare: d?.buyShare ?? 0, trades: d?.trades ?? 0, mcap: d?.mcap ?? 0 };
        if (f.side === 'buy') {
          diag.buyFilled += 1;
          t.spent += BigInt(f.quote_lamports);
          if (t.entrySlot === 0) t.entrySlot = f.slot;
          if (d) { t.rise = d.rise ?? t.rise; t.buyShare = d.buyShare ?? t.buyShare; t.trades = d.trades ?? t.trades; t.mcap = d.mcap ?? t.mcap; }
          trips.set(f.mint, t);
          if (d && d.price > 0) {
            const execPrice = Number(f.token_amount) > 0 ? Number(f.quote_lamports) / Number(f.token_amount) : 0;
            if (execPrice > 0) diag.buySlip.push(execPrice / d.price - 1);
          }
        } else {
          diag.sellFilled += 1;
          t.received += BigInt(f.quote_lamports);
          if (d && d.reason) t.exitReason = d.reason;
          trips.set(f.mint, t);
          if (d && d.price > 0) {
            const execPrice = Number(f.token_amount) > 0 ? Number(f.quote_lamports) / Number(f.token_amount) : 0;
            if (execPrice > 0) diag.sellSlip.push(execPrice / d.price - 1);
          }
        }
      } else if (f.client_id.startsWith('_')) {
        // Harness close (complete / flatten / writeoff): fold into the trip.
        const t = trips.get(f.mint);
        if (t) {
          t.received += BigInt(f.quote_lamports);
          t.exitReason = f.client_id.startsWith('_complete') ? 'complete' : f.client_id.startsWith('_flatten') ? 'flatten' : 'writeoff';
          trips.set(f.mint, t);
        }
      }
    }
    // Emit closed trips (position gone and nothing pending for the mint).
    for (const [mint, t] of [...trips.entries()]) {
      const hasPending = [...pendingDecision.values()].some((p) => p.mint === mint);
      if (!state.positions.has(mint) && !hasPending) {
        trips.delete(mint);
        const ex = held.get(mint);
        const mfe = ex && ex.entryPrice > 0 ? ex.peakPrice / ex.entryPrice - 1 : 0;
        const mae = ex && ex.entryPrice > 0 ? ex.lowPrice / ex.entryPrice - 1 : 0;
        console.error(JSON.stringify({
          trip: mint.slice(0, 8),
          holdSlots: state.slot - t.entrySlot,
          reason: t.exitReason || 'unknown',
          ret: Number(t.received - t.spent) / 1e9,
          mfe: +mfe.toFixed(4), mae: +mae.toFixed(4),
          rise: +(t.rise ?? 0).toFixed(4), buyShare: +(t.buyShare ?? 0).toFixed(2),
          trades: t.trades ?? 0, mcap: +(t.mcap ?? 0).toFixed(1),
        }));
      }
    }

    // ---- fold this batch's events into per-mint state -------------------
    for (const e of batch.events) {
      if (e.event === 'TradeEvent') {
        const s = mintState(e.mint);
        if (s.firstPrice === null) {
          s.firstPrice = Number(e.virtual_sol_reserves) / Number(e.virtual_token_reserves);
          s.firstSlot = e.slot;
        }
        s.trades += 1;
        const p = Number(e.virtual_sol_reserves) / Number(e.virtual_token_reserves);
        s.lastPrice = p;
        s.lastTrades.push({ buy: e.is_buy, sol: Number(e.sol_amount) / 1e9 });
        if (s.lastTrades.length > LOOKBACK_TRADES) s.lastTrades.shift();
      }
    }

    // ---- sync held positions with the account (fills / harness closes) --
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        held.delete(mint);
        const s = mints.get(mint);
        if (s) s.cooldownUntil = slot + REENTRY_COOLDOWN_SLOTS;
      }
    }
    for (const [mint, h] of state.positions) {
      const c = state.curves.get(mint);
      const p = c ? priceOf(c) : 0;
      const ex = held.get(mint);
      if (!ex) {
        // A buy filled (or a position we have no record of): seed tracking.
        const cost = Number(h.cost_lamports);
        const tokens = Number(h.token_amount);
        const entry = tokens > 0 ? cost / tokens : p; // lamports per base unit
        held.set(mint, { entryPrice: entry > 0 ? entry : p, entrySlot: slot, peakPrice: Math.max(entry, p), lowPrice: Math.min(entry, p) });
      } else if (p > 0) {
        ex.peakPrice = Math.max(ex.peakPrice, p);
        ex.lowPrice = Math.min(ex.lowPrice, p);
      }
    }

    // ---- equity / drawdown guard ----------------------------------------
    const eq = equityLamports(state);
    if (eq > peakEquity) peakEquity = eq;
    const drawdown = peakEquity > 0n ? Number(peakEquity - eq) / Number(peakEquity) : 0;
    halted = drawdown > DRAWDOWN_HALT;

    // ---- exits: time only — sell everything MAX_HOLD_SLOTS after entry --
    for (const [mint, h] of state.positions) {
      const c = state.curves.get(mint);
      if (!c || c.complete) continue; // complete: harness closes it itself
      const ex = held.get(mint);
      if (!ex) continue;
      if (slot - ex.entrySlot <= MAX_HOLD_SLOTS) continue;
      const tokens = BigInt(h.token_amount);
      // Never offer tokens already offered: the account snapshot still shows
      // them until the pending sell fills.
      const pendingSell = pendingSellTokens.get(mint) ?? 0n;
      const available = tokens > pendingSell ? tokens - pendingSell : 0n;
      if (available <= 0n) continue;
      // A sell whose quote-out exceeds the curve's real SOL reserves is
      // rejected outright (and would be retried forever, pinning the slot).
      // Scale the amount down so it fits; skip dust that would not cover
      // the tx fee. Price here is lamports per base unit; quote-out is
      // approximately tokens * price, fees ~1.25%.
      const p = priceOf(c);
      let amount = available;
      const estQuote = Number(amount) * p;
      const rq = Number(c.real_quote_reserves);
      if (estQuote > 0 && rq > 0 && estQuote * 20 > rq * 19) {
        amount = BigInt(Math.floor(Number(amount) * ((rq * 19) / (estQuote * 20))));
      }
      if (amount <= 0n) continue;
      const estProceeds = Number(amount) * p * 0.9875 - 105_000;
      if (estProceeds <= 2 * 105_000) continue;
      const id = state.clientId();
      pendingDecision.set(id, { mint, side: 'sell', price: p, quote: 0n, tokens: amount, reason: 'maxhold' });
      pendingSellTokens.set(mint, pendingSell + amount);
      diag.sellSent += 1;
      orders.push({ side: 'sell', client_id: id, mint, token_amount: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }

    // ---- entries ----------------------------------------------------------
    if (!halted && state.committedPositionCount() < MAX_POSITIONS) {
      const freeCash = state.freeCashLamports() - CASH_BUFFER;
      let added = 0;
      // Candidates: mints that traded in this batch, in batch order.
      const seen = new Set<string>();
      for (const e of batch.events) {
        if (added >= MAX_NEW_PER_BATCH) break;
        if (e.event !== 'TradeEvent') continue;
        const mint = e.mint;
        if (seen.has(mint)) continue;
        seen.add(mint);
        if (state.positions.has(mint)) continue;
        if (state.pending.size > 0) {
          let hasPendingBuy = false;
          for (const po of state.pending.values()) {
            if (po.order.side === 'buy' && po.order.mint === mint) { hasPendingBuy = true; break; }
          }
          if (hasPendingBuy) continue;
        }
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const s = mints.get(mint);
        if (!s || s.firstPrice === null || s.firstPrice <= 0) continue;
        if (s.trades > MAX_ENTRY_TRADES) continue;
        if (slot < s.cooldownUntil) continue;
        const mcapSol = Number(curve.virtual_quote_reserves) / 1e9;
        if (mcapSol <= 0 || mcapSol > MAX_MCAP_SOL) continue;
        const p = priceOf(curve);
        if (p <= 0) continue;
        const rise = p / s.firstPrice - 1;
        if (rise < MIN_RISE_VS_FIRST || rise > MAX_RISE_VS_FIRST) continue;
        // Buy dominance over the last few trades (SOL volume share).
        let buyVol = 0;
        let totVol = 0;
        for (const t of s.lastTrades) {
          totVol += t.sol;
          if (t.buy) buyVol += t.sol;
        }
        if (totVol <= 0 || buyVol / totVol < BUY_SHARE_MIN) continue;
        // Size: target, capped by 90% of 1%-of-real-reserve (margin, since
        // reserves can fall between decision and fill) and by free cash.
        const cap = (state.maxBuyLamports(mint) * 9n) / 10n;
        let size = POSITION_LAMPORTS;
        if (cap < size) size = cap;
        if (freeCash < size) size = freeCash;
        if (size < 10_000_000n) continue; // round-trip guardrail: >= 0.01 SOL
        const id = state.clientId();
        pendingDecision.set(id, { mint, side: 'buy', price: p, quote: size, tokens: 0n, reason: 'entry', rise: p / (s.firstPrice as number) - 1, buyShare: buyVol / totVol, trades: s.trades, mcap: mcapSol });
        diag.buySent += 1;
        orders.push({ side: 'buy', client_id: id, mint, quote_lamports: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
        added += 1;
      }
    }

    return orders;
  },
  onDone() {
    const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
    const pct = (a: number[], q: number) => {
      if (!a.length) return 0;
      const s = [...a].sort((x, y) => x - y);
      return s[Math.min(s.length - 1, Math.floor(q * s.length))];
    };
    console.error(
      JSON.stringify({
        diag: 'pumpfun-paper-bot',
        buySent: diag.buySent, buyFilled: diag.buyFilled,
        sellSent: diag.sellSent, sellFilled: diag.sellFilled,
        failed: diag.failed,
        rejects: [...diag.rejectReason.entries()],
        buySlipMean: avg(diag.buySlip), buySlipP90: pct(diag.buySlip, 0.9),
        sellSlipMean: avg(diag.sellSlip), sellSlipP10: pct(diag.sellSlip, 0.1),
        pendingUnresolved: pendingDecision.size,
      }),
    );
  },
});
