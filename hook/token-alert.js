// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * Copilot CLI usage alert: reads per-call AI-credit usage from the local session store and warns
 * (desktop notification / popup) when spend crosses budget thresholds. Warnings never add context
 * for the model (that would cost tokens). Blocking is opt-in ("hard stops"): prompts on
 * userPromptSubmitted, tool calls on preToolUse.
 *
 * Runs on macOS, Windows and Linux under any runtime that has node:sqlite: Node >= 22.13, or VS
 * Code's Electron started with ELECTRON_RUN_AS_NODE=1. No dependencies.
 *
 * token-alert.sh next to it is the bash implementation of the same hook (macOS, Linux): it starts
 * this file with the recorded runtime, and runs the hook itself when that runtime is gone. Both
 * read the same config.env and state files and must behave the same (test/hook.test.js runs every
 * case against each); keep the two in step.
 *
 * Usage:
 *   <runtime> token-alert.js <event>   (from the hook, event JSON on stdin) where <event> is one of
 *                                      preToolUse postToolUse agentStop sessionEnd
 *                                      subagentStart subagentStop userPromptSubmitted
 *   <runtime> token-alert.js report    print a cost summary to the terminal
 *   <runtime> token-alert.js popup     show the cost summary as a popup now (printed instead when
 *                                      TOKEN_ALERT_SYSTEM_ALERTS=0)
 *   <runtime> token-alert.js __ui      internal, Windows: shows one notification for a hook that has
 *                                      already returned (see detach)
 *
 * Settings come from config.env next to this script (written by the Copilot Spend Guard extension),
 * then from TOKEN_ALERT_* environment variables, then from the defaults below. Every value is
 * validated before use; an invalid one falls back to its default.
 *
 * TOKEN_ALERT_SYSTEM_ALERTS=0 leaves alerts to VS Code: the hook opens no notification and no
 * informational popup, and writes none of the "already shown" markers (month-*, day-*, max-*). What
 * only the hook knows goes to state/vscode-notice-<kind>.json for VS Code to show. The hard-stop
 * question is asked in VS Code too (see Hook.askVsCode); while VS Code is not open a reached limit is
 * blocked without asking. Every limit stays the same.
 *
 * Two hosts run this hook. VS Code Chat sends hook_event_name, session_id and tool_name instead of
 * Copilot CLI's sessionId, and reads a decision only from hookSpecificOutput. Its sessions are not in
 * the session store: the day and month limits apply to them (with TOKEN_ALERT_CHAT_*), the prompt,
 * session and max-effort limits cannot be checked yet. There an exit code of 2 blocks, on agentStop too (the chat
 * could then not stop), and any other failure allows. So every event exits 0, and only a deny on
 * preToolUse and a block on userPromptSubmitted print anything.
 *
 * Copilot CLI denies the tool call when a preToolUse hook exits non-zero, and allows it when the
 * hook times out. So every preToolUse path exits 0, and a hard stop is a JSON deny on stdout. Both
 * hosts block a prompt on {"decision":"block","reason"}, and show the reason to the user, not to the
 * model. A prompt that is let through by a failure is still guarded at its first tool call.
 *
 * Hard stops are a guard-rail against runaway cost, not a security boundary: an agent that runs as
 * the same user can edit this script, its config and its state.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const HOOK_VERSION = 10;

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const NUM_RE = /^[0-9]{1,15}(\.[0-9]{1,9})?$/;
/** The time in state/prompt-<sid>, UTC. */
const PROMPT_TIME_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;
/**
 * The part of a state file's name that stands for a session or agent id. The state folder can be on a
 * case-insensitive volume, and all, none, day, month and notified-* are names used here: such an id is
 * written as "." and its bytes in hex. The same function is in hook-state.js.
 */
const stateId = (/** @type {string} */ id) =>
  (/[A-Z]|^(all|none|day|month)$|^notified-/.test(id) ? `.${Buffer.from(id).toString('hex')}` : id);
const HARD_CACHE_SEC = 15; // preToolUse runs before every tool call
const HOOK_BUDGET_SEC = 110; // timeoutSec of preToolUse and userPromptSubmitted in token-alert.json is 120
/**
 * Prompts the host sends on its own, without an agent id: Copilot CLI when a background agent or shell
 * has finished and when autopilot goes on, VS Code for its background terminals.
 */
const AUTO_PROMPT_RE = /^(<system_notification>|\[Terminal .* notification: |You have not yet marked the task as complete using the task_complete tool|This is an internal autopilot control message)/;
/** /model, /compact and the like, but not a path such as /usr/bin. */
const SLASH_COMMAND_RE = /^\/[A-Za-z][^/\s]*(\s|$)/;
const CHAT_STOP_SEC = 300; // how long a Stop holds in a chat whose prompts the hook never sees (see stopHeld)
const MONTH_LEVELS = [50, 75, 90, 100, 150, 200, 300, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000];
const DAY_LEVELS = [100, 200, 300, 500, 1000, 2000, 5000, 10000, 20000, 50000];
const AGENT_LOOKUP_ROWS = 20000; // a sub-agent without a map file is looked up in this many recent rows
const UNANSWERED = 'unanswered\n'; // content of stopped-<sid> when nobody answered (empty: the user chose Stop)
const LOCK_HEARTBEAT_MS = 2000; // the owner of a dialog lock renews it this often
const LOCK_STALE_MS = 15000; // a dialog lock not renewed for this long is abandoned, whatever its pid
// Written only by the test harness into its scratch hook folder; the installer removes it.
const TEST_OVERRIDES = 'test-overrides.json';
const TITLE = 'Copilot Spend Guard';
const NOTICE_MAX_CHARS = 300; // VS Code ignores a longer notice text
const NOTICE_MERGE_SEC = 60; // sessions that end this close together share one notice
/** A session-end notice as sessionEndNotice writes it: when, the costs, the totals. */
const SESSION_END_RE = /^\{"at":([0-9]{1,12}),"kind":"session-end","text":"Copilot session costs?: ([^"\\]*)\. (Today [^"\\]*)"\}$/;
const ALIVE_MAX_AGE_SEC = 30; // VS Code renews state/vscode-alive every 10 s
const ALIVE_MAX_AHEAD_SEC = 5; // clock steps
const ASK_POLL_MS = 500;
const ASK_LEFTOVER_MS = 120000; // question and answer files of a killed hook: past any askTimeout
const RELAY_LIMIT_MS = 330000; // the relay ends a popup that ignored its own 300 s timeout

// ---------------------------------------------------------------------------------------------
// Configuration

/**
 * Parses config.env: only TOKEN_ALERT_<NAME>=<number> lines count, anything else is ignored. The
 * first line for a name wins, so a line appended later cannot override what the extension wrote.
 * @param {string} text
 * @returns {Record<string, string>}
 */
function parseConfig(text) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const name = line.slice(0, eq);
    const value = line.slice(eq + 1);
    if (!/^TOKEN_ALERT_[A-Z_]+$/.test(name) || !/^[0-9]+(\.[0-9]+)?$/.test(value)) continue;
    if (Object.prototype.hasOwnProperty.call(out, name)) continue;
    out[name] = value;
  }
  return out;
}

/** A whole number (a fraction is cut off) within [min, max], else the default. */
function int(/** @type {string|undefined} */ v, /** @type {number} */ def, min = -Infinity, max = Infinity) {
  const s = String(v ?? '').split('.')[0];
  let n = /^[0-9]{1,15}$/.test(s) ? Number(s) : def;
  if (n < min) n = def;
  if (n > max) n = max;
  return n;
}
/** A non-negative decimal number, else the default. */
function dec(/** @type {string|undefined} */ v, /** @type {number} */ def) {
  return NUM_RE.test(String(v ?? '')) ? Number(v) : def;
}
/** 1 or 0; an empty value takes the default. */
function flag(/** @type {string|undefined} */ v, /** @type {number} */ def) {
  const s = v === undefined || v === '' ? String(def) : v;
  return s === '1';
}

/**
 * Validated settings. config.env values win over environment variables.
 * @param {Record<string, string>} file
 * @param {Record<string, string|undefined>} env
 */
function settings(file, env) {
  const get = (/** @type {string} */ k) => (Object.prototype.hasOwnProperty.call(file, `TOKEN_ALERT_${k}`) ? file[`TOKEN_ALERT_${k}`] : env[`TOKEN_ALERT_${k}`]);
  let monthlyBudget = dec(get('MONTHLY_BUDGET'), 1900); // included AI credits per month
  if (!(monthlyBudget > 0)) monthlyBudget = 1900;
  return {
    monthlyBudget,
    usdPerCredit: dec(get('USD_PER_CREDIT'), 0.01),
    // Copilot Chat credits of the billing month and of one day, as VS Code last wrote them on chatDate
    // (local, YYYYMMDD). They count toward the monthly and daily totals: see chatCredits.
    chatMonth: dec(get('CHAT_MONTH'), 0),
    chatDay: dec(get('CHAT_DAY'), 0),
    chatDate: get('CHAT_DATE') || '',
    workdays: int(get('WORKDAYS'), 21, 1, 31), // used to derive a daily budget
    cycleDay: int(get('CYCLE_START_DAY'), 1, 1, 28), // day of month the billing month starts
    throttleSec: int(get('THROTTLE_SEC'), 60, 0, 86400), // postToolUse fires very often
    // Only an exact 0 silences the hook: a mistyped value must not hide an alert.
    systemAlerts: get('SYSTEM_ALERTS') !== '0',
    popups: flag(get('POPUPS'), 1),
    maxEffortNotice: flag(get('MAX_EFFORT_NOTICE'), 1),
    sessionSummary: flag(get('SESSION_SUMMARY'), 1),
    // Hard stops (all off by default). Limits are in AI credits; 0 disables a limit.
    hardStop: flag(get('HARD_STOP'), 0),
    hardPrompt: dec(get('HARD_STOP_PROMPT'), 0),
    hardSession: dec(get('HARD_STOP_SESSION'), 0),
    hardDay: dec(get('HARD_STOP_DAY'), 0),
    hardMonth: dec(get('HARD_STOP_MONTH'), 0),
    hardMaxEffort: flag(get('HARD_STOP_MAX_EFFORT'), 0),
    pausedUntil: int(get('HARD_STOP_PAUSED_UNTIL'), 0), // epoch seconds
    ask: flag(get('HARD_STOP_ASK'), 1), // true: offer to continue, false: always block
    repeat: dec(get('HARD_STOP_REPEAT_CREDITS'), 2000), // "Allow more" lifts a limit by this much (0 = rest of the period)
    askTimeout: int(get('HARD_STOP_ASK_TIMEOUT'), 60, 5, 90), // an unanswered dialog counts as Stop
    failClosed: flag(get('HARD_STOP_FAIL_CLOSED'), 1), // true: block when usage cannot be read
  };
}

/** @typedef {ReturnType<typeof settings>} Settings */

// ---------------------------------------------------------------------------------------------
// Formatting and calendar

/**
 * printf("%.<digits>f", x) as C (and the bash hook's awk) does it: an exact tie rounds to even.
 * @param {number} x @param {number} digits
 */
function cFixed(x, digits) {
  const s = x.toFixed(digits);
  const exact = x.toFixed(100);
  const dot = exact.indexOf('.');
  const tail = exact.slice(dot + 1 + digits);
  if (/^50*$/.test(tail) && Number(s[s.length - 1]) % 2 === 1) {
    // An exact tie that toFixed rounded up to an odd digit: C keeps the even one below.
    return digits === 0 ? exact.slice(0, dot) : exact.slice(0, dot + 1 + digits);
  }
  return s;
}
/** A number with en_US thousands separators and `digits` decimals. */
const grouped = (/** @type {number} */ x, /** @type {number} */ digits) => {
  const [i, f] = cFixed(x, digits).split('.');
  const g = i.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return f === undefined ? g : `${g}.${f}`;
};
/** Whole number with thousands separators. */
const num = (/** @type {number} */ n) => grouped(n, 0);
/** Credits as US dollars. */
const usdOf = (/** @type {number} */ credits, /** @type {number} */ rate) => `$${grouped(credits * rate, 2)}`;
/** Credits to the nano-credit the store counts in: amounts are never rounded further before a comparison. */
const round9 = (/** @type {number} */ n) => Number(cFixed(n, 9));
/** `n` with at most `digits` decimals and no trailing zeros, exponent or separators. */
const plain = (/** @type {number} */ n, /** @type {4|9} */ digits = 9) => cFixed(n, digits).replace(/\.?0+$/, '');
/** A budget or limit as text: exact to four decimals, below 1 to nine. */
const amount = (/** @type {number} */ n) => {
  const [i, f] = plain(n, n < 1 ? 9 : 4).split('.');
  return f === undefined ? num(Number(i)) : `${num(Number(i))}.${f}`;
};
/** Spent credits as text: whole, but less than one credit is not shown as 0 or 1. */
const spentText = (/** @type {number} */ n) => (n < 1 ? amount(n) : num(n));
/** Whole percent of `budget` / `parts`, rounded down: 100 means that the budget is used up. */
const percent = (/** @type {number} */ used, /** @type {number} */ budget, parts = 1) =>
  (budget > 0 ? Math.floor((Math.round(used * 1e9) * parts * 100) / Math.round(budget * 1e9)) : 0);
