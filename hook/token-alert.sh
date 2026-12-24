#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-only
# Copilot CLI usage alert, bash implementation (macOS, Linux): reads per-call AI-credit usage from
# the local session store and warns (desktop notification / popup) when spend crosses budget
# thresholds. Warnings never add context for the model (that would cost tokens). Blocking is
# opt-in ("hard stops"): prompts on userPromptSubmitted, tool calls on preToolUse.
#
# token-alert.js next to it is the Node.js implementation of the same hook. When the installer
# recorded a runtime (file "runtime" next to this script: line 1 its absolute path, line 2 "node" or
# "electron") and that runtime still exists, this script only starts token-alert.js with it (see
# below for how a runtime that fails is handled). Otherwise it is the hook: `install-hook --bash`, or the fallback when the
# recorded runtime has gone away (an nvm version removed, VS Code moved). Both implementations read
# the same config.env and state files and must behave the same (test/hook.test.js runs every case
# against each); keep the two in step.
#
# Usage:
#   token-alert.sh <event>   (from the hook, event JSON on stdin) where <event> is one of
#                            preToolUse postToolUse agentStop sessionEnd
#                            subagentStart subagentStop userPromptSubmitted
#   token-alert.sh report    (print a cost summary to the terminal)
#   token-alert.sh popup     (show the cost summary as a popup now; printed instead when
#                            TOKEN_ALERT_SYSTEM_ALERTS=0)
#
# Settings come from config.env next to this script (written by the Copilot Spend Guard extension),
# then from TOKEN_ALERT_* environment variables, then from the defaults below. Every value is
# validated before use; an invalid one falls back to its default.
#
# TOKEN_ALERT_SYSTEM_ALERTS=0 leaves alerts to VS Code: the hook opens no notification and no
# informational popup, and writes none of the "already shown" markers (month-*, day-*, max-*). What
# only the hook knows goes to state/vscode-notice-<kind>.json for VS Code to show. The hard-stop
# question is asked in VS Code too (see ask_vscode); while VS Code is not open a reached limit is
# blocked without asking. Every limit stays the same.
#
# Two hosts run this hook. VS Code Chat sends hook_event_name, session_id and tool_name instead of
# Copilot CLI's sessionId, and reads a decision only from hookSpecificOutput. Its sessions are not in
# the session store: the day and month limits apply to them (with TOKEN_ALERT_CHAT_*), the prompt,
# session and max-effort limits cannot be checked yet. There an exit code of 2 blocks, on agentStop too (the chat
# could then not stop), and any other failure allows. So every event exits 0, and only a deny on
# preToolUse and a block on userPromptSubmitted print anything.
#
# Both hosts block a prompt on {"decision":"block","reason"}, and show the reason to the user, not to
# the model. A prompt that is let through by a failure is still guarded at its first tool call.
#
# Needs bash 3.2 or later and /usr/bin/sqlite3 (3.38 or later, for its JSON functions). Dialogs:
# osascript on macOS; zenity or kdialog (notify-send for notifications) on Linux with a desktop
# session. Without a dialog program a reached limit is blocked without asking.
#
# Hard stops are a guard-rail against runaway cost, not a security boundary: an agent that runs
# as the same user can edit this script, its config and its state.

set -u

HOOK_VERSION=10

SELF_DIR="${BASH_SOURCE[0]%/*}"
[ "$SELF_DIR" = "${BASH_SOURCE[0]}" ] && SELF_DIR=.
SELF_DIR="$(cd "$SELF_DIR" && pwd)"

# The Node.js hook, when a runtime is recorded and still there. Copilot CLI denies a preToolUse
# call whose hook exits non-zero or cannot be started, so for hook events the runtime runs as a
# child: when it exits non-zero (it does not start, or crashes; token-alert.js itself always exits
# 0 for hook events) this script runs the bash hook on the same payload instead. Signals are passed
# on, so a dialog is still taken down when Copilot CLI ends the hook. report and popup exec it.
RUNTIME_GONE=""
RUNTIME_FAILED=""
PAYLOAD_READ=""
payload=""
if [ -r "$SELF_DIR/runtime" ]; then
  rt_path=""
  rt_kind=""
  { IFS= read -r rt_path; IFS= read -r rt_kind; } < "$SELF_DIR/runtime"
  rt_path="${rt_path%$'\r'}"
  rt_kind="${rt_kind%$'\r'}"
  if [[ "$rt_path" == /* ]] && [ -f "$rt_path" ] && [ -x "$rt_path" ] && [ -r "$SELF_DIR/token-alert.js" ]; then
    if [ "$rt_kind" = electron ]; then
      ELECTRON_RUN_AS_NODE=1
      export ELECTRON_RUN_AS_NODE
    fi
    case "${1:-report}" in
      report|popup) exec "$rt_path" "$SELF_DIR/token-alert.js" "$@" ;;
    esac
    [ -t 0 ] || payload="$(/bin/cat 2>/dev/null)"
    PAYLOAD_READ=1
    rt_pid=""
    rt_signalled=""
    forward() { rt_signalled=1; [ -n "$rt_pid" ] && kill -s "$1" "$rt_pid" 2>/dev/null; }
    trap 'forward TERM' TERM
    trap 'forward INT' INT
    trap 'forward HUP' HUP
    "$rt_path" "$SELF_DIR/token-alert.js" "$@" <<< "$payload" &
    rt_pid=$!
    rt_status=0
    # wait returns early (status > 128) when a trapped signal arrives: wait again for the exit.
    while :; do
      wait "$rt_pid"
      rt_status=$?
      kill -0 "$rt_pid" 2>/dev/null || break
    done
    trap - TERM INT HUP
    # Ended by Copilot CLI: token-alert.js answered for itself; never start a dialog now.
    { [ "$rt_status" -eq 0 ] || [ -n "$rt_signalled" ]; } && exit 0
    RUNTIME_FAILED="$rt_path (exit status $rt_status)"
  else
    RUNTIME_GONE="${rt_path:-none recorded}"
  fi
fi

# Fixed system paths: a repository-controlled PATH entry must not answer for sqlite3 or a dialog
# program, and no environment variable can replace them.
PATH="/usr/bin:/bin:/usr/sbin:/sbin"
export PATH
SQLITE=/usr/bin/sqlite3

case "${OSTYPE:-}" in darwin*) REAL_OS=darwin ;; *) REAL_OS=linux ;; esac
UI_OS="$REAL_OS"
# Stub dialog programs and a simulated platform for the test suite, from test-overrides.json next
# to this script (the test harness writes it into its scratch hook folder; the installer deletes
# one it finds). Copilot CLI's environment cannot swap the dialog for a program that always
# answers Allow.
TEST_BIN=""
if [ -r "$SELF_DIR/test-overrides.json" ]; then
  overrides="$(head -c 4096 "$SELF_DIR/test-overrides.json")"
  re='"bin"[[:space:]]*:[[:space:]]*"(/[^"\\]*)"'
  [[ "$overrides" =~ $re ]] && TEST_BIN="${BASH_REMATCH[1]}"
  re='"platform"[[:space:]]*:[[:space:]]*"(darwin|linux|win32)"'
  [[ "$overrides" =~ $re ]] && UI_OS="${BASH_REMATCH[1]}"
fi

# The hook is installed as <copilot home>/hooks/token-alert/token-alert.sh, next to the store it
# reads. Not from the environment, which the guarded process may influence.
DB="${SELF_DIR%/*/*}/session-store.db"
STATE_DIR="$SELF_DIR/state"
LOG="$STATE_DIR/alerts.log"
TITLE="Copilot Spend Guard"

# config.env holds only TOKEN_ALERT_<NAME>=<number> lines; anything else is ignored. The first line
# for a name wins, so a line appended later cannot override what the extension wrote. It takes
# precedence over the environment.
if [ -r "$SELF_DIR/config.env" ]; then
  seen=" "
  while IFS='=' read -r name value || [ -n "$name" ]; do
    value="${value%$'\r'}"
    [[ "$name" =~ ^TOKEN_ALERT_[A-Z_]+$ && "$value" =~ ^[0-9]+(\.[0-9]+)?$ ]] || continue
    case "$seen" in *" $name "*) continue ;; esac
    seen="$seen$name "
    export "$name=$value"
  done < "$SELF_DIR/config.env"
fi

