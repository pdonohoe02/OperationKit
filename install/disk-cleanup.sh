#!/usr/bin/env bash
# install/disk-cleanup.sh — host retention rules, so the disk never fills up (obj 902830).
#
#   disk-cleanup.sh run  --config <client.conf> [--reason timer|preflight|post-deploy|manual] [--dry-run]
#   disk-cleanup.sh plan --config <client.conf>    (prints what `run` would remove; changes nothing)
#   disk-cleanup.sh pct  --config <client.conf>    (prints the used % of the disk holding the state folder)
#
# 2026-12-10 the server disk hit 100% (878 GB, 0 free) and card work stopped:
# 97 GB of docker build cache, ~450 GB of card worktrees (most for done cards),
# 142 GB of sandbox scratch folders and 142 GB of backups had piled up, because
# nothing on the host ever removed them. Root runs this script:
#   * every hour from ok-disk-cleanup.timer (install.sh / update.sh, lib.sh
#     disk_cleanup_ensure), and
#   * from the host deploy watcher (install/loop-deploy-watch.sh): before a deploy
#     when the disk is over DISK_CLEAN_PCT, and after every deploy.
# The app never runs it and gets no host shell: it only answers the read-only
# card-status question below and reads the summary file this writes.
#
# ONE cleanup system with obj 902829 (#1180): this script does not have retention
# rules of its own. It runs the SAME rules on a timer and around deploys:
#   * backups: install/lib.sh ok_prune_plan, the function backup.sh prunes with,
#     with the same client.conf counts;
#   * card worktrees that are real git worktrees: the app's worktree reaper
#     (services/worktree-reaper.ts: done/cancelled for 30 min, clean and fully
#     pushed, no live session). This script never removes one of those.
# It adds only what nothing else removed: sandbox scratch, *.stale-* copies,
# broken worktree folders no git knows, docker build cache, and the journal.
#
# What it removes — an ALLOW-LIST of known folder names, nothing else:
#   1. backups      $INSTALL_DIR/backups/pre-update-<stamp>   all but the newest BACKUP_KEEP_PRE_UPDATE (2)
#                   $INSTALL_DIR/backups/nightly-<stamp>      all but the newest BACKUP_KEEP_LOCAL (4)
#                   $INSTALL_DIR/backups/pre-restore-<stamp>  BACKUP_KEEP_PRE_RESTORE (2) + any < 7 days
#                   chosen by lib.sh ok_prune_plan (finished folders only count; the
#                   newest finished one is never removed). On top of that, never the
#                   newest backup folder of ANY kind, never another name (restored-*,
#                   hand-made ones stay), and not at all while an update / deploy
#                   holds the deploy lock.
#   2. card folders $STATE/tmp/cc-jail-scratch/<id>[-x]     sandbox scratch
#                   $STATE/tmp/cc-worktree-<id>             ONLY a broken one (no .git:
#                                                           no git worktree, so the reaper
#                                                           cannot see it)
#                   only when the app says card <id> is done or cancelled AND has
#                   not changed for 24 hours. An unknown card, an open card, or an
#                   app that does not answer = kept.
#   3. stale copies $STATE/tmp/cc-worktree-<id>.stale-<time>   older than 7 days,
#                   unless card <id> is open.
#   For 2 and 3, a folder is also kept while any process has its working folder
#   in it (host or container view) or a running container mounts it.
#   4. docker       `docker builder prune -af` + dangling images (`docker image
#                   prune -f`), after a deploy or when the disk is over
#                   DISK_CLEAN_PCT. Not `-a` on images: update.sh keeps the last
#                   three `pre-update-*` image tags as its rollback point.
#   5. logs         journald vacuumed to 500M (the drop-in from disk_cleanup_ensure
#                   caps it for good); *.log over 50 MB in $INSTALL_DIR/logs and the
#                   watcher / cleanup logs rotate to one .1 copy.
# Never touched: the database and data folder, home / vault data, client.conf,
# secrets, the private code store (/opt/operationkit-private.git), the source
# folder (/opt/operationkit-src), docker volumes, anything outside the paths above.
#
# Writes $STATE/data/delivery-loop/disk-cleanup.json (numbers only):
#   {v, at, reason, before_pct, after_pct, removed, dry_run}
# The watcher's heartbeat carries it and the disk use to the app, which raises ONE
# Needs-you decision only when the disk is still over DISK_CLEAN_PCT after this ran.
#
# Off: DISK_CLEANUP="off" in client.conf (read, never written), then update.sh.
# Test hooks: OK_DISK_LIB_DIR, OK_DISK_CARDS_JSON (card answer instead of the app),
# OK_DISK_INUSE (file of in-use paths instead of /proc + docker), OK_DISK_NOW.
set -uo pipefail

