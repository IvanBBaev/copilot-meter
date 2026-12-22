# Copilot Meter

Shows what Copilot has cost so far, in dollars, in the VS Code status bar next to the Copilot icon,
and every metric the local Copilot data allows in a details view.

## Data sources

| Source | What it gives | Cost |
|---|---|---|
| `~/.copilot/session-store.db` (`assistant_usage_events`, `sessions`, `turns`, `session_files`, `session_refs`) | Every Copilot CLI model call: tokens, cache, reasoning, latency, initiator, effort, model | exact |
| `~/.copilot/session-state/*/events.jsonl` | Older Copilot CLI sessions that never reached the store | exact |
| VS Code `workspaceStorage/*/chatSessions`, `globalStorage/emptyWindowChatSessions` | Copilot Chat requests in VS Code: prompt/output tokens, model, multiplier | not recorded |

The Copilot files are only read. Older sessions and VS Code Chat are imported into the extension's
own `history.db` (in its global storage), rebuilt in full 5 seconds after start-up and every
15 minutes, or on demand with **Copilot Meter: Re-import History**.

## Status bar

- Text: cost so far this month (or the last 7 days / today / the last hour / the live session, see
  `copilotMeter.statusBarPeriod`). `$(pulse)` appears while a Copilot CLI session is making calls.
- Background: yellow at 75% of the monthly budget or 100% of the daily budget, red at 100% of the
  monthly budget or 300% of the daily budget.
- Hover: last hour (burn rate), today, last 7 days, month, remaining or over-budget amount,
  forecast, and the live or last session with its model, effort and current context size.

## Details view (click the status bar item)

Budget row (always current): last hour, today, month, over budget / remaining, forecast.

Per period (Today, Last 7 days, This month, Last 30 days, All time):

- Cost, model calls, sessions, prompts, calls per prompt, cost per prompt / call / session /
  active hour, cache hit rate, context size (avg, p50, p95, max), tokens in / out / reasoning /
  cache write, latency (avg, p50, p95), time to first token, output speed, legacy premium-request
  equivalent, compactions, content-filter hits, files created and edited, commits / PRs / issues.
- Insights: plain-language notes on what drives the cost (max effort, sub-agents, cache writes,
  large contexts, long autonomous runs).
- Breakdowns: token type, initiator (user / agent / sub-agent / compaction), reasoning effort,
  model, context-size buckets, finish reasons, repositories, most expensive sessions, most
  expensive prompts, hour of day, day of week, daily, weekly, monthly.
- VS Code Copilot Chat: requests, prompt and output tokens, tool rounds, premium requests, by
  model, by workspace and by day (no dollar figures: VS Code does not record cost).

## Settings

Click the status bar item and open **Settings** at the top of the view, or use the regular VS Code
settings (`copilotMeter.*`). Every setting is defined once in `settings.js`;
`npm run sync-settings` regenerates the `package.json` block from it.

Groups: Budget (monthly budget, price per credit, working days, billing cycle start day), Status
bar (main and second amount, what the colour follows and at which percent, pulse icon, refresh,
position), Alerts in VS Code, Copilot CLI hook, Hard stops, Details view, Data.

## Copilot CLI hook

`hook/` holds the token-alert hook; `npm run install-hook` copies it to `~/.copilot/hooks`.
It shows a popup when a budget threshold is crossed, a notification when a session runs on max
effort and the cost of a session when it ends. The extension writes the shared settings to
`~/.copilot/hooks/token-alert/config.env`.

### Hard stops (off by default)

With **Enable hard stops** on, the hook checks limits before every tool call: AI credits per
session, per day and per billing month, and optionally sessions on max effort. When a limit is
reached it holds the tool call and shows a dialog: **Stop**, **Continue this session** or
**Continue all sessions**. No answer within 60 seconds stops. After Continue, the dialog comes
back each time another $1,000 (setting) has been spent. With **Ask whether to continue** off, the
call is blocked without asking. Hard stops can be paused for 1, 4 or 24 hours from the Settings form.

## Assumptions

- `total_nano_aiu` is in billionths of an AI credit; one AI credit costs $0.01 and 1,900 credits are
  included per month (Copilot Business). All three are settings.

## Build and install

```bash
npm run package                    # dist/copilot-meter-<version>.vsix
bash scripts/package.sh --install  # build and install into VS Code
npm run install-hook               # install the Copilot CLI hook
```

No dependencies and no build step: plain JavaScript checked with `// @ts-check`, reading SQLite
through the system `sqlite3`.
