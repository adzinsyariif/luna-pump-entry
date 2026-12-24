// Luna Pump entry: deterministic dip-reclaim scalper for the pump.fun 6h replay.
//
// Idea, in one paragraph: most fresh bonding curves die quietly, the round-trip
// fee stack (protocol + creator on both sides, plus a fixed tx fee per order) is
// roughly 2.5% before slippage, and buying strength on these curves mostly
// provides exit liquidity to dumpers. The payoff shape that survived local
// grading is the opposite side: a coin that already proved real demand (deep
// real SOL reserve, so the 1%-of-reserve order cap still allows a meaningful
// ticket), capitulated far below its observed peak, and is now reclaiming as
// buyers step back in. Exits are mechanical and asymmetric: a wide take-profit
// and a trailing stop let the occasional full recovery run, a stop-loss and
// time stops cut the many that keep dying, and each coin is entered at most
// once (re-entries after a first exit graded as losers). Separately, small
// "probe" tickets on liquid, non-crashing coins pace the book toward the
// guardrail of round trips on at least 20 distinct coins, in case capitulation
// setups are scarce in a window.
//
// // Everything is a pure function of the batch stream: no clock, no randomness, no
// network, no files. The same replay therefore produces byte-identical orders.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- tunables -------------------------------------------------------------
// Primary setup ("dip-reclaim"): a coin that proved real demand (deep real
// reserve), capitulated far below its peak, and is now reclaiming. Buying
// strength on these curves mostly provides exit liquidity to dumpers; buying a
// deep capitulation once buyers step back in has the better payoff shape.
const DIP_MIN = -0.42; // price at least 42% below its observed peak
const RECLAIM_WINDOW = 100; // slots for the reclaim check
const RECLAIM_MIN = 0.04; // at least +4% over RECLAIM_WINDOW
const MIN_REAL = 12.0 * SOL; // demand was proven before the dump
const MAX_REAL = 85 * SOL;
const MAX_TICKET = 0.45 * SOL;
const MIN_TICKET = 0.02 * SOL;
const TAKE_PROFIT = 1.4; // value/cost ratio
const STOP_LOSS = 0.92;
const TRAIL_ARM = 1.12; // trailing stop arms once this green
const TRAIL_GIVEBACK = 0.92; // sell if value falls to 92% of its peak ratio
const TIME_STOP = 1600; // slots; exit a position that is not working by then
const HARD_TIME = 4000; // slots; exit regardless
const COOLDOWN = 2500; // slots before the same mint may be re-entered
const MAX_ENTRIES_PER_MINT = 1;

// Probe tickets: guardrail pacing, deliberately tiny and quick.
const PROBE_TARGET_DISTINCT = 24; // stop probing once this many coins were bought
const PROBE_TICKET = 0.012 * SOL; // above the 0.01 SOL round-trip floor
const PROBE_MIN_REAL = 3.0 * SOL; // so the 1% cap clears the ticket
const PROBE_GAP = 220; // minimum slots between probe buys
const PROBE_TP = 1.05;
const PROBE_SL = 0.95;
const PROBE_TIME = 600;
const PROBE_FAST = 50;

interface Sample {
  slot: number;
  price: number;
}
interface Flow {
  slot: number;
  buy: number;
  sell: number;
  n: number;
}
interface Coin {
  firstSlot: number;
  samples: Sample[];
  flows: Flow[];
  peakPrice: number;
  entries: number;
  cooldownUntil: number;
}
interface Held {
  entrySlot: number;
  peakRatio: number;
  probe: boolean;
  selling: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const boughtDistinct = new Set<string>();
let lastProbeSlot = -1_000_000;

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { firstSlot: slot, samples: [], flows: [], peakPrice: 0, entries: 0, cooldownUntil: 0 };
    coins.set(mint, c);
  }
  return c;
}

/** Price at or before `slot - back`, from the sampled history; null if too young. */
function priceAgo(c: Coin, slot: number, back: number): number | null {
  const target = slot - back;
  let found: number | null = null;
  for (const s of c.samples) {
    if (s.slot > target) break;
    found = s.price;
  }
  return found;
}

