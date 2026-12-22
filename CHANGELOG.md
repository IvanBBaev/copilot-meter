# Changelog

All notable changes to Copilot Spend Guard are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/). Versions 0.1.0 to 0.3.0 were never tagged; their
dates are those of the first commit.

## [Unreleased]

Install the Copilot CLI hook again after updating: the registration now uses absolute paths and
the Node.js hook.

### Added

- Windows and Linux support for the extension, the command line and the Copilot CLI hook. One
  universal VSIX replaces the two macOS builds.
- A Node.js implementation of the Copilot CLI hook (`hook/token-alert.js`) with the same behaviour,
  settings and state files as the bash one (`hook/token-alert.sh`), which stays a complete hook on
  macOS and Linux. The extension installs the Node.js hook run by VS Code's own runtime; the command
  line runs it with the current `node` (or `--runtime <path>`); `install-hook --bash` installs the
  bash hook. On macOS and Linux the registration starts `token-alert.sh`, which runs the Node.js
  hook with the recorded runtime and runs itself as the hook when that runtime is gone or fails to
  start, so a tool call is never denied only because the runtime went away. On Windows the runtime
  runs `token-alert.js` directly. Hook version 4.
- The hook shows its dialogs and notifications with the system's own tools: `osascript` on macOS,
  a Windows PowerShell popup and balloon tip on Windows, `zenity` / `kdialog` / `notify-send` on
  Linux.
- `copilot-meter hook-status [--json]`: is the hook installed, current, and does it run. It reports
  `failing` when the installed registration cannot start (its program or script is missing), as
  Copilot CLI then blocks every tool call; the extension offers to install the hook again or remove
  it, also with hard stops off. `copilot-meter install-hook --runtime <path>`, `--bash` and `--shell`.
- The details view lists breakdowns that could not be computed, with the reason, instead of failing.
- `SECURITY.md`, `CONTRIBUTING.md`, issue templates and Dependabot configuration.
- Details view: live session panel, budget meter, insights and a daily spend chart (daily budget line; cumulative month against the budget and an even pace) come first, breakdowns follow, rarer metrics sit under "More metrics" and the settings form moved to the end; the period is compared with as long a stretch of the previous one, and a filter box narrows the repository, model, session and prompt tables.
- Alerts: budget levels reduced to 50/75/90/100% of the month then every further 50%, and 100/200/500/1000% of the day; each alert shows once in one window (shared marker files), is skipped when the Copilot CLI hook already popped up for that level, is signed "Copilot Spend Guard" and offers Details, Pause hard stops and Snooze today. New command `copilotMeter.export`: per-call CSV, JSON or Markdown for a period, and a Markdown monthly report for the current or previous billing cycle; prompt text is left out unless asked for (never with `hidePrompts`).
- **Copilot Meter: Analyse a Session** (`copilotMeter.showSession`): prompt timeline with cost per turn, context growth and compactions, cost per sub-agent run and type, cache rebuilds after idle gaps, and tools with estimated cost (`analytics.js`, `session-view.js`).
- Details view: the cost VS Code recorded for Copilot Chat requests, in its own column, with "not recorded" where
  there is none and the share of requests it covers.
- Upgrading copies the credit limits of 0.5.x to the dollar settings and keeps the old keys, so a window or
  machine still on 0.5.x does not switch hard stops off. The hook's config is repaired when its limits are looser
  than the settings, and the price per credit must be above 0.
  Reload or close every VS Code window after updating: a window still on 0.5.x keeps writing its old limits.
