# Changelog

## 0.5.0

- Warning lamps left of the amount in the status bar: budget (green, yellow, red), expensive settings in the live session, hard stops (off, armed, paused, reached) and live session. Each has its own tooltip; turn them off with `copilotMeter.statusBarLamps`.
- The lamp glyphs ship as a small icon font, built by `scripts/build-icons.py`.

## 0.4.0

- Prepared for public release on the VS Code Marketplace and npm (GPL-3.0).
- Display name is now Copilot Spend Guard; the extension id stays `ivanbbaev.copilot-meter`.
- New `copilot-meter` command line (npm): `install-hook`, `uninstall-hook`, `report [--json]`.
- The extension shows a notice and stays inactive outside macOS.

## 0.3.0

- Settings form in the details view; 33 settings defined once in `settings.js`.
- Billing cycle start day, second status bar amount, colour rules, prompt hiding.
- Hard stops in the Copilot CLI hook (off by default): limits per session, day and month, optional
  block of max reasoning effort; a dialog offers Stop / Continue this session / Continue all
  sessions and asks again after every further $1,000 (configurable).

## 0.2.0

- Details view with periods, insights and breakdowns by token type, initiator, effort, model,
  context size, finish reason, repository, session, prompt, hour, weekday, day, week and month.
- History import of older Copilot CLI sessions (events.jsonl) and VS Code Copilot Chat token usage.

## 0.1.0

- Status bar item with the dollar cost of Copilot CLI usage next to the Copilot icon.
