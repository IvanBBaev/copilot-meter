# Changelog

All notable changes to Copilot Meter are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/). Versions 0.1.0 to 0.3.0 were never tagged; their
dates are those of the first commit.

## [Unreleased]

### Fixed

- For up to ten seconds after the hook was installed from VS Code, a reached hard stop was refused with
  "VS Code is not open" instead of being asked about.
- Windows: folder names and prompts that are not plain English letters reached the hook damaged. The
  hard-stop dialog showed the folder as garbage, and a session that is looked up by its folder was not
  found. **Install the hook again** to get the fix; the extension offers it when hard stops are on.
- Windows: with `hookPopups` on and a home folder whose path has `%` or `^` in it (or `&` and no space),
  Copilot CLI waited for the hook until the popup was closed. This is fixed for a hook that runs on
  Node.js, not yet for one that runs on VS Code.

## [0.5.2] - 2026-12-26

The same extension and command line as 0.5.1; only the release process changed. First version on npm.

## [0.5.1] - 2026-12-26

**After updating:** reload or close every VS Code window, then run **Copilot Meter: Install / update
Copilot CLI hook**. The hook is now version 11, and most changes to alerts and hard stops need it.

The extension is now called **Copilot Meter** everywhere; until 0.5.0 its display name was Copilot Spend Guard. Your settings stay.

### Platforms and requirements

- The extension, the hook and the command line now support Windows and Linux as well as macOS. The
  automated tests run on all three; by hand they have been used only on macOS. One `.vsix` covers every platform.
- Requires VS Code 1.101 or later. The command line needs Node.js 22.13 or later (on the 23 line, 23.4
  or later).
- `sqlite3` and `jq` are no longer needed. Only the bash version of the hook uses `/usr/bin/sqlite3`.
- The hook runs on the runtime inside VS Code, or on Node.js. On macOS and Linux a bash version takes
  over when that runtime is gone.

### Alerts

- Alerts now appear in VS Code, once each and in one window. System notifications are off unless you turn
  on `hookSystemAlerts`; without them there are no budget alerts while VS Code is closed.
- Fewer alerts in VS Code by default: 75 and 100% of the monthly budget, and problems with the hard stops. Alerts for
  today's share (`notifyDaily`), max effort (`warnOnMaxEffort`), a large context (`notifyContext`) and the
  cost at the end of a session (`hookSessionSummary`) are off until you turn them on. The hook's own system
  notifications keep more levels.
- Alerts have buttons for details, a pause of the hard stops for 1 hour, and **Snooze today**.

### Hard stops

- The question at a limit is a dialog in VS Code: **Stop** (the default, also Escape), **Continue this session**
  or **Continue all sessions**. No answer within 60 seconds counts as Stop. With `hookSystemAlerts` on, a system
  dialog asks instead.
- The question names the folder of the session that asks.
- Continuing lifts only the limit that was reached, and you are asked again after another $20
  (`hardStopRepeatUsd`) instead of $1,000. A max-effort block can be lifted for this session only.
- While VS Code is closed a call over the limit is refused at once. The refusal names a terminal command that
  turns hard stops off.
- The limits are also checked when you send a prompt, so a prompt over a limit is held before it costs anything,
  also one that needs no tools. The message says how to go on. Slash commands, and prompts sent while usage
  cannot be read, are let through; their tool calls are still checked. In Local agent sessions in VS Code
  this is experimental.
- New limit per prompt, `hardStopPromptUsd` (off by default): stops Copilot CLI when the work since the last
  prompt you wrote has cost this much, sub-agents included. Continuing lifts it for that prompt only, and the next
  prompt starts from zero. It does not apply to Local agent sessions in VS Code.
- After **Stop** the session stays blocked until you send it a new prompt, which asks again while the limit is
  still reached. A message Copilot sends itself, such as "background agent finished", no longer ends a Stop.
- Limits, budget levels and percentages use the exact amounts and are never reached by rounding up.
- A changed limit counts at once. A lift given for another limit or another `hardStopRepeatUsd` ends, and so do
  all lifts when `hardStopAskToContinue` is turned off. After an answer that allows, other sessions no longer
  wait for a stored refusal to expire.
- Calls count by their own time: one stored late does not hide the latest effort, and one dated in the future
  counts when its time comes.
- A new `billingCycleStartDay` starts a new cycle for warnings and lifts. After the update a budget level that
  was already announced can be announced once more, and a lifted monthly limit is asked about again.
- Tool calls of sub-agents, nested ones included, count toward the session that started them.
- A usage database without the columns for the reasoning effort or the sub-agent no longer stops every call: only
  the max-effort limit is off, and the log says so once per session.
