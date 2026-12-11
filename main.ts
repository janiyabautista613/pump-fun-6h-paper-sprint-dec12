// Pump.fun 6h paper sprint bot.
//
// Idea, from how bonding curves actually behave: most curves bleed value,
// and the 1.25%-per-side curve fee means a trade needs a real move, not a
// wiggle. Two setups produce moves big enough to clear that bar:
//
//   * hot launches: a coin minutes old that already holds double-digit SOL
//     of real reserve with buy volume dominating since creation and many
//     distinct buyers is being actively pushed; that push tends to continue
//     hard before it fades, so these get the biggest size and wide exits;
//   * established bursts: an older, liquid curve printing a short
//     buy-dominated burst on modest volume tends to drift up for a couple
//     of minutes, then decay -- a scalp with tight exits, never a marriage.
//
// Size goes in tranches under the 1%-of-real-reserve order cap, adding only
// while the setup persists and price has not run away from our average.
// Exits are mechanical per sleeve: hard stop, take-profit, trailing stop,
// flow-flip exit, and time stops. A pace guard watches the 20-distinct-
// coins guardrail: if distinct coins traded fall behind the pace a 6-hour
// window needs, small loosened-threshold trades fill the gap so
// qualification never depends on the perfect setup appearing.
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

type Sleeve = 'launch' | 'burst' | 'pace';

interface Position {
  mint: string;
  tokens: bigint;
  costLamports: bigint;
  openedSlot: number;
  peakReturn: number;
  exitWanted: boolean;
  sleeve: Sleeve;
}

interface Pending {
  mint: string;
  side: string;
  decidedSlot: number;
  sleeve: Sleeve;
}

const LAMPORTS = 1_000_000_000;

// ---- strategy constants (slots are ~0.4s) ----
// Hot-launch sleeve.
const LAUNCH_MAX_AGE = 450; // minutes old, no more
const LAUNCH_MIN_AGE = 60; // let the first print settle; first-crossing is the top
const LAUNCH_MIN_REAL_SOL = 16; // real money already in, fast
const LAUNCH_MAX_REAL_SOL = 48;
const LAUNCH_MIN_BUY_SHARE = 0.75; // since creation
const LAUNCH_MIN_BUYERS = 10;
const LAUNCH_TARGET_SOL = 1.4;
// Established-burst sleeve.
const BURST_MIN_AGE = 6000; // a survivor, not a newborn
const BURST_MIN_REAL_SOL = 12;
const BURST_MAX_REAL_SOL = 52;
const BURST_MIN = 0.02; // price gain over ~60 slots to call it a burst
const BURST_MAX = 0.12; // beyond this we would be chasing
const RUN220_MIN = -0.02; // ~220-slot move must not be a collapse...
const RUN220_MAX = 0.16; // ...nor an already-extended run
const BURST_BUY_SHARE_220 = 0.65;
const BURST_MIN_VOL_220 = 0.8; // quiet accumulation, not a crowded frenzy
const BURST_MAX_VOL_220 = 4.5;
const BURST_TARGET_SOL = 0.3;
const PACE_TARGET_SOL = 0.18;
const MAX_COMMITTED_SOL = 7.5;
const ADD_MIN_GAP_SLOTS = 18;
const COOLDOWN_SLOTS = 1500;
const MAX_ENTRIES_PER_MINT = 1;
const BUY_SLIPPAGE_BPS = 200;
const SELL_SLIPPAGE_BPS = 600;
const FEE_RATE = 0.0125; // protocol + creator fallback, for value estimates

interface ExitRules {
  hardStop: number;
  takeProfit: number;
  trailArm: number;
  trailGiveback: number;
  timeStopSlots: number;
  timeStopMinReturn: number;
  maxHoldSlots: number;
}

