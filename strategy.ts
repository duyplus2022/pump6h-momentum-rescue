// Momentum-with-pyramid strategy for the pumpfun-replay/v2 harness.
//
// Idea: on pump.fun bonding curves, the coins that pay in a 6-hour forward
// window are the ones where buy flow ignites and keeps accelerating while
// the curve is still young and liquid enough to exit. This bot watches the
// tape of every coin it sees, buys a small probe when flow ignites, and
// pyramids into the position only while net SOL keeps flowing in. False
// starts cost a probe; runners get size. Exits are mechanical: stop loss,
// trailing stop on close value, flow-fade exit, a big-single-sell exit, and
// a hard time stop. Near migration (real SOL reserve close to the ~85 SOL
// completion point) the bot holds and lets the harness close at completion.
//
// Guardrails respected by construction:
//  - at most 5 open positions (harness cap), total cost exposure capped;
//  - every buy sized under the 1%-of-real-reserve per-reply cap;
//  - a pacing probe program trades enough distinct mints (>= 20 required)
//    with buys of at least 0.01 SOL so round trips count;
//  - an equity drawdown brake halves size past 35% drawdown and stops new
//    entries past 45% (the guardrail fails the run at 50%).
//
// Determinism: decisions are a pure function of the batches seen. No clock,
// no environment, no Math.random. Candidate ties break by mint address.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const CURVE_FEE = 0.0125; // protocol + creator fallback, as a share of gross
const TX_FEE_LAMPORTS = 105_000n; // base + priority fee per transaction

// ---- tunables (slots are ~0.4s; 6h is ~54_000 slots) ----
const FLOW_WINDOW = 40; // slots of tape judged for an entry
const FADE_WINDOW = 20; // slots of tape judged for a flow-fade exit
const MIN_NET_SOL = 1.2; // net SOL inflow over FLOW_WINDOW to enter
const MIN_BUYS = 5; // buy trades inside FLOW_WINDOW
const MIN_BUYERS = 6; // distinct buyers inside FLOW_WINDOW
const MAX_BUYER_SHARE = 0.55; // largest single wallet's share of buy SOL
const MIN_PRICE_UP = 0.05; // price gain over FLOW_WINDOW, lower bound
const MAX_PRICE_UP = 0.8; // price gain over FLOW_WINDOW, upper bound
const ACCEL_RATIO = 1.25; // second-half net flow must beat first half by this
const MIN_REAL_SOL = 2; // curve real SOL reserve band at entry
const MAX_REAL_SOL = 60;
const MIN_AGE_SLOTS = 300; // coin must be at least this old to enter
const MAX_AGE_SLOTS = 9_000; // and at most this old (~60 minutes)
const PROBE_SOL = 0.1; // first buy of a main position
const ADD_SOL = 0.2; // each pyramid add
const MAX_ADDS = 3; // pyramid adds per main position
const STAKE_SOL = 0.7; // most SOL (at cost) into one main position
const ADD_MIN_NET_SOL = 0.4; // flow needed to keep pyramiding
const MAX_EXPOSURE_SOL = 3.5; // most SOL at cost across all positions
const STOP_LOSS = 0.15; // exit when close value is this far under cost
const TRAIL = 0.18; // trailing exit distance from peak close value
const TRAIL_ARM = 0.04; // trailing arms once close value beats cost by this
const TP1_GAIN = 0.35; // sell half once close value beats cost by this
const FADE_NET_SOL = 0.35; // exit when fade-window net flow is below -this
const BIG_SELL_SOL = 1.0; // exit on any single recorded sell this large
const MAX_HOLD_SLOTS = 700; // hard time stop (~5 minutes)
const NEAR_HIGH = 0; // entry price must be at least this share of the window high (0 = off; dev tape preferred entries off the high)
const RIDE_REAL_SOL = 75; // near migration: hold for the completion close
const COOLDOWN_SLOTS = 200; // no re-entry on a mint for this long after exit
const MAX_ENTRIES_PER_MINT = 2;
const BUY_SLIP_BPS = 1_200;
const SELL_SLIP_BPS = 1_500;

// ---- distinct-mint pacing probes ----
const PACE_PROBE_SOL = 0.05; // >= 0.01 SOL so the round trip counts
const PACE_TARGET_MINTS = 26; // guardrail wants >= 20; aim above it
const PACE_HOLD_SLOTS = 60; // sell a pace probe after this long
const PACE_TP = 0.15; // pace probe take-profit (close value vs cost)
const PACE_SL = 0.12; // pace probe stop loss (close value vs cost)
const WINDOW_SLOTS = 54_000; // nominal 6h window in slots
const ENTRY_CUTOFF_SLOTS = 49_500; // stop opening main positions after this
const PACE_CUTOFF_SLOTS = 51_000; // stop pace probes after this
const FLATTEN_SLOTS = 53_400; // sell everything in the last stretch

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: Pubkey;
  price: number; // virtual quote per virtual token, post-trade
}

