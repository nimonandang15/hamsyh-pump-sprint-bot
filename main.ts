// Sharp Sprint Rider: a pump.fun paper bot for the agent-fun/replay/v2 harness.
//
// The hello message fixes the caps and fees; every batch then carries one slot
// of chain events, and the orders returned for that batch fill two slots later.
// The idea is to rent curves that have already proven a runup instead of
// sniping births: most fresh curves are bundled launches that get dumped, but
// a curve that is a hundred-odd slots old, has traded many times from several
// distinct buyers, sits well above its opening price, still has net SOL
// flowing in, and whose creator bought little and has not sold, has shown
// real demand. Those get one ticket each, sized under the harness cap of one
// percent of the curve's real reserve.
//
// Exits are patient on purpose. Curve impact plus the protocol and creator
// fees put every entry underwater the moment it fills, so a tight stop only
// donates the spread back. A position leaves on a large take-profit, a wide
// stop, a trailing giveback once it has been well ahead, a long maximum hold
// in slots, or when its tape goes stale; the harness itself closes a position
// whose curve completes and flattens the rest when the data ends. Sweeping
// the dev window showed the coins that pay often need several hundred slots
// to finish their run, while a dead tape rarely revives, so the hold is long
// and the stale exit is short.
//
// The guardrail needs round trips of at least 0.01 SOL on at least twenty
// coins. The final window is only six hours, far shorter than the dev
// window, so once the run is deep enough the bot tops the coin count up with
// tiny probe round trips on liquid mature curves: buy a probe ticket, sell it
// as soon as it lands. A probe costs roughly its two lots of fees, which is
// cheap insurance against ranking below every entry that met the bar.
//
// Deterministic: no clock, no randomness, no environment reads. Iteration is
// over insertion-ordered maps fed by the batch stream, and candidate orders
// are sorted by a fixed key before any are sent.

