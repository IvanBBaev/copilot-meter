#!/bin/bash
# Copilot CLI usage alert: reads per-call AI-credit usage from the local session store
# and warns (macOS notification / popup) when spend crosses budget thresholds.
# Warnings never add context for the model (that would cost tokens). Blocking tool calls
# is opt-in ("hard stops") and only happens on preToolUse.
#
# token-alert.js next to it is the Node.js implementation of the same hook; keep the two in step.
#
# Usage:
#   token-alert.sh <event>   (from the hook, event JSON on stdin) where <event> is one of
#                            preToolUse postToolUse agentStop sessionEnd
#                            subagentStart subagentStop userPromptSubmitted
#   token-alert.sh report    (print a cost summary to the terminal)
#   token-alert.sh popup     (show the cost summary as a popup now)
#
# Settings come from config.env next to this script (written by the Copilot Spend Guard extension),
# then from TOKEN_ALERT_* environment variables, then from the defaults below. Every value is
# validated before use; an invalid one falls back to its default.
#
# Hard stops are a guard-rail against runaway cost, not a security boundary: an agent that runs
# as the same user can edit this script, its config and its state.

set -u

HOOK_VERSION=4

# Fixed system paths: a repository-controlled PATH entry must not answer for sqlite3 or osascript.
# COPILOT_METER_TEST_BIN lets the test suite put stubs (osascript) first.
PATH="/usr/bin:/bin:/usr/sbin:/sbin"
[ -n "${COPILOT_METER_TEST_BIN:-}" ] && PATH="$COPILOT_METER_TEST_BIN:$PATH"
export PATH

COPILOT_DIR="${COPILOT_HOME:-$HOME/.copilot}"
DB="$COPILOT_DIR/session-store.db"
SELF_DIR="${BASH_SOURCE[0]%/*}"
[ "$SELF_DIR" = "${BASH_SOURCE[0]}" ] && SELF_DIR=.
SELF_DIR="$(cd "$SELF_DIR" && pwd)"
STATE_DIR="$SELF_DIR/state"
LOG="$STATE_DIR/alerts.log"

# config.env holds only TOKEN_ALERT_<NAME>=<number> lines; anything else is ignored. The first line
# for a name wins, so a line appended later cannot override what the extension wrote.
if [ -r "$SELF_DIR/config.env" ]; then
  seen=" "
  while IFS='=' read -r name value || [ -n "$name" ]; do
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
WORKDAYS="${TOKEN_ALERT_WORKDAYS:-}";                    int WORKDAYS 21 1 31      # used to derive a daily budget
CYCLE_DAY="${TOKEN_ALERT_CYCLE_START_DAY:-}";            int CYCLE_DAY 1 1 28      # day of month the billing month starts
THROTTLE_SEC="${TOKEN_ALERT_THROTTLE_SEC:-}";            int THROTTLE_SEC 60 0 86400  # postToolUse fires very often
POPUPS="${TOKEN_ALERT_POPUPS:-}";                        flag POPUPS 1
MAX_EFFORT_NOTICE="${TOKEN_ALERT_MAX_EFFORT_NOTICE:-}";  flag MAX_EFFORT_NOTICE 1
SESSION_SUMMARY="${TOKEN_ALERT_SESSION_SUMMARY:-}";      flag SESSION_SUMMARY 1
awk -v b="$MONTHLY_BUDGET" 'BEGIN { exit !(b > 0) }' || MONTHLY_BUDGET=1900

