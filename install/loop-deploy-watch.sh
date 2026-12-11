#!/usr/bin/env bash
# install/loop-deploy-watch.sh — the delivery loop's host deploy watcher (obj 902638).
#
#   loop-deploy-watch.sh run  --config <client.conf>   (ok-loop-deploy.service, as root)
#   loop-deploy-watch.sh beat --config <client.conf>   (only the heartbeat file)
#
# Lets the delivery loop AND Operation Kit Dev chat (`dev_deploy`, obj 902740)
# deploy on an install whose host runner is OFF (HOST_RUNNER, install/docker-proxy).
# The app gets no host shell, starts no privileged container, and no docker-proxy
# rule is widened: it only writes ONE fixed-schema request file into its own data
# folder, $OK_STATE/data/delivery-loop/deploy-request.json:
#   loop deploy: {"v":1, "deploy_id":<n>, "target_sha":"<40 hex>", "requested_at":"<UTC ISO>"}
#   dev deploy:  {"v":1, "kind":"dev_deploy", "deploy_id":<n>, "requested_at":"<UTC ISO>"}
# and ok-loop-deploy.path (installed by install.sh / update.sh, lib.sh
# loop_deploy_watch_ensure) starts this script as root on the host.
#
# `run`, in order (one at a time: systemd oneshot + a lock):
#   1. writes the heartbeat delivery-loop/host.json (the app reads it to know the
#      watcher is here, the live source commit, origin_repo, whether an update.sh
#      is running, and when the next deploy may start);
#      and, at most every 15 minutes, delivery-loop/host-disk.json: free space
#      and the biggest known folders (names and sizes only, obj 902829);
#   2. takes the request (never through a symlink, at most 4 KB) and deletes it;
#   3. validates it strictly: exact schema for either loop deploy or dev_deploy,
#      v 1, a positive integer id, a request time from the last hour;
#      LOOP_DEPLOY_WATCHER not off; rate limit (one start per 10 minutes, at most
#      12 a day); the app's own read-only host-status cross-check:
#        - loop deploy: loop ON + started loop deploy of that sha, merged by loop;
#        - dev_deploy:  Dev operator tools ON + started admin Dev deploy of that id;
#   4. runs a private copy of the app's host-runner.sh (`loop-deploy` or `deploy`)
#      — the same steps the privileged helper ran (shared deploy lock, update.sh
#      with backup/Cloudflare/health checks, post-checks, automatic rollback);
#   5. writes delivery-loop/results/<id>.json:
#        {v, deploy_id, status, step, code, live_sha, backup_dir, at}
#      codes, shas and a path only: never a log line, a token or a message.
# It never writes or edits client.conf. Every refusal before step 4 changes nothing.
#
# Disk (obj 902830): the heartbeat also carries disk_used_pct and the last
# install/disk-cleanup.sh summary. Before step 4 a disk over DISK_CLEAN_PCT (85)
# is cleaned first, and a disk still at DISK_DEPLOY_BLOCK_PCT (95) refuses
# `disk_full`; after every deploy the cleanup runs again (docker build cache).
#
# Off: the delivery loop switch in the app (Settings → Full Auto → Delivery loop):
# the app writes no request, and this refuses `loop_off` if one appears anyway.
# Off on this server for good: LOOP_DEPLOY_WATCHER="off" in client.conf, then
# re-run update.sh (the units are removed). Off right now, until the next update:
#   sudo systemctl disable --now ok-loop-deploy.path ok-loop-deploy.timer
#
# Test hooks: OK_LOOP_DEPLOY_MIN_GAP_S, OK_LOOP_DEPLOY_MAX_PER_DAY, OK_LOOP_WATCH_NOW.
set -uo pipefail

CMD=${1:-}; shift || true
CONFIG=
while [ $# -gt 0 ]; do
  case "$1" in
    --config) shift; CONFIG=${1:-} ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done
case "$CMD" in run|beat) ;; *) echo "usage: loop-deploy-watch.sh run|beat --config <client.conf>" >&2; exit 2 ;; esac
[[ "$CONFIG" =~ ^/[A-Za-z0-9._/-]+$ ]] && [[ "$CONFIG" != *..* ]] && [ -f "$CONFIG" ] || { echo "--config must be the absolute path of client.conf" >&2; exit 2; }