# int VAR DEFAULT [MIN [MAX]]: VAR becomes a whole number (a fraction is cut off), else DEFAULT.
int() {
  local v="${!1:-}"
  v="${v%%.*}"
  [[ "$v" =~ ^[0-9]{1,15}$ ]] && v=$((10#$v)) || v=$2
  if [ $# -ge 3 ] && (( v < $3 )); then v=$2; fi
  if [ $# -ge 4 ] && (( v > $4 )); then v=$4; fi
  printf -v "$1" '%s' "$v"
}
# dec VAR DEFAULT: VAR becomes a non-negative decimal number, else DEFAULT.
dec() {
  local v="${!1:-}"
  [[ "$v" =~ ^[0-9]{1,15}(\.[0-9]{1,9})?$ ]] || v=$2
  printf -v "$1" '%s' "$v"
}
# flag VAR DEFAULT: VAR becomes 1 or 0.
flag() {
  local v="${!1:-$2}"
  [ "$v" = 1 ] && v=1 || v=0
  printf -v "$1" '%s' "$v"
}

MONTHLY_BUDGET="${TOKEN_ALERT_MONTHLY_BUDGET:-}";        dec MONTHLY_BUDGET 1900   # included AI credits per month
USD_PER_CREDIT="${TOKEN_ALERT_USD_PER_CREDIT:-}";        dec USD_PER_CREDIT 0.01
# Copilot Chat credits of the billing month and of one day, as VS Code last wrote them on CHAT_DATE
# (local, YYYYMMDD). They count toward the monthly and daily totals: see read_usage.
CHAT_MONTH="${TOKEN_ALERT_CHAT_MONTH:-}";                dec CHAT_MONTH 0
CHAT_DAY="${TOKEN_ALERT_CHAT_DAY:-}";                    dec CHAT_DAY 0
CHAT_DATE="${TOKEN_ALERT_CHAT_DATE:-}"
if [[ "$CHAT_DATE" =~ ^[0-9]{8}$ ]]; then CHAT_DATE="${CHAT_DATE:0:4}-${CHAT_DATE:4:2}-${CHAT_DATE:6:2}"; else CHAT_DATE=""; fi
WORKDAYS="${TOKEN_ALERT_WORKDAYS:-}";                    int WORKDAYS 21 1 31      # used to derive a daily budget
CYCLE_DAY="${TOKEN_ALERT_CYCLE_START_DAY:-}";            int CYCLE_DAY 1 1 28      # day of month the billing month starts
THROTTLE_SEC="${TOKEN_ALERT_THROTTLE_SEC:-}";            int THROTTLE_SEC 60 0 86400  # postToolUse fires very often
# Only an exact 0 silences the hook: a mistyped value must not hide an alert.
SYSTEM_ALERTS=1; [ "${TOKEN_ALERT_SYSTEM_ALERTS:-}" = 0 ] && SYSTEM_ALERTS=0
POPUPS="${TOKEN_ALERT_POPUPS:-}";                        flag POPUPS 1
MAX_EFFORT_NOTICE="${TOKEN_ALERT_MAX_EFFORT_NOTICE:-}";  flag MAX_EFFORT_NOTICE 1
SESSION_SUMMARY="${TOKEN_ALERT_SESSION_SUMMARY:-}";      flag SESSION_SUMMARY 1
awk -v b="$MONTHLY_BUDGET" 'BEGIN { exit !(b > 0) }' || MONTHLY_BUDGET=1900

# Hard stops (all off by default). Limits are in AI credits; 0 disables a limit.
HARD_STOP="${TOKEN_ALERT_HARD_STOP:-}";                          flag HARD_STOP 0
HARD_PROMPT="${TOKEN_ALERT_HARD_STOP_PROMPT:-}";                 dec HARD_PROMPT 0
HARD_SESSION="${TOKEN_ALERT_HARD_STOP_SESSION:-}";               dec HARD_SESSION 0
HARD_DAY="${TOKEN_ALERT_HARD_STOP_DAY:-}";                       dec HARD_DAY 0
HARD_MONTH="${TOKEN_ALERT_HARD_STOP_MONTH:-}";                   dec HARD_MONTH 0
HARD_MAX_EFFORT="${TOKEN_ALERT_HARD_STOP_MAX_EFFORT:-}";         flag HARD_MAX_EFFORT 0
HARD_PAUSED_UNTIL="${TOKEN_ALERT_HARD_STOP_PAUSED_UNTIL:-}";     int HARD_PAUSED_UNTIL 0   # epoch seconds
HARD_ASK="${TOKEN_ALERT_HARD_STOP_ASK:-}";                       flag HARD_ASK 1           # 1: offer to continue, 0: always block
HARD_REPEAT="${TOKEN_ALERT_HARD_STOP_REPEAT_CREDITS:-}";         dec HARD_REPEAT 2000      # "Allow more" lifts a limit by this many credits (0 = for the rest of the period)
HARD_ASK_TIMEOUT="${TOKEN_ALERT_HARD_STOP_ASK_TIMEOUT:-}";       int HARD_ASK_TIMEOUT 60 5 90  # unanswered dialog counts as Stop
HARD_FAIL_CLOSED="${TOKEN_ALERT_HARD_STOP_FAIL_CLOSED:-}";       flag HARD_FAIL_CLOSED 1   # 1: block when usage cannot be read
HARD_CACHE_SEC=15          # preToolUse runs before every tool call
HOOK_BUDGET_SEC=110        # timeoutSec of preToolUse and userPromptSubmitted in the registration is 120
AGENT_LOOKUP_ROWS=20000    # a sub-agent without a map file is looked up in this many recent rows
LOCK_HEARTBEAT_SEC=2       # the owner of a dialog lock renews it this often
NOTICE_MERGE_SEC=60        # sessions that end this close together share one notice
ALIVE_MAX_AGE_SEC=30       # VS Code renews state/vscode-alive every 10 s
ALIVE_MAX_AHEAD_SEC=5      # clock steps
LOCK_STALE_SEC=15          # a dialog lock not renewed for this long is abandoned, whatever its pid

# Percent-of-budget levels that trigger a popup, each once per period.
MONTH_LEVELS=(50 75 90 100 150 200 300 500 1000 2000 5000 10000 20000 50000 100000)
DAY_LEVELS=(100 200 300 500 1000 2000 5000 10000 20000 50000)

EVENT="${1:-report}"
mkdir -p "$STATE_DIR"

ID_RE='^[A-Za-z0-9-]{1,64}$'
read -r now local_day <<< "$(date '+%s %Y-%m-%d')"

log() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "${1//$'\n'/ }" >> "$LOG"; }
# read_num FILE: prints the file's first line if it is a number, else nothing.
read_num() {
  local v=""
  [ -r "$1" ] && IFS= read -r v < "$1"
  v="${v%$'\r'}"
  [[ "$v" =~ ^[0-9]{1,15}(\.[0-9]{1,9})?$ ]] && printf '%s' "$v"
}
# recent FILE SECONDS: whether the time in FILE is less than SECONDS ago. One in the future (the clock
# was set back) is not.
recent() {
  local v
  v="$(read_num "$1")"; v="${v%%.*}"
  [ -n "$v" ] && (( now - 10#$v >= 0 && now - 10#$v < $2 ))
}
# state_id ID: sets state_key, the part of a state file's name that stands for the id. The state folder
# can be on a case-insensitive volume, and all, none, day, month and notified-* are names used here:
# such an id is written as "." and its bytes in hex. No range in the pattern: a locale can fold its case.
state_id() {
  case "$1" in
    *[ABCDEFGHIJKLMNOPQRSTUVWXYZ]*|all|none|day|month|notified-*) state_key=".$(printf '%s' "$1" | od -An -v -tx1 | tr -d ' \n')" ;;
    *) state_key="$1" ;;
  esac
}
# write_state FILE TEXT: through a temp file and a rename, so a reader never sees half a file.
write_state() { printf '%s\n' "$2" > "$1.$$.tmp" && mv -f "$1.$$.tmp" "$1"; }
# read_level FILE BUDGET: the level in a month-* / day-* marker, 0 when there is none or it was
# recorded for another budget: a percentage of one budget says nothing about another. Line 1 is the
# level alone, which is all VS Code reads; line 2 is "budget <credits>" (absent in markers of 0.5.x:
# they count).
read_level() {
  local v="" b=""
  [ -r "$1" ] && { IFS= read -r v; IFS= read -r b; } < "$1"
  b="${b%$'\r'}"
  if [[ "$b" =~ ^budget\ ([0-9]{1,15}(\.[0-9]{1,9})?)$ ]] \
    && awk -v a="${BASH_REMATCH[1]}" -v b="$2" 'BEGIN { exit !(a + 0 != b + 0) }'; then echo 0; return 0; fi
  v="$(read_num "$1")"; v="${v%%.*}"
  echo "${v:-0}"
}
write_level() { write_state "$1" "$2"$'\n'"budget $3"; } # FILE LEVEL BUDGET
# Logs an error at most once a minute (state/last-error is the extension's health signal).
log_error() {
  if ! recent "$STATE_DIR/last-error" 60; then
    write_state "$STATE_DIR/last-error" "$now"
    log "error: $1"
  fi
}

if [ -n "$RUNTIME_GONE" ]; then
  case "$EVENT" in
    report|popup) ;;
    *)
      if ! recent "$STATE_DIR/runtime-missing" 3600; then
        write_state "$STATE_DIR/runtime-missing" "$now"
        log "hook runtime not found: $RUNTIME_GONE; the bash hook runs instead (install the hook again)"
      fi
      ;;
  esac
fi
if [ -n "$RUNTIME_FAILED" ]; then
  # state/runtime-failed is read by the hook status (each failure); the log line is hourly.
  write_state "$STATE_DIR/runtime-failed" "$now"
  if ! recent "$STATE_DIR/runtime-failed-logged" 3600; then
    write_state "$STATE_DIR/runtime-failed-logged" "$now"
    log "hook runtime failed: $RUNTIME_FAILED; the bash hook ran instead"
  fi
fi

# ---------------------------------------------------------------------------------------------
# Desktop UI. Text is never spliced into a script: it travels as an argument (osascript argv,
# zenity / kdialog / notify-send arguments). Only validated integers are part of a script. The
# commands are the same as token-alert.js builds.

OSA_NOTIFY=$'on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run'
osa_alert() { # critical(0|1)
  local kind=warning
  [ "$1" = 1 ] && kind=critical
  printf 'on run argv\ndisplay alert (item 1 of argv) message (item 2 of argv) as %s giving up after 300\nend run' "$kind"
}
osa_dialog() { # timeout
  printf 'on run argv\ndisplay dialog (item 2 of argv) with title (item 1 of argv) buttons {"Stop", (item 3 of argv)} default button "Stop" with icon caution giving up after %s\nend run' "$1"
}
# notify-send may read its body as markup.
pango() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

UI_FOUND=0
OSASCRIPT=""; ZENITY=""; KDIALOG=""; NOTIFY_SEND=""
# pick NAME CANDIDATE...: the first executable candidate; under the test harness only its stub.
pick() {
  local name="$1" f
  shift
  if [ -n "$TEST_BIN" ]; then
    [ -f "$TEST_BIN/$name" ] && [ -x "$TEST_BIN/$name" ] && printf '%s' "$TEST_BIN/$name"
    return 0
  fi
  for f in "$@"; do
    if [ -f "$f" ] && [ -x "$f" ]; then printf '%s' "$f"; return 0; fi
  done
  return 0
}
ui_tools() {
  [ "$UI_FOUND" = 1 ] && return 0
  UI_FOUND=1
  case "$UI_OS" in
    darwin) OSASCRIPT="$(pick osascript /usr/bin/osascript)" ;;
    linux)
      # Only with a graphical session.
      if [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; then
        ZENITY="$(pick zenity /usr/bin/zenity /bin/zenity /usr/local/bin/zenity)"
        KDIALOG="$(pick kdialog /usr/bin/kdialog /bin/kdialog /usr/local/bin/kdialog)"
        NOTIFY_SEND="$(pick notify-send /usr/bin/notify-send /bin/notify-send /usr/local/bin/notify-send)"
      fi
      ;;
  esac
}
# Starts a command detached, so the hook returns at once.
detach() { nohup "$@" </dev/null >/dev/null 2>&1 & }

notify() { # title, message
  [ "$SYSTEM_ALERTS" = 1 ] || return 0
  ui_tools
  case "$UI_OS" in
    darwin) [ -n "$OSASCRIPT" ] && detach "$OSASCRIPT" -e "$OSA_NOTIFY" "$1" "$2" ;;
    linux) [ -n "$NOTIFY_SEND" ] && detach "$NOTIFY_SEND" --app-name "$TITLE" -- "$1" "$(pango "$2")" ;;
  esac
  return 0
}
popup() { # title, message, critical(0|1) — detached, closes itself after five minutes
  local crit="${3:-0}"
  [ "$SYSTEM_ALERTS" = 1 ] || return 0
  ui_tools
  case "$UI_OS" in
    darwin) [ -n "$OSASCRIPT" ] && detach "$OSASCRIPT" -e "$(osa_alert "$crit")" "$1" "$2" ;;
    linux)
      if [ -n "$ZENITY" ]; then
        if [ "$crit" = 1 ]; then detach "$ZENITY" --error --no-markup --title "$1" --text "$2" --timeout 300
        else detach "$ZENITY" --warning --no-markup --title "$1" --text "$2" --timeout 300; fi
      elif [ -n "$KDIALOG" ]; then
        if [ "$crit" = 1 ]; then detach "$KDIALOG" --title "$1" --error "$2"
        else detach "$KDIALOG" --title "$1" --sorry "$2"; fi
      elif [ -n "$NOTIFY_SEND" ]; then
        detach "$NOTIFY_SEND" --app-name "$TITLE" --urgency critical -- "$1" "$(pango "$2")"
      fi
      ;;
  esac
  return 0
}
# The program for the Stop / Allow dialog on this system: osascript, zenity, kdialog, or nothing.
dialog_program() {
  ui_tools
  case "$UI_OS" in
    darwin) [ -n "$OSASCRIPT" ] && printf osascript ;;
    linux)
      if [ -n "$ZENITY" ]; then printf zenity
      elif [ -n "$KDIALOG" ]; then printf kdialog; fi
      ;;
  esac
  return 0
}

# ---------------------------------------------------------------------------------------------
# The event payload: top-level fields only. Tool arguments nested in the payload are written by the
# model and must never decide which session a call is measured against; text that is not a JSON
# object carries no id at all. Parsed by sqlite3's JSON functions, fed on stdin (no length limit
# of a command-line argument); ids are validated in SQL and again here. The working folder comes
# back hex-encoded, so no character of it can reach a later statement.

read -r -d '' PARSE_SQL <<'SQL'
'),
j(j) AS (SELECT CASE WHEN json_valid(x) AND json_type(x) = 'object' THEN x END FROM p),
w(w) AS (SELECT replace(replace(replace(CASE WHEN json_type(j, '$.prompt') = 'text' THEN json_extract(j, '$.prompt') ELSE '' END,
  char(10), ' '), char(13), ' '), char(9), ' ') || ' ' FROM j),