- A usage database that was replaced by a new one is counted from the start.
- The daily and monthly limits also count Copilot CLI sessions that exist only as logs.
- With several VS Code windows, the dialog moves to another window when the one showing it is closed. It can
  stay visible in a second window after it was answered; the first answer counts.
- With hard stops on, tool calls are refused when usage cannot be read. The new setting `hardStopFailClosed`
  (on by default) turns that off. In either case you are warned.
- "Copilot" sessions in VS Code run the hook in the same way as Copilot CLI. Hook runs in them have been seen
  on macOS; refusing a tool call there has not been tried yet with this version.
- Experimental: the hook is written to stop tool calls of Local agent sessions in VS Code too, at the daily and
  monthly limits. It needs `chat.useHooks`, a preview feature of VS Code, and has not been confirmed in a
  running session. The hard-stop lamp says when `chat.useHooks` is off or the workspace is not trusted.

### Cost of Local agent sessions in VS Code

- The cost VS Code recorded for Local sessions counts toward the budget, the alerts and the daily and monthly
  limits. VS Code records it for some requests only.
- For the budget and the limits it is read at every refresh (`refreshSeconds`). VS Code saves chats about once a
  minute and seems to record the cost of a request only when it ends, so one long request can pass a limit.
- The status bar amount, the lamps, the budget alerts and the daily and monthly limits work with Local sessions
  alone, without any Copilot CLI data. The details view still needs that data.
- A chat copied with **Fork Conversation** counts once.
- A cost that was read keeps counting after the chat is deleted. For this the extension keeps the ids, time and
  credits of each request for 62 days in `chat-spend.json`, without any text.
- The details view shows it by model, workspace and day, with "not recorded" where there is none.
  This view and the exports use the imported history, so they can lag behind the budget.

### Budget and settings

- The budget and the hard-stop limits are set in dollars: `monthlyBudgetUsd` and
  `hardStop{Session,Daily,Monthly}Usd`. `includedCredits` holds what your plan includes. Values of 0.5.0
  are converted once, and the old keys are kept.
- A short setup on first start, and a menu when you click the amount.
- Every setting is a user setting. Values in a workspace are ignored, so a repository cannot change budgets,
  hard stops or the data path. `dbPath` must be absolute.
- The price per credit must be above 0. Refresh and re-import intervals have an upper bound.
- `importHistory` off now deletes the imported data, including `chat-spend.json`, and stops counting Local
  sessions.
- The extension offers the hook update also with hard stops off, while `hookSystemAlerts` is off: an outdated hook
  may still show system notifications.
- `statusBarPriority` and `showLiveIndicator` no longer do anything. Settings for fine-tuning are only in VS
  Code's own Settings, no longer in the form.

### Status bar and details view

- The hard-stop lamp shows a lifted limit, a stopped session, and a hook that is missing, outdated or failing.
  It also says when limits may not hold because the usage cannot be read. A failed refresh keeps the last amount.
- The details view starts with the live session, the budget and what drives the cost. New: charts of the spend
  over time, a comparison with the previous period, and a filter for the tables. Settings moved to the end.
- New command **Analyse a Session**: cost per prompt, context growth, sub-agents, cache rebuilds and tools.
- New command **Export Usage / Monthly Report**: CSV, JSON or Markdown, without prompt text unless you ask for
  it.
- New commands to remove the hook and to show the log. After removal a script that does nothing stays in
  `~/.copilot/hooks/token-alert/` for sessions that are still open; delete the folder once they are closed.
- The forecast uses the average per completed working day and follows the billing cycle. The hover shows it
  with a range, or "not enough data yet" until two working days are complete.
- The lamps, the hover and the live panel cover every live session, not only the latest one.
- **Cost per active hour** counts the time during which at least one call was running. Parallel calls were
  added up before, which made it too low.
- **Prompts** counts the prompts with a model call in the chosen period, so calls and cost per prompt cover
  the same time. "What drives the cost" gives the median number of calls per prompt, and the share of calls
  that found little in the prompt cache.
- Weeks have ISO numbers, and a week across New Year is one row.

### Command line

- New: `hook-status`, `doctor` and `watch`.
- `doctor` notes when Copilot CLI's session store has a newer schema version than the last one tested.
- `report` takes `--period`, `--by` and `--since`. `report --json` leaves out the session summary and the
  working directory unless you add `--verbose`.
- `report` shows the forecast with a range, or "not enough data yet".
- `install-hook` takes `--runtime`, `--bash` and `--shell`, and tests the hook after installing it.
- `--help` after a command prints the help and does nothing else.