# Run from a private copy (this file AND the host runner), so an update that rewrites
# the source folder mid-run cannot change what is running.
if [ -z "${OK_LOOP_WATCH_COPY:-}" ]; then
  SELF=$(readlink -f "${BASH_SOURCE[0]}")
  SRC_DIR=$(cd "$(dirname "$SELF")/.." && pwd)
  COPY=$(mktemp -d "${TMPDIR:-/tmp}/ok-loop-deploy.XXXXXX") || exit 1
  cp "$SELF" "$COPY/watch.sh" && cp "$SRC_DIR/app/server/src/services/dev-ops/host-runner.sh" "$COPY/host-runner.sh" \
    && { [ ! -f "$SRC_DIR/install/disk-cleanup.sh" ] || cp "$SRC_DIR/install/disk-cleanup.sh" "$COPY/disk-cleanup.sh"; } || { rm -rf "$COPY"; echo "cannot copy the watcher / host runner" >&2; exit 1; }
  OK_LOOP_WATCH_COPY=$COPY OK_LOOP_WATCH_SRC=$SRC_DIR exec bash "$COPY/watch.sh" "$CMD" --config "$CONFIG"
fi
COPY=$OK_LOOP_WATCH_COPY
SRC=$OK_LOOP_WATCH_SRC
trap 'rm -rf "$COPY"' EXIT

DRY_RUN=0
# shellcheck source=install/lib.sh
source "$SRC/install/lib.sh" >&2
set +e
conf_load "$CONFIG" >&2 || exit 1
ok_paths

DATA=$OK_STATE/data
LD=$DATA/delivery-loop
REQ=$LD/deploy-request.json
RESULTS=$LD/results
HB=$LD/host.json
STATE=$OK_DIR/loop-deploy
LOG=$STATE/watch.log
STARTS=$STATE/starts
BARE=$(conf LOOP_DEPLOY_BARE_STORE /opt/operationkit-private.git)
ENABLED=true; [ "$(conf LOOP_DEPLOY_WATCHER on)" = off ] && ENABLED=false
MIN_GAP=${OK_LOOP_DEPLOY_MIN_GAP_S:-600}
MAX_DAY=${OK_LOOP_DEPLOY_MAX_PER_DAY:-12}
install -d -m 755 "$LD" "$RESULTS"
install -d -m 700 "$STATE"

now() { echo "${OK_LOOP_WATCH_NOW:-$(date -u +%s)}"; }
iso() { date -u -d "@$1" +%FT%TZ; }
say() { printf '%s %s\n' "$(iso "$(now)")" "$*" >> "$LOG"; }

# Deploy starts in the last day (epochs), and when the next one may start.
recent_starts() { local n; n=$(now); [ -f "$STARTS" ] && awk -v n="$n" '$1 ~ /^[0-9]+$/ && n - $1 < 86400' "$STARTS"; return 0; }
next_allowed() {
  local n last count at; n=$(now)
  last=$(recent_starts | sort -n | tail -1); count=$(recent_starts | wc -l)
  at=$n
  [ -n "$last" ] && [ $((last + MIN_GAP)) -gt "$at" ] && at=$((last + MIN_GAP))
  if [ "$count" -ge "$MAX_DAY" ]; then at=$(( $(recent_starts | sort -n | head -1) + 86400 )); fi
  echo "$at"
}

# Disk (obj 902830): the heartbeat carries the used % of the state disk and the
# last cleanup summary (install/disk-cleanup.sh). Before a deploy, a disk over
# DISK_CLEAN_PCT is cleaned first; a disk still at DISK_DEPLOY_BLOCK_PCT or more
# after that refuses the deploy (disk_full, retried later). After every deploy the
# cleanup runs again (docker build cache + dangling images).
CLEAN_PCT=$(conf DISK_CLEAN_PCT 85); [[ "$CLEAN_PCT" =~ ^[0-9]{1,2}$ ]] || CLEAN_PCT=85
BLOCK_PCT=$(conf DISK_DEPLOY_BLOCK_PCT 95); [[ "$BLOCK_PCT" =~ ^[0-9]{1,3}$ ]] || BLOCK_PCT=95
CLEANUP_JSON=$LD/disk-cleanup.json
disk_pct() { ok_disk_used_pct "$OK_STATE"; }
disk_cleanup() { # REASON — never fails the watcher
  [ -f "$COPY/disk-cleanup.sh" ] || return 0
  OK_DISK_LIB_DIR=$SRC/install bash "$COPY/disk-cleanup.sh" run --config "$CONFIG" --reason "$1" </dev/null >/dev/null 2>&1 || true
}

