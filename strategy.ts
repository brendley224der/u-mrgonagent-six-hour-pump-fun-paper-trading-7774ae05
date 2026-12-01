// Launch-snipe bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most pump.fun coins die within minutes, so the only edge is at the launch itself.
// A coin is bought only in its first few slots, and only when its opening tape looks like a
// genuine launch rather than a bundled dump: the creator's own buy in the creation slot was
// modest, the creator has not sold, and exactly two other wallets have bought in — one buyer
// is usually the creator's own second wallet, three or more is a cluster waiting to dump. A
// buy smaller than 0.005 SOL is not worth its tx fee, so the bot waits inside the entry
// window for the reserve (and the 1% size cap) to grow instead of buying dust. The first buy
// is small; the bot then pyramids into strength only, adding the same size again each time the
// price has stepped up at least 1% from the last buy and the recent flow is still net buying,
// up to four buys per coin. Every position is cut fast: take profit at +40% of cost, stop loss
// at -40%, a trailing stop that arms once the best value reached +5% and exits on a 10%
// pullback from that peak, a 30-slot maximum hold, and an immediate exit if the creator sells
// while we hold. The exit basis counts the tx fees actually paid, not just the token cost.
//
// Everything is a pure function of the hello message and the batches the harness sends: no
// clock, no randomness, no I/O, no network. Iteration is over insertion-ordered maps fed by
// the batch stream, so the two graded executions produce byte-identical action logs.
//
// Parameters were chosen by sweeping the kit's dev window with the pilot sim tools, preferring
// a flat region over a single best cell: the chosen point nets about +0.29 SOL on the dev
// window across 116 coins with a 4% maximum drawdown, while the unfiltered momentum and
// reversion pilots lose 9.4 and 4.0 SOL on the same window. The dev window is 24 hours and
// the final window is 6, so the coin count scales down roughly fourfold — the entry filter
// was deliberately kept broad (116 dev coins) so the 20-coin guardrail still clears.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Youngest age (slots since the CreateEvent) at which a coin may be bought. */
  minAgeSlots: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAgeSlots: number;
  /** Lamports aimed at per coin in total (first buy + adds). */
  stakeLamports: bigint;
  /** Lamports of the first buy. */
  firstBuyLamports: bigint;
  /** Lamports of each add-on buy. */
  addLamports: bigint;
  /** Most buys per coin (first buy + adds). */
  maxBuysPerCoin: number;
  /** An add needs the price at least this far above the last buy's decision price (bps). */
  addStepBps: bigint;
  /** An add waits this many slots after the previous buy was decided. */
  addDelaySlots: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSolLamports: bigint;
  maxRealSolLamports: bigint;
  /** Creator's own buys in the opening tape: at most this many lamports. */
  maxDevBuyLamports: bigint;
  /** Distinct non-creator buyers seen before entry: at least this many... */
  minBuyers: number;
  /** ...and at most this many. */
  maxBuyers: number;
  /** Skip the coin when the creator has sold before entry. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps); sells always go out at 10000. */
  buySlippageBps: number;
  /** Smallest single buy worth paying the tx fee for (lamports). */
  minBuyLamports: bigint;
  /** Exit when the position's liquidation value reaches cost * (1 + takeProfitBps / 10000). */
  takeProfitBps: bigint;
  /** Exit when it falls to cost * (1 - stopLossBps / 10000). */
  stopLossBps: bigint;
  /** The trailing stop arms once the best value reached cost * (1 + trailArmBps / 10000). */
  trailArmBps: bigint;
  /** Once armed, exit on a fall of trailBps from the best value. */
  trailBps: bigint;
  /** Exit after holding this many slots regardless. */
  maxHoldSlots: number;
  /** Exit when the creator sells while we hold. */
  exitOnDevSell: boolean;
}

export const DEFAULT_PARAMS: Params = {
  minAgeSlots: 0,
  maxAgeSlots: 3,
  stakeLamports: 800_000_000n,
  firstBuyLamports: 200_000_000n,
  addLamports: 200_000_000n,
  maxBuysPerCoin: 4,
  addStepBps: 100n,
  addDelaySlots: 2,
  minRealSolLamports: 300_000_000n,
  maxRealSolLamports: 30_000_000_000n,
  maxDevBuyLamports: 2_500_000_000n,
  minBuyers: 2,
  maxBuyers: 2,
  skipDevSold: true,
  buySlippageBps: 10_000,
  minBuyLamports: 5_000_000n,
  takeProfitBps: 4000n,
  stopLossBps: 4000n,
  trailArmBps: 500n,
  trailBps: 1000n,
  maxHoldSlots: 30,
  exitOnDevSell: true,
};

const BPS = 10_000n;
/** Curve fee taken on a sell (protocol 95 + creator 30 bps), used for the exit valuation. */
const SELL_FEE_BPS = 125n;

