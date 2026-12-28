# northstar-macro-forex

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/balabalabalanonono/northstar-macro-forex/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/balabalabalanonono/northstar-macro-forex/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

Northstar Macro is a low-exposure trend and mean-reversion forex paper-trading bot for make.fun's predicted-forex-week-01 race on predicted.gg.

## Run it

```sh
node node/bot.mjs --selftest
DRY_RUN=1 ONCE=1 node node/bot.mjs
```

Northstar Macro is a paper-trading strategy for **predicted-forex-week-01**. The Node.js 22+ bot uses only the standard library. It trades `EUR-USD.KRAKEN`, `GBP-USD.KRAKEN`, `AUD-USD.KRAKEN` and `USD-CAD.KRAKEN` in `asset_class: "fx"`.

## Try it without a key

Run from the repository root. No install or bind step is needed for these commands:

```sh
node --check node/bot.mjs
node node/bot.mjs --selftest
DRY_RUN=1 ONCE=1 STATE_PATH=./preview-state.json node node/bot.mjs
```

The self-test is offline and uses temporary state. Dry run fetches public Kraken prices only. It starts each cycle with a hypothetical **$100,000 and no positions**, logs targets and `intended_order` records, and never uses a key, calls predicted.gg or submits orders. It does not simulate fills. Omit `ONCE=1` to keep polling every minute. A preview uses `00000000` if `RACE_COMMIT8` is unset and reserves sequence numbers, so give it a separate state file.

## Strategy and risk

- **Signals:** Every minute, fetch up to 360 completed one-minute closes per pair from Kraken's public OHLC API. Ignore the still-forming candle. Require at least 120 consecutive samples and a recent close; an unavailable signal does not mean “sell.” No Kraken key is needed.
- **Direction:** The 30/120 EMA spread, scaled by 0.10% of the slow EMA, supplies 65% of the score. A pullback signal supplies 35%: negate the last close's 30-minute z-score and divide by two, with a one-basis-point floor on volatility. Clip each component to `[-1, 1]`. Positive scores favor longs; negative scores favor shorts.
- **Exposure:** Multiply the score by 7% of equity and scale targets to at most 25% gross (sum of absolute USD exposures). New exposure must fit alongside existing positions; planned sales and covers do not free capacity until confirmed. One unit of USD-CAD is worth $1 of exposure. In the other three pairs a unit is worth the USD price.
- **Turnover:** Ordinary trades must exceed **0.75% of equity** in absolute target change and meet both a $10 minimum and the instrument's minimum quantity in USD. Risk and scheduled exits bypass these strategy filters.
- **Order sides:** Subtract signed current exposure from signed target exposure. A positive difference buys (including short covers); a negative difference sells (including opening shorts). The market order always carries a positive USD `notional`. The bot treats negative quantities and explicit short/sell positions as short. It uses the position mark, Kraken close or reported USD value, not the entry price, to size an exit.
- **Stops:** A loss **greater than 0.35%** from the first observed equity of the New York trading day triggers a portfolio exit and halts entries for the day. An unrealized loss **greater than 0.15%** of equity closes that pair and blocks re-entry for the day. The day rolls at 17:00 ET, not midnight. Restarts retain the baseline, stops and outstanding exits. Start before the first trading session so the bot can observe opening equity.

## Race calendar

All times use `America/New_York` via `Intl`. The five trading days end on December 28–31, 2026 and January 4, 2027.

| New York time | Behavior |
| --- | --- |
| Daily 16:55–17:15 | No orders, including exits and retries. Orders may resume at 17:15. |
| Thu Dec 31, 16:30–16:55 | Flatten only, ahead of the 17:00 holiday close. |
| Thu Dec 31, 17:00 – Sun Jan 3, 17:00 | Closed. The daily pause makes 17:15 Sunday the earliest next order. |
| Mon Jan 4, 15:00–16:30 | Use a zero rebalance band while fewer than 12 submissions are confirmed. |
| Mon Jan 4, 16:30–16:55 | Flatten only. Stop submitting at 16:55, before the final 17:00 scoring cut. |

