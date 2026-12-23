# Security policy

## Supported versions

Copilot Spend Guard is in 0.x. Only the latest released version receives fixes; please update
before reporting.

| Version | Supported |
|---|---|
| Latest release | Yes |
| Anything older | No |

## Reporting a vulnerability

Please **do not open a public issue** for a security problem.

Report it privately through GitHub Security Advisories:
[Report a vulnerability](https://github.com/IvanBBaev/copilot-meter/security/advisories/new)
(the **Security** tab of the repository, then **Report a vulnerability**).

Include the versions of Copilot Spend Guard, your operating system and Copilot CLI, what you did,
what happened, and the smallest reproduction you can share. Strip prompt text, paths and session ids
that you do not want to disclose.

This is a project maintained in spare time. You can expect an acknowledgement within a week and a
fix or a decision as soon as practical; you will be credited in the advisory unless you prefer not
to be.

## In scope

- A way to make the hook allow a tool call that a configured hard stop should block, other than
  the tampering described below (for example through session data, ids or timing).
- Shell, PowerShell, SQL or AppleScript injection through Copilot session content, chat history,
  settings or `config.env`.
- Anything that writes outside `~/.copilot/hooks/token-alert/`, `~/.copilot/hooks/token-alert.json`
  (or the same paths under `$COPILOT_HOME`) and the extension's own VS Code storage, or that changes
  Copilot's or VS Code's data.
- Any data leaving the machine.
- A workspace (`.vscode/settings.json` or repository content) changing budgets, hard stops or the
  data path.

## Threat model and out of scope

Hard stops are a **guard-rail against runaway cost, not a security boundary**. The Copilot CLI
agent runs as your user account, and so can edit or delete the hook script, `config.env`, the
hook's state files (including the open questions and their answers) and the Copilot usage store. When a
call is refused while VS Code is closed, the message to the agent even names the command that turns
hard stops off; it is meant for you, and the agent is told not to run it. While VS Code is
open, the extension puts back a `config.env` that is missing or allows more than your settings, at
its next refresh, and notes it in its log. That undoes accidental edits; it does not stop a
determined program. An agent (or any process
running as you) that deliberately gets around a limit in these ways is a known limitation, not a
vulnerability. Spending limits set on the GitHub side remain the authoritative control.

Two documented behaviours are not vulnerabilities either:

- When the hook cannot read the usage data and `hardStopFailClosed` is off, it allows the tool call.
- Stopping Local agent sessions in VS Code is experimental, has not been confirmed in a running session, and
  covers tool calls only, not plain text answers.

Also out of scope: other local users or processes with access to your home directory, and the
accuracy of the dollar amounts (these are estimates from local records).
