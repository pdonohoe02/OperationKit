#!/usr/bin/env bash
# Disk hygiene (obj 902829, L-33): backup retention, the free-space check before a
# backup / update / restore, and the "what is using the disk" report.
# No root, no Docker, no network.
#   bash install/test/disk-retention-test.sh
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
INST=$HERE/..
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

fails=0
check() { if [ "$2" = "$3" ]; then echo "  PASS  $1"; else echo "  FAIL  $1 (got '$2', want '$3')"; fails=$((fails+1)); fi; }
has() { if grep -q -- "$3" <<<"$2"; then echo "  PASS  $1"; else echo "  FAIL  $1 (no '$3' in: $2)"; fails=$((fails+1)); fi; }

# shellcheck source=install/lib.sh
source "$INST/lib.sh"
set +e

B=$WORK/plan
mk() { # NAME complete|partial [AGE e.g. '3 days ago']
  local d=$B/$1; mkdir -p "$d"
  : > "$d/command-center.db"; : > "$d/data.tar.gz"
  if [ "$2" = complete ]; then : > "$d/secrets.tar.gz"; echo label=x > "$d/MANIFEST"; fi
  [ -z "${3:-}" ] || touch -d "$3" "$d" "$d"/*
}
names() { sed 's#.*/##' | tr '\n' ' ' | sed 's/ $//'; }
reset() { rm -rf "$B"; mkdir -p "$B"; }

echo "== retention keeps the newest N finished backups and removes the rest"
reset
for s in 20261201T010000Z 20261202T010000Z 20261203T010000Z 20261204T010000Z 20261205T010000Z; do mk "pre-update-$s" complete; done
check "keep 3 of 5: the two oldest go" "$(ok_prune_plan "$B" pre-update 3 | names)" "pre-update-20261201T010000Z pre-update-20261202T010000Z"
check "keep 5 of 5: nothing goes" "$(ok_prune_plan "$B" pre-update 5 | names)" ""
check "keep 9 of 5: nothing goes" "$(ok_prune_plan "$B" pre-update 9 | names)" ""
check "keep 0 is read as 1: the newest always stays" "$(ok_prune_plan "$B" pre-update 0 | grep -c 20261205T010000Z)" 0
check "keep 0 is read as 1: four go" "$(ok_prune_plan "$B" pre-update 0 | wc -l | tr -d ' ')" 4
check "a keep that is not a number falls back to 3" "$(ok_prune_plan "$B" pre-update abc | wc -l | tr -d ' ')" 2
check "another label is not touched" "$(ok_prune_plan "$B" nightly 1 | names)" ""
ok_prune_backups "$B" pre-update 3 >/dev/null
check "ok_prune_backups really removes them" "$(ls "$B" | names)" "pre-update-20261203T010000Z pre-update-20261204T010000Z pre-update-20261205T010000Z"

echo "== the backup in progress and the newest finished one are never removed"
reset
mk pre-update-20261201T010000Z complete
mk pre-update-20261202T010000Z complete
mk pre-update-20261210T213604Z partial   # a deploy writing its backup right now
check "an unfinished folder newer than every finished one stays (keep 1)" "$(ok_prune_plan "$B" pre-update 1 | names)" "pre-update-20261201T010000Z"
check "the folder named as in use is never listed, even when old" \
  "$(ok_prune_plan "$B" pre-update 1 "$B/pre-update-20261201T010000Z" | names)" ""
reset
mk pre-update-20261201T010000Z complete
check "the only finished backup is never removed (keep 1)" "$(ok_prune_plan "$B" pre-update 1 | names)" ""

echo "== failed runs never push a good backup out"
reset
mk pre-update-20261201T010000Z complete
mk pre-update-20261202T010000Z complete
for s in 20261210T180000Z 20261210T190000Z 20261210T200000Z 20261210T210000Z; do mk "pre-update-$s" partial '3 hours ago'; done
check "4 unfinished + 2 finished, keep 3: no finished backup goes, and nothing newer than the last good one" \
  "$(ok_prune_plan "$B" pre-update 3 | names)" ""
mk pre-update-20261211T010000Z complete
check "once a newer finished backup exists, the old unfinished folders go; the finished ones stay (keep 3)" \
  "$(ok_prune_plan "$B" pre-update 3 | names)" "pre-update-20261210T180000Z pre-update-20261210T190000Z pre-update-20261210T200000Z pre-update-20261210T210000Z"
mk pre-update-20261210T220000Z partial   # written to just now: maybe still running
check "an unfinished folder written to in the last hour is left alone" \
  "$(ok_prune_plan "$B" pre-update 3 | grep -c 20261210T220000Z)" 0

echo "== only folders backup.sh named are touched"
reset
for s in 20261201T010000Z 20261202T010000Z; do mk "pre-update-$s" complete; done
mkdir -p "$B/pre-update-keep-this" "$WORK/elsewhere"; ln -s "$WORK/elsewhere" "$B/pre-update-20261101T010000Z"
check "a hand-named folder and a symlink are never listed" "$(ok_prune_plan "$B" pre-update 1 | names)" "pre-update-20261201T010000Z"
ok_prune_backups "$B" pre-update 1 >/dev/null
check "…and are still there after a prune" "$([ -d "$B/pre-update-keep-this" ] && [ -L "$B/pre-update-20261101T010000Z" ] && [ -d "$WORK/elsewhere" ] && echo yes)" yes
check "an empty or root backups path removes nothing" "$(ok_prune_plan / pre-update 1 | wc -l | tr -d ' ')$(ok_prune_plan '' pre-update 1 | wc -l | tr -d ' ')" 00

echo "== folders a restore set aside (pre-restore-*)"
reset
mkdir -p "$B/pre-restore-20261101T010000Z" "$B/pre-restore-20261102T010000Z" "$B/pre-restore-20261103T010000Z" "$B/pre-restore-20261210T010000Z"
touch -d '30 days ago' "$B/pre-restore-20261101T010000Z" "$B/pre-restore-20261102T010000Z" "$B/pre-restore-20261103T010000Z"
check "keep 2: old ones beyond the newest 2 go" "$(ok_prune_plan "$B" pre-restore 2 '' aside | names)" "pre-restore-20261101T010000Z pre-restore-20261102T010000Z"
touch "$B/pre-restore-20261101T010000Z"
check "one younger than 7 days stays whatever the count" "$(ok_prune_plan "$B" pre-restore 2 '' aside | names)" "pre-restore-20261102T010000Z"

echo "== what is using the disk"
reset
mk pre-update-20261201T010000Z complete; head -c 300000 /dev/zero > "$B/pre-update-20261201T010000Z/data.tar.gz"
mkdir -p "$B/pre-restore-20261101T010000Z"; head -c 900000 /dev/zero > "$B/pre-restore-20261101T010000Z/blob"
mkdir -p "$WORK/top"; mv "$B" "$WORK/top/backups"; PATH_SAVE=$PATH
mkdir -p "$WORK/nodocker"; printf '#!/usr/bin/env bash\nexit 1\n' > "$WORK/nodocker/docker"; chmod +x "$WORK/nodocker/docker"; PATH="$WORK/nodocker:$PATH"
top=$(ok_disk_top "$WORK/top")
check "the biggest comes first" "$(head -1 <<<"$top" | cut -f1 | cut -d' ' -f1)" pre-restore
has "each line names the folder count" "$top" "pre-update backups (1 folders in $WORK/top/backups)"
has "one line for a message" "$(ok_disk_top_line "$WORK/top")" "pre-restore backups (1 folders"
OK_DISK_REPORT_EVERY_S=900 ok_disk_report_write "$WORK/top" "$WORK/top/report/host-disk.json"
check "the report is the fixed JSON shape" "$(jq -r '[.v, (.free_bytes|type), (.total_bytes|type), (.items|length >= 2), (.items[0].name|test("^pre-restore backups")), (.items[0].bytes|type)] | join(",")' "$WORK/top/report/host-disk.json")" "1,number,number,true,true,number"
check "the report holds names and numbers only" "$(jq -r '[.. | objects | keys[]] | unique | join(",")' "$WORK/top/report/host-disk.json")" "at,bytes,free_bytes,items,name,total_bytes,v"
touch -d '1 minute ago' "$WORK/top/report/host-disk.json"; before=$(stat -c %Y "$WORK/top/report/host-disk.json")
ok_disk_report_write "$WORK/top" "$WORK/top/report/host-disk.json"
check "it is not rewritten more often than every 15 minutes" "$(stat -c %Y "$WORK/top/report/host-disk.json")" "$before"
PATH=$PATH_SAVE
check "sizes read as GiB / MiB" "$(ok_human_bytes 3221225472) / $(ok_human_bytes 52428800)" "3.0 GiB / 50 MiB"

# ── end to end: backup.sh, update.sh and restore on a fake install ─────────────
OK=$WORK/ok
mkdir -p "$OK/state/data" "$OK/state/home" "$OK/secrets" "$WORK/bin"
chmod 700 "$OK/secrets"
sed -e "s#^INSTALL_DIR=.*#INSTALL_DIR=\"$OK\"#" -e 's#^BACKUP_KEEP_PRE_UPDATE=.*#BACKUP_KEEP_PRE_UPDATE="2"#' "$INST/client.conf.example" > "$WORK/client.conf"
printf 'OK_BACKUP_PASSWORD=%s\n' "fake-restic-password-for-tests" > "$OK/secrets/stack.env"; chmod 600 "$OK/secrets/stack.env"
python3 -I -c 'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.executescript("CREATE TABLE workspaces(id); CREATE TABLE users(id); CREATE TABLE objectives(id); CREATE TABLE projects(id); INSERT INTO objectives VALUES(1);"); c.close()' "$OK/state/data/command-center.db"
echo keepme > "$OK/state/data/marker"
cat > "$WORK/bin/id" <<'EOF2'
#!/usr/bin/env bash
if [ "${1:-}" = -u ]; then echo 0; else exec /usr/bin/id "$@"; fi
EOF2
cat > "$WORK/bin/docker" <<'EOF2'
#!/usr/bin/env bash
case "${1:-}" in inspect|image|info|system) exit 1 ;; *) exit 0 ;; esac
EOF2
cat > "$WORK/bin/curl" <<'EOF2'
#!/usr/bin/env bash
[[ " $* " == *" http://127.0.0.1:3002/api/health "* ]]
EOF2
chmod +x "$WORK/bin/"*
export PATH="$WORK/bin:$PATH"
BK="$INST/backup.sh"; CFG=$WORK/client.conf
pre() { find "$OK/backups" -mindepth 1 -maxdepth 1 -type d -name 'pre-update-*' 2>/dev/null | sort; }

