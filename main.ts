// BTC Ledger bot v2: "Ledger Swing II" — one big swing, at most two round trips.
//
// Why v2 differs from v1 ("Ledger Swing", 17 trades, practice score 1.0323):
//   v1 traded every 150-200 bps wiggle at 50% size across all three assets. The fee is
//   30 bps a side, so a round trip must clear 60 bps before it earns anything, and the
//   score (final BTC x (1 - worst drawdown)) punishes churn twice. v2 concentrates:
//   ONE position at a time, full size, at most TWO entries in the whole 288-step window,
//   and only on a dislocation large enough that the intended gross edge is several times
//   the round-trip fee. If no dislocation qualifies, it sits in BTC — keeping the most
//   BTC includes not donating it to fees.
//
// Entry (only when flat, entries used < 2, and at least 16 steps / 4 hours since the
// last exit filled):
//   - DIP buy (the main swing): close more than 200 bps below the close 12 candles
//     (3 hours) ago, while the 32-candle (8 hour) move is still above -200 bps — a
//     sharp dip inside a trend that has not broken, bought for the snap-back.
//   - BREAKOUT buy (rare): close more than 200 bps above the 12-candle reference AND
//     more than 300 bps above the 32-candle reference — only a confirmed strong trend
//     is chased; an ordinary +200 bps pop is not.
//   - Size 100% of total holdings. One asset, one swing.
// Exit: sell 100% on a 250 bps trailing stop below the highest close since entry.
//   No take-profit cap: the trail lets a real swing run and only cuts it once it has
//   clearly turned, so a winning round trip keeps most of a multi-percent move against
//   a 60 bps round-trip fee (edge well over 3x the fee when the swing is real).
// Fallback: an entry with no filled trade ranks below every entry that traded, so if
//   nothing has qualified by step 240 (of 288), buy 50% of holdings in the asset with
//   the strongest 12-candle momentum and ride the same trailing stop. Half size keeps
//   the cost of merely qualifying small if the window stays quiet.
// No new entry after step 283: a position opened later cannot clear its fees before
//   the forced flatten at the end.
//
// Backtest (exact-fee replica of the ledger rules, float prices):
//   - Kit practice window (2026-12-01 -> 2026-12-04, alts +7..+10% vs BTC): score
//     1.0460, final 1.0922 BTC, worst drawdown 4.23%, 4 trades (2 round trips),
//     vs v1's 1.0323 / 1.0595 / 2.57% / 17 trades.
//   - Second half of practice alone: 0.9998. Sign-flipped (downtrend) practice:
//     0.9623. Practice returns scaled 0.4x (quiet ranging): 1.0046 — the fallback
//     trade only. Shuffled/drifted synthetic variants: median ~0.98-1.00.
//   Full-size single swings are deliberately high-variance: the drawdown is deeper
//   than v1's, and in a window where both swings whipsaw this bot loses to v1. The
//   bet is that one or two decisive dislocations beat seventeen small ones after fees.
//
// Protocol (agent-fun/btc-ledger/v1), one JSON object per line each way, nothing else:
//   - In: {"asset":"ETH","t":<close ms>,"open":"...","high":"...","low":"...","close":"...","volume":"0"}
//     Prices are decimal integer strings in pBTC per whole unit; volume is always "0".
//     One line per asset per 15-minute step, in the order ETH, SOL, RAY.
//   - Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N} (N whole, 20..100).
//     Any other answer counts as a hold. Read lines until end of input, then exit.
//
// Ledger tracking (only as far as correct sizing and fill-awareness need):
//   - An order decided on an asset's line fills at the open of that asset's next candle:
//     when the asset's next line closes exactly one step later the order filled; when it
//     is later (no candle at the next step) the order was rejected and nothing changed.
//     A rejected buy does not consume one of the two entries.
//   - Total holdings E = BTC balance + the open position at its latest close, no fee.
//     A buy is only decided when its spend fits the BTC balance (there is never another
//     buy waiting to fill: one position at a time), so it is never rejected for funds.
//   - All prices and amounts are BigInt: the strings are exact, no float touches them.
//
// Deterministic: no randomness, no clock, no network — two runs on the same candles
// decide alike. The step index is derived from candle timestamps, not wall time.

