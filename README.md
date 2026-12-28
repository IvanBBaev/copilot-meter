# Copilot Meter

![icon](images/icon.png)

See what GitHub Copilot CLI costs you, in dollars, next to the Copilot icon in the VS Code status
bar. Get budget alerts while you work, optional hard stops that pause Copilot at a limit, and a
breakdown of where the money goes: reasoning effort, sub-agents, cache writes, context size,
sessions and prompts.

> **Not affiliated with GitHub or Microsoft.** "GitHub Copilot" is a trademark of GitHub, Inc.
> Everything is read from files on your machine; nothing is sent anywhere (see [Privacy](#privacy)).
> The amounts are an estimate from local records: your GitHub billing page is the source of truth.

![The details view: budget, forecast and daily spend](https://raw.githubusercontent.com/IvanBBaev/copilot-meter/main/images/screenshots/details.png)

![The hard-stop dialog in VS Code: Continue all sessions, Continue this session, Cancel, Stop](https://raw.githubusercontent.com/IvanBBaev/copilot-meter/main/images/screenshots/hard-stop.png)

![The status bar: four lamps and the amount of this month](https://raw.githubusercontent.com/IvanBBaev/copilot-meter/main/images/screenshots/status-bar.png)

*Screenshots with demo data.*

## What it does

- **Dollars in the status bar**: this month, the last 7 days, today, the last hour or the live
  session, optionally two amounts side by side. Turns yellow and red as you approach your budget.
- **Warning lamps** for the budget, expensive settings in the live session, hard stops and the live
  session.
- **Alerts in VS Code** at 75 and 100% of the monthly budget. Alerts for the daily budget, max reasoning
  effort, a very large context and the cost of a finished session are optional.
- **Optional hard stops**: a limit per session, per day or per billing month. At the limit Copilot
  CLI pauses before its next tool call and VS Code asks you: stop, continue this session, or continue all sessions.
- **Details view**: cost and usage per period, with plain-language notes on what drives the cost and
  breakdowns by reasoning effort, sub-agent, model, context size, repository, session and prompt.
- **Command line**: the same totals in a terminal, without VS Code.

### What is counted

VS Code has two kinds of agent chat, and they are counted differently:

| Source | Cost | Budget and alerts | Hard stops |
|---|---|---|---|
| **GitHub Copilot CLI** | every model call, at once | yes | session, day and month limits |
| **Copilot** sessions in VS Code | every model call, at once: they use the same local store as Copilot CLI | yes | the same as Copilot CLI |
| **Local** agent sessions in VS Code | only where VS Code recorded one, after the request has finished | yes | day and month limits, [experimental](#local-agent-sessions-experimental) |
| Cloud agents, code review, other clients | not recorded on your machine | no | no |

Where this page says Copilot CLI, "Copilot" sessions in VS Code are meant too. The hook has been seen
running in them on macOS; refusing a tool call there has not been tried yet with this version.

For **Local** sessions the amount is a lower bound. It comes from VS Code's chat files, which the
extension reads at every refresh (`refreshSeconds`). VS Code saves them about once a minute and seems to
record the cost of a request only when it ends. A cost that was read keeps counting after you delete the
chat, and a chat copied with **Fork Conversation** counts once. With `importHistory` off, Local sessions are
not counted.

You can use only Local sessions, without any Copilot CLI data on this computer. The status bar amount, the
lamps, the budget alerts and the daily and monthly limits then work from the first cost VS Code records in a
billing month; before that the status bar shows **Set up**. The details view needs Copilot CLI data.

Copilot CLI sessions that exist only as logs (`events.jsonl`) count too. The hook gets their cost from the
extension, for the daily and monthly limits, after each history import.

## Requirements

- **macOS, Windows or Linux.** The automated tests run on all three. In daily use it has been only on
  macOS. On Windows the extension, the command line and the hook were tried in a real VS Code with
  made-up usage data, not yet with a Copilot CLI session. On Windows and Linux please
  [report](https://github.com/IvanBBaev/copilot-meter/issues) what you find.
- **GitHub Copilot CLI** or Copilot Chat in VS Code. Copilot CLI and "Copilot" sessions write their usage to
  `~/.copilot` (on Windows `%USERPROFILE%\.copilot`), or to `$COPILOT_HOME`.
- **VS Code 1.101 or later** for the extension.
- **Node.js 22.13 or later (on the 23 line, 23.4 or later)** for the command line. The extension and
  the hook it installs use the runtime inside VS Code and need no Node.js.

You do not need `sqlite3` or `jq`. Only the bash version of the hook, the fallback on macOS and Linux,
uses `/usr/bin/sqlite3` (3.38 or later).

The extension reads the data of the computer VS Code runs on. Copilot CLI used inside WSL, in a
container or over SSH keeps its data there and is not included. WSL homes are not supported from
Windows; run the command line inside WSL instead.

## Install

The extension and the hook work on their own and share settings when used together.

### VS Code extension

Download the `.vsix` from [Releases](https://github.com/IvanBBaev/copilot-meter/releases) (one file
for every platform), then run **Extensions: Install from VSIX...** in VS Code, or:

```bash
code --install-extension copilot-meter-<version>.vsix
```

Once the extension is listed on the Marketplace you can also search for **Copilot Meter**
(`ivanbbaev.copilot-meter`).

On first start the extension offers a short setup: what your plan includes, your monthly budget,
optional hard stops, and the hook. **Copilot Meter: Open Setup** opens it again.

### Copilot CLI hook

You need the hook for hard stops, for the optional message with the cost of a finished session, and for
system notifications. The status bar, the budget alerts and the details view work without it.

In VS Code, run **Copilot Meter: Install / update Copilot CLI hook**. Or in a terminal:

```bash
npx copilot-meter install-hook     # finds Node.js or VS Code to run the hook with
npx copilot-meter hook-status      # is it installed, current, and does it run?
```

Then start a new Copilot CLI session and run `/env` to confirm that the hook is loaded.

Until the package is on npm, use a clone:

```bash
git clone https://github.com/IvanBBaev/copilot-meter.git
cd copilot-meter && node bin/cli.js install-hook
```

The installer copies the hook into `~/.copilot/hooks/` (or `$COPILOT_HOME/hooks/`), records the
program that runs it, and runs it once as a test. The extension writes your settings next to it and
keeps them up to date.

| Option of `install-hook` | What it does |
|---|---|
| `--runtime <path>` | Runs the hook with this Node.js or VS Code executable (absolute path) |
| `--bash` | Installs the bash hook, which needs no Node.js (macOS and Linux) |
| `--shell` | Windows: registers a PowerShell 7 command even when PowerShell 7 was not found |

**If the program that runs the hook is removed** (for example an old Node.js version), the hook is
reported as outdated; install it again. Until then:

- On macOS and Linux the bash version takes over and enforces the same limits.
- On Windows the hook does not run: with hard stops on, tool calls are refused, or allowed if `hardStopFailClosed` is off.

**Windows without PowerShell 7**: hard stops and alerts work in Copilot CLI. Local agent sessions in VS
Code then run only the hard-stop part of the hook. The hook does not see new prompts there, so a Stop
ends after 5 minutes instead. To get the rest, install PowerShell 7 and then the hook again.

### Upgrading from 0.5.0

1. Reload or close every VS Code window. A window still on 0.5.0 keeps writing its old limits.
2. **Update the hook** with **Copilot Meter: Install / update Copilot CLI hook**. The current hook is
   version 11. Until you update it, the old hook keeps its old behaviour and may still show system
   notifications. The extension offers the update when hard stops are on, and also with hard stops off
   while `hookSystemAlerts` is off. Your settings are kept.
3. Check your limits. The budget and the hard stops are now set in dollars; the old credit values are
   converted at your price per credit.

## What "budget" means

- Copilot CLI records the cost of every model call in **AI credits**. `includedCredits` is the number
  of credits your plan includes per month: **1,900** by default (Copilot Business).
- **My budget** (`monthlyBudgetUsd`) is what the colours, lamps, alerts and forecast compare against.
  0, the default, uses the included amount. Set it if you expect to go over what is included.
- Credits are converted at **$0.01 per credit** by default. This is an assumption, not a price read
  from GitHub; change `usdPerCredit` if your rate differs. With the defaults the budget is $19.
- **This month** is the billing month. It starts on day 1 by default (`billingCycleStartDay`).
- **Today's share** (the daily budget) is the monthly budget divided by the working days per month
  (21 by default).
- **Forecast** is the spend so far plus the average per completed working day (Monday to Friday) for
  each working day left. The hover and `report` also show a rough range, and say "not enough data yet"
  until two working days of the billing month are complete.

## Status bar

The item sits just left of the Language Mode / Copilot icons.

- **Amount**: the total chosen by `statusBarPeriod`. `statusBarSecondPeriod` adds a second one before
  it, e.g. `$4.12 · $86`. **Set up** means that there is no usage to show yet. A warning sign
  means that the last read failed; the tooltip says why.
- **Colour** follows one budget, chosen by `colorBy`: yellow at 75%, red at 100%
  (`warningAtPercent`, `errorAtPercent`).
- **Hover** shows every period, what is left of the budget, the forecast and the latest session with
  its model, reasoning effort and context size. When several sessions are live it also shows their total.
- **Click** for a menu: details, pause or resume hard stops, the hook, budget, setup and export.

The data is read again every 30 seconds (`refreshSeconds`) and when the window gains focus.

### Lamps

Four lamps sit left of the amount. Each has its own tooltip; a click opens the details view, or
installs or updates the hook when the hard-stop lamp asks for it. With `statusBarLamps` off, a pulse
icon marks a live session instead.

| Lamp | Off (grey) | On |
|---|---|---|
| **Budget** ($) | never | green, yellow or red, by the same rule as the background colour |
| **Expensive settings** (triangle) | nothing expensive | yellow: a live session runs on max effort, or its context reached `warnContextTokens` |
| **Hard stops** (stop sign) | hard stops are off | no colour: armed. Yellow: paused, limit lifted by Continue, the hook needs attention, or limits may not hold because usage cannot be read; the tooltip says which. Red: a limit is reached, or the hook is missing or failing |
| **Live session** (clock) | no live session | blue: at least one session is live; the tooltip has the number and total cost |

A session is live while its latest model call is less than 2 minutes old.

## Alerts

Alerts appear in VS Code, each one once, in the window that has the focus:

- **Budget**: 75 and 100% of the monthly budget. **Snooze today** silences these until midnight.
- **Hard stops**: a hard stop that blocked a call without asking, and hard stops that cannot be
  enforced.

These are off until you turn them on in the settings:

- `notifyDaily`: 100, 200, 500 and 1000% of today's share. It needs `notifyThresholds`, which is on.
- `warnOnMaxEffort` and `notifyContext`: a live Copilot CLI session with max reasoning effort, or with
  a context of 400K tokens or more (`warnContextTokens`).
- `hookSessionSummary`: what a Copilot CLI session cost when it ends.

**While VS Code is closed there are no budget alerts**, unless you turn on `hookSystemAlerts`. The
hook then shows system notifications of its own, at more levels: from 50% of the month and from 100% of
today's share. They also cover max effort. `hookPopups` and `hookMaxEffortNotice` turn the two kinds off.
They use what the system ships: `osascript` on macOS, Windows PowerShell on Windows, and `notify-send`,
`zenity` or `kdialog` on Linux.

## Hard stops (off by default)

Turn them on in the setup or with `hardStopEnabled`, and set at least one limit in dollars: per
prompt, per session, per day or per billing month. The prompt limit is set in the settings only. You can also block sessions that run on max reasoning effort.
Sub-agents, also those started by other sub-agents, count toward the session that started them. Hard
stops need the hook.

The hook checks the limits when you send a prompt and before every Copilot CLI tool call. At a limit it holds the
prompt or the call, before it costs anything more, and VS Code asks in a dialog. It shows what was reached, the amounts and, when known, the name of the session's
folder, so you can tell which session is asking:

- **Stop** does not send the prompt, or refuses the call and tells the agent to stop and report to you. It is the default button;
  **Cancel** and Escape mean the same. The session stays stopped until **you send it a new prompt**. The new prompt asks again
  while the limit is still reached. Raising the limit, pausing hard stops, or a new day or billing month also lifts it.
- **Continue this session** lets only this session go on.
- **Continue all sessions** lets every session go on: today for a session or daily limit, this billing month
  for the monthly limit. It is not offered for the prompt limit and for max effort.
- **No answer within 60 seconds counts as Stop.**

Continuing lifts **only the limit that was reached**, and you are asked again after another $20 of usage.
`hardStopRepeatUsd` sets that amount; 0 lifts the limit for the rest of the prompt, session, day or month. A block
for max reasoning effort can be lifted for this session only.

**The prompt limit** (`hardStopPromptUsd`) covers what the session and its sub-agents have cost since the
last prompt you wrote, so work of an earlier prompt that still runs in the background counts too. It is
checked before tool calls only. Your next prompt starts from zero, also after **Stop**; slash commands and
messages Copilot sends itself do not. Continuing lifts it for the current prompt only. It does not
apply to Local agent sessions in VS Code, whose cost per call is not known. For a prompt sent before the hook was
installed or updated, the hook takes the start from the usage data; when that does not have it, the limit
applies from your next prompt.

Tried with Copilot CLI 1.0.125 on macOS: a held prompt never reached the model, and a refused tool call did not run.

Some prompts are not held; their tool calls are still checked:

- Slash commands, such as `/model`, and messages Copilot sends itself, such as "background agent finished".
- Prompts sent while usage cannot be read.
- After a prompt was held for max effort, the next one: the hook sees a switch with `/model` only after the next
  model call.

With several VS Code windows open, the dialog can appear in more than one and stay open in another window
after you answered it. The first answer counts; later ones are ignored.

**While VS Code is closed nobody can answer, so a prompt or call over the limit is refused at once.** The
refusal names a terminal command that turns hard stops off, in case you no longer use the extension. It
changes the hook's settings only: if `hardStopEnabled` is still on, VS Code turns them on again when it opens.

With `hookSystemAlerts` on, the question is a system dialog instead, whether VS Code is open or not. Its
buttons are **Stop** and **Allow $20.00 more**, which lifts a daily or monthly limit for all sessions. On Linux
it needs `zenity` or `kdialog`; without them the call is refused. With `hardStopAskToContinue` off, calls are
refused without asking.

You can pause hard stops for 1, 4 or 24 hours from the status bar menu or the Settings form.

If the hook cannot read the usage data, it logs the failure, warns you at most once an hour, and
**refuses the call** until the data can be read again. Pause hard stops to go on working. The hard-stop
lamp warns when the extension cannot read the data either. Turn off `hardStopFailClosed` to let calls
through in that case.

> **Hard stops are a guard-rail against runaway cost, not a security control.** The agent being
> limited runs as your user account and can edit or delete the hook, its settings, its state files and
> the usage data. Spending limits set on the GitHub side remain the authoritative control.

### Local agent sessions (experimental)

"Copilot" sessions in VS Code run the hook in the same way as Copilot CLI, unless the VS Code setting
`chat.useHooks` is off: that turns it off for them too. For **Local** agent sessions
the hook is written to stop them too, but **this has not been confirmed in a running session**. Do not
rely on it.

- It needs the VS Code setting `chat.useHooks`, a preview feature of VS Code, and a trusted workspace. The
  hard-stop lamp warns when either is missing.
- It stops new prompts and **tool calls**, not an answer that is already being written.
- Only the daily and monthly limits apply. There is no prompt limit, no session limit and no max-effort block.
- VS Code seems to record the cost of a request only when it ends, so one long request can run past a limit
  before the hook knows. The tooltip of the hard-stop lamp says when the chat cost was last read.
- The hook must be in `~/.copilot/hooks`, not in another `COPILOT_HOME`.

## Details view

Choose **Show details** in the status bar menu, click a lamp, or run **Copilot Meter: Show All
Metrics**. From top to bottom:

- The live session, and the month against your budget with today, the forecast and the last hour.
- The chosen period (today, last 7 days, this month, last 30 days, all time) compared with the one
  before, what drives the cost, and spend over time.
- Breakdowns by token type, initiator (you, agent, sub-agent, compaction), reasoning effort,
  repository, model, session and prompt, with a filter box. Rarer figures are under **More metrics**.
- **Local agent sessions in VS Code**: requests, tokens and the recorded cost by model, workspace
  and day. The other breakdowns cover Copilot CLI only.
- **Settings**: a form for the settings below, plus the hard-stop pause.

Older Copilot CLI sessions and Local chat requests are imported into the extension's own database
shortly after start-up and then every 15 minutes (`historyRebuildMinutes`). **Copilot Meter: Re-import
History** does it now. The charts and tables of Local sessions and the exports use this database, so they can lag behind the
budget amounts.

### Analyse a session

Run **Copilot Meter: Analyse a Session** and pick a recent or expensive Copilot CLI session. You see
the cost of every prompt, how the context grew, what each sub-agent cost, how much was spent on
rebuilding the prompt cache after idle time, and an estimate of what each tool cost. Tool figures and
sub-agent names exist only for sessions with an `events.jsonl`.

### Export

**Copilot Meter: Export Usage / Monthly Report** saves a period as CSV (one row per model call), JSON
or Markdown, or a monthly report for this or the previous billing month. Folder names are exported
instead of full paths. Prompt text is left out unless you ask for it.

## Settings

Every setting is under `copilotMeter.*`. All of them are **user settings**: values in a workspace's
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
| Alerts in VS Code | `notifyThresholds` | true | Warn at 75% and 100% of the monthly budget |
| | `notifyDaily` | false | Also warn at 100, 200, 500 and 1000% of the daily budget |
| | `warnOnMaxEffort` | false | Warn once per live session on max reasoning effort |
| | `notifyContext` | false | Warn once per live session when it reaches `warnContextTokens` |
| | `warnContextTokens` | 400000 | Context size the lamp and tooltip mark as expensive (0 = off) |
| Copilot CLI hook | `hookSystemAlerts` | false | System notifications and a system dialog at a hard stop, also while VS Code is closed |
| | `hookPopups` | true | With system notifications on: budget thresholds |
| | `hookMaxEffortNotice` | true | With system notifications on: once per session on max effort |
| | `hookSessionSummary` | false | Show the cost when a Copilot CLI session ends |
| Hard stops | `hardStopEnabled` | false | Turn hard stops on |
| | `hardStopPromptUsd` | 0 | Limit per prompt in dollars, sub-agents included (0 = off); not for Local agent sessions |
| | `hardStopSessionUsd` | 0 | Limit per Copilot CLI session in dollars (0 = off) |
| | `hardStopDailyUsd` | 0 | Daily limit in dollars, all sessions (0 = off) |
| | `hardStopMonthlyUsd` | 0 | Billing-month limit in dollars, all sessions (0 = off) |
| | `hardStopAskToContinue` | true | Ask whether to stop or continue instead of refusing outright |
| | `hardStopRepeatUsd` | 20 | Dollars that continuing adds to the reached limit (0 = rest of the period) |
| | `hardStopFailClosed` | true | Refuse tool calls when usage cannot be read |
| | `hardStopMaxEffort` | false | Block Copilot CLI sessions running on max reasoning effort |
| Details view | `defaultDetailsPeriod` | month | Period the view opens with |
| | `hidePrompts` | false | Show placeholders instead of prompt text and session summaries |
| | `showVscodeChat` | true | Show the Local agent sessions section (its cost counts either way) |
| Data | `dbPath` | (empty) | Absolute path to `session-store.db`; empty uses `$COPILOT_HOME` or `~/.copilot` |
| Advanced (VS Code Settings only) | `refreshSeconds` | 30 | Refresh interval (5-3600), also for the cost of Local sessions in the budget and limits |
| | `hookThrottleSeconds` | 60 | Minimum time between budget checks after tool calls |
| | `topN` | 15 | Rows in the "most expensive" tables |
| | `importHistory` | true | Import older CLI sessions and Local chat requests; off deletes the imported data and stops counting both |
| | `historyRebuildMinutes` | 15 | Re-import interval (1-1440) for the details view, exports and sessions kept only as logs |

### Using the hook without the extension

The hook then runs on its defaults: **system notifications on, hard stops off**, a budget of 1,900
credits. To change them, create `~/.copilot/hooks/token-alert/config.env` with lines such as
`TOKEN_ALERT_HARD_STOP=1`. Values are plain numbers, 1 is on and 0 is off, and limits are in AI
credits. The extension overwrites this file. The same names work as environment variables, but the
file wins.

| Keys (after `TOKEN_ALERT_`) | Meaning |
|---|---|
| `MONTHLY_BUDGET`, `USD_PER_CREDIT`, `WORKDAYS`, `CYCLE_START_DAY` | Budget in credits, price, working days, first day of the billing month |
| `SYSTEM_ALERTS`, `POPUPS`, `MAX_EFFORT_NOTICE`, `SESSION_SUMMARY` | Notifications; `SYSTEM_ALERTS=0` leaves all of them and the question to VS Code |
| `THROTTLE_SEC` | Seconds between budget checks after tool calls |
| `HARD_STOP`, `HARD_STOP_PROMPT`, `HARD_STOP_SESSION`, `HARD_STOP_DAY`, `HARD_STOP_MONTH`, `HARD_STOP_MAX_EFFORT` | Hard stops and their limits |
| `HARD_STOP_ASK`, `HARD_STOP_ASK_TIMEOUT`, `HARD_STOP_REPEAT_CREDITS`, `HARD_STOP_FAIL_CLOSED` | The question, its time limit (5-90 seconds), how much continuing adds, and what happens when usage cannot be read |

## Command line

```bash
npx copilot-meter report           # last hour, today, last 7 days, month, forecast, last session
npx copilot-meter report --period week --by model      # one period by one dimension
npx copilot-meter report --since 2026-12-01 --by day   # from a date on
npx copilot-meter watch            # a live line, refreshed every 10 seconds; Ctrl-C stops
npx copilot-meter doctor           # check the setup; exits with 1 when something is broken
npx copilot-meter install-hook     # install or update the hook (see Install)
npx copilot-meter hook-status      # exits with 1 when the hook is missing, outdated or failing
npx copilot-meter uninstall-hook   # remove the hook, its state and its settings
npx copilot-meter --version
```

| Option of `report` | Values | Default |
|---|---|---|
| `--period` | `today`, `week` (last 7 days), `month` (billing month), `30d`, `all` | `month` |
| `--by` | `model`, `repo`, `effort`, `day`, `session` | `model` |
| `--since` | `YYYY-MM-DD`; with `--period` the later start wins | |
| `--json` | Machine-readable output, also for `doctor` and `hook-status` | |
| `--verbose` | Adds session summaries (the start of the first prompt) and working directories | |

`watch --interval N` sets the refresh to 1 to 3600 seconds. Check the output of `--verbose` and
`doctor` for private text and paths before you share it.

The command line reads the usage data in `$COPILOT_HOME` or `~/.copilot`, and the budget the extension
saved for the hook. It does not read `dbPath` or the imported history. Today and this month include the
cost of Local sessions and of sessions kept only as logs, as the extension last reported it; the tables cover
only what is in the Copilot CLI store.

## Privacy

Nothing leaves your machine: there is no network code, no telemetry and no account. Copilot's
session data and VS Code's chat data are only read, never changed.

If you have Copilot through your employer, ask your administrator before you install the hook: your organisation
may have its own rules, and it can block hooks that it does not manage.

**Read**

| What | By | Contains |
|---|---|---|
| `~/.copilot/session-store.db` | extension, hook, command line | Tokens and AI credits per call, models, sessions, prompts, working directories, branches, files and references |
| `~/.copilot/session-state/*/events.jsonl` | extension | Copilot CLI session logs, including prompt text |
| `<VS Code user folder>/workspaceStorage/*/chatSessions` and `globalStorage/emptyWindowChatSessions` | extension | Copilot Chat sessions of the VS Code build the extension runs in |

**Written**

| Where | Contains |
|---|---|
| `<VS Code user folder>/globalStorage/ivanbbaev.copilot-meter/` | `history.db`, the imported data. For older CLI sessions: working directory, branch, the time of each prompt and usage per call, but no text. For Local chat sessions: workspace path, model, agent, token counts and cost. `chat-spend.json`: request and session id, time and credits of Local chat requests, kept for 62 days, no text. Also small files for the alerts already shown and the hard-stop pause. |
| `~/.copilot/hooks/token-alert.json`, `~/.copilot/hooks/token-alert/` | The hook, the path of the program that runs it, and `config.env` with its numeric settings and the cost of Local sessions and of sessions kept only as logs. After removal: a script that does nothing |
| `~/.copilot/hooks/token-alert/state/` | Hook state: files named after session ids, open questions and answers, and `alerts.log` with times, amounts and session ids. No prompt text. |
| VS Code's own extension state | Whether the setup was offered, which old settings were copied, and the hard-stop pause |

`hidePrompts` only changes what is displayed; the text is still imported. Turning `importHistory` off
deletes `history.db` and `chat-spend.json`. Treat `history.db` like your shell history: backups and sync
tools that include the VS Code user folder include it too.

The VS Code user folder is `~/Library/Application Support/Code/User` on macOS,
`%APPDATA%\Code\User` on Windows and `~/.config/Code/User` on Linux (`Code - Insiders`, `VSCodium`
and so on for other builds).

## Uninstall

1. Remove the hook **first**: run **Copilot Meter: Remove Copilot CLI hook**, or
   `npx copilot-meter uninstall-hook`. Uninstalling the extension does not remove it.
   A script that does nothing stays in `~/.copilot/hooks/token-alert/`, so that Copilot sessions that are
   still open keep working. Delete that folder once they are closed.
2. Uninstall the extension from the Extensions view.
3. Delete `<VS Code user folder>/globalStorage/ivanbbaev.copilot-meter/` if it is still there (see
   [Privacy](#privacy)).

## Compatibility

- **Copilot CLI.** Its session store has no published format. This version was tested with schema version 11.
  Copilot Meter looks at the tables and columns, not at the number: a newer store is read as long as they are
  there, a missing optional column only empties the breakdowns that use it, and when the cost itself cannot be read you
  are told (see `hardStopFailClosed` for the hard stops). `copilot-meter doctor` shows the version of your store.
- **Settings.** A setting that is renamed takes over your value. A setting that is going to be removed is marked as
  deprecated, in the settings editor and in the [changelog](CHANGELOG.md), at least one minor version before.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) for building from source, tests and releases, and
[SECURITY.md](SECURITY.md) for reporting a vulnerability privately. Changes are listed in
[CHANGELOG.md](CHANGELOG.md).

## Support

Copilot Meter is free and built in my own time. If it saves you money, a tip keeps it going:

- **[GitHub Sponsors](https://github.com/sponsors/IvanBBaev)**: one-off or recurring, no platform fee (preferred).
- **[Ko-fi](https://ko-fi.com/ivanbbaev)**: quick one-off support, also accepts PayPal.
- **[Donatree](https://donatr.ee/ivanbbaev/)**: no-account donation page (card, PayPal and more).

## License

Copyright (C) 2026 Ivan Baev.

Copilot Meter is free software: you can redistribute it and/or modify it under the terms of
the GNU General Public License, version 3 only (GPL-3.0-only), as published by the Free Software
Foundation. It is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without
even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See
[LICENSE](LICENSE) for the full text.