### Fixed

- The hook no longer depends on `$COPILOT_HOOK_DIR`, which some Copilot CLI versions do not set.
- An unexpected error in the hook no longer blocks a tool call.
- Only one question is open per session or shared limit, and one left by a crashed hook no longer blocks the
  next.
- A session found in both the Copilot data and the imported history is counted once, and fractions of a credit
  are kept.
- One unreadable session or chat request no longer stops the history import. A failed import is shown in the
  details view.
- Chat history is read from the VS Code build the extension runs in (Insiders, VSCodium, portable), not always
  from the stable one.
- The Settings form accepts every valid value and says when one is not valid. An emptied number is refused
  instead of being saved as 0.
- `report`, `watch` and `doctor` read the budget from the same places as the hook: `config.env`, then the
  environment.
- A pause of the hard stops that ends on another day is shown with its date.
- A price, token count or duration that was not recorded is shown as "—" (empty in CSV, `null` in JSON), not
  as 0, and a total with missing prices says "partial". Averages use only the calls that have both values.
- While calls of a period have no recorded price, its percentage of the budget says "at least", and shares, the
  forecast and what is left are shown as "—" (`null` in JSON).
- The average multiplier of a model covers only your own requests, and says how many of them have none.
- Models, efforts and other labels that differ only in the blanks around them are one group.
- Old Copilot CLI logs: a reasoning effort that was reset is no longer carried on to later calls, and dates that
  do not exist are treated as unknown.
- VS Code chats: a retry on another model no longer lends its time to the request that was measured.
- Budget percentages are rounded down: 100% means the budget is used up.
- Usage dated in the future is left out of the current periods, and usage without a date counts only in
  "All time".
- When VS Code keeps a chat in two files, the newer journal decides cost and time, and values missing there
  come from the other file. Negative and malformed charges in old Copilot CLI logs are ignored.
- Switching to another session store no longer mixes in imported sessions of the previous one, also when an
  import is running, and clears the old amount while the new store is read.
- When `config.env` contains a pause that was not set in VS Code, the extension puts the file right at the next
  refresh and notes it in the log.

### Security

- Imported text can no longer run `sqlite3` commands, and chat files can no longer change JavaScript
  prototypes.
- The hook takes the session id only from the top level of its input, never from tool arguments. It validates
  every number it reads.
- No environment variable can replace the programs that show the dialogs.
- [SECURITY.md](SECURITY.md) explains how to report a vulnerability.
- `history.db` no longer holds any text of prompts or titles of chats, and only your user account can read it.
  Sessions that exist only as old logs are therefore listed by id, without their prompts.

## [0.5.0] - 2026-12-22

### Added

- Warning lamps left of the amount in the status bar: budget (green, yellow, red), expensive
  settings in the live session, hard stops (off, armed, paused, reached) and live session. Each has
  its own tooltip; turn them off with `copilotMeter.statusBarLamps`.
- The lamp glyphs ship as a small icon font, built by `scripts/build-icons.py`.

## [0.4.0] - 2026-12-22

### Added

- New `copilot-meter` command line (npm): `install-hook`, `uninstall-hook`, `report [--json]`.

### Changed

- Prepared for public release on the VS Code Marketplace and npm (GPL-3.0).
- Display name is now Copilot Spend Guard; the extension id stays `ivanbbaev.copilot-meter`.
- The extension shows a notice and stays inactive outside macOS.

## [0.3.0] - 2026-12-22

### Added

- Settings form in the details view; 33 settings defined once in `settings.js`.
- Billing cycle start day, second status bar amount, colour rules, prompt hiding.
- Hard stops in the Copilot CLI hook (off by default): limits per session, day and month, optional
  block of max reasoning effort; a dialog offers Stop / Continue this session / Continue all
  sessions and asks again after every further $1,000 (configurable).

## [0.2.0] - 2026-12-22

### Added

- Details view with periods, insights and breakdowns by token type, initiator, effort, model,
  context size, finish reason, repository, session, prompt, hour, weekday, day, week and month.
- History import of older Copilot CLI sessions (events.jsonl) and VS Code Copilot Chat token usage.

## [0.1.0] - 2026-12-22

### Added

- Status bar item with the dollar cost of Copilot CLI usage next to the Copilot icon.

[Unreleased]: https://github.com/IvanBBaev/copilot-meter/compare/v0.5.2...HEAD
[0.5.2]: https://github.com/IvanBBaev/copilot-meter/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/IvanBBaev/copilot-meter/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/IvanBBaev/copilot-meter/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/IvanBBaev/copilot-meter/releases/tag/v0.4.0