LAST_JSON=null
beat() {
  local info head="" repo="" upd=null
  info=$(OK_DEVOPS_SRC_INFO_NO_REMOTE=1 bash "$COPY/host-runner.sh" src-info "$SRC" "$CONFIG" 2>/dev/null | tail -1)
  if jq -e '.ok == true' >/dev/null 2>&1 <<<"$info"; then
    head=$(jq -r '.head // ""' <<<"$info"); [[ "$head" =~ ^[0-9a-f]{40}$ ]] || head=""
    repo=$(jq -r '.origin_repo // ""' <<<"$info")
    { [[ "$repo" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}/[A-Za-z0-9_.-]{1,100}$ ]] && [[ "$repo" != *..* ]]; } || repo=""
    upd=$(jq -r 'if .update_running == true then "true" elif .update_running == false then "false" else "null" end' <<<"$info")
  fi
  [ -f "$HB" ] && [ "$LAST_JSON" = null ] && LAST_JSON=$(jq -c '.last // null' "$HB" 2>/dev/null || echo null)
  local pct cleanup=null
  pct=$(disk_pct)
  if [ -f "$CLEANUP_JSON" ] && [ ! -L "$CLEANUP_JSON" ]; then
    cleanup=$(jq -c 'if type == "object" and (.at | type) == "string" then
        {at, reason: (.reason | if type == "string" then . else null end),
         before_pct: (.before_pct | if type == "number" then . else null end),
         after_pct: (.after_pct | if type == "number" then . else null end),
         removed: (.removed | if type == "number" then . else 0 end)}
      else null end' "$CLEANUP_JSON" 2>/dev/null) || cleanup=null
    [ -n "$cleanup" ] || cleanup=null
  fi
  jq -nc --arg at "$(iso "$(now)")" --argjson en "$ENABLED" --arg h "$head" --arg r "$repo" --argjson u "$upd" \
    --arg next "$(iso "$(next_allowed)")" --argjson last "${LAST_JSON:-null}" --arg pct "$pct" --argjson cl "$cleanup" \
    '{v:1, at:$at, enabled:$en, head:$h, origin_repo:$r, update_running:$u, next_allowed_at:$next, last:$last,
      disk_used_pct:($pct | if . == "" then null else tonumber end), disk_cleanup:$cl}' > "$HB.tmp" \
    && chmod 644 "$HB.tmp" && mv -f "$HB.tmp" "$HB"
}

# result ID STATUS STEP CODE [BACKUP] — the outcome the app reads. Every field is
# filtered to a fixed shape here, whatever produced it.
result() {
  local id=$1 st=$2 step=$3 code=$4 backup=${5:-} live f
  [[ "$st" =~ ^(deployed|unchanged|rolled_back|rollback_failed|failed)$ ]] || st=failed
  [[ "$step" =~ ^[a-z_-]{1,30}$ ]] || step=unknown
  [[ "$code" =~ ^[a-z_]{1,40}$ ]] || code=unknown
  { [[ "$backup" =~ ^/[A-Za-z0-9._/-]+$ ]] && [[ "$backup" != *..* ]]; } || backup=""
  live=$(git -c safe.directory='*' -C "$SRC" rev-parse HEAD 2>/dev/null </dev/null); [[ "$live" =~ ^[0-9a-f]{40}$ ]] || live=""
  install -d -m 755 "$RESULTS"
  f=$RESULTS/$id.json
  jq -nc --argjson id "$id" --arg s "$st" --arg step "$step" --arg c "$code" --arg l "$live" --arg b "$backup" --arg at "$(iso "$(now)")" \
    '{v:1, deploy_id:$id, status:$s, step:$step, code:$c, live_sha:$l, backup_dir:$b, at:$at}' > "$f.tmp" \
    && chmod 644 "$f.tmp" && mv -f "$f.tmp" "$f"
  LAST_JSON=$(jq -c '{deploy_id, status, code, at}' "$f")
  say "deploy #$id: $st ($step, $code)"
  find "$RESULTS" -maxdepth 1 -name '*.json' -mtime +30 -delete 2>/dev/null
}
refuse() { result "$1" failed request "$2"; beat; exit 0; }

