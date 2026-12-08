// main.ts — Pump.fun 6H paper bot, v2 (station #3, @wolf-small).
//
// Strategy (v2): buy fresh coins (<=30 trades) up 2-10% vs their first trade,
// with buys dominating the last 5 trades' SOL volume (>=70% buy share), market
// cap under 120 SOL; 0.25 SOL per bite (capped at 1% of real reserves), at most
// 5 open positions. Exit is time-only: sell everything 350 slots (~2-3 min)
// after entry. No stop-loss, no take-profit, no trailing stop.
//
// v2 vs v1: the entry filter is tighter — buy share 0.70 over the last 5 trades
// instead of 0.60 over the last 10. On a faithful rebuild of the kit's
// block-surrogate stress harness (40 rebuilt windows, local sim), v2's pooled
// median stress PnL is -0.72 SOL vs v1's -0.90 SOL (family A -0.64 vs -0.69,
// family B -0.73 vs -1.04), with local dev PnL +0.87 SOL vs v1's +0.35 SOL.
// It still trades 40+ distinct coins in every 6h block of the dev window,
// so the 20-coin guardrail stays safe on a 6h final window. The tighter
// variants that scored better on stress alone (min-bite 0.05 SOL, mcap floor
// 40 SOL) were rejected: they trade only 7-19 coins per 6h block and would
// fail the guardrail on the final window.
//
// Deterministic: no clock, no randomness, no environment reads. The wire
// protocol (agent-fun/replay/v2) is handled by the kit's SDK shim in vendor/.
// Diagnostics go to stderr only (one JSON line per closed trip + a final line).
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = Number(LAMPORTS_PER_SOL); // 1e9 lamports per SOL
const FEE = 0.0125; // protocol 95 bps + creator 30 bps fallback

// v2 parameters (see header for why these values).
const P = {
  biteSol: 0.25,
  maxTrades: 30,
  riseMin: 0.02,
  riseMax: 0.1,
  buyShareMin: 0.7,
  buyShareTrades: 5,
  minWindowTrades: 2,
  mcapMaxSol: 120,
  holdSlots: 350,
  ddHalt: 0.15,
  cooldownSlots: 120,
  buySlipBps: 500,
  sellSlipBps: 10000,
  maxEntriesPerCoin: 2,
  maxPositions: 5,
} as const;

interface Tape {
  createdSlot: number | null;
  totalSupply: number; // tokens
  createPrice: number; // SOL per token at CreateEvent, -1 until create seen
  firstPrice: number; // SOL per token at first trade, -1 until first trade
  trades: number;
  /** Recent trades: [isBuy, sol]. Kept to buyShareTrades. */
  recent: { buy: boolean; sol: number }[];
  entries: number;
  lastExitSlot: number;
  realizedSol: number;
  investedSol: number;
  returnedSol: number;
}

interface Held {
  entrySlot: number;
  entryPrice: number;
  rise: number;
  buyShare: number;
  tradesAtEntry: number;
  mcapAtEntry: number;
  costSol: number; // SOL spent on buys (fees incl) for this position
  peakValue: number;
  lowValue: number;
  exitSent: boolean; // the time-exit sell was issued for this position
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
let peakEquity = 10; // SOL, starts at capital
let halted = false;
let realizedTotalSol = 0;
let tripsClosed = 0;
const diag = { buySent: 0, buyFilled: 0, sellSent: 0, sellFilled: 0, failed: 0, rejected: 0 };

const tapeOf = (mint: Pubkey): Tape => {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = {
      createdSlot: null, totalSupply: 0, createPrice: -1, firstPrice: -1, trades: 0,
      recent: [], entries: 0, lastExitSlot: -1e12, realizedSol: 0,
      investedSol: 0, returnedSol: 0,
    };
    tapes.set(mint, t);
  }
  return t;
};

/** Close value of a position in SOL (curve + tx fees deducted), or -1 when unpriceable. */
const closeValue = (state: BotState, mint: Pubkey, tokens: bigint): number => {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return -1;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const rq = Number(curve.real_quote_reserves);
  const t = Number(tokens);
  if (vt + t <= 0 || vq <= 0) return -1;
  let q = (t * vq) / (vt + t);
  if (q > rq) q = rq;
  const proceeds = (q / LAMPORTS) * (1 - FEE);
  const tx = Number(state.txFeeLamports()) / LAMPORTS;
  return proceeds - tx;
};

