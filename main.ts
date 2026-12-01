// BTC scalp bot for make.fun btc-race-4h-20261201-1000.
// Speaks agent-fun/bars-replay/v1 on stdin/stdout: one JSON line per batch,
// one reply echoing the batch seq. Pure function of the bars and the account:
// no clock, no environment, no randomness, so two runs agree byte for byte.
//
// Strategy (validated on this kit's 1,440-bar dev window with a faithful
// integer replay of the harness fill model before it was written here):
//   - Entry: buy when the close pulls back 25 bps or more from the highest
//     close of the last 30 bars, spending 30% of cash (min 100 USDC).
//   - Average down: while holding, if the close falls 20 bps below the
//     position's average cost, add half the remaining cash (at most once
//     every 2 bars after the last buy fill).
//   - Exit in three stages off the average cost: trim half at +30 bps,
//     trim half of the rest at +45 bps, sell everything at +60 bps.
//   - Time exit: sell everything once a position has been held 300 bars,
//     so capital is never trapped through a whole window.
//   - After a sell fill, wait one bar before the next buy.
// Every order carries max_slippage_bps 150, measured from the latest close.

import { createInterface } from 'node:readline';

const PROTOCOL = 'agent-fun/bars-replay/v1';

const HIST = 30; // bars of close history for the pullback reference
const PULL_BPS = 25; // entry: close this far below the trailing high
const TAKE1_BPS = 30; // first trim: half the position
const TAKE2_BPS = 60; // final exit: everything
const ADD_DIP_BPS = 20; // average down this far below average cost
const MAXHOLD_BARS = 300; // time exit, counted from the opening fill
const MAX_SLIPPAGE_BPS = 150;
const SIZE_NUM = 30n; // initial buy: 30% of cash
const SIZE_DEN = 100n;
const ADD_NUM = 50n; // average-down buy: 50% of remaining cash
const ADD_DEN = 100n;
const MIN_NOTIONAL = 100_000_000n; // 100 USDC in micro-USDC

type Order = {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
};

const closes: bigint[] = [];
let priceScale = 5;
let qtyScale = 8;
let quoteScale = 6;
let warmupBars = 0;
let seq = -1;
let cash = 0n;
let qty = 0n;
let cost = 0n;
let stage = 0; // 0: no trim yet, 1: first trim done, 2: second trim done
let lastBuyFillBar = -1_000_000;
let lastSellFillBar = -1_000_000;
let openFillBar = -1_000_000;
let orderCounter = 0;
let pendingTrim: { clientId: string; stageAfter: number } | null = null;

function valueOf(q: bigint, price: bigint): bigint {
  return (q * price * 10n ** BigInt(quoteScale)) / 10n ** BigInt(qtyScale + priceScale);
}

function avgCostPrice(): bigint {
  if (qty === 0n) return 0n;
  return (cost * 10n ** BigInt(qtyScale + priceScale)) / (qty * 10n ** BigInt(quoteScale));
}