const STEP_MS = 15 * 60_000;
const LOOKBACK = 12; // candles (3 hours) back for the dislocation reference close
const TREND_LOOKBACK = 32; // candles (8 hours) back for the trend reference close
const DIP_BPS = 200; // dip: close this far below the 12-candle reference
const DIP_TREND_FLOOR_BPS = -200; // ...while the 32-candle move stays above this
const BREAKOUT_BPS = 200; // breakout: close this far above the 12-candle reference
const BREAKOUT_TREND_BPS = 300; // ...and this far above the 32-candle reference
const STOP_BPS = 250; // trailing stop: this far below the peak close since entry
const BUY_PCT = 100; // percent of total holdings per swing entry
const FALLBACK_PCT = 50; // percent for the late qualifying trade
const FALLBACK_STEP = 240; // of 288: if still untraded here, take the fallback
const LAST_ENTRY_STEP = 283; // no new entry after this step
const MAX_ENTRIES = 2; // at most two round trips in the whole window
const COOLDOWN_STEPS = 16; // 4 hours between an exit fill and the next entry
const FEE_NUM = 9970n; // 0.3% fee: keep 9970 of every 10000
const FEE_DEN = 10000n;
const SCALE = 1_000_000_000_000n; // 10^12: pBTC per BTC, and 10^-12 units per whole unit
const HOLD = '{"action":"hold"}\n';

/** Close history (newest last, capped) and latest close for one asset. */
interface AssetView {
  closes: bigint[];
  lastClose: bigint | null;
}

const views = new Map<string, AssetView>();
/** BTC balance in pBTC; starts at 1 BTC and only moves when an order fills. */
let balance = 1_000_000_000_000n;
/** The single open position, if any. entry/peak are closes (decision-time reference). */
let open: { asset: string; qty: bigint; entry: bigint; peak: bigint } | null = null;
/** The single order waiting to fill at its asset's next candle open, if any. */
let pending: { asset: string; side: 'buy' | 'sell'; t: number; spend: bigint } | null = null;
/** Entries decided and not rejected (a rejected buy hands its slot back). */
let entriesUsed = 0;
/** Filled trades of our own (the fallback only fires while this is zero). */
let filledTrades = 0;
/** Step index at which the last exit filled; -Infinity before any exit. */
let lastExitStep = -1_000_000;
/** Timestamp of the first candle seen; step index = (t - firstT) / STEP_MS. */
let firstT: number | null = null;
/** Asset chosen for the fallback buy this step, once step FALLBACK_STEP is reached. */
let fallbackTarget: string | null = null;
let fallbackStepChosen = -1;

function view(asset: string): AssetView {
  let v = views.get(asset);
  if (v === undefined) {
    v = { closes: [], lastClose: null };
    views.set(asset, v);
  }
  return v;
}

/** Total holdings E: balance plus the open position at its latest close, no fee. */
function totalHoldings(): bigint {
  let e = balance;
  if (open !== null && open.qty > 0n) {
    const last = view(open.asset).lastClose;
    if (last !== null) e += (open.qty * last) / SCALE;
  }
  return e;
}

/**
 * Settle the order waiting on this asset. It filled at this candle's open only when
 * this is the very next step; otherwise it was rejected and nothing changed.
 */
function settle(asset: string, t: number, openPrice: bigint, step: number): void {
  if (pending === null || pending.asset !== asset) return;
  const p = pending;
  pending = null;
  if (t !== p.t + STEP_MS) {
    // Rejected (no candle at the next step): a buy hands its entry slot back, and a
    // rejected sell leaves the position open to be exited on a later line.
    if (p.side === 'buy') entriesUsed -= 1;
    return;
  }
  if (p.side === 'buy') {
    const qty = ((p.spend * FEE_NUM) / FEE_DEN) * SCALE / openPrice;
    if (qty === 0n) {
      entriesUsed -= 1; // rejected at the fill: takes no BTC, consumes no entry
      return;
    }
    balance -= p.spend;
    if (open !== null) {
      open.qty = qty;
      open.entry = openPrice; // the swing is measured from the fill, not the decision close
      open.peak = openPrice;
    }
    filledTrades += 1;
  } else {
    if (open === null || open.qty === 0n) return;
    balance += ((open.qty * openPrice) / SCALE) * FEE_NUM / FEE_DEN;
    open = null;
    filledTrades += 1;
    lastExitStep = step;
  }
}

/** True when close k is more than `bps` above (bps > 0) or below (bps < 0) ref. */
function beyond(k: bigint, ref: bigint, bps: number): boolean {
  return bps >= 0
    ? k * 10000n > ref * BigInt(10000 + bps)
    : k * 10000n < ref * BigInt(10000 + bps);
}

/**
 * Pick the fallback asset: strongest 12-candle momentum on closes through the
 * previous step (every asset's history is complete for past steps at this point).
 * Ties keep the earliest asset in ETH, SOL, RAY order (insertion order of views).
 */