function flowSince(c: Coin, slot: number, back: number): { buy: number; sell: number; n: number } {
  let buy = 0;
  let sell = 0;
  let n = 0;
  for (const f of c.flows) {
    if (f.slot < slot - back) continue;
    buy += f.buy;
    sell += f.sell;
    n += f.n;
  }
  return { buy, sell, n };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold this batch's trades into per-coin flow + price samples. The shim has
    // already applied the batch, so state.curves holds post-batch reserves.
    const touched = new Set<string>();
    const batchFlow = new Map<string, Flow>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coinFor(e.mint, e.slot);
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      touched.add(e.mint);
      let f = batchFlow.get(e.mint);
      if (f === undefined) {
        f = { slot, buy: 0, sell: 0, n: 0 };
        batchFlow.set(e.mint, f);
      }
      const amt = Number(e.sol_amount);
      if (e.is_buy) f.buy += amt;
      else f.sell += amt;
      f.n += 1;
    }
    for (const mint of touched) {
      const c = coinFor(mint, slot);
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      const f = batchFlow.get(mint);
      if (f !== undefined) c.flows.push(f);
      if (curve.virtual_token_reserves > 0n) {
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const last = c.samples[c.samples.length - 1];
        if (last === undefined || slot - last.slot >= 8 || price !== last.price) {
          c.samples.push({ slot, price });
        }
        if (price > c.peakPrice) c.peakPrice = price;
      }
      // Prune history we can no longer query (keeps memory flat over 6h).
      while (c.samples.length > 2 && c.samples[1]!.slot < slot - 4000) c.samples.shift();
      while (c.flows.length > 0 && c.flows[0]!.slot < slot - 1200) c.flows.shift();
    }

    // Register fills we can see as positions (entry slot / probe flag bookkeeping
    // for positions the account now reports; pending buys were tagged at send).
    for (const mint of state.positions.keys()) {
      if (!held.has(mint)) held.set(mint, { entrySlot: slot, peakRatio: 1, probe: false, selling: false });
      boughtDistinct.add(mint);
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // ---- exits ------------------------------------------------------------
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      const h = held.get(mint);
      if (h === undefined || h.selling) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || curve.virtual_token_reserves === 0n) continue;
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const value = price * Number(pos.token_amount);
      const ratio = pos.cost_lamports > 0n ? value / Number(pos.cost_lamports) : 1;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const age = slot - h.entrySlot;
      const tp = h.probe ? PROBE_TP : TAKE_PROFIT;
      const sl = h.probe ? PROBE_SL : STOP_LOSS;
      const timeStop = h.probe ? PROBE_TIME : TIME_STOP;
      let exit = false;
      if (ratio >= tp || ratio <= sl) exit = true;
      else if (!h.probe && h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio * TRAIL_GIVEBACK) exit = true;
      else if (age >= HARD_TIME) exit = true;
      else if (age >= timeStop && ratio < 1.02) exit = true;
      if (!exit) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 2500 });
      h.selling = true;
      const c = coins.get(mint);
      if (c !== undefined) c.cooldownUntil = slot + COOLDOWN;
    }

    // ---- entries ----------------------------------------------------------
    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Positions we just decided to sell still occupy their slot this batch.

    interface Cand {
      mint: string;
      score: number;
      ticket: bigint;
    }
    const cands: Cand[] = [];
    if (slots > 0) {
      for (const mint of touched) {
        if (state.positions.has(mint) || held.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const c = coins.get(mint);
        if (c === undefined || c.entries >= MAX_ENTRIES_PER_MINT || slot < c.cooldownUntil) continue;
        const real = Number(curve.real_quote_reserves);
        if (real < MIN_REAL || real > MAX_REAL) continue;
        if (curve.virtual_token_reserves === 0n || c.peakPrice <= 0) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const dip = price / c.peakPrice - 1;
        if (dip > DIP_MIN) continue;
        const pRec = priceAgo(c, slot, RECLAIM_WINDOW);
        if (pRec === null || pRec <= 0) continue;
        const reclaim = price / pRec - 1;
        if (reclaim < RECLAIM_MIN) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < BigInt(MIN_TICKET)) continue;
        // Deeper capitulation + stronger reclaim + deeper curve rank first.
        const score = -dip * Math.min(reclaim, 0.25) * Math.log10(real / SOL + 1);
        const ticket = BigInt(Math.floor(Math.min(MAX_TICKET, Number(cap) * 0.95)));
        if (ticket < BigInt(MIN_TICKET)) continue;
        cands.push({ mint, score, ticket });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of cands) {
        if (slots <= 0 || orders.length >= maxOrders) break;
        if (free < cand.ticket + txFee) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: cand.ticket, max_slippage_bps: 2000 });
        free -= cand.ticket + txFee;
        slots -= 1;
        const c = coins.get(cand.mint)!;
        c.entries += 1;
        held.set(cand.mint, { entrySlot: slot, peakRatio: 1, probe: false, selling: false });
        boughtDistinct.add(cand.mint);
      }
    }

    // ---- probe pacing ------------------------------------------------------
    if (
      slots >= 2 && // keep headroom for a real setup
      orders.length < maxOrders &&
      boughtDistinct.size < PROBE_TARGET_DISTINCT &&
      slot - lastProbeSlot >= PROBE_GAP
    ) {
      let best: { mint: string; real: number } | null = null;
      for (const mint of touched) {
        if (state.positions.has(mint) || held.has(mint) || boughtDistinct.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const real = Number(curve.real_quote_reserves);
        if (real < PROBE_MIN_REAL || real > MAX_REAL) continue;
        const c = coins.get(mint);
        if (c === undefined || slot < c.cooldownUntil) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const pFast = priceAgo(c, slot, PROBE_FAST);
        if (pFast === null || price / pFast - 1 < -0.01) continue; // not falling
        const flow = flowSince(c, slot, 200);
        if (flow.buy < flow.sell) continue; // net buying, however mild
        if (best === null || real > best.real) best = { mint, real };
      }
      if (best !== null) {
        const cap = state.maxBuyLamports(best.mint);
        const ticket = BigInt(PROBE_TICKET);
        if (cap >= ticket && free >= ticket + txFee) {
          orders.push({ side: 'buy', mint: best.mint, quote_lamports: ticket, max_slippage_bps: 2000 });
          lastProbeSlot = slot;
          const c = coins.get(best.mint)!;
          c.entries += 1;
          held.set(best.mint, { entrySlot: slot, peakRatio: 1, probe: true, selling: false });
          boughtDistinct.add(best.mint);
        }
      }
    }

    return orders;
  },
});