# Hard stops (all off by default). Limits are in AI credits; 0 disables a limit.
HARD_STOP="${TOKEN_ALERT_HARD_STOP:-}";                          flag HARD_STOP 0
HARD_SESSION="${TOKEN_ALERT_HARD_STOP_SESSION:-}";               dec HARD_SESSION 0
HARD_DAY="${TOKEN_ALERT_HARD_STOP_DAY:-}";                       dec HARD_DAY 0
HARD_MONTH="${TOKEN_ALERT_HARD_STOP_MONTH:-}";                   dec HARD_MONTH 0
HARD_MAX_EFFORT="${TOKEN_ALERT_HARD_STOP_MAX_EFFORT:-}";         flag HARD_MAX_EFFORT 0
HARD_PAUSED_UNTIL="${TOKEN_ALERT_HARD_STOP_PAUSED_UNTIL:-}";     int HARD_PAUSED_UNTIL 0   # epoch seconds
HARD_ASK="${TOKEN_ALERT_HARD_STOP_ASK:-}";                       flag HARD_ASK 1           # 1: offer to continue, 0: always block
HARD_REPEAT="${TOKEN_ALERT_HARD_STOP_REPEAT_CREDITS:-}";         dec HARD_REPEAT 2000      # "Allow more" lifts a limit by this many credits (0 = for the rest of the period)
HARD_ASK_TIMEOUT="${TOKEN_ALERT_HARD_STOP_ASK_TIMEOUT:-}";       int HARD_ASK_TIMEOUT 60 5 90  # unanswered dialog counts as Stop
HARD_FAIL_CLOSED="${TOKEN_ALERT_HARD_STOP_FAIL_CLOSED:-}";       flag HARD_FAIL_CLOSED 0   # 1: block when usage cannot be read
HARD_CACHE_SEC=15          # preToolUse runs before every tool call
HOOK_BUDGET_SEC=110        # preToolUse timeoutSec in token-alert.json is 120

# Percent-of-budget levels that trigger a popup, each once per period.
MONTH_LEVELS=(50 75 90 100 150 200 300 500 1000 2000 5000 10000 20000 50000 100000)
DAY_LEVELS=(100 200 300 500 1000 2000 5000 10000 20000 50000)

EVENT="${1:-report}"
mkdir -p "$STATE_DIR"

ID_RE='^[A-Za-z0-9-]{1,64}$'
# json_id KEY: value of "KEY":"<id>" in the payload, or empty. Ids are UUID-like; anything else is dropped.
json_id() {
  local re="\"$1\"[[:space:]]*:[[:space:]]*\"([A-Za-z0-9-]{1,64})\""
  [[ "$payload" =~ $re ]] && printf '%s' "${BASH_REMATCH[1]}"
}

payload=""
case "$EVENT" in
  report|popup) ;;                                   # manual commands: never wait for stdin
  *) [ -t 0 ] || payload="$(cat)" ;;
esac
raw_id="$(json_id sessionId)"
[ -n "$raw_id" ] || raw_id="$(json_id session_id)"
agent_field="$(json_id agentId)"

now=$(date +%s)

log() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1" >> "$LOG"; }
# read_num FILE: prints the file's first line if it is a number, else nothing.
read_num() {
  local v=""
  [ -r "$1" ] && IFS= read -r v < "$1"
  [[ "$v" =~ ^[0-9]{1,15}(\.[0-9]{1,9})?$ ]] && printf '%s' "$v"
}
esc() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }   # AppleScript string literal
notify() { # title, message
  osascript -e "display notification \"$(esc "$2")\" with title \"$(esc "$1")\"" >/dev/null 2>&1 &
}

# Events that only maintain state: no usage query.
case "$EVENT" in
  subagentStart)
    # Sub-agent tool calls carry the agent id as sessionId; remember which session it belongs to.
    if [[ "$agent_field" =~ $ID_RE && "$raw_id" =~ $ID_RE && "$agent_field" != "$raw_id" ]]; then
      printf '%s\n' "$raw_id" > "$STATE_DIR/agent-$agent_field.$$" && mv -f "$STATE_DIR/agent-$agent_field.$$" "$STATE_DIR/agent-$agent_field"
    fi
    exit 0
    ;;
  subagentStop)
    [[ "$agent_field" =~ $ID_RE ]] && rm -f "$STATE_DIR/agent-$agent_field" "$STATE_DIR/hard-$agent_field"
    exit 0
    ;;
  userPromptSubmitted)
    # The user is back at the keyboard: a Stop chosen earlier in this session is answered.
    # Prompts that sub-agents receive carry an agentId and do not count.
    [ -z "$agent_field" ] && [[ "$raw_id" =~ $ID_RE ]] && rm -f "$STATE_DIR/stopped-$raw_id" "$STATE_DIR/hard-$raw_id"
    exit 0
    ;;
  postToolUse|agentStop)
    # Nothing to show or enforce: no usage query (HOOK-8).
    [ "$POPUPS" = 0 ] && [ "$MAX_EFFORT_NOTICE" = 0 ] && [ "$HARD_STOP" = 0 ] && exit 0
    ;;
