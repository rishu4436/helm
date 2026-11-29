# Agent backtesting and replay

## Backtest lab (`/agents/backtest`, `POST /v1/backtests`)
- Data: **real historical candles** from the venue's public market-data API (Binance or Bybit, spot or perp), fetched server-side
  and cached. Results are labelled "HISTORICAL BACKTEST — simulated on past candles, not exchange fills".
- No look-ahead: signals evaluate on the close of completed bar i using bars ≤ i; fills at the **open of bar i+1** with adverse slippage.
- Stops/take-profits are checked against bar high/low from the entry bar; if both touch in one bar the stop is assumed first;
  a gap through the stop fills at the bar open (worse), never at the stop price.
- Configurable: capital, sizing (% of equity), direction, leverage (perp), taker fee per side, slippage (bps), funding % per 8 h (perp), SL/TP.
- Metrics: total return, buy-and-hold benchmark, max drawdown, trades, win rate, average win/loss, profit factor, exposure, fees, funding, final equity. CSV export.
- Not supported in backtests: account-dependent operands (`portfolio`, `position`) and historical funding-rate rules — the API refuses them with a clear message.
- Limits: at most 5000 candles per backtest (RANGE_TOO_LARGE otherwise); history is fetched page by page from the venue API through a rate limiter. Live agent evaluation keeps ≤ 600 bars per window.

## Try HELM Basic replay (`/agents/replay`, `POST /v1/agents/replay`)
For a predictable public demonstration HELM ships a **deterministic synthetic** BTC/USDT 1-minute series (480 bars, seeded PRNG
plus a scripted 4 % dip, recovery, consolidation under 61 000 and breakout to ~62 300). It is identical on every run and always
labelled "REPLAY · deterministic synthetic prices · not live market data · replayed movements did not happen in real time".
The real evaluator and trigger state machine run on it bar by bar (replay clock, no look-ahead). A triggered approval-mode
agent shows a REPLAY proposal; the visitor can confirm it into an isolated in-page replay sandbox (fills at the replay price,
protective stop honoured), or reject it. Nothing touches an exchange, a demo account, or the SIMULATED ledger, and no proposal
or order rows are written (asserted by `agents.test.ts`).
