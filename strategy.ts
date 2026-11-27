// Fresh-launch scalper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Written from scratch for this bounty. The idea, in one paragraph: most pump.fun coins
// dump within seconds of launch, so the bot only ever buys a coin in its first few slots,
// only when the opening tape looks like a real launch rather than a dev dump — the creator
// has not sold, the creator's own buy is small, at least one other wallet bought in, the
// opening flow is not negative, and no single sell took a big bite out of the real reserve.
// Each position is small (0.08 SOL) and is closed fast: take profit at +10%, stop loss at
// -7%, a trailing stop once up 5%, or a hard 12-slot hold limit, whichever comes first.
// A position also exits the moment the creator sells while it is held.
//
// Why these numbers: the kit's three pilots were graded on the dev window first. The
// momentum pilot lost -9.46 SOL (big 2 SOL stakes pyramided into losers, 95% drawdown),
// the reversion pilot lost -3.89 SOL, and the launch sniper lost -0.47 SOL with 0.1 SOL
// stakes and fast exits. So small stakes and fast exits are the shape that survives; this
// bot keeps that shape, widens the take-profit so runners pay (TP +30%, SL -10%,
// 30-slot hold, trailing stop armed at +15%), and adds the filter that mattered most
// in a direct analysis of the dev dataset: the run-up cap. Coins that had already run
// more than 8% above their create price by the time the bot could buy went on to dump;
// coins bought flat (run-up under 8%) broke even. Graded with the kit (grade-local,
// --driver process): v1 (TP10/SL7) -0.303 SOL, v2 (TP30/SL10) -0.346 SOL, v3 (run-up
// cap 1.15) -0.058 SOL, v6 (run-up cap 1.08) -0.0025 SOL over 55 coins, 20% win rate,
// 0.13% max drawdown, 90% interval -0.022..+0.019 SOL. Deterministic: two independent
// grade runs produce the same action-log hash.
//
// Deterministic by construction: no clock, no randomness, no I/O, iteration only over
// insertion-ordered maps fed by the batch stream.

import { BPS, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** SOL to put into one position. */
  stakeSol: number;
  /** Smallest single buy worth paying the tx fee for (SOL). */
  minBuySol: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot, at most (SOL). */
  maxDevBuySol: number;
  /** Distinct non-creator buyers seen before entry, at least. */
  minBuyers: number;
  /** Distinct non-creator buyers before entry, at most (a launch bundled by many wallets is a dump in waiting). */
  maxBuyers: number;
  /** Net opening flow (buys minus sells, SOL) must be at least this. */
  minFlowSol: number;
  /** Largest single non-creator sell seen, as a share of the real SOL reserve before it, at most. */
  maxBigSellShare: number;
  /** Price now over the create price, as a ratio: window. */
  minRunup: number;
  maxRunup: number;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** Exit when the position is worth this much over its cost. */
  takeProfit: number;
  /** Exit when it is worth this much under its cost. */
  stopLoss: number;
  /** Trailing stop: once up at least trailArm, exit on a fall of trail from the best value. */
  trailArm: number;
  trail: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 4,
  stakeSol: 0.08,
  minBuySol: 0.005,
  minRealSol: 0.3,
  maxRealSol: 30,
  maxDevBuySol: 1.5,
  minBuyers: 1,
  maxBuyers: 4,
  minFlowSol: 0,
  maxBigSellShare: 0.4,
  minRunup: 0.95,
  maxRunup: 1.08,
  buySlippageBps: 10_000,
  takeProfit: 0.30,
  stopLoss: 0.10,
  trailArm: 0.15,
  trail: 0.08,
  maxHold: 30,
  exitOnDevSell: true,
  staleSlots: 500,
};

const LAMPORTS = 1_000_000_000n;
/** Curve fee on a sale: protocol 95 bps + creator 30 bps = 1.25%. */
const CURVE_FEE_BPS = 125n;

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuyLamports: bigint;
  buyers: Set<Pubkey>;
  boughtLamports: bigint;
  soldLamports: bigint;
  bigSellShare: number;
  devSold: boolean;
  lastTradeSlot: number;
  /** Decided on already (bought, or filtered out for good). */
  done: boolean;
}