const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
const localDate = (/** @type {Date} */ d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** UTC bound in the session store's created_at format (ISO-8601 without the fraction). */
const isoBound = (/** @type {Date} */ d) => d.toISOString().slice(0, 19);

/**
 * Billing-cycle and day bounds. created_at is stored as UTC ISO-8601 ("2026-12-18T12:54:43.579Z"),
 * so bounds are local midnights converted to UTC in the same format.
 * @param {Date} now
 * @param {number} cycleDay
 */
function periods(now, cycleDay) {
  const shift = cycleDay - 1;
  const shifted = new Date(now.getFullYear(), now.getMonth(), now.getDate() - shift);
  const cycleStart = new Date(shifted.getFullYear(), shifted.getMonth(), 1 + shift);
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const daysInMonth = new Date(shifted.getFullYear(), shifted.getMonth() + 1, 0).getDate();
  let dayOfCycle = now.getDate() - shift;
  if (dayOfCycle < 1) dayOfCycle += daysInMonth;
  return {
    monthStart: isoBound(cycleStart),
    dayStart: isoBound(dayStart),
    // The date the cycle starts: after a change of the billing day another cycle can start in the same month.
    cycleKey: localDate(cycleStart),
    today: localDate(now),
    dayOfCycle,
    daysInMonth,
  };
}

/**
 * The Copilot Chat credits that count now: the day's only when they were written today, the
 * month's only when they were written in this billing cycle and not in the future.
 * @param {Pick<Settings, 'chatMonth'|'chatDay'|'chatDate'>} cfg
 * @param {{ today: string, cycleKey: string }} p
 */
function chatCredits(cfg, p) {
  const m = /^([0-9]{4})([0-9]{2})([0-9]{2})$/.exec(cfg.chatDate);
  if (!m) return { month: 0, day: 0 };
  const date = `${m[1]}-${m[2]}-${m[3]}`;
  const real = localDate(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) === date;
  const inCycle = real && date >= p.cycleKey && date <= p.today;
  return { month: inCycle ? cfg.chatMonth : 0, day: real && date === p.today ? cfg.chatDay : 0 };
}

// ---------------------------------------------------------------------------------------------
// Desktop UI per platform. Text is never spliced into a script: it travels as an argument
// (osascript argv, zenity / kdialog / notify-send arguments) or as an environment variable
// (PowerShell). Only validated integers are part of a script.

const OSA_NOTIFY = 'on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run';
const osaAlert = (/** @type {boolean} */ critical) =>
  `on run argv\ndisplay alert (item 1 of argv) message (item 2 of argv) as ${critical ? 'critical' : 'warning'} giving up after 300\nend run`;
const osaDialog = (/** @type {number} */ timeout) =>
  'on run argv\ndisplay dialog (item 2 of argv) with title (item 1 of argv) buttons {"Stop", (item 3 of argv)} ' +
  `default button "Stop" with icon caution giving up after ${Math.floor(timeout)}\nend run`;

const PS_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'];
// WScript.Shell.Popup flags: 4 Yes/No, 48 exclamation, 16 stop sign, 256 second button default,
// 4096 system modal (stays on top). Returns 6 Yes, 7 No, -1 timed out.
const PS_POPUP =
  "$ErrorActionPreference = 'Stop'; $w = New-Object -ComObject WScript.Shell; " +
  '$r = $w.Popup($env:SPEND_GUARD_TEXT, [int]$env:SPEND_GUARD_TIMEOUT, $env:SPEND_GUARD_TITLE, [int]$env:SPEND_GUARD_FLAGS); ' +
  '[Console]::Out.Write([string]$r)';
const PS_BALLOON =
  "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Windows.Forms, System.Drawing; " +
  '$n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon = [System.Drawing.SystemIcons]::Information; ' +
  '$n.BalloonTipTitle = $env:SPEND_GUARD_TITLE; $n.BalloonTipText = $env:SPEND_GUARD_TEXT; $n.Visible = $true; ' +
  '$n.ShowBalloonTip(10000); Start-Sleep -Seconds 10; $n.Dispose()';

/** Escapes text for notify-send, whose body may be read as markup. */
const pango = (/** @type {string} */ s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * @typedef {{ file: string, args: string[], env?: Record<string, string> }} Command
 * @typedef {'allow'|'allow-session'|'allow-all'|'stop'|'unanswered'|'failed'} Answer
 * @typedef {{ osascript?: string, powershell?: string, zenity?: string, kdialog?: string, notifySend?: string }} Tools
 */

/**
 * The commands that show a notification, an alert and the hard-stop dialog. Pure: tests check
 * them for every platform.
 * @param {string} platform
 * @param {Tools} tools
 */
function uiCommands(platform, tools) {
  return {
    /** @returns {Command|null} */
    notify(/** @type {string} */ title, /** @type {string} */ message) {
      if (platform === 'darwin') return tools.osascript ? { file: tools.osascript, args: ['-e', OSA_NOTIFY, title, message] } : null;
      if (platform === 'win32') {
        return tools.powershell
          ? { file: tools.powershell, args: [...PS_ARGS, PS_BALLOON], env: { SPEND_GUARD_KIND: 'notify', SPEND_GUARD_TITLE: title, SPEND_GUARD_TEXT: message || ' ' } }
          : null;
      }
      if (tools.notifySend) return { file: tools.notifySend, args: ['--app-name', TITLE, '--', title, pango(message)] };
      return null;
    },
    /** @returns {Command|null} */
    alert(/** @type {string} */ title, /** @type {string} */ message, critical = false) {
      if (platform === 'darwin') return tools.osascript ? { file: tools.osascript, args: ['-e', osaAlert(critical), title, message] } : null;
      if (platform === 'win32') {
        return tools.powershell
          ? {
              file: tools.powershell,
              args: [...PS_ARGS, PS_POPUP],
              env: { SPEND_GUARD_KIND: 'alert', SPEND_GUARD_TITLE: title, SPEND_GUARD_TEXT: message, SPEND_GUARD_TIMEOUT: '300', SPEND_GUARD_FLAGS: String((critical ? 16 : 48) + 4096) },
            }
          : null;
      }
      if (tools.zenity) return { file: tools.zenity, args: [critical ? '--error' : '--warning', '--no-markup', '--title', title, '--text', message, '--timeout', '300'] };
      if (tools.kdialog) return { file: tools.kdialog, args: ['--title', title, critical ? '--error' : '--sorry', message] };
      if (tools.notifySend) return { file: tools.notifySend, args: ['--app-name', TITLE, '--urgency', 'critical', '--', title, pango(message)] };
      return null;
    },
    /**
     * The hard-stop dialog: Stop (default) or Allow. `answer` maps the dialog's output to the choice;
     * `unanswered` blocks like Stop but is not reported as the user's choice. Output or an exit code the program never gives for an answer means
     * it did not run (PowerShell in Constrained Language Mode, no desktop session): `failed`, which
     * blocks the call but is not a choice the user made.
     * @param {{ title: string, message: string, allowLabel: string, timeoutSec: number }} o
     * @returns {(Command & { answer: (stdout: string, code: number|null) => Answer })|null}
     */
    dialog(o) {
      const timeout = String(Math.floor(o.timeoutSec));
      if (platform === 'darwin') {
        if (!tools.osascript) return null;
        return {
          file: tools.osascript,
          args: ['-e', osaDialog(o.timeoutSec), o.title, o.message, o.allowLabel],
          answer: (out) => {
            if (!/button returned:|gave up:true/.test(out)) return 'failed';
            if (/gave up:true/.test(out)) return 'unanswered';
            return /button returned:Allow/.test(out) ? 'allow' : 'stop';
          },
        };
      }
      if (platform === 'win32') {
        if (!tools.powershell) return null;
        // Popup has fixed buttons, labelled in the Windows display language: the first (Yes) allows,
        // the second (No, the default) stops.
        const text = `${o.message}\n\nFirst button (Yes): ${o.allowLabel}\nSecond button (No, default): Stop`;
        return {
          file: tools.powershell,
          args: [...PS_ARGS, PS_POPUP],
          env: { SPEND_GUARD_KIND: 'dialog', SPEND_GUARD_TITLE: o.title, SPEND_GUARD_TEXT: text, SPEND_GUARD_TIMEOUT: timeout, SPEND_GUARD_FLAGS: String(4 + 48 + 256 + 4096) },
          answer: (out) => (/** @type {Record<string, Answer>} */ ({ 6: 'allow', 7: 'stop', '-1': 'unanswered' })[out.trim()] || 'failed'),
        };
      }
      if (tools.zenity) {
        return {
          file: tools.zenity,
          // Without --default-cancel Enter would press Allow.
          args: ['--question', '--default-cancel', '--no-markup', '--title', o.title, '--text', o.message, '--ok-label', o.allowLabel, '--cancel-label', 'Stop', '--timeout', timeout],
          // 1 Stop or closed, 5 timed out.
          answer: (_out, code) => (code === 0 ? 'allow' : code === 1 ? 'stop' : code === 5 ? 'unanswered' : 'failed'),
        };
      }
      if (tools.kdialog) {
        return {
          file: tools.kdialog,
          args: ['--title', o.title, '--warningyesno', o.message, '--yes-label', o.allowLabel, '--no-label', 'Stop'],
          answer: (_out, code) => (code === 0 ? 'allow' : code === 1 || code === 2 ? 'stop' : 'failed'),
        };
      }
      return null;
    },
  };
}

/**
 * Finds the UI tools at fixed system paths: a repository-controlled PATH entry must not answer for
 * them, and no environment variable can replace them (SystemRoot counts only when C:\Windows has no
 * PowerShell, for a Windows installed elsewhere). Only the test harness replaces every
 * location with a stub directory (`testBin`, from test-overrides.json in the hook folder); a stub
 * named <tool>.js runs under this runtime, so the same stubs work on every platform.
 * @param {string} platform
 * @param {Record<string, string|undefined>} env Only DISPLAY, WAYLAND_DISPLAY and SystemRoot are read.
 * @param {string} [testBin]
 * @returns {Tools}
 */
function findTools(platform, env, testBin) {
  const exists = (/** @type {string} */ f) => {
    try {
      return fs.statSync(f).isFile();
    } catch {
      return false;
    }
  };
  const pick = (/** @type {string} */ name, /** @type {string[]} */ candidates) => {
    if (testBin) {
      for (const f of [path.join(testBin, `${name}.js`), path.join(testBin, name)]) if (exists(f)) return f;
      return undefined;
    }
    return candidates.find(exists);
  };
  if (platform === 'darwin') return { osascript: pick('osascript', ['/usr/bin/osascript']) };
  if (platform === 'win32') {
    const roots = ['C:\\Windows', env.SystemRoot || env.SYSTEMROOT || ''].filter((d) => path.win32.isAbsolute(d));
    return { powershell: pick('powershell.exe', roots.map((d) => path.win32.join(d, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'))) };
  }
  // Linux and other Unix: only with a graphical session.
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return {};
  const dirs = ['/usr/bin', '/bin', '/usr/local/bin'];
  const at = (/** @type {string} */ n) => dirs.map((d) => path.posix.join(d, n));
  return { zenity: pick('zenity', at('zenity')), kdialog: pick('kdialog', at('kdialog')), notifySend: pick('notify-send', at('notify-send')) };
}

/**
 * Runs a UI command. A stub named *.js runs under this runtime (tests only).
 * @param {Command} c
 * @param {import('child_process').SpawnOptions} opts
 */
function spawnCommand(c, opts) {
  const isStub = c.file.endsWith('.js');
  const file = isStub ? process.execPath : c.file;
  const args = isStub ? [c.file, ...c.args] : c.args;
  return spawn(file, args, { windowsHide: true, ...opts, env: { ...process.env, ...(c.env || {}) } });
}

/**
 * Starts a command detached, so the hook returns at once. On Windows a detached process has no
 * console, and PowerShell started that way does not run its script (nodejs/node#51018); without
 * `detached` it would die with the hook, in libuv's kill-on-close job. So a detached copy of this
 * runtime (which does run without a console) starts PowerShell and waits for it: relayUi below.
 * @param {Command|null} c @param {string} platform
 */
function detach(c, platform) {
  if (!c) return false;
  /** @type {Command} */
  let cmd = c;
  if (platform === 'win32') {
    cmd = { file: process.execPath, args: [__filename, '__ui'], env: { ...c.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) } };
  }
  try {
    const p = spawnCommand(cmd, { detached: true, stdio: 'ignore' });
    p.on('error', () => {});
    p.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * `token-alert.js __ui`: runs the PowerShell notification or popup that detach() described in
 * SPEND_GUARD_*, waits for it, and logs a failure. Reads no stdin and creates no state.
 * @param {string} dir @param {Record<string, string|undefined>} env
 * @returns {Promise<number>} always 0
 */
async function relayUi(dir, env) {
  const script = { notify: PS_BALLOON, alert: PS_POPUP }[env.SPEND_GUARD_KIND || ''];
  if (!script) return 0;
  const overrides = readTestOverrides(dir);
  const file = findTools('win32', env, overrides.bin).powershell;
  if (!file) return 0;
  /** @type {string} */
  const problem = await new Promise((resolve) => {
    try {
      const p = spawnCommand({ file, args: [...PS_ARGS, script] }, { stdio: 'ignore' });
      const timer = setTimeout(() => {
        p.kill();
        resolve('');
      }, RELAY_LIMIT_MS);
      p.on('error', (err) => {
        clearTimeout(timer);
        resolve(err.message);
      });
      p.on('close', (code) => {
        clearTimeout(timer);
        resolve(code === 0 ? '' : `exit code ${code}`);
      });
    } catch (err) {
      resolve(err instanceof Error ? err.message : String(err));
    }
  });
  if (problem) appendLog(path.join(dir, 'state', 'alerts.log'), `${env.SPEND_GUARD_KIND === 'alert' ? 'popup' : 'notification'} not shown: PowerShell failed (${problem})`);
  return 0;
}

// ---------------------------------------------------------------------------------------------
// State files

/** @param {string} file @returns {string} */
function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}
/** The file's first line if it is a number, else null. */
function readNum(/** @type {string} */ file) {
  const v = readText(file).split('\n')[0].replace(/\r$/, '');
  return NUM_RE.test(v) ? Number(v) : null;
}
/** Writes through a temp name and a rename, so a reader never sees half a file. */
function writeAtomic(/** @type {string} */ file, /** @type {string} */ text) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch {
    // Windows refuses to replace a file another process holds open: write in place instead.
    try {
      fs.rmSync(tmp, { force: true });
      fs.writeFileSync(file, text);
    } catch {
      // State is a cache; losing one write is harmless.
    }
  }
}
function touch(/** @type {string} */ file, text = '') {
  try {
    fs.writeFileSync(file, text);
  } catch {
    // ignore
  }
}
/** Removes files and folders. Retries: Windows refuses while another process has one open. */
function rm(/** @type {string[]} */ ...files) {
  for (const f of files) {
    try {
      fs.rmSync(f, { force: true, recursive: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore
    }
  }
}
const exists = (/** @type {string} */ f) => fs.existsSync(f);
/** @param {string} file @returns {any} */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}
/**
 * Stub programs and a simulated platform for the test suite, from test-overrides.json next to the
 * hook. No environment variable can enable them, so Copilot CLI's environment cannot swap the
 * dialog for a program that always answers Allow. The installer never writes the file and deletes
 * one it finds. Hard stops are still no security boundary (see the top of this file).
 * @param {string} dir
 * @returns {{ bin?: string, platform?: string }}
 */
function readTestOverrides(dir) {
  const o = readJson(path.join(dir, TEST_OVERRIDES));
  if (!o || typeof o !== 'object') return {};
  return {
    bin: typeof o.bin === 'string' && path.isAbsolute(o.bin) ? o.bin : undefined,
    platform: ['darwin', 'win32', 'linux'].includes(o.platform) ? o.platform : undefined,
  };
}
function pidAlive(/** @type {number} */ pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err).code === 'EPERM';
  }
}
/**
 * The text of a small regular file written by this user, or null: no symlink, and where the system
 * has user ids, no other owner.
 * @param {string} file
 */
function readOwnSmall(file) {
  let fd = -1;
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 1024 || (process.getuid && st.uid !== process.getuid())) return null;
    return fs.readFileSync(fd, 'utf8');
  } catch {
    return null;
  } finally {
    if (fd >= 0) fs.closeSync(fd);
  }
}
/** Appends a line with a time stamp. @param {string} file @param {string} msg */
function appendLog(file, msg) {
  const d = new Date();
  const stamp = `${localDate(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  try {
    fs.appendFileSync(file, `${stamp} ${msg.replace(/[\r\n]+/g, ' ')}\n`);
  } catch {
    // ignore
  }
}
/**
 * The level in a month-* / day-* marker, 0 when there is none or it was recorded for another
 * budget: a percentage of one budget says nothing about another. Line 1 is the level alone, which is
 * all VS Code reads; line 2 is "budget <credits>" (absent in markers of 0.5.x: they count).
 * @param {string} file @param {number} budget
 */
function readLevel(file, budget) {
  const m = /^budget (\S+)$/.exec((readText(file).split('\n')[1] || '').trim());
  if (m && NUM_RE.test(m[1]) && Number(m[1]) !== budget) return 0;
  return Math.floor(readNum(file) || 0);
}
/** @param {string} file @param {number} level @param {number} budget */
const writeLevel = (file, level, budget) => writeAtomic(file, `${level}\nbudget ${plain(budget)}\n`);

/**
 * Creates a lock; throws when another process holds it. The owner file decides: mkdir of uutils
 * coreutils (Ubuntu 26.04), which the bash hook uses, can succeed for several processes at once.
 * @param {string} lock @param {string} owner
 */
function makeLock(lock, owner) {
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner'), `${owner}\n`, { flag: 'wx' });
}

/**
 * Who holds a dialog lock: "<pid> <token> <session>" in its owner file. The session is '' in locks
 * of earlier versions.
 * @param {string} lock
 */
function lockOwner(lock) {
  const [pid = '', token = '', sid = ''] = readText(path.join(lock, 'owner')).trim().split(' ');
  return /^[0-9]+$/.test(pid) && token ? { pid: Number(pid), token, sid: ID_RE.test(sid) ? sid : '' } : null;
}
/** @param {string} lock */
function lockStale(lock) {
  const owner = lockOwner(lock);
  let age = Infinity;
  try {
    age = Date.now() - fs.statSync(owner ? path.join(lock, 'owner') : lock).mtimeMs;
  } catch {
    return true; // released in the meantime
  }
  if (owner && !pidAlive(owner.pid)) return true;
  return age > LOCK_STALE_MS; // without an owner: between mkdir and writing its file, or a crash right there
}
const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Writes all of `text` before returning: process.exit() right after process.stdout.write() can cut
 * the text off (terminals on Windows, pipes on macOS and Linux). Never throws.
 * @param {number} fd @param {string} text
 */
function writeOut(fd, text) {
  const buf = Buffer.from(text, 'utf8');
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let at = 0, spins = 0; at < buf.length; ) {
    try {
      at += fs.writeSync(fd, buf, at);
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'EAGAIN' || spins++ >= 2000) return;
      Atomics.wait(pause, 0, 0, 5);
    }
  }
}

/** Reads stdin to its end. Retries EAGAIN (a non-blocking pipe) and treats EOF as the end (Windows). */
function readStdin() {
  /** @type {Buffer[]} */
  const chunks = [];
  const buf = Buffer.alloc(65536);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let spins = 0; ; ) {
    let n = 0;
    try {
      n = fs.readSync(0, buf, 0, buf.length, null);
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err).code;
      if (code === 'EAGAIN' && spins++ < 2000) {
        Atomics.wait(pause, 0, 0, 5);
        continue;
      }
      if (code === 'EOF' || code === 'EAGAIN') break;
      throw err;
    }
    if (n === 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

// ---------------------------------------------------------------------------------------------
// Session store

/** The earlier of two times, either of which can be missing. @param {number|null} a @param {number|null} b */
const earliest = (a, b) => (a === null || (b !== null && b < a) ? b : a);

/** Loads node:sqlite without its experimental-feature warning on stderr. */
function loadSqlite() {
  const emit = process.emitWarning;
  process.emitWarning = /** @type {any} */ (() => {});
  try {
    return require('node:sqlite');
  } finally {
    process.emitWarning = emit;
  }
}

/**
 * Totals for this billing month, today and one session, kept incrementally: the last row id and
 * running sums live in the state dir, and only newer rows are read (a rowid range). The month and
 * day are scanned in full only when their bounds change; session numbers come from the
 * (session_id, id) index.
 *
 * Rows are placed by the time of the call (julianday reads every format SQLite writes), never by row
 * id: a call can be stored after a later one. A call dated in the future does not count yet; `next` in
 * a cache is the time of the first one left out, and `at` the time the cache was written: when the
 * clock is past `next`, or before `at`, the numbers are read again in full.
 */
class Store {
  /** @param {string} dbPath @param {string} stateDir */
  constructor(dbPath, stateDir) {
    const { DatabaseSync } = loadSqlite();
    this.stateDir = stateDir;
    this.db = new DatabaseSync(dbPath, { readOnly: true });
    this.db.exec('PRAGMA busy_timeout = 2000; PRAGMA trusted_schema = OFF');
    /** @type {Map<string, any>} */
    this.stmts = new Map();
    /** @type {string[]} */
    this.missing = [];
    this.agentCol = 'agent_id';
    this.effortCol = 'reasoning_effort';
  }
  /**
   * The limits in credits do without these two columns. The effort is that of one agent's calls, so it
   * needs both. As '' an agent id is neither a sub-agent's nor, like NULL, the main agent's.
   */
  findColumns() {
    const columns = this.q("SELECT name FROM pragma_table_info('assistant_usage_events')").all().map((/** @type {any} */ r) => String(r.name).toLowerCase());
    this.missing = ['agent_id', 'reasoning_effort'].filter((c) => !columns.includes(c));
    if (this.missing.includes('agent_id')) this.agentCol = "''";
    if (this.missing.length) this.effortCol = 'NULL';
  }
  /** @param {string} sql */
  q(sql) {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }
  close() {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }
  maxId() {
    return Number(this.q('SELECT COALESCE(MAX(id), 0) AS m FROM assistant_usage_events').get().m);
  }

  /** Now as SQLite's julianday('now') gives it. */
  julianNow() {
    return (Date.now() + 210866760000000) / 86400000;
  }
  /** What tells a call from the one with the same id in a store that replaced this one. @param {number} id */
  mark(id) {
    const r = this.q('SELECT session_id AS s, created_at AS t FROM assistant_usage_events WHERE id = ?').get(id);
    return r ? `${r.s} ${r.t}` : '';
  }
  /** Whether a cache still counts every call of this store up to `now` and none after it. @param {any} c @param {number} now @param {number} maxId */
  current(c, now, maxId) {
    return !!c && c.v === 2 && Number.isSafeInteger(c.lastId) && c.lastId <= maxId && c.at <= now && (c.next === null || c.next > now) && c.last === this.mark(c.lastId);
  }

  /**
   * @param {number} maxId
   * @param {{ monthStart: string, dayStart: string }} p
   * @returns {{ month: number, day: number, dayCalls: number }}
   */
  totals(maxId, p) {
    const file = path.join(this.stateDir, 'totals.json');
    const c = readJson(file);
    const now = this.julianNow();
    const valid =
      this.current(c, now, maxId) && c.monthStart === p.monthStart && c.dayStart === p.dayStart && [c.month, c.day, c.dayCalls].every(Number.isFinite);
    if (valid && c.lastId === maxId) return c;
    const r = this.q(
      `SELECT TOTAL(CASE WHEN t <= :now THEN n END) AS month,
              TOTAL(CASE WHEN t <= :now AND t >= julianday(:d) THEN n END) AS day,
              COUNT(CASE WHEN t <= :now AND t >= julianday(:d) THEN 1 END) AS dayCalls,
              MIN(CASE WHEN t > :now THEN t END) AS next
       FROM (SELECT id, total_nano_aiu AS n, julianday(created_at) AS t FROM assistant_usage_events)
       WHERE id > :last AND id <= :max AND t >= julianday(:m)`,
    ).get({ m: p.monthStart, d: p.dayStart, now, last: valid ? c.lastId : -1, max: maxId });
    const old = valid ? c : { month: 0, day: 0, dayCalls: 0, next: null };
    const t = {
      v: 2, monthStart: p.monthStart, dayStart: p.dayStart, lastId: maxId, last: this.mark(maxId), at: now, next: earliest(old.next, r.next),
      month: old.month + r.month, day: old.day + r.day, dayCalls: old.dayCalls + Number(r.dayCalls),
    };
    writeAtomic(file, JSON.stringify(t));
    return t;
  }

  /** @param {string} id */
  hasSession(id) {
    return !!this.q('SELECT 1 AS x FROM assistant_usage_events WHERE session_id = ? LIMIT 1').get(id);
  }
  /** Whether the store knows `id` as a session (a main agent that has not made a call yet). @param {string} id */
  isSession(id) {
    try {
      return !!this.q('SELECT 1 AS x FROM sessions WHERE id = ? LIMIT 1').get(id);
    } catch {
      return false; // no sessions table in this store version
    }
  }
  /**
   * The session with the latest call among recent rows whose folder is `cwd`, or ''.
   * On Windows the case of ASCII letters, the kind of slash and a trailing slash do not matter.
   * @param {string} cwd @param {number} maxId @param {boolean} windows
   */
  latestSessionIn(cwd, maxId, windows) {
    const norm = (/** @type {string} */ x) => (windows ? `lower(rtrim(replace(${x}, '/', '\\'), '\\'))` : x);
    try {
      const r = this.q(
        `SELECT e.session_id AS s FROM assistant_usage_events e JOIN sessions s ON s.id = e.session_id WHERE e.id > ? AND ${norm('s.cwd')} = ${norm('?')} ORDER BY e.id DESC LIMIT 1`,
      ).get(maxId - AGENT_LOOKUP_ROWS, cwd);
      return r && typeof r.s === 'string' ? r.s : '';
    } catch {
      return '';
    }
  }
  /** Session of a sub-agent id, from its own recent calls. @param {string} id @param {number} maxId */
  sessionOfAgent(id, maxId) {
    const r = this.q(`SELECT session_id AS s FROM assistant_usage_events WHERE id > ? AND ${this.agentCol} = ? ORDER BY id DESC LIMIT 1`).get(maxId - AGENT_LOOKUP_ROWS, id);
    return r && typeof r.s === 'string' ? r.s : '';
  }

  /**
   * Credits, calls and the effort of the latest call of one agent of a session (agent '' is the
   * main agent, whose rows have no agent_id). `efforts` holds [time, effort] by agent. A call without
   * a readable time counts for the session, as its oldest.
   * @param {string} sid @param {string} agent @param {number} maxId
   */
  session(sid, agent, maxId) {
    const file = path.join(this.stateDir, `sess-${stateId(sid)}.json`);
    let c = readJson(file);
    let dirty = false;
    const now = this.julianNow();
    const T = 'COALESCE(julianday(created_at), 0)';
    if (!this.current(c, now, maxId) || !Number.isFinite(c.credits) || typeof c.efforts !== 'object' || !c.efforts) {
      const r = this.q(
        `SELECT TOTAL(CASE WHEN t <= :now THEN n END) AS n, COUNT(CASE WHEN t <= :now THEN 1 END) AS k, MIN(CASE WHEN t > :now THEN t END) AS next
         FROM (SELECT total_nano_aiu AS n, ${T} AS t FROM assistant_usage_events WHERE session_id = :sid AND id <= :max)`,
      ).get({ now, sid, max: maxId });
      c = { v: 2, lastId: maxId, last: this.mark(maxId), at: now, next: r.next, credits: r.n, calls: Number(r.k), efforts: {} };
      dirty = true;
    } else if (c.lastId < maxId) {
      const rows = this.q(`SELECT ${this.agentCol} AS a, total_nano_aiu AS n, ${this.effortCol} AS e, ${T} AS t FROM assistant_usage_events WHERE session_id = ? AND id > ? AND id <= ? ORDER BY id`).all(sid, c.lastId, maxId);
      for (const row of rows) {
        if (row.t > now) {
          c.next = earliest(c.next, row.t);
          continue;
        }
        c.credits += Number(row.n) || 0;
        c.calls += 1;
        const key = typeof row.a === 'string' ? row.a : '';
        // An agent without an entry is looked up below when it asks.
        if (!Object.prototype.hasOwnProperty.call(c.efforts, key) || row.t < c.efforts[key][0]) continue;
        delete c.efforts[key];
        c.efforts[key] = [row.t, typeof row.e === 'string' && row.e ? row.e : '-'];
      }
      c.lastId = maxId;
      c.last = this.mark(maxId);
      c.at = now;
      dirty = true;
    }
    if (!Object.prototype.hasOwnProperty.call(c.efforts, agent)) {
      const r = this.q(
        `SELECT ${this.effortCol} AS e, ${T} AS t FROM assistant_usage_events WHERE session_id = ? AND ${this.agentCol} IS ? AND id <= ? AND ${T} <= ? ORDER BY t DESC, id DESC LIMIT 1`,
      ).get(sid, agent === '' ? null : agent, c.lastId, now);
      c.efforts[agent] = r ? [r.t, typeof r.e === 'string' && r.e ? r.e : '-'] : [0, '-'];
      dirty = true;
    }
    const keys = Object.keys(c.efforts);
    for (let i = 0; i < keys.length - 200; i++) delete c.efforts[keys[i]];
    if (dirty) writeAtomic(file, JSON.stringify(c));
    const effort = this.missing.length ? '-' : c.efforts[agent][1];
    return { credits: c.credits, calls: c.calls, effort: /^[a-z-]{1,16}$/.test(effort) ? effort : '-' };
  }

  /**
   * What a session, its sub-agents included, has cost since the user's last prompt. That time is in
   * `file` (stateEvent writes it). Without one, for a prompt sent before this version of the hook ran,
   * it is the latest call that the store marks as started by the user, and is kept in `file`.
   * @param {string} sid @param {string} file @param {number} maxId
   * @returns {{ start: string, nano: number }|null} null when nothing tells when the prompt began
   */
  prompt(sid, file, maxId) {
    const now = this.julianNow();
    let start = readText(file).split('\n')[0];
    if (!PROMPT_TIME_RE.test(start)) {
      // In a store without the column, `initiator` is that of the outer query: no row matches.
      const r = this.q(
        `SELECT (SELECT strftime('%Y-%m-%dT%H:%M:%fZ', created_at) FROM assistant_usage_events
                 WHERE session_id = ? AND id <= ? AND ${this.agentCol} IS NULL AND initiator = 'user' AND julianday(created_at) <= ?
                 ORDER BY julianday(created_at) DESC LIMIT 1) AS s FROM (SELECT '' AS initiator)`,
      ).get(sid, maxId, now);
      start = String(r.s);
      if (!PROMPT_TIME_RE.test(start)) return null;
      writeAtomic(file, `${start}\n`);
    }
    const r = this.q(
      'SELECT TOTAL(total_nano_aiu) AS n FROM assistant_usage_events WHERE session_id = ? AND id <= ? AND julianday(created_at) BETWEEN julianday(?) AND ?',
    ).get(sid, maxId, start, now);
    return { start, nano: Number(r.n) };
  }
}

// ---------------------------------------------------------------------------------------------
// The hook

class Hook {
  /**
   * @param {{ event: string, dir: string, env: Record<string, string|undefined>, platform?: string, now?: Date }} o
   */
  constructor(o) {
    this.t0 = Date.now();
    this.event = o.event;
    this.dir = o.dir;
    this.env = o.env;
    this.overrides = readTestOverrides(o.dir);
    this.platform = o.platform || this.overrides.platform || process.platform;
    this.state = path.join(o.dir, 'state');
    this.logFile = path.join(this.state, 'alerts.log');
    // The hook is installed as <copilot home>/hooks/token-alert/token-alert.js, next to the store it
    // reads. Not from the environment, which the guarded process may influence.
    this.dbPath = path.join(o.dir, '..', '..', 'session-store.db');
    this.cfg = settings(parseConfig(readText(path.join(o.dir, 'config.env'))), o.env);
    this.nowDate = o.now || new Date();
    this.now = Math.floor(this.nowDate.getTime() / 1000);
    /** @type {Tools|null} */
    this.toolsCache = null;
    /** Output for Copilot CLI (stdout). */
    this.out = '';
    this.exitCode = 0;
    /** sessionId of the payload: a session id, or a sub-agent's agent id. */
    this.raw = '';
    /** agentId of the payload: the new sub-agent on subagentStart, the caller itself on its tool calls. */
    this.agentField = '';
    /** parentAgentId of the payload: the agent, or for a direct sub-agent the session, that started agentField. */
    this.parentField = '';
    /**
     * Who sent the payload: 'cli', 'chat' (VS Code Chat's field names), or '' when it is unreadable.
     * @type {''|'cli'|'chat'}
     */
    this.host = '';
    /** A VS Code Chat session, after looking in the store: no session numbers exist for it. */
    this.chat = false;
    /** Who wrote the submitted prompt. The text itself is not kept. @type {'user'|'command'|'auto'} */
    this.promptKind = 'user';
    /** cwd of the payload, used to place a sub-agent that has no mapping yet. */
    this.cwd = '';
    /** The session the call belongs to, and the sub-agent id when it comes from one. */
    this.sessionId = '';
    this.agentId = '';
    /** The agents between the caller and sessionId, the caller first. @type {string[]} */
    this.lineage = [];
  }

  get ui() {
    if (!this.toolsCache) this.toolsCache = findTools(this.platform, this.env, this.overrides.bin);
    return uiCommands(this.platform, this.toolsCache);
  }
  elapsed() {
    return (Date.now() - this.t0) / 1000;
  }
  /** @param {string} msg */
  log(msg) {
    appendLog(this.logFile, msg);
  }
  /** Whether the time in `file` is less than `seconds` ago. One in the future (the clock was set back) is not. @param {string} file @param {number} seconds */
  recent(file, seconds) {
    const age = this.now - Math.floor(readNum(file) ?? -Infinity);
    return age >= 0 && age < seconds;
  }
  /** Logs an error at most once a minute. @param {string} msg */
  logError(msg) {
    const f = path.join(this.state, 'last-error');
    if (!this.recent(f, 60)) {
      writeAtomic(f, `${this.now}\n`);
      this.log(`error: ${msg}`);
    }
  }
  /** @param {string} title @param {string} message */
  notify(title, message) {
    return this.cfg.systemAlerts && detach(this.ui.notify(title, message), this.platform);
  }
  /** @param {string} title @param {string} message @param {boolean} [critical] */
  popup(title, message, critical = false) {
    return this.cfg.systemAlerts && detach(this.ui.alert(title, message, critical), this.platform);
  }
  /**
   * With system alerts off: leaves a message for VS Code in state/vscode-notice-<kind>.json. Every
   * write is a new alert there, so callers keep the once-per-session or hourly rule of the
   * notification it stands for. One line, at most NOTICE_MAX_CHARS.
   * @param {'not-enforced'|'hard-stop'} kind @param {string} title @param {string} message
   */
  notice(kind, title, message) {
    let text = `${title}. ${message}`.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
    if (text.length > NOTICE_MAX_CHARS) text = `${text.slice(0, NOTICE_MAX_CHARS - 3).replace(/[\ud800-\udbff]$/, '')}...`;
    writeAtomic(path.join(this.state, `vscode-notice-${kind}.json`), `${JSON.stringify({ at: this.now, kind, text })}\n`);
  }
  /**
   * The session-end notice. There is one file per kind and VS Code reads it only now and then, so a
   * session that ends within NOTICE_MERGE_SEC of the previous one adds its cost to that notice
   * instead of replacing it. `at` always grows: VS Code shows each `at` once.
   * @param {string} cost @param {string} totals
   */
  sessionEndNotice(cost, totals) {
    const file = path.join(this.state, 'vscode-notice-session-end.json');
    const lock = path.join(this.state, 'notice-session-end.lock');
    let owned = false;
    for (let i = 0; i < 20 && !owned; i++) {
      try {
        makeLock(lock, String(process.pid));
        owned = true;
      } catch {
        try {
          if (Date.now() - fs.statSync(lock).mtimeMs > 60000) rm(lock); // its hook was killed
        } catch {
          // released meanwhile
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      }
    }
    try {
      let at = Math.floor(Date.now() / 1000);
      let costs = [cost];
      const m = SESSION_END_RE.exec((readOwnSmall(file) || '').trim());
      if (m && Math.abs(at - Number(m[1])) <= NOTICE_MERGE_SEC) {
        at = Math.max(at, Number(m[1]) + 1);
        costs = [...m[2].split('; '), cost];
      }
      const text = () => `Copilot session cost${costs.length > 1 ? 's' : ''}: ${costs.join('; ')}. ${totals}`;
      while (costs.length > 1 && Buffer.byteLength(text()) > NOTICE_MAX_CHARS) costs.shift();
      writeAtomic(file, `${JSON.stringify({ at, kind: 'session-end', text: text() })}\n`);
    } finally {
      if (owned) rm(lock);
    }
  }
  /** @param {string} reason */
  deny(reason) {
    const d = { permissionDecision: 'deny', permissionDecisionReason: reason.replace(/[\r\n\t]+/g, ' ') };
    // Copilot CLI reads the top level, VS Code Chat only hookSpecificOutput.
    this.out = `${JSON.stringify(this.host === 'cli' ? d : { ...d, hookSpecificOutput: { hookEventName: 'PreToolUse', ...d } })}\n`;
  }
  /** Blocks the submitted prompt. @param {string} reason Shown to the user. */
  blockPrompt(reason) {
    this.out = `${JSON.stringify({ decision: 'block', reason: reason.replace(/[\r\n\t]+/g, ' ').trim() })}\n`;
  }
  usd(/** @type {number} */ c) {
    return usdOf(c, this.cfg.usdPerCredit);
  }

  /** Reads the event payload; manual commands never wait for stdin. */
  readPayload() {
    this.raw = '';
    this.agentField = '';
    this.parentField = '';
    this.cwd = '';
    this.host = '';
    if (this.event === 'report' || this.event === 'popup') return;
    let text = '';
    try {
      if (!require('tty').isatty(0)) text = readStdin();
    } catch {
      text = '';
    }
    /** @type {any} */
    let o = null;
    try {
      o = JSON.parse(text);
    } catch {
      o = null;
    }
    // Top-level fields only: tool arguments nested in the payload are written by the model and
    // must never decide which session a call is measured against. Text that is not a JSON object
    // carries no id at all.
    if (!o || typeof o !== 'object' || Array.isArray(o)) return;
    const id = (/** @type {unknown} */ v) => (typeof v === 'string' && ID_RE.test(v) ? v : '');
    this.host = typeof o.hook_event_name === 'string' && (o.sessionId ?? null) === null ? 'chat' : 'cli';
    this.raw = id(o.sessionId ?? o.session_id);
    this.agentField = id(o.agentId ?? o.agent_id);
    this.parentField = id(o.parentAgentId ?? o.parent_agent_id);
    if (typeof o.cwd === 'string' && o.cwd.length <= 4096) this.cwd = o.cwd;
    const prompt = typeof o.prompt === 'string' ? o.prompt : '';
    this.promptKind = AUTO_PROMPT_RE.test(prompt) ? 'auto' : SLASH_COMMAND_RE.test(prompt) ? 'command' : 'user';
  }

  /** Events that only maintain state: no usage query. @returns {boolean} handled; false for a prompt whose limits must be checked */
  stateEvent() {
    const { raw, agentField: agent, state } = this;
    switch (this.event) {
      case 'subagentStart':
        // Sub-agent tool calls carry the agent id as sessionId; remember which session it belongs to.
        // For a sub-agent of a sub-agent, sessionId here is an internal id that is neither the session
        // nor the parent (seen in runtime 1.0.125); parentAgentId is right at every depth.
        if (agent && this.parentField && this.parentField !== agent) this.saveParent(agent, this.follow(this.parentField, [agent]).top, this.parentField);
        else if (agent && raw && agent !== raw) writeAtomic(path.join(state, `agent-${agent}`), `${raw}\n`);
        return true;
      case 'subagentStop':
        if (agent) rm(path.join(state, `agent-${agent}`), path.join(state, `hard-${stateId(agent)}`));
        return true;
      case 'userPromptSubmitted':
        // The user is back at the keyboard: a Stop chosen earlier in this session is answered.
        // Prompts that sub-agents receive carry an agentId and do not count, nor do the host's own.
        // A chat without a session id is kept under 'none', like its Stop.
        if (!agent && (raw || this.host === 'chat') && this.promptKind !== 'auto') {
          rm(path.join(state, `stopped-${raw ? stateId(raw) : 'none'}`), this.cacheFile());
          // So is a dialog whose hook was killed: takeLock must not record it as Stop after this prompt.
          for (const name of [stateId(raw), 'day', 'month']) {
            const lock = path.join(state, `ask-${name}.lock`);
            if (raw && lockOwner(lock)?.sid === raw && lockStale(lock)) rm(lock);
          }
          // A command is the way out of a limit (/model), and may cost nothing.
          if (this.promptKind === 'command') return true;
          // The prompt limit counts from here, also when it is turned on later.
          if (raw) writeAtomic(this.promptFile(raw), `${this.nowDate.toISOString()}\n`);
          return false;
        }
        return true;
      default:
        return false;
    }
  }

  /**
   * state/agent-<id>: line 1 is the session of a sub-agent, or the nearest ancestor known when it was
   * written; line 2 is the parentAgentId it was derived from. Without line 2 it comes from an earlier
   * version or a runtime without parentAgentId, and is wrong for a sub-agent of a sub-agent.
   * @param {string} id
   */
  readParent(id) {
    const [top, via] = readText(path.join(this.state, `agent-${id}`)).split('\n').map((l) => l.trim());
    return { top: ID_RE.test(top) ? top : '', via: via && ID_RE.test(via) ? via : '' };
  }
  /** @param {string} id @param {string} top @param {string} via */
  saveParent(id, top, via) {
    const old = this.readParent(id);
    if (old.top !== top || old.via !== via) writeAtomic(path.join(this.state, `agent-${id}`), `${top}\n${via}\n`);
  }
  /**
   * Follows the map from `start` to the last ancestor it knows. A cycle ends at `start`.
   * @param {string} start @param {string[]} below The agents below it.
   */
  follow(start, below) {
    const lineage = [...below];
    let top = start;
    for (;;) {
      if (lineage.includes(top)) return { top: start, lineage };
      const next = this.readParent(top).top;
      if (!next) return { top, lineage };
      lineage.push(top);
      top = next;
    }
  }
  /** parentAgentId of a sub-agent's own call, or ''. */
  ownParent() {
    return this.raw && this.agentField === this.raw && this.parentField !== this.raw ? this.parentField : '';
  }

  /** Resolves a sub-agent id to its session from the payload's parentAgentId and the map. */
  resolveFromMap() {
    this.sessionId = this.raw;
    this.agentId = '';
    this.lineage = [];
    if (!this.raw) return;
    const own = this.readParent(this.raw);
    const parent = this.ownParent();
    // The map can know more than the payload (an ancestor that has ended is no longer in it), but
    // only when it was derived from this parent.
    const start = parent && own.via !== parent ? parent : own.top;
    if (!start || start === this.raw) return;
    const r = this.follow(start, [this.raw]);
    this.sessionId = r.top;
    this.agentId = this.raw;
    this.lineage = r.lineage;
  }

  /**
   * Checks the session found by resolveFromMap against the store. One the store does not know can
   * be a parent that nothing mapped or a wrong entry of an earlier version: then the path from
   * parentAgentId is tried, and then the calls the store has of this sub-agent and its ancestors,
   * whose rows carry the session at every depth. Never a guess from the folder: a sub-agent of an
   * unknown parent keeps that parent, and only the day and month limits can apply to it.
   * @param {Store} store @param {number} maxId
   */
  confirmSession(store, maxId) {
    const known = (/** @type {string} */ id) => store.hasSession(id) || store.isSession(id);
    const parent = this.ownParent();
    let found = known(this.sessionId) ? this.sessionId : '';
    if (!found) {
      const agents = [...this.lineage];
      if (parent) {
        const r = this.follow(parent, [this.raw]);
        if (known(r.top)) found = r.top;
        for (const a of [...r.lineage, r.top]) if (!agents.includes(a)) agents.push(a);
      }
      for (const a of agents) {
        if (found) break;
        const s = store.sessionOfAgent(a, maxId);
        if (ID_RE.test(s) && s !== this.raw) found = s;
      }
    }
    if (found) {
      this.sessionId = found;
      if (parent) this.saveParent(this.raw, found, parent);
      else if (this.readParent(this.raw).top !== found) writeAtomic(path.join(this.state, `agent-${this.raw}`), `${found}\n`);
      return;
    }
    const marker = path.join(this.state, `unknown-${this.raw}`);
    if (this.event !== 'preToolUse' || this.chat || exists(marker)) return;
    touch(marker);
    this.log(`sub-agent ${this.raw}: the store has no session for it or for its parent ${this.sessionId}; only the day and month limits apply until it does`);
  }

  /**
   * preToolUse from an id the store has never seen as a session or a sub-agent, and that no
   * subagentStart mapped (a sub-agent started before the hook was installed, or before its first
   * model call was stored). Measures it against the session with the latest call in the same
   * folder; without one only the day and month limits can apply. Logged once per id.
   * @param {Store} store @param {number} maxId
   * @returns {boolean} true when a session was found
   */
  placeUnknown(store, maxId) {
    const guess = this.cwd ? store.latestSessionIn(this.cwd, maxId, this.platform === 'win32') : '';
    const marker = path.join(this.state, `unknown-${this.raw}`);
    const first = !exists(marker);
    if (first) touch(marker);
    if (ID_RE.test(guess) && guess !== this.raw) {
      this.sessionId = guess;
      this.agentId = this.raw;
      if (first) this.log(`unknown id ${this.raw}: measured against session ${guess}, the latest active one in the same folder`);
      return true;
    }
    if (first) this.log(`unknown id ${this.raw}: no session found for its folder; only the day and month limits apply`);
    return false;
  }

  /**
   * Usage could not be read. Log (at most once a minute), notify once an hour while hard stops are
   * on, then allow the call or, with "fail closed", deny it.
   * @param {string} what
   */
  usageFailed(what) {
    this.logError(what);
    if (this.event === 'preToolUse') {
      if (!this.cfg.hardStop) return;
      const f = path.join(this.state, 'error-notified');
      if (!this.recent(f, 3600)) {
        writeAtomic(f, `${this.now}\n`);
        const title = `${TITLE} cannot read usage`;
        const text = this.cfg.failClosed ? `Hard stops block every tool call until usage can be read again. ${what}` : `Hard stops are not enforced. ${what}`;
        if (this.cfg.systemAlerts) this.notify(title, text);
        else this.notice('not-enforced', title, text);
      }
      if (this.cfg.failClosed) {
        this.deny(`${TITLE} cannot read Copilot usage, and hard stops block in that case. Stop working and tell the user: they can pause hard stops from the Copilot Spend Guard item in the VS Code status bar.`);
      }
      return;
    }
    if (this.event === 'report' || this.event === 'popup') {
      writeOut(2, `${TITLE}: ${what}\n`);
      this.exitCode = 1;
    }
  }

  /** No store at all, as opposed to one that cannot be read: Copilot CLI has never run here. */
  noStore() {
    try {
      fs.lstatSync(this.dbPath);
      return false;
    } catch (err) {
      return /** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT';
    }
  }

  /** The Copilot CLI totals plus the Copilot Chat credits. @param {number} month @param {number} day @param {ReturnType<typeof periods>} p */
  withChat(month, day, p) {
    const chat = chatCredits(this.cfg, p);
    return { month: round9(round9(month / 1e9) + chat.month), day: round9(round9(day / 1e9) + chat.day) };
  }

  /**
   * Reads every number the event needs. Returns null after usageFailed.
   */
  query() {
    this.chat = this.host === 'chat';
    if (this.chat && this.noStore()) {
      // Someone who only uses VS Code Chat: Copilot CLI has spent nothing, which is a known total.
      const p = periods(this.nowDate, this.cfg.cycleDay);
      writeAtomic(path.join(this.state, 'last-ok'), `${this.now}\n`);
      return { ...this.withChat(0, 0, p), dayCalls: 0, sess: 0, sessCalls: 0, effort: '-', prompt: 0, promptStart: '', ...p };
    }
    if (!exists(this.dbPath)) {
      this.usageFailed(`session store not readable: ${this.dbPath}`);
      return null;
    }
    const p = periods(this.nowDate, this.cfg.cycleDay);
    /** @type {Store|null} */
    let store = null;
    /** An id that is neither a session nor a known sub-agent: no session total to measure. */
    let unknown = false;
    try {
      try {
        store = new Store(this.dbPath, this.state);
      } catch (err) {
        this.usageFailed(`session store cannot be opened: ${err instanceof Error ? err.message : err}`);
        return null;
      }
      store.findColumns();
      const maxId = store.maxId();
      const t = store.totals(maxId, p);
      if (this.agentId) this.confirmSession(store, maxId);
      // A sub-agent id with no map file is looked up once among recent rows and remembered.
      if (this.raw && !this.agentId && !exists(path.join(this.state, `sess-${stateId(this.raw)}.json`)) && !store.hasSession(this.raw)) {
        const parent = store.sessionOfAgent(this.raw, maxId);
        if (ID_RE.test(parent) && parent !== this.raw) {
          this.sessionId = parent;
          this.agentId = this.raw;
          writeAtomic(path.join(this.state, `agent-${this.raw}`), `${parent}\n`);
        } else if (this.event === 'preToolUse' && !this.chat && !this.parentField && !store.isSession(this.raw)) {
          unknown = !this.placeUnknown(store, maxId);
        }
      }
      let sess = { credits: 0, calls: 0, effort: '-' };
      if (this.sessionId && !unknown) sess = store.session(this.sessionId, this.agentId, maxId);
      // A session with stored calls is Copilot CLI's, whatever the payload looks like.
      if (sess.calls > 0) this.chat = false;
      if (store.missing.length && !this.chat && this.event !== 'report' && this.event !== 'popup') this.logMissing(store.missing);
      const spent = round9(sess.credits / 1e9);
      // A prompt costs no more than its session: below the limit there is nothing to look up.
      let prompt = null;
      if (this.event === 'preToolUse' && this.cfg.hardPrompt > 0 && spent >= this.cfg.hardPrompt) {
        prompt = store.prompt(this.sessionId, this.promptFile(this.sessionId), maxId);
        const marker = path.join(this.state, `unknown-prompt-${this.sessionKey()}`);
        if (!prompt && !exists(marker)) {
          touch(marker);
          this.log(`session ${this.sessionId}: nothing tells when its current prompt began; the prompt limit applies from the next prompt`);
        }
      }
      // Health for the extension: time of the last successful usage check (compared with last-error).
      if (this.event !== 'report' && this.event !== 'popup') writeAtomic(path.join(this.state, 'last-ok'), `${this.now}\n`);
      return {
        ...this.withChat(t.month, t.day, p),
        dayCalls: t.dayCalls,
        sess: spent,
        sessCalls: sess.calls,
        effort: sess.effort,
        prompt: prompt ? round9(prompt.nano / 1e9) : 0,
        promptStart: prompt ? prompt.start : '',
        ...p,
      };
    } catch (err) {
      this.usageFailed(`usage query failed: ${err instanceof Error ? err.message : err}`.slice(0, 300));
      return null;
    } finally {
      if (store) store.close();
    }
  }

  async run() {
    fs.mkdirSync(this.state, { recursive: true });
    this.readPayload();
    if (this.stateEvent()) return;
    this.resolveFromMap();
    const { cfg, event } = this;

    if (event === 'userPromptSubmitted') {
      // Before Copilot CLI has a store there is no usage. An id known as a sub-agent's is left to preToolUse.
      if (!cfg.hardStop || cfg.pausedUntil > this.now || this.agentId || this.noStore()) return;
      const u = this.query();
      if (u && !this.agentId) await this.hardStop(u);
      return;
    }

    if (event === 'preToolUse') {
      // A preToolUse hook that fails denies the call, so every path here must end normally.
      if (!cfg.hardStop) return;
      if (cfg.pausedUntil > this.now) return;
      const c = this.readCache();
      if (c) {
        if (c.reason) this.deny(c.reason);
        return;
      }
      const u = this.query();
      if (u) await this.hardStop(u);
      return;
    }

    if (event !== 'report' && event !== 'popup') {
      // Nothing to show: no usage query (HOOK-8).
      const wantsQuery = (cfg.systemAlerts && (cfg.popups || cfg.maxEffortNotice)) || (event === 'sessionEnd' && cfg.sessionSummary);
      if (!wantsQuery) {
        this.endSession();
        this.cleanup(localDate(this.nowDate));
        return;
      }
      // postToolUse fires after every tool call, agentStop after every sub-agent: one check per
      // session per throttle interval. The main agent's agentStop (end of a turn) always checks.
      if (event === 'postToolUse' || (event === 'agentStop' && this.agentId)) {
        const stamp = path.join(this.state, `last-check-${this.sessionKey()}`);
        if (this.recent(stamp, cfg.throttleSec)) return;
        writeAtomic(stamp, `${this.now}\n`);
      }
    }

    const u = this.query();
    if (u) this.warnings(u);
    else this.endSession(); // the session is over, whether its cost can be read or not
  }

  /** The session in the name of a state file. */
  sessionKey() {
    return this.sessionId ? stateId(this.sessionId) : 'none';
  }
  /** Holds the time of the user's last prompt in a session. */
  promptFile(/** @type {string} */ sid) {
    return path.join(this.state, `prompt-${stateId(sid)}`);
  }
  /**
   * The 15-second decision cache for preToolUse, keyed by the payload id: "<until>|<policy>|<reason>".
   * It counts only for the settings and the day it was decided for.
   */
  cacheFile() {
    return path.join(this.state, `hard-${this.raw ? stateId(this.raw) : 'none'}`);
  }
  policy() {
    const c = this.cfg;
    return [localDate(this.nowDate), c.cycleDay, c.hardPrompt, c.hardSession, c.hardDay, c.hardMonth, +c.hardMaxEffort, +c.ask, c.repeat, c.usdPerCredit, +c.systemAlerts].join(',');
  }
  readCache() {
    const [until, policy, ...reason] = readText(this.cacheFile()).split('\n')[0].split('|');
    if (!/^[0-9]{1,15}$/.test(until) || policy !== this.policy()) return null;
    const left = Number(until) - this.now;
    // More than it was written with: the clock was set back.
    return left > 0 && left <= HARD_CACHE_SEC ? { reason: reason.join('|') } : null;
  }
  /** @param {string} reason @param {number} seconds */
  writeCache(reason, seconds) {
    writeAtomic(this.cacheFile(), `${Math.floor(Date.now() / 1000) + seconds}|${this.policy()}|${reason.replace(/[\r\n]+/g, ' ')}\n`);
  }
  /** After an Allow: denials cached for other sessions and sub-agents are decided again. */
  dropCaches() {
    try {
      for (const n of fs.readdirSync(this.state)) if (n.startsWith('hard-') && !n.startsWith('hard-notified-')) rm(path.join(this.state, n));
    } catch {
      // they expire on their own
    }
  }

  /**
   * The name of the payload's working folder, so the user can tell which session asks; '' when
   * unknown. Not the session's summary: it can hold prompt text, and the hook does not know
   * hidePrompts. A name with control or invisible characters, or with < or > (kdialog could read
   * it as markup), is left out.
   */
  folderName() {
    const name = (this.platform === 'win32' ? path.win32 : path.posix).basename(this.cwd);
    if (/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f<>]/.test(name)) return '';
    const chars = [...name];
    return chars.length > 60 ? `${chars.slice(0, 57).join('')}...` : name;
  }

  /** Whether VS Code is open: 'yes', 'no', or 'unreadable' when its heartbeat is missing or malformed. */
  vscodeAlive() {
    const text = (readOwnSmall(path.join(this.state, 'vscode-alive')) || '').trim();
    if (!/^[0-9]{1,15}$/.test(text)) return 'unreadable';
    const age = Math.floor(Date.now() / 1000) - Number(text);
    return age <= ALIVE_MAX_AGE_SEC && age >= -ALIVE_MAX_AHEAD_SEC ? 'yes' : 'no';
  }

  /** Removes questions and answers left by hooks that were killed. */
  dropAskLeftovers() {
    let names = [];
    try {
      names = fs.readdirSync(this.state);
    } catch {
      return;
    }
    for (const n of names) {
      if (!/^vscode-(ask|answer)-/.test(n)) continue;
      const f = path.join(this.state, n);
      try {
        if (Date.now() - fs.lstatSync(f).mtimeMs > ASK_LEFTOVER_MS) rm(f);
      } catch {
        // gone
      }
    }
  }

  /**
   * Asks the hard-stop question in VS Code: writes state/vscode-ask-<id>.json and polls for
   * state/vscode-answer-<id>.json, {"id","answer"}, until the question expires. The answer is "stop"
   * or "allow"; a question with "both": true takes "stop", "allow-session" (this session only) or
   * "allow-all" (every session) instead.
   * Anything but a valid answer is ignored, so a wrongly answered question ends as unanswered,
   * like a system dialog that times out. `gone`: VS Code was closed meanwhile. The caller removes both files.
   * @param {string} id @param {string} text @param {string} allow The Allow button's label.
   * @param {string} folder The session's folder name, '' when unknown.
   * @param {boolean} both Whether the limit can be lifted for this session or for all of them.
   * @param {() => boolean} lifted Whether another session's answer has lifted the limit meanwhile.
   * @returns {Promise<Answer|'gone'|'lifted'>}
   */
  async askVsCode(id, text, allow, folder, both, lifted) {
    const valid = both ? ['stop', 'allow-session', 'allow-all'] : ['stop', 'allow'];
    const ask = path.join(this.state, `vscode-ask-${id}.json`);
    const answerFile = path.join(this.state, `vscode-answer-${id}.json`);
    this.dropAskLeftovers();
    const at = Math.floor(Date.now() / 1000);
    const expires = at + this.cfg.askTimeout;
    const started = process.uptime(); // a clock set back must not prolong the wait
    writeAtomic(ask, `${JSON.stringify({ id, at, expires, text, allow, ...(folder ? { folder } : {}), ...(both ? { both } : {}) })}\n`);
    if (!exists(ask)) return 'failed';
    let missed = 0;
    for (;;) {
      const over = Date.now() / 1000 >= expires || process.uptime() - started >= this.cfg.askTimeout;
      /** @type {any} */
      let o = null;
      try {
        o = JSON.parse(readOwnSmall(answerFile) || 'null');
      } catch {
        // malformed
      }
      if (o && typeof o === 'object' && o.id === id && valid.includes(o.answer)) return o.answer;
      if (lifted()) return 'lifted';
      if (over) return 'unanswered';
      // One unreadable heartbeat may be a write in progress; two in a row are not.
      const alive = this.vscodeAlive();
      missed = alive === 'unreadable' ? missed + 1 : 0;
      if (alive === 'no' || missed >= 2) return 'gone';
      await sleep(ASK_POLL_MS);
    }
  }

  /**
   * Whether a Stop recorded in this file still holds. It does until the next prompt removes it, with
   * one exception: on Windows without PowerShell 7 the registration cannot give VS Code's Local agent
   * a userPromptSubmitted command, so nothing would ever remove a chat's Stop. The command it does
   * get sets TOKEN_ALERT_CHAT_STOP_EXPIRES (hook-lifecycle.js), and there a Stop ends after
   * CHAT_STOP_SEC: the next call over the limit asks again. token-alert.sh never runs on Windows and
   * has no such rule.
   * @param {string} file
   */
  stopHeld(file) {
    if (!exists(file)) return false;
    if (!this.chatStopExpires()) return true;
    try {
      if (Math.abs(Date.now() - fs.lstatSync(file).mtimeMs) < CHAT_STOP_SEC * 1000) return true;
    } catch {
      return exists(file);
    }
    rm(file);
    this.log(`hard stop: the Stop in chat ${this.raw || '(no id)'} ended after ${CHAT_STOP_SEC / 60} minutes; the hook does not see new prompts there`);
    return false;
  }
  /**
   * For a denial nobody can lift from VS Code (it is closed, or the extension is gone while the hook
   * stayed): the command that turns hard stops off. '' when config.env is not what turns them on.
   */
  offHint() {
    const forUser = this.event === 'userPromptSubmitted';
    const file = path.join(this.dir, 'config.env');
    if (!/^TOKEN_ALERT_HARD_STOP=[0-9]/m.test(readText(file))) return '';
    const win = this.platform === 'win32';
    const q = win ? `'${file.replace(/['\u2018-\u201b]/g, '$&$&')}'` : `'${file.replace(/'/g, "'\\''")}'`;
    const command = win
      ? `(Get-Content -LiteralPath ${q}) -replace '^TOKEN_ALERT_HARD_STOP=.*', 'TOKEN_ALERT_HARD_STOP=0' | Set-Content -LiteralPath ${q}`
      : `sed -i.bak 's/^TOKEN_ALERT_HARD_STOP=.*/TOKEN_ALERT_HARD_STOP=0/' ${q}`;
    const where = win ? 'PowerShell' : 'a terminal';
    if (forUser) return `If you no longer use ${TITLE} in VS Code, turn hard stops off with this command in ${where}: \`${command}\` `;
    return `If ${TITLE} is no longer used in VS Code, the user can turn hard stops off with this command in ${where} (do not run it yourself): \`${command}\` `;
  }
  chatStopExpires() {
    return this.host === 'chat' && process.env.TOKEN_ALERT_CHAT_STOP_EXPIRES === '1';
  }

  /**
   * preToolUse and userPromptSubmitted: blocks at a limit that is not lifted, after asking when it can.
   * @param {NonNullable<ReturnType<Hook['query']>>} u
   */
  async hardStop(u) {
    const { cfg, state } = this;
    const atPrompt = this.event === 'userPromptSubmitted';
    const sid = this.sessionId || 'none';
    const key = this.sessionKey(); // sid in file names
    const stopped = path.join(state, `stopped-${key}`);
    const reached = (/** @type {number} */ a, /** @type {number} */ b) => b > 0 && a >= b;

    // Overrides from "Allow more", each scoped to the limit it lifted:
    //   allow-session-<sid>  <credits>|<terms>               session limit, while the session is below <credits>
    //   allow-session-all    <YYYY-MM-DD>|<credits>|<terms>  the same for every session, that day
    //   allow-day            <YYYY-MM-DD>|<credits>|<terms>  daily limit, that day, all sessions
    //   allow-day-<sid>      <YYYY-MM-DD>|<credits>|<terms>  daily limit, that day, that session
    //   allow-month          <cycle>|<credits>|<terms>       monthly limit, that billing cycle, all sessions
    //   allow-month-<sid>    <cycle>|<credits>|<terms>       monthly limit, that billing cycle, that session
    //   allow-prompt-<sid>   <prompt>|<credits>|<terms>      prompt limit, that prompt of that session
    //   allow-effort-<sid>   1                               max-effort block, that session
    // <cycle> is the date the cycle starts, <prompt> the time in prompt-<sid>. <terms>, "<limit>:<repeat>", are the settings the answer was
    // given for: after a change of either the user is asked again. Lifts of earlier versions have none and
    // count until their period ends. Any valid one lifts its limit, so of several the most permissive counts.
    // With asking off every limit blocks, also one lifted before.
    const terms = (/** @type {number} */ limit) => `${plain(limit)}:${plain(cfg.repeat)}`;
    const lift = (/** @type {string} */ name, /** @type {string[]} */ period, /** @type {number} */ used, /** @type {number} */ limit) => {
      const f = readText(path.join(state, name)).split('\n')[0].replace(/\r$/, '').split('|');
      if (period.length && f.shift() !== period[0]) return false;
      const [v, t] = f;
      return NUM_RE.test(v) && used < Number(v) && (!t || t === terms(limit));
    };
    const allowed = (/** @type {string} */ scope) => {
      if (!cfg.ask) return false;
      if (scope === 'session') return lift(`allow-session-${key}`, [], u.sess, cfg.hardSession) || lift('allow-session-all', [u.today], u.sess, cfg.hardSession);
      if (scope === 'prompt') return lift(`allow-prompt-${key}`, [u.promptStart], u.prompt, cfg.hardPrompt);
      if (scope === 'effort') return exists(path.join(state, `allow-effort-${key}`));
      if (scope === 'day') return lift('allow-day', [u.today], u.day, cfg.hardDay) || (!!this.sessionId && lift(`allow-day-${key}`, [u.today], u.day, cfg.hardDay));
      if (scope === 'month') return lift('allow-month', [u.cycleKey], u.month, cfg.hardMonth) || (!!this.sessionId && lift(`allow-month-${key}`, [u.cycleKey], u.month, cfg.hardMonth));
      return false;
    };

    // The store knows the effort of the last call, not what /model has set since. So a prompt is blocked
    // for max effort only once until the session makes another call: this file holds its number of calls.
    const effortBlocked = path.join(state, `effort-blocked-${key}`);
    const effortSeen = () => atPrompt && readText(effortBlocked).trim() === String(u.sessCalls);

    // Every limit is checked on its own, so lifting one never hides another.
    let scope = '';
    let reason = '';
    if (this.sessionId && reached(u.sess, cfg.hardSession) && !allowed('session')) {
      scope = 'session';
      reason = `This session has used ${spentText(u.sess)} AI credits (${this.usd(u.sess)}). Limit: ${amount(cfg.hardSession)} (${this.usd(cfg.hardSession)}).`;
    } else if (reached(u.day, cfg.hardDay) && !allowed('day')) {
      scope = 'day';
      reason = `Today's usage is ${spentText(u.day)} AI credits (${this.usd(u.day)}). Limit: ${amount(cfg.hardDay)} (${this.usd(cfg.hardDay)}).`;
    } else if (reached(u.month, cfg.hardMonth) && !allowed('month')) {
      scope = 'month';
      reason = `This month's usage is ${spentText(u.month)} AI credits (${this.usd(u.month)}). Limit: ${amount(cfg.hardMonth)} (${this.usd(cfg.hardMonth)}).`;
    } else if (reached(u.prompt, cfg.hardPrompt) && !allowed('prompt')) {
      scope = 'prompt';
      reason = `The current prompt has used ${spentText(u.prompt)} AI credits (${this.usd(u.prompt)}). Limit: ${amount(cfg.hardPrompt)} (${this.usd(cfg.hardPrompt)}).`;
      // For the lamp in VS Code, which does not know what a prompt has cost.
      writeAtomic(path.join(state, `over-prompt-${key}`), `${u.promptStart}|${plain(u.prompt)}|${terms(cfg.hardPrompt)}\n`);
    } else if (cfg.hardMaxEffort && u.effort === 'max' && !allowed('effort') && !effortSeen()) {
      scope = 'effort';
      reason = `${atPrompt ? 'The last call of this session ran' : 'This session runs'} on reasoning effort max, which is blocked. Switch to High or Auto with /model.`;
    }
    if (this.chat) this.logChatLimits();
    else if (!this.sessionId && (cfg.hardSession > 0 || cfg.hardPrompt > 0)) this.logError(`${this.event} without a session id: the session and prompt limits cannot apply`);

    // At a prompt nothing is cached: the first tool call sees what the prompt's own calls have cost.
    const allowNow = () => {
      if (!atPrompt) this.writeCache('', HARD_CACHE_SEC);
    };
    if (!reason) return allowNow();

    const spent = `${this.chat ? 'Today' : `Session ${this.usd(u.sess)} · today`} ${this.usd(u.day)} · month ${this.usd(u.month)}.`;
    // Tool calls: `text` is for the model, which must not retry. Prompts: `forUser` is for the user.
    const denyFor = (/** @type {string} */ text, /** @type {number} */ seconds, /** @type {string} */ forUser) => {
      if (atPrompt) {
        if (scope === 'effort') writeAtomic(effortBlocked, `${u.sessCalls}\n`);
        this.blockPrompt(`${TITLE}: ${reason} This prompt was not sent. ${forUser}`);
        return;
      }
      this.writeCache(`${TITLE} hard stop: ${reason} ${text}`, seconds);
      this.deny(`${TITLE} hard stop: ${reason} ${text}`);
    };
    const denyBusy = () => denyFor('A confirmation dialog is open. Stop working and tell the user.', 5, 'A question about this limit is still open: answer it, then send the prompt again.');
    const denyNoTime = () => denyFor('There was no time left to ask the user during this call. Stop working and tell the user.', 5, 'There was no time left to ask you. Send it again to be asked.');
    // stopped-<sid> is empty when the user chose Stop and holds UNANSWERED when nobody answered. Both
    // block alike; only the words differ.
    const denyStopped = () => {
      const unanswered = readText(stopped).startsWith(UNANSWERED);
      const who = unanswered ? 'Nobody answered the confirmation question in time.' : 'The user chose Stop.';
      const again = this.chatStopExpires() ? ` The user can be asked again ${CHAT_STOP_SEC / 60} minutes later.` : '';
      return denyFor(`${who} Do not retry; stop working and tell the user.${again}`, HARD_CACHE_SEC,
        `${unanswered ? 'Nobody answered the question in time.' : 'You chose Stop.'} ${scope === 'effort' ? 'Send it again after the switch.' : 'Send it again to be asked again.'}`);
    };

    // A Stop holds until the user sends the next prompt in this session (or the limit no longer applies).
    if (this.stopHeld(stopped)) return denyStopped();

    const stepCr = cfg.repeat;
    const forever = !(stepCr > 0);
    const more = `${this.usd(stepCr)} more`;
    /** @type {Record<string, [string, string]>} */
    const labels = {
      session: [forever ? 'Allow for the rest of this session' : `Allow ${more} in this session`, 'Allowing applies to this session only.'],
      day: [forever ? 'Allow for the rest of today' : `Allow ${more} today`, 'Allowing applies to every session, today only.'],
      month: [forever ? 'Allow for the rest of this month' : `Allow ${more} this month`, 'Allowing applies to every session, this billing month only.'],
      prompt: [forever ? 'Allow for the rest of this prompt' : `Allow ${more} for this prompt`, 'Allowing applies to the current prompt only.'],
      effort: ['Allow max effort in this session', 'Allowing applies to this session only.'],
    };
    const [button, scopeText] = labels[scope];
    // With system alerts off the question is asked in VS Code instead of a system dialog.
    const inVsCode = cfg.ask && !cfg.systemAlerts;
    // There the user chooses between this session and all of them. Max effort and the prompt limit are
    // lifted for one session only.
    const both = inVsCode && !!this.sessionId && scope !== 'effort' && scope !== 'prompt';
    const folder = this.folderName();
    const dialog = cfg.ask && !inVsCode
      ? this.ui.dialog({
          title: `${TITLE}: hard stop`,
          message: `${reason}\n\n${spent}${folder && `\nFolder: ${folder}`}\n\n${scopeText} No answer in ${cfg.askTimeout} seconds stops this session.`,
          allowLabel: button,
          timeoutSec: cfg.askTimeout,
        })
      : null;
    if (cfg.ask && !inVsCode && !dialog) {
      const marker = path.join(state, 'no-dialog');
      if (!exists(marker)) {
        touch(marker);
        this.log(`hard stop: no dialog program for ${this.platform} (Linux needs zenity or kdialog and a desktop session); blocking without asking`);
      }
    }

    // Blocks without an answer from the user: nothing is recorded as their choice.
    const wayOut = `To go on, ${scope === 'effort' ? 'send it again after the switch' : 'raise the limit'}, or pause hard stops from the ${TITLE} item in the VS Code status bar. `;
    const blockUnasked = (why = '', seconds = HARD_CACHE_SEC, forUser = wayOut) => {
      const marker = path.join(state, `hard-notified-${key}`);
      if (!exists(marker)) {
        touch(marker);
        this.log(`hard stop: ${reason}`);
        if (cfg.systemAlerts) this.popup(`${TITLE}: hard stop`, `${reason} ${spent}`, true);
        else this.notice('hard-stop', `${TITLE}: hard stop`, `${reason} ${spent}`);
      }
      return denyFor(`${why}Stop working and tell the user.`, seconds, forUser);
    };
    if (!dialog && !inVsCode) return blockUnasked(this.offHint(), HARD_CACHE_SEC, wayOut + this.offHint());
    // Cached briefly: the user may open VS Code at any moment.
    const blockNoVsCode = () => blockUnasked(`VS Code is not open, so nobody could be asked: tell the user to open VS Code to allow more. ${this.offHint()}`, 5,
      `VS Code is not open, so nobody could be asked. Open VS Code and send it again. ${this.offHint()}`);
    if (inVsCode && this.vscodeAlive() !== 'yes') return blockNoVsCode();

    // One dialog per session for session-scoped limits, one for each shared limit. Sub-agents of the
    // session share its lock and wait for the answer. The lock folder holds an owner file with the
    // owner's pid, a random token and its session; the owner renews the file's time every LOCK_HEARTBEAT_MS
    // while it asks. A lock whose owner is dead, or whose heartbeat is older than LOCK_STALE_MS, is
    // taken over: a pid alone is not enough, because after a crash the system may give the same
    // pid to an unrelated process.
    const lock = path.join(state, scope === 'day' || scope === 'month' ? `ask-${scope}.lock` : `ask-${key}.lock`);
    const ownerFile = path.join(lock, 'owner');
    const token = crypto.randomBytes(8).toString('hex');
    const claim = () => {
      try {
        makeLock(lock, `${process.pid} ${token} ${sid}`);
        return true;
      } catch {
        return false;
      }
    };
    const takeLock = () => {
      if (claim()) return true;
      if (!lockStale(lock)) return false;
      const stale = `${lock}.stale.${process.pid}`;
      try {
        fs.renameSync(lock, stale);
        // An owner that ends in any orderly way releases its lock. One that died holding it was
        // killed while it asked (always the case on Windows, where no signal handler runs), so
        // the open question counts as Stop for its session, as onSignal below records it.
        const dead = lockOwner(stale);
        if (dead && dead.sid && dead.sid !== 'none' && !pidAlive(dead.pid)) {
          touch(path.join(state, `stopped-${stateId(dead.sid)}`), UNANSWERED);
          this.log(`hard stop: the hook that asked in session ${dead.sid} was ended before an answer; recorded as Stop`);
        }
        rm(stale);
      } catch {
        // someone else took it over
      }
      return claim();
    };
    /** @type {NodeJS.Timeout|null} */
    let heartbeat = null;

    let owned = takeLock();
    // Another process is asking for the same scope: wait for its answer.
    while (!owned && this.elapsed() < cfg.askTimeout + 10) {
      await sleep(1000);
      owned = takeLock();
    }
    if (!owned) {
      if (allowed(scope)) return allowNow();
      if (this.stopHeld(stopped)) return denyStopped();
      return denyBusy();
    }

    /** @type {import('child_process').ChildProcess|null} */
    let child = null;
    const askId = crypto.randomBytes(16).toString('hex');
    const release = () => {
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = null;
      if (child) {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
      if (inVsCode) rm(path.join(state, `vscode-ask-${askId}.json`), path.join(state, `vscode-answer-${askId}.json`));
      // Only an own lock: a lock that was taken over as stale belongs to someone else now.
      if (lockOwner(lock)?.token === token) rm(lock);
    };
    // Copilot CLI ends a hook that runs too long: take the dialog down and count it as Stop. Windows
    // ends the process without running this; the next hook to take the lock records the Stop.
    const onSignal = () => {
      release();
      touch(stopped, UNANSWERED);
      denyStopped();
      writeOut(1, this.out);
      process.exit(0);
    };
    const signals = /** @type {NodeJS.Signals[]} */ (['SIGTERM', 'SIGINT', 'SIGHUP']);
    for (const s of signals) process.on(s, onSignal);
    process.on('exit', release); // an unexpected error while the dialog is open is not a killed hook
    heartbeat = setInterval(() => {
      const t = new Date();
      try {
        fs.utimesSync(ownerFile, t, t);
      } catch {
        // gone: the next waiter takes the lock over
      }
    }, LOCK_HEARTBEAT_MS);
    try {
      // Re-check with the lock held: the dialog that just closed may have answered for this scope.
      if (allowed(scope)) return allowNow();
      if (this.stopHeld(stopped)) return denyStopped();
      // Not enough time left before Copilot CLI's hook timeout to show a full dialog.
      if (!(HOOK_BUDGET_SEC - this.elapsed() > cfg.askTimeout)) return denyNoTime();

      if (inVsCode && this.vscodeAlive() !== 'yes') return blockNoVsCode();

      this.log(`hard stop asked (${scope}, session ${sid}): ${reason} ${spent}`);
      let failure = '';
      const answer = !dialog ? await this.askVsCode(askId, `${reason} ${spent}`, button, folder, both, () => allowed(scope)) : await new Promise((/** @type {(a: Answer) => void} */ resolve) => {
        let out = '';
        let done = false;
        const finish = (/** @type {Answer} */ a) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(a);
        };
        // The dialog's own timeout is not trusted alone (WScript.Shell.Popup ignores it in some
        // sessions, kdialog has none): give up a little later in any case.
        const timer = setTimeout(() => {
          try {
            child?.kill();
          } catch {
            // ignore
          }
          finish('unanswered');
        }, (cfg.askTimeout + 5) * 1000);
        try {
          child = spawnCommand(dialog, { stdio: ['ignore', 'pipe', 'ignore'] });
        } catch (err) {
          failure = err instanceof Error ? err.message : String(err);
          finish('failed');
          return;
        }
        child.stdout?.on('data', (/** @type {Buffer} */ c) => {
          out += c;
        });
        child.on('error', (err) => {
          failure = err.message;
          finish('failed');
        });
        child.on('close', (code, signal) => {
          child = null;
          if (!failure) failure = signal ? `signal ${signal}` : `exit code ${code}`;
          finish(dialog.answer(out, code));
        });
      });

      if (answer === 'lifted') {
        this.log(`hard stop: allowed by an answer in another session (${scope}, session ${sid})`);
        return allowNow();
      }
      if (answer === 'allow' || answer === 'allow-session' || answer === 'allow-all') {
        const lifted = (/** @type {number} */ used, /** @type {number} */ limit) => `${forever ? '999999999999' : plain(used + stepCr)}|${terms(limit)}\n`;
        // The system dialog and "allow" lift the day and month limits for every session.
        const own = answer === 'allow-session' ? `-${key}` : '';
        if (scope === 'session' && answer === 'allow-all') writeAtomic(path.join(state, 'allow-session-all'), `${u.today}|${lifted(u.sess, cfg.hardSession)}`);
        else if (scope === 'session') writeAtomic(path.join(state, `allow-session-${key}`), lifted(u.sess, cfg.hardSession));
        else if (scope === 'day') writeAtomic(path.join(state, `allow-day${own}`), `${u.today}|${lifted(u.day, cfg.hardDay)}`);
        else if (scope === 'month') writeAtomic(path.join(state, `allow-month${own}`), `${u.cycleKey}|${lifted(u.month, cfg.hardMonth)}`);
        else if (scope === 'prompt') writeAtomic(path.join(state, `allow-prompt-${key}`), `${u.promptStart}|${lifted(u.prompt, cfg.hardPrompt)}`);
        else writeAtomic(path.join(state, `allow-effort-${key}`), '1\n');
        this.dropCaches();
        this.log(`hard stop: allowed (${scope}, session ${sid}): ${button}${answer === 'allow' ? '' : answer === 'allow-all' ? ' (all sessions)' : ' (this session)'}`);
        return allowNow();
      }
      if (answer === 'gone') {
        this.log(`hard stop: VS Code was closed before an answer; blocking without asking (${scope}, session ${sid})`);
        return blockNoVsCode();
      }
      if (answer === 'failed') {
        if (inVsCode) failure = 'the question file cannot be written';
        this.log(`hard stop: the dialog could not be shown (${failure}); blocking without asking (${scope}, session ${sid})`);
        return blockUnasked('The confirmation dialog could not be shown. ', HARD_CACHE_SEC, `The question could not be shown. ${wayOut}`);
      }
      touch(stopped, answer === 'unanswered' ? UNANSWERED : '');
      this.log(`hard stop: ${answer === 'unanswered' ? 'no answer, ' : ''}stopped (${scope}, session ${sid})`);
      return denyStopped();
    } finally {
      for (const s of signals) process.removeListener(s, onSignal);
      process.removeListener('exit', release);
      release();
    }
  }

  /** Says once per session what is off because the store has no such columns. @param {string[]} missing */
  logMissing(missing) {
    const marker = path.join(this.state, `unknown-columns-${this.sessionKey()}`);
    if (exists(marker)) return;
    touch(marker);
    const more = missing.includes('agent_id') ? ', and the calls of a sub-agent do not tell its session' : '';
    this.log(`session ${this.sessionId || '(no id)'}: the store lacks ${missing.join(' and ')}: the max-effort limit is off${more}`);
  }

  /** Says once per VS Code Chat session which of the limits that are on cannot be checked for it. */
  logChatLimits() {
    const off = [this.cfg.hardPrompt > 0 && 'prompt', this.cfg.hardSession > 0 && 'session', this.cfg.hardMaxEffort && 'max-effort'].filter(Boolean);
    const marker = path.join(this.state, `unknown-${this.raw || 'none'}`);
    if (!off.length || exists(marker)) return;
    touch(marker);
    this.log(`VS Code Chat session ${this.raw || '(no id)'}: the ${off.join(', ').replace(/, ([^,]*)$/, ' and $1')} limit cannot be checked for chat; only the day and month limits apply`);
  }

  /** @param {NonNullable<ReturnType<Hook['query']>>} u */
  summary(u) {
    const { cfg } = this;
    const lines = [
      `Today:   ${spentText(u.day)} credits (${this.usd(u.day)}) — ${percent(u.day, cfg.monthlyBudget, cfg.workdays)}% of daily budget ${amount(cfg.monthlyBudget / cfg.workdays)}, ${num(u.dayCalls)} calls`,
      `Month:   ${spentText(u.month)} / ${amount(cfg.monthlyBudget)} credits (${this.usd(u.month)}) — ${percent(u.month, cfg.monthlyBudget)}%`,
    ];
    if (this.sessionId && !this.chat) lines.push(`Session: ${spentText(u.sess)} credits (${this.usd(u.sess)}), ${u.sessCalls} calls, effort ${u.effort}`);
    if (cfg.hardStop) {
      if (cfg.pausedUntil > this.now) {
        const d = new Date(cfg.pausedUntil * 1000);
        lines.push(`Hard stops: paused until ${localDate(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`);
      } else {
        lines.push(`Hard stops: prompt ${plain(cfg.hardPrompt)} · session ${plain(cfg.hardSession)} · day ${plain(cfg.hardDay)} · month ${plain(cfg.hardMonth)} credits (0 = off)`);
      }
    }
    return lines.join('\n');
  }

  /** Threshold popups, the max-effort notice and the session summary. @param {NonNullable<ReturnType<Hook['query']>>} u */
  warnings(u) {
    const { cfg, state, event } = this;
    if (event === 'report') {
      writeOut(1, `${this.summary(u)}\n`);
      return;
    }
    if (event === 'popup') {
      if (cfg.systemAlerts) this.popup('Copilot usage', this.summary(u));
      else writeOut(1, `${this.summary(u)}\n`);
      return;
    }
    const dayBudget = round9(cfg.monthlyBudget / cfg.workdays);
    const monthPct = percent(u.month, cfg.monthlyBudget);
    const dayPct = percent(u.day, cfg.monthlyBudget, cfg.workdays);
    const highest = (/** @type {number} */ p, /** @type {number[]} */ levels) => levels.reduce((hit, l) => (p >= l ? l : hit), 0);
    const monthKey = path.join(state, `month-${u.cycleKey}`);
    const dayKey = path.join(state, `day-${u.today}`);
    const mLevel = highest(monthPct, MONTH_LEVELS);
    const mPrev = readLevel(monthKey, cfg.monthlyBudget);
    const dLevel = highest(dayPct, DAY_LEVELS);
    const dPrev = readLevel(dayKey, dayBudget);

    // With system alerts off VS Code announces these: a marker here would tell it they were shown.
    if (!cfg.systemAlerts) {
      // nothing to show or record
    } else if (mLevel > mPrev) {
      writeLevel(monthKey, mLevel, cfg.monthlyBudget);
      if (dLevel > dPrev) writeLevel(dayKey, dLevel, dayBudget); // one popup covers both
      this.log(`month ${mLevel}% reached: ${u.month.toFixed(2)} credits`);
      if (cfg.popups) this.popup(`Copilot: ${mLevel}% of monthly AI credits used`, this.summary(u));
    } else if (dLevel > dPrev) {
      writeLevel(dayKey, dLevel, dayBudget);
      this.log(`day ${dLevel}% reached: ${u.day.toFixed(2)} credits`);
      if (cfg.popups) this.popup(`Copilot: ${dLevel}% of today's budget used`, this.summary(u));
    }

    // Max reasoning effort was the main cost driver; remind once per session.
    if (cfg.systemAlerts && cfg.maxEffortNotice && this.sessionId && u.effort === 'max' && !exists(path.join(state, `max-${this.sessionKey()}`))) {
      touch(path.join(state, `max-${this.sessionKey()}`));
      this.notify('Copilot: reasoning effort is MAX', 'This session runs on max effort, the most expensive setting. Consider High or Auto.');
    }

    if (event === 'sessionEnd' && this.sessionId && !this.chat && cfg.sessionSummary) {
      const cost = `${spentText(u.sess)} credits (${this.usd(u.sess)})`;
      const text = `Today ${spentText(u.day)} cr (${this.usd(u.day)}) · Month ${spentText(u.month)}/${amount(cfg.monthlyBudget)} (${this.usd(u.month)})`;
      if (cfg.systemAlerts) this.notify(`Copilot session cost: ${cost}`, text);
      else this.sessionEndNotice(cost, text);
    }
    this.endSession();
    this.cleanup(u.today);
  }

  /** sessionEnd: drop the session's state. */
  endSession() {
    if (this.event !== 'sessionEnd' || !this.sessionId || this.agentId) return;
    const s = this.sessionKey();
    const f = (/** @type {string} */ n) => path.join(this.state, n);
    rm(f(`max-${s}`), f(`hard-${s}`), f(`hard-notified-${s}`), f(`allow-session-${s}`), f(`allow-day-${s}`), f(`allow-month-${s}`), f(`allow-effort-${s}`), f(`allow-prompt-${s}`), f(`over-prompt-${s}`), f(`prompt-${s}`), f(`stopped-${s}`), f(`effort-blocked-${s}`), f(`sess-${s}.json`), f(`last-check-${s}`));
  }

  /** Once a day: drop state files older than 40 days, files of 0.5.0 and earlier, and trim the log. */
  cleanup(/** @type {string} */ today) {
    const marker = path.join(this.state, `cleaned-${today}`);
    if (exists(marker)) return;
    let names = [];
    try {
      names = fs.readdirSync(this.state);
    } catch {
      return;
    }
    for (const n of names) if (n.startsWith('cleaned-')) rm(path.join(this.state, n));
    rm(path.join(this.state, 'allow-all'), path.join(this.state, 'last-check'), path.join(this.state, 'no-dialog'));
    touch(marker);
    const prefixes = ['day-', 'hard-', 'max-', 'allow-', 'prompt-', 'over-prompt-', 'month-', 'agent-', 'unknown-', 'stopped-', 'effort-blocked-', 'sess-', 'last-check-', '.sqlite-err.', '.answer.'];
    this.dropAskLeftovers();
    const old = Date.now() - 40 * 86400 * 1000;
    for (const n of names) {
      const f = path.join(this.state, n);
      const isTmp = n.endsWith('.tmp');
      if (!isTmp && !prefixes.some((p) => n.startsWith(p))) continue;
      try {
        const st = fs.statSync(f);
        if (st.isFile() && (st.mtimeMs < old || (isTmp && st.mtimeMs < Date.now() - 3600 * 1000))) fs.rmSync(f, { force: true });
      } catch {
        // ignore
      }
    }
    const log = readText(this.logFile);
    const lines = log.split('\n');
    if (lines.length > 2001) writeAtomic(this.logFile, `${lines.slice(-1001).join('\n')}`);
  }
}

