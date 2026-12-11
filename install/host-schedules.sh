#!/usr/bin/env bash
# install/host-schedules.sh — write a READ-ONLY snapshot of this server's own
# scheduled jobs for the Workflows page (obj 902559).
#
#   sudo bash install/host-schedules.sh --out /opt/operationkit/state/data/host-schedules.json
#
# The app runs in a container with no crontab, no systemctl and no /etc, so it
# cannot see the jobs the installer put on the host (the nightly backup, the
# monthly secrets-audit export, the optional B2 timer). This script, run on the
# host by root (from install.sh and every 15 minutes by its own cron.d file),
# writes what it sees into the app's data folder; the app only reads that file.
#
# What it lists — product jobs only, never the OS's own (apt, logrotate, …):
#   * /etc/cron.d files named operationkit-* / ok-* / b2-*, or that mention
#     operationkit, command-center or /opt/operationkit
#   * systemd timers named operationkit* / ok-* / b2-backup*
# What it never copies: an environment line of a cron file (VAR=value) is
# skipped, and in a command every NAME=value is written NAME=[hidden] and any
# long token-looking word is [hidden]. The output holds schedules, a short
# command summary and the log path, nothing else. It changes nothing on the host.
#
# Test hooks: OK_CRON_DIR, OK_SYSTEMCTL (a fake systemctl), OK_HOST_TZ, OK_NOW.
set -euo pipefail

OUT=
while [ $# -gt 0 ]; do
  case "$1" in
    --out) shift; OUT=${1:-} ;;
    -h|--help) sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done
[ -n "$OUT" ] || { echo "--out <file> is required" >&2; exit 2; }

CRON_DIR=${OK_CRON_DIR:-/etc/cron.d}
SYSTEMCTL=${OK_SYSTEMCTL:-systemctl}

# json_str TEXT — TEXT as a JSON string (quotes, backslashes, control characters escaped).
json_str() {
  local s=$1
  s=${s//\\/\\\\}; s=${s//\"/\\\"}; s=${s//$'\t'/ }; s=${s//$'\r'/}; s=${s//$'\n'/ }
  s=$(printf '%s' "$s" | tr -d '\000-\037')
  printf '"%s"' "$s"
}

# redact TEXT — NAME=value → NAME=[hidden]; long token-looking words → [hidden].
redact() {
  printf '%s' "$1" | sed -E \
    -e 's/([A-Za-z_][A-Za-z0-9_]*)=[^[:space:]]+/\1=[hidden]/g' \
    -e 's/(--?(token|password|passwd|secret|key|api-key|auth)[= ])[^[:space:]]+/\1[hidden]/Ig' \
    -e 's/[A-Za-z0-9+_-]{32,}={0,2}/[hidden]/g'
}

host_tz() {
  if [ -n "${OK_HOST_TZ-}" ]; then echo "$OK_HOST_TZ"; return; fi
  local tz
  tz=$(timedatectl show -p Timezone --value 2>/dev/null || true)
  [ -n "$tz" ] || tz=$(cat /etc/timezone 2>/dev/null || true)
  echo "${tz:-UTC}"
}

is_product_cron() {
  local f=$1 b
  b=$(basename "$f")
  case "$b" in *.tmp|*.dpkg-*|*~|.placeholder) return 1 ;; esac
  case "$b" in operationkit-*|ok-*|b2-*) return 0 ;; esac
  grep -vE '^[[:space:]]*#' "$f" 2>/dev/null | grep -qE 'operationkit|command-center|/opt/operationkit'
}

TZ_HOST=$(host_tz)
NOW=${OK_NOW:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}