echo "== backup.sh run --label pre-update keeps BACKUP_KEEP_PRE_UPDATE"
mkdir -p "$OK/backups/pre-update-keep-this"
for i in 1 2 3 4; do out=$(bash "$BK" run --label pre-update --config "$CFG" 2>&1) || { echo "$out"; break; }; last=$(pre | grep -v keep-this | tail -1); done
check "4 pre-update backups taken, 2 kept" "$(pre | grep -cv keep-this)" 2
check "the one just taken is one of them" "$(pre | grep -v keep-this | tail -1)" "$last"
has "the run says what it removed" "$out" "removed old backup pre-update-"
check "every kept folder is finished" "$(for d in $(pre | grep -v keep-this); do [ -f "$d/MANIFEST" ] || echo no; done)" ""
check "a folder a person named by hand is still there" "$([ -d "$OK/backups/pre-update-keep-this" ] && echo yes)" yes
# A run that died half way, older than the good ones, plus one "still being written".
mkdir -p "$OK/backups/pre-update-20200101T000000Z" "$OK/backups/pre-update-20200102T000000Z"
touch -d '2 days ago' "$OK/backups/pre-update-20200101T000000Z"
mkdir -p "$OK/backups/pre-restore-20200101T000000Z" "$OK/backups/pre-restore-20200102T000000Z" "$OK/backups/pre-restore-20200103T000000Z"
touch -d '30 days ago' "$OK/backups/pre-restore-20200101T000000Z" "$OK/backups/pre-restore-20200102T000000Z" "$OK/backups/pre-restore-20200103T000000Z"
out=$(bash "$BK" run --label pre-update --config "$CFG" 2>&1) && rc=0 || rc=$?
check "the next backup exits 0" "$rc" 0
check "an old unfinished folder is removed" "$([ -d "$OK/backups/pre-update-20200101T000000Z" ] && echo there || echo gone)" gone
check "an unfinished folder written to in the last hour is left alone" "$([ -d "$OK/backups/pre-update-20200102T000000Z" ] && echo there || echo gone)" there
check "old set-aside folders are capped at BACKUP_KEEP_PRE_RESTORE (2)" "$(find "$OK/backups" -maxdepth 1 -name 'pre-restore-*' | sort | names)" "pre-restore-20200102T000000Z pre-restore-20200103T000000Z"
rm -rf "$OK/backups/pre-update-20200102T000000Z"

