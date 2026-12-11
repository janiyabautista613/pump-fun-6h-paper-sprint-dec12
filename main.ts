// Pump.fun 6h paper sprint bot.
//
// Idea, from how bonding curves actually behave: a coin that is already
// established (real SOL in the curve, a trading history behind it) and then
// prints a short, buy-dominated burst tends to keep drifting up for a couple
// of minutes, then decays -- most curves bleed value over longer horizons.
// So this bot scalps bursts and refuses to marry positions:
//
//   * entry only on established, liquid curves showing a fresh burst
//     (price up over the last ~60 slots, buy volume dominating, but the
//     move over ~220 slots still modest, so we are not chasing a top);
//   * size in tranches under the 1%-of-real-reserve order cap, adding only
//     while the burst persists and price has not run away from our average;
//   * exits are mechanical: hard stop, take-profit, a trailing stop once a
//     position has been meaningfully green, a momentum-flip exit, and a
//     time stop, because a burst that has not paid in ~350 slots is over;
//   * a pace guard watches the 20-distinct-coins guardrail: if distinct
//     coins traded fall behind the pace a 6-hour window needs, entry
//     thresholds loosen (with smaller size) so qualification never depends
//     on the perfect setup appearing.
//
// Everything is deterministic: decisions depend only on the batch stream,
// ties break on the mint string, and there is no clock or randomness.

interface TradeObs {
  slot: number;
  price: number; // virtual quote per virtual token, after the trade
  buySol: number;
  sellSol: number;
  user: string;
}

interface Curve {
  mint: string;
  createdSlot: number | null;
  firstSeenSlot: number;
  complete: boolean;
  virtualQuote: number; // lamports, as a float (magnitudes are safe)
  virtualToken: number;
  realQuote: number; // lamports
  price: number;
  lastTradeSlot: number;
  obs: TradeObs[]; // recent trades, oldest first, pruned by slot
  entries: number; // filled buys that opened a position episode
  cooldownUntil: number;
  lastBuySlot: number;
}

interface Position {
  mint: string;
  tokens: bigint;
  costLamports: bigint;
  openedSlot: number;
  peakReturn: number;
  exitWanted: boolean;
  paceTrade: boolean;
}

interface Pending {
  mint: string;
  side: string;
  decidedSlot: number;
  paceTrade: boolean;
}

const LAMPORTS = 1_000_000_000;

// ---- strategy constants (slots are ~0.4s) ----
const MIN_REAL_SOL = 6; // curve must hold real SOL: established, sizable orders
const MAX_REAL_SOL = 58; // near graduation the curve gets jumpy and crowded
const BURST_MIN = 0.025; // price gain over ~60 slots to call it a burst
const BURST_MAX = 0.18; // beyond this we would be chasing
const RUN220_MIN = -0.06; // ~220-slot move must not be a collapse...
const RUN220_MAX = 0.35; // ...nor an already-extended run
const BUY_SHARE_220 = 0.62;
const BUY_SHARE_60 = 0.55;
const MIN_TRADES_220 = 8;
const MIN_AGE_SLOTS = 2000; // young curves mostly die; let others prove them
const TARGET_MIN_SOL = 0.3;
const TARGET_MAX_SOL = 1.15;
const MAX_COMMITTED_SOL = 7.0;
const ADD_MIN_GAP_SLOTS = 25;
const ADD_MAX_RUNUP = 0.06; // do not add if price ran >6% past our average
const HARD_STOP = -0.09;
const TAKE_PROFIT = 0.14;
const TRAIL_ARM = 0.07; // trailing stop arms once this green
const TRAIL_GIVEBACK = 0.05; // ...and fires on this much giveback from peak
const TIME_STOP_SLOTS = 350;
const MAX_HOLD_SLOTS = 900;
const COOLDOWN_SLOTS = 700;
const MAX_ENTRIES_PER_MINT = 2;
const BUY_SLIPPAGE_BPS = 400;
const SELL_SLIPPAGE_BPS = 700;
const FEE_RATE = 0.0125; // protocol + creator fallback, for value estimates