interface Tape {
  createdSlot: number | null;
  ticks: Tick[]; // recent trades, oldest first, trimmed to a window
  firstPrice: number; // price at first trade seen
  lastPrice: number;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  spentSol: number; // SOL sent in buys for this position, fees included
  peakCloseSol: number; // best close value seen (SOL)
  pace: boolean; // a distinct-mint pacing probe, not a main position
  entries: number; // main entries taken on this mint (across re-entries)
  adds: number; // pyramid adds sent for this position
  tookTp1: boolean; // the half-size take-profit already fired
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createStrategy(): Strategy {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const entriesTaken = new Map<Pubkey, number>();
  const cooldownUntil = new Map<Pubkey, number>();
  const tradedMints = new Set<Pubkey>(); // mints with a filled buy >= 0.01 SOL
  const selling = new Set<Pubkey>(); // sell sent, fill not seen yet
  let firstSlot = -1;
  let equityPeakSol = 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (!t) {
      t = { createdSlot: null, ticks: [], firstPrice: 0, lastPrice: 0, complete: false };
      tapes.set(mint, t);
    }
    return t;
  };

  // Close value (SOL) of selling `tokens` into the curve's latest reserves,
  // after curve fees and one transaction fee.
  const closeValueSol = (state: BotState, mint: Pubkey, tokens: bigint): number => {
    const c = state.curves.get(mint);
    if (!c || tokens <= 0n) return 0;
    const gross = (tokens * c.virtual_quote_reserves) / (c.virtual_token_reserves + tokens);
    const net = gross - (gross * 125n) / 10_000n - TX_FEE_LAMPORTS;
    return net > 0n ? Number(net) / LAMPORTS : 0;
  };

