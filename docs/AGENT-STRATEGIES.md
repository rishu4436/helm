# HELM Agent strategies

All strategies are **deterministic rules** evaluated by `packages/agent-engine` on completed candles. No LLM is used to decide
anything. The same code runs in the worker, the backtester and the Try HELM Basic replay.

## Strategy DSL
A strategy is `{ timeframe, root }` where `root` is a tree of groups (`and` / `or`, depth ≤ 4, ≤ 12 rules) and rules
`left <comparator> multiplier × right`. Comparators: `gt, gte, lt, lte, eq, crosses_above, crosses_below`.
A cross needs the previous completed bar (series) or the previous persisted evaluation (scalars).

Operands:

| Kind | Calculation |
|---|---|
| `const` | A number. |
| `price` | close / open / high / low of the completed bar. |
| `volume` | Bar volume. |
| `sma(n, source)` | Arithmetic mean of the last n closes (or volumes). |
| `ema(n)` | α = 2/(n+1), seeded with the SMA of the first n values. |
| `rsi(n=14)` | Wilder's RSI (Wilder smoothing of average gain/loss). |
| `macd(12,26,9)` line / signal / hist | EMA12 − EMA26; signal = EMA9 of MACD; hist = MACD − signal. |
| `bollinger(n=20,k=2)` upper/mid/lower | SMA ± k·σ (population σ). |
| `atr(n=14)` | Wilder ATR of true range. |
| `highest(n)` / `lowest(n)` | Highest high / lowest low of the **previous** n bars (current bar excluded so a break is meaningful). |
| `pct_change(n)` | (close / close n bars ago − 1) × 100. |
| `volatility(n)` | Population standard deviation of simple returns over n bars, in %. |
| `funding_rate` | Current perpetual funding rate (venue public data). |
| `portfolio.<metric>` | From the owner's own connected account: equity_usd, gross_exposure_usd, max_concentration_pct, stable_pct, drawdown_pct, unprotected_positions, max_leverage, margin… |
| `position.<metric>` | quantity, notional_usd, unrealized_pnl_usd, pnl_pct, leverage, liquidation_distance_pct. |
| `time.<metric>` | hour_utc, weekday_utc, minute_utc (for schedules such as DCA). |

Indicator values inside the warm-up window are `null` (never guessed); a rule with `null` input evaluates to "missing data" and cannot trigger.

## Trigger semantics
- **edge** (default): fires only on an observed false → true transition. A condition already true at activation does not fire until it has been false once.
- **level**: fires while true, re-arming after a false evaluation (`rearm`).
- `consecutive` (debounce), `cooldownSec`, `maxTriggers`, `startAt` / `expiresAt`, daily proposal/order caps.
- Each evaluation stores a human-readable trace ("price crosses above 61000.00: satisfied — price 61027.91 vs 61000.00 (previous 60973.80 vs 61000.00)").

## Templates (31)
**Sentinels (alerts):** price threshold, percentage move, volume spike, volatility change, funding-rate threshold.
**Strategies:** price breakout, price breakdown, volume-confirmed breakout, SMA crossover, EMA crossover, RSI threshold, RSI cross,
MACD crossover, Bollinger re-entry, trend following (EMA20×EMA50 above EMA200), mean reversion (below lower band + RSI oversold),
pullback entry, support/resistance break, scheduled DCA, funding-rate fade, take-profit monitor, stop-loss monitor.
**Guardians (risk):** missing protective stop, excessive leverage, concentration limit, drawdown alert, margin utilisation, liquidation proximity.
**Portfolio:** allocation drift, stablecoin allocation, equity change.

Templates produce ordinary DSL that the no-code rule builder can edit. Validation (`validate.ts`) returns errors (e.g. leverage
above the agent's limit, spot with leverage, someone else's account) and warnings (no protective stop, high leverage) and a
plain-language summary the user approves at activation.

## What strategies can and cannot do
They can prepare a proposal (side, size, optional protective stop/take-profit, leverage within limits). They cannot submit
orders, withdraw, transfer, change account settings, or bypass the Shield risk check, which runs again on the fresh preview at confirm time.