CMD=${1:-}; shift || true
CONFIG=
REASON=manual
DRY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --config) shift; CONFIG=${1:-} ;;
    --reason) shift; REASON=${1:-} ;;
    --dry-run) DRY=1 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done
case "$CMD" in run|plan|pct) ;; *) echo "usage: disk-cleanup.sh run|plan|pct --config <client.conf> [--reason R] [--dry-run]" >&2; exit 2 ;; esac
[[ "$REASON" =~ ^(timer|preflight|post-deploy|manual)$ ]] || { echo "--reason must be timer, preflight, post-deploy or manual" >&2; exit 2; }
[[ "$CONFIG" =~ ^/[A-Za-z0-9._/-]+$ ]] && [[ "$CONFIG" != *..* ]] && [ -f "$CONFIG" ] || { echo "--config must be the absolute path of client.conf" >&2; exit 2; }

LIB_DIR=${OK_DISK_LIB_DIR:-$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)}
DRY_RUN=0
# shellcheck source=install/lib.sh
source "$LIB_DIR/lib.sh" >&2
set +e
conf_load "$CONFIG" >&2 || exit 1
ok_paths

TMPD=$OK_STATE/tmp
SCRATCH=$TMPD/cc-jail-scratch
BACKUPS=$OK_DIR/backups
STATE=$OK_DIR/disk-cleanup
LOG=$STATE/cleanup.log
OUT=$OK_STATE/data/delivery-loop/disk-cleanup.json
CLOSED_HOURS=24
STALE_DAYS=7

int_conf() { # KEY DEFAULT MIN MAX — an integer from client.conf, else DEFAULT
  local v; v=$(conf "$1" "$2")
  if [[ "$v" =~ ^[0-9]{1,3}$ ]] && [ "$v" -ge "$3" ] && [ "$v" -le "$4" ]; then echo "$v"; else echo "$2"; fi
}
# The counts backup.sh itself prunes with (lib.sh ok_keep_count: never below 1).
KEEP_PRE=$(ok_keep_count "$(conf BACKUP_KEEP_PRE_UPDATE 2)" 2)
KEEP_NIGHTLY=$(ok_keep_count "$(conf BACKUP_KEEP_LOCAL 4)" 4)
KEEP_RESTORE=$(ok_keep_count "$(conf BACKUP_KEEP_PRE_RESTORE 2)" 2)
CLEAN_PCT=$(int_conf DISK_CLEAN_PCT 85 50 99)

now() { echo "${OK_DISK_NOW:-$(date -u +%s)}"; }
iso() { date -u -d "@$1" +%FT%TZ; }
say() { [ "$CMD" = run ] || return 0; install -d -m 700 "$STATE"; printf '%s %s\n' "$(iso "$(now)")" "$*" >> "$LOG"; }

disk_pct() { ok_disk_used_pct "$OK_STATE"; }

if [ "$CMD" = pct ]; then disk_pct; exit 0; fi

