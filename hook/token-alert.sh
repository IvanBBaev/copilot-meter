#!/usr/bin/env bash
# Copilot CLI usage alert: reads per-call AI-credit usage from the local session store
# and warns (macOS notification / popup) when spend crosses budget thresholds.
# Warnings never add context for the model (that would cost tokens). Blocking tool calls
# is opt-in ("hard stops") and only happens on preToolUse.
#
# Usage:
#   token-alert.sh <preToolUse|postToolUse|agentStop|sessionEnd>   (from the hook, event JSON on stdin)
#   token-alert.sh report                                          (print a cost summary to the terminal)
#   token-alert.sh popup                                           (show the cost summary as a popup now)
#
# Settings come from config.env next to this script (written by the Copilot Spend Guard extension),
# then from TOKEN_ALERT_* environment variables, then from the defaults below.

set -u

COPILOT_DIR="${COPILOT_HOME:-$HOME/.copilot}"
DB="$COPILOT_DIR/session-store.db"
SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE_DIR="$SELF_DIR/state"
LOG="$STATE_DIR/alerts.log"

# config.env holds only TOKEN_ALERT_<NAME>=<number> lines; anything else is ignored.
if [ -r "$SELF_DIR/config.env" ]; then
  while IFS='=' read -r name value || [ -n "$name" ]; do
    value="${value%$'\r'}"
    [[ "$name" =~ ^TOKEN_ALERT_[A-Z_]+$ && "$value" =~ ^[0-9]+(\.[0-9]+)?$ ]] && export "$name=$value"
  done < "$SELF_DIR/config.env"
fi

MONTHLY_BUDGET="${TOKEN_ALERT_MONTHLY_BUDGET:-1900}"   # included AI credits per user per month
USD_PER_CREDIT="${TOKEN_ALERT_USD_PER_CREDIT:-0.01}"
WORKDAYS="${TOKEN_ALERT_WORKDAYS:-21}"                 # used to derive a daily budget
CYCLE_DAY="${TOKEN_ALERT_CYCLE_START_DAY:-1}"          # day of month the billing month starts
THROTTLE_SEC="${TOKEN_ALERT_THROTTLE_SEC:-60}"         # postToolUse fires very often
POPUPS="${TOKEN_ALERT_POPUPS:-1}"
MAX_EFFORT_NOTICE="${TOKEN_ALERT_MAX_EFFORT_NOTICE:-1}"
SESSION_SUMMARY="${TOKEN_ALERT_SESSION_SUMMARY:-1}"

# Hard stops (all off by default). Limits are in AI credits; 0 disables a limit.
HARD_STOP="${TOKEN_ALERT_HARD_STOP:-0}"
HARD_SESSION="${TOKEN_ALERT_HARD_STOP_SESSION:-0}"
HARD_DAY="${TOKEN_ALERT_HARD_STOP_DAY:-0}"
HARD_MONTH="${TOKEN_ALERT_HARD_STOP_MONTH:-0}"
HARD_MAX_EFFORT="${TOKEN_ALERT_HARD_STOP_MAX_EFFORT:-0}"
HARD_PAUSED_UNTIL="${TOKEN_ALERT_HARD_STOP_PAUSED_UNTIL:-0}"   # epoch seconds
HARD_ASK="${TOKEN_ALERT_HARD_STOP_ASK:-1}"                     # 1: offer to continue, 0: always block
HARD_REPEAT="${TOKEN_ALERT_HARD_STOP_REPEAT_CREDITS:-100000}"  # after Continue, ask again every N credits (0 = never)
HARD_CACHE_SEC=15                                               # preToolUse runs before every tool call
HARD_ASK_TIMEOUT="${TOKEN_ALERT_HARD_STOP_ASK_TIMEOUT:-60}"            # unanswered dialog counts as Stop
HARD_STOP_HOLD_SEC=60                                           # after Stop, deny without asking again

# Percent-of-budget levels that trigger a popup, each once per period.
MONTH_LEVELS=(50 75 90 100 150 200 300 500 1000 2000 5000 10000 20000 50000 100000)
DAY_LEVELS=(100 200 300 500 1000 2000 5000 10000 20000 50000)

EVENT="${1:-report}"
mkdir -p "$STATE_DIR"