echo "== a dry run removes nothing"
n_before=$(pre | wc -l)
sed -i 's#^BACKUP_KEEP_PRE_UPDATE=.*#BACKUP_KEEP_PRE_UPDATE="1"#' "$CFG"
out=$(DRY_RUN=1 bash -c "source '$INST/lib.sh'; ok_prune_backups '$OK/backups' pre-update 1" 2>&1)
has "it says what it would remove" "$out" "would remove old backup"
check "and removes nothing" "$(pre | wc -l)" "$n_before"

echo "== too little free space: the backup stops before writing anything"
n_before=$(pre | wc -l)
out=$(OK_DISK_FREE_BYTES=1000000 bash "$BK" run --label pre-update --config "$CFG" 2>&1) && rc=0 || rc=$?
check "exit code 28" "$rc" 28
has "the message is marked LOW-DISK" "$out" "LOW-DISK: not enough free disk space for the pre-update backup"
has "it says how much is free" "$out" "0 MiB free"
has "it says how much is needed" "$out" "GiB needed"
has "it says what is using the space" "$out" "Biggest on this server: pre-update backups"
check "no new backup folder, none removed" "$(pre | wc -l)" "$n_before"

echo "== too little free space: update.sh stops before the backup and before any change"
out=$(OK_DEPLOY_LOCK_HELD=1 OK_DISK_FREE_BYTES=$((5 * 1073741824)) bash "$INST/update.sh" --config "$CFG" 2>&1) && rc=0 || rc=$?
check "exit code 28" "$rc" 28
has "free and needed are both in the message" "$out" "LOW-DISK: not enough free disk space to update safely (.* for the pre-update backup + 10 GB for the new images): 5.0 GiB free .* about 10.* GiB needed. Nothing was changed."
check "no backup was started" "$(pre | wc -l)" "$n_before"
check "the Backup step was never reached" "$(grep -c 'Backup pre-update' <<<"$out")" 0
sed -i 's#^DEPLOY_MIN_FREE_GB=.*#DEPLOY_MIN_FREE_GB="2"#' "$CFG"
out=$(OK_DEPLOY_LOCK_HELD=1 OK_DISK_FREE_BYTES=$((5 * 1073741824)) bash "$INST/update.sh" --config "$CFG" --dry-run 2>&1) && rc=0 || rc=$?
has "a dry run only says it would check" "$out" "would check the free disk space (pre-update backup + 2 GB for new images)"
sed -i 's#^DEPLOY_MIN_FREE_GB=.*#DEPLOY_MIN_FREE_GB="lots"#' "$CFG"
out=$(bash "$BK" list --config "$CFG" 2>&1) && rc=0 || rc=$?
has "a DEPLOY_MIN_FREE_GB that is not a number is refused" "$out" "DEPLOY_MIN_FREE_GB must be a whole number"
sed -i -e 's#^DEPLOY_MIN_FREE_GB=.*#DEPLOY_MIN_FREE_GB="10"#' -e 's#^BACKUP_KEEP_PRE_UPDATE=.*#BACKUP_KEEP_PRE_UPDATE="0"#' "$CFG"
out=$(bash "$BK" list --config "$CFG" 2>&1) && rc=0 || rc=$?
has "BACKUP_KEEP_PRE_UPDATE=0 is refused (it would keep no rollback point)" "$out" "BACKUP_KEEP_PRE_UPDATE must be a whole number, 1 or more"
sed -i 's#^BACKUP_KEEP_PRE_UPDATE=.*#BACKUP_KEEP_PRE_UPDATE="2"#' "$CFG"

echo "== too little free space: a restore stops before the app is stopped or data is moved"
src=$(pre | grep -v keep-this | tail -1)
out=$(OK_DISK_FREE_BYTES=1000000 bash "$BK" restore "$src" --config "$CFG" --yes 2>&1) && rc=0 || rc=$?
check "exit code 28" "$rc" 28
has "the message is marked LOW-DISK" "$out" "LOW-DISK: not enough free disk space to restore"
check "the data is where it was" "$(cat "$OK/state/data/marker" 2>/dev/null)" keepme
check "nothing was moved aside" "$(find "$OK/backups" -maxdepth 1 -name 'pre-restore-2026*' -o -maxdepth 1 -name 'pre-restore-203*' | wc -l | tr -d ' ')" 0

echo
if [ "$fails" -eq 0 ]; then echo "disk-retention-test: all passed"; else echo "disk-retention-test: $fails FAILED"; exit 1; fi