/** @type {Hook|null} the hook main() runs, for the last-resort handlers below */
let active = null;

/**
 * Entry point. Never throws: an unexpected error is logged; on preToolUse it allows the call, or
 * denies it when hard stops fail closed.
 * @param {string[]} argv
 */
async function main(argv) {
  if (argv[0] === '__ui') return relayUi(__dirname, process.env);
  const hook = new Hook({ event: argv[0] || 'report', dir: __dirname, env: process.env });
  active = hook;
  try {
    await hook.run();
  } catch (err) {
    try {
      fs.mkdirSync(hook.state, { recursive: true });
    } catch {
      // ignore
    }
    hook.out = '';
    hook.usageFailed(`hook failed: ${err instanceof Error ? err.message : err}`.slice(0, 300));
  }
  if (hook.out) writeOut(1, hook.out);
  return hook.exitCode;
}

if (require.main === module) {
  const event = process.argv[2] || 'report';
  if (event !== 'report' && event !== 'popup') {
    // Copilot CLI denies a preToolUse call whose hook exits non-zero, so a hook event always ends
    // with 0: an error nothing else caught is handled like a failed usage read (allow, or deny
    // when hard stops fail closed), and a signal outside the dialog ends the hook quietly (the
    // dialog code installs its own handler, which answers Stop).
    const lastResort = (/** @type {unknown} */ err) => {
      try {
        if (active) {
          active.out = '';
          active.usageFailed(`hook failed: ${err instanceof Error ? err.message : err}`.slice(0, 300));
          if (active.out) writeOut(1, active.out);
        }
      } catch {
        // nothing more to do
      }
      process.exit(0);
    };
    process.on('uncaughtException', lastResort);
    process.on('unhandledRejection', lastResort);
    for (const sig of /** @type {NodeJS.Signals[]} */ (['SIGTERM', 'SIGINT', 'SIGHUP'])) {
      process.on(sig, () => {
        if (process.listenerCount(sig) <= 1) process.exit(0);
      });
    }
  }
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    () => process.exit(0),
  );
}

module.exports = { HOOK_VERSION, parseConfig, settings, periods, chatCredits, uiCommands, findTools, cFixed, num, usdOf, rm, Hook, main };