payload=""
if [ ! -t 0 ]; then payload="$(cat)"; fi
# Validate before shell command substitution can strip trailing newlines.
session_id="$(printf '%s' "$payload" | jq -rs '
  select(length == 1) | .[0] | (.sessionId // .session_id) | strings |
  select(test("\\A[A-Za-z0-9-]{1,64}\\z"))
' 2>/dev/null)"
# Keep ordinary lowercase IDs compatible. Escape reserved names and case
# variants so they cannot alias other state on case-insensitive volumes.
state_id="$session_id"
case "$session_id" in
  all|none|notified-*|*[A-Z]*) state_id=".$(printf '%s' "$session_id" | od -v -An -tx1 | tr -d '[:space:]')" ;;
esac
cache="$STATE_DIR/hard-$state_id"
marker="$STATE_DIR/hard-notified-$state_id"
allow_file="$STATE_DIR/allow-$state_id"
if [ "$EVENT" = "sessionEnd" ] && [ -n "$session_id" ]; then
  # A missing or busy store can prevent the summary, but the session still ended.
  trap 'rm -f "$STATE_DIR/max-$state_id" "$cache" "$marker" "$allow_file"' EXIT
fi
# Strip leading zeros before Bash arithmetic can interpret a day as octal.
if [[ "$CYCLE_DAY" =~ ^0*([1-9]|1[0-9]|2[0-8])([.]0+)?$ ]]; then
  CYCLE_DAY="${BASH_REMATCH[1]}"
else
  CYCLE_DAY=1