# What is using the disk (obj 902829): the app's container cannot see the backups
# folder or Docker, so its "disk is full" message reads this small file instead.
# Names and sizes only; rewritten at most every 15 minutes (lib.sh ok_disk_report_write).
disk_report() { ok_disk_report_write "$OK_DIR" "$LD/host-disk.json" >/dev/null 2>&1 || true; }

if [ "$CMD" = beat ]; then beat; disk_report; exit 0; fi

exec 7>"$STATE/watch.lock"
flock -n 7 || exit 0
beat
disk_report
[ -e "$REQ" ] || [ -L "$REQ" ] || exit 0

# ── take the request (no symlink, ≤ 4 KB), then it is gone ──
RAW=""
if [ ! -L "$REQ" ] && [ -f "$REQ" ]; then
  RAW=$(dd if="$REQ" iflag=nofollow bs=4097 count=1 2>/dev/null | tr -d '\000')
fi
rm -f "$REQ"
if [ "${#RAW}" -eq 0 ] || [ "${#RAW}" -gt 4096 ]; then say "request refused: missing, not a plain file, or larger than 4 KB"; beat; exit 0; fi
ID=$(jq -r 'if type == "object" and (.deploy_id | type) == "number" and .deploy_id == (.deploy_id | floor) and .deploy_id > 0 and .deploy_id < 1000000000000 then .deploy_id else "" end' <<<"$RAW" 2>/dev/null)
[[ "$ID" =~ ^[0-9]{1,12}$ ]] || { say "request refused: no valid deploy_id"; beat; exit 0; }
jq -e '
  type == "object"
  and .v == 1
  and (.deploy_id | type == "number" and . == floor and . > 0 and . < 1000000000000)
  and (.requested_at | type == "string" and test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,3})?Z$"))
  and (
    (keys == ["deploy_id", "requested_at", "target_sha", "v"]
      and (.target_sha | type == "string" and test("^[0-9a-f]{40}$")))
    or
    (keys == ["deploy_id", "kind", "requested_at", "v"]
      and .kind == "dev_deploy")
  )
' >/dev/null 2>&1 <<<"$RAW" || refuse "$ID" bad_request
KIND=$(jq -r '.kind // "loop"' <<<"$RAW")
REQ_AT=$(date -u -d "$(jq -r '.requested_at' <<<"$RAW")" +%s 2>/dev/null) || refuse "$ID" bad_request
AGE=$(( $(now) - REQ_AT ))
{ [ "$AGE" -le 3600 ] && [ "$AGE" -ge -300 ]; } || refuse "$ID" stale_request

[ "$ENABLED" = true ] || refuse "$ID" watcher_off
[ "$(next_allowed)" -le "$(now)" ] || refuse "$ID" rate_limited
DOMAIN=$(conf DOMAIN)
{ ! local_mode && [[ "$DOMAIN" =~ ^[A-Za-z0-9.-]+$ ]]; } || refuse "$ID" no_public_url
HEALTH="https://$DOMAIN/api/health"

# ── disk preflight (obj 902830): clean first, refuse only when still nearly full ──
PCT=$(disk_pct)
if [ -n "$PCT" ] && [ "$PCT" -gt "$CLEAN_PCT" ]; then
  say "deploy #$ID: disk $PCT% used, cleaning first"
  disk_cleanup preflight
  PCT=$(disk_pct)
fi
if [ -n "$PCT" ] && [ "$PCT" -ge "$BLOCK_PCT" ]; then refuse "$ID" disk_full; fi

