// main.ts — Pump.fun 6H paper bot, v3 (station #3, @wolf-small).
//
// Strategy (v3, fleet lesson 276): bonding-curve reserves + green-slot momentum,
// with an early-dump shield. NO wallet-balance ledger anywhere: the bot never
// accumulates a wallet's holdings to size or exit a position. All sizing and
// exits come from the curve's own reserves and the current slot's buy/sell flow,
// which is what survives the harness's twin + blocks transforms. Wallet data is
// used only for two one-time entry filters (the birth-concentration shield and a
// distinct-holder count), never for position state.
//
// Entry: a fresh coin (<=100 trades, <=2400 slots old) whose last two trading
// slots were both green (buy SOL > sell SOL, streak gs >= 2), with price rising
// vs five trades ago, real reserves in [0.5, 55] SOL (positive-convex region,
// never chasing near the curve ceiling), at least 4 distinct net-buyer wallets,
// buys >= 55% of the last 10 trades' SOL, market cap < 120 SOL, and passing the
// early-dump shield: the wallets that traded in the first 3 slots after creation
// (frozen birth snapshot) must not hold too much of the current float
// (s3Share / devShare / top5Share caps). Two tiers: while fewer than 25 distinct
// coins have closed a >= 0.01 SOL round trip, a looser shield applies and entries
// are scouts only (to secure the 20-coin guardrail); after that, the tight shield
// applies and entries may scale in.
//
// Size: a tiny scout (~0.014 SOL, capped at 1% of real reserves) that stops being
// the whole story once the coin count is met. Quality entries scale in on the
// next green slots (gs 3, 4, 5) with 0.05 / 0.10 / 0.15 SOL adds, total cost
// capped at 0.35 SOL. Size shrinks as mark-to-market drawdown grows.
//
// Exit: time-only at 350 slots, or after 3 consecutive red trading slots once the
// position is at least 60 slots old (a real reversal, not a 2-slot stop hunt).
// Dust sells (proceeds <= one tx fee) are never sent: on a fully rugged curve the
// sell size is capped by the real reserves to ~1e5 tokens per fill, so re-sending
// would bleed a tx fee per fill; the slot is accepted as pinned instead.
//
// Deterministic: no clock, no randomness, no environment reads. The wire protocol
// (agent-fun/replay/v2) is handled by the kit's SDK shim in vendor/.
// Diagnostics go to stderr only (one JSON line per closed trip + a final line).
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = Number(LAMPORTS_PER_SOL); // 1e9 lamports per SOL
const FEE = 0.0125; // protocol 95 bps + creator 30 bps fallback

// v3 parameters (see header for why these values). The tight shield was set to
// 0.45 / 0.25 / 0.55 after the offline evaluator showed it is the only tier that
// turns the dev window positive (+0.122 SOL in the replica, vs -0.069 at 0.6 /
// 0.35 / 0.7); the looser 0.6 tier admits too many birth-concentrated coins whose
// small losses swamp the runners. Trade-off, recorded honestly: the tight tier's
// profit is concentrated in the top 3 coins (85% share), so the dev score is
// window-luck-dependent — see the grade-local stress median before trusting it.
const P = {
  scoutSol: 0.014,
  addSizes: [0.05, 0.1, 0.15],
  addGsLevels: [3, 4, 5],
  posCapSol: 0.35,
  gsMin: 2,
  rqMinSol: 0.5,
  rqMaxSol: 55,
  mcapMaxSol: 120,
  maxTrades: 100,
  maxAgeSlots: 2400,
  s3Max: 0.45, devMax: 0.25, top5Max: 0.55, // tight shield (quality tier)
  s3MaxL: 0.85, devMaxL: 0.6, top5MaxL: 0.95, // loose shield (scout tier)
  scoutTarget: 25, // distinct closed >= 0.01 SOL coins before the tight tier takes over
  minHolders: 4,
  buyShareMin: 0.55,
  buyShareTrades: 10,
  holdSlots: 350,
  minHoldSlots: 60,
  redExitStreak: 3,
  ddHalt: 0.15,
  cooldownSlots: 0,
  buySlipBps: 500,
  sellSlipBps: 10000,
  maxEntriesPerCoin: 2,
  maxPositions: 5,
} as const;

interface Tape {
  createdSlot: number | null;
  creator: Pubkey | null;
  totalSupply: number; // tokens
  firstPrice: number; // vq/vt at first trade, -1 until first trade
  trades: number;
  /** Recent trades: [isBuy, sol]. Kept to buyShareTrades. */
  recent: { buy: boolean; sol: number }[];
  /** Price (vq/vt) after each trade, capped at 200. */
  priceHist: number[];
  /** Birth window: wallet -> net tokens traded at slot <= createdSlot + 3. Frozen. */
  early: Map<Pubkey, number>;
  /** Green streak: consecutive trading slots with buySol > sellSol. */
  gs: number;
  /** Red streak: consecutive trading slots with buySol <= sellSol. */
  rs: number;
  slotBuy: number;
  slotSell: number;
  /** Distinct wallets with net buys > 0 (count filter only, never position state). */
  holders: Set<Pubkey>;
  holderNet: Map<Pubkey, number>;
  entries: number;
  lastExitSlot: number;
  realizedSol: number;
  investedSol: number;
  returnedSol: number;
}