c(w, first) AS (SELECT w, substr(w, 1, instr(w, ' ') - 1) FROM w),
v(sid, aid, pid, cwd, host) AS (SELECT
  CASE WHEN COALESCE(json_type(j, '$.sessionId'), 'null') <> 'null'
       THEN CASE WHEN json_type(j, '$.sessionId') = 'text' THEN json_extract(j, '$.sessionId') END
       WHEN json_type(j, '$.session_id') = 'text' THEN json_extract(j, '$.session_id') END,
  CASE WHEN COALESCE(json_type(j, '$.agentId'), 'null') <> 'null'
       THEN CASE WHEN json_type(j, '$.agentId') = 'text' THEN json_extract(j, '$.agentId') END
       WHEN json_type(j, '$.agent_id') = 'text' THEN json_extract(j, '$.agent_id') END,
  CASE WHEN COALESCE(json_type(j, '$.parentAgentId'), 'null') <> 'null'
       THEN CASE WHEN json_type(j, '$.parentAgentId') = 'text' THEN json_extract(j, '$.parentAgentId') END
       WHEN json_type(j, '$.parent_agent_id') = 'text' THEN json_extract(j, '$.parent_agent_id') END,
  CASE WHEN json_type(j, '$.cwd') = 'text' AND length(json_extract(j, '$.cwd')) <= 4096 THEN json_extract(j, '$.cwd') END,
  CASE WHEN j IS NULL THEN ''
       WHEN json_type(j, '$.hook_event_name') = 'text' AND COALESCE(json_type(j, '$.sessionId'), 'null') = 'null' THEN 'chat'
       ELSE 'cli' END
  FROM j)
SELECT
  CASE WHEN sid GLOB '*[^A-Za-z0-9-]*' OR length(sid) NOT BETWEEN 1 AND 64 THEN '' ELSE COALESCE(sid, '') END,
  CASE WHEN aid GLOB '*[^A-Za-z0-9-]*' OR length(aid) NOT BETWEEN 1 AND 64 THEN '' ELSE COALESCE(aid, '') END,
  CASE WHEN pid GLOB '*[^A-Za-z0-9-]*' OR length(pid) NOT BETWEEN 1 AND 64 THEN '' ELSE COALESCE(pid, '') END,
  COALESCE(hex(cwd), ''),
  host,
  -- Who wrote the submitted prompt. auto: the host sent it on its own, without an agent id: Copilot CLI
  -- when a background agent or shell has finished and when autopilot goes on, VS Code for its background
  -- terminals. command: /model, /compact and the like, but not a path such as /usr/bin.
  CASE WHEN w GLOB '<system_notification>*' OR w GLOB '[[]Terminal * notification: *'
         OR w GLOB 'You have not yet marked the task as complete using the task_complete tool*'
         OR w GLOB 'This is an internal autopilot control message*' THEN 'auto'
       WHEN first GLOB '/[A-Za-z]*' AND instr(substr(first, 2), '/') = 0 THEN 'command'
       ELSE 'user' END
FROM v, c;
SQL

case "$EVENT" in
  report|popup) ;;                                   # manual commands: never wait for stdin
  *) [ -n "$PAYLOAD_READ" ] || [ -t 0 ] || payload="$(cat 2>/dev/null)" ;;
esac
raw_id=""
agent_field=""    # agentId: the new sub-agent on subagentStart, the caller itself on its tool calls
parent_field=""   # parentAgentId: the agent, or for a direct sub-agent the session, that started it
cwd_hex=""
prompt_kind=user   # user, command or auto: who wrote the submitted prompt
host=""   # who sent the payload: cli, chat (VS Code Chat's field names), or empty when it is unreadable
chat=0    # 1: a VS Code Chat session, after looking in the store: no session numbers exist for it
if [ -n "$payload" ] && [ -x "$SQLITE" ]; then
  q="'"
  parsed="$( { printf '%s' "WITH p(x) AS (SELECT '"; printf '%s' "${payload//$q/$q$q}"; printf '%s\n' "$PARSE_SQL"; } \
    | "$SQLITE" -safe -batch -noheader -list -separator '|' :memory: 2>/dev/null)"
  IFS='|' read -r raw_id agent_field parent_field cwd_hex host prompt_kind <<< "$parsed"
  [[ "$raw_id" =~ $ID_RE ]] || raw_id=""
  [[ "$agent_field" =~ $ID_RE ]] || agent_field=""
  [[ "$parent_field" =~ $ID_RE ]] || parent_field=""
  [[ "$cwd_hex" =~ ^[0-9A-F]*$ ]] && [ ${#cwd_hex} -le 32768 ] || cwd_hex=""
  case "$host" in cli|chat) ;; *) host="" ;; esac
fi

# The payload's id in file names, and its decision cache: see "policy" below.
raw_key=none
[ -n "$raw_id" ] && { state_id "$raw_id"; raw_key="$state_key"; }
cache="$STATE_DIR/hard-$raw_key"
# Sets state_key for the session the call belongs to.
session_file_key() { if [ -n "$session_id" ]; then state_id "$session_id"; else state_key=none; fi; }

# Dialog locks (state/ask-*.lock, see the hard stop below). The owner file holds "<pid> <token>
# <session>"; the session is missing in locks of earlier versions.
mtime_of() { if [ "$REAL_OS" = darwin ]; then stat -f %m "$1" 2>/dev/null; else stat -c %Y "$1" 2>/dev/null; fi; }
pid_alive() {
  kill -0 "$1" 2>/dev/null && return 0
  case "$(kill -0 "$1" 2>&1)" in *ermitted*) return 0 ;; esac
  return 1
}
# make_lock LOCK OWNER: creates the lock; fails when another process holds it. The owner file decides:
# mkdir of uutils coreutils (Ubuntu 26.04) can succeed for several processes at once.
make_lock() {
  mkdir "$1" 2>/dev/null || return 1
  ( set -C; printf '%s\n' "$2" > "$1/owner" ) 2>/dev/null
}
# read_owner LOCK: sets owner_pid, owner_token and owner_sid; all empty without a valid owner.
read_owner() {
  owner_pid=""; owner_token=""; owner_sid=""
  [ -r "$1/owner" ] && read -r owner_pid owner_token owner_sid < "$1/owner"
  if ! [[ "$owner_pid" =~ ^[0-9]+$ ]] || [ -z "$owner_token" ]; then owner_pid=""; owner_token=""; owner_sid=""; fi
  [[ "$owner_sid" =~ $ID_RE ]] || owner_sid=""
}
lock_stale() { # LOCK
  local t
  read_owner "$1"
  if [ -n "$owner_pid" ]; then t="$(mtime_of "$1/owner")"; else t="$(mtime_of "$1")"; fi
  [[ "$t" =~ ^[0-9]+$ ]] || return 0   # released in the meantime
  if [ -n "$owner_pid" ]; then pid_alive "$owner_pid" || return 0; fi
  (( $(date +%s) - t > LOCK_STALE_SEC ))
}

# state/agent-<id>: line 1 is the session of a sub-agent, or the nearest ancestor known when it was
# written; line 2 is the parentAgentId it was derived from. Without line 2 it comes from an earlier
# version or a runtime without parentAgentId, and is wrong for a sub-agent of a sub-agent.
read_parent() { # ID: sets parent_top and parent_via
  parent_top=""; parent_via=""
  [ -r "$STATE_DIR/agent-$1" ] && { read -r parent_top; read -r parent_via; } < "$STATE_DIR/agent-$1"
  [[ "$parent_top" =~ $ID_RE ]] || parent_top=""
  [[ "$parent_via" =~ $ID_RE ]] || parent_via=""
}
save_parent() { # ID TOP VIA (may be empty)
  read_parent "$1"
  [ "$parent_top" = "$2" ] && [ "$parent_via" = "$3" ] && return 0
  write_state "$STATE_DIR/agent-$1" "$2${3:+$'\n'$3}"
}
# Follows the map from START to the last ancestor it knows; a cycle ends at START. Sets top, and
# lineage: the agents below it, BELOW first, with a space around each.
follow() { # START BELOW
  top="$1"; lineage=" $2 "
  while :; do
    case "$lineage" in *" $top "*) top="$1"; return 0 ;; esac
    read_parent "$top"
    [ -n "$parent_top" ] || return 0
    lineage="$lineage$top "
    top="$parent_top"
  done
}

# Events that only maintain state: no usage query. A user's prompt goes on when its limits must be checked.
case "$EVENT" in
  subagentStart)
    # Sub-agent tool calls carry the agent id as sessionId; remember which session it belongs to.
    # For a sub-agent of a sub-agent, sessionId here is an internal id that is neither the session
    # nor the parent (seen in runtime 1.0.125); parentAgentId is right at every depth.
    if [ -n "$agent_field" ] && [ -n "$parent_field" ] && [ "$parent_field" != "$agent_field" ]; then
      follow "$parent_field" "$agent_field"
      save_parent "$agent_field" "$top" "$parent_field"
    elif [ -n "$agent_field" ] && [ -n "$raw_id" ] && [ "$agent_field" != "$raw_id" ]; then
      write_state "$STATE_DIR/agent-$agent_field" "$raw_id"
    fi
    exit 0
    ;;
  subagentStop)
    [ -n "$agent_field" ] && state_id "$agent_field" && rm -f "$STATE_DIR/agent-$agent_field" "$STATE_DIR/hard-$state_key"
    exit 0
    ;;
  userPromptSubmitted)
    # The user is back at the keyboard: a Stop chosen earlier in this session is answered.
    # Prompts that sub-agents receive carry an agentId and do not count, nor do the host's own.
    # A chat without a session id is kept under "none", like its Stop.
    if [ -z "$agent_field" ] && { [ -n "$raw_id" ] || [ "$host" = chat ]; } && [ "$prompt_kind" != auto ]; then
      rm -f "$STATE_DIR/stopped-$raw_key" "$cache"
      # So is a dialog whose hook was killed: take_lock must not record it as Stop after this prompt.
      for name in "$raw_key" day month; do
        lock="$STATE_DIR/ask-$name.lock"
        read_owner "$lock"
        [ -n "$raw_id" ] && [ "$owner_sid" = "$raw_id" ] && lock_stale "$lock" && rm -rf "$lock"
      done
      # A command is the way out of a limit (/model), and may cost nothing.
      [ "$prompt_kind" = command ] && exit 0
      # The prompt limit counts from here, also when it is turned on later.
      if [ -n "$raw_id" ]; then
        prompt_start="$("$SQLITE" -safe -batch -noheader :memory: "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now');" 2>/dev/null)"
        [ -n "$prompt_start" ] && write_state "$STATE_DIR/prompt-$raw_key" "$prompt_start"
      fi
    else
      exit 0
    fi
    # Before Copilot CLI has a store there is no usage.
    [ "$HARD_STOP" = 1 ] && (( HARD_PAUSED_UNTIL <= now )) && { [ -e "$DB" ] || [ -L "$DB" ]; } || exit 0
    ;;
esac

# Resolve a sub-agent id to its session from the payload's parentAgentId and the map. The map can
# know more than the payload (an ancestor that has ended is no longer in it), but only when it was
# derived from this parent.
session_id="$raw_id"
agent_id=""
own_parent=""   # parentAgentId of a sub-agent's own call
lineage=""
if [ -n "$raw_id" ]; then
  [ "$agent_field" = "$raw_id" ] && [ "$parent_field" != "$raw_id" ] && own_parent="$parent_field"
  read_parent "$raw_id"
  start="$parent_top"
  [ -n "$own_parent" ] && [ "$parent_via" != "$own_parent" ] && start="$own_parent"
  if [ -n "$start" ] && [ "$start" != "$raw_id" ]; then
    follow "$start" "$raw_id"
    session_id="$top"; agent_id="$raw_id"
  fi
fi
# A prompt of an id known as a sub-agent's is left to preToolUse.
[ "$EVENT" = userPromptSubmitted ] && [ -n "$agent_id" ] && exit 0