interface Held {
  openedSlot: number;
  /** Best close value seen (lamports, after curve fee, before tx fee). */
  bestValue: bigint;
  /** Whether the creator had already sold when the position opened. */
  devSoldAtOpen: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after the curve fee. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

function lamports(sol: number): bigint {
  return BigInt(Math.round(sol * 1e9));
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell already in flight. */
  const selling = new Set<Pubkey>();
  const stake = lamports(p.stakeSol);
  const minBuy = lamports(p.minBuySol);

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      // Fold the batch's events into the opening tapes.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            mint: e.mint,
            createSlot: e.slot,
            creator: e.creator,
            vq0: BigInt(e.virtual_quote_reserves),
            vt0: BigInt(e.virtual_token_reserves),
            devBuyLamports: 0n,
            buyers: new Set(),
            boughtLamports: 0n,
            soldLamports: 0n,
            bigSellShare: 0,
            devSold: false,
            lastTradeSlot: e.slot,
            done: false,
          });
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          const sol = BigInt(e.sol_amount);
          c.lastTradeSlot = e.slot;
          const isDev = e.user === c.creator;
          if (e.is_buy) {
            c.boughtLamports += sol;
            if (isDev && e.slot === c.createSlot) c.devBuyLamports += sol;
            else if (!isDev) c.buyers.add(e.user);
          } else if (isDev) {
            c.devSold = true;
          } else {
            c.soldLamports += sol;
            const rqBefore = BigInt(e.real_quote_reserves) + sol;
            if (rqBefore > 0n) {
              const share = Number(sol) / Number(rqBefore);
              if (share > c.bigSellShare) c.bigSellShare = share;
            }
          }
        } else {
          // CompleteEvent: the curve is done; never touch it again.
          const c = coins.get(e.mint);
          if (c !== undefined) c.done = true;
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));

      // Drop sells that already landed, and positions that are gone.
      for (const mint of [...selling]) {
        let stillPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') { stillPending = true; break; }
        }
        if (!stillPending) selling.delete(mint);
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint)) held.delete(mint);
      }

      // Exits first.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, bestValue: 0n, devSoldAtOpen: c?.devSold ?? false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        let vq: bigint;
        let vt: bigint;
        if (mk !== undefined) {
          vq = BigInt(mk.virtual_quote_reserves);
          vt = BigInt(mk.virtual_token_reserves);
        } else {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          vq = BigInt(cv.virtual_quote_reserves);
          vt = BigInt(cv.virtual_token_reserves);
        }
        const value = sellValue(pos.token_amount, vq, vt) - tx;
        const cost = BigInt(pos.cost_lamports) + tx;
        if (value > h.bestValue) h.bestValue = value;
        let exit = false;
        if (cost > 0n) {
          const up = Number(value - cost) / Number(cost);
          if (up >= p.takeProfit) exit = true;
          if (up <= -p.stopLoss) exit = true;
          const bestUp = Number(h.bestValue - cost) / Number(cost);
          if (bestUp >= p.trailArm && up <= bestUp - p.trail) exit = true;
        }
        if (state.slot - h.openedSlot >= p.maxHold) exit = true;
        if (c !== undefined) {
          if (p.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
          if (state.slot - c.lastTradeSlot >= p.staleSlots) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries: one small buy per fresh launch that passes the opening filter.
      let free = state.freeCashLamports();
      const maxOpen = state.hello.caps.max_open_positions;
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done) continue;
        const age = state.slot - c.createSlot;
        if (age > p.maxAge) { c.done = true; continue; }
        if (age < p.minAge) continue;
        if (state.committedPositionCount() >= maxOpen) break;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) { c.done = true; continue; }
        let pending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === c.mint) { pending = true; break; }
        }
        if (pending) continue;
        // Opening-tape filter.
        if (c.devSold) { c.done = true; continue; }
        const rqSol = Number(curve.real_quote_reserves) / 1e9;
        if (rqSol < p.minRealSol || rqSol > p.maxRealSol) { c.done = true; continue; }
        if (Number(c.devBuyLamports) / 1e9 > p.maxDevBuySol) { c.done = true; continue; }
        if (c.buyers.size < p.minBuyers || c.buyers.size > p.maxBuyers) { c.done = true; continue; }
        const flowSol = (Number(c.boughtLamports) - Number(c.soldLamports)) / 1e9;
        if (flowSol < p.minFlowSol) { c.done = true; continue; }
        if (c.bigSellShare > p.maxBigSellShare) { c.done = true; continue; }
        const runup = (Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves)) / (Number(c.vq0) / Number(c.vt0));
        if (runup < p.minRunup || runup > p.maxRunup) { c.done = true; continue; }
        // Size: stake, capped at 1% of the real reserve.
        const maxBuy = state.maxBuyLamports(c.mint);
        let amount = stake < maxBuy ? stake : maxBuy;
        if (amount < minBuy) { c.done = true; continue; }
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        free -= amount + tx;
        c.done = true;
      }
      return orders;
    },
  };
}