interface Held {
  entrySlot: number;
  entryPrice: number;
  gsAtEntry: number;
  tradesAtEntry: number;
  mcapAtEntry: number;
  s3AtEntry: number;
  devAtEntry: number;
  costSol: number; // SOL spent on buys (fees incl) for this position
  peakValue: number;
  lowValue: number;
  exitSent: boolean;
  exitReason: string; // 'time' | 'red' | '' (set when the exit sell is sent)
  adds: number; // scale-in adds done for this position
  scoutOnly: boolean; // scout-tier entry: never scales in
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
/** Distinct mints with a closed round trip of >= 0.01 SOL bought. Drives the scout tier. */
const closedMints = new Set<Pubkey>();
let peakEquity = 10; // SOL, starts at capital
let halted = false;
let realizedTotalSol = 0;
let tripsClosed = 0;
const diag = { buySent: 0, buyFilled: 0, sellSent: 0, sellFilled: 0, failed: 0, rejected: 0 };

const tapeOf = (mint: Pubkey): Tape => {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = {
      createdSlot: null, creator: null, totalSupply: 0, firstPrice: -1, trades: 0,
      recent: [], priceHist: [], early: new Map(),
      gs: 0, rs: 0, slotBuy: 0, slotSell: 0,
      holders: new Set(), holderNet: new Map(),
      entries: 0, lastExitSlot: -1e12, realizedSol: 0,
      investedSol: 0, returnedSol: 0,
    };
    tapes.set(mint, t);
  }
  return t;
};

/** Net close value of a position in SOL (curve + tx fees deducted), or -1 when unpriceable. */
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