cron_json=()
if [ -d "$CRON_DIR" ]; then
  for f in "$CRON_DIR"/*; do
    [ -f "$f" ] && [ -r "$f" ] || continue
    is_product_cron "$f" || continue
    file_tz=$TZ_HOST
    while IFS= read -r line || [ -n "$line" ]; do
      line=${line%%$'\r'}
      [[ "$line" =~ ^[[:space:]]*(#|$) ]] && continue
      if [[ "$line" =~ ^[[:space:]]*CRON_TZ=([A-Za-z0-9_/+-]+) ]]; then file_tz=${BASH_REMATCH[1]}; continue; fi
      # Any other VAR=value line is the job's environment: never read.
      [[ "$line" =~ ^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*= ]] && continue
      if [[ "$line" =~ ^[[:space:]]*@ ]]; then
        read -r sched user rest <<<"$line" || true
      else
        read -r m h dom mon dow user rest <<<"$line" || true
        sched="$m $h $dom $mon $dow"
      fi
      [ -n "${rest:-}" ] || continue
      cmd=$rest; log=
      if [[ "$cmd" == *">>"* ]]; then log=${cmd#*>>}; log=${log#"${log%%[![:space:]]*}"}; log=${log%%[[:space:]]*}; cmd=${cmd%%>>*}
      elif [[ "$cmd" == *">"* ]]; then log=${cmd#*>}; log=${log#"${log%%[![:space:]]*}"}; log=${log%%[[:space:]]*}; cmd=${cmd%%>*}; fi
      cmd=$(redact "$cmd"); cmd=${cmd#"${cmd%%[![:space:]]*}"}; cmd=${cmd%"${cmd##*[![:space:]]}"}
      [ "${#cmd}" -le 300 ] || cmd="${cmd:0:297}..."
      cron_json+=("{\"file\":$(json_str "$(basename "$f")"),\"schedule\":$(json_str "$sched"),\"tz\":$(json_str "$file_tz"),\"user\":$(json_str "$user"),\"command\":$(json_str "$cmd"),\"log\":$(json_str "$log")}")
    done < "$f"
  done
fi

timer_json=()
timers_ok=1
if command -v "$SYSTEMCTL" >/dev/null 2>&1; then
  units=$("$SYSTEMCTL" list-unit-files --type=timer --no-legend 2>/dev/null | awk '{print $1}' | grep -E '^(operationkit|ok-|b2-backup)' || true)
  for u in $units; do
    show=$("$SYSTEMCTL" show "$u" -p Description -p UnitFileState -p ActiveState -p NextElapseUSecRealtime -p LastTriggerUSec -p TimersCalendar -p Unit 2>/dev/null || true)
    get() { sed -n "s/^$1=//p" <<<"$show" | head -1; }
    cal=$(get TimersCalendar); cal=$(sed -nE 's/.*OnCalendar=([^;]*);.*/\1/p' <<<"$cal" | sed -E 's/[[:space:]]+$//')
    svc=$(get Unit)
    timer_json+=("{\"unit\":$(json_str "$u"),\"description\":$(json_str "$(get Description)"),\"on_calendar\":$(json_str "$cal"),\"enabled\":$(json_str "$(get UnitFileState)"),\"active\":$(json_str "$(get ActiveState)"),\"next\":$(json_str "$(get NextElapseUSecRealtime)"),\"last\":$(json_str "$(get LastTriggerUSec)"),\"service\":$(json_str "$svc")}")
  done
else
  timers_ok=0
fi

join() { local IFS=,; printf '%s' "$*"; }
tmp="$OUT.tmp.$$"
{
  printf '{"version":1,"generated_at":%s,"host_tz":%s,"cron_dir":%s,"cron_available":%s,"timers_available":%s,' \
    "$(json_str "$NOW")" "$(json_str "$TZ_HOST")" "$(json_str "$CRON_DIR")" "$([ -d "$CRON_DIR" ] && echo true || echo false)" "$([ "$timers_ok" -eq 1 ] && echo true || echo false)"
  printf '"cron":[%s],"timers":[%s]}\n' "$(join "${cron_json[@]+"${cron_json[@]}"}")" "$(join "${timer_json[@]+"${timer_json[@]}"}")"
} > "$tmp"
chmod 644 "$tmp"
mv -f "$tmp" "$OUT"