# ── what is in use right now ───────────────────────────────────────────────────
# Process working folders (as the host sees them, and as a container sees them:
# /proc/<pid>/cwd of a containerised process reads /tmp/... for $STATE/tmp/...)
# plus every bind-mount source of a running container.
INUSE=()
load_inuse() {
  if [ -n "${OK_DISK_INUSE:-}" ]; then
    [ -f "$OK_DISK_INUSE" ] && mapfile -t INUSE < "$OK_DISK_INUSE"
    return 0
  fi
  local p l
  for p in /proc/[0-9]*; do
    l=$(readlink "$p/cwd" 2>/dev/null) || continue
    [ -n "$l" ] && [ "$l" != / ] && INUSE+=("$l")
  done
  if command -v docker >/dev/null 2>&1; then
    local ids=()
    mapfile -t ids < <(docker ps -q 2>/dev/null)
    if [ ${#ids[@]} -gt 0 ]; then
      while IFS= read -r l; do [ -n "$l" ] && INUSE+=("$l"); done \
        < <(docker inspect --format '{{range .Mounts}}{{println .Source}}{{end}}' "${ids[@]}" 2>/dev/null)
    fi
  fi
}
# in_use PATH — true when a used path is PATH itself or inside it (host or /tmp view).
in_use() {
  local d=$1 alt="" u
  case "$d" in "$TMPD"/*) alt=/tmp/${d#"$TMPD"/} ;; esac
  for u in "${INUSE[@]+"${INUSE[@]}"}"; do
    u=${u%/}
    case "$u" in "$d"|"$d"/*) return 0 ;; esac
    if [ -n "$alt" ]; then case "$u" in "$alt"|"$alt"/*) return 0 ;; esac; fi
  done
  return 1
}

# ── card status, from the app (read-only), for every card id on disk ─────────
declare -A CLOSED=() OPEN=()
CARDS_KNOWN=0
load_cards() { # IDS...
  [ $# -gt 0 ] || return 0
  local body ans id
  if [ -n "${OK_DISK_CARDS_JSON:-}" ]; then
    ans=$(cat "$OK_DISK_CARDS_JSON" 2>/dev/null)
  else
    body=$(printf '%s\n' "$@" | sort -un | head -5000 | jq -Rnc --argjson h "$CLOSED_HOURS" '{ids: [inputs | tonumber], closed_hours: $h}')
    ans=$(app_internal POST /api/internal/delivery-loop/host-cleanup/cards "$body" 2>/dev/null </dev/null)
  fi
  jq -e '.ok == true and (.closed | type) == "array" and (.open | type) == "array"' >/dev/null 2>&1 <<<"$ans" || { say "card status unreadable: card folders kept this run"; return 0; }
  while read -r id; do [[ "$id" =~ ^[0-9]{1,12}$ ]] && CLOSED[$id]=1; done < <(jq -r '.closed[]' <<<"$ans")
  while read -r id; do [[ "$id" =~ ^[0-9]{1,12}$ ]] && OPEN[$id]=1; done < <(jq -r '.open[]' <<<"$ans")
  CARDS_KNOWN=1
}

deploy_lock_held() {
  local f; f=$(ok_deploy_lock_file)
  [ -e "$f" ] || return 1
  ( flock -n 9 || exit 1 ) 9>"$f" 2>/dev/null && return 1
  return 0
}

# ── selection: prints "KIND<TAB>PATH" for every folder `run` removes ───────────
PLAN=()
add() { PLAN+=("$1"$'\t'"$2"); }

select_backups() {
  [ -d "$BACKUPS" ] && [ ! -L "$BACKUPS" ] || return 0
  if deploy_lock_held; then say "deploy lock held (update or deploy running): backups kept this run"; return 0; fi
  local newest d label keep mode
  # Newest backup folder of ANY kind (modification time), never removed.
  newest=$(find "$BACKUPS" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %f\n' 2>/dev/null | sort -n | tail -1 | cut -d' ' -f2-)
  for label in pre-update nightly pre-restore; do
    mode=complete
    case "$label" in
      pre-update) keep=$KEEP_PRE ;;
      nightly) keep=$KEEP_NIGHTLY ;;
      pre-restore) keep=$KEEP_RESTORE; mode=aside ;;
    esac
    # lib.sh decides (the same rules backup.sh prunes with); this only filters.
    while IFS= read -r d; do
      [ -n "$d" ] && [ "$(basename "$d")" != "$newest" ] || continue
      add backup "$d"
    done < <(ok_prune_plan "$BACKUPS" "$label" "$keep" "" "$mode")
  done
}

select_card_dirs() {
  local -a wts=() scr=() stale=() ids=()
  local name id d cutoff
  if [ -d "$TMPD" ] && [ ! -L "$TMPD" ]; then
    while IFS= read -r name; do
      if [[ "$name" =~ ^cc-worktree-([0-9]{1,12})$ ]]; then wts+=("$name"); ids+=("${BASH_REMATCH[1]}")
      elif [[ "$name" =~ ^cc-worktree-([0-9]{1,12})\.stale-[0-9A-Za-z]{1,40}$ ]]; then stale+=("$name"); ids+=("${BASH_REMATCH[1]}")
      fi
    done < <(find "$TMPD" -mindepth 1 -maxdepth 1 -type d -name 'cc-worktree-*' -printf '%f\n' 2>/dev/null)
  fi
  if [ -d "$SCRATCH" ] && [ ! -L "$SCRATCH" ]; then
    while IFS= read -r name; do
      if [[ "$name" =~ ^([0-9]{1,12})(-[a-z0-9-]{1,40})?$ ]]; then scr+=("$name"); ids+=("${BASH_REMATCH[1]}"); fi
    done < <(find "$SCRATCH" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' 2>/dev/null)
  fi
  [ ${#ids[@]} -gt 0 ] || return 0
  load_cards "${ids[@]}"
  [ "$CARDS_KNOWN" = 1 ] || return 0
  load_inuse
  for name in "${wts[@]+"${wts[@]}"}"; do
    id=${name#cc-worktree-}; d=$TMPD/$name
    # A real git worktree (it has .git) is the app's worktree reaper's: it also
    # checks for unpushed commits. Only a broken folder no git knows is ours.
    { [ -e "$d/.git" ] || [ -L "$d/.git" ]; } && continue
    [ -n "${CLOSED[$id]:-}" ] && [ -z "${OPEN[$id]:-}" ] && ! in_use "$d" && add worktree "$d"
  done
  for name in "${scr[@]+"${scr[@]}"}"; do
    id=${name%%-*}; d=$SCRATCH/$name
    [ -n "${CLOSED[$id]:-}" ] && [ -z "${OPEN[$id]:-}" ] && ! in_use "$d" && add scratch "$d"
  done
  cutoff=$(( $(now) - STALE_DAYS * 86400 ))
  for name in "${stale[@]+"${stale[@]}"}"; do
    id=${name#cc-worktree-}; id=${id%%.*}; d=$TMPD/$name
    [ -z "${OPEN[$id]:-}" ] || continue
    [ "$(stat -c %Y "$d" 2>/dev/null || echo "$(now)")" -lt "$cutoff" ] || continue
    in_use "$d" || add stale "$d"
  done
}

# safe_rm KIND PATH — last check before rm: a real folder (no symlink), the exact
# allow-listed name, directly inside its expected parent.
safe_rm() {
  local kind=$1 d=$2 parent base want
  base=$(basename "$d"); parent=$(dirname "$d")
  case "$kind" in
    backup)   want=$BACKUPS; [[ "$base" =~ ^(pre-update|nightly|pre-restore)-[0-9]{8}T[0-9]{6}Z$ ]] || return 1 ;;
    worktree) want=$TMPD;    [[ "$base" =~ ^cc-worktree-[0-9]{1,12}$ ]] && [ ! -e "$d/.git" ] && [ ! -L "$d/.git" ] || return 1 ;;
    stale)    want=$TMPD;    [[ "$base" =~ ^cc-worktree-[0-9]{1,12}\.stale-[0-9A-Za-z]{1,40}$ ]] || return 1 ;;
    scratch)  want=$SCRATCH; [[ "$base" =~ ^[0-9]{1,12}(-[a-z0-9-]{1,40})?$ ]] || return 1 ;;
    *) return 1 ;;
  esac
  [ "$parent" = "$want" ] && [ ! -L "$d" ] && [ -d "$d" ] || return 1
  [ "$(readlink -f "$parent")" = "$(readlink -f "$want")" ] || return 1
  [ "$DRY" = 1 ] && return 0
  rm -rf --one-file-system -- "$d"
}

rotate_logs() {
  local f
  for f in "$OK_DIR"/logs/*.log "$OK_DIR/loop-deploy/watch.log" "$LOG"; do
    [ -f "$f" ] && [ ! -L "$f" ] || continue
    [ "$(stat -c %s "$f" 2>/dev/null || echo 0)" -gt $((50 * 1024 * 1024)) ] || continue
    if [ "$DRY" = 1 ]; then echo "log	$f"; continue; fi
    mv -f "$f" "$f.1" && : > "$f"
  done
}

select_backups
select_card_dirs

if [ "$CMD" = plan ]; then
  printf '%s\n' "${PLAN[@]+"${PLAN[@]}"}"
  exit 0
fi

# ── run ─────────────────────────────────────────────────────────────────────────
[ "$(conf DISK_CLEANUP on)" = off ] && { say "DISK_CLEANUP=off in client.conf: nothing removed"; exit 0; }
install -d -m 700 "$STATE"
exec 6>"$STATE/cleanup.lock"
flock -n 6 || exit 0

BEFORE=$(disk_pct)
say "start ($REASON, disk ${BEFORE:-?}% used$([ "$DRY" = 1 ] && echo ', dry run'))"
REMOVED=0
for line in "${PLAN[@]+"${PLAN[@]}"}"; do
  kind=${line%%$'\t'*}; d=${line#*$'\t'}
  if safe_rm "$kind" "$d"; then REMOVED=$((REMOVED + 1)); say "removed $kind $(basename "$d")"
  else say "kept $kind $(basename "$d") (failed the last check)"; fi
done

if [ "$DRY" = 0 ] && command -v docker >/dev/null 2>&1; then
  if [ "$REASON" = post-deploy ] || { [ -n "$BEFORE" ] && [ "$BEFORE" -gt "$CLEAN_PCT" ]; }; then
    docker builder prune -af >/dev/null 2>&1 && say "docker build cache pruned" || say "docker builder prune failed"
    docker image prune -f >/dev/null 2>&1 && say "dangling docker images pruned" || say "docker image prune failed"
  fi
fi
if [ "$DRY" = 0 ] && command -v journalctl >/dev/null 2>&1; then
  journalctl --vacuum-size=500M >/dev/null 2>&1 || true
fi
rotate_logs

AFTER=$(disk_pct)
say "done: $REMOVED folder(s) removed, disk ${BEFORE:-?}% → ${AFTER:-?}%"
install -d -m 755 "$(dirname "$OUT")"
jq -nc --arg at "$(iso "$(now)")" --arg r "$REASON" --arg b "$BEFORE" --arg a "$AFTER" --argjson n "$REMOVED" --argjson dry "$([ "$DRY" = 1 ] && echo true || echo false)" \
  '{v:1, at:$at, reason:$r, before_pct:($b | if . == "" then null else tonumber end), after_pct:($a | if . == "" then null else tonumber end), removed:$n, dry_run:$dry}' \
  > "$OUT.tmp" && chmod 644 "$OUT.tmp" && mv -f "$OUT.tmp" "$OUT"
exit 0