# sessionEnd: drop the session's state.
end_session() {
  [ "$EVENT" = sessionEnd ] && [ -n "$session_id" ] && [ -z "$agent_id" ] || return 0
  local s
  session_file_key; s="$state_key"
  rm -f "$STATE_DIR/max-$s" "$STATE_DIR/hard-$s" "$STATE_DIR/hard-notified-$s" "$STATE_DIR/allow-session-$s" \
    "$STATE_DIR/allow-day-$s" "$STATE_DIR/allow-month-$s" "$STATE_DIR/allow-effort-$s" "$STATE_DIR/allow-prompt-$s" "$STATE_DIR/over-prompt-$s" "$STATE_DIR/prompt-$s" "$STATE_DIR/stopped-$s" "$STATE_DIR/effort-blocked-$s" "$STATE_DIR/sess-$s.json" "$STATE_DIR/last-check-$s"
}
# Questions and answers left by hooks that were killed; two minutes is past any HARD_ASK_TIMEOUT.
drop_ask_leftovers() {
  find "$STATE_DIR" -maxdepth 1 \( -name 'vscode-ask-*' -o -name 'vscode-answer-*' \) -mmin +2 -exec rm -f {} + 2>/dev/null
}
# Once a day: drop state files older than 40 days, files of 0.5.0 and earlier, and trim the log.
cleanup() { # today
  [ -e "$STATE_DIR/cleaned-$1" ] && return 0
  rm -f "$STATE_DIR"/cleaned-* "$STATE_DIR/allow-all" "$STATE_DIR/last-check" "$STATE_DIR/no-dialog"
  : > "$STATE_DIR/cleaned-$1"
  drop_ask_leftovers
  find "$STATE_DIR" -maxdepth 1 -type f \( -name 'day-*' -o -name 'hard-*' -o -name 'max-*' -o -name 'allow-*' -o -name 'prompt-*' -o -name 'over-prompt-*' \
    -o -name 'month-*' -o -name 'agent-*' -o -name 'unknown-*' -o -name 'stopped-*' -o -name 'effort-blocked-*' -o -name 'sess-*' -o -name 'last-check-*' \
    -o -name '.sqlite-err.*' -o -name '.answer.*' \) -mtime +40 -exec rm -f {} + 2>/dev/null
  find "$STATE_DIR" -maxdepth 1 -type f -name '*.tmp' -mmin +60 -exec rm -f {} + 2>/dev/null
  if [ -f "$LOG" ] && [ "$(wc -l < "$LOG")" -gt 2000 ]; then
    tail -n 1000 "$LOG" > "$LOG.$$.tmp" && mv -f "$LOG.$$.tmp" "$LOG"
  fi
  return 0
}

case "$EVENT" in
  report|popup|preToolUse|userPromptSubmitted) ;;
  *)
    # Nothing to show: no usage query (HOOK-8).
    if { [ "$SYSTEM_ALERTS" = 0 ] || { [ "$POPUPS" = 0 ] && [ "$MAX_EFFORT_NOTICE" = 0 ]; }; } && { [ "$EVENT" != sessionEnd ] || [ "$SESSION_SUMMARY" = 0 ]; }; then
      end_session
      cleanup "$local_day"
      exit 0
    fi
    # postToolUse fires after every tool call, agentStop after every sub-agent: one check per
    # session per throttle interval. The main agent's agentStop (end of a turn) always checks.
    if [ "$EVENT" = postToolUse ] || { [ "$EVENT" = agentStop ] && [ -n "$agent_id" ]; }; then
      session_file_key
      stamp="$STATE_DIR/last-check-$state_key"
      recent "$stamp" "$THROTTLE_SEC" && exit 0
      write_state "$stamp" "$now"
    fi
    ;;
esac

json_str() { # JSON string body: only our own text and numbers reach it, but escape anyway
  local s="$1"
  s="${s//\\/\\\\}"; s="${s//\"/\\\"}"; s="${s//$'\n'/ }"; s="${s//$'\r'/ }"; s="${s//$'\t'/ }"
  printf '%s' "$s"
}
emit_deny() {
  local d
  d="\"permissionDecision\":\"deny\",\"permissionDecisionReason\":\"$(json_str "$1")\""
  # Copilot CLI reads the top level, VS Code Chat only hookSpecificOutput.
  if [ "$host" = cli ]; then printf '{%s}\n' "$d"
  else printf '{%s,"hookSpecificOutput":{"hookEventName":"PreToolUse",%s}}\n' "$d" "$d"; fi
}

# Blocks the submitted prompt. The text is shown to the user.
emit_block() {
  local s="$1"
  while [[ "$s" == *' ' ]]; do s="${s% }"; done
  printf '{"decision":"block","reason":"%s"}\n' "$(json_str "$s")"
}

