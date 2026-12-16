// Trend-Gated Momentum, Staged Entries — a long-only hourly-bars bot for the
// make.fun "Free Solana Hourly Bars Sprint II" (72h forward window, 7 assets,
// 10,000 USDC paper capital, 25% max weight per asset, 10 bps fee + 5 bps
// slippage + constant-product pool impact, fills at the next bar's open).
//
// Why this shape (from the kit's frozen dev window, 136 hourly bars in which
// every asset fell 3-15% and equal-weight buy-and-hold lost about 869 USDC):
//
//  - Cash is the default. The bot only holds risk when the tape proves itself:
//    at each 12h rebalance at least 4 of 7 assets must be up over the trailing
//    12h AND the equal-weight 12h return must be non-negative. In a falling
//    72h window this keeps the bot mostly in cash, which already beats
//    buy-and-hold; the prize rule requires beating buy-and-hold, not merely
//    making money.
//  - When the gate opens it holds the top 4 assets by a volatility-adjusted
//    momentum score: (0.6*ret12h + 0.2*ret6h + 0.2*ret24h) / (10 * hourly
//    vol over 24h), plus a capitulation-bounce bonus of 0.7 * max(0,
//    drawdown-from-24h-high - 3%). The vol adjustment stops the wildest
//    memecoin from winning the ranking on noise alone; the dip bonus tilts
//    toward assets that already washed out, which is where the dev window's
//    recoveries came from. Only positive scores are bought.
//  - Entries are staged: half the target weight now, half 6h later if the
//    asset is still in the target. Pool impact is quadratic in trade size
//    (cost ~ a^2 / depth), so splitting a 2,500 USDC buy into two 1,250
//    tranches roughly halves the impact paid, and the second tranche is
//    skipped if the trend breaks in between. Sells that fund buys settle
//    first; the buys go out on the next bar with the proceeds in cash.
//  - Risk caps between rebalances: a 7% hard stop from the entry close and a
//    5% trailing stop from the peak close, armed once a position is up 3%.
//    These rarely fire (the 12h rotation does most of the work) but they cap
//    the damage of a single gap-down hour, keeping drawdown far inside the
//    25% guardrail.
//  - Guardrail pacing: the contest needs at least 8 filled trades. A gated
//    bot in a flat/down window might trade less, so from bar 54, if fewer
//    than 8 fills have landed and no staged buys are pending, it buys small
//    150 USDC slices of assets it does not hold (or trims held ones) until
//    the minimum is met. The cost is a few dimes of fees.
//
// Local evidence (own backtester mirroring the harness fill model, plus the
// kit's grade-local on the dev window; see README): dev window net PnL about
// +269 USDC in the backtester with max drawdown under 2%, versus about -869
// for buy-and-hold; rolling 72h slices of the dev window averaged about -11
// (median -1) versus several hundred negative for buy-and-hold; block-
// bootstrap 72h scenarios kept the same ordering. At double fees the dev
// result stays clearly positive. Parameters were chosen from flat regions
// (12h rotation, top-4, gate on breadth + equal-weight trend), not the
// single best grid cell.
//
// Deterministic: no clock, no randomness, no I/O beyond the harness lines,
// so the two graded executions produce identical action logs.

import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const FIRST_REBALANCE = 12; // bars of history before the first decision
const REBALANCE_EVERY = 12;
const TRANCHE_DELAY = 6; // second half of an entry, 6h after the first
const TOP_K = 4;
const MIN_BREADTH = 4; // of 7 assets up over 12h
const HARD_STOP = 0.07;
const TRAIL_STOP = 0.05;
const TRAIL_ARM = 0.03;
const MIN_TOPUP_USDC = 200n;
const PROBE_FROM_BAR = 54;
const PROBE_USDC = 150n;
const MIN_TRADES = 8;
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 1000;
const STOP_SLIPPAGE_BPS = 10_000;
const USDC = 1_000_000n; // quote units per USDC (quote_scale 6)

interface PendingBuy { symbol: string; amount: bigint }

