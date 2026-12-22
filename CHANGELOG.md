# Changelog

All notable changes to Copilot Spend Guard are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/). Versions 0.1.0 to 0.3.0 were never tagged; their
dates are those of the first commit.

## [Unreleased]

### Added

- `SECURITY.md`, `CONTRIBUTING.md`, issue templates and Dependabot configuration.
- Details view: live session panel, budget meter, insights and a daily spend chart (daily budget line; cumulative month against the budget and an even pace) come first, breakdowns follow, rarer metrics sit under "More metrics" and the settings form moved to the end; the period is compared with as long a stretch of the previous one, and a filter box narrows the repository, model, session and prompt tables.
- A Node.js implementation of the Copilot CLI hook (`hook/token-alert.js`) with the same behaviour,
  settings and state files as the bash one. `copilot-meter install-hook` now installs it, run with
  the absolute path of the current `node` and falling back to the bash script if that binary is
  removed; `install-hook --bash` installs the bash hook. It reads usage with `node:sqlite` (Node.js
  22.13+, bound parameters) or `/usr/bin/sqlite3 -safe -readonly`. The extension keeps installing
  the bash hook, but its update keeps an existing Node.js install. Hook version 4.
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

- Alerts appear in VS Code only. The Copilot CLI hook no longer shows macOS notifications unless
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
- README rewritten for new users: requirements, install, what "budget" means, the status bar
  colours and lamps as they behave, hard stops, privacy, settings, command line and uninstall.
- Landing page: install links point at GitHub Releases until the Marketplace and npm listings
  exist; the hard-stop description matches the current dialog; licence shown as GPL-3.0-only.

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