function chooseFallbackTarget(): string | null {
  let best: string | null = null;
  let bestNum = 0n;
  let bestDen = 1n;
  for (const [asset, v] of views) {
    if (v.closes.length <= LOOKBACK) continue;
    const now = v.closes[v.closes.length - 1];
    const ref = v.closes[v.closes.length - 1 - LOOKBACK];
    // Compare now/ref against bestNum/bestDen by cross-multiplication (exact).
    if (best === null || now * bestDen > bestNum * ref) {
      best = asset;
      bestNum = now;
      bestDen = ref;
    }
  }
  return best;
}

/** Decide a buy of `pct` percent on this asset's line, if the spend fits the balance. */
function decideBuy(asset: string, t: number, close: bigint, pct: number): string {
  const spend = (totalHoldings() * BigInt(pct)) / 100n;
  if (spend <= 0n || spend > balance) return HOLD;
  open = { asset, qty: 0n, entry: close, peak: close };
  pending = { asset, side: 'buy', t, spend };
  entriesUsed += 1;
  return `{"action":"buy","pct":${pct}}\n`;
}

/**
 * The decision for one candle line. A line it cannot read (never sent by the replay:
 * not JSON, a price that is not a U64 decimal of at most 20 digits) is answered hold,
 * so it stays in lockstep whatever comes.
 */
function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open: openStr, close: closeStr } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof openStr !== 'string' ||
    typeof closeStr !== 'string' ||
    !/^[0-9]{1,20}$/.test(openStr) ||
    !/^[0-9]{1,20}$/.test(closeStr)
  ) {
    return HOLD;
  }
  const name = asset as string;
  const now = t as number;
  const o = BigInt(openStr);
  const k = BigInt(closeStr);
  if (firstT === null) firstT = now;
  const step = Math.round((now - firstT) / STEP_MS);

  settle(name, now, o, step);

  const v = view(name);

  // Arm the fallback once, at the first line of step FALLBACK_STEP or later, while
  // still untraded: choose on closes through the previous step, before this close
  // is pushed. Re-choose on a later step if the target had no candle to buy on.
  const fallbackArmed =
    filledTrades === 0 && entriesUsed === 0 && open === null && pending === null &&
    step >= FALLBACK_STEP && step <= LAST_ENTRY_STEP;
  if (fallbackArmed && fallbackStepChosen !== step) {
    fallbackTarget = chooseFallbackTarget();
    fallbackStepChosen = step;
  }

  v.closes.push(k);
  if (v.closes.length > TREND_LOOKBACK + 1) v.closes.shift();
  v.lastClose = k;

  // Exit: trailing stop below the peak close since entry. While a sell is waiting
  // to fill, hold; if it was rejected, settle() left the position open and the
  // stop is simply re-evaluated on this line.
  if (open !== null && open.asset === name && pending === null) {
    if (k > open.peak) open.peak = k;
    if (k * 10000n < open.peak * BigInt(10000 - STOP_BPS)) {
      pending = { asset: name, side: 'sell', t: now, spend: 0n };
      return '{"action":"sell","pct":100}\n';
    }
    return HOLD;
  }

  // Entry: only when completely flat, with an entry slot left, past the cooldown,
  // and early enough for the swing to clear its fees.
  if (
    open !== null || pending !== null || entriesUsed >= MAX_ENTRIES ||
    step > LAST_ENTRY_STEP || step - lastExitStep < COOLDOWN_STEPS
  ) {
    return HOLD;
  }
  if (fallbackArmed) {
    // The qualifying trade takes priority over a late dislocation signal.
    return name === fallbackTarget ? decideBuy(name, now, k, FALLBACK_PCT) : HOLD;
  }
  if (v.closes.length <= TREND_LOOKBACK) return HOLD;
  const ref = v.closes[v.closes.length - 1 - LOOKBACK];
  const trendRef = v.closes[v.closes.length - 1 - TREND_LOOKBACK];
  const dip = beyond(k, ref, -DIP_BPS) && !beyond(k, trendRef, DIP_TREND_FLOOR_BPS);
  const breakout = beyond(k, ref, BREAKOUT_BPS) && beyond(k, trendRef, BREAKOUT_TREND_BPS);
  if (dip || breakout) return decideBuy(name, now, k, BUY_PCT);
  return HOLD;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays inside
 * its line (the replay never sends one), an empty line is a line, and a last line
 * with no newline is yielded too. Each is answered before the next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(decide(line))) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