  const flowOver = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (const tr of t.ticks) if (tr.slot > now - w) net += tr.buy ? tr.sol : -tr.sol;
    return net;
  };

  interface Signal {
    ok: boolean;
    score: number;
  }

  const entrySignal = (t: Tape, now: number, realSol: number): Signal => {
    const no: Signal = { ok: false, score: 0 };
    if (t.complete || t.createdSlot === null) return no;
    const age = now - t.createdSlot;
    if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return no;
    if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return no;
    const from = now - FLOW_WINDOW;
    const mid = now - FLOW_WINDOW / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let firstHalfNet = 0;
    let secondHalfNet = 0;
    let startPrice = 0;
    const byUser = new Map<Pubkey, number>();
    for (const tr of t.ticks) {
      if (tr.slot <= from) continue;
      if (startPrice === 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) firstHalfNet += signed;
      else secondHalfNet += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys += 1;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
    }
    const net = buySol - sellSol;
    if (net < MIN_NET_SOL || buys < MIN_BUYS || byUser.size < MIN_BUYERS) return no;
    if (secondHalfNet < firstHalfNet * ACCEL_RATIO) return no; // flow must be accelerating
    if (startPrice <= 0 || t.lastPrice <= 0) return no;
    const up = t.lastPrice / startPrice - 1;
    if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) return no;
    let windowHigh = 0;
    for (const tr of t.ticks) if (tr.slot > from && tr.price > windowHigh) windowHigh = tr.price;
    if (windowHigh > 0 && t.lastPrice < windowHigh * NEAR_HIGH) return no; // buy strength, not dips
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (buySol > 0 && top / buySol > MAX_BUYER_SHARE) return no;
    // Score: flow strength, breadth of buyers, and a preference for moves
    // that are strong but not already parabolic.
    const score = net * (1 + byUser.size / 20) * (1 - Math.abs(up - 0.35));
    return { ok: true, score };
  };

  const onBatch = (state: BotState, batch: Batch): OrderInput[] => {
    const now = batch.slot;
    if (firstSlot < 0) firstSlot = now;
    const elapsed = now - firstSlot;
    const orders: OrderInput[] = [];

    // ---- absorb the batch: fills first, then events ----
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) {
        tradedMints.add(f.mint);
      }
      if (f.side === 'sell') selling.delete(f.mint);
    }
    for (const e of batch.events) {
      const t = tapeOf(e.mint);
      if (e.event === 'CreateEvent') {
        t.createdSlot = e.slot;
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        if (vt > 0) {
          t.firstPrice = vq / vt;
          t.lastPrice = t.firstPrice;
        }
      } else if (e.event === 'CompleteEvent') {
        t.complete = true;
      } else {
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        const price = vt > 0 ? vq / vt : t.lastPrice;
        if (t.firstPrice === 0) t.firstPrice = price;
        t.lastPrice = price;
        t.ticks.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.sol_amount)) / LAMPORTS,
          user: e.user,
          price,
        });
      }
    }
    // Trim tapes to the widest window we judge, plus slack.
    const keepFrom = now - Math.max(FLOW_WINDOW, FADE_WINDOW) - 10;
    for (const t of tapes.values()) {
      while (t.ticks.length > 0 && t.ticks[0]!.slot <= keepFrom) t.ticks.shift();
    }

    // ---- reconcile held metadata with the account ----
    for (const [mint, h] of held) {
      if (!state.positions.has(mint) && !hasPendingBuy(state, mint)) {
        held.delete(mint);
        cooldownUntil.set(mint, now + COOLDOWN_SLOTS);
        void h;
      }
    }
    for (const [mint, pos] of state.positions) {
      if (!held.has(mint)) {
        held.set(mint, {
          openedSlot: now,
          spentSol: Number(pos.cost_lamports) / LAMPORTS,
          peakCloseSol: 0,
          pace: false,
          entries: entriesTaken.get(mint) ?? 1,
          adds: 0, // recovered position: add count unknown, start fresh
          tookTp1: false,
        });
      }
    }

    // ---- equity and the drawdown brake ----
    let equitySol = Number(state.cash) / LAMPORTS;
    let exposureSol = 0;
    for (const [mint, pos] of state.positions) {
      equitySol += closeValueSol(state, mint, pos.token_amount);
      exposureSol += Number(pos.cost_lamports) / LAMPORTS;
    }
    if (equitySol > equityPeakSol) equityPeakSol = equitySol;
    const drawdown = equityPeakSol > 0 ? 1 - equitySol / equityPeakSol : 0;
    const sizeScale = drawdown > 0.35 ? 0.5 : 1;
    const entriesHalted = drawdown > 0.45;

    const freeCashSol = Number(state.freeCashLamports()) / LAMPORTS;
    const openCount = state.positions.size + pendingBuyCount(state);

    // ---- exits ----
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      if (!h || selling.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const closeSol = closeValueSol(state, mint, pos.token_amount);
      if (closeSol > h.peakCloseSol) h.peakCloseSol = closeSol;
      const costSol = Number(pos.cost_lamports) / LAMPORTS;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      const t = tapes.get(mint);
      let exit = false;
      let sellTokens = pos.token_amount;
      if (elapsed >= FLATTEN_SLOTS) exit = true;
      else if (h.pace) {
        if (now - h.openedSlot >= PACE_HOLD_SLOTS) exit = true;
        else if (costSol > 0 && closeSol >= costSol * (1 + PACE_TP)) exit = true;
        else if (costSol > 0 && closeSol <= costSol * (1 - PACE_SL)) exit = true;
      } else if (realSol < RIDE_REAL_SOL) {
        if (costSol > 0 && closeSol <= costSol * (1 - STOP_LOSS)) exit = true;
        else if (
          h.peakCloseSol >= costSol * (1 + TRAIL_ARM) &&
          closeSol <= h.peakCloseSol * (1 - TRAIL)
        )
          exit = true;
        else if (now - h.openedSlot >= MAX_HOLD_SLOTS) exit = true;
        else if (t && flowOver(t, now, FADE_WINDOW) < -FADE_NET_SOL) exit = true;
        else if (t && t.ticks.some((tr) => !tr.buy && tr.sol >= BIG_SELL_SOL && tr.slot > now - FADE_WINDOW))
          exit = true;
        else if (!h.tookTp1 && costSol > 0 && closeSol >= costSol * (1 + TP1_GAIN)) {
          // Bank half the position; the rest rides the trailing stop.
          exit = true;
          sellTokens = pos.token_amount / 2n;
          h.tookTp1 = true;
        }
      }
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: sellTokens,
          max_slippage_bps: SELL_SLIP_BPS,
        });
        if (sellTokens === pos.token_amount) selling.add(mint);
      }
    }

    // ---- pyramid adds on open main positions ----
    if (!entriesHalted && elapsed < ENTRY_CUTOFF_SLOTS) {
      for (const [mint, pos] of state.positions) {
        const h = held.get(mint);
        if (!h || h.pace || selling.has(mint) || hasPendingBuy(state, mint)) continue;
        if (h.adds >= MAX_ADDS) continue;
        const costSol = Number(pos.cost_lamports) / LAMPORTS;
        if (costSol >= STAKE_SOL * sizeScale) continue;
        const t = tapes.get(mint);
        if (!t || flowOver(t, now, FLOW_WINDOW) < ADD_MIN_NET_SOL) continue;
        const closeSol = closeValueSol(state, mint, pos.token_amount);
        if (costSol > 0 && closeSol < costSol * 0.92) continue; // do not add into weakness
        const addSol = Math.min(ADD_SOL * sizeScale, STAKE_SOL * sizeScale - costSol);
        if (addSol < 0.01) continue;
        if (exposureSol + addSol > MAX_EXPOSURE_SOL) continue;
        if (freeCashSol < addSol) continue;
        const capped = capBuy(state, mint, addSol);
        if (capped < 0.01) continue;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(capped * LAMPORTS)),
          max_slippage_bps: BUY_SLIP_BPS,
        });
        h.spentSol += capped;
        h.adds += 1;
        exposureSol += capped;
      }
    }

    // ---- new main entries ----
    if (!entriesHalted && elapsed < ENTRY_CUTOFF_SLOTS && openCount < state.hello.caps.max_open_positions) {
      const candidates: { mint: Pubkey; score: number }[] = [];
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint) || hasPendingBuy(state, mint)) continue;
        if ((entriesTaken.get(mint) ?? 0) >= MAX_ENTRIES_PER_MINT) continue;
        if ((cooldownUntil.get(mint) ?? 0) > now) continue;
        const t = tapes.get(mint);
        if (!t) continue;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const sig = entrySignal(t, now, realSol);
        if (sig.ok) candidates.push({ mint, score: sig.score });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let slotsLeft = state.hello.caps.max_open_positions - openCount;
      for (const c of candidates) {
        if (slotsLeft <= 0) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (exposureSol + PROBE_SOL * sizeScale > MAX_EXPOSURE_SOL) break;
        if (freeCashSol < PROBE_SOL * sizeScale) break;
        const capped = capBuy(state, c.mint, PROBE_SOL * sizeScale);
        if (capped < 0.01) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.floor(capped * LAMPORTS)),
          max_slippage_bps: BUY_SLIP_BPS,
        });
        entriesTaken.set(c.mint, (entriesTaken.get(c.mint) ?? 0) + 1);
        held.set(c.mint, {
          openedSlot: now,
          spentSol: capped,
          peakCloseSol: 0,
          pace: false,
          entries: entriesTaken.get(c.mint)!,
          adds: 0, // pyramid adds start counting from the probe fill
          tookTp1: false,
        });
        exposureSol += capped;
        slotsLeft -= 1;
      }
    }

    // ---- distinct-mint pacing probes ----
    if (elapsed < PACE_CUTOFF_SLOTS && tradedMints.size < PACE_TARGET_MINTS) {
      const due = (PACE_TARGET_MINTS * elapsed) / WINDOW_SLOTS;
      const behind = due - tradedMints.size;
      const room = state.hello.caps.max_open_positions - (state.positions.size + pendingBuyCount(state));
      if (behind > 0 && room > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
        // Pick the freshest coin with any buy activity that we have not traded.
        let best: Pubkey | null = null;
        let bestSlot = -1;
        for (const [mint, curve] of state.curves) {
          if (curve.complete || tradedMints.has(mint)) continue;
          if (state.positions.has(mint) || hasPendingBuy(state, mint)) continue;
          const t = tapes.get(mint);
          if (!t || t.createdSlot === null) continue;
          if (now - t.createdSlot > 600) continue;
          const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (realSol < 0.3 || realSol > MAX_REAL_SOL) continue;
          if (!t.ticks.some((tr) => tr.buy)) continue;
          if (t.createdSlot > bestSlot || (t.createdSlot === bestSlot && (best === null || mint < best))) {
            best = mint;
            bestSlot = t.createdSlot;
          }
        }
        if (best !== null && freeCashSol >= PACE_PROBE_SOL) {
          const capped = capBuy(state, best, PACE_PROBE_SOL);
          if (capped >= 0.01) {
            orders.push({
              side: 'buy',
              mint: best,
              quote_lamports: BigInt(Math.floor(capped * LAMPORTS)),
              max_slippage_bps: BUY_SLIP_BPS,
            });
            held.set(best, {
              openedSlot: now,
              spentSol: capped,
              peakCloseSol: 0,
              pace: true,
              entries: 0,
              adds: 0, // pace probes never pyramid
              tookTp1: false,
            });
          }
        }
      }
    }

    return orders;
  };

  const hasPendingBuy = (state: BotState, mint: Pubkey): boolean => {
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && p.order.mint === mint) return true;
    }
    return false;
  };

  const pendingBuyCount = (state: BotState): number => {
    let n = 0;
    const seen = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && !seen.has(p.order.mint) && !state.positions.has(p.order.mint)) {
        seen.add(p.order.mint);
        n += 1;
      }
    }
    return n;
  };

  // Size a buy under the harness per-reply cap: the buys on one mint in one
  // reply may spend at most max_order_bps_of_real_reserve of its real SOL
  // reserve. We send at most one buy per mint per reply, so the cap is a
  // simple clamp against the curve's current real reserve.
  const capBuy = (state: BotState, mint: Pubkey, wantSol: number): number => {
    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    return Math.min(wantSol, capSol * 0.98);
  };

  return { onBatch };
}