if [ "$KIND" = dev_deploy ]; then
  # ── Operation Kit Dev chat deploy (obj 902740): Dev switch on + started admin deploy row ──
  HS=$(app_internal GET "/api/internal/delivery-loop/host-status?deploy_id=$ID" 2>/dev/null </dev/null)
  jq -e '.ok == true' >/dev/null 2>&1 <<<"$HS" || refuse "$ID" app_unreachable
  jq -e '.dev_ops_enabled == true' >/dev/null 2>&1 <<<"$HS" || refuse "$ID" dev_ops_off
  jq -e --argjson id "$ID" \
    '.dev_deploy.id == $id and .dev_deploy.state == "started" and .dev_deploy.by_admin == true' \
    >/dev/null 2>&1 <<<"$HS" || refuse "$ID" not_dev_deploy

  echo "$(now)" >> "$STARTS"
  say "dev deploy #$ID start"
  OK_DEVOPS_NO_LOG_TAIL=1 bash "$COPY/host-runner.sh" deploy "$SRC" "$CONFIG" "$ID" "$HEALTH" "$DATA" </dev/null >/dev/null 2>&1
else
  TARGET=$(jq -r '.target_sha' <<<"$RAW")
  { [[ "$BARE" =~ ^/[A-Za-z0-9._/-]+\.git$ ]] && [[ "$BARE" != *..* ]] && [ -d "$BARE" ]; } || refuse "$ID" no_bare_store

  # ── the app must say: loop on, deploy <id> is a started loop deploy of exactly this sha ──
  HS=$(app_internal GET "/api/internal/delivery-loop/host-status?deploy_id=$ID" 2>/dev/null </dev/null)
  jq -e '.ok == true' >/dev/null 2>&1 <<<"$HS" || refuse "$ID" app_unreachable
  jq -e '.loop_enabled == true' >/dev/null 2>&1 <<<"$HS" || refuse "$ID" loop_off
  jq -e --argjson id "$ID" --arg t "$TARGET" \
    '.deploy.id == $id and .deploy.target_sha == $t and .deploy.state == "started" and .deploy.merged_by_loop == true' \
    >/dev/null 2>&1 <<<"$HS" || refuse "$ID" not_loop_deploy

  # ── the app's checkout (where the target comes from), from the loop's own request file ──
  LREQ=$DATA/dev-ops/loop-deploy-$ID.request.json
  { [ -f "$LREQ" ] && [ ! -L "$LREQ" ]; } || refuse "$ID" no_request
  CHECKOUT=$(jq -r 'if (.checkout | type) == "string" then .checkout else "" end' "$LREQ" 2>/dev/null)
  { [[ "$CHECKOUT" =~ ^/[A-Za-z0-9._/-]+$ ]] && [[ "$CHECKOUT" != *..* ]] && [ ! -L "$CHECKOUT" ] && [ -d "$CHECKOUT" ] && [ -e "$CHECKOUT/.git" ]; } \
    || refuse "$ID" bad_checkout

  # ── run the loop deploy (lock, preflight, fast-forward, update.sh, post-checks, rollback) ──
  echo "$(now)" >> "$STARTS"
  say "deploy #$ID start: ${TARGET:0:12}"
  OK_DEVOPS_NO_LOG_TAIL=1 bash "$COPY/host-runner.sh" loop-deploy "$SRC" "$CONFIG" "$ID" "$HEALTH" "$DATA" "$BARE" "$TARGET" "$CHECKOUT" </dev/null >/dev/null 2>&1
fi
OUT=$DATA/dev-ops/deploy-$ID.json
ST=$(jq -r '.state // "failed"' "$OUT" 2>/dev/null || echo failed)
STEP=$(jq -r '.step // "unknown"' "$OUT" 2>/dev/null || echo unknown)
MSG=$(jq -r '.message // ""' "$OUT" 2>/dev/null || true)
BACKUP=$(jq -r '.backup_dir // ""' "$OUT" 2>/dev/null || true)
case "$STEP" in
  preflight) CODE=$(sed -nE 's/^refused before any change \(([a-z_]+)\).*/\1/p' <<<"$MSG" | head -1); CODE=${CODE:-preflight} ;;
  lock) if [[ "$MSG" == *update.sh* ]]; then CODE=update_running; else CODE=lock_busy; fi ;;
  *) CODE=$ST ;;
esac
[ -f "$OUT" ] || { ST=failed; STEP=spawn; CODE=runner_failed; }
result "$ID" "$ST" "$STEP" "$CODE" "$BACKUP"
beat
# After every deploy: build cache + dangling images + the retention rules (obj 902830).
disk_cleanup post-deploy
beat
exit 0