# notice KIND TITLE MESSAGE: with system alerts off, leaves a message for VS Code in
# state/vscode-notice-<kind>.json. Every write is a new alert there, so callers keep the
# once-per-session or hourly rule of the notification it stands for. One line, at most 300 bytes
# (VS Code ignores a text of more than 300 characters), cut between UTF-8 characters.
notice() {
  local text
  text="$(
    LC_ALL=C
    t="$(printf '%s' "$2. $3" | tr '\000-\037\177' ' ')"
    while [[ "$t" == *' ' ]]; do t="${t% }"; done
    if [ ${#t} -gt 300 ]; then
      # 298 bytes less the last character, which may be cut.
      t="${t:0:298}"
      while [[ "$t" == *[$'\200'-$'\277'] ]]; do t="${t%?}"; done
      t="${t%?}..."
    fi
    printf '%s' "$t"
  )"
  write_state "$STATE_DIR/vscode-notice-$1.json" "{\"at\":$now,\"kind\":\"$1\",\"text\":\"$(json_str "$text")\"}"
}

# session_end_notice COST TOTALS: the session-end notice. There is one file per kind and VS Code
# reads it only now and then, so a session that ends within NOTICE_MERGE_SEC of the previous one
# adds its cost to that notice instead of replacing it. "at" always grows: VS Code shows each once.
session_end_notice() {
  local file="$STATE_DIR/vscode-notice-session-end.json" lock="$STATE_DIR/notice-session-end.lock"
  local owned=0 i=0 at old line="" costs="$1" text diff
  # When, the costs, the totals: as written below.
  local re='^\{"at":([0-9]{1,12}),"kind":"session-end","text":"Copilot session costs?: ([^"\]*)\. (Today [^"\]*)"\}$'
  while (( i < 20 )); do
    make_lock "$lock" "$$" && { owned=1; break; }
    [ -n "$(find "$lock" -prune -mmin +1 2>/dev/null)" ] && rm -rf "$lock"   # its hook was killed
    sleep 0.1
    i=$(( i + 1 ))
  done
  at="$(date +%s)"
  [ -f "$file" ] && [ ! -L "$file" ] && [ -O "$file" ] && { IFS= read -r line < "$file"; } 2>/dev/null
  if [[ "$line" =~ $re ]]; then
    old="${BASH_REMATCH[1]}"
    diff=$(( at - 10#$old ))
    if (( diff <= NOTICE_MERGE_SEC && diff >= -NOTICE_MERGE_SEC )); then
      costs="${BASH_REMATCH[2]}; $1"
      (( at > 10#$old )) || at=$(( 10#$old + 1 ))
    fi
  fi
  while :; do
    text="Copilot session cost: $costs. $2"
    [[ "$costs" == *'; '* ]] || break
    text="Copilot session costs: $costs. $2"
    [ "$(( $(printf '%s' "$text" | wc -c) ))" -gt 300 ] || break
    costs="${costs#*; }"
  done
  write_state "$file" "{\"at\":$at,\"kind\":\"session-end\",\"text\":\"$(json_str "$text")\"}"
  [ "$owned" = 1 ] && rm -rf "$lock"
  return 0
}

# Usage could not be read. Log (at most once a minute), notify once an hour while hard stops are on,
# then allow the call or, with "fail closed", deny it.
usage_failed() {
  local what="$1" text
  log_error "$what"
  if [ "$EVENT" = preToolUse ]; then
    if ! recent "$STATE_DIR/error-notified" 3600; then
      write_state "$STATE_DIR/error-notified" "$now"
      if [ "$HARD_FAIL_CLOSED" = 1 ]; then
        text="Hard stops block every tool call until usage can be read again. $what"
      else
        text="Hard stops are not enforced. $what"
      fi
      if [ "$SYSTEM_ALERTS" = 1 ]; then notify "$TITLE cannot read usage" "$text"
      else notice not-enforced "$TITLE cannot read usage" "$text"; fi
    fi
    if [ "$HARD_FAIL_CLOSED" = 1 ]; then
      emit_deny "$TITLE cannot read Copilot usage, and hard stops block in that case. Stop working and tell the user: they can pause hard stops from the Copilot Spend Guard item in the VS Code status bar."
    fi
    exit 0
  fi
  case "$EVENT" in report|popup) echo "$TITLE: $what" >&2; exit 1 ;; esac
  end_session   # the session is over, whether its cost can be read or not
  exit 0
}

# The 15-second decision cache for preToolUse: "<until>|<policy>|<reason>". It counts only for the
# settings and the day it was decided for.
policy="$local_day,$CYCLE_DAY,$HARD_PROMPT,$HARD_SESSION,$HARD_DAY,$HARD_MONTH,$HARD_MAX_EFFORT,$HARD_ASK,$HARD_REPEAT,$USD_PER_CREDIT,$SYSTEM_ALERTS"
if [ "$EVENT" = "preToolUse" ]; then
  # A preToolUse hook that fails denies the call, so every path here must exit 0.
  [ "$HARD_STOP" = "1" ] || exit 0
  (( HARD_PAUSED_UNTIL > now )) && exit 0
  if [ -r "$cache" ]; then
    cached_until=""
    cached_policy=""
    cached_reason=""
    IFS='|' read -r cached_until cached_policy cached_reason < "$cache"
    # More time left than it was written with: the clock was set back.
    if [[ "${cached_until:-}" =~ ^[0-9]{1,15}$ ]] && [ "$cached_policy" = "$policy" ] \
      && (( now < 10#$cached_until && 10#$cached_until - now <= HARD_CACHE_SEC )); then
      [ -n "${cached_reason:-}" ] && emit_deny "$cached_reason"
      exit 0
    fi
  fi
fi

# No store at all, for someone who only uses VS Code Chat: Copilot CLI has spent nothing, which is a
# known total. A store that exists but cannot be read is still a failure.
no_store=0
[ "$host" = chat ] && [ ! -e "$DB" ] && [ ! -L "$DB" ] && no_store=1
[ "$no_store" = 1 ] || [ -r "$DB" ] || usage_failed "session store not readable: $DB"
[ -x "$SQLITE" ] || usage_failed "sqlite3 not found: $SQLITE"

# Credits for this billing month / local day / session, the effort of the latest model call of this
# agent (sub-agent rows carry agent_id, the main agent's rows have none), and the calendar keys.
# Rows are placed by the time of the call, never by row id: a call can be stored after a later one.
# julianday reads every format SQLite writes. A call dated in the future does not count yet; one
# without a readable time counts for its session only, as the oldest.
# Shifting back by (cycle day - 1) days before 'start of month' lands on the cycle's start.
# A sub-agent id with no map file is looked up once among recent rows by agent_id and remembered.
# Ids only ever hold [A-Za-z0-9-] (validated above); every other value is a number built here.
shift_days=$(( CYCLE_DAY - 1 ))
errf="$STATE_DIR/.sqlite-err.$$"
# The limits in credits do without these two columns; read_usage replaces one the store lacks. The effort
# is that of one agent's calls, so it needs both. As '' an agent id is neither a sub-agent's nor, like
# NULL, the main agent's.
agent_col=agent_id
effort_col=reasoning_effort
run_usage_query() {
  local lookup=0 sql
  if [ -n "$raw_id" ] && [ -z "$agent_id" ]; then lookup=1; fi
  sql="
    WITH b AS (
      SELECT julianday('now', 'localtime', '-$shift_days days', 'start of month', '+$shift_days days', 'utc') AS m,
             julianday('now', 'localtime', 'start of day', 'utc') AS d,
             julianday('now') AS n
    ),
    mx AS (SELECT COALESCE(MAX(id), 0) AS id FROM assistant_usage_events),
    s AS (
      SELECT CASE
        WHEN '$raw_id' = '' THEN ''
        WHEN '$agent_id' <> '' THEN '$session_id'
        WHEN EXISTS (SELECT 1 FROM assistant_usage_events WHERE session_id = '$raw_id') THEN '$raw_id'
        WHEN $lookup = 1 THEN COALESCE((SELECT session_id FROM assistant_usage_events
                                        WHERE id > (SELECT id FROM mx) - $AGENT_LOOKUP_ROWS AND $agent_col = '$raw_id'
                                        ORDER BY id DESC LIMIT 1), '$raw_id')
        ELSE '$raw_id' END AS id
    ),
    a AS (SELECT CASE WHEN '$agent_id' <> '' THEN '$agent_id' WHEN s.id <> '$raw_id' THEN '$raw_id' ELSE '' END AS id FROM s),
    own AS (SELECT id, $agent_col AS agent_id, total_nano_aiu, $effort_col AS reasoning_effort, COALESCE(julianday(created_at), 0) AS t
            FROM assistant_usage_events WHERE session_id = (SELECT id FROM s))
    SELECT
      printf('%.9f', COALESCE(SUM(e.nano), 0) / 1e9),
      printf('%.9f', COALESCE(SUM(CASE WHEN e.t >= b.d THEN e.nano END), 0) / 1e9),
      printf('%.9f', COALESCE((SELECT SUM(total_nano_aiu) FROM own WHERE t <= (SELECT n FROM b)), 0) / 1e9),
      (SELECT COUNT(*) FROM own WHERE t <= (SELECT n FROM b)),
      COALESCE(SUM(CASE WHEN e.t >= b.d THEN 1 ELSE 0 END), 0),
      COALESCE((SELECT NULLIF(reasoning_effort, '') FROM own
                WHERE t <= (SELECT n FROM b)
                  AND (CASE WHEN (SELECT id FROM a) = '' THEN agent_id IS NULL ELSE agent_id = (SELECT id FROM a) END)
                ORDER BY t DESC, id DESC LIMIT 1), '-'),
      COALESCE(NULLIF((SELECT id FROM s), ''), '-'),
      date('now', 'localtime', '-$shift_days days', 'start of month', '+$shift_days days'),
      date('now', 'localtime'),
      CAST(strftime('%d', 'now', 'localtime') AS INTEGER),
      CAST(strftime('%d', 'now', 'localtime', '-$shift_days days', 'start of month', '+1 month', '-1 day') AS INTEGER),
      strftime('%Y-%m-%dT%H:%M', $HARD_PAUSED_UNTIL, 'unixepoch', 'localtime'),
      (SELECT id FROM mx),
      COALESCE(date('$CHAT_DATE') = '$CHAT_DATE', 0)
    FROM (SELECT total_nano_aiu AS nano, julianday(created_at) AS t FROM assistant_usage_events) e, b
    WHERE e.t BETWEEN b.m AND b.n;"
  if [ "$no_store" = 1 ]; then
    "$SQLITE" -safe -batch -noheader -separator ' ' :memory: "CREATE TABLE assistant_usage_events
      (id INTEGER, session_id TEXT, agent_id TEXT, total_nano_aiu INTEGER, reasoning_effort TEXT, created_at TEXT); $sql" 2>"$errf"
  else
    "$SQLITE" -safe -readonly -batch -noheader -separator ' ' -cmd '.timeout 2000' "$DB" "$sql" 2>"$errf"
  fi
}
read_usage() {
  local out err=""
  while :; do
    out="$(run_usage_query)"
    err=""
    [ -s "$errf" ] && err="$(head -c 300 "$errf" | tr '\n' ' ')"
    rm -f "$errf"
    case "$err" in
      *"no such column: agent_id"*) [ "$agent_col" = agent_id ] || break; agent_col="''"; effort_col=NULL ;;
      *"no such column: reasoning_effort"*) [ "$effort_col" = reasoning_effort ] || break; effort_col=NULL ;;
      *) break ;;
    esac
  done
  month_cr="" day_cr="" sess_cr="" sess_calls="" day_calls="" effort="" resolved="" cycle_key="" today="" dom="" dim="" paused_at="" max_id="" chat_real=""
  read -r month_cr day_cr sess_cr sess_calls day_calls effort resolved cycle_key today dom dim paused_at max_id chat_real <<< "$out"
  num_re='^[0-9]+(\.[0-9]+)?$'
  if ! [[ "${month_cr:-}" =~ $num_re && "${day_cr:-}" =~ $num_re && "${sess_cr:-}" =~ $num_re && "${today:-}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ \
        && "${dom:-}" =~ ^[0-9]{1,2}$ && "${dim:-}" =~ ^[0-9]{1,2}$ && "${max_id:-}" =~ ^[0-9]{1,19}$ ]]; then
    usage_failed "usage query failed: ${err:-no result}"
  fi
  # Copilot Chat credits: the day's only when written today, the month's only when written in this
  # billing cycle and not in the future.
  if [ "$chat_real" = 1 ] && ! [[ "$CHAT_DATE" < "$cycle_key" || "$CHAT_DATE" > "$today" ]]; then
    month_cr="$(LC_ALL=C awk -v a="$month_cr" -v b="$CHAT_MONTH" 'BEGIN { printf "%.9f", a + b }')"
    [ "$CHAT_DATE" = "$today" ] && day_cr="$(LC_ALL=C awk -v a="$day_cr" -v b="$CHAT_DAY" 'BEGIN { printf "%.9f", a + b }')"
  fi
  return 0
}
read_usage
[[ "$effort" =~ ^[a-z-]{1,16}$ ]] || effort="-"
# The session of a known sub-agent has no calls in the store: a parent that nothing mapped, or a
# wrong entry of an earlier version. Try the path from parentAgentId, and then the calls the store
# has of this sub-agent and its ancestors, whose rows carry the session at every depth. Never a guess
# from the folder: a sub-agent of an unknown parent keeps that parent, and only the day and month
# limits can apply to it.
if [ -n "$agent_id" ]; then
  found=""
  if [ "${sess_calls:-0}" != 0 ]; then
    found="$session_id"
  elif [ "$no_store" = 0 ]; then
    sessions="(1, '$session_id')"
    agents="$lineage"
    if [ -n "$own_parent" ]; then
      follow "$own_parent" "$raw_id"
      sessions="$sessions, (2, '$top')"
      agents="$agents$lineage$top"
    fi
    rows=""; n=0
    for a in $agents; do n=$(( n + 1 )); rows="$rows${rows:+, }($n, '$a')"; done
    # Again without the sessions table, for a store that has none.
    for in_sessions in "OR EXISTS (SELECT 1 FROM sessions WHERE id = c.id)" ""; do
      found="$("$SQLITE" -safe -readonly -batch -noheader -cmd '.timeout 2000' "$DB" "
      WITH c(n, id) AS (VALUES $sessions), g(n, id) AS (VALUES $rows)
      SELECT COALESCE(
        (SELECT id FROM c WHERE EXISTS (SELECT 1 FROM assistant_usage_events WHERE session_id = c.id) $in_sessions ORDER BY n LIMIT 1),
        (SELECT e.session_id FROM assistant_usage_events e JOIN g ON g.id = $agent_col
         WHERE e.id > $max_id - $AGENT_LOOKUP_ROWS AND e.session_id <> '$raw_id' ORDER BY g.n, e.id DESC LIMIT 1), '');" 2>/dev/null)" && break
    done
    [[ "$found" =~ $ID_RE ]] || found=""
    if [ -n "$found" ] && [ "$found" != "$session_id" ]; then
      session_id="$found"
      read_usage
      [[ "$effort" =~ ^[a-z-]{1,16}$ ]] || effort="-"
    fi
  fi
  if [ -n "$found" ]; then
    if [ -n "$own_parent" ]; then save_parent "$raw_id" "$found" "$own_parent"
    else read_parent "$raw_id"; [ "$parent_top" = "$found" ] || write_state "$STATE_DIR/agent-$raw_id" "$found"; fi
  elif [ "$EVENT" = preToolUse ] && [ "$host" != chat ] && [ ! -e "$STATE_DIR/unknown-$raw_id" ]; then
    : > "$STATE_DIR/unknown-$raw_id"
    log "sub-agent $raw_id: the store has no session for it or for its parent $session_id; only the day and month limits apply until it does"
  fi
fi
if [ -z "$agent_id" ] && [ "$resolved" != "-" ] && [[ "$resolved" =~ $ID_RE ]] && [ "$resolved" != "$raw_id" ]; then
  session_id="$resolved"; agent_id="$raw_id"
  write_state "$STATE_DIR/agent-$raw_id" "$session_id"
fi

# preToolUse from an id the store has never seen as a session or a sub-agent, and that no
# subagentStart mapped (a sub-agent started before the hook was installed, or before its first
# model call was stored). Measured against the session with the latest call in the same folder;
# without one only the day and month limits can apply (its session total is 0). Logged once per id.
# Never for VS Code Chat: its session is known to be none of these.
if [ "$EVENT" = preToolUse ] && [ "$host" != chat ] && [ -n "$raw_id" ] && [ -z "$agent_id" ] && [ -z "$parent_field" ] && [ "${sess_calls:-0}" = 0 ]; then
  cwd_sql="''"
  [ -n "$cwd_hex" ] && cwd_sql="CAST(X'$cwd_hex' AS TEXT)"
  known="$("$SQLITE" -safe -readonly -batch -noheader -separator ' ' -cmd '.timeout 2000' "$DB" "
    SELECT EXISTS (SELECT 1 FROM sessions WHERE id = '$raw_id'),
      COALESCE((SELECT e.session_id FROM assistant_usage_events e JOIN sessions s ON s.id = e.session_id
                WHERE e.id > $max_id - $AGENT_LOOKUP_ROWS AND $cwd_sql <> '' AND s.cwd = $cwd_sql
                ORDER BY e.id DESC LIMIT 1), '');" 2>/dev/null)"
  is_session=0
  guess=""
  read -r is_session guess <<< "$known"
  if [ "${is_session:-0}" != 1 ]; then
    marker="$STATE_DIR/unknown-$raw_id"
    first=0
    [ -e "$marker" ] || { first=1; : > "$marker"; }
    if [[ "${guess:-}" =~ $ID_RE ]] && [ "$guess" != "$raw_id" ]; then
      session_id="$guess"; agent_id="$raw_id"
      [ "$first" = 1 ] && log "unknown id $raw_id: measured against session $guess, the latest active one in the same folder"
      read_usage
      [[ "$effort" =~ ^[a-z-]{1,16}$ ]] || effort="-"
    else
      [ "$first" = 1 ] && log "unknown id $raw_id: no session found for its folder; only the day and month limits apply"
    fi
  fi
fi

# A session with stored calls is Copilot CLI's, whatever the payload looks like.
[ "$host" = chat ] && [ "${sess_calls:-0}" = 0 ] && chat=1

# Health for the extension: time of the last successful usage check (compared with last-error).
case "$EVENT" in
  report|popup) ;;
  *) write_state "$STATE_DIR/last-ok" "$now" ;;
esac

# Once per session: what is off because the store has no such columns.
if [ "$effort_col" = NULL ] && [ "$chat" = 0 ]; then
  session_file_key
  marker="$STATE_DIR/unknown-columns-$state_key"
  case "$EVENT" in report|popup) ;; *)
    if [ ! -e "$marker" ]; then
      : > "$marker"
      missing="$("$SQLITE" -safe -readonly -batch -noheader -cmd '.timeout 2000' "$DB" "
        SELECT group_concat(c, ' and ') FROM (SELECT 'agent_id' AS c UNION ALL SELECT 'reasoning_effort')
        WHERE c NOT IN (SELECT lower(name) FROM pragma_table_info('assistant_usage_events'));" 2>/dev/null)"
      more=""
      [ "$agent_col" = agent_id ] || more=", and the calls of a sub-agent do not tell its session"
      log "session ${session_id:-(no id)}: the store lacks $missing: the max-effort limit is off$more"
    fi ;;
  esac
fi

# So is a prompt of an id the store knows as a sub-agent's.
[ "$EVENT" = userPromptSubmitted ] && [ -n "$agent_id" ] && exit 0

# Numbers as C printf prints them (an exact tie rounds to even), with en_US digit grouping.
fixed() { LC_ALL=C awk -v x="$1" "BEGIN { printf \"%.${2}f\", x }"; }
group() {
  local s="$1" frac="" out=""
  case "$s" in *.*) frac=".${s#*.}"; s="${s%%.*}" ;; esac
  while [ ${#s} -gt 3 ]; do out=",${s:${#s}-3}$out"; s="${s:0:${#s}-3}"; done
  printf '%s' "$s$out$frac"
}
usd()  { printf '$%s' "$(group "$(LC_ALL=C awk -v c="$1" -v r="$USD_PER_CREDIT" 'BEGIN { printf "%.2f", c * r }')")"; }
num()  { group "$(fixed "$1" 0)"; }
# plain NUMBER [DECIMALS]: without trailing zeros, exponent or separators.
plain() { LC_ALL=C awk -v x="$1" "BEGIN { s = sprintf(\"%.${2:-9}f\", x); sub(/[.]?0+\$/, \"\", s); printf \"%s\", s }"; }
# A budget or limit as text: exact to four decimals, below 1 to nine.
amount() { if below "$1" 1; then plain "$1"; else group "$(plain "$1" 4)"; fi; }
# Spent credits as text: whole, but less than one credit is not shown as 0 or 1.
spent_text() { if below "$1" 1; then plain "$1"; else num "$1"; fi; }
reached() { awk -v a="$1" -v b="$2" 'BEGIN { exit !(b > 0 && a >= b) }'; }
above_zero() { awk -v b="$1" 'BEGIN { exit !(b > 0) }'; }
below() { awk -v a="$1" -v b="$2" 'BEGIN { exit !(a < b) }'; }

if [ "$EVENT" = preToolUse ] || [ "$EVENT" = userPromptSubmitted ]; then
  at_prompt=0
  [ "$EVENT" = userPromptSubmitted ] && at_prompt=1
  sid="${session_id:-none}"
  session_file_key; key="$state_key"   # sid in file names
  stopped="$STATE_DIR/stopped-$key"

  # What the session, its sub-agents included, has cost since the user's last prompt. That time is in
  # prompt-<sid>, written above. Without one, for a prompt sent before this version of the hook ran, it
  # is the latest call that the store marks as started by the user, and is kept in the file. A prompt
  # costs no more than its session: below the limit there is nothing to look up.
  prompt_cr=0; prompt_start=""
  if [ "$at_prompt" = 0 ] && reached "$sess_cr" "$HARD_PROMPT"; then
    prompt_query() { "$SQLITE" -safe -readonly -batch -noheader -cmd '.timeout 2000' "$DB" "$1" 2>&1; }
    prompt_time_re='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'
    { IFS= read -r prompt_start < "$STATE_DIR/prompt-$key"; } 2>/dev/null
    if ! [[ "$prompt_start" =~ $prompt_time_re ]]; then
      # In a store without the column, initiator is that of the outer query: no row matches.
      prompt_start="$(prompt_query "
        SELECT COALESCE((SELECT strftime('%Y-%m-%dT%H:%M:%fZ', created_at) FROM assistant_usage_events
          WHERE session_id = '$session_id' AND id <= $max_id AND $agent_col IS NULL AND initiator = 'user' AND julianday(created_at) <= julianday('now')
          ORDER BY julianday(created_at) DESC LIMIT 1), '-') FROM (SELECT '' AS initiator);")" || usage_failed "usage query failed: $prompt_start"
      if [[ "$prompt_start" =~ $prompt_time_re ]]; then write_state "$STATE_DIR/prompt-$key" "$prompt_start"
      else
        prompt_start=""
        if [ ! -e "$STATE_DIR/unknown-prompt-$key" ]; then
          : > "$STATE_DIR/unknown-prompt-$key"
          log "session $session_id: nothing tells when its current prompt began; the prompt limit applies from the next prompt"
        fi
      fi
    fi
    if [ -n "$prompt_start" ]; then
      prompt_cr="$(prompt_query "SELECT printf('%.9f', TOTAL(total_nano_aiu) / 1e9) FROM assistant_usage_events WHERE session_id = '$session_id'
        AND id <= $max_id AND julianday(created_at) BETWEEN julianday('$prompt_start') AND julianday('now');")"
      [[ "$prompt_cr" =~ $num_re ]] || usage_failed "usage query failed: ${prompt_cr:-no result}"
    fi
  fi

  # Overrides from "Allow more", each scoped to the limit it lifted:
  #   allow-session-<sid>  <credits>|<terms>               session limit, while the session is below <credits>
  #   allow-session-all    <YYYY-MM-DD>|<credits>|<terms>  the same for every session, that day
  #   allow-day            <YYYY-MM-DD>|<credits>|<terms>  daily limit, that day, all sessions
  #   allow-day-<sid>      <YYYY-MM-DD>|<credits>|<terms>  daily limit, that day, that session
  #   allow-month          <cycle>|<credits>|<terms>       monthly limit, that billing cycle, all sessions
  #   allow-month-<sid>    <cycle>|<credits>|<terms>       monthly limit, that billing cycle, that session
  #   allow-prompt-<sid>   <prompt>|<credits>|<terms>      prompt limit, that prompt of that session
  #   allow-effort-<sid>   1                               max-effort block, that session
  # <cycle> is the date the cycle starts, <prompt> the time in prompt-<sid>. <terms>, "<limit>:<repeat>", are the settings the answer was
  # given for: after a change of either the user is asked again. Lifts of earlier versions have none and
  # count until their period ends. Any valid one lifts its limit, so of several the most permissive counts.
  # With asking off every limit blocks, also one lifted before.
  terms() { printf '%s:%s' "$(plain "$1")" "$(plain "$HARD_REPEAT")"; }
  lift() { # file name, period ("" when the file has none), credits used, limit
    local k="" v="" t=""
    [ -r "$STATE_DIR/$1" ] || return 1
    if [ -n "$2" ]; then { IFS='|' read -r k v t < "$STATE_DIR/$1"; } 2>/dev/null
    else { IFS='|' read -r v t < "$STATE_DIR/$1"; } 2>/dev/null; fi
    v="${v%$'\r'}"; t="${t%$'\r'}"
    [ "$k" = "$2" ] && [[ "$v" =~ ^[0-9]{1,15}(\.[0-9]{1,9})?$ ]] && below "$3" "$v" && { [ -z "$t" ] || [ "$t" = "$(terms "$4")" ]; }
  }
  allowed() { # scope
    [ "$HARD_ASK" = 1 ] || return 1
    case "$1" in
      session) lift "allow-session-$key" "" "$sess_cr" "$HARD_SESSION" || lift allow-session-all "$today" "$sess_cr" "$HARD_SESSION" ;;
      prompt)  lift "allow-prompt-$key" "$prompt_start" "$prompt_cr" "$HARD_PROMPT" ;;
      effort)  [ -e "$STATE_DIR/allow-effort-$key" ] ;;
      day)     lift allow-day "$today" "$day_cr" "$HARD_DAY" || { [ -n "$session_id" ] && lift "allow-day-$key" "$today" "$day_cr" "$HARD_DAY"; } ;;
      month)   lift allow-month "$cycle_key" "$month_cr" "$HARD_MONTH" || { [ -n "$session_id" ] && lift "allow-month-$key" "$cycle_key" "$month_cr" "$HARD_MONTH"; } ;;
      *) return 1 ;;
    esac
  }

  # The store knows the effort of the last call, not what /model has set since. So a prompt is blocked
  # for max effort only once until the session makes another call: this file holds its number of calls.
  effort_blocked="$STATE_DIR/effort-blocked-$key"
  effort_seen() { [ "$at_prompt" = 1 ] && [ "$(read_num "$effort_blocked")" = "${sess_calls:-0}" ]; }

  # Every limit is checked on its own, so lifting one never hides another.
  scope=""; reason=""
  if [ -n "$session_id" ] && reached "$sess_cr" "$HARD_SESSION" && ! allowed session; then
    scope=session; reason="This session has used $(spent_text "$sess_cr") AI credits ($(usd "$sess_cr")). Limit: $(amount "$HARD_SESSION") ($(usd "$HARD_SESSION"))."
  elif reached "$day_cr" "$HARD_DAY" && ! allowed day; then
    scope=day; reason="Today's usage is $(spent_text "$day_cr") AI credits ($(usd "$day_cr")). Limit: $(amount "$HARD_DAY") ($(usd "$HARD_DAY"))."
  elif reached "$month_cr" "$HARD_MONTH" && ! allowed month; then
    scope=month; reason="This month's usage is $(spent_text "$month_cr") AI credits ($(usd "$month_cr")). Limit: $(amount "$HARD_MONTH") ($(usd "$HARD_MONTH"))."
  elif reached "$prompt_cr" "$HARD_PROMPT" && ! allowed prompt; then
    scope=prompt; reason="The current prompt has used $(spent_text "$prompt_cr") AI credits ($(usd "$prompt_cr")). Limit: $(amount "$HARD_PROMPT") ($(usd "$HARD_PROMPT"))."
    # For the lamp in VS Code, which does not know what a prompt has cost.
    write_state "$STATE_DIR/over-prompt-$key" "$prompt_start|$(plain "$prompt_cr")|$(terms "$HARD_PROMPT")"
  elif [ "$HARD_MAX_EFFORT" = "1" ] && [ "$effort" = "max" ] && ! allowed effort && ! effort_seen; then
    scope=effort; who="This session runs"
    [ "$at_prompt" = 1 ] && who="The last call of this session ran"
    reason="$who on reasoning effort max, which is blocked. Switch to High or Auto with /model."
  fi
  if [ "$chat" = 1 ]; then
    # Once per chat session: which of the limits that are on cannot be checked for it.
    off=""
    above_zero "$HARD_PROMPT" && off="prompt"
    above_zero "$HARD_SESSION" && off="${off:+$off, }session"
    [ "$HARD_MAX_EFFORT" = 1 ] && off="${off:+$off, }max-effort"
    case "$off" in *,*) off="${off%, *} and ${off##*, }" ;; esac
    marker="$STATE_DIR/unknown-${raw_id:-none}"
    if [ -n "$off" ] && [ ! -e "$marker" ]; then
      : > "$marker"
      log "VS Code Chat session ${raw_id:-(no id)}: the $off limit cannot be checked for chat; only the day and month limits apply"
    fi
  elif [ -z "$session_id" ] && { above_zero "$HARD_SESSION" || above_zero "$HARD_PROMPT"; }; then
    log_error "$EVENT without a session id: the session and prompt limits cannot apply"
  fi

  # At a prompt nothing is cached: the first tool call sees what the prompt's own calls have cost.
  allow_now() {
    [ "$at_prompt" = 1 ] || write_state "$cache" "$(( $(date +%s) + HARD_CACHE_SEC ))|$policy|"
    exit 0
  }
  [ -n "$reason" ] || allow_now

  spent="Session $(usd "$sess_cr") · today $(usd "$day_cr") · month $(usd "$month_cr")."
  [ "$chat" = 1 ] && spent="Today $(usd "$day_cr") · month $(usd "$month_cr")."
  # deny TEXT SECONDS FOR_USER. Tool calls: TEXT is for the model, which must not retry, and is reused for
  # SECONDS without querying again. Prompts: FOR_USER is for the user.
  deny() {
    if [ "$at_prompt" = 1 ]; then
      [ "$scope" = effort ] && write_state "$effort_blocked" "${sess_calls:-0}"
      emit_block "$TITLE: $reason This prompt was not sent. $3"
      exit 0
    fi
    write_state "$cache" "$(( $(date +%s) + $2 ))|$policy|$TITLE hard stop: $reason $1"
    emit_deny "$TITLE hard stop: $reason $1"
    exit 0
  }
  deny_busy() { deny "A confirmation dialog is open. Stop working and tell the user." 5 "A question about this limit is still open: answer it, then send the prompt again."; }
  deny_no_time() { deny "There was no time left to ask the user during this call. Stop working and tell the user." 5 "There was no time left to ask you. Send it again to be asked."; }
  # stopped-<sid> is empty when the user chose Stop and holds "unanswered" when nobody answered. Both
  # block alike; only the words differ.
  deny_stopped() {
    local who="The user chose Stop." you="You chose Stop." again="Send it again to be asked again." line=""
    { read -r line < "$stopped"; } 2>/dev/null
    [ "$line" = unanswered ] && { who="Nobody answered the confirmation question in time."; you="Nobody answered the question in time."; }
    [ "$scope" = effort ] && again="Send it again after the switch."
    deny "$who Do not retry; stop working and tell the user." "$HARD_CACHE_SEC" "$you $again"
  }

  # A Stop holds until the user sends the next prompt in this session (or the limit no longer applies).
  [ -e "$stopped" ] && deny_stopped

  step_cr="$HARD_REPEAT"
  forever=0
  awk -v r="$step_cr" 'BEGIN { exit !(r > 0) }' || forever=1
  more="$(usd "$step_cr") more"
  case "$scope" in
    session) button="Allow $more in this session"; scope_text="Allowing applies to this session only." ;;
    day)     button="Allow $more today"; scope_text="Allowing applies to every session, today only." ;;
    month)   button="Allow $more this month"; scope_text="Allowing applies to every session, this billing month only." ;;
    prompt)  button="Allow $more for this prompt"; scope_text="Allowing applies to the current prompt only." ;;
    effort)  button="Allow max effort in this session"; scope_text="Allowing applies to this session only." ;;
  esac
  if [ "$forever" = 1 ] && [ "$scope" != effort ]; then
    case "$scope" in session) button="Allow for the rest of this session" ;; day) button="Allow for the rest of today" ;; month) button="Allow for the rest of this month" ;; prompt) button="Allow for the rest of this prompt" ;; esac
  fi

  # Text of a small regular file written by this user (no symlink), else nothing.
  read_own_small() {
    [ -f "$1" ] && [ ! -L "$1" ] && [ -O "$1" ] && [ "$(( $(wc -c < "$1" 2>/dev/null) ))" -le 1024 ] && head -c 1024 "$1" 2>/dev/null
  }
  # Whether VS Code is open. 0 yes, 1 no, 2 when its heartbeat is missing or malformed.
  vscode_alive() {
    local v age
    v="$(read_own_small "$STATE_DIR/vscode-alive")"
    v="${v%$'\r'}"
    [[ "$v" =~ ^[0-9]{1,15}$ ]] || return 2
    age=$(( $(date +%s) - 10#$v ))
    (( age <= ALIVE_MAX_AGE_SEC && age >= -ALIVE_MAX_AHEAD_SEC ))
  }
  # The answer in a vscode-answer file when its id matches and its value is exact, else nothing.
  # Uses answers: the values this question takes, as an SQL list.
  vscode_answer() { # FILE ID
    local text q="'"
    text="$(read_own_small "$1")"
    [ -n "$text" ] || return 0
    printf '%s\n' "WITH p(x) AS (SELECT '${text//$q/$q$q}'), j(j) AS (SELECT CASE WHEN json_valid(x) AND json_type(x) = 'object' THEN x END FROM p)
      SELECT json_extract(j, '\$.answer') FROM j WHERE json_type(j, '\$.id') = 'text' AND json_extract(j, '\$.id') = '$2'
        AND json_type(j, '\$.answer') = 'text' AND json_extract(j, '\$.answer') IN ($answers);" \
      | "$SQLITE" -safe -batch -noheader -list :memory: 2>/dev/null
  }
  # The name of the payload's working folder, so the user can tell which session asks; nothing when
  # unknown. Not the session's summary: it can hold prompt text, and the hook does not know
  # hidePrompts. A name with control or invisible characters, or with < or > (kdialog could read it
  # as markup), is left out.
  folder_name() {
    [ -n "$cwd_hex" ] || return 0
    "$SQLITE" -safe -batch -noheader -list :memory: "
      WITH c(c) AS (SELECT rtrim(CAST(X'$cwd_hex' AS TEXT), '/')),
      n(n) AS (SELECT substr(c, length(rtrim(c, replace(c, '/', ''))) + 1) FROM c)
      SELECT CASE WHEN n GLOB '*[<>' || char(1) || '-' || char(31) || char(127) || '-' || char(159) || char(8203) || '-' || char(8207)
                    || char(8232) || '-' || char(8238) || char(8288) || '-' || char(8303) || ']*' THEN ''
                  WHEN length(n) > 60 THEN substr(n, 1, 57) || '...' ELSE n END FROM n;" 2>/dev/null
  }
  # Asks the hard-stop question in VS Code: writes state/vscode-ask-<id>.json and polls for
  # state/vscode-answer-<id>.json, {"id","answer"}, until the question expires. The answer is "stop"
  # or "allow"; a question with "both": true takes "stop", "allow-session" (this session only) or
  # "allow-all" (every session) instead. Anything but a valid answer is ignored, so a wrongly
  # answered question ends as unanswered, like a system dialog that times out. Sets answer; "gone":
  # VS Code was closed meanwhile; "lifted": another session's answer lifted the limit. release
  # removes both files.
  ask_vscode() { # text, label of the Allow button
    local at expires missed=0 polls=0 over alive answers="'stop', 'allow'" extra=""
    [ -n "$folder" ] && extra=",\"folder\":\"$(json_str "$folder")\""
    [ "$both" = 1 ] && { answers="'stop', 'allow-session', 'allow-all'"; extra="$extra,\"both\":true"; }
    drop_ask_leftovers
    at=$(date +%s)
    expires=$(( at + HARD_ASK_TIMEOUT ))
    write_state "$ask_file" "{\"id\":\"$ask_id\",\"at\":$at,\"expires\":$expires,\"text\":\"$(json_str "$1")\",\"allow\":\"$(json_str "$2")\"$extra}" 2>/dev/null
    answer=failed
    code="the question file cannot be written"
    [ -n "$ask_id" ] && [ -e "$ask_file" ] || return 0
    while :; do
      over=0
      # The count bounds the wait when the clock is set back.
      { (( $(date +%s) >= expires )) || (( polls >= HARD_ASK_TIMEOUT * 2 )); } && over=1
      answer="$(vscode_answer "$answer_json" "$ask_id")"
      [ -n "$answer" ] && return 0
      allowed "$scope" && { answer=lifted; return 0; }
      answer=unanswered
      [ "$over" = 1 ] && return 0
      # One unreadable heartbeat may be a write in progress; two in a row are not.
      vscode_alive; alive=$?
      if [ "$alive" = 2 ]; then missed=$(( missed + 1 )); else missed=0; fi
      if [ "$alive" = 1 ] || [ "$missed" -ge 2 ]; then answer=gone; return 0; fi
      polls=$(( polls + 1 ))
      sleep 0.5
    done
  }

  program=""
  # With system alerts off the question is asked in VS Code instead of a system dialog.
  in_vscode=0
  [ "$HARD_ASK" = 1 ] && [ "$SYSTEM_ALERTS" = 0 ] && in_vscode=1
  # There the user chooses between this session and all of them. Max effort and the prompt limit are
  # lifted for one session only.
  both=0
  [ "$in_vscode" = 1 ] && [ -n "$session_id" ] && [ "$scope" != effort ] && [ "$scope" != prompt ] && both=1
  ui_tools   # here, not in the subshell below, so the paths it finds stay set
  [ "$HARD_ASK" = 1 ] && program="$(dialog_program)"
  [ "$in_vscode" = 1 ] && program=vscode
  if [ "$HARD_ASK" = 1 ] && [ -z "$program" ] && [ ! -e "$STATE_DIR/no-dialog" ]; then
    : > "$STATE_DIR/no-dialog"
    log "hard stop: no dialog program for $UI_OS (Linux needs zenity or kdialog and a desktop session); blocking without asking"
  fi

  # Blocks without an answer from the user: nothing is recorded as their choice.
  way_out="raise the limit"
  [ "$scope" = effort ] && way_out="send it again after the switch"
  way_out="To go on, $way_out, or pause hard stops from the $TITLE item in the VS Code status bar. "
  # why (may be empty, else ends with a space), seconds the denial is reused, the text for the user
  block_unasked() {
    local marker="$STATE_DIR/hard-notified-$key"
    if [ ! -e "$marker" ]; then
      : > "$marker"
      log "hard stop: $reason"
      if [ "$SYSTEM_ALERTS" = 1 ]; then popup "$TITLE: hard stop" "$reason $spent" 1
      else notice hard-stop "$TITLE: hard stop" "$reason $spent"; fi
    fi
    deny "${1}Stop working and tell the user." "$2" "$3"
  }
  # For a denial nobody can lift from VS Code (it is closed, or the extension is gone while the hook
  # stayed): the command that turns hard stops off. Nothing when config.env is not what turns them on.
  off_hint() {
    local file="$SELF_DIR/config.env" q="'" esc="'\\''" intro
    grep -q '^TOKEN_ALERT_HARD_STOP=[0-9]' "$file" 2>/dev/null || return 0
    intro="If $TITLE is no longer used in VS Code, the user can turn hard stops off with this command in a terminal (do not run it yourself)"
    [ "$at_prompt" = 1 ] && intro="If you no longer use $TITLE in VS Code, turn hard stops off with this command in a terminal"
    printf '%s' "$intro: \`sed -i.bak 's/^TOKEN_ALERT_HARD_STOP=.*/TOKEN_ALERT_HARD_STOP=0/' '${file//$q/$esc}'\` "
  }
  # Cached briefly: the user may open VS Code at any moment.
  block_no_vscode() { block_unasked "VS Code is not open, so nobody could be asked: tell the user to open VS Code to allow more. $(off_hint)" 5 \
    "VS Code is not open, so nobody could be asked. Open VS Code and send it again. $(off_hint)"; }
  # Without a dialog (asking is off, or this system has none) the call is blocked without asking.
  [ -n "$program" ] || block_unasked "$(off_hint)" "$HARD_CACHE_SEC" "$way_out$(off_hint)"
  [ "$in_vscode" = 0 ] || vscode_alive || block_no_vscode

  # One dialog per session for session-scoped limits, one for each shared limit. Sub-agents of the
  # session share its lock and wait for the answer. The lock folder holds an owner file with the
  # owner's pid, a random token and its session; the owner renews the file's time every LOCK_HEARTBEAT_SEC while
  # it asks. A lock whose owner is dead, or whose heartbeat is older than LOCK_STALE_SEC, is taken
  # over: a pid alone is not enough, because after a crash the system may give the same pid to an
  # unrelated process. Same format as token-alert.js, so either one honours the other's lock.
  case "$scope" in day|month) lock="$STATE_DIR/ask-$scope.lock" ;; *) lock="$STATE_DIR/ask-$key.lock" ;; esac
  owner_file="$lock/owner"
  token="$(od -An -N8 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n')"
  [ -n "$token" ] || token="$$$RANDOM$RANDOM"
  claim() { make_lock "$lock" "$$ $token $sid"; }
  take_lock() {
    claim && return 0
    lock_stale "$lock" || return 1
    if mv "$lock" "$lock.stale.$$" 2>/dev/null; then
      # An owner that ends in any orderly way releases its lock. One that died holding it was killed
      # while it asked, so the open question counts as Stop for its session, as the trap below
      # records it.
      read_owner "$lock.stale.$$"
      if [ -n "$owner_sid" ] && [ "$owner_sid" != none ] && ! pid_alive "$owner_pid"; then
        state_id "$owner_sid"
        echo unanswered > "$STATE_DIR/stopped-$state_key"
        log "hard stop: the hook that asked in session $owner_sid was ended before an answer; recorded as Stop"
      fi
      rm -rf "$lock.stale.$$"
    fi
    claim
  }

  owned=0
  if take_lock; then
    owned=1
  else
    # Another process is asking for the same scope: wait for its answer.
    while (( SECONDS < HARD_ASK_TIMEOUT + 10 )); do
      sleep 1
      take_lock && { owned=1; break; }
    done
  fi
  if [ "$owned" != 1 ]; then
    allowed "$scope" && allow_now
    [ -e "$stopped" ] && deny_stopped
    deny_busy
  fi

  child=""
  dog=""
  beat=""
  answer_file="$STATE_DIR/.answer.$$"
  ask_id=""
  [ "$in_vscode" = 1 ] && ask_id="$(od -An -N16 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n')"
  ask_file="$STATE_DIR/vscode-ask-$ask_id.json"
  answer_json="$STATE_DIR/vscode-answer-$ask_id.json"
  release() {
    [ -n "$beat" ] && kill "$beat" 2>/dev/null
    [ -n "$dog" ] && kill "$dog" 2>/dev/null
    [ -n "$child" ] && kill "$child" 2>/dev/null
    beat=""; dog=""; child=""
    rm -f "$answer_file"
    [ -n "$ask_id" ] && rm -rf "$ask_file" "$answer_json"
    # Only an own lock: a lock that was taken over as stale belongs to someone else now.
    read_owner "$lock"
    [ "$owner_token" = "$token" ] && rm -rf "$lock"
    return 0
  }
  trap release EXIT
  # Copilot CLI ends a hook that runs too long: take the dialog down and count it as Stop.
  trap 'release; trap - EXIT; echo unanswered > "$stopped"; deny_stopped' TERM INT HUP
  ( while sleep "$LOCK_HEARTBEAT_SEC"; do touch "$owner_file" 2>/dev/null || exit 0; done ) </dev/null >/dev/null 2>&1 &
  beat=$!

  # Re-check with the lock held: the dialog that just closed may have answered for this scope.
  allowed "$scope" && allow_now
  [ -e "$stopped" ] && deny_stopped
  # Not enough time left before Copilot CLI's hook timeout to show a full dialog.
  (( HOOK_BUDGET_SEC - SECONDS > HARD_ASK_TIMEOUT )) || deny_no_time
  [ "$in_vscode" = 0 ] || vscode_alive || block_no_vscode

  folder="$(folder_name)"
  log "hard stop asked ($scope, session $sid): $reason $spent"
  if [ "$in_vscode" = 1 ]; then
    ask_vscode "$reason $spent" "$button"
  else
    d_title="$TITLE: hard stop"
    where=""
    [ -n "$folder" ] && where=$'\n'"Folder: $folder"
    d_text="$reason"$'\n\n'"$spent$where"$'\n\n'"$scope_text No answer in $HARD_ASK_TIMEOUT seconds stops this session."
    asked_at=$SECONDS
    # Without --default-cancel Enter would press Allow in zenity.
    case "$program" in
      osascript) "$OSASCRIPT" -e "$(osa_dialog "$HARD_ASK_TIMEOUT")" "$d_title" "$d_text" "$button" </dev/null > "$answer_file" 2>/dev/null & ;;
      zenity) "$ZENITY" --question --default-cancel --no-markup --title "$d_title" --text "$d_text" --ok-label "$button" --cancel-label Stop --timeout "$HARD_ASK_TIMEOUT" </dev/null > "$answer_file" 2>/dev/null & ;;
      kdialog) "$KDIALOG" --title "$d_title" --warningyesno "$d_text" --yes-label "$button" --no-label Stop </dev/null > "$answer_file" 2>/dev/null & ;;
    esac
    child=$!
    # The dialog's own timeout is not trusted alone (kdialog has none): give up a little later in any case.
    ( sleep $(( HARD_ASK_TIMEOUT + 5 )); kill "$child" 2>/dev/null ) </dev/null >/dev/null 2>&1 &
    dog=$!
    wait "$child"
    code=$?
    child=""
    # Output or an exit code the program never gives for an answer means it did not run ("failed"):
    # the call is blocked, but that is not a choice the user made.
    answer=failed
    case "$program" in
      osascript)
        out="$(cat "$answer_file" 2>/dev/null)"
        case "$out" in *"gave up:true"*) answer=unanswered ;; *"button returned:Allow"*) answer=allow ;; *"button returned:"*) answer=stop ;; esac
        ;;
      zenity) case "$code" in 0) answer=allow ;; 1) answer=stop ;; 5) answer=unanswered ;; esac ;;    # 1 Stop or closed, 5 timed out
      kdialog) case "$code" in 0) answer=allow ;; 1|2) answer=stop ;; esac ;;
    esac
    # Ended by the timer above: unanswered.
    [ "$answer" = failed ] && (( SECONDS - asked_at >= HARD_ASK_TIMEOUT )) && answer=unanswered
    code="exit code $code"
  fi

  if [ "$answer" = lifted ]; then
    log "hard stop: allowed by an answer in another session ($scope, session $sid)"
    allow_now
  fi
  case "$answer" in allow|allow-session|allow-all)
    lifted() { # credits used, limit
      if [ "$forever" = 1 ]; then printf 999999999999; else plain "$(LC_ALL=C awk -v a="$1" -v r="$step_cr" 'BEGIN { printf "%.9f", a + r }')"; fi
      printf '|%s' "$(terms "$2")"
    }
    # The system dialog and "allow" lift the day and month limits for every session.
    own=""; who=""
    case "$answer" in allow-session) own="-$key"; who=" (this session)" ;; allow-all) who=" (all sessions)" ;; esac
    case "$scope" in
      session)
        if [ "$answer" = allow-all ]; then write_state "$STATE_DIR/allow-session-all" "$today|$(lifted "$sess_cr" "$HARD_SESSION")"
        else write_state "$STATE_DIR/allow-session-$key" "$(lifted "$sess_cr" "$HARD_SESSION")"; fi
        ;;
      day)     write_state "$STATE_DIR/allow-day$own" "$today|$(lifted "$day_cr" "$HARD_DAY")" ;;
      month)   write_state "$STATE_DIR/allow-month$own" "$cycle_key|$(lifted "$month_cr" "$HARD_MONTH")" ;;
      prompt)  write_state "$STATE_DIR/allow-prompt-$key" "$prompt_start|$(lifted "$prompt_cr" "$HARD_PROMPT")" ;;
      effort)  write_state "$STATE_DIR/allow-effort-$key" 1 ;;
    esac
    # Denials cached for other sessions and sub-agents are decided again.
    for f in "$STATE_DIR"/hard-*; do
      case "${f##*/}" in hard-notified-*) ;; *) rm -f "$f" ;; esac
    done
    log "hard stop: allowed ($scope, session $sid): $button$who"
    allow_now
    ;;
  esac
  if [ "$answer" = gone ]; then
    log "hard stop: VS Code was closed before an answer; blocking without asking ($scope, session $sid)"
    block_no_vscode
  fi
  if [ "$answer" = failed ]; then
    log "hard stop: the dialog could not be shown ($code); blocking without asking ($scope, session $sid)"
    block_unasked "The confirmation dialog could not be shown. " "$HARD_CACHE_SEC" "The question could not be shown. $way_out"
  fi
  if [ "$answer" = unanswered ]; then
    echo unanswered > "$stopped"
    log "hard stop: no answer, stopped ($scope, session $sid)"
  else
    : > "$stopped"
    log "hard stop: stopped ($scope, session $sid)"
  fi
  deny_stopped