function decide(): Order[] {
  if (seq < warmupBars) return [];
  const bar = closes[closes.length - 1];
  if (bar === undefined) return [];
  const window = closes.slice(-HIST);
  if (window.length < HIST) return [];
  let high = window[0]!;
  for (const c of window) if (c > high) high = c;
  const sym = 'CBBTC';

  if (qty === 0n) {
    // Entry: pullback from the trailing high, with one bar of cooldown
    // after the previous sell fill.
    if (bar * 10000n <= (high * BigInt(10000 - PULL_BPS)) / 1n / 1n && seq - lastSellFillBar >= 1) {
      let notional = (cash * SIZE_NUM) / SIZE_DEN;
      if (notional < MIN_NOTIONAL) notional = MIN_NOTIONAL;
      if (notional > cash || notional < MIN_NOTIONAL) return [];
      const id = `o${++orderCounter}`;
      return [{ side: 'buy', client_id: id, symbol: sym, notional_quote_units: notional.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }

  const avg = avgCostPrice();
  const holdBars = seq - openFillBar + 1;

  // Average down: deeper dip below average cost, at most one add per
  // 2 bars after the last buy fill, while cash remains.
  if (seq - lastBuyFillBar >= 2 && cash >= MIN_NOTIONAL) {
    if (bar * 10000n <= (avg * BigInt(10000 - ADD_DIP_BPS)) / 1n) {
      let notional = (cash * ADD_NUM) / ADD_DEN;
      if (notional < MIN_NOTIONAL) notional = MIN_NOTIONAL;
      if (notional <= cash && notional >= MIN_NOTIONAL) {
        const id = `o${++orderCounter}`;
        return [{ side: 'buy', client_id: id, symbol: sym, notional_quote_units: notional.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
  }

  // Time exit: never let one position pin the capital for a whole window.
  if (holdBars >= MAXHOLD_BARS) {
    const id = `o${++orderCounter}`;
    return [{ side: 'sell', client_id: id, symbol: sym, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }

  // Staged exits off the average cost.
  const midBps = (TAKE1_BPS + TAKE2_BPS) / 2;
  const targetBps = stage === 0 ? TAKE1_BPS : stage === 1 ? midBps : TAKE2_BPS;
  if (bar * 10000n >= (avg * BigInt(10000 + targetBps)) / 1n) {
    if (stage < 2) {
      const q = qty / 2n;
      if (q > 0n && valueOf(q, bar) >= MIN_NOTIONAL) {
        const id = `o${++orderCounter}`;
        pendingTrim = { clientId: id, stageAfter: stage + 1 };
        return [{ side: 'sell', client_id: id, symbol: sym, qty: q.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }
    const id = `o${++orderCounter}`;
    return [{ side: 'sell', client_id: id, symbol: sym, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }
  return [];
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (line.trim() === '') continue;
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (msg.type === 'hello') {
        const hello = msg as unknown as {
          protocol: string;
          symbols: { symbol: string; price_scale: number; qty_scale: number }[];
          capital: { quote_scale: number };
          warmup_bars?: number;
        };
        if (hello.protocol !== PROTOCOL) throw new Error('unexpected protocol');
        for (const s of hello.symbols) {
          if (s.symbol === 'CBBTC') {
            priceScale = s.price_scale;
            qtyScale = s.qty_scale;
          }
        }
        quoteScale = hello.capital.quote_scale;
        warmupBars = hello.warmup_bars ?? 0;
        continue;
      }
      if (msg.type === 'done') {
        return;
      }
      if (msg.type !== 'batch') throw new Error(`unknown message type ${String(msg.type)}`);
      const batch = msg as unknown as {
        seq: number;
        bars: { symbol: string; c: string }[];
        fills: { client_id: string; side: string; status: string }[];
        account: { cash_quote_units: string; positions: { symbol: string; qty: string; cost_quote_units: string }[] };
      };
      seq = batch.seq;
      const prevQty = qty;
      for (const b of batch.bars) {
        if (b.symbol === 'CBBTC') closes.push(BigInt(b.c));
      }
      // Fold the account in: it is authoritative for cash, quantity and cost.
      cash = BigInt(batch.account.cash_quote_units);
      qty = 0n;
      cost = 0n;
      for (const p of batch.account.positions) {
        if (p.symbol === 'CBBTC') {
          qty = BigInt(p.qty);
          cost = BigInt(p.cost_quote_units);
        }
      }
      // Fold this batch's fills in: stage advances and fill-bar clocks
      // move only on fills actually observed, never on orders merely sent.
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.side === 'buy') {
          lastBuyFillBar = seq;
          if (prevQty === 0n && qty > 0n) {
            openFillBar = seq;
            stage = 0;
          }
        } else if (f.side === 'sell') {
          lastSellFillBar = seq;
          if (pendingTrim !== null && f.client_id === pendingTrim.clientId) {
            stage = pendingTrim.stageAfter;
            pendingTrim = null;
          }
          if (qty === 0n) stage = 0;
        }
      }
      if (pendingTrim !== null) {
        // A trim that was rejected leaves the stage where it was.
        const stillPending = batch.fills.some((f) => f.client_id === pendingTrim!.clientId);
        if (stillPending) {
          const rejected = batch.fills.some((f) => f.client_id === pendingTrim!.clientId && f.status === 'rejected');
          if (rejected) pendingTrim = null;
        }
      }
      const orders = decide();
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    }
  } finally {
    lines.close();
    process.stdin.destroy();
  }
  throw new Error('input ended before done');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