const EXIT_RULES: Record<Sleeve, ExitRules> = {
  // Launch pushes run far and swing wide; give them room, cap the tail.
  launch: {
    hardStop: -0.11,
    takeProfit: 0.45,
    trailArm: 0.15,
    trailGiveback: 0.1,
    timeStopSlots: 700,
    timeStopMinReturn: 0.03,
    maxHoldSlots: 1800,
  },
  // Burst drift is a couple of minutes; bank it or leave.
  burst: {
    hardStop: -0.05,
    takeProfit: 0.07,
    trailArm: 0.04,
    trailGiveback: 0.025,
    timeStopSlots: 180,
    timeStopMinReturn: 0.02,
    maxHoldSlots: 450,
  },
  pace: {
    hardStop: -0.05,
    takeProfit: 0.06,
    trailArm: 0.035,
    trailGiveback: 0.025,
    timeStopSlots: 160,
    timeStopMinReturn: 0.015,
    maxHoldSlots: 400,
  },
};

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
  for (const p of pending.values()) if (p.side === 'buy') total += 0.4;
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
  sleeve: Sleeve;
  targetSol: number;
}

function evaluateEntry(c: Curve, slot: number, pace: number): Candidate | null {
  if (c.complete || c.price <= 0) return null;
  if (slot < c.cooldownUntil) return null;
  if (pendingFor(c.mint, 'buy')) return null;
  if (slot - c.lastTradeSlot > 12) return null; // setup must be live
  const realSol = c.realQuote / LAMPORTS;
  const held = positions.get(c.mint);
  if (held === undefined && c.entries >= MAX_ENTRIES_PER_MINT) return null;

  const p60 = priceAgo(c, slot - 60, 90);
  const r60 = p60 > 0 ? c.price / p60 - 1 : 0;

  // Add-on tranche for a held position: setup still alive, price not far
  // past our average entry.
  if (held !== undefined) {
    if (slot - c.lastBuySlot < ADD_MIN_GAP_SLOTS) return null;
    if (held.sleeve === 'pace') return null; // pace trades stay small
    const avgPrice = Number(held.costLamports) / Number(held.tokens);
    const runup = avgPrice > 0 ? c.price / avgPrice - 1 : 0;
    if (held.sleeve === 'launch') {
      if (c.createdSlot === null || slot - c.createdSlot > 1000) return null;
      // Add only into strength: never average down a fading launch.
      if (realSol < 12 || r60 < 0.01 || runup < -0.01 || runup > 0.12) return null;
      // Finishing a proven launch position beats starting a new one.
      return { curve: c, score: 4.5, sleeve: 'launch', targetSol: LAUNCH_TARGET_SOL };
    }
    const w60 = windowStats(c, slot - 60);
    if (r60 < 0.008 || buyShare(w60) < 0.5 || runup > 0.05) return null;
    return { curve: c, score: 1, sleeve: 'burst', targetSol: BURST_TARGET_SOL };
  }

  // Hot launch: young, real money in fast, buy-dominated since creation.
  if (c.createdSlot !== null && slot - c.createdSlot <= LAUNCH_MAX_AGE) {
    const launchAge = slot - c.createdSlot;
    if (
      launchAge >= LAUNCH_MIN_AGE &&
      realSol >= LAUNCH_MIN_REAL_SOL &&
      realSol <= LAUNCH_MAX_REAL_SOL &&
      r60 >= 0.015 &&
      r60 <= 0.3
    ) {
      const sinceBirth = windowStats(c, c.createdSlot);
      const share = buyShare(sinceBirth);
      if (share >= LAUNCH_MIN_BUY_SHARE && sinceBirth.buyers >= LAUNCH_MIN_BUYERS && sinceBirth.trades >= 10) {
        const score = 3 + share + Math.min(realSol, 40) * 0.01 + Math.min(sinceBirth.buyers, 30) * 0.01;
        return { curve: c, score, sleeve: 'launch', targetSol: LAUNCH_TARGET_SOL };
      }
    }
    // A young coin that is not a hot launch is not a burst candidate either;
    // but it can still serve as a pace trade below if we are behind.
    if (pace === 0) return null;
  }

  const p220 = priceAgo(c, slot - 220, 160);
  if (p60 <= 0 || p220 <= 0) return null;
  const r220 = c.price / p220 - 1;
  const w220 = windowStats(c, slot - 220);
  const share220 = buyShare(w220);
  const vol220 = w220.buySol + w220.sellSol;
  // Unknown creation slot means the coin predates the window: a survivor.
  const age = c.createdSlot === null ? BURST_MIN_AGE + (slot - c.firstSeenSlot) : slot - c.createdSlot;

  if (
    age >= BURST_MIN_AGE &&
    realSol >= BURST_MIN_REAL_SOL &&
    realSol <= BURST_MAX_REAL_SOL &&
    r60 >= BURST_MIN &&
    r60 <= BURST_MAX &&
    r220 >= RUN220_MIN &&
    r220 <= RUN220_MAX &&
    share220 >= BURST_BUY_SHARE_220 &&
    vol220 >= BURST_MIN_VOL_220 &&
    vol220 <= BURST_MAX_VOL_220 &&
    w220.trades >= 8
  ) {
    const score = 1.5 + r60 * 2 + (share220 - 0.5) * 0.4 - Math.max(0, vol220 - 3) * 0.05;
    return { curve: c, score, sleeve: 'burst', targetSol: BURST_TARGET_SOL };
  }

  // Pace trades: only when behind the 20-coin pace, small and liquid.
  if (pace > 0 && realSol >= 8 && realSol <= 60 && w220.trades >= 6 && vol220 >= 0.5) {
    const ok =
      pace === 1
        ? r60 >= 0.01 && r60 <= 0.2 && r220 >= -0.1 && share220 >= 0.55
        : r60 >= -0.02 && r60 <= 0.3 && r220 >= -0.25 && share220 >= 0.45;
    if (ok) return { curve: c, score: 0.5 + r60, sleeve: 'pace', targetSol: PACE_TARGET_SOL };
  }
  return null;
}