const curves = new Map<string, Curve>();
const positions = new Map<string, Position>();
const pending = new Map<string, Pending>();
const boughtMints = new Set<string>(); // distinct coins with a filled >=0.01 SOL buy
let cashLamports = 0n;
let maxOpenPositions = 5;
let maxOrderBps = 100;
let maxOrdersPerBatch = 16;
let firstSlot = -1;
let orderSeq = 0;

function curveFor(mint: string, slot: number): Curve {
  let c = curves.get(mint);
  if (c === undefined) {
    c = {
      mint,
      createdSlot: null,
      firstSeenSlot: slot,
      complete: false,
      virtualQuote: 0,
      virtualToken: 0,
      realQuote: 0,
      price: 0,
      lastTradeSlot: -1,
      obs: [],
      entries: 0,
      cooldownUntil: -1,
      lastBuySlot: -100000,
    };
    curves.set(mint, c);
  }
  return c;
}

// Price at or before `target` slot from the observation ring; 0 if the ring
// does not reach back that far (or the nearest print is too stale to trust).
function priceAgo(c: Curve, target: number, maxStale: number): number {
  const obs = c.obs;
  for (let i = obs.length - 1; i >= 0; i--) {
    if (obs[i].slot <= target) {
      return target - obs[i].slot <= maxStale ? obs[i].price : 0;
    }
  }
  return 0;
}

interface WindowStats {
  trades: number;
  buySol: number;
  sellSol: number;
  buyers: number;
}

function windowStats(c: Curve, fromSlot: number): WindowStats {
  let trades = 0;
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  for (let i = c.obs.length - 1; i >= 0; i--) {
    const o = c.obs[i];
    if (o.slot < fromSlot) break;
    trades++;
    buySol += o.buySol;
    sellSol += o.sellSol;
    if (o.buySol > 0) buyers.add(o.user);
  }
  return { trades, buySol, sellSol, buyers: buyers.size };
}

function buyShare(w: WindowStats): number {
  const total = w.buySol + w.sellSol;
  return total > 0 ? w.buySol / total : 0;
}

// Estimated SOL back from selling the whole position into the curve now:
// constant-product proceeds, less the curve fee. This is the number the
// exit rules judge, not the spot price, so our own exit impact is priced in.
function estimatedReturn(c: Curve, p: Position): number {
  if (c.virtualToken <= 0 || c.virtualQuote <= 0 || p.costLamports <= 0n) return 0;
  const tokens = Number(p.tokens);
  const gross = (c.virtualQuote * tokens) / (c.virtualToken + tokens);
  const net = gross * (1 - FEE_RATE);
  return net / Number(p.costLamports) - 1;
}

function pendingFor(mint: string, side: string): boolean {
  for (const p of pending.values()) {
    if (p.mint === mint && p.side === side) return true;
  }
  return false;
}

function committedSol(): number {
  let total = 0;
  for (const p of positions.values()) total += Number(p.costLamports) / LAMPORTS;
  for (const p of pending.values()) if (p.side === 'buy') total += 0.5;
  return total;
}

// How far behind the 20-coin pace we are, assuming a ~54k-slot final
// window: 0 = on pace, 1 = loosen a little, 2 = take almost any liquid coin.
function paceLevel(slot: number): number {
  if (firstSlot < 0) return 0;
  const elapsed = slot - firstSlot;
  if (boughtMints.size >= 20) return 0;
  const neededByNow = 20 * Math.min(1, elapsed / 42000);
  const behind = neededByNow - boughtMints.size;
  if (elapsed > 30000 && boughtMints.size < 20) return 2;
  if (behind > 2.5) return 1;
  return 0;
}

interface Candidate {
  curve: Curve;
  score: number;
  paceTrade: boolean;
}