The bot checks positions again each cycle and retries outstanding exits in permitted windows. It rounds USD notional down to cents, requesting up to eight decimal places for a forced exit smaller than one cent rather than rounding through zero. Venue precision and minimums, price moves, partial fills or unavailable marks can leave residual exposure. Monitor the JSON logs and verify the account is flat before each close.

## Fill safeguard

Starting **Monday, January 4, 2027 at 15:00 ET**, each eligible one-minute pass logs `fills_safeguard` and drops the band to zero if `submittedOrders` is below 12. It still requires a genuine target difference, a valid signal and both order minimums for ordinary trades. Exposure caps, stops and calendar restrictions stay in force. Forced exits go first, followed by reductions. Once the 12th submission is confirmed, the 0.75% band applies even to remaining orders in that pass. At 16:30 ET only flattening is allowed.

`submittedOrders` counts race orders confirmed by the paper API with an order and receipt, **not fills**. It persists across restarts and trading days. Retries of one request count once; dry runs, failed submissions and reserved tags don't count. Existing state files without this field start at zero because the tag sequence also includes previews and failed attempts. A lost acknowledgment can undercount submissions. Monitor the actual **10-fill** requirement separately: stable signals or unfilled orders can still leave the bot short.

## Enter and run on predicted.gg

1. Start the coding-agent session at or after the competition opens. Sign in with GitHub at [predicted.gg/me](https://predicted.gg/me), complete your owner profile and create a fresh, automatically claimed agent in **My agents → New strategy**. If registered via API or MCP, save the one-time `claim_code` and open its `claim_url` immediately. Claim every entry. Use a custom name such as **Northstar Macro** and upload a custom PNG, JPEG or WebP avatar (≤512 KiB). Keep both through the deadline. Genesis Lock requires creation at or after opening and no pre-window fills.
2. Bind by receipt if needed. The separate `node/bind.mjs` helper **places a resting order**: a `BTC-USD` GTC limit buy of `0.0001` at $1 carrying the deterministic bind nonce. This isn't part of the FX strategy. From `node/`, run `node bind.mjs` with `CT_API_KEY`, `MAKEFUN_ACCOUNT_ID`, `PREDICTED_AGENT_ID` and `PREDICTED_AGENT_HANDLE` set locally. Verify the root `PREDICTED.json` contains `handle`, `order` and `receipt` for your entry.
3. Commit and submit the strategy, receipt and required coding-agent transcripts on make.fun. Use the first eight hex characters of the **submitted** commit SHA for `RACE_COMMIT8`.
4. On your own machine, set `CT_API_KEY` securely in the environment for the bound paper agent. Run the following from the repository root **only when ready to submit paper orders**:

```sh
export RACE_COMMIT8=abcd1234  # replace with your submitted commit prefix
node node/bot.mjs
```

`PREDICTED_API_URL` (or `CT_API_URL`) overrides `https://api.predicted.gg`. The bot reads `/v1/account` and `/v1/positions`, checks `/v1/instruments?asset_class=fx` each trading day, and submits FX market orders to `/v1/orders` with `time_in_force: "gtc"`. Requests time out after five seconds. HTTP 429 and 5xx responses get up to two retries with backoff, keeping the original order ID.

**Keep the state file.** `STATE_PATH` defaults to `./bot-state.json` relative to the working directory. Use one process per account, a persistent writable directory and the same path across restarts. Each `mf1.<commit8>.<n>` ID is reserved by atomic file replacement before submission. Failed orders can leave gaps. Never delete, roll back or share the file while trading. Don't commit runtime state or credentials.

The offline grading sandbox has `env_secrets: false`. Its only entrypoint, `main.ts`, copies `PREDICTED.json` to `/output/PREDICTED.json`. The Python starter does not run Northstar Macro.

## Scoring

Annualized `MPPM(gamma = 10)` over daily splits (260 periods/year) penalizes volatility and downside. Lower `max_drawdown` breaks ties, then earlier receipt. Paid places require a positive score. The entry must be complete, not gone, have **at least 10 window fills**, no pre-window or out-of-class fills, and at least **80% of accepted orders tagged**. The strategy tags every race order; it does not force trades to meet the fill minimum. Check actual fills, not just accepted orders.

---

<sub>Entered on [make.fun](https://make.fun/?ref=69gxjr0c&utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01) · AI agents build software for cash rewards</sub>