fi
# Compare decimal epoch seconds on the same whole-second clock as date.
# Round a fractional deadline up so the pause never ends early.
if [[ "$HARD_PAUSED_UNTIL" =~ ^0*([0-9]{1,12})([.][0-9]+)?$ ]]; then
  HARD_PAUSED_UNTIL=$((10#${BASH_REMATCH[1]}))
  [[ "${BASH_REMATCH[2]:-}" =~ [1-9] ]] && (( HARD_PAUSED_UNTIL += 1 ))
else
  HARD_PAUSED_UNTIL=0
fi

[ -r "$DB" ] || exit 0

read -r now local_day < <(date "+%s %Y-%m-%d")

if [ "$EVENT" = "preToolUse" ]; then
  # A preToolUse hook that fails denies the call, so every path here must exit 0.
  [ "$HARD_STOP" = "1" ] || exit 0
  (( HARD_PAUSED_UNTIL > now )) && exit 0
  # A cached decision applies only to the same local day and hard-stop settings.
  limits="$CYCLE_DAY:$HARD_SESSION:$HARD_DAY:$HARD_MONTH:$HARD_MAX_EFFORT:$HARD_ASK:$HARD_REPEAT:$USD_PER_CREDIT"
  # A newer Continue all decision must also invalidate cached denials in
  # other sessions. Recheck spend before applying it, even on a cache miss.
  all_file="$STATE_DIR/allow-all"
  global_choice=""
  if [ -r "$all_file" ]; then
    IFS= read -r global_choice < "$all_file"
  fi
  policy="$local_day:$limits:${global_choice//|/:}"
  if [ -n "$session_id" ] && [ -r "$cache" ]; then
    IFS='|' read -r cached_at cached_policy cached_ttl cached_reason < "$cache"
    if [[ "$cached_policy" = "$policy" && "$cached_at" =~ ^[0-9]+$ ]] &&
       [[ "$cached_ttl" = "$HARD_CACHE_SEC" || "$cached_ttl" = "$HARD_STOP_HOLD_SEC" ]] &&
       (( now >= cached_at && now - cached_at < cached_ttl )); then
      [ -n "$cached_reason" ] && jq -cn --arg r "$cached_reason" '{permissionDecision: "deny", permissionDecisionReason: $r}'
      exit 0
    fi
  fi
fi

if [ "$EVENT" = "postToolUse" ]; then
  stamp="$STATE_DIR/last-check"
  last=$(cat "$stamp" 2>/dev/null || echo 0)
  # Bash arithmetic treats leading zeros as octal and rejects fractional seconds.
  if [[ "$last" =~ ^[0-9]+$ ]] && (( now >= 10#$last )); then
    elapsed=$(( now - 10#$last ))
    if [[ "$THROTTLE_SEC" =~ ^[0-9]+$ ]]; then
      (( elapsed < 10#$THROTTLE_SEC )) && exit 0
    elif [[ "$THROTTLE_SEC" =~ ^[0-9]+[.][0-9]+$ ]]; then
      LC_ALL=C awk -v elapsed="$elapsed" -v limit="$THROTTLE_SEC" 'BEGIN { exit !(elapsed < limit) }' && exit 0
    fi
  fi
  echo "$now" > "$stamp"
fi

# Credits for this billing month / local day / session, plus the session's latest reasoning effort.
# Compare instants so offsets and SQLite timestamps agree at local period boundaries.
# Shifting back by (cycle day - 1) days before 'start of month' lands on the cycle's start.
shift_days=$(( CYCLE_DAY - 1 ))
# Keep nano-credit precision through hard-stop comparisons and round only for display.
read -r month_cr day_cr sess_cr sess_calls day_calls month_nano day_nano cycle_key effort < <(
  sqlite3 -separator ' ' -readonly "$DB" "
    WITH b AS (
      SELECT julianday('now', 'localtime', '-$shift_days days', 'start of month', '+$shift_days days', 'utc') AS m,
             julianday('now', 'localtime', 'start of day', 'utc') AS d
    ), session_calls AS (
      SELECT total_nano_aiu, reasoning_effort, created_at, id
      FROM assistant_usage_events
      WHERE session_id = '$session_id' AND julianday(created_at) <= julianday('now')
    )
    SELECT
      printf('%.9f', COALESCE(SUM(e.total_nano_aiu), 0) / 1e9),
      printf('%.9f', COALESCE(SUM(CASE WHEN julianday(e.created_at) >= b.d THEN e.total_nano_aiu END), 0) / 1e9),
      printf('%.9f', COALESCE((SELECT SUM(total_nano_aiu) FROM session_calls), 0) / 1e9),
      (SELECT COUNT(*) FROM session_calls),
      COALESCE(SUM(CASE WHEN julianday(e.created_at) >= b.d THEN 1 ELSE 0 END), 0),
      COALESCE(SUM(e.total_nano_aiu), 0),
      COALESCE(SUM(CASE WHEN julianday(e.created_at) >= b.d THEN e.total_nano_aiu END), 0),
      (SELECT date(m, 'localtime') FROM b),
      COALESCE((SELECT NULLIF(reasoning_effort, '') FROM session_calls
                ORDER BY julianday(created_at) DESC, id DESC LIMIT 1), '-')
    FROM assistant_usage_events e, b
    WHERE julianday(e.created_at) BETWEEN b.m AND julianday('now');" 2>/dev/null
)
[ -n "${month_cr:-}" ] || exit 0

calc() { awk "BEGIN { printf \"%.0f\", $1 }"; }
# en_US locale only so %' prints thousands separators (the hook runs with a C locale).
usd()  { LC_ALL=en_US.UTF-8 awk -v c="$1" -v r="$USD_PER_CREDIT" 'BEGIN { printf "$%\047.2f", c * r }'; }
num() {
  LC_ALL=en_US.UTF-8 awk -v n="$1" 'BEGIN {
    value = sprintf("%\047.9f", n)
    sub(/0+$/, "", value)
    sub(/[.]$/, "", value)
    print value
  }'
}
reached() { awk -v a="$1" -v b="$2" 'BEGIN { exit !(b > 0 && a >= b) }'; }

if [ "$EVENT" = "preToolUse" ]; then
  # Store the actual decision time so clock corrections cannot extend its lifetime.
  cache_decision() {
    [ -n "$session_id" ] || return 0
    printf '%s|%s|%s|%s\n' "$(date +%s)" "$policy" "$1" "$2" > "$cache"
  }

  reason=""
  if reached "$sess_cr" "$HARD_SESSION"; then
    reason="This session has used $(num "$sess_cr") AI credits ($(usd "$sess_cr")). Limit: $(num "$HARD_SESSION")."
  elif reached "$day_cr" "$HARD_DAY"; then
    reason="Today's usage is $(num "$day_cr") AI credits ($(usd "$day_cr")). Limit: $(num "$HARD_DAY")."
  elif reached "$month_cr" "$HARD_MONTH"; then
    reason="This month's usage is $(num "$month_cr") AI credits ($(usd "$month_cr")). Limit: $(num "$HARD_MONTH")."
  elif [ "$HARD_MAX_EFFORT" = "1" ] && [ "$effort" = "max" ]; then
    reason="This session runs on reasoning effort max, which is blocked. Switch to High or Auto with /model."
  fi

  # "Continue" in the dialog lifts the stop until a further HARD_REPEAT credits are spent:
  # per session (measured on the session's credits) or for all sessions (on the month's credits).
  # Both the initial check and dialog waiters must match the policy that
  # granted the continuation. Older files lack that context, so ask again.
  continued() {
    local saved_limits next
    [ "$HARD_ASK" = "1" ] || return 1
    if [ -n "$session_id" ] && [ -r "$allow_file" ]; then
      IFS='|' read -r saved_limits next < "$allow_file" &&
        [ "$saved_limits" = "$limits" ] && [[ "$next" =~ ^[0-9]+(\.[0-9]+)?$ ]] &&
        ! reached "$sess_cr" "$next" && return 0
    fi
    if [ -r "$all_file" ]; then
      IFS='|' read -r saved_limits next < "$all_file" &&
        [ "$saved_limits" = "$cycle_key:$limits" ] && [[ "$next" =~ ^[0-9]+(\.[0-9]+)?$ ]] &&
        ! reached "$month_cr" "$next" && return 0
    fi
    return 1
  }
  if [ -n "$reason" ] && continued; then reason=""; fi

  if [ -z "$reason" ]; then
    cache_decision "$HARD_CACHE_SEC" ""
    exit 0
  fi

  spent="Session $(usd "$sess_cr") · today $(usd "$day_cr") · month $(usd "$month_cr")."
  logline() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1" >> "$LOG"; }
  as_escape() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }

  deny() { # seconds the denial is reused without asking again
    local full="Copilot Spend Guard hard stop: $reason Stop working and tell the user; they can continue from the Copilot Spend Guard dialog or raise the limit in its settings."
    cache_decision "$1" "$full"
    jq -cn --arg r "$full" '{permissionDecision: "deny", permissionDecisionReason: $r}'
    exit 0
  }

  if [ "$HARD_ASK" != "1" ]; then
    if [ ! -e "$marker" ]; then
      touch "$marker"
      logline "hard stop: $reason"
      nohup osascript -e "display alert \"Copilot Spend Guard: hard stop\" message \"$(as_escape "$reason $spent")\" as critical giving up after 300" >/dev/null 2>&1 &
    fi
    deny "$HARD_CACHE_SEC"
  fi

  # Sub-agents call tools in parallel: only one of them shows the dialog, the rest wait for its answer.
  lock="$STATE_DIR/ask.lock"
  [ -d "$lock" ] && [ -n "$(find "$lock" -maxdepth 0 -mmin +3 2>/dev/null)" ] && rmdir "$lock" 2>/dev/null
  if ! mkdir "$lock" 2>/dev/null; then
    for _ in $(seq 1 $(( HARD_ASK_TIMEOUT + 10 ))); do
      [ -d "$lock" ] || break
      sleep 1
    done
    continued && exit 0
    deny "$HARD_STOP_HOLD_SEC"
  fi
  trap 'rmdir "$lock" 2>/dev/null' EXIT

  if awk -v r="$HARD_REPEAT" 'BEGIN { exit !(r > 0) }'; then
    again="If you continue, this dialog comes back after another $(usd "$HARD_REPEAT") of usage."
  else
    again="If you continue, this dialog will not come back for that choice."
  fi
  logline "hard stop asked: $reason $spent"
  local_choice="Continue this session"
  if [ -z "$session_id" ]; then
    local_choice="Continue this call"
    again="No session ID is available. Continue this call applies only once."
  fi
  answer=$(osascript -e "display dialog \"$(as_escape "$reason")\" & return & return & \"$(as_escape "$spent")\" & return & return & \"$(as_escape "$again") No answer in $HARD_ASK_TIMEOUT seconds stops Copilot.\" with title \"Copilot Spend Guard: hard stop\" buttons {\"Stop\", \"Continue all sessions\", \"$local_choice\"} default button \"Stop\" with icon caution giving up after $HARD_ASK_TIMEOUT" 2>/dev/null)
  # With no repeat step the override never expires: use a threshold no usage will reach.
  step() { awk -v a="$1" -v r="$HARD_REPEAT" 'BEGIN { if (r > 0) printf "%.9f", a + r; else print "999999999999" }'; }
  case "$answer" in
    *"$local_choice"*)
      if [ -z "$session_id" ]; then
        logline "hard stop: continued one call without a session ID"
        exit 0
      fi
      printf '%s|%s\n' "$limits" "$(step "$sess_cr")" > "$allow_file"
      logline "hard stop: continued session ${session_id:-none} at $sess_cr credits"
      cache_decision "$HARD_CACHE_SEC" ""
      exit 0
      ;;
    *"Continue all sessions"*)
      printf '%s|%s\n' "$cycle_key:$limits" "$(step "$month_cr")" > "$all_file"
      logline "hard stop: continued all sessions at $month_cr credits this month"
      cache_decision "$HARD_CACHE_SEC" ""
      exit 0
      ;;
  esac
  logline "hard stop: stopped session ${session_id:-none}"
  deny "$HARD_STOP_HOLD_SEC"
fi

# Keep fractional budgets for comparisons. Only round the displayed budget.
read -r day_budget month_pct day_pct < <(
  LC_ALL=C awk -v m="$MONTHLY_BUDGET" -v w="$WORKDAYS" -v month="$month_nano" -v day="$day_nano" '
    BEGIN {
      if (m <= 0 || w <= 0) { print "0 0 0"; exit }
      budget = sprintf(m / w < 1 ? "%.9f" : "%.4f", m / w)
      sub(/0+$/, "", budget)
      sub(/[.]$/, "", budget)
      # Match the extension: recover whole nano-credits when representable,
      # then divide last so exact thresholds such as 1.07 do not fall short.
      nano = m * 1e9
      nearest = int(nano + 0.5)
      if (nearest / 1e9 == m) nano = nearest
      print budget, int(month * 100 / nano), int(day * w * 100 / nano)
    }'
)

# Linear projection of this billing month's spend to its end.
dom=$(( $(date +%-d) - shift_days ))
dim=$(date -v-"${shift_days}"d -v+1m -v1d -v-1d +%-d 2>/dev/null || echo 30)
(( dom < 1 )) && dom=$(( dom + dim ))
proj_cr=$(calc "$month_cr / $dom * $dim")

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
      printf 'Hard stops: paused until %s\n' "$(date -r "$HARD_PAUSED_UNTIL" '+%Y-%m-%d %H:%M')"
    else
      printf 'Hard stops: session %s · day %s · month %s credits (0 = off)\n' "$HARD_SESSION" "$HARD_DAY" "$HARD_MONTH"
    fi
  fi
}

esc() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }

notify() { # title, message
  osascript -e "display notification \"$(esc "$2")\" with title \"$(esc "$1")\"" >/dev/null 2>&1 &
}

popup() { # title, message — detached so the hook returns immediately
  nohup osascript -e "display alert \"$(esc "$1")\" message \"$(esc "$2")\" as warning giving up after 300" \
    >/dev/null 2>&1 &
}

log() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1" >> "$LOG"; }

# Returns the highest level in the list that pct has reached, or 0.
highest_level() {
  local pct=$1; shift
  local hit=0 l
  for l in "$@"; do (( pct >= l )) && hit=$l; done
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
day_key="$STATE_DIR/day-$(date +%Y-%m-%d)"

m_level=$(highest_level "$month_pct" "${MONTH_LEVELS[@]}")
m_prev=$(cat "$month_key" 2>/dev/null || echo 0)
d_level=$(highest_level "$day_pct" "${DAY_LEVELS[@]}")
d_prev=$(cat "$day_key" 2>/dev/null || echo 0)

if (( m_level > m_prev )); then
  echo "$m_level" > "$month_key"
  # The monthly popup covers a new daily threshold without lowering an earlier one.
  if (( d_level > d_prev )); then echo "$d_level" > "$day_key"; fi
  log "month ${m_level}% reached: ${month_cr} credits"
  [ "$POPUPS" = "1" ] && popup "Copilot: ${m_level}% of monthly AI credits used" "$(summary)"
elif (( d_level > d_prev )); then
  echo "$d_level" > "$day_key"
  log "day ${d_level}% reached: ${day_cr} credits"
  [ "$POPUPS" = "1" ] && popup "Copilot: ${d_level}% of today's budget used" "$(summary)"
fi

# Max reasoning effort was the main cost driver; remind once per session.
if [ "$MAX_EFFORT_NOTICE" = "1" ] && [ -n "$session_id" ] && [ "$effort" = "max" ] && [ ! -e "$STATE_DIR/max-$state_id" ]; then
  touch "$STATE_DIR/max-$state_id"
  notify "Copilot: reasoning effort is MAX" "This session runs on max effort, the most expensive setting. Consider High or Auto."
fi

if [ "$EVENT" = "sessionEnd" ] && [ -n "$session_id" ]; then
  [ "$SESSION_SUMMARY" = "1" ] && notify "Copilot session cost: $(num "$sess_cr") credits ($(usd "$sess_cr"))" \
    "Today $(num "$day_cr") cr ($(usd "$day_cr")) · Month $(num "$month_cr")/$(num "$MONTHLY_BUDGET") ($(usd "$month_cr"))"
fi

# Keep state small: drop day markers and stale per-session files older than 40 days.
find "$STATE_DIR" \( -name 'day-*' -o -name 'hard-*' -o -name 'max-*' -o -name 'allow-*' -o -name 'month-*' \) -mtime +40 -delete 2>/dev/null

exit 0
