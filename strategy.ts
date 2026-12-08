// Floor-dip, capital-preservation build for agent-fun/replay/v2 (pump.fun curves).
//
// This is the CONSERVATIVE variant of the floor-dip pyramid. The aggressive build
// (adds every +6%, up to 4.0 SOL per coin, 35% trailing stop, no take-profit) graded
// +10.01 SOL on the dev window but its 20-copy block-surrogate stress median was
// -1.99 SOL with 17 of 20 copies losing: the dev score rested on 3 specific coins
// (83% of gains). This variant was re-tuned against the STRESS MEDIAN, not the dev
// score, and gives up most of the dev upside for a bounded, small loss profile:
//   dev grade-local +0.36 SOL (max drawdown 2.7%, 82 coins, win rate 11.0%);
//   stress 20 copies: median -0.30 SOL, p10 -0.54, p90 +0.04, 16 of 20 losing —
//   the typical rebuilt window loses ~0.3 SOL instead of ~2 SOL, and the worst
//   decile loses ~0.5 SOL instead of ~3.4 SOL.
//
// What the dev data says (24h window, 1222 mints, 128058 events — see BUILD_LOG):
//  - A curve's price can never fall below its create price: every token sold was first
//    bought through the curve, so net flow is never negative and the create price is a
//    hard floor. Buying near the floor bounds the loss to fees plus the fade back to it.
//  - 60% of coins peak >= +15% over create, 25% reach 2x, 13% 3x, 7% 5x, 4% 10x —
//    but the big peaks arrive late (median peak age 52 slots for 2x, 176 for 3x, 268
//    for 5x), so a trade must survive long enough to ride the tail.
//  - The 1%-of-real-reserve buy cap ties size to price: real SOL is ~30*(sqrt(mult)-1),
//    so a 0.01 SOL buy needs mult >= ~1.07 and a 0.05 SOL buy needs mult >= ~1.36.
//    Buying AT the floor therefore means buying small — and then adding, 1% of a
//    growing real reserve at a time, as the coin runs.
//
// The conservative rules:
//   * enter small near the floor, only after the coin proved it can run hard (it
//     peaked >= 1.60x) and faded back to <= 1.30x, only on curves holding >= 3 SOL of
//     real reserves, and only while its creator has not sold (a creator sell before
//     entry destroyed the same rules in testing: +0.05 SOL instead of +2.6 SOL);
//   * at most 3 adds, one per +10% above the last buy, at most 0.5 SOL per coin —
//     no single coin can dominate the book;
//   * exits protect capital first: take profit at +60% over cost, stop loss at -20%
//     under cost, a 20% trailing stop (armed once the best value is +5% over cost)
//     that banks a partial run before it can fade, exit on a creator sell while
//     held, and a 1000-slot time limit so dead coins are evicted and the
//     5-position cap keeps turning over.
//
// A pure function of the batches it is fed: no clock, no randomness, no I/O, no
// environment reads. All price comparisons are exact bigint cross-multiplications of
// reserve ratios, so the two graded executions agree byte for byte.

import { BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest / oldest age (slots since create) at which a first buy may be decided. */
  minAge: number;
  maxAge: number;
  /** Enter only while the price is at most this many bps over the create price. */
  entryCapBps: number;
  /** ...and only once the coin has peaked at least this many bps over create before. */
  minRunupBps: number;
  /** Real SOL reserve needed at decision time (lamports). */
  minRealSol: bigint;
  /** Lamports aimed for on the first buy (capped by 1% of real SOL per reply). */
  stakeLamports: bigint;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: bigint;
  /** Adds per position, and the price rise (bps) above the last buy's decision price one needs. */
  maxAdds: number;
  addStepBps: number;
  /** Most lamports spent on one position in total (first buy + adds). */
  maxPositionLamports: bigint;
  /** Trailing stop: exit once the liquidation value falls this many bps below its best. */
  trailBps: number;
  /** ...but only once the best value is at least this many bps above the position's cost. */
  armBps: number;
  /** Take profit: exit once the liquidation value reaches this many bps above cost (0 = off). */
  takeProfitBps: number;
  /** Stop loss: exit once the liquidation value falls this many bps below cost (0 = off). */
  stopLossBps: number;
  /** Exit after holding this many slots regardless. */
  maxHold: number;
  /** Skip a coin whose creator sold before entry; exit if the creator sells while held. */
  skipDevSold: boolean;
  exitOnDevSell: boolean;
  /** Slippage allowed on buys / sells (bps). */
  buySlippageBps: number;
  sellSlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 1,
  maxAge: 900,
  entryCapBps: 13_000,
  minRunupBps: 16_000,
  minRealSol: 3_000_000_000n,
  stakeLamports: 20_000_000n,
  minBuyLamports: 10_000_000n,
  maxAdds: 3,
  addStepBps: 1_000,
  maxPositionLamports: 500_000_000n,
  trailBps: 2_000,
  armBps: 500,
  takeProfitBps: 6_000,
  stopLossBps: 2_000,
  maxHold: 1000,
  skipDevSold: true,
  exitOnDevSell: true,
  buySlippageBps: 1_500,
  sellSlippageBps: 10_000,
};

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Create-time reserves: every price multiple is measured against this pair. */
  vq0: bigint;
  vt0: bigint;
  /** True once the price peaked at least minRunupBps over create. */
  ranUp: boolean;
  devSold: boolean;
  devSellSlot: number;
  /** A first buy was sent (and not rejected); never enter the same coin twice. */
  entered: boolean;
  /** Exited, completed, or filtered out for good. */
  done: boolean;
  /** Decision price (vq, vt) of the last buy sent; the add step is measured from it. */
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  adds: number;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  /** Best liquidation value seen (lamports, tx fee not yet deducted). */
  best: bigint;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

const FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) would pay after curve fees (95 + 30 bps). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

/** True when (vq/vt) / (vq0/vt0) >= num/den, all exact bigint arithmetic. */
function multAtLeast(vq: bigint, vt: bigint, vq0: bigint, vt0: bigint, num: number, den: number): boolean {
  return vq * vt0 * BigInt(den) >= vt * vq0 * BigInt(num);
}