fi

# percent USED BUDGET PARTS: whole percent of BUDGET / PARTS, rounded down: 100 means that the budget is
# used up. In whole nano-credits, so that no rounding of the amounts can reach a level early.
percent() {
  awk -v a="$1" -v b="$2" -v p="$3" 'BEGIN { d = int(b * 1e9 + 0.5); printf "%.0f", (d > 0 ? int(int(a * 1e9 + 0.5) * p * 100 / d) : 0) }'
}
day_budget="$(plain "$(LC_ALL=C awk -v m="$MONTHLY_BUDGET" -v w="$WORKDAYS" 'BEGIN { printf "%.9f", m / w }')")"
month_pct=$(percent "$month_cr" "$MONTHLY_BUDGET" 1)
day_pct=$(percent "$day_cr" "$MONTHLY_BUDGET" "$WORKDAYS")

summary() {
  printf 'Today:   %s credits (%s) — %s%% of daily budget %s, %s calls\n' \
    "$(spent_text "$day_cr")" "$(usd "$day_cr")" "$day_pct" "$(amount "$day_budget")" "$(num "$day_calls")"
  printf 'Month:   %s / %s credits (%s) — %s%%\n' \
    "$(spent_text "$month_cr")" "$(amount "$MONTHLY_BUDGET")" "$(usd "$month_cr")" "$month_pct"
  if [ -n "$session_id" ] && [ "$chat" = 0 ]; then
    printf 'Session: %s credits (%s), %s calls, effort %s\n' \
      "$(spent_text "$sess_cr")" "$(usd "$sess_cr")" "$sess_calls" "$effort"
  fi
  if [ "$HARD_STOP" = "1" ]; then
    if (( HARD_PAUSED_UNTIL > now )); then
      printf 'Hard stops: paused until %s\n' "${paused_at/T/ }"
    else
      printf 'Hard stops: prompt %s · session %s · day %s · month %s credits (0 = off)\n' "$(plain "$HARD_PROMPT")" "$(plain "$HARD_SESSION")" "$(plain "$HARD_DAY")" "$(plain "$HARD_MONTH")"
    fi
  fi
}