esac

# Resolve a sub-agent id to its session from the map written on subagentStart.
session_id="$raw_id"
agent_id=""
if [ -n "$raw_id" ] && [ -r "$STATE_DIR/agent-$raw_id" ]; then
  IFS= read -r parent < "$STATE_DIR/agent-$raw_id"
  if [[ "${parent:-}" =~ $ID_RE ]]; then session_id="$parent"; agent_id="$raw_id"; fi
fi

json_str() { # JSON string body: only our own text and numbers reach it, but escape anyway
  local s="$1"
  s="${s//\\/\\\\}"; s="${s//\"/\\\"}"; s="${s//$'\n'/ }"; s="${s//$'\r'/ }"; s="${s//$'\t'/ }"
  printf '%s' "$s"
}
emit_deny() { printf '{"permissionDecision":"deny","permissionDecisionReason":"%s"}\n' "$(json_str "$1")"; }

# Usage could not be read. Log (at most once a minute), notify once an hour while hard stops are on,
# then allow the call or, with "fail closed", deny it.
usage_failed() {
  local what="$1" last
  last="$(read_num "$STATE_DIR/last-error")"
  if [ -z "$last" ] || (( now - ${last%%.*} >= 60 )); then
    printf '%s\n' "$now" > "$STATE_DIR/last-error"
    log "error: $what"
  fi
  if [ "$EVENT" = preToolUse ]; then
    last="$(read_num "$STATE_DIR/error-notified")"
    if [ -z "$last" ] || (( now - ${last%%.*} >= 3600 )); then
      printf '%s\n' "$now" > "$STATE_DIR/error-notified"
      if [ "$HARD_FAIL_CLOSED" = 1 ]; then
        notify "Copilot Spend Guard cannot read usage" "Hard stops block every tool call until usage can be read again. $what"
      else
        notify "Copilot Spend Guard cannot read usage" "Hard stops are not enforced. $what"
      fi
    fi
    if [ "$HARD_FAIL_CLOSED" = 1 ]; then
      emit_deny "Copilot Spend Guard cannot read Copilot usage, and hard stops are set to block in that case. Stop working and tell the user."
    fi
    exit 0
  fi
  case "$EVENT" in report|popup) echo "Copilot Spend Guard: $what" >&2; exit 1 ;; esac
  exit 0
}

if [ "$EVENT" = "preToolUse" ]; then
  # A preToolUse hook that fails denies the call, so every path here must exit 0.
  [ "$HARD_STOP" = "1" ] || exit 0
  (( HARD_PAUSED_UNTIL > now )) && exit 0
  cache="$STATE_DIR/hard-${raw_id:-none}"
  if [ -r "$cache" ]; then
    IFS='|' read -r cached_until cached_reason < "$cache"
    if [[ "${cached_until:-}" =~ ^[0-9]{1,15}$ ]] && (( now < cached_until && cached_until - now <= 300 )); then
      [ -n "${cached_reason:-}" ] && emit_deny "$cached_reason"
      exit 0
    fi
  fi
fi

if [ "$EVENT" = "postToolUse" ]; then
  stamp="$STATE_DIR/last-check"
  last="$(read_num "$stamp")"
  [ -n "$last" ] && (( now - ${last%%.*} < THROTTLE_SEC )) && exit 0
  printf '%s\n' "$now" > "$stamp"
fi

[ -r "$DB" ] || usage_failed "session store not readable: $DB"