/** True when (vq/vt) / (vq0/vt0) <= num/den. */
function multAtMost(vq: bigint, vt: bigint, vq0: bigint, vt0: bigint, num: number, den: number): boolean {
  return vq * vt0 * BigInt(den) <= vt * vq0 * BigInt(num);
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
    return false;
  }

  return {
    onBatch(state, batch) {
      // 1. Fold this batch's events into the per-coin tape.
      const touched: Pubkey[] = [];
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          if (!coins.has(e.mint)) {
            coins.set(e.mint, {
              mint: e.mint,
              createSlot: e.slot,
              creator: e.creator,
              vq0: BigInt(e.virtual_quote_reserves),
              vt0: BigInt(e.virtual_token_reserves),
              ranUp: false,
              devSold: false,
              devSellSlot: -1,
              entered: false,
              done: false,
              lastBuyVq: 0n,
              lastBuyVt: 1n,
              adds: 0,
            });
          }
          if (touched[touched.length - 1] !== e.mint) touched.push(e.mint);
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c !== undefined) {
            const vq = BigInt(e.virtual_quote_reserves);
            const vt = BigInt(e.virtual_token_reserves);
            if (!c.ranUp && multAtLeast(vq, vt, c.vq0, c.vt0, P.minRunupBps, 10_000)) c.ranUp = true;
            if (!e.is_buy && e.user === c.creator) {
              c.devSold = true;
              if (c.devSellSlot < 0) c.devSellSlot = e.slot;
            }
          }
          if (touched[touched.length - 1] !== e.mint && !touched.includes(e.mint)) touched.push(e.mint);
        } else {
          const c = coins.get(e.mint);
          if (c !== undefined) c.done = true;
          if (touched[touched.length - 1] !== e.mint && !touched.includes(e.mint)) touched.push(e.mint);
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      // 2. Fold this batch's fills into the bookkeeping.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          // A harness close (complete / flatten / writeoff): the position is gone.
          held.delete(f.mint);
          selling.delete(f.mint);
          const c = coins.get(f.mint);
          if (c !== undefined) c.done = true;
          continue;
        }
        if (f.side === 'buy' && f.status === 'filled') {
          const h = held.get(f.mint);
          if (h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        }
        if (f.side === 'buy' && f.status !== 'filled') {
          // The buy never landed: if nothing is held and nothing is pending, the coin
          // may be tried again (its first-buy flag is released).
          if (!state.positions.has(f.mint) && !hasPendingBuy(state, f.mint)) {
            const c = coins.get(f.mint);
            if (c !== undefined && !state.positions.has(f.mint)) {
              c.entered = false;
              c.adds = 0;
            }
          }
        }
        if (f.side === 'sell') {
          selling.delete(f.mint);
          if (!state.positions.has(f.mint)) {
            held.delete(f.mint);
            const c = coins.get(f.mint);
            if (c !== undefined) c.done = true;
          }
        }
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
      }

      // 3. Exits and adds on held positions, in mint order (deterministic).
      let free = state.freeCashLamports();
      const heldMints = [...state.positions.keys()].sort();
      for (const mint of heldMints) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const pos = state.positions.get(mint)!;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        if (value > h.best) h.best = value;
        const cost = pos.cost_lamports + h.txPaid;
        let exit = false;
        if (h.best * BPS > cost * (BPS + BigInt(P.armBps)) && value * BPS <= h.best * (BPS - BigInt(P.trailBps))) exit = true;
        if (P.takeProfitBps > 0 && value * BPS >= cost * (BPS + BigInt(P.takeProfitBps))) exit = true;
        if (P.stopLossBps > 0 && value * BPS <= cost * (BPS - BigInt(P.stopLossBps))) exit = true;
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (c !== undefined && P.exitOnDevSell && c.devSold && c.devSellSlot > h.openedSlot) exit = true;
        if (exit) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.sellSlippageBps });
          selling.add(mint);
          free -= tx;
          continue;
        }
        // Add a tranche while the coin keeps climbing off the last buy.
        if (c === undefined || c.adds >= P.maxAdds) continue;
        if (hasPendingBuy(state, mint)) continue;
        if (pos.cost_lamports >= P.maxPositionLamports) continue;
        // Current price >= last buy's decision price + addStepBps.
        const up = mk.vq * c.lastBuyVt * 10_000n >= mk.vt * c.lastBuyVq * BigInt(10_000 + P.addStepBps);
        if (!up) continue;
        const room = P.maxPositionLamports - pos.cost_lamports;
        const maxBuy = state.maxBuyLamports(mint);
        let amount = room < maxBuy ? room : maxBuy;
        if (amount < P.minBuyLamports) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        free -= amount + tx;
        c.adds += 1;
        c.lastBuyVq = mk.vq;
        c.lastBuyVt = mk.vt;
      }

      // 4. New entries on coins that traded this batch.
      let open = state.committedPositionCount();
      for (const mint of touched) {
        if (orders.length >= cap) break;
        if (open >= state.hello.caps.max_open_positions) break;
        const c = coins.get(mint);
        if (c === undefined || c.done || c.entered) continue;
        const age = state.slot - c.createSlot;
        if (age < P.minAge || age > P.maxAge) continue;
        if (state.positions.has(mint) || hasPendingBuy(state, mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.real_quote_reserves < P.minRealSol) continue;
        if (P.skipDevSold && c.devSold) continue;
        if (!c.ranUp) continue;
        if (!multAtMost(curve.virtual_quote_reserves, curve.virtual_token_reserves, c.vq0, c.vt0, P.entryCapBps, 10_000)) continue;
        const maxBuy = state.maxBuyLamports(mint);
        let amount = P.stakeLamports < maxBuy ? P.stakeLamports : maxBuy;
        if (amount < P.minBuyLamports) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        free -= amount + tx;
        c.entered = true;
        c.lastBuyVq = curve.virtual_quote_reserves;
        c.lastBuyVt = curve.virtual_token_reserves;
        open += 1;
      }
      return orders;
    },
  };
}