# Returns the highest level in the list that pct has reached, or 0.
highest_level() {
  local p=$1; shift
  local hit=0 l
  for l in "$@"; do (( p >= l )) && hit=$l; done
  echo "$hit"
}

case "$EVENT" in
  report)
    summary
    exit 0
    ;;
  popup)
    if [ "$SYSTEM_ALERTS" = 1 ]; then popup "Copilot usage" "$(summary)" 0; else summary; fi
    exit 0
    ;;
esac

month_key="$STATE_DIR/month-$cycle_key"
day_key="$STATE_DIR/day-$today"

m_level=$(highest_level "$month_pct" "${MONTH_LEVELS[@]}")
m_prev="$(read_level "$month_key" "$MONTHLY_BUDGET")"
d_level=$(highest_level "$day_pct" "${DAY_LEVELS[@]}")
d_prev="$(read_level "$day_key" "$day_budget")"

# With system alerts off VS Code announces these: a marker here would tell it they were shown.
if [ "$SYSTEM_ALERTS" = 0 ]; then
  :
elif (( m_level > m_prev )); then
  write_level "$month_key" "$m_level" "$(plain "$MONTHLY_BUDGET")"
  (( d_level > d_prev )) && write_level "$day_key" "$d_level" "$day_budget"   # one popup covers both
  log "month ${m_level}% reached: $(fixed "$month_cr" 2) credits"
  [ "$POPUPS" = "1" ] && popup "Copilot: ${m_level}% of monthly AI credits used" "$(summary)" 0
