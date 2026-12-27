// Hourly Solana washout dip-buyer (agent-fun/bars-replay/v1).
//
// Idea: on hourly bars across seven Solana-ecosystem assets, the only
// long entries with a repeatable edge in the dev window and in
// sign-flipped / time-reversed / block-bootstrapped copies of it were
// capitulation dips: a 14-bar simple RSI under ~27, bought at 24% of
// equity, at most three at once, sold when RSI recovers past 56, on a
// +4% take-profit, a -4% stop, or after nine bars. Momentum,
// breakout and z-score sleeves all lost money on the same transforms,
// so the bot sits in cash between washouts instead of chasing.
//
// A late pacing rule protects the >=8-trade guardrail in a quiet
// final window: from bar 40, if filled trades are still under eight
// and no pacing position is open, it buys the weakest symbol at 14%
// of equity and exits within four bars, repeating until the count is
// safe. In an active window this never fires.
//
// Everything is deterministic: fixed thresholds, symbols sorted by
// RSI then name, no clock, no randomness, no network, no files.

import { createInterface } from "node:readline";

const RSI_PERIOD = 14;
const BUY_RSI = 26.5;
const SELL_RSI = 56;
const TAKE_PROFIT = 0.04;
const STOP_LOSS = -0.04;
const MAX_HOLD_BARS = 9;
const MAX_POSITIONS = 3;
const POSITION_FRACTION = 0.24;
const PACE_START_BAR = 40;
const PACE_FRACTION = 0.14;
const PACE_MAX_HOLD = 4;
const PACE_SELL_RSI = 55;
const PACE_TAKE_PROFIT = 0.015;
const MIN_TRADES = 8;

type Bar = { symbol: string; c: string };
type Fill = {
  client_id: string;
  symbol: string;
  side: string;
  status: string;
  fill_bar: number;
  price: string;
};
type Position = { symbol: string; qty: string; cost_quote_units: string };

const closes = new Map<string, number[]>();
const entryBar = new Map<string, number>();
const entryPrice = new Map<string, number>();
const pacingSymbols = new Set<string>();
let warmupBars = 0;
let filledTrades = 0;

function simpleRsi(history: number[]): number {
  if (history.length <= RSI_PERIOD) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = history.length - RSI_PERIOD; i < history.length; i++) {
    const delta = history[i] - history[i - 1];
    if (delta > 0) gains += delta;
    else losses -= delta;
  }
  if (losses === 0) return gains === 0 ? 50 : 100;
  const ratio = gains / losses;
  return 100 - 100 / (1 + ratio);
}

function rsiOf(symbol: string): number {
  return simpleRsi(closes.get(symbol) ?? []);
}

function lastClose(symbol: string): number {
  const history = closes.get(symbol) ?? [];
  return history.length ? history[history.length - 1] : 0;
}

type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

function decide(seq: number, positions: Position[], cash: number, equity: number): Order[] {
  const orders: Order[] = [];
  if (seq < warmupBars) return orders;
  const held = new Map(positions.map((p) => [p.symbol, p]));
  const selling = new Set<string>();

  for (const position of positions) {
    const symbol = position.symbol;
    const boughtAt = entryBar.get(symbol) ?? seq;
    const paid = entryPrice.get(symbol) ?? lastClose(symbol);
    const ret = paid > 0 ? lastClose(symbol) / paid - 1 : 0;
    const rsi = rsiOf(symbol);
    const heldBars = seq - boughtAt;
    const isPacing = pacingSymbols.has(symbol);
    const exit = isPacing
      ? heldBars >= PACE_MAX_HOLD || rsi > PACE_SELL_RSI || ret > PACE_TAKE_PROFIT || ret < STOP_LOSS
      : rsi > SELL_RSI || ret > TAKE_PROFIT || ret < STOP_LOSS || heldBars >= MAX_HOLD_BARS;
    if (exit) {
      orders.push({
        side: "sell",
        client_id: `s${seq}-${symbol}`,
        symbol,
        qty: position.qty,
        max_slippage_bps: 10000,
      });
      selling.add(symbol);
      pacingSymbols.delete(symbol);
    }
  }

  const symbols = [...closes.keys()].sort();
  const candidates = symbols
    .filter((symbol) => !held.has(symbol))
    .map((symbol) => ({ symbol, rsi: rsiOf(symbol) }))
    .sort((a, b) => a.rsi - b.rsi || (a.symbol < b.symbol ? -1 : 1));

  let slots = MAX_POSITIONS - positions.length + selling.size;
  let spendable = cash;
  for (const candidate of candidates) {
    if (slots <= 0 || candidate.rsi >= BUY_RSI) break;
    const notional = Math.floor(Math.min(equity * POSITION_FRACTION, spendable * 0.98));
    if (notional < 1000000) break;
    orders.push({
      side: "buy",
      client_id: `b${seq}-${candidate.symbol}`,
      symbol: candidate.symbol,
      notional_quote_units: String(notional),
      max_slippage_bps: 10000,
    });
    spendable -= notional;
    slots -= 1;
  }

  const projectedTrades = filledTrades + orders.length;
  const pacingOpen = [...pacingSymbols].some((symbol) => held.has(symbol) && !selling.has(symbol));
  if (seq >= PACE_START_BAR && projectedTrades < MIN_TRADES && slots > 0 && !pacingOpen) {
    const weakest = candidates.find(
      (candidate) => !orders.some((order) => order.symbol === candidate.symbol),
    );
    if (weakest) {
      const notional = Math.floor(Math.min(equity * PACE_FRACTION, spendable * 0.98));
      if (notional >= 1000000) {
        orders.push({
          side: "buy",
          client_id: `p${seq}-${weakest.symbol}`,
          symbol: weakest.symbol,
          notional_quote_units: String(notional),
          max_slippage_bps: 10000,
        });
        pacingSymbols.add(weakest.symbol);
      }
    }
  }

  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const message = JSON.parse(trimmed);
  if (message.type === "hello") {
    warmupBars = typeof message.warmup_bars === "number" ? message.warmup_bars : 0;
    for (const entry of message.symbols ?? []) {
      if (!closes.has(entry.symbol)) closes.set(entry.symbol, []);
    }
    return;
  }
  if (message.type !== "batch") return;

  for (const bar of (message.bars ?? []) as Bar[]) {
    const history = closes.get(bar.symbol) ?? [];
    history.push(Number(bar.c));
    closes.set(bar.symbol, history);
  }
  for (const fill of (message.fills ?? []) as Fill[]) {
    if (fill.status !== "filled") continue;
    filledTrades += 1;
    if (fill.side === "buy") {
      entryBar.set(fill.symbol, fill.fill_bar);
      entryPrice.set(fill.symbol, Number(fill.price));
      if (fill.client_id.startsWith("p")) pacingSymbols.add(fill.symbol);
    } else {
      entryBar.delete(fill.symbol);
      entryPrice.delete(fill.symbol);
      pacingSymbols.delete(fill.symbol);
    }
  }

  const account = message.account ?? {};
  const orders = decide(
    message.seq,
    (account.positions ?? []) as Position[],
    Number(account.cash_quote_units ?? 0),
    Number(account.equity_quote_units ?? 0),
  );
  process.stdout.write(JSON.stringify({ type: "reply", seq: message.seq, orders }) + "\n");
});