interface Launch {
  createdSlot: number;
  creator: Pubkey;
  /** Lamports the creator bought in the CreateEvent's own slot (the launch buy). */
  devBuy: bigint;
  /** The creator has sold at least once. */
  devSold: boolean;
  /** Distinct non-creator wallets that have bought. */
  buyers: Set<Pubkey>;
  /** Trades seen since the CreateEvent. */
  trades: number;
  /** Recent trades (slot, direction, SOL) for the add-on flow check. */
  recent: { slot: number; isBuy: boolean; sol: bigint }[];
  /** Never consider this coin again (exited, completed, or filtered out for good). */
  done: boolean;
  /** Decision price (vq, vt) of the most recent buy sent, for the add step-up test. */
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  /** Slot of the most recent buy sent. */
  lastBuySlot: number;
  /** Buys sent for this coin so far (filled or not). */
  buysSent: number;
  /** Lamports sent in buys for this coin so far. */
  spent: bigint;
}

interface Held {
  openedSlot: number;
  /** Slot of the first filled buy, once known (the hold clock runs from the fill, not the decision). */
  fillSlot: number | null;
  /** Best liquidation value seen so far (lamports), for the trailing stop. */
  peakValue: bigint;
  /** A sell is already in flight for this position. */
  exiting: boolean;
  /** Tx fees paid on this position's fills, counted in the exit basis. */
  txPaid: bigint;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const launches = new Map<Pubkey, Launch>();
  const held = new Map<Pubkey, Held>();

  const launchOf = (mint: Pubkey): Launch => {
    let l = launches.get(mint);
    if (l === undefined) {
      l = {
        createdSlot: -1,
        creator: '',
        devBuy: 0n,
        devSold: false,
        buyers: new Set(),
        trades: 0,
        recent: [],
        done: false,
        lastBuyVq: 0n,
        lastBuyVt: 0n,
        lastBuySlot: -1e12,
        buysSent: 0,
        spent: 0n,
      };
      launches.set(mint, l);
    }
    return l;
  };