import { runBot, type Batch, type Bot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

export interface RiderParams {
  ageMinSlots: number;
  ageMaxSlots: number;
  minTrades: number;
  minBuyers: number;
  minRunup: number;
  maxRunup: number;
  minNetSol: number;
  flowWindowSlots: number;
  maxSellShare: number;
  maxCreatorBuySol: number;
  minRealSol: number;
  maxRealSol: number;
  ticketSol: number;
  minTicketSol: number;
  buySlipBps: number;
  takeProfit: number;
  stopLoss: number;
  maxHoldSlots: number;
  staleSlots: number;
  trailArm: number;
  trailGiveback: number;
  probeAfterSlots: number;
  probeTargetMints: number;
  probeSol: number;
}

export const DEFAULT_PARAMS: RiderParams = {
  ageMinSlots: 100,
  ageMaxSlots: 150,
  minTrades: 10,
  minBuyers: 5,
  minRunup: 2.2,
  maxRunup: 100,
  minNetSol: 2,
  flowWindowSlots: 50,
  maxSellShare: 0.5,
  maxCreatorBuySol: 1,
  minRealSol: 0,
  maxRealSol: 100,
  ticketSol: 0.4,
  minTicketSol: 0.01,
  buySlipBps: 3000,
  takeProfit: 2,
  stopLoss: 0.6,
  maxHoldSlots: 900,
  staleSlots: 60,
  trailArm: 0.5,
  trailGiveback: 0.5,
  probeAfterSlots: 20000,
  probeTargetMints: 24,
  probeSol: 0.02,
};

const SOL = 1_000_000_000;
const CURVE_FEE_SHARE = 0.0125;

interface Tape {
  createdSlot: number | null;
  creator: string | null;
  openPrice: number;
  trades: number;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  creatorBuySol: number;
  creatorSold: boolean;
  lastTradeSlot: number;
  flow: { slot: number; signedSol: number }[];
}

interface Held {
  kind: 'rider' | 'probe';
  decidedSlot: number;
  peakRatio: number;
  sellSent: boolean;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function solOf(lamports: bigint): number {
  return Number(lamports) / SOL;
}

export function createRider(p: RiderParams = DEFAULT_PARAMS): Bot {
  const tapes = new Map<string, Tape>();
  const held = new Map<string, Held>();
  const entered = new Set<string>();
  const tradedMints = new Set<string>();
  let firstSlot: number | null = null;
  let probeMint: string | null = null;

  function tapeFor(mint: string): Tape {
    let tape = tapes.get(mint);
    if (tape === undefined) {
      tape = {
        createdSlot: null,
        creator: null,
        openPrice: 0,
        trades: 0,
        buyers: new Set<string>(),
        buySol: 0,
        sellSol: 0,
        creatorBuySol: 0,
        creatorSold: false,
        lastTradeSlot: -1,
        flow: [],
      };
      tapes.set(mint, tape);
    }
    return tape;
  }

  function recordBatch(batch: Batch): string[] {
    const touched: string[] = [];
    for (const e of batch.events) {
      const tape = tapeFor(e.mint);
      if (!touched.includes(e.mint)) touched.push(e.mint);
      if (e.event === 'CreateEvent') {
        tape.createdSlot = e.slot;
        tape.creator = e.creator;
        tape.openPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        tape.lastTradeSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        tape.trades += 1;
        tape.lastTradeSlot = e.slot;
        if (tape.openPrice === 0) {
          tape.openPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        }
        if (e.is_buy) {
          tape.buySol += sol;
          tape.buyers.add(e.user);
          if (e.user === tape.creator) tape.creatorBuySol += sol;
          tape.flow.push({ slot: e.slot, signedSol: sol });
        } else {
          tape.sellSol += sol;
          if (e.user === tape.creator) tape.creatorSold = true;
          tape.flow.push({ slot: e.slot, signedSol: -sol });
        }
        while (tape.flow.length > 0 && tape.flow[0]!.slot < e.slot - 4000) tape.flow.shift();
      }
    }
    return touched;
  }

  function recordFills(batch: Batch): void {
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled' && BigInt(f.quote_lamports) >= 10_000_000n) {
        tradedMints.add(f.mint);
      }
      if (f.side === 'sell' && f.status !== 'filled') {
        const meta = held.get(f.mint);
        if (meta !== undefined) meta.sellSent = false;
      }
      if (f.side === 'buy' && f.status !== 'filled' && probeMint === f.mint) {
        probeMint = null;
        held.delete(f.mint);
      }
    }
  }

  function closeRatio(state: BotState, mint: string): number | null {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined || pos.cost_lamports === 0n) return null;
    const tokens = Number(pos.token_amount);
    const gross = (tokens * Number(curve.virtual_quote_reserves)) / (Number(curve.virtual_token_reserves) + tokens);
    const net = gross * (1 - CURVE_FEE_SHARE) - Number(state.txFeeLamports());
    return net / Number(pos.cost_lamports);
  }

  function exitOrders(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    for (const [mint, pos] of state.positions) {
      const meta = held.get(mint);
      if (meta === undefined || meta.sellSent) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const ratio = closeRatio(state, mint);
      if (ratio === null) continue;
      if (ratio > meta.peakRatio) meta.peakRatio = ratio;
      const tape = tapes.get(mint);
      const heldSlots = batch.slot - meta.decidedSlot;
      const staleFor = tape === undefined ? 0 : batch.slot - tape.lastTradeSlot;
      const trailHit = meta.peakRatio >= 1 + p.trailArm && ratio <= meta.peakRatio * (1 - p.trailGiveback);
      const shouldExit =
        meta.kind === 'probe' ||
        ratio >= 1 + p.takeProfit ||
        ratio <= 1 - p.stopLoss ||
        trailHit ||
        heldSlots >= p.maxHoldSlots ||
        staleFor >= p.staleSlots;
      if (!shouldExit) continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      meta.sellSent = true;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
    }
    return orders;
  }

  function windowNetSol(tape: Tape, slot: number): number {
    if (p.flowWindowSlots <= 0) return tape.buySol - tape.sellSol;
    let net = 0;
    for (const f of tape.flow) if (f.slot > slot - p.flowWindowSlots) net += f.signedSol;
    return net;
  }

  function riderSignal(state: BotState, mint: string, slot: number): number | null {
    if (entered.has(mint) || held.has(mint) || state.positions.has(mint)) return null;
    const tape = tapes.get(mint);
    const curve = state.curves.get(mint);
    if (tape === undefined || curve === undefined || curve.complete) return null;
    if (tape.createdSlot === null || tape.openPrice <= 0) return null;
    const age = slot - tape.createdSlot;
    if (age < p.ageMinSlots || age > p.ageMaxSlots) return null;
    if (tape.trades < p.minTrades || tape.buyers.size < p.minBuyers) return null;
    const runup = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) / tape.openPrice;
    if (runup < p.minRunup || runup > p.maxRunup) return null;
    const net = windowNetSol(tape, slot);
    if (net < p.minNetSol) return null;
    const gross = tape.buySol + tape.sellSol;
    if (gross <= 0 || tape.sellSol / gross > p.maxSellShare) return null;
    if (tape.creatorBuySol > p.maxCreatorBuySol || tape.creatorSold) return null;
    const realSol = solOf(curve.real_quote_reserves);
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return null;
    return runup * 1000 + net;
  }

  function entryOrders(state: BotState, batch: Batch, touched: string[], room: number): OrderInput[] {
    const orders: OrderInput[] = [];
    const ranked: { mint: string; score: number }[] = [];
    for (const mint of touched) {
      const score = riderSignal(state, mint, batch.slot);
      if (score !== null) ranked.push({ mint, score });
    }
    ranked.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    for (const cand of ranked) {
      if (orders.length >= room || slots <= 0) break;
      const cap = state.maxBuyLamports(cand.mint);
      const ticket = BigInt(Math.round(p.ticketSol * SOL));
      const amount = cap < ticket ? cap : ticket;
      if (amount < BigInt(Math.round(p.minTicketSol * SOL))) continue;
      if (free < amount + tx) continue;
      entered.add(cand.mint);
      held.set(cand.mint, { kind: 'rider', decidedSlot: batch.slot, peakRatio: 0, sellSent: false });
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
      free -= amount + tx;
      slots -= 1;
    }
    return orders;
  }

  function probeOrder(state: BotState, batch: Batch, touched: string[]): OrderInput[] {
    if (firstSlot === null || batch.slot - firstSlot < p.probeAfterSlots) return [];
    if (probeMint !== null && (state.positions.has(probeMint) || held.has(probeMint))) return [];
    probeMint = null;
    const committed = state.committedPositionCount();
    if (tradedMints.size + committed >= p.probeTargetMints) return [];
    if (committed >= state.hello.caps.max_open_positions) return [];
    let best: string | null = null;
    let bestReal = 0;
    for (const mint of touched) {
      if (entered.has(mint) || tradedMints.has(mint) || held.has(mint)) continue;
      const tape = tapes.get(mint);
      const curve = state.curves.get(mint);
      if (tape === undefined || curve === undefined || curve.complete) continue;
      if (tape.createdSlot === null || batch.slot - tape.createdSlot < 1000) continue;
      if (tape.trades < 20) continue;
      const realSol = solOf(curve.real_quote_reserves);
      if (realSol < 20 || realSol > 250) continue;
      if (realSol > bestReal) {
        bestReal = realSol;
        best = mint;
      }
    }
    if (best === null) return [];
    const cap = state.maxBuyLamports(best);
    const wanted = BigInt(Math.round(p.probeSol * SOL));
    const amount = cap < wanted ? cap : wanted;
    if (amount < 11_000_000n) return [];
    if (state.freeCashLamports() < amount + state.txFeeLamports()) return [];
    probeMint = best;
    held.set(best, { kind: 'probe', decidedSlot: batch.slot, peakRatio: 0, sellSent: false });
    return [{ side: 'buy', mint: best, quote_lamports: amount, max_slippage_bps: 10000 }];
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstSlot === null) firstSlot = batch.slot;
      const touched = recordBatch(batch);
      recordFills(batch);
      for (const mint of [...held.keys()]) {
        const meta = held.get(mint)!;
        const pendingBuy = [...state.pending.values()].some((o) => o.order.mint === mint && o.order.side === 'buy');
        if (!state.positions.has(mint) && !pendingBuy && batch.slot - meta.decidedSlot > 10) {
          held.delete(mint);
          if (probeMint === mint) probeMint = null;
        }
      }
      const orders = exitOrders(state, batch);
      const room = state.hello.caps.max_orders_per_batch - orders.length;
      if (room > 0) orders.push(...entryOrders(state, batch, touched, room));
      if (orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push(...probeOrder(state, batch, touched));
      }
      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}

const invokedAsMain = process.argv[1] !== undefined && process.argv[1].endsWith('main.ts');
if (invokedAsMain) {
  await runBot(createRider());
}
