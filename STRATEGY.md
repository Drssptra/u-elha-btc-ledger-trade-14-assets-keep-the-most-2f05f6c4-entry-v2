# Strategy — Ledger Swing II

A one-swing-at-a-time trader for ETH, SOL and RAY quoted in BTC, on 15-minute
candles. It starts with 1 BTC of paper money and answers each candle line with a
buy, sell or hold. The score is final BTC × (1 − worst drawdown).

This is v2 of "Ledger Swing". v1 traded every 150–200 bps wiggle at 50% size
across all three assets (17 trades on the practice window, score 1.0323). The fee
is 30 bps a side, so a round trip must clear 60 bps before it earns anything, and
the drawdown term punishes churn a second time. v2 concentrates instead: **one
position at a time, full size, at most two entries in the whole 288-step window**,
only on a dislocation large enough that the intended gross edge is several times
the round-trip fee. If nothing qualifies, it sits in BTC — keeping the most BTC
includes not donating it to fees.

## Signals

Entry, only when completely flat, with an entry slot left, at least 16 steps
(4 hours) after the last exit filled, and no later than step 283:

- **Dip buy (the main swing)** — close more than **200 bps below** the close
  12 candles (3 hours) ago, while the 32-candle (8-hour) move is still above
  −200 bps. A sharp dip inside a trend that has not broken, bought for the
  snap-back. Backtesting showed chasing ordinary breakouts hurt: a +200 bps pop
  on 15-minute candles is often the top, not the start.
- **Breakout buy (rare)** — close more than **200 bps above** the 12-candle
  reference **and** more than **300 bps above** the 32-candle reference. Only a
  confirmed strong trend is chased.
- Size: **100% of total holdings**. One asset, one swing.

Exit: sell 100% on a **250 bps trailing stop** below the highest close since
entry. No take-profit cap — the trail lets a real swing run and cuts it only once
it has clearly turned, so a winning round trip keeps most of a multi-percent move
against a 60 bps round-trip fee (gross edge well over 3× the fee when the swing
is real; a swing that never develops is cut by the same trail).

Fallback: an entry with no filled trade ranks below every entry that traded, so
if nothing has qualified by step 240 of 288, the bot buys **50% of holdings** in
the asset with the strongest 12-candle momentum and rides the same trailing stop.
Half size keeps the cost of merely qualifying small if the window stays quiet.
No new entry after step 283: a position opened later cannot clear its fees before
the forced flatten at the end.

## Backtest

Exact-fee replica of the ledger rules (integer pBTC accounting, fills at next
candle open, forced flatten at the end), running the shipped `main.ts` itself:

| Window | Score | Final BTC | Worst drawdown | Trades |
| --- | --- | --- | --- | --- |
| Kit practice, 2026-12-01 → 2026-12-04 (alts +7–10% vs BTC) | **1.0460** | 1.0922 | 4.23% | 4 (2 round trips, both RAY) |
| v1 "Ledger Swing", same window | 1.0323 | 1.0595 | 2.57% | 17 |
| Hold (no trades) | 1.0000 | 1.0000 | 0% | 0 — ranks below every trader |

Robustness checks on transformed practice returns (float replica): second half of
practice alone 0.9998; sign-flipped returns (a downtrend mirror) 0.9623; returns
scaled 0.4× (quiet ranging) 1.0046, where only the fallback trade fires;
shuffled and drifted synthetic variants median ≈ 0.98–1.00. The parameters were
chosen from a grid over lookback (8/12/16), band (150–200 bps), trend filter,
trailing stop (200–300 bps), size (50/80/100%) and round-trip cap, scored across
those trending and ranging variants rather than on the practice window alone —
the practice-maximal settings (3 round trips, no trend filter) were rejected as
overfit to one strongly rising window.

Honest caveat: full-size single swings are deliberately high-variance. The
drawdown is deeper than v1's, and in a window where both swings whipsaw this bot
loses to v1. The bet is that one or two decisive dislocations beat seventeen
small ones after fees.

## Ledger bookkeeping

The bot tracks its own BTC balance, the single position and the single pending
order with exact BigInt arithmetic, the same way the replay does:

- An order decided on an asset's line fills at the open of that asset's next
  candle. When the asset's next line closes exactly one step later the order
  filled; when it is later (no candle at the next step) the order was rejected
  and nothing changed. A rejected buy hands its entry slot back; a rejected sell
  leaves the position open and the stop is re-evaluated on the next line.
- Total holdings = BTC balance + the open position at its latest close, no fee.
  A buy is only decided when its spend fits the BTC balance, so it is never
  rejected for funds.
- The step index is derived from candle timestamps, never wall time.
- All prices and amounts are BigInt; no float ever touches a price. (The one
  float-free comparison for fallback momentum uses cross-multiplication.)

## Determinism

No randomness, no clock, no network. Two runs on the same candles give the same
decision on every line (verified on the practice window).