/** Max tokens sellable without the quote-out exceeding real reserves. */
const maxSellTokens = (state: BotState, mint: Pubkey, tokens: bigint): bigint => {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return 0n;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const rq = Number(curve.real_quote_reserves);
  const t = Number(tokens);
  if (vq <= rq) return tokens;
  if (vq <= 0 || vt <= 0) return 0n;
  const tMax = Math.floor((rq * vt) / (vq - rq));
  if (tMax <= 0) return 0n;
  return BigInt(Math.min(t, tMax));
};

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  const txSol = Number(state.txFeeLamports()) / LAMPORTS;

  // --- fold fills: realized PnL per coin, fill counters ---
  for (const f of batch.fills) {
    const t = tapeOf(f.mint);
    if (f.status === 'filled') {
      const q = Number(f.quote_lamports) / LAMPORTS;
      const fee = Number(f.tx_fee_lamports) / LAMPORTS;
      if (f.side === 'buy') { t.investedSol += q + fee; diag.buyFilled++; }
      else { t.returnedSol += q - fee; diag.sellFilled++; }
    } else if (f.status === 'failed') {
      diag.failed++;
      const fee = Number(f.tx_fee_lamports) / LAMPORTS;
      if (f.side === 'buy') t.investedSol += fee;
      else t.returnedSol -= fee;
    } else if (f.status === 'rejected') {
      diag.rejected++;
    }
  }

  // --- fold events into tapes ---
  const traded = new Set<Pubkey>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const t = tapeOf(e.mint);
      t.createdSlot = e.slot;
      t.totalSupply = Number(e.token_total_supply);
      t.createPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    } else if (e.event === 'TradeEvent') {
      const t = tapeOf(e.mint);
      const sol = Number(e.sol_amount) / LAMPORTS;
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (t.firstPrice < 0) t.firstPrice = price;
      t.trades += 1;
      t.recent.push({ buy: e.is_buy, sol });
      if (t.recent.length > P.buyShareTrades) t.recent.shift();
      traded.add(e.mint);
    }
  }

  // --- close out held positions that vanished (sold / completed / flattened) ---
  // Only when nothing is in flight for the mint: a buy still pending means the
  // position has not landed yet, so the held entry must survive until it does.
  for (const [mint, h] of held) {
    const pos = state.positions.get(mint);
    const pendingAny = [...state.pending.values()].some((po) => po.order.mint === mint);
    if (pos === undefined && !pendingAny) {
      const t = tapeOf(mint);
      const realized = t.returnedSol - t.investedSol;
      const curve = state.curves.get(mint);
      const reason = curve?.complete === true ? 'complete' : h.exitSent ? 'maxhold' : 'flatten';
      const ret = h.costSol > 0 ? realized / h.costSol : 0;
      const mfe = h.costSol > 0 ? (h.peakValue - h.costSol) / h.costSol : 0;
      const mae = h.costSol > 0 ? (h.lowValue - h.costSol) / h.costSol : 0;
      console.error(JSON.stringify({
        trip: mint, holdSlots: now - h.entrySlot, reason,
        ret: +ret.toFixed(4), mfe: +mfe.toFixed(4), mae: +mae.toFixed(4),
        rise: +h.rise.toFixed(4), buyShare: +h.buyShare.toFixed(2),
        trades: h.tradesAtEntry, mcap: +h.mcapAtEntry.toFixed(1),
      }));
      realizedTotalSol += realized;
      tripsClosed += 1;
      t.realizedSol = realized;
      t.lastExitSlot = now;
      t.investedSol = 0;
      t.returnedSol = 0;
      held.delete(mint);
    }
  }

  // --- equity + drawdown halt ---
  let equity = Number(state.cash) / LAMPORTS;
  for (const [mint, pos] of state.positions) {
    const v = closeValue(state, mint, pos.token_amount);
    if (v > 0) equity += v;
    const h = held.get(mint);
    if (h !== undefined && v > 0) {
      if (v > h.peakValue) h.peakValue = v;
      if (v < h.lowValue) h.lowValue = v;
    }
  }
  if (equity > peakEquity) peakEquity = equity;
  const dd = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;
  halted = dd > P.ddHalt;

  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;
  const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
  for (const po of state.pending.values()) {
    const e = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
    if (po.order.side === 'buy') e.buy = true; else e.sell = true;
    pendingByMint.set(po.order.mint, e);
  }

  // --- exits: time-only, sell everything after holdSlots ---
  for (const [mint, h] of held) {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined || curve.complete) continue;
    const pend = pendingByMint.get(mint);
    if (pend?.sell) continue;
    const age = now - h.entrySlot;
    if (age < P.holdSlots) continue;
    const sellTokens = maxSellTokens(state, mint, pos.token_amount);
    if (sellTokens <= 0n) continue;
    const q = (Number(sellTokens) * Number(curve.virtual_quote_reserves)) /
      (Number(curve.virtual_token_reserves) + Number(sellTokens));
    const proceeds = (q / LAMPORTS) * (1 - FEE);
    if (proceeds <= txSol) continue; // dust: skip, flatten will take it
    if (orders.length >= cap) break;
    orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: P.sellSlipBps });
    diag.sellSent++;
    h.exitSent = true;
  }

  // --- entries ---
  if (!halted) {
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = Math.min(P.maxPositions, state.hello.caps.max_open_positions) - state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= cap || slotsLeft <= 0) break;
      const t = tapes.get(mint)!;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (held.has(mint)) continue;
      if (pendingByMint.get(mint)?.buy) continue;
      if (t.entries >= P.maxEntriesPerCoin) continue;
      if (now - t.lastExitSlot < P.cooldownSlots) continue;
      if (t.trades > P.maxTrades || t.trades < P.minWindowTrades) continue;
      const base = t.firstPrice;
      if (base <= 0) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const rise = price / base - 1;
      if (rise < P.riseMin || rise > P.riseMax) continue;
      // Buy dominance over the last buyShareTrades trades.
      let buySol = 0;
      let sellSol = 0;
      for (const r of t.recent) { if (r.buy) buySol += r.sol; else sellSol += r.sol; }
      const tot = buySol + sellSol;
      if (tot <= 0) continue;
      const buyShare = buySol / tot;
      if (buyShare < P.buyShareMin) continue;
      // Market cap < cap.
      if (t.totalSupply <= 0) continue;
      const mcap = (price * t.totalSupply) / LAMPORTS;
      if (mcap >= P.mcapMaxSol) continue;
      // Size: bite, capped at 1% of real reserves and by free cash.
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      let amount = Math.min(P.biteSol, capSol);
      if (amount > free - txSol) amount = free - txSol;
      if (amount < 0.01) continue;
      const lamports = BigInt(Math.floor(amount * LAMPORTS));
      if (lamports <= 0n) continue;
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: P.buySlipBps });
      diag.buySent++;
      free -= amount + txSol;
      slotsLeft -= 1;
      t.entries += 1;
      held.set(mint, {
        entrySlot: now, entryPrice: price, rise, buyShare,
        tradesAtEntry: t.trades, mcapAtEntry: mcap, costSol: amount,
        peakValue: amount, lowValue: amount, exitSent: false,
      });
    }
  }
  return orders;
}

await runBot({
  onHello(state) {
    console.error(JSON.stringify({ hello: true, seed: state.hello.seed, capitalSol: Number(state.cash) / LAMPORTS }));
  },
  onBatch,
  onDone(state) {
    const equity = Number(state.cash) / LAMPORTS;
    console.error(JSON.stringify({
      diag: {
        ...diag, trips: tripsClosed,
        realizedSol: +realizedTotalSol.toFixed(4),
        finalCashSol: +equity.toFixed(4),
        maxDrawdownPct: +((peakEquity > 0 ? (peakEquity - Math.min(peakEquity, equity)) / peakEquity : 0) * 100).toFixed(2),
      },
    }));
  },
});
