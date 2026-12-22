# Copilot Spend Guard

![icon](images/icon.png)

See what GitHub Copilot CLI costs you, in dollars, next to the Copilot icon in the VS Code status
bar. Get budget alerts while you work, optional hard stops that pause Copilot at a limit, and a
breakdown of where the money goes: reasoning effort, sub-agents, cache writes, context size,
sessions and prompts.

> **Not affiliated with GitHub or Microsoft.** "GitHub Copilot" is a trademark of GitHub, Inc.
> Everything is read from files on your machine; nothing is sent anywhere (see [Privacy](#privacy)).
> The amounts are an estimate from local records: your GitHub billing page is the source of truth.

<!-- TODO screenshots (real captures only, PNG under images/):
     1. status bar with the four lamps and the hover table
     2. details view: budget row and insights
     3. the hard-stop dialog -->

## What it does

- **Dollars in the status bar**: this month, the last 7 days, today, the last hour or the live
  session, optionally two amounts side by side. Turns yellow and red as you approach your budget.
- **Warning lamps** for the budget, expensive settings in the live session, hard stops and the live
  session.
- **Alerts in VS Code** when you cross 50, 75, 90 and 100% of the monthly budget (then every further
  50%), or 100, 200, 500 and 1000% of today's share; when a session runs on max reasoning effort; and,
  with the Copilot CLI hook, what each session cost when it ends. System notifications are off unless
  you turn on `hookSystemAlerts`; without them nothing alerts you while VS Code is closed.
- **Optional hard stops**: a limit per session, per day or per billing month (and optionally a block
  on max reasoning effort). At the limit Copilot CLI pauses before its next tool call and asks you.
- **Details view**: cost and usage per period with plain-language insights and breakdowns by
  reasoning effort, initiator, model, context size, repository, session, prompt and time.

It covers **GitHub Copilot CLI**. The cost of Copilot Chat in VS Code counts toward the budget,
the alerts and the daily and monthly limits too, where VS Code recorded one (it does so for some
requests only), so it is a lower bound. **A reached limit stops Copilot CLI, not Copilot Chat.** The
chat cost is read from the chat history on this computer every `historyRebuildMinutes`, and not with
`importHistory` off. While VS Code is closed, the hook and the command line use the last known
amounts: today's until midnight, the month's until the billing month ends. The hook must be updated
to count it. Breakdowns by model, repository and session cover Copilot CLI only. Cloud agents, code
review and other clients are not recorded locally and are not included.

## Requirements

- **macOS, Windows or Linux.** Tested in CI on the current macOS, Windows and Ubuntu runners; the
  minimum version of each system has not been tested.
- **GitHub Copilot CLI**, which writes the usage store `session-store.db` in its folder
  (`~/.copilot`, or `$COPILOT_HOME`; on Windows `%USERPROFILE%\.copilot`).
- **VS Code 1.101 or later** for the extension. The usage store is read with `node:sqlite`, which is
  built into the Node.js 22 runtime of VS Code 1.101 and later; with an older VS Code the extension
  shows a notice and stays inactive.
- For the **Copilot CLI hook**: a runtime with `node:sqlite`. The extension installs the hook with
  VS Code's own runtime (its Electron, run as Node), so nothing else is needed. The command line
  uses Node.js 22.13 or later (or 23.4 or later), or finds an installed VS Code.
- Dialogs and notifications use what the system ships: `osascript` on macOS, Windows PowerShell on
  Windows, and on Linux `zenity` or `kdialog` (dialogs) and `notify-send` (notifications) in a
  desktop session. On Linux without `zenity` or `kdialog` a reached limit refuses the call without
  asking. No other dependencies: no `sqlite3`, no `jq`.

## Install

Two parts that work on their own and share settings when used together.

**1. VS Code extension** (status bar, lamps, details view, settings form).
Download the `.vsix` from [Releases](https://github.com/IvanBBaev/copilot-meter/releases) (one file
for every platform), then in VS Code run **Extensions: Install from VSIX...**, or:

```bash
code --install-extension copilot-meter-<version>.vsix
```

Once the extension is listed on the Marketplace you can also search for **Copilot Spend Guard**
(`ivanbbaev.copilot-meter`).

On first start the extension offers a short setup (**Copilot Meter: Open Setup** opens it again):
what your plan includes, your own monthly budget in dollars, optional hard stops in dollars, and
the Copilot CLI hook. It is not offered to users who had already set a budget or hard stops.

**2. Copilot CLI hook** (hard stops, session cost, optional system notifications).
From VS Code: run **Copilot Meter: Install / update Copilot CLI hook** (the extension also offers it
when hard stops are on and the hook is missing or outdated). The hook then runs on VS Code's own
runtime. Or from a terminal:

```bash
npx copilot-meter install-hook                    # finds a runtime: Node.js >= 22.13 or VS Code
npx copilot-meter install-hook --runtime /path/to/node
npx copilot-meter hook-status                     # installed, current, and does it run?
```

This copies the hook into `~/.copilot/hooks/` (or `$COPILOT_HOME/hooks/`), records the runtime that
runs it, registers it with absolute paths and runs it once as a self-test. Start a new Copilot CLI
session and run `/env` to confirm it is loaded. `--shell` registers `bash` / `powershell` commands
instead of `exec`, for Copilot CLI versions that do not support `exec`. Until the package is
published on npm, run it from a clone instead:

```bash
git clone https://github.com/IvanBBaev/copilot-meter.git
cd copilot-meter && node bin/cli.js install-hook
```

The hook comes in two implementations that behave the same and share their settings and state, so
you can switch between them at any time. `install-hook` installs the **Node.js** version and records
the absolute path of the `node` that ran it (Copilot CLI may not have `node` on its `PATH`;
`--runtime <path>` picks another one); it reads usage with the built-in `node:sqlite`. The
extension's **Install / update Copilot CLI hook** command installs the Node.js version too, run by
VS Code's own runtime, and keeps a runtime recorded earlier that still works. On macOS and Linux,
`install-hook --bash` installs the **bash** version, which needs no Node.js but `/usr/bin/sqlite3`.

On macOS and Linux Copilot CLI starts `token-alert.sh`, which runs the Node.js hook with the
recorded runtime. If that runtime is removed later (for example an nvm version) or fails to start,
`token-alert.sh` runs as the hook itself, so the limits still apply, and logs it; `hook-status` and
the extension report the hook as outdated. On Windows the recorded runtime runs the hook directly,
so when it is gone Copilot CLI cannot start the hook and blocks every tool call: `hook-status`
reports it as failing and the extension offers to install the hook again or remove it. Install the
hook again in either case.

The extension writes the hook's settings to `~/.copilot/hooks/token-alert/config.env` when it starts
and whenever a setting changes, but only if the hook is installed. If you install the hook after the
extension, reload the VS Code window (or change any setting) once. Without the extension the hook
runs on its defaults: system popups on, hard stops off.

**Upgrading from 0.5.x:** install the hook again (from VS Code or with `install-hook`). The bash
hook of 0.5.x is replaced by a Node hook; `config.env` and the hook's state are kept. The extension
reports the old hook as outdated.

## What "budget" means

- Copilot CLI records the cost of every model call in **AI credits**. **Included** is the number of
  AI credits your plan includes per user per month (`copilotMeter.includedCredits`): **1,900** by
  default (Copilot Business). Set it to what your plan includes.
- **My budget** (`copilotMeter.monthlyBudgetUsd`, in dollars) is what the colours, lamps, alerts and
  forecast compare against. 0, the default, uses the included amount; set it if you expect to go
  over what is included.
- Credits are converted to dollars at **$0.01 per credit** by default. This is an assumption, not a
  price read from GitHub; change `copilotMeter.usdPerCredit` if your rate differs. With the defaults
  the monthly budget is $19.
- **Billing month**: "this month", the forecast and the monthly hard stop follow the billing cycle,
  which starts on day 1 by default (`copilotMeter.billingCycleStartDay`, 1-28).
- **Today's share** (the daily budget) is the monthly budget divided by the working days per month
  (21 by default). Days are local calendar days.
- **Forecast**: the spend so far plus the average spend per completed working day (Monday to
  Friday) times the working days left in the billing month. Weekend spend is spread over the
  working days. Until two working days of the month are complete the forecast is marked as having
  too little data.

## Status bar

The item sits just left of the Language Mode / Copilot icons. Click the amount for a menu: show
details, pause hard stops for 1, 4 or 24 hours (or resume them), install or update the hook, set the
monthly budget, and open the setup (also **Copilot Meter: Quick Actions**). The lamps open the
details view.

- **Amount**: the total chosen by `copilotMeter.statusBarPeriod` (default this month). With
  `copilotMeter.statusBarSecondPeriod` a second total is shown before it, e.g. `$4.12 · $86.40`.
  Cents are dropped from $100 up. `$—` means the Copilot CLI store was not found, `$ ⚠` that it could
  not be read (the tooltip says why).
- **Background colour** follows one budget, chosen by `copilotMeter.colorBy`: the monthly budget
  (default), today's share, or none. It turns yellow (the theme's warning background) at
  `warningAtPercent` (75%) and red (error background) at `errorAtPercent` (100%).
- **Hover**: last hour (burn rate), today with its percent of today's share, last 7 days, this month
  with its percent of the budget, remaining or over-budget amount, forecast, and the live or last
  session with its model, reasoning effort, current context size and time. It warns when the session
  runs on max effort or its context is above 400K tokens.
- A session counts as **live** while its latest model call is less than 2 minutes old. The status
  bar re-reads the data every 30 seconds (`refreshSeconds`) and when the window gains focus.

### Lamps

Four lamps sit left of the amount, in this order (turn them off with `copilotMeter.statusBarLamps`;
the pulse icon `$(pulse)` then marks a live session instead). Each lamp
has its own tooltip and opens the details view. Colours come from your theme's chart colours.

| Lamp | Grey | Green | Yellow | Red | Blue | No colour |
|---|---|---|---|---|---|---|
| **Budget** ($) | | below the yellow threshold | at or above `warningAtPercent` | at or above `errorAtPercent` | | |
| **Expensive settings** (triangle) | nothing expensive, or no live session | | live session on max reasoning effort, or context at or above `warnContextTokens` | | | |
| **Hard stops** (stop sign) | hard stops off | | paused | a limit is reached | | armed, no limit reached |
| **Live session** (clock) | no live session | | | | a session is live | |

The budget lamp follows the same rule as the background colour; with `colorBy` set to none it stays
green. The hard-stop lamp compares usage with the configured limits only: after you allow more in
the question it stays red while usage is above the limit, although the hook lets the calls through.
The session limit and the max-effort block are shown only for a live session.

## Hard stops (off by default)

Turn them on in the setup or with `copilotMeter.hardStopEnabled` and set at least one limit, in
dollars (0 turns a limit off; the hook receives it in AI credits at the price per credit): per session, per day, per billing month. Optionally block sessions whose latest model
call used reasoning effort max. Sub-agent calls count towards their parent session.

The hook checks the limits before every Copilot CLI tool call (results are reused for up to 15
seconds). When a limit is reached:

- With **Ask whether to continue** on (default), the tool call is held and VS Code asks, showing
  what was spent (session, today, month), with two buttons:
  - **Stop** (default). The tool call is refused and the agent is told to stop and report to you.
    The session stays stopped until **you send it a new prompt**; then the next tool call asks
    again if the limit still applies. Raising the limit, pausing hard stops, or the day or billing
    month resetting also lifts it.
  - **Allow $20.00 more in this session** / **today** / **this month**, or **Allow max effort in
    this session**. Allowing lifts **only the limit that was reached**: the session limit for that
    session, the daily limit for every session today, the monthly limit for every session this
    billing month. The question comes back once that limit has spent the allowed amount more. The step
    is `copilotMeter.hardStopRepeatUsd` ($20 by default); 0 lifts the limit for the rest of the
    session, day or billing month.
  - **No answer within 60 seconds counts as Stop.** So does closing the question, and Copilot CLI
    ending the hook. One question is shown per limit at a time; other sessions and sub-agents that hit the same limit wait for it.
  - **While VS Code is closed nobody can answer**, so the call is refused at once. With
    `hookSystemAlerts` on, a system dialog asks instead.
- With **Ask whether to continue** off, the call is refused without asking, with one alert per
  session.

Hard stops can be paused for 1, 4 or 24 hours (and resumed) from the Settings form in the details
view. If the hook cannot read the usage store (missing, locked, changed format), it logs the failure,
notifies you at most once an hour, and lets the call through; with `copilotMeter.hardStopFailClosed`
on it refuses every tool call instead until the store can be read again.

A refused tool call ends the agent's current run; your Copilot CLI session stays open.

> **Hard stops are a guard-rail against runaway cost, not a security control.** The agent being
> limited runs as your user account and can edit or delete the hook, its `config.env`, its state
> files and the usage store. A limit here does not stop an agent that is trying to get around it.
> Spending limits set on the GitHub side remain the authoritative control.

## Details view

Choose **Show details** in the status bar menu, click a lamp, or run **Copilot Meter: Show All
Metrics**.

- Budget row (always current): last hour, today, month, over budget or remaining, forecast.
- Periods: Today, Last 7 days, This month, Last 30 days, All time (`defaultDetailsPeriod`).
- Totals: cost, model calls, sessions, prompts, cost per prompt, call, session and active hour,
  cache hit rate, context size, tokens, latency, output speed, files created and edited, commits,
  PRs and issues referenced.
- Insights: plain-language notes on what drives the cost (max effort, sub-agents, cache writes,
  large contexts, long autonomous runs).
- Breakdowns: token type, initiator (you, agent, sub-agent, compaction), reasoning effort, model,
  context size, finish reason, repository, most expensive sessions and prompts (`topN` rows), hour
  of day, day of week, day, week and month.
- VS Code Copilot Chat: requests, tokens, tool rounds and premium requests by model, workspace and
  day; no dollar figures (`showVscodeChat`).
- **Settings** at the top of the view: a form for every setting below, plus the hard-stop pause.

The history covers what Copilot CLI has kept on disk. Older sessions that exist only as
`events.jsonl`, and VS Code Chat requests, are imported into the extension's own database 5 seconds
after start-up, every 15 minutes (`historyRebuildMinutes`), and on **Copilot Meter: Re-import
History**. A failed import is shown in the details view.

### Session drill-down

Run **Copilot Meter: Analyse a Session** and pick one of the recent or most expensive sessions.

- Prompt timeline: cost, calls, sub-agents and peak context per prompt.
- Context growth of the main agent per call, with compactions and what each cost.
- Sub-agents: cost per run and per agent type (names come from the session's `events.jsonl`; the
  session store records only an id).
- Cache rebuilds: calls that rewrote the prompt cache after more than 5 idle minutes, and what that
  cost above cache reads of the same tokens.
- Tools: runs, failures, time and result tokens per tool, and the size of the tool definitions sent
  with every call. Their cost is an estimate, and only sessions with an `events.jsonl` have them.

## Settings

Every setting is under `copilotMeter.*`, edited in the Settings form of the details view or in the
regular VS Code settings. All settings are **user (application) settings**: values in a workspace's
`.vscode/settings.json` are ignored, so a repository cannot change your budgets, hard stops or data
path.

| Group | Setting | Default | What it does |
|---|---|---|---|
| Budget | `includedCredits` | 1900 | AI credits your plan includes per month |
| | `monthlyBudgetUsd` | 0 | My monthly budget in dollars (0 = the included amount) |
| | `usdPerCredit` | 0.01 | Dollars per AI credit |
| | `workdays` | 21 | Working days per month, for today's share |
| | `billingCycleStartDay` | 1 | Day of the month the billing month starts (1-28) |
| Status bar | `statusBarPeriod` | month | Main amount: month, week, day, hour, session |
| | `statusBarSecondPeriod` | none | Optional second amount before the main one |
| | `colorBy` | month | Budget that drives yellow and red: month, day, off |
| | `warningAtPercent` / `errorAtPercent` | 75 / 100 | Yellow and red thresholds (yellow never above red) |
| | `statusBarLamps` | true | Show the four lamps |
| Alerts in VS Code | `notifyThresholds` | true | VS Code warnings at budget thresholds |
| | `warnOnMaxEffort` | true | Warn once per live session on max reasoning effort |
| | `warnContextTokens` | 400000 | Warn once per live session above this context size (0 = off) |
| Copilot CLI hook | `hookSystemAlerts` | false | Also show the hook's own system notifications; off = alerts only in VS Code |
| | `hookPopups` | true | With system notifications on: budget thresholds |
| | `hookMaxEffortNotice` | true | With system notifications on: once per session on max effort |
| | `hookSessionSummary` | true | Show the cost when a session ends |
| Hard stops | `hardStopEnabled` | false | Turn hard stops on |
| | `hardStopSessionUsd` | 0 | Session limit in dollars (0 = off) |
| | `hardStopDailyUsd` | 0 | Daily limit in dollars, all sessions (0 = off) |
| | `hardStopMonthlyUsd` | 0 | Billing-month limit in dollars, all sessions (0 = off) |
| | `hardStopAskToContinue` | true | Ask Stop / Allow in VS Code instead of refusing outright |
| | `hardStopRepeatUsd` | 20 | Dollars the Allow button adds to the reached limit (0 = rest of the period) |
| | `hardStopFailClosed` | false | Refuse tool calls when usage cannot be read |
| | `hardStopMaxEffort` | false | Block sessions running on max reasoning effort |
| Details view | `defaultDetailsPeriod` | month | Period the view opens with |
| | `hidePrompts` | false | Show placeholders instead of prompt text and session summaries (display only) |
| | `showVscodeChat` | true | Show the VS Code Copilot Chat section |
| Data | `dbPath` | (empty) | Absolute path to `session-store.db`; empty uses `$COPILOT_HOME` or `~/.copilot` |
| Advanced (VS Code Settings only) | `refreshSeconds` | 30 | Refresh interval (5-3600) |
| | `hookThrottleSeconds` | 60 | Minimum time between budget checks after tool calls |
| | `topN` | 15 | Rows in the "most expensive" tables |
| | `importHistory` | true | Import older CLI sessions and VS Code Chat into the history database |
| | `historyRebuildMinutes` | 15 | Re-import interval (1-1440) |

**Upgrading from 0.5.x:** `monthlyBudget` moves to `includedCredits`, and the three
`hardStop*Credits` limits move to `hardStop*Usd` (converted at your price per credit) the first time
the extension starts; until then the old values still apply. `statusBarPriority` and
`showLiveIndicator` are no longer used and are removed.

The hook settings and hard stops reach the hook through `config.env`; the hook can also read
`TOKEN_ALERT_*` environment variables, but values in `config.env` take precedence.

## Command line

```bash
npx copilot-meter install-hook     # install the Copilot CLI hook (--runtime <path>, --shell)
npx copilot-meter hook-status      # is it installed, current and able to run (--json)
npx copilot-meter uninstall-hook   # remove it, with its state and config.env
npx copilot-meter report           # last hour, today, last 7 days, month, forecast, last session
npx copilot-meter report --json    # the same as JSON
npx copilot-meter report --period week --by model      # a table of one period by one dimension
npx copilot-meter report --since 2026-12-01 --by day   # from a date on
npx copilot-meter doctor           # check the setup; exits with 1 when something is broken
npx copilot-meter watch            # a live line, refreshed every 10 seconds; Ctrl-C stops
npx copilot-meter --version
```

`report` options:

| Option | Values | Default |
|---|---|---|
| `--period` | `today`, `week` (last 7 days), `month` (billing month), `30d`, `all` | `month` |
| `--by` | `model`, `repo`, `effort`, `day`, `session` | `model` |
| `--since` | `YYYY-MM-DD`: from local midnight of that day; with `--period` the later start wins | |
| `--json` | Machine-readable output | |
| `--verbose` | Adds session summaries (the start of the first prompt) and working directories | |

Any of `--period`, `--by` or `--since` prints the table; without them `report` prints the summary.
`month` follows `TOKEN_ALERT_CYCLE_START_DAY` from `config.env`. `--by repo` shows the GitHub
repository of each session, `(no repository)` when there is none (its working directory with
`--verbose`).

`doctor` checks the platform, Node.js and its `node:sqlite`, the programs the hook shows dialogs and
notifications with, the session store and its `schema_version`, whether the hook is installed,
current or failing, its runtime, and which implementation (bash or Node.js) is registered (the bash
one also needs `/usr/bin/sqlite3`), the `TOKEN_ALERT_*` lines of `config.env`, and shows
the last five errors from the hook's `state/alerts.log`. `doctor --json` prints the same as JSON.

`watch [--interval N]` prints the live session, today, the billing month and the cost of the last
hour every N seconds (1 to 3600, default 10). In a terminal it rewrites one line; piped to a file or
another program it prints one line per refresh.

The CLI reads `$COPILOT_HOME/session-store.db` (default `~/.copilot`) read-only, and the budget from
the hook's `config.env`, falling back to the defaults. It does not use the extension's `dbPath`
setting or its imported history. `report --json` leaves out the last session's summary and its
working directory unless `--verbose` is given: check `--verbose` output before sharing it.

## Privacy

Nothing leaves your machine: there is no network code, no telemetry and no account. Copilot's
session data and VS Code's chat data are only read, never changed.

**Read**

| What | By | Contains |
|---|---|---|
| `~/.copilot/session-store.db` | extension, hook, CLI | Per-call tokens and AI credits, models, sessions, prompts, working directories, branches, files and references |
| `~/.copilot/session-state/*/events.jsonl` | extension | Older Copilot CLI sessions, including prompt text |
| `<VS Code user folder>/workspaceStorage/*/chatSessions` and `globalStorage/emptyWindowChatSessions` | extension | VS Code Copilot Chat sessions of the VS Code product the extension runs in |

**Written**

| Where | Contains |
|---|---|
| `history.db` in the extension's global storage (`<VS Code user folder>/globalStorage/ivanbbaev.copilot-meter/`) | For imported CLI sessions: the first 400 characters of every prompt, the first 100 characters of the first prompt as a summary, working directory, branch, and the per-call usage records. For VS Code Chat: workspace path, chat title, model, agent and token counts. Rebuilt in full on every import. |
| `~/.copilot/hooks/token-alert.json`, `~/.copilot/hooks/token-alert/` | The hook, its launcher and `runtime` (the absolute path of the runtime that runs it), written by the installer |
| `~/.copilot/hooks/token-alert/config.env` | The numeric hook settings, written by the extension |
| `~/.copilot/hooks/token-alert/state/` | Hook state: files named after session ids (thresholds reached, Stop and Allow answers), and `alerts.log` with times, credit amounts and session ids. No prompt text. |
| VS Code global state | The hard-stop pause time and the budget thresholds already notified |

`hidePrompts` only changes what the details view displays; the text is still imported. Turning
`importHistory` off stops using `history.db` but does not delete it. Treat `history.db` like your
shell history: it is covered by backups and sync tools that include the VS Code user folder.

The VS Code user folder is `~/Library/Application Support/Code/User` on macOS,
`%APPDATA%\Code\User` on Windows and `~/.config/Code/User` on Linux (`Code - Insiders`, `VSCodium`
and so on for other builds).

## Uninstall

1. Remove the hook: `npx copilot-meter uninstall-hook` (or `node bin/cli.js uninstall-hook` from a
   clone). This deletes `~/.copilot/hooks/token-alert.json` and `~/.copilot/hooks/token-alert/`,
   including its state and `config.env`. Uninstalling the extension does not remove the hook.
2. Uninstall the extension from the Extensions view.
3. Delete the imported history if it is still there:
   `<VS Code user folder>/globalStorage/ivanbbaev.copilot-meter/` (see [Privacy](#privacy)).

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) for building from source, tests and releases, and
[SECURITY.md](SECURITY.md) for reporting a vulnerability privately. Changes are listed in
[CHANGELOG.md](CHANGELOG.md).

## Support

Copilot Spend Guard is free and built in my own time. If it saves you money, a tip keeps it going:

- **[GitHub Sponsors](https://github.com/sponsors/IvanBBaev)**: one-off or recurring, no platform fee (preferred).
- **[Ko-fi](https://ko-fi.com/ivanbbaev)**: quick one-off support, also accepts PayPal.
- **[Donatree](https://donatr.ee/ivanbbaev/)**: no-account donation page (card, PayPal and more).

## License

Copyright (C) 2026 Ivan Baev.

Copilot Spend Guard is free software: you can redistribute it and/or modify it under the terms of
the GNU General Public License, version 3 only (GPL-3.0-only), as published by the Free Software
Foundation. It is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without
even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See
[LICENSE](LICENSE) for the full text.