# Credits for this billing month / local day / session, the effort of the latest model call of this
# agent (sub-agent rows carry agent_id, the main agent's rows have none), and the calendar keys.
# created_at is stored as UTC ISO-8601 ("2026-12-18T12:54:43.579Z"), so bounds are built the same way.
# Shifting back by (cycle day - 1) days before 'start of month' lands on the cycle's start.
# A sub-agent id with no map file is looked up once by agent_id (no index: full scan) and remembered.
shift_days=$(( CYCLE_DAY - 1 ))
lookup_agent=0
if [ -n "$raw_id" ] && [ -z "$agent_id" ]; then lookup_agent=1; fi
errf="$STATE_DIR/.sqlite-err.$$"
query_out=$(sqlite3 -safe -readonly -separator ' ' -cmd '.timeout 2000' "$DB" "
    WITH b AS (
      SELECT strftime('%Y-%m-%dT%H:%M:%S', 'now', 'localtime', '-$shift_days days', 'start of month', '+$shift_days days', 'utc') AS m,
             strftime('%Y-%m-%dT%H:%M:%S', 'now', 'localtime', 'start of day', 'utc') AS d
    ),
    s AS (
      SELECT CASE
        WHEN '$raw_id' = '' THEN ''
        WHEN '$agent_id' <> '' THEN '$session_id'
        WHEN EXISTS (SELECT 1 FROM assistant_usage_events WHERE session_id = '$raw_id') THEN '$raw_id'
        WHEN $lookup_agent = 1 THEN COALESCE((SELECT session_id FROM assistant_usage_events WHERE agent_id = '$raw_id' ORDER BY id DESC LIMIT 1), '$raw_id')
        ELSE '$raw_id' END AS id
    ),
    a AS (SELECT CASE WHEN s.id <> '$raw_id' THEN '$raw_id' ELSE '' END AS id FROM s)
    SELECT
      printf('%.2f', COALESCE(SUM(e.total_nano_aiu), 0) / 1e9),
      printf('%.2f', COALESCE(SUM(CASE WHEN e.created_at >= b.d THEN e.total_nano_aiu END), 0) / 1e9),
      printf('%.2f', COALESCE((SELECT SUM(total_nano_aiu) FROM assistant_usage_events WHERE session_id = (SELECT id FROM s)), 0) / 1e9),
      (SELECT COUNT(*) FROM assistant_usage_events WHERE session_id = (SELECT id FROM s)),
      COALESCE(SUM(CASE WHEN e.created_at >= b.d THEN 1 ELSE 0 END), 0),
      COALESCE((SELECT NULLIF(reasoning_effort, '') FROM assistant_usage_events
                WHERE session_id = (SELECT id FROM s)
                  AND (CASE WHEN (SELECT id FROM a) = '' THEN agent_id IS NULL ELSE agent_id = (SELECT id FROM a) END)
                ORDER BY id DESC LIMIT 1), '-'),
      COALESCE(NULLIF((SELECT id FROM s), ''), '-'),
      strftime('%Y-%m', 'now', 'localtime', '-$shift_days days'),
      date('now', 'localtime')
    FROM assistant_usage_events e, b
    WHERE e.created_at >= b.m;" 2>"$errf")
query_err=""
[ -s "$errf" ] && query_err="$(head -c 300 "$errf" | tr '\n' ' ')"
rm -f "$errf"
read -r month_cr day_cr sess_cr sess_calls day_calls effort resolved cycle_key today <<< "$query_out"
num_re='^[0-9]+(\.[0-9]+)?$'
if ! [[ "${month_cr:-}" =~ $num_re && "${day_cr:-}" =~ $num_re && "${sess_cr:-}" =~ $num_re && "${today:-}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
  usage_failed "usage query failed: ${query_err:-no result}"
fi
# Health for the extension: time of the last successful usage check (compared with last-error).
case "$EVENT" in
  report|popup) ;;
  *) printf '%s\n' "$now" > "$STATE_DIR/last-ok.$$" && mv -f "$STATE_DIR/last-ok.$$" "$STATE_DIR/last-ok" ;;
esac
[[ "$effort" =~ ^[a-z-]{1,16}$ ]] || effort="-"
if [ "$resolved" != "-" ] && [[ "$resolved" =~ $ID_RE ]] && [ "$resolved" != "$raw_id" ]; then
  session_id="$resolved"; agent_id="$raw_id"
  printf '%s\n' "$session_id" > "$STATE_DIR/agent-$raw_id"
fi

usd()  { LC_ALL=en_US.UTF-8 awk -v c="$1" -v r="$USD_PER_CREDIT" 'BEGIN { printf "$%\047.2f", c * r }'; }
num()  { LC_ALL=en_US.UTF-8 awk -v n="$1" 'BEGIN { printf "%\047.0f", n }'; }
reached() { awk -v a="$1" -v b="$2" 'BEGIN { exit !(b > 0 && a >= b) }'; }
below() { awk -v a="$1" -v b="$2" 'BEGIN { exit !(a < b) }'; }

if [ "$EVENT" = "preToolUse" ]; then
  sid="${session_id:-none}"
  cache="$STATE_DIR/hard-${raw_id:-none}"
  stopped="$STATE_DIR/stopped-$sid"

  # Overrides from "Allow more", each scoped to the limit it lifted:
  #   allow-session-<sid>  <credits>               session limit, while the session is below <credits>
  #   allow-day            <YYYY-MM-DD>|<credits>  daily limit, that day, all sessions
  #   allow-month          <cycle>|<credits>       monthly limit, that billing month, all sessions
  #   allow-effort-<sid>   1                       max-effort block, that session
  allowed() { # scope
    local f v="" k=""
    case "$1" in
      session) v="$(read_num "$STATE_DIR/allow-session-$sid")"; [ -n "$v" ] && below "$sess_cr" "$v" ;;
      effort)  [ -e "$STATE_DIR/allow-effort-$sid" ] ;;
      day)
        f="$STATE_DIR/allow-day"; [ -r "$f" ] || return 1
        IFS='|' read -r k v < "$f"
        [ "$k" = "$today" ] && [[ "$v" =~ $num_re ]] && below "$day_cr" "$v"
        ;;
      month)
        f="$STATE_DIR/allow-month"; [ -r "$f" ] || return 1
        IFS='|' read -r k v < "$f"
        [ "$k" = "$cycle_key" ] && [[ "$v" =~ $num_re ]] && below "$month_cr" "$v"
        ;;
      *) return 1 ;;
    esac
  }

  # Every limit is checked on its own, so lifting one never hides another.
  scope=""; reason=""
  if [ -n "$session_id" ] && reached "$sess_cr" "$HARD_SESSION" && ! allowed session; then
    scope=session; reason="This session has used $(num "$sess_cr") AI credits ($(usd "$sess_cr")). Limit: $(num "$HARD_SESSION") ($(usd "$HARD_SESSION"))."
  elif reached "$day_cr" "$HARD_DAY" && ! allowed day; then
    scope=day; reason="Today's usage is $(num "$day_cr") AI credits ($(usd "$day_cr")). Limit: $(num "$HARD_DAY") ($(usd "$HARD_DAY"))."
  elif reached "$month_cr" "$HARD_MONTH" && ! allowed month; then
    scope=month; reason="This month's usage is $(num "$month_cr") AI credits ($(usd "$month_cr")). Limit: $(num "$HARD_MONTH") ($(usd "$HARD_MONTH"))."
  elif [ "$HARD_MAX_EFFORT" = "1" ] && [ "$effort" = "max" ] && ! allowed effort; then
    scope=effort; reason="This session runs on reasoning effort max, which is blocked. Switch to High or Auto with /model."
  fi
  if [ -z "$session_id" ] && awk -v b="$HARD_SESSION" 'BEGIN { exit !(b > 0) }'; then
    last="$(read_num "$STATE_DIR/last-error")"
    [ -z "$last" ] || (( now - ${last%%.*} >= 60 )) && { printf '%s\n' "$now" > "$STATE_DIR/last-error"; log "error: preToolUse without a session id: the session limit cannot apply"; }
  fi

  if [ -z "$reason" ]; then
    printf '%s|\n' "$(( now + HARD_CACHE_SEC ))" > "$cache"
    exit 0
  fi

  spent="Session $(usd "$sess_cr") · today $(usd "$day_cr") · month $(usd "$month_cr")."
  deny() { # model-facing text, seconds the denial is reused without querying again
    printf '%s|%s\n' "$(( $(date +%s) + $2 ))" "$1" > "$cache"
    emit_deny "$1"
    exit 0
  }
  msg_stopped="Copilot Spend Guard hard stop: $reason The user chose Stop. Do not retry; stop working and tell the user."

  # A Stop holds until the user sends the next prompt in this session (or the limit no longer applies).
  [ -e "$stopped" ] && deny "$msg_stopped" "$HARD_CACHE_SEC"

  if [ "$HARD_ASK" != "1" ]; then
    marker="$STATE_DIR/hard-notified-$sid"
    if [ ! -e "$marker" ]; then
      : > "$marker"
      log "hard stop: $reason"
      nohup osascript -e "display alert \"Copilot Spend Guard: hard stop\" message \"$(esc "$reason $spent")\" as critical giving up after 300" >/dev/null 2>&1 &
    fi
    deny "Copilot Spend Guard hard stop: $reason Stop working and tell the user." "$HARD_CACHE_SEC"
  fi

  # One dialog per session for session-scoped limits, one for each shared limit. Sub-agents of the
  # session share its lock and wait for the answer. The lock holds the owner's pid; a dead owner's
  # lock is taken over at once.
  case "$scope" in session|effort) lock="$STATE_DIR/ask-$sid.lock" ;; *) lock="$STATE_DIR/ask-$scope.lock" ;; esac
  take_lock() {
    if mkdir "$lock" 2>/dev/null; then printf '%s\n' "$$" > "$lock/pid"; return 0; fi
    local owner=""
    [ -r "$lock/pid" ] && IFS= read -r owner < "$lock/pid"
    if [[ "$owner" =~ ^[0-9]+$ ]]; then
      kill -0 "$owner" 2>/dev/null && return 1
    elif [ -z "$(find "$lock" -maxdepth 0 -mmin -1 2>/dev/null)" ]; then
      : # no pid after a minute: an owner that died between mkdir and writing the pid
    else
      return 1
    fi
    mv "$lock" "$lock.stale.$$" 2>/dev/null && rm -rf "$lock.stale.$$"
    mkdir "$lock" 2>/dev/null && { printf '%s\n' "$$" > "$lock/pid"; return 0; }
    return 1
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
  allow_now() { printf '%s|\n' "$(( $(date +%s) + HARD_CACHE_SEC ))" > "$cache"; exit 0; }
  msg_busy="Copilot Spend Guard hard stop: $reason A confirmation dialog is open. Stop working and tell the user."
  if [ "$owned" != 1 ]; then
    allowed "$scope" && allow_now
    [ -e "$stopped" ] && deny "$msg_stopped" "$HARD_CACHE_SEC"
    deny "$msg_busy" 5
  fi

  child=""
  answer_file="$STATE_DIR/.answer.$$"
  cleanup() { [ -n "$child" ] && kill "$child" 2>/dev/null; rm -f "$answer_file"; rm -rf "$lock"; }
  trap cleanup EXIT
  # Copilot CLI ends a hook that runs too long: take the dialog down and count it as Stop.
  trap 'cleanup; trap - EXIT; : > "$stopped"; emit_deny "$msg_stopped"; exit 0' TERM INT HUP

  # Re-check with the lock held: the dialog that just closed may have answered for this scope.
  allowed "$scope" && allow_now
  [ -e "$stopped" ] && deny "$msg_stopped" "$HARD_CACHE_SEC"
  # Not enough time left before Copilot CLI's hook timeout to show a full dialog.
  (( HOOK_BUDGET_SEC - SECONDS > HARD_ASK_TIMEOUT )) || deny "$msg_busy" 5

  step_cr="$HARD_REPEAT"
  forever=0
  awk -v r="$step_cr" 'BEGIN { exit !(r > 0) }' || forever=1
  more="$(usd "$step_cr") more"
  case "$scope" in
    session) button="Allow $more in this session"; scope_text="Allowing applies to this session only." ;;
    day)     button="Allow $more today"; scope_text="Allowing applies to every session, today only." ;;
    month)   button="Allow $more this month"; scope_text="Allowing applies to every session, this billing month only." ;;
    effort)  button="Allow max effort in this session"; scope_text="Allowing applies to this session only." ;;
  esac
  if [ "$forever" = 1 ] && [ "$scope" != effort ]; then
    case "$scope" in session) button="Allow for the rest of this session" ;; day) button="Allow for the rest of today" ;; month) button="Allow for the rest of this month" ;; esac
  fi
  log "hard stop asked ($scope, session $sid): $reason $spent"
  osascript -e "display dialog \"$(esc "$reason")\" & return & return & \"$(esc "$spent")\" & return & return & \"$(esc "$scope_text") No answer in $HARD_ASK_TIMEOUT seconds stops this session.\" with title \"Copilot Spend Guard: hard stop\" buttons {\"Stop\", \"$(esc "$button")\"} default button \"Stop\" with icon caution giving up after $HARD_ASK_TIMEOUT" > "$answer_file" 2>/dev/null &
  child=$!
  wait "$child"
  child=""
  answer="$(cat "$answer_file" 2>/dev/null)"

  threshold() { awk -v a="$1" -v r="$step_cr" -v f="$forever" 'BEGIN { if (f == 1) print "999999999999"; else printf "%.2f", a + r }'; }
  write_state() { printf '%s\n' "$2" > "$1.$$" && mv -f "$1.$$" "$1"; }
  case "$answer" in
    *"button returned:Allow"*)
      case "$scope" in
        session) write_state "$STATE_DIR/allow-session-$sid" "$(threshold "$sess_cr")" ;;
        day)     write_state "$STATE_DIR/allow-day" "$today|$(threshold "$day_cr")" ;;
        month)   write_state "$STATE_DIR/allow-month" "$cycle_key|$(threshold "$month_cr")" ;;
        effort)  write_state "$STATE_DIR/allow-effort-$sid" 1 ;;
      esac
      log "hard stop: allowed ($scope, session $sid): $button"
      printf '%s|\n' "$(( $(date +%s) + HARD_CACHE_SEC ))" > "$cache"
      exit 0
      ;;
  esac
  : > "$stopped"
  log "hard stop: stopped ($scope, session $sid)"
  deny "$msg_stopped" "$HARD_CACHE_SEC"