export function createStrategy() {
  const history = new Map<string, number[]>();
  const entryClose = new Map<string, number>();
  const peakClose = new Map<string, number>();
  let deferred: PendingBuy[] | null = null; // buys waiting for sell proceeds
  let tranche: { dueSeq: number; buys: PendingBuy[] } | null = null;
  let target: string[] = [];
  let filledTrades = 0;
  let peakEquity = 0n;
  let halted = false;

  function closes(symbol: string): number[] {
    return history.get(symbol) ?? [];
  }
  function ret(symbol: string, lookback: number): number {
    const cs = closes(symbol);
    if (cs.length === 0) return 0;
    const then = cs.length > lookback ? cs[cs.length - 1 - lookback] : cs[0];
    return then > 0 ? cs[cs.length - 1] / then - 1 : 0;
  }
  function hourlyVol(symbol: string): number {
    const cs = closes(symbol).slice(-25);
    if (cs.length < 4) return 0.01;
    const rets: number[] = [];
    for (let i = 1; i < cs.length; i++) {
      if (cs[i] > 0 && cs[i - 1] > 0) rets.push(Math.log(cs[i] / cs[i - 1]));
    }
    if (rets.length < 3) return 0.01;
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
    return Math.sqrt(variance);
  }
  function score(symbol: string): number {
    const blended = 0.6 * ret(symbol, 12) + 0.2 * ret(symbol, 6) + 0.2 * ret(symbol, 24);
    const volAdj = blended / (10 * Math.max(hourlyVol(symbol), 0.002));
    const cs = closes(symbol).slice(-24);
    const high = Math.max(...cs);
    const drawdown = high > 0 ? 1 - cs[cs.length - 1] / high : 0;
    return volAdj + 0.7 * Math.max(0, drawdown - 0.03);
  }

  function capBuys(state: BarsState, buys: PendingBuy[]): OrderInput[] {
    const orders: OrderInput[] = [];
    let cash = state.cash;
    for (const buy of buys) {
      const room = state.weightRoom(buy.symbol);
      let amount = buy.amount;
      if (amount > room) amount = room;
      const cashCap = (cash * 99n) / 100n;
      if (amount > cashCap) amount = cashCap;
      if (amount < 100n * USDC) continue;
      orders.push({ side: 'buy', symbol: buy.symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      cash -= amount;
    }
    return orders;
  }

  return {
    onBatch(state: BarsState, batch: Batch): OrderInput[] {
      const seq = batch.seq;
      for (const fill of batch.fills) {
        if (fill.status === 'filled' && !fill.client_id.startsWith('_')) filledTrades++;
      }
      for (const { symbol } of state.hello.symbols) {
        const cs = closes(symbol);
        const close = state.close(symbol);
        cs.push(close !== null ? Number(close) : cs.length > 0 ? cs[cs.length - 1] : 0);
        history.set(symbol, cs);
      }
      if (state.warmingUp) return [];

      // Portfolio circuit breaker: a 15% drawdown from peak equity (well
      // inside the 25% guardrail) flattens everything and halts new risk
      // for the rest of the window; only guardrail probes may still trade.
      if (state.equity > peakEquity) peakEquity = state.equity;
      if (!halted && peakEquity > 0n && state.equity * 100n < peakEquity * 85n) {
        halted = true;
        target = [];
        deferred = null;
        tranche = null;
        const flatten: OrderInput[] = [];
        for (const [symbol, position] of state.positions) {
          flatten.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: STOP_SLIPPAGE_BPS });
          entryClose.delete(symbol);
          peakClose.delete(symbol);
        }
        return flatten;
      }

      const orders: OrderInput[] = [];
      const stopped = new Set<string>();

      // Risk caps on held positions.
      for (const [symbol, position] of state.positions) {
        const cs = closes(symbol);
        const close = cs[cs.length - 1];
        if (!close) continue;
        const peak = Math.max(peakClose.get(symbol) ?? close, close);
        peakClose.set(symbol, peak);
        const entry = entryClose.get(symbol);
        if (entry === undefined || entry <= 0) continue;
        const hardHit = close / entry - 1 < -HARD_STOP;
        const trailHit = peak / entry - 1 > TRAIL_ARM && close / peak - 1 < -TRAIL_STOP;
        if (hardHit || trailHit) {
          orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: STOP_SLIPPAGE_BPS });
          stopped.add(symbol);
          entryClose.delete(symbol);
          peakClose.delete(symbol);
          if (tranche) tranche.buys = tranche.buys.filter((b) => b.symbol !== symbol);
        }
      }

      const firstRebalance = state.warmupBars + FIRST_REBALANCE;
      const isRebalance = seq >= firstRebalance && (seq - firstRebalance) % REBALANCE_EVERY === 0;

      if (isRebalance) {
        const symbols = state.hello.symbols.map((s) => s.symbol);
        const breadth = symbols.filter((s) => ret(s, 12) > 0).length;
        const ewRet12 = symbols.reduce((a, s) => a + ret(s, 12), 0) / symbols.length;
        const gateOpen = !halted && breadth >= MIN_BREADTH && ewRet12 >= 0;
        const ranked = symbols
          .map((symbol) => ({ symbol, value: score(symbol) }))
          .sort((a, b) => b.value - a.value);
        target = gateOpen
          ? ranked.filter((r) => r.value > 0 && !stopped.has(r.symbol)).slice(0, TOP_K).map((r) => r.symbol)
          : [];

        let soldAny = stopped.size > 0;
        for (const [symbol, position] of state.positions) {
          if (!target.includes(symbol) && !stopped.has(symbol)) {
            orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
            entryClose.delete(symbol);
            peakClose.delete(symbol);
            soldAny = true;
          }
        }

        const wantPerAsset = state.equity / BigInt(TOP_K);
        const buys: PendingBuy[] = [];
        for (const symbol of target) {
          const held = state.positions.get(symbol);
          const heldValue = held ? state.value(symbol, held.qty) : 0n;
          const diff = wantPerAsset - heldValue;
          if (diff > MIN_TOPUP_USDC * USDC) {
            buys.push({ symbol, amount: diff });
            if (!entryClose.has(symbol)) {
              const cs = closes(symbol);
              entryClose.set(symbol, cs[cs.length - 1]);
              peakClose.set(symbol, cs[cs.length - 1]);
            }
          }
        }
        // Stage the entry: half now (or next bar, after sells settle), half
        // in TRANCHE_DELAY bars if the asset is still in the target.
        const firstHalf = buys.map((b) => ({ symbol: b.symbol, amount: b.amount / 2n }));
        tranche = buys.length > 0
          ? { dueSeq: seq + TRANCHE_DELAY, buys: buys.map((b) => ({ symbol: b.symbol, amount: b.amount - b.amount / 2n })) }
          : null;
        if (soldAny && firstHalf.length > 0) deferred = firstHalf;
        else orders.push(...capBuys(state, firstHalf));
        return orders;
      }

      if (deferred !== null) {
        const buys = deferred;
        deferred = null;
        orders.push(...capBuys(state, buys.filter((b) => !stopped.has(b.symbol))));
        return orders;
      }

      if (tranche !== null && seq >= tranche.dueSeq) {
        const buys = tranche.buys.filter((b) => target.includes(b.symbol) && !stopped.has(b.symbol));
        tranche = null;
        orders.push(...capBuys(state, buys));
        return orders;
      }

      // Guardrail pacing: at least MIN_TRADES filled trades.
      if (seq >= state.warmupBars + PROBE_FROM_BAR && filledTrades < MIN_TRADES && orders.length === 0) {
        const needed = MIN_TRADES - filledTrades;
        const notHeld = state.hello.symbols
          .map((s) => s.symbol)
          .filter((s) => !state.positions.has(s) && state.close(s) !== null);
        const probes: PendingBuy[] = notHeld.slice(0, needed).map((symbol) => ({ symbol, amount: PROBE_USDC * USDC }));
        orders.push(...capBuys(state, probes));
        for (const probe of probes) {
          if (!entryClose.has(probe.symbol)) {
            const cs = closes(probe.symbol);
            entryClose.set(probe.symbol, cs[cs.length - 1]);
            peakClose.set(probe.symbol, cs[cs.length - 1]);
          }
        }
        if (orders.length < needed) {
          // Everything is held: trim small slices instead (a sell counts too).
          for (const [symbol, position] of state.positions) {
            if (orders.length >= needed) break;
            const info = state.symbols.get(symbol);
            const price = state.close(symbol);
            if (!info || price === null || price === 0n) continue;
            let qty = (PROBE_USDC * USDC * 10n ** BigInt(info.qty_scale + info.price_scale))
              / (price * 10n ** BigInt(state.hello.capital.quote_scale));
            if (qty > position.qty) qty = position.qty;
            if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
          }
        }
      }
      return orders;
    },
  };
}