function evaluateEntry(c: Curve, slot: number, pace: number): Candidate | null {
  if (c.complete || c.price <= 0) return null;
  if (slot < c.cooldownUntil) return null;
  if (c.entries >= MAX_ENTRIES_PER_MINT && !positions.has(c.mint)) return null;
  if (pendingFor(c.mint, 'buy')) return null;
  const realSol = c.realQuote / LAMPORTS;
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return null;
  const age = c.createdSlot === null ? slot - c.firstSeenSlot + MIN_AGE_SLOTS : slot - c.createdSlot;
  if (age < MIN_AGE_SLOTS) return null;
  if (slot - c.lastTradeSlot > 12) return null; // burst must be live

  const p60 = priceAgo(c, slot - 60, 90);
  const p25 = priceAgo(c, slot - 25, 60);
  const p220 = priceAgo(c, slot - 220, 160);
  if (p60 <= 0 || p220 <= 0) return null;
  const r60 = c.price / p60 - 1;
  const r25 = p25 > 0 ? c.price / p25 - 1 : 0;
  const r220 = c.price / p220 - 1;
  const w220 = windowStats(c, slot - 220);
  const w60 = windowStats(c, slot - 60);
  const share220 = buyShare(w220);
  const share60 = buyShare(w60);
  const vol220 = w220.buySol + w220.sellSol;

  const held = positions.has(c.mint);
  let paceTrade = false;
  if (held) {
    // Add-on tranche: burst still alive, price not far past our average.
    const p = positions.get(c.mint) as Position;
    if (slot - c.lastBuySlot < ADD_MIN_GAP_SLOTS) return null;
    if (r60 < 0.01 || share60 < 0.5) return null;
    const avgPrice = Number(p.costLamports) / Number(p.tokens);
    if (avgPrice > 0 && c.price / avgPrice - 1 > ADD_MAX_RUNUP) return null;
  } else if (pace === 0) {
    if (r60 < BURST_MIN || r60 > BURST_MAX) return null;
    if (r25 < 0.004) return null;
    if (r220 < RUN220_MIN || r220 > RUN220_MAX) return null;
    if (share220 < BUY_SHARE_220 || share60 < BUY_SHARE_60) return null;
    if (w220.trades < MIN_TRADES_220 || vol220 < 0.7) return null;
  } else if (pace === 1) {
    paceTrade = true;
    if (r60 < 0.012 || r60 > 0.22) return null;
    if (r220 < -0.12 || r220 > 0.45) return null;
    if (share220 < 0.55 || share60 < 0.5) return null;
    if (w220.trades < 6 || vol220 < 0.5) return null;
  } else {
    paceTrade = true;
    if (r60 < -0.02 || r60 > 0.3) return null;
    if (r220 < -0.25) return null;
    if (share220 < 0.45) return null;
    if (w220.trades < 5 || vol220 < 0.4) return null;
  }

  // Rank bursts by strength tempered by how extended they already are and
  // by curve size (bigger real reserve = bigger allowed tranche, less
  // relative impact). Deterministic; mint breaks ties at sort time.
  const score =
    r60 * 2.2 +
    Math.max(0, r25) * 1.2 +
    (share220 - 0.5) * 0.35 +
    Math.min(realSol, 50) * 0.0012 -
    Math.max(0, r220 - 0.15) * 0.5 -
    (paceTrade ? 0.05 : 0);
  return { curve: c, score, paceTrade };
}

function exitWanted(c: Curve, p: Position, slot: number): boolean {
  if (p.exitWanted) return true;
  const ret = estimatedReturn(c, p);
  if (ret > p.peakReturn) p.peakReturn = ret;
  const held = slot - p.openedSlot;
  if (ret <= HARD_STOP) return true;
  if (ret >= TAKE_PROFIT) return true;
  if (p.peakReturn >= TRAIL_ARM && ret <= p.peakReturn - TRAIL_GIVEBACK) return true;
  if (held >= MAX_HOLD_SLOTS) return true;
  const timeStop = p.paceTrade ? 220 : TIME_STOP_SLOTS;
  if (held >= timeStop && ret < 0.03) return true;
  if (held >= 70 && ret < -0.02) {
    const w60 = windowStats(c, slot - 60);
    if (w60.trades >= 4 && buyShare(w60) < 0.35) return true; // flow flipped
  }
  return false;
}