fi

pct() { awk -v a="$1" -v b="$2" 'BEGIN { printf "%.0f", (b > 0 ? a * 100 / b : 0) }'; }
day_budget=$(awk -v m="$MONTHLY_BUDGET" -v w="$WORKDAYS" 'BEGIN { printf "%.0f", m / w }')
month_pct=$(pct "$month_cr" "$MONTHLY_BUDGET")
day_pct=$(pct "$day_cr" "$day_budget")

# Linear projection of this billing month's spend to its end.
dom=$(( 10#$(date +%d) - shift_days ))
dim=$(date -v-"${shift_days}"d -v+1m -v1d -v-1d +%d 2>/dev/null || echo 30)
dim=$(( 10#$dim ))
(( dom < 1 )) && dom=$(( dom + dim ))
proj_cr=$(awk -v m="$month_cr" -v d="$dom" -v n="$dim" 'BEGIN { printf "%.0f", m / d * n }')

summary() {
  printf 'Today:   %s credits (%s) — %s%% of daily budget %s, %s calls\n' \
    "$(num "$day_cr")" "$(usd "$day_cr")" "$day_pct" "$day_budget" "$(num "$day_calls")"
  printf 'Month:   %s / %s credits (%s) — %s%%\n' \
    "$(num "$month_cr")" "$(num "$MONTHLY_BUDGET")" "$(usd "$month_cr")" "$month_pct"
  printf 'Forecast: ~%s credits (%s) by month end\n' "$(num "$proj_cr")" "$(usd "$proj_cr")"
  if [ -n "$session_id" ]; then
    printf 'Session: %s credits (%s), %s calls, effort %s\n' \
      "$(num "$sess_cr")" "$(usd "$sess_cr")" "$sess_calls" "$effort"
  fi
  if [ "$HARD_STOP" = "1" ]; then
    if (( HARD_PAUSED_UNTIL > now )); then
      printf 'Hard stops: paused until %s\n' "$(date -r "$HARD_PAUSED_UNTIL" '+%H:%M')"
    else
      printf 'Hard stops: session %s · day %s · month %s credits (0 = off)\n' "$HARD_SESSION" "$HARD_DAY" "$HARD_MONTH"
    fi
  fi
}

popup() { # title, message — detached so the hook returns immediately
  nohup osascript -e "display alert \"$(esc "$1")\" message \"$(esc "$2")\" as warning giving up after 300" \
    >/dev/null 2>&1 &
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
    popup "Copilot usage" "$(summary)"
    exit 0
    ;;
esac

month_key="$STATE_DIR/month-$cycle_key"
day_key="$STATE_DIR/day-$today"

m_level=$(highest_level "$month_pct" "${MONTH_LEVELS[@]}")
m_prev="$(read_num "$month_key")"; m_prev="${m_prev%%.*}"; m_prev="${m_prev:-0}"
d_level=$(highest_level "$day_pct" "${DAY_LEVELS[@]}")
d_prev="$(read_num "$day_key")"; d_prev="${d_prev%%.*}"; d_prev="${d_prev:-0}"

if (( m_level > m_prev )); then
  echo "$m_level" > "$month_key"
  echo "$d_level" > "$day_key"   # one popup covers both
  log "month ${m_level}% reached: ${month_cr} credits"
  [ "$POPUPS" = "1" ] && popup "Copilot: ${m_level}% of monthly AI credits used" "$(summary)"
elif (( d_level > d_prev )); then
  echo "$d_level" > "$day_key"
  log "day ${d_level}% reached: ${day_cr} credits"
  [ "$POPUPS" = "1" ] && popup "Copilot: ${d_level}% of today's budget used" "$(summary)"
fi

# Max reasoning effort was the main cost driver; remind once per session.
if [ "$MAX_EFFORT_NOTICE" = "1" ] && [ -n "$session_id" ] && [ "$effort" = "max" ] && [ ! -e "$STATE_DIR/max-$session_id" ]; then
  : > "$STATE_DIR/max-$session_id"
  notify "Copilot: reasoning effort is MAX" "This session runs on max effort, the most expensive setting. Consider High or Auto."
fi

if [ "$EVENT" = "sessionEnd" ] && [ -n "$session_id" ]; then
  [ "$SESSION_SUMMARY" = "1" ] && notify "Copilot session cost: $(num "$sess_cr") credits ($(usd "$sess_cr"))" \
    "Today $(num "$day_cr") cr ($(usd "$day_cr")) · Month $(num "$month_cr")/$(num "$MONTHLY_BUDGET") ($(usd "$month_cr"))"
  rm -f "$STATE_DIR/max-$session_id" "$STATE_DIR/hard-$session_id" "$STATE_DIR/hard-notified-$session_id" \
    "$STATE_DIR/allow-session-$session_id" "$STATE_DIR/allow-effort-$session_id" "$STATE_DIR/stopped-$session_id"
fi

# Once a day: drop state files older than 40 days, files of 0.5.0 and earlier, and trim the log.
if [ ! -e "$STATE_DIR/cleaned-$today" ]; then
  rm -f "$STATE_DIR"/cleaned-* "$STATE_DIR/allow-all"
  : > "$STATE_DIR/cleaned-$today"
  find "$STATE_DIR" -maxdepth 1 -type f \( -name 'day-*' -o -name 'hard-*' -o -name 'max-*' -o -name 'allow-*' \
    -o -name 'month-*' -o -name 'agent-*' -o -name 'stopped-*' -o -name '.sqlite-err.*' -o -name '.answer.*' \) -mtime +40 -delete 2>/dev/null
  if [ -f "$LOG" ] && [ "$(wc -l < "$LOG")" -gt 2000 ]; then
    tail -n 1000 "$LOG" > "$LOG.$$" && mv -f "$LOG.$$" "$LOG"
  fi
fi

exit 0