function exitWanted(c: Curve, p: Position, slot: number): boolean {
  if (p.exitWanted) return true;
  const rules = EXIT_RULES[p.sleeve];
  const ret = estimatedReturn(c, p);
  if (ret > p.peakReturn) p.peakReturn = ret;
  const held = slot - p.openedSlot;
  if (ret <= rules.hardStop) return true;
  if (ret >= rules.takeProfit) return true;
  if (p.peakReturn >= rules.trailArm && ret <= p.peakReturn - rules.trailGiveback) return true;
  if (held >= rules.maxHoldSlots) return true;
  if (held >= rules.timeStopSlots && ret < rules.timeStopMinReturn) return true;
  if (held >= 70 && ret < -0.02 && p.sleeve !== 'launch') {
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
    pending.set(id, { mint, side: 'sell', decidedSlot: slot, sleeve: p.sleeve });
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
    // Pace trades must not crowd out a hot launch: keep one slot free
    // unless we are deep behind the 20-coin pace.
    if (cand.sleeve === 'pace' && held === undefined && pace < 2 && openCount >= maxOpenPositions - 1) continue;
    if (committed >= MAX_COMMITTED_SOL) break;

    const realSol = c.realQuote / LAMPORTS;
    const capSol = (realSol * maxOrderBps) / 10000;
    const alreadySol = held === undefined ? 0 : Number(held.costLamports) / LAMPORTS;
    const wantSol = Math.min(capSol * 0.96, cand.targetSol - alreadySol);
    if (wantSol < 0.02) continue; // below this, fees and the round-trip bar bite
    const spendSol = Math.min(wantSol, MAX_COMMITTED_SOL - committed);
    const lamports = BigInt(Math.floor(spendSol * LAMPORTS));
    if (lamports < 20_000_000n) continue;
    if (lamports + 200_000n > cashLamports) continue;

    const id = `o${++orderSeq}`;
    pending.set(id, { mint: c.mint, side: 'buy', decidedSlot: slot, sleeve: cand.sleeve });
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
          sleeve: pend?.sleeve ?? 'burst',
        });
      }
    }
    if (f.side === 'sell' && f.status === 'filled' && c !== undefined) {
      // Position removal is confirmed by the account snapshot; set the
      // cooldown now so we do not immediately re-chase the same setup.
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
        sleeve: 'burst',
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