interface OrderOut {
  side: string;
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

function decide(slot: number, touched: Set<string>): OrderOut[] {
  const orders: OrderOut[] = [];

  // Exits first: freeing a slot matters more than a new entry, and a stop
  // that waits is a stop that slips.
  const heldMints = [...positions.keys()].sort();
  for (const mint of heldMints) {
    if (orders.length >= maxOrdersPerBatch) break;
    const p = positions.get(mint) as Position;
    const c = curves.get(mint);
    if (c === undefined || c.complete) continue;
    if (pendingFor(mint, 'sell')) continue;
    if (!exitWanted(c, p, slot)) continue;
    p.exitWanted = true;
    const id = `o${++orderSeq}`;
    pending.set(id, { mint, side: 'sell', decidedSlot: slot, paceTrade: p.paceTrade });
    orders.push({
      side: 'sell',
      client_id: id,
      mint,
      token_amount: p.tokens.toString(),
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
  }

  // Entries from coins that traded in this batch (plus held coins for
  // add-ons, which arrive via marks even in quiet slots).
  const pace = paceLevel(slot);
  const candidates: Candidate[] = [];
  const consider = new Set<string>([...touched, ...positions.keys()]);
  for (const mint of consider) {
    const c = curves.get(mint);
    if (c === undefined) continue;
    const cand = evaluateEntry(c, slot, pace);
    if (cand !== null) candidates.push(cand);
  }
  candidates.sort((a, b) => b.score - a.score || (a.curve.mint < b.curve.mint ? -1 : 1));

  let openCount = positions.size;
  for (const p of pending.values()) {
    if (p.side === 'buy' && !positions.has(p.mint)) openCount++;
  }
  let committed = committedSol();

  for (const cand of candidates) {
    if (orders.length >= maxOrdersPerBatch) break;
    const c = cand.curve;
    const held = positions.get(c.mint);
    if (held === undefined && openCount >= maxOpenPositions) continue;
    if (committed >= MAX_COMMITTED_SOL) break;

    const realSol = c.realQuote / LAMPORTS;
    const capSol = (realSol * maxOrderBps) / 10000;
    let targetSol = Math.min(TARGET_MAX_SOL, Math.max(TARGET_MIN_SOL, realSol * 0.035));
    if (cand.paceTrade && held === undefined) targetSol = Math.min(targetSol, 0.3);
    const alreadySol = held === undefined ? 0 : Number(held.costLamports) / LAMPORTS;
    const wantSol = Math.min(capSol * 0.96, targetSol - alreadySol);
    if (wantSol < 0.02) continue; // below this, fees and the round-trip bar bite
    const spendSol = Math.min(wantSol, MAX_COMMITTED_SOL - committed);
    const lamports = BigInt(Math.floor(spendSol * LAMPORTS));
    if (lamports < 20_000_000n) continue;
    if (lamports + 200_000n > cashLamports) continue;

    const id = `o${++orderSeq}`;
    pending.set(id, { mint: c.mint, side: 'buy', decidedSlot: slot, paceTrade: cand.paceTrade });
    c.lastBuySlot = slot;
    orders.push({
      side: 'buy',
      client_id: id,
      mint: c.mint,
      quote_lamports: lamports.toString(),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    committed += spendSol;
    if (held === undefined) openCount++;
  }
  return orders;
}

// ---- wire handling (agent-fun/replay/v2: hello, then batch/reply, then done) ----

function applyFills(fills: any[], slot: number): void {
  for (const f of fills) {
    const pend = pending.get(f.client_id);
    pending.delete(f.client_id);
    const c = curves.get(f.mint);
    if (f.side === 'buy' && f.status === 'filled') {
      if (BigInt(f.quote_lamports) >= 10_000_000n) boughtMints.add(f.mint);
      if (c !== undefined && !positions.has(f.mint)) c.entries++;
      if (!positions.has(f.mint)) {
        positions.set(f.mint, {
          mint: f.mint,
          tokens: 0n,
          costLamports: 0n,
          openedSlot: slot,
          peakReturn: 0,
          exitWanted: false,
          paceTrade: pend?.paceTrade ?? false,
        });
      }
    }
    if (f.side === 'sell' && f.status === 'filled' && c !== undefined) {
      // Position removal is confirmed by the account snapshot; set the
      // cooldown now so we do not immediately re-chase the same burst.
      c.cooldownUntil = Math.max(c.cooldownUntil, slot + COOLDOWN_SLOTS);
    }
    if (f.status !== 'filled' && pend !== undefined && pend.side === 'buy' && c !== undefined) {
      c.lastBuySlot = slot; // failed/rejected buy: brief pause before retrying
    }
  }
}

function applyAccount(account: any, slot: number): void {
  cashLamports = BigInt(account.cash_lamports);
  const seen = new Set<string>();
  for (const pos of account.positions) {
    const tokens = BigInt(pos.token_amount);
    if (tokens <= 0n) continue;
    seen.add(pos.mint);
    const existing = positions.get(pos.mint);
    if (existing === undefined) {
      positions.set(pos.mint, {
        mint: pos.mint,
        tokens,
        costLamports: BigInt(pos.cost_lamports),
        openedSlot: slot,
        peakReturn: 0,
        exitWanted: false,
        paceTrade: false,
      });
    } else {
      existing.tokens = tokens;
      existing.costLamports = BigInt(pos.cost_lamports);
    }
  }
  for (const mint of [...positions.keys()]) {
    if (!seen.has(mint)) positions.delete(mint);
  }
}

function applyBatch(batch: any): OrderOut[] {
  const slot: number = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  applyFills(batch.fills ?? [], slot);
  applyAccount(batch.account, slot);

  const touched = new Set<string>();
  for (const m of batch.marks ?? []) {
    const c = curveFor(m.mint, slot);
    c.virtualQuote = Number(m.virtual_quote_reserves);
    c.virtualToken = Number(m.virtual_token_reserves);
    c.realQuote = Number(m.real_quote_reserves);
    if (c.virtualToken > 0) c.price = c.virtualQuote / c.virtualToken;
  }
  for (const e of batch.events ?? []) {
    const c = curveFor(e.mint, slot);
    touched.add(e.mint);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot;
      c.virtualQuote = Number(e.virtual_quote_reserves);
      c.virtualToken = Number(e.virtual_token_reserves);
      c.realQuote = 0;
      if (c.virtualToken > 0) c.price = c.virtualQuote / c.virtualToken;
    } else if (e.event === 'TradeEvent') {
      c.virtualQuote = Number(e.virtual_quote_reserves);
      c.virtualToken = Number(e.virtual_token_reserves);
      c.realQuote = Number(e.real_quote_reserves);
      if (c.virtualToken > 0) c.price = c.virtualQuote / c.virtualToken;
      c.lastTradeSlot = e.slot;
      const amountSol = Number(e.quote_amount) / LAMPORTS;
      c.obs.push({
        slot: e.slot,
        price: c.price,
        buySol: e.is_buy ? amountSol : 0,
        sellSol: e.is_buy ? 0 : amountSol,
        user: e.user,
      });
      // Prune observations older than the longest lookback we use.
      const cutoff = slot - 1600;
      let drop = 0;
      while (drop < c.obs.length && c.obs[drop].slot < cutoff) drop++;
      if (drop > 0) c.obs.splice(0, drop);
      if (c.obs.length > 4000) c.obs.splice(0, c.obs.length - 4000);
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }
  return decide(slot, touched);
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let nl = buffer.indexOf('\n');
  while (nl >= 0) {
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf('\n');
    if (line.trim() === '') continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      cashLamports = BigInt(msg.capital.lamports);
      maxOpenPositions = msg.caps.max_open_positions;
      maxOrderBps = msg.caps.max_order_bps_of_real_reserve;
      maxOrdersPerBatch = msg.caps.max_orders_per_batch;
    } else if (msg.type === 'batch') {
      const orders = applyBatch(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
});