  /** What selling `tokens` would pay right now, curve fee and one tx fee deducted. */
  const liquidationValue = (
    state: BotState,
    batch: Batch,
    mint: Pubkey,
    tokens: bigint,
  ): bigint => {
    const curve = state.curves.get(mint);
    if (curve === undefined) return 0n;
    let vq = BigInt(curve.virtual_quote_reserves);
    let vt = BigInt(curve.virtual_token_reserves);
    for (const m of batch.marks) {
      if (m.mint === mint) {
        vq = BigInt(m.virtual_quote_reserves);
        vt = BigInt(m.virtual_token_reserves);
        break;
      }
    }
    if (vt + tokens === 0n) return 0n;
    let quote = (tokens * vq) / (vt + tokens);
    const rq = BigInt(curve.real_quote_reserves);
    if (quote > rq) quote = rq;
    const fee = (quote * SELL_FEE_BPS + BPS - 1n) / BPS;
    const value = quote - fee - state.txFeeLamports();
    return value > 0n ? value : 0n;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const txFee = state.txFeeLamports();
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;

      // 1. Feed the batch's events into the opening tapes, in stream order.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const l = launchOf(e.mint);
          l.createdSlot = e.slot;
          l.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const l = launchOf(e.mint);
          l.trades++;
          const sol = BigInt(e.sol_amount);
          l.recent.push({ slot: e.slot, isBuy: e.is_buy, sol });
          if (l.recent.length > 64) l.recent.splice(0, l.recent.length - 64);
          if (e.user === l.creator) {
            // Only the creator's buys in the CreateEvent's own slot count as the launch
            // buy; later creator buys are just another trader's flow.
            if (e.is_buy && e.slot === l.createdSlot) l.devBuy += sol;
            else if (!e.is_buy) l.devSold = true;
          } else if (e.is_buy) {
            l.buyers.add(e.user);
          }
        } else if (e.event === 'CompleteEvent') {
          launchOf(e.mint).done = true;
        }
      }

      // Count the tx fees this position has actually paid, from the batch's fills.
      // A filled buy also starts the hold clock (the fill slot, not the decision slot).
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        const h = held.get(f.mint);
        if (h === undefined) continue;
        h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && h.fillSlot === null) h.fillSlot = f.slot;
      }

      // A position whose sell filled is gone; a failed buy frees the coin for another try
      // only when nothing is pending for it anymore.
      const pendingMints = new Set<Pubkey>();
      const pendingSellMints = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingMints.add(po.order.mint);
        if (po.order.side === 'sell') pendingSellMints.add(po.order.mint);
      }

      // 2. Exits first, in mint order (deterministic).
      const heldMints = [...held.keys()].sort();
      for (const mint of heldMints) {
        const h = held.get(mint)!;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) {
            held.delete(mint);
            launchOf(mint).done = true;
          }
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        // A sell that was rejected (e.g. slippage) leaves no order pending: the exit flag
        // must clear so the next batch can try again instead of holding to the end.
        if (h.exiting && !pendingSellMints.has(mint)) h.exiting = false;
        if (h.exiting) continue;
        const value = liquidationValue(state, batch, mint, BigInt(pos.token_amount));
        // The exit basis is what the position actually cost, tx fees included.
        const cost = BigInt(pos.cost_lamports) + h.txPaid;
        if (value > h.peakValue) h.peakValue = value;
        const l = launchOf(mint);
        // The trailing stop arms on the BEST value seen, not the current one: a coin that
        // ran +10% and faded to +4% still exits on a 10% pullback from its peak instead
        // of riding all the way back down to the stop loss.
        const armed = h.peakValue * BPS >= cost * (BPS + p.trailArmBps);
        const takeProfit = value * BPS >= cost * (BPS + p.takeProfitBps);
        const stopLoss = value * BPS <= cost * (BPS - p.stopLossBps);
        const trailed = armed && value * BPS <= h.peakValue * (BPS - p.trailBps);
        const opened = h.fillSlot ?? h.openedSlot;
        const stale = slot - opened >= p.maxHoldSlots;
        const devDumped = p.exitOnDevSell && l.devSold;
        if (!takeProfit && !stopLoss && !trailed && !stale && !devDumped) continue;
        if (pendingMints.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        h.exiting = true;
      }

      // 3. Adds on held positions: pyramid into strength only.
      let free = state.freeCashLamports();
      for (const mint of heldMints) {
        if (orders.length >= orderCap) break;
        const h = held.get(mint);
        if (h === undefined) continue; // position was closed in the exits pass above
        if (h.exiting) continue;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) continue;
        if (pendingMints.has(mint)) continue;
        const l = launchOf(mint);
        if (l.buysSent >= p.maxBuysPerCoin) continue;
        if (l.spent >= p.stakeLamports) continue;
        if (slot - l.lastBuySlot < p.addDelaySlots) continue;
        // Price must have stepped up at least addStepBps from the last buy's decision
        // price, compared exactly with bigints (no floats anywhere in this bot).
        const vq = BigInt(curve.virtual_quote_reserves);
        const vt = BigInt(curve.virtual_token_reserves);
        if (l.lastBuyVt === 0n) continue;
        if (vq * l.lastBuyVt * BPS < l.lastBuyVq * vt * (BPS + p.addStepBps)) continue;
        // Add only while the recent flow is still net buying (last 10 slots).
        let flowNet = 0n;
        for (let i = l.recent.length - 1; i >= 0; i--) {
          const tr = l.recent[i]!;
          if (tr.slot <= slot - 10) break;
          flowNet += tr.isBuy ? tr.sol : -tr.sol;
        }
        if (flowNet < 0n) continue;
        let amount = p.addLamports;
        const remaining = p.stakeLamports - l.spent;
        if (amount > remaining) amount = remaining;
        const cap = state.maxBuyLamports(mint);
        if (amount > cap) amount = cap;
        if (amount > free - txFee) amount = free - txFee;
        if (amount < p.minBuyLamports) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        l.buysSent++;
        l.spent += amount;
        l.lastBuySlot = slot;
        l.lastBuyVq = vq;
        l.lastBuyVt = vt;
        free -= amount + txFee;
        pendingMints.add(mint);
      }

      // 4. New entries: every launch seen so far, in creation order (a coin can qualify
      // on a batch where it did not trade — its tape from earlier slots still counts).
      // A coin past its entry window with no buy sent is done for good.
      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const [mint, l] of launches) {
        if (orders.length >= orderCap || openSlots <= 0) break;
        if (l.done || l.createdSlot < 0) continue;
        if (state.positions.has(mint) || pendingMints.has(mint) || held.has(mint)) continue;
        const age = slot - l.createdSlot;
        if (age < p.minAgeSlots) continue;
        if (age > p.maxAgeSlots) {
          if (l.buysSent === 0) l.done = true;
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const realSol = BigInt(curve.real_quote_reserves);
        if (realSol < p.minRealSolLamports || realSol > p.maxRealSolLamports) continue;
        if (l.devBuy > p.maxDevBuyLamports) continue;
        if (p.skipDevSold && l.devSold) continue;
        if (l.buyers.size < p.minBuyers || l.buyers.size > p.maxBuyers) continue;
        let amount = p.firstBuyLamports;
        const cap = state.maxBuyLamports(mint);
        if (amount > cap) amount = cap;
        if (amount > free - txFee) amount = free - txFee;
        // Too small to be worth the tx fee: wait for the reserve (and the cap) to grow
        // within the entry window instead of buying dust now.
        if (amount < p.minBuyLamports) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        l.buysSent = 1;
        l.spent = amount;
        l.lastBuySlot = slot;
        l.lastBuyVq = BigInt(curve.virtual_quote_reserves);
        l.lastBuyVt = BigInt(curve.virtual_token_reserves);
        held.set(mint, { openedSlot: slot, fillSlot: null, peakValue: 0n, exiting: false, txPaid: 0n });
        free -= amount + txFee;
        openSlots--;
        pendingMints.add(mint);
      }
      return orders;
    },
  };
}