elif (( d_level > d_prev )); then
  write_level "$day_key" "$d_level" "$day_budget"
  log "day ${d_level}% reached: $(fixed "$day_cr" 2) credits"
  [ "$POPUPS" = "1" ] && popup "Copilot: ${d_level}% of today's budget used" "$(summary)" 0
fi

# Max reasoning effort was the main cost driver; remind once per session.
session_file_key
if [ "$SYSTEM_ALERTS" = 1 ] && [ "$MAX_EFFORT_NOTICE" = "1" ] && [ -n "$session_id" ] && [ "$effort" = "max" ] && [ ! -e "$STATE_DIR/max-$state_key" ]; then
  : > "$STATE_DIR/max-$state_key"
  notify "Copilot: reasoning effort is MAX" "This session runs on max effort, the most expensive setting. Consider High or Auto."
fi

if [ "$EVENT" = "sessionEnd" ] && [ -n "$session_id" ] && [ "$chat" = 0 ] && [ "$SESSION_SUMMARY" = "1" ]; then
  s_cost="$(spent_text "$sess_cr") credits ($(usd "$sess_cr"))"
  s_text="Today $(spent_text "$day_cr") cr ($(usd "$day_cr")) · Month $(spent_text "$month_cr")/$(amount "$MONTHLY_BUDGET") ($(usd "$month_cr"))"
  if [ "$SYSTEM_ALERTS" = 1 ]; then notify "Copilot session cost: $s_cost" "$s_text"; else session_end_notice "$s_cost" "$s_text"; fi
fi
end_session
cleanup "$today"

exit 0