- Exports contain folder names instead of full paths.
- CLI: `report --period`, `--by`, `--since` and `--verbose` (`--json` no longer prints the last
  session's summary or working directory without it), `doctor` and `watch [--interval N]`.

### Changed

- Requires VS Code 1.101 or later (Node.js 22 in the extension host) and, for the command line,
  Node.js 22.13 or later (or 23.4 or later). The extension and the Node.js hook read SQLite with the
  built-in `node:sqlite`, read-only; the bash hook uses `/usr/bin/sqlite3 -safe -readonly`.
- The hook is registered with absolute paths instead of `$COPILOT_HOOK_DIR`, which some Copilot CLI
  versions do not set. The installer checks the runtime and runs the hook once as a self-test.
- The Node.js hook ends every hook event with exit status 0, also on an unexpected error or a
  signal: Copilot CLI denies a tool call whose hook exits non-zero.
- Alerts appear in VS Code only. The Copilot CLI hook no longer shows system notifications unless
  `hookSystemAlerts` is on, `notifyThresholds` is on by default, and what the hook has to say (a session's cost, a
  hard stop, a guard that cannot be enforced) is shown in VS Code. The question at a hard stop is
  asked in VS Code too; while VS Code is closed a reached limit blocks without asking. Update the hook for this to
  take effect.
- The cost VS Code recorded for Copilot Chat counts toward the budget, the alerts and the daily and
  monthly limits. A reached limit stops Copilot CLI, not Copilot Chat.
- Extension: first-run setup (plan amount, own budget in dollars, hard stops in dollars, hook), shown once and reopened with **Open Setup**; clicking the amount opens a menu (details, pause / resume hard stops, install or update the hook, set budget, setup; export when available), plus commands for each. The budget and hard-stop limits are entered in dollars (`monthlyBudgetUsd`, `hardStop{Session,Daily,Monthly}Usd`, `includedCredits` for the plan), migrated once from `monthlyBudget` and `hardStop*Credits`; the hook still receives credits. `statusBarPriority` and `showLiveIndicator` are removed; internal tuning settings are no longer in the details-view form.
- Extension: the hard-stop lamp shows limits lifted by "Allow" ("allowed until $X") and a session held by Stop; the hover follows `warnContextTokens`; `defaultDetailsPeriod`, `importHistory` (off deletes history.db) and `dbPath` changes apply at once; a failed refresh keeps the last amount and logs to the "Copilot Spend Guard" output channel; the details view updates in place, has a stricter CSP, empty and error states and screen-reader labels; status and view logic moved to testable modules.
- The hook skips the usage query on `postToolUse` and `agentStop` when popups, the max-effort notice
  and hard stops are all off.
- Forecast: projected from the spend per completed working day, with a low / high range and an
  "insufficient data" flag in the first working days of the billing month. The daily budget is no
  longer rounded before percentages are computed.
- Insights state shares of the cost, not causes.
- The VS Code Chat import reads the user folder of the VS Code build the extension runs in
  (Insiders, VSCodium, portable installs) instead of always the stable build.
- README rewritten for new users: requirements, install, what "budget" means, the status bar
  colours and lamps as they behave, hard stops, privacy, settings, command line and uninstall.
- Landing page: install links point at GitHub Releases until the Marketplace and npm listings
  exist; the hard-stop description matches the current dialog; licence shown as GPL-3.0-only.

### Fixed

- Hard stops: the hook reads the session id only from the top-level `sessionId` / `session_id` of
  the payload, never from tool arguments nested in it.
- Hard stops: a sub-agent that no `subagentStart` mapped and that has no model calls yet (hook
  installed mid-session) is measured against the latest active session in the same folder; when
  there is none, the day and month limits still apply and it is logged.
- Hard stops: no environment variable can replace the dialog programs any more (the 0.5.x test
  switch `COPILOT_METER_TEST_BIN`).
- Hard stops: a dialog lock left behind by a crashed hook is taken over even when its pid has been
  reused by another process (the owner renews a heartbeat).
- History import: session folders whose names differ only by a control character no longer make
  the import fail or merge; they are skipped.
- Sessions present in both the Copilot store and the imported history are counted once; credits
  keep their fraction; a call without a recorded context size is no longer counted as "> 400K".

## [0.5.1] - 2026-12-22

Run `npx copilot-meter install-hook` again after updating: the hook registers new events.

### Added

- Setting `copilotMeter.hardStopFailClosed`: when hard stops are on and the usage store cannot be
  read, block tool calls instead of allowing them. Either way the failure is logged and notified.
- The hook also handles `subagentStart`, `subagentStop` and `userPromptSubmitted`.
- Test suite (`npm test`).

### Changed

- Hard-stop dialog: the buttons are now **Stop** and **Allow $N more**, and allowing lifts only the
  limit that was reached: the session limit for that session, the daily limit for today, the
  monthly limit for this billing month, or the max-effort block for that session. "Continue this
  session" and "Continue all sessions" are gone.
- The Allow step (`copilotMeter.hardStopRepeatUsd`) defaults to $20 instead of $1,000.
- After **Stop**, the session stays blocked until you send it a new prompt (or raise the limit,
  pause hard stops, or the period resets), instead of only for the current tool call.
- Sub-agent tool calls count towards the limit of their parent session.
- Every setting is a user (application) setting; values in a workspace's settings are ignored, so a
  repository cannot change budgets, hard stops or the data path. `dbPath` must be absolute.
- The hook no longer needs `jq` and uses `/usr/bin/sqlite3` and `/usr/bin/osascript` only. Every
  failure is logged and notified; `token-alert.sh report` exits non-zero when it fails.
- Upper bounds on the refresh (3,600 s) and re-import (1,440 min) intervals.

### Fixed

- The forecast in the extension now follows the billing cycle start day.
- Settings form: every valid value can be saved, invalid input shows a message instead of being
  dropped, and the yellow threshold cannot be set above the red one.
- History import: one bad session or request no longer stops the import; bad timestamps and
  unreadable records are skipped and the last failure is shown in the details view.
- Only one hard-stop dialog per session or shared limit; a dialog left by a process that died no
  longer blocks the next one; Copilot CLI ending the hook during the dialog counts as Stop.
- The installers copy the hook script before registering it, so a new session never finds a
  missing or half-copied script.

### Security

- History import: imported text can no longer run `sqlite3` dot-commands; temporary files are
  removed on failure.
- VS Code chat-session replay refuses `__proto__`, `constructor` and `prototype` keys.
- Every number read from `config.env`, the environment and the hook's state files is validated;
  `config.env` is written atomically and the first line for a key wins.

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

[Unreleased]: https://github.com/IvanBBaev/copilot-meter/compare/v0.5.1...HEAD
[0.5.1]: https://github.com/IvanBBaev/copilot-meter/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/IvanBBaev/copilot-meter/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/IvanBBaev/copilot-meter/releases/tag/v0.4.0