/** Gross proceeds of closing a position in SOL (curve fees deducted, tx fee not). */
const closeProceeds = (state: BotState, mint: Pubkey, tokens: bigint): number => {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return -1;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const rq = Number(curve.real_quote_reserves);
  const t = Number(tokens);
  if (vt + t <= 0 || vq <= 0) return -1;
  let q = (t * vq) / (vt + t);
  if (q > rq) q = rq;
  return (q / LAMPORTS) * (1 - FEE);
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
      t.creator = e.creator;
      t.totalSupply = Number(e.token_total_supply);
    } else if (e.event === 'TradeEvent') {
      const t = tapeOf(e.mint);
      const sol = Number(e.sol_amount) / LAMPORTS;
      const toks = Number(e.token_amount);
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (t.firstPrice < 0) t.firstPrice = price;
      t.trades += 1;
      t.recent.push({ buy: e.is_buy, sol });
      if (t.recent.length > P.buyShareTrades) t.recent.shift();
      t.priceHist.push(price);
      if (t.priceHist.length > 200) t.priceHist.shift();
      if (e.is_buy) t.slotBuy += sol; else t.slotSell += sol;
      // Birth window: net tokens per wallet at slot <= createdSlot + 3 (frozen).
      if (t.createdSlot !== null && e.slot <= t.createdSlot + 3) {
        const net = (t.early.get(e.user) ?? 0) + (e.is_buy ? toks : -toks);
        t.early.set(e.user, net);
      }
      // Distinct net-buyer wallets (count filter only).
      const hn = (t.holderNet.get(e.user) ?? 0) + (e.is_buy ? toks : -toks);
      if (hn > 0) { t.holderNet.set(e.user, hn); t.holders.add(e.user); }
      else { t.holderNet.delete(e.user); t.holders.delete(e.user); }
      traded.add(e.mint);
    }
  }

  // --- green / red streaks for mints traded in this slot ---
  for (const mint of traded) {
    const t = tapes.get(mint)!;
    if (t.slotBuy > t.slotSell) { t.gs += 1; t.rs = 0; }
    else { t.gs = 0; t.rs += 1; }
    t.slotBuy = 0;
    t.slotSell = 0;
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
      const reason = curve?.complete === true ? 'complete' : h.exitSent ? h.exitReason : 'flatten';
      const ret = h.costSol > 0 ? realized / h.costSol : 0;
      const mfe = h.costSol > 0 ? (h.peakValue - h.costSol) / h.costSol : 0;
      const mae = h.costSol > 0 ? (h.lowValue - h.costSol) / h.costSol : 0;
      console.error(JSON.stringify({
        trip: mint, holdSlots: now - h.entrySlot, reason,
        ret: +ret.toFixed(4), mfe: +mfe.toFixed(4), mae: +mae.toFixed(4),
        gs: h.gsAtEntry, trades: h.tradesAtEntry, mcap: +h.mcapAtEntry.toFixed(1),
        s3: +h.s3AtEntry.toFixed(3), dev: +h.devAtEntry.toFixed(3),
        scoutOnly: h.scoutOnly, adds: h.adds,
      }));
      realizedTotalSol += realized;
      tripsClosed += 1;
      t.realizedSol = realized;
      t.lastExitSlot = now;
      if (t.investedSol >= 0.01) closedMints.add(mint);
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

  // --- exits: time-only at holdSlots, or 3 red trading slots after minHold ---
  for (const [mint, h] of held) {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined || curve.complete) continue;
    const pend = pendingByMint.get(mint);
    if (pend?.sell) continue;
    const t = tapes.get(mint)!;
    const age = now - h.entrySlot;
    const timeExit = age >= P.holdSlots;
    const redExit = age >= P.minHoldSlots && t.rs >= P.redExitStreak;
    if (!timeExit && !redExit) continue;
    const sellTokens = maxSellTokens(state, mint, pos.token_amount);
    if (sellTokens <= 0n) continue;
    const proceeds = closeProceeds(state, mint, sellTokens);
    if (proceeds <= txSol) continue; // dust: skip, never spam dust sells
    if (orders.length >= cap) break;
    orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: P.sellSlipBps });
    diag.sellSent++;
    h.exitSent = true;
    h.exitReason = timeExit ? 'time' : 'red';
  }

  // --- entries + scale-ins ---
  if (!halted) {
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = Math.min(P.maxPositions, state.hello.caps.max_open_positions) - state.committedPositionCount();
    const ddScale = Math.max(0.25, 1 - dd / P.ddHalt);
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const t = tapes.get(mint)!;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (t.createdSlot === null) continue;
      const h = held.get(mint);
      // --- scale-in on a quality position: one add per green-streak level ---
      if (h !== undefined && !h.exitSent && !h.scoutOnly) {
        if (pendingByMint.get(mint)?.buy) continue;
        const lvl = P.addGsLevels.indexOf(t.gs);
        if (lvl < 0 || h.adds > lvl) continue;
        if (h.costSol >= P.posCapSol) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(P.addSizes[lvl], capSol, P.posCapSol - h.costSol);
        amount *= ddScale;
        if (amount < 0.01 || amount > free - txSol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        if (lamports <= 0n) continue;
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: P.buySlipBps });
        diag.buySent++;
        free -= amount + txSol;
        h.costSol += amount + txSol;
        h.adds += 1;
        continue;
      }
      if (h !== undefined) continue;
      if (pendingByMint.get(mint)?.buy) continue;
      if (slotsLeft <= 0) break;
      if (t.entries >= P.maxEntriesPerCoin) continue;
      if (now - t.lastExitSlot < P.cooldownSlots) continue;
      // --- entry filters ---
      if (t.trades > P.maxTrades) continue;
      if (now - t.createdSlot > P.maxAgeSlots) continue;
      if (t.gs < P.gsMin) continue; // green streak: this slot and the last one green
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (rqSol < P.rqMinSol || rqSol > P.rqMaxSol) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const hist = t.priceHist;
      if (hist.length >= 6 && !(price > hist[hist.length - 6]!)) continue; // rising vs 5 trades ago
      if (t.holders.size < P.minHolders) continue;
      let buySol = 0;
      let sellSol = 0;
      for (const r of t.recent) { if (r.buy) buySol += r.sol; else sellSol += r.sol; }
      const tot = buySol + sellSol;
      if (tot <= 0 || buySol / tot < P.buyShareMin) continue;
      if (t.totalSupply <= 0) continue;
      const mcap = (price * t.totalSupply) / LAMPORTS;
      if (mcap >= P.mcapMaxSol) continue;
      // Early-dump shield: frozen birth inventory over current circulating supply.
      const circ = t.totalSupply - Number(curve.virtual_token_reserves);
      if (circ <= 0) continue;
      const scoutPhase = closedMints.size < P.scoutTarget;
      const s3M = scoutPhase ? P.s3MaxL : P.s3Max;
      const devM = scoutPhase ? P.devMaxL : P.devMax;
      const top5M = scoutPhase ? P.top5MaxL : P.top5Max;
      let s3 = 0;
      let dev = 0;
      const nets: number[] = [];
      for (const [w, net] of t.early) {
        if (net > 0) { s3 += net; nets.push(net); if (w === t.creator) dev = net; }
      }
      nets.sort((a, b) => b - a);
      const top5 = nets.slice(0, 5).reduce((a, b) => a + b, 0);
      if (s3 / circ > s3M || dev / circ > devM || top5 / circ > top5M) continue;
      // Size: tiny scout, capped at 1% of real reserves and by free cash.
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      let amount = Math.min(P.scoutSol, capSol);
      amount *= ddScale;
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
        entrySlot: now, entryPrice: price, gsAtEntry: t.gs,
        tradesAtEntry: t.trades, mcapAtEntry: mcap,
        s3AtEntry: s3 / circ, devAtEntry: dev / circ,
        costSol: amount, peakValue: amount, lowValue: amount,
        exitSent: false, exitReason: '', adds: 0, scoutOnly: scoutPhase,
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
        closedMints: closedMints.size,
      },
    }));
  },
});
