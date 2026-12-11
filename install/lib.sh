# shellcheck shell=bash disable=SC2034
# install/lib.sh — shared helpers for the Operation Kit client installer.
#
# Sourced by install.sh, install/*.sh. Contract (same as scripts/migrate/lib.sh,
# which this is ported from, minus the operator-specific paths):
#   * set -euo pipefail.
#   * --dry-run prints every mutating command and changes nothing. Read-only
#     probes still run so the plan is real.
#   * NEVER print a secret value. Secrets are generated straight into files with
#     mode 600 and are referred to by NAME only. Do not add `set -x` anywhere.
set -euo pipefail

OK_LIB_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
OK_REPO_DIR=$(cd "$OK_LIB_DIR/.." && pwd)
DRY_RUN=${DRY_RUN:-0}

# ── Output ────────────────────────────────────────────────────────────────────
_ts()  { date -u +%H:%M:%S; }
log()  { printf '[%s] %s\n' "$(_ts)" "$*"; }
warn() { printf '[%s] WARN: %s\n' "$(_ts)" "$*" >&2; }
die()  { printf '[%s] STOP: %s\n' "$(_ts)" "$*" >&2; exit 1; }
step() { printf '\n[%s] ━━ %s\n' "$(_ts)" "$*"; }

PASS_COUNT=0
FAIL_COUNT=0
pass() { PASS_COUNT=$((PASS_COUNT + 1)); printf '  PASS  %s\n' "$*"; }
fail() { FAIL_COUNT=$((FAIL_COUNT + 1)); printf '  FAIL  %s\n' "$*"; }

# run CMD... — execute, or print it under --dry-run.
run() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '  [dry-run] %s\n' "$*"
    return 0
  fi
  "$@"
}

require_root() {
  if [ "$(id -u)" -ne 0 ]; then
    if [ "$DRY_RUN" -eq 1 ]; then warn "not root — fine for --dry-run, required for a real install"; return 0; fi
    die "run as root (sudo ./install.sh ...)"
  fi
}

# ── Client config (KEY="value" file — parsed, never sourced/executed) ─────────
declare -A CONF=()

# conf_load FILE — read KEY=value / KEY="value" lines into CONF.
conf_load() {
  local file=$1 line key val n=0
  [ -f "$file" ] || die "config file not found: $file"
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    line=${line%$'\r'}
    [[ "$line" =~ ^[[:space:]]*(#|$) ]] && continue
    if [[ "$line" =~ ^[[:space:]]*([A-Z][A-Z0-9_]*)=(.*)$ ]]; then
      key=${BASH_REMATCH[1]}
      val=${BASH_REMATCH[2]}
      val=${val%"${val##*[![:space:]]}"}          # trim trailing space
      if [[ "$val" =~ ^\"(.*)\"$ ]] || [[ "$val" =~ ^\'(.*)\'$ ]]; then val=${BASH_REMATCH[1]}; fi
      CONF[$key]=$val
    else
      die "$file line $n is not KEY=\"value\": fix or comment it out"
    fi
  done < "$file"
}

# conf KEY [DEFAULT]
conf() { local v=${CONF[$1]-}; printf '%s' "${v:-${2-}}"; }

# ok_cb_memory_ok SIZE / ok_cb_cpus_ok N — client.conf BROWSER_MEMORY (512m, 2g)
# and BROWSER_CPUS (1, 1.5), the card browser's resource cap (obj 902618). A typo
# would make `docker compose up` refuse the whole file, so conf_validate stops first.
ok_cb_memory_ok() { [[ "$1" =~ ^[1-9][0-9]*[mMgG]$ ]]; }
ok_cb_cpus_ok() { [[ "$1" =~ ^([1-9][0-9]*(\.[0-9]+)?|0\.[0-9]*[1-9][0-9]*)$ ]]; }

# admin_email — ADMIN_EMAIL, else the first ACCESS_ALLOWED_EMAILS entry, lower-cased.
# The installer links the first admin to it so the Cloudflare sign-in is the only one.
admin_email() {
  local e
  e=$(conf ADMIN_EMAIL)
  [ -n "$e" ] || e=$(conf ACCESS_ALLOWED_EMAILS | cut -d, -f1)
  printf '%s' "$e" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]'
}

# one_login_on — does this install sign people in at the Cloudflare Access door?
# True only when Access is actually configured (the app has a team + AUD to
# verify against) AND there is an admin email for Access to match on. The first
# admin is then not forced to change a password they never had (obj 900108).
one_login_on() {
  [ -n "$(env_get "$OK_SECRETS_ENV" OK_CF_ACCESS_AUD)" ] || return 1
  [ -n "$(env_get "$OK_SECRETS_ENV" OK_CF_ACCESS_TEAM)" ] || return 1
  [ -n "$(admin_email)" ] || return 1
  return 0
}

# local_mode — is this a local-only install (--skip-cloudflare)? Set by the
# caller (OK_LOCAL_ONLY=1), or remembered in install.env by install.sh so the
# other scripts (verify, admin-password, claude-login, update) agree with it.
local_mode() {
  case "${OK_LOCAL_ONLY-}" in 1) return 0 ;; 0) return 1 ;; esac
  # Installs from before OK_LOCAL_ONLY existed: no tunnel profile = local only.
  grep -qsE '^(OK_LOCAL_ONLY=1|COMPOSE_PROFILES=)$' "$(conf INSTALL_DIR /opt/operationkit)/install.env"
}

# conf_validate — fail early with plain-language messages. In local mode
# (--skip-cloudflare) DOMAIN, ZONE and the Access settings are optional: there is
# no tunnel, no DNS and no Cloudflare door, so nothing reads them.
conf_validate() {
  local slug domain zone local_only=0
  local_mode && local_only=1
  slug=$(conf CLIENT_SLUG); domain=$(conf DOMAIN); zone=$(conf ZONE)
  [ -n "$(conf CLIENT_NAME)" ] || die "CLIENT_NAME is empty in the config file"
  [[ "$slug" =~ ^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$ ]] || die "CLIENT_SLUG must be 3-40 lowercase letters, digits or dashes (got '$slug')"
  if [ "$local_only" -eq 0 ] || [ -n "$domain$zone" ]; then
    local hint=""; [ "$local_only" -eq 1 ] || hint=" (or install with --skip-cloudflare for a local-only test install)"
    [[ "$domain" =~ ^[a-z0-9.-]+\.[a-z]{2,}$ ]] || die "DOMAIN does not look like a web address (got '$domain')$hint"
    [[ "$zone" =~ ^[a-z0-9.-]+\.[a-z]{2,}$ ]] || die "ZONE does not look like a domain (got '$zone')$hint"
    case "$domain" in *."$zone"|"$zone") ;; *) die "DOMAIN ($domain) must sit under ZONE ($zone)" ;; esac
  fi
  [[ "$(conf ADMIN_USERNAME admin)" =~ ^[a-z][a-z0-9._-]{1,31}$ ]] || die "ADMIN_USERNAME must be lowercase, 2-32 chars"
  [ -z "$(conf ADMIN_EMAIL)" ] || [[ "$(conf ADMIN_EMAIL)" =~ ^[^[:space:]@,]+@[^[:space:]@,]+\.[^[:space:]@,]+$ ]] \
    || die "ADMIN_EMAIL does not look like an email address (got '$(conf ADMIN_EMAIL)')"
  case "$(conf ACCESS_LOGIN_METHOD otp)" in otp|google|microsoft) ;; *) die "ACCESS_LOGIN_METHOD must be otp, google or microsoft" ;; esac
  case "$(conf API_KEY_AUTH_BYPASS on)" in on|yes|1|true|off|no|0|false) ;; *) die "API_KEY_AUTH_BYPASS must be on or off (got '$(conf API_KEY_AUTH_BYPASS)')" ;; esac
  case "$(conf API_BROWSER_INTEGRITY_EXCEPTION on)" in on|yes|1|true|off|no|0|false) ;; *) die "API_BROWSER_INTEGRITY_EXCEPTION must be on or off (got '$(conf API_BROWSER_INTEGRITY_EXCEPTION)')" ;; esac
  [ "$local_only" -eq 1 ] || [ -n "$(conf ACCESS_ALLOWED_EMAILS)$(conf ACCESS_ALLOWED_EMAIL_DOMAIN)" ] \
    || die "set ACCESS_ALLOWED_EMAILS (or the optional ACCESS_ALLOWED_EMAIL_DOMAIN) — otherwise nobody could open the site"
  [ -z "$(conf ACCESS_ALLOWED_EMAIL_DOMAIN)" ] || [[ "$(conf ACCESS_ALLOWED_EMAIL_DOMAIN)" =~ ^[a-z0-9.-]+\.[a-z]{2,}$ ]] \
    || die "ACCESS_ALLOWED_EMAIL_DOMAIN must be a bare domain like example.com — no @, no spaces, lowercase (got '$(conf ACCESS_ALLOWED_EMAIL_DOMAIN)')"
  [ "$local_only" -eq 1 ] || [ -n "$(admin_email)" ] \
    || warn "ADMIN_EMAIL is empty and ACCESS_ALLOWED_EMAILS has no address — the first admin is not linked to a Cloudflare sign-in and will use the password page. Set ADMIN_EMAIL to fix."
  case "$(conf CLAUDE_AUTH login)" in login|api-key) ;; *) die "CLAUDE_AUTH must be login or api-key" ;; esac
  case "$(conf SESSION_ISOLATION docker)" in docker|tmux) ;; *) die "SESSION_ISOLATION must be docker or tmux" ;; esac
  # Card browser lockdown (obj 900024). A typo in one of these would otherwise
  # be read as "off" by the app and silently drop a control, so validate here.
  local _bk
  for _bk in BROWSER_SANDBOX BROWSER_EGRESS_GUARD BROWSER_ALLOW_LOOPBACK BROWSER_ALLOW_PRIVATE_NETWORK BROWSER_BOTS_PUBLIC_WEB; do
    case "$(conf "$_bk" on)" in on|yes|1|true|off|no|0|false) ;; *) die "$_bk must be on or off (got '$(conf "$_bk")')" ;; esac
  done
  # The card browser's resource cap (obj 902618): a docker size (512m, 2g) and a
  # CPU count (1, 1.5, 2). A typo would make `docker compose up` refuse the file.
  ok_cb_memory_ok "$(conf BROWSER_MEMORY 4g)" || die "BROWSER_MEMORY must look like 1g or 1536m (got '$(conf BROWSER_MEMORY)')"
  ok_cb_cpus_ok "$(conf BROWSER_CPUS 2)" || die "BROWSER_CPUS must be a number like 1 or 1.5 (got '$(conf BROWSER_CPUS)')"
  # Say it out loud rather than letting an install quietly run unsandboxed.
  case "$(conf BROWSER_SANDBOX on)" in off|no|0|false)
    log "  WARNING: BROWSER_SANDBOX is off — the card browser runs with NO operating-system sandbox." ;;
  esac
  case "$(conf BROWSER_ALLOW_PRIVATE_NETWORK off)" in on|yes|1|true)
    log "  WARNING: BROWSER_ALLOW_PRIVATE_NETWORK is on — the card browser may reach this server's private network." ;;
  esac
  local a
  IFS=',' read -r -a _agents <<< "$(conf AGENTS_ENABLED general)"
  for a in "${_agents[@]}"; do
    a=${a// /}
    case "$a" in general|cto|cmo|coo|cfo) ;; *) die "AGENTS_ENABLED: unknown agent '$a' (allowed: general, cto, cmo, coo, cfo)" ;; esac
  done
  [[ "$(conf INSTALL_DIR /opt/operationkit)" == /* ]] || die "INSTALL_DIR must be an absolute path"
  [ -z "$(conf DOCKER_BRIDGE_IP)" ] || private_ipv4 "$(conf DOCKER_BRIDGE_IP)" \
    || die "DOCKER_BRIDGE_IP must be a private (RFC 1918) IPv4 address — the app must never be published on a public address"
  local k
  [ -z "$(conf MEMORY_BACKUP_KEEP_DAYS)" ] || [[ "$(conf MEMORY_BACKUP_KEEP_DAYS)" =~ ^[1-9][0-9]{0,3}$ ]] \
    || die "MEMORY_BACKUP_KEEP_DAYS must be a whole number of days, 1 or more (got '$(conf MEMORY_BACKUP_KEEP_DAYS)')"
  for k in BACKUP_KEEP_LOCAL BACKUP_KEEP_DAILY BACKUP_KEEP_WEEKLY BACKUP_KEEP_MONTHLY; do
    [ -z "$(conf "$k")" ] || [[ "$(conf "$k")" =~ ^[0-9]{1,3}$ ]] || die "$k must be a whole number (got '$(conf "$k")')"
  done
  # obj 902829: how many rollback points / set-aside folders stay on the disk. Never 0:
  # that would remove the only one.
  for k in BACKUP_KEEP_PRE_UPDATE BACKUP_KEEP_PRE_RESTORE; do
    [ -z "$(conf "$k")" ] || [[ "$(conf "$k")" =~ ^[1-9][0-9]{0,2}$ ]] || die "$k must be a whole number, 1 or more (got '$(conf "$k")')"
  done
  [ -z "$(conf DEPLOY_MIN_FREE_GB)" ] || [[ "$(conf DEPLOY_MIN_FREE_GB)" =~ ^[0-9]{1,4}$ ]] \
    || die "DEPLOY_MIN_FREE_GB must be a whole number of GB (got '$(conf DEPLOY_MIN_FREE_GB)')"
  local bt; bt=$(conf BACKUP_TARGET)
  [ -z "$bt" ] || [[ "$bt" =~ ^(s3|b2):[^[:space:]]+$ ]] \
    || die "BACKUP_TARGET must look like s3:https://<endpoint>/<bucket>/<folder> or b2:<bucket>:<folder> (got '$bt')"
  case "$(conf BACKUP_HOME archive)" in archive|offsite) ;; *) die "BACKUP_HOME must be archive or offsite (got '$(conf BACKUP_HOME)')" ;; esac
  # obj 901741: the docker-proxy sidecar reads exactly "on" or "off".
  case "$(conf HOST_RUNNER off)" in
    off) ;;
    on) log "  NOTE: HOST_RUNNER is on — the Docker policy sidecar allows the Operation Kit Dev host runner (privileged, pinned to this checkout's script)." ;;
    *) die "HOST_RUNNER must be on or off (got '$(conf HOST_RUNNER)')" ;;
  esac
}

# other_backup_jobs — print one line per backup job on this server that is NOT
# the built-in one (/etc/cron.d/operationkit-backup): a systemd timer, a file in
# /etc/cron.d or a line in root's crontab that mentions restic, b2 or backup.
# Two nightly backups of the same data double the load, fight over the restic
# repository lock and make it unclear which copy is the real one, so the
# installer, update.sh (through install.sh) and b2-setup.sh all name them.
# Read-only. OK_CRON_DIR / OK_ROOT_CRONTAB: test hooks only.
other_backup_jobs() {
  local d=${OK_CRON_DIR:-/etc/cron.d} f
  # dpkg-db-backup.timer ships with Ubuntu (it saves the package database): not ours.
  systemctl list-timers --all --no-legend 2>/dev/null | grep -iE 'b2|restic|backup' | grep -vE 'operationkit|dpkg-db-backup' \
    | awk '{print "systemd timer " $(NF-1)}' || true
  for f in "$d"/*; do
    [ -f "$f" ] || continue
    case "$(basename "$f")" in operationkit-backup|operationkit-backup.tmp) continue ;; esac
    grep -vE '^[[:space:]]*(#|$)' "$f" 2>/dev/null | grep -qiE 'restic|backup|\<b2\>' && echo "cron file $f"
  done
  local tab
  if [ -n "${OK_ROOT_CRONTAB-}" ]; then tab=$(cat "$OK_ROOT_CRONTAB" 2>/dev/null || true)
  else tab=$(crontab -l -u root 2>/dev/null || true); fi
  grep -vE '^[[:space:]]*(#|$)' <<<"$tab" | grep -iE 'restic|backup|\<b2\>' | sed 's/^/root crontab: /' || true
}

# conf_set FILE KEY VALUE — position-preserving upsert of KEY="VALUE" in a
# client.conf. Only for NON-secret settings (client.conf never holds a secret).
# Keeps the file's mode and owner, and updates CONF too.
conf_set() {
  local file=$1 key=$2 val=$3 tmp
  [[ "$val" != *'"'* && "$val" != *$'\n'* ]] || die "conf_set: the $key value must not contain quotes or newlines"
  if [ "$DRY_RUN" -eq 1 ]; then printf '  [dry-run] would set %s in %s\n' "$key" "$file"; return 0; fi
  tmp=$(mktemp "$file.XXXXXX")
  OK_K=$key OK_V=$val awk '
    BEGIN { k = ENVIRON["OK_K"]; v = ENVIRON["OK_V"]; done = 0 }
    (!done && $0 ~ ("^[[:space:]]*" k "=")) { print k "=\"" v "\""; done = 1; next }
    { print }
    END { if (!done) print k "=\"" v "\"" }
  ' "$file" > "$tmp"
  chmod --reference="$file" "$tmp" 2>/dev/null || true
  chown --reference="$file" "$tmp" 2>/dev/null || true
  mv "$tmp" "$file"
  CONF[$key]=$val
}

# db_inspect DB — integrity-check a SQLite file and count the rows of the main
# tables with whatever the host has: sqlite3, else python3 (on every Ubuntu
# server image), else node. Prints "integrity=<result>" and then one
# "<table>=<rows>" line per table ("<table>=missing" when it does not exist).
# Returns 2 when none of the three tools is available.
db_inspect() {
  local db=$1 t
  if command -v sqlite3 >/dev/null 2>&1; then
    printf 'integrity=%s\n' "$(sqlite3 "file:$db?mode=ro" 'PRAGMA integrity_check' 2>&1 | head -1)"
    for t in workspaces users objectives projects; do
      printf '%s=%s\n' "$t" "$(sqlite3 "file:$db?mode=ro" "SELECT count(*) FROM $t" 2>/dev/null || echo missing)"
    done
  elif command -v python3 >/dev/null 2>&1; then
    python3 -I -c '
import sqlite3, sys
c = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True)
try:
    print("integrity=" + str(c.execute("PRAGMA integrity_check").fetchone()[0]))
except Exception as e:
    print("integrity=" + str(e).replace("\n", " "))
for t in ("workspaces", "users", "objectives", "projects"):
    try:
        print(t + "=" + str(c.execute("SELECT count(*) FROM " + t).fetchone()[0]))
    except Exception:
        print(t + "=missing")
' "$db"
  elif command -v node >/dev/null 2>&1 && node --no-warnings -e 'require("node:sqlite")' >/dev/null 2>&1; then
    node --no-warnings -e '
const { DatabaseSync } = require("node:sqlite");
let d;
try {
  d = new DatabaseSync(process.argv[1], { readOnly: true });
  console.log("integrity=" + Object.values(d.prepare("PRAGMA integrity_check").get())[0]);
} catch (e) { console.log("integrity=" + String(e.message).replace(/\n/g, " ")); process.exit(0); }
for (const t of ["workspaces", "users", "objectives", "projects"]) {
  try { console.log(t + "=" + d.prepare("SELECT count(*) AS n FROM " + t).get().n); } catch { console.log(t + "=missing"); }
}' "$db"
  else
    return 2
  fi
}

# site_label — how scripts name the install in messages.
site_label() { if [ -n "$(conf DOMAIN)" ] && ! local_mode; then printf 'https://%s' "$(conf DOMAIN)"; else printf '%s (local only)' "$(conf CLIENT_SLUG)"; fi; }

# ── Install layout (everything below INSTALL_DIR; nothing operator-specific) ──
#   $OK_DIR/state/   data, the app user's home, Claude accounts  (backed up)
#   $OK_DIR/secrets/ generated secrets, mode 700/600             (never printed)
#   $OK_DIR/install.env  non-secret settings compose reads
ok_paths() {
  OK_DIR=$(conf INSTALL_DIR /opt/operationkit)
  OK_STATE=$OK_DIR/state
  OK_SECRETS=$OK_DIR/secrets
  OK_SECRETS_ENV=$OK_SECRETS/stack.env
  OK_SETTINGS_ENV=$OK_DIR/install.env
  OK_ADMIN_SETUP_FILE=$OK_SECRETS/first-admin-setup-password
  OK_COMPOSE_FILE=$OK_REPO_DIR/install/docker-compose.yml
}

# The app's in-container home directory is defined by the app source (config.ts
# LEGACY_APP_HOME), not by the installer. Read it from the source so this
# installer never hard-codes a person's username. The compose file mounts the
# app home there AND passes it as USER_HOME, so the app never has to guess.
app_home() {
  local h
  h=$(sed -n "s/^export const LEGACY_APP_HOME = '\([^']*\)'.*/\1/p" "$OK_REPO_DIR/app/server/src/config.ts" | head -1)
  [ -n "$h" ] || die "could not read the app home path from app/server/src/config.ts"
  printf '%s' "$h"
}

# ── Secrets: generated on this server, written straight to a 600 file ────────
rand_hex() { openssl rand -hex 32; }
rand_b64() { openssl rand -base64 32; }
rand_sk()  { printf 'sk-%s' "$(openssl rand -hex 24)"; }

# kek_file_ensure — D2 (obj 900540): the secrets-store key-encryption key lives in
# its OWN host file, $OK_SECRETS/secrets-kek (root, mode 400), mounted read-only
# into the app container only (install/docker-compose.yml). Sessions never see
# it: sandboxes do not mount secrets/, and the app no longer receives the key as
# an environment variable. The file is created from the SECRETS_MASTER_KEY already
# in stack.env, so an existing install keeps decrypting with the same key.
#
# The stack.env copy is KEPT on purpose (same root-only folder): an older
# install.sh run after a rollback would otherwise find no SECRETS_MASTER_KEY,
# generate a NEW one and orphan every stored secret. It is no longer handed to
# the container. Two different values = stop: never guess which key is real.
kek_file_ensure() {
  local file=$OK_SECRETS/secrets-kek env_key cur
  env_key=$(env_get "$OK_SECRETS_ENV" SECRETS_MASTER_KEY)
  if [ -f "$file" ]; then
    cur=$(tr -d "\n" < "$file")
    if [ -n "$env_key" ] && [ "$cur" != "$env_key" ]; then
      die "secrets/secrets-kek and SECRETS_MASTER_KEY in secrets/stack.env hold DIFFERENT keys. Restore the right one from a backup (INSTALL.md, Encryption key) — the installer will not guess."
    fi
    [ "$DRY_RUN" -eq 1 ] || { chmod 400 "$file"; chown 0:0 "$file" 2>/dev/null || true; }
    log "  secrets KEK: kept (secrets/secrets-kek, mode 400)"
    return 0
  fi
  # Dry run: secret_ensure did not really write stack.env, so there may be no key yet.
  if [ "$DRY_RUN" -eq 1 ]; then printf "  [dry-run] would write %s (mode 400) from SECRETS_MASTER_KEY\n" "$file"; return 0; fi
  [ -n "$env_key" ] || die "SECRETS_MASTER_KEY is missing from secrets/stack.env — cannot create secrets/secrets-kek"
  # printf is a shell builtin (no argv in ps); umask 277 = the file is born 0400.
  (umask 277; printf "%s\n" "$env_key" > "$file")
  chmod 400 "$file"; chown 0:0 "$file" 2>/dev/null || true
  log "  secrets KEK: written to secrets/secrets-kek (mode 400), from the existing key"
}

# audit_retention_cron_ensure — D5 (obj 900540): the secrets audit log keeps one
# year in the database; once a month older rows are exported to
# state/data/audit-exports/ (JSONL + .sha256, inside the nightly backup) and only
# then pruned, by the app's own audited retention job. The job writes an
# audit_prune row naming the file and its hash. OK_RETENTION_CRON_FILE: test hook.
audit_retention_cron_ensure() {
  local cron_file=${OK_RETENTION_CRON_FILE:-/etc/cron.d/operationkit-secrets-audit-retention}
  local line="15 4 1 * * root docker exec command-center tsx server/src/scripts/secrets-audit-retention.ts --apply >> $OK_DIR/logs/secrets-audit-retention.log 2>&1"
  if [ "$DRY_RUN" -eq 1 ]; then log "  [dry-run] would write $cron_file: monthly secrets audit export + prune (keeps 1 year)"; return 0; fi
  install -d -m 755 "$OK_DIR/logs"
  { echo "# Operation Kit secrets audit retention (D5: 1 year in the database, then export + prune)."
    echo "# Written by install.sh. Exports: $OK_STATE/data/audit-exports/. Docs: docs/security.md, Audit log retention."
    echo "SHELL=/bin/bash"; echo "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
    echo "$line"; } > "$cron_file.tmp"
  chmod 644 "$cron_file.tmp"; mv "$cron_file.tmp" "$cron_file"
  log "  secrets audit log: kept 1 year, then exported to state/data/audit-exports/ and pruned (monthly)"
}

# host_schedules_ensure — obj 902559: the Workflows page lists this server's own
# scheduled jobs (nightly backup, secrets-audit export, the B2 timer). The app
# container cannot read /etc/cron.d or systemd, so root writes a read-only
# snapshot into the app's data folder: now, and every 15 minutes from its own
# cron.d file. The snapshot holds schedules, a short command summary (NAME=value
# and token-looking words hidden) and log paths; never a cron environment line.
# Idempotent. OK_HOST_SCHEDULES_CRON_FILE: test hook.
host_schedules_ensure() {
  local cron_file=${OK_HOST_SCHEDULES_CRON_FILE:-/etc/cron.d/operationkit-host-schedules}
  local out=$OK_STATE/data/host-schedules.json
  local line="*/15 * * * * root bash $OK_LIB_DIR/host-schedules.sh --out $out >/dev/null 2>&1"
  if [ "$DRY_RUN" -eq 1 ]; then log "  [dry-run] would write $cron_file and $out (read-only list of this server's scheduled jobs)"; return 0; fi
  { echo "# Operation Kit: refresh the read-only list of this server's scheduled jobs for the Workflows page."
    echo "# Written by install.sh. Reads /etc/cron.d and systemd timers; writes only $out."
    echo "SHELL=/bin/bash"; echo "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
    echo "$line"; } > "$cron_file.tmp"
  chmod 644 "$cron_file.tmp"; mv "$cron_file.tmp" "$cron_file"
  if [ -d "$OK_STATE/data" ]; then
    bash "$OK_LIB_DIR/host-schedules.sh" --out "$out" || warn "could not write $out (the Workflows page will say server schedules are not available)"
  fi
  log "  server schedules: listed on the Workflows page (refreshed every 15 minutes)"
}

# ok_deploy_lock FD — obj 902638: ONE lock for every code change on this server:
# a person's `update.sh`, Dev's deploy and the delivery loop's host deploy watcher
# (host-runner.sh takes the same file). Non-blocking: when another deploy or update
# holds it, this says so and stops. A caller that already holds it (host-runner.sh
# runs update.sh under it) sets OK_DEPLOY_LOCK_HELD=1. OK_DEPLOY_LOCK_FILE: test hook.
ok_deploy_lock_file() { printf '%s' "${OK_DEPLOY_LOCK_FILE:-$OK_DIR/dev-ops/deploy.lock}"; }
ok_deploy_lock() {
  local fd=${1:-8} f
  [ "${OK_DEPLOY_LOCK_HELD:-0}" = 1 ] && return 0
  f=$(ok_deploy_lock_file)
  install -d -m 755 "$(dirname "$f")"
  eval "exec $fd>\"\$f\""
  flock -n "$fd" || die "another deploy or update is running on this server right now (lock: $f). Wait for it to finish, then run this again."
}

# loop_deploy_watch_ensure CONFIG — obj 902638: the delivery loop's host deploy
# watcher. Three root systemd units, rewritten only when their text changed:
#   ok-loop-deploy.path     starts the service when the app drops ONE request file,
#                           $OK_STATE/data/delivery-loop/deploy-request.json
#   ok-loop-deploy.timer    every minute (writes the "watcher is here" heartbeat the
#                           app reads, and picks up a request the path unit missed)
#   ok-loop-deploy.service  oneshot: install/loop-deploy-watch.sh run (one at a time)
# The app gets no host shell and no privileged container: it only writes that
# fixed-schema request file, and the watcher re-checks everything itself.
# Off: LOOP_DEPLOY_WATCHER="off" in client.conf (read here, never written) disables
# and removes the units. Test hooks: OK_SYSTEMD_DIR, OK_SYSTEMCTL.
loop_deploy_watch_ensure() {
  local config=$1 dir=${OK_SYSTEMD_DIR:-/etc/systemd/system} sc=${OK_SYSTEMCTL:-systemctl}
  local req=$OK_STATE/data/delivery-loop/deploy-request.json changed=0 u
  local script=$OK_LIB_DIR/loop-deploy-watch.sh
  if [ "$DRY_RUN" -eq 1 ]; then log "  [dry-run] would install ok-loop-deploy.{path,timer,service} (delivery loop host deploy watcher)"; return 0; fi
  if ! command -v "$sc" >/dev/null 2>&1 || [ ! -d "$dir" ]; then
    warn "no systemd here: the delivery loop's host deploy watcher is not installed (the loop can merge but not deploy)"
    return 0
  fi
  if [ "$(conf LOOP_DEPLOY_WATCHER on)" = off ]; then
    "$sc" disable --now ok-loop-deploy.path ok-loop-deploy.timer >/dev/null 2>&1 || true
    for u in ok-loop-deploy.path ok-loop-deploy.timer ok-loop-deploy.service; do
      [ -f "$dir/$u" ] && { rm -f "$dir/$u"; changed=1; }
    done
    [ "$changed" -eq 0 ] || "$sc" daemon-reload >/dev/null 2>&1 || true
    bash "$script" beat --config "$config" >/dev/null 2>&1 || true
    log "  delivery loop host deploy watcher: OFF (LOOP_DEPLOY_WATCHER=\"off\" in $(basename "$config"))"
    return 0
  fi
  _unit_put() { # NAME TEXT — write only when different
    local f=$dir/$1
    if [ -f "$f" ] && [ "$(cat "$f")" = "$2" ]; then return 0; fi
    printf '%s\n' "$2" > "$f.tmp" && chmod 644 "$f.tmp" && mv -f "$f.tmp" "$f" && changed=1
  }
  _unit_put ok-loop-deploy.service "# Written by install.sh (obj 902638). Do not edit: re-run install.sh / update.sh.
# Off for good: LOOP_DEPLOY_WATCHER=\"off\" in $config, then re-run update.sh.
[Unit]
Description=Operation Kit delivery loop host deploy watcher (one request at a time)
After=docker.service

[Service]
Type=oneshot
ExecStart=/bin/bash $script run --config $config
Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
Environment=HOME=/root
UMask=0022
TimeoutStartSec=100min"
  _unit_put ok-loop-deploy.path "# Written by install.sh (obj 902638).
[Unit]
Description=Operation Kit delivery loop deploy request (watches one file)

[Path]
PathExists=$req
PathChanged=$req
Unit=ok-loop-deploy.service

[Install]
WantedBy=multi-user.target"
  _unit_put ok-loop-deploy.timer "# Written by install.sh (obj 902638).
[Unit]
Description=Operation Kit delivery loop host deploy watcher heartbeat (every minute)

[Timer]
OnBootSec=2min
OnUnitActiveSec=1min
Unit=ok-loop-deploy.service

[Install]
WantedBy=timers.target"
  [ "$changed" -eq 0 ] || "$sc" daemon-reload >/dev/null 2>&1 || warn "systemctl daemon-reload failed"
  install -d -m 755 "$OK_STATE/data/delivery-loop"
  "$sc" enable --now ok-loop-deploy.path ok-loop-deploy.timer >/dev/null 2>&1 || warn "could not enable ok-loop-deploy.path / .timer"
  if "$sc" is-enabled --quiet ok-loop-deploy.path && "$sc" is-enabled --quiet ok-loop-deploy.timer \
     && "$sc" is-active --quiet ok-loop-deploy.path && "$sc" is-active --quiet ok-loop-deploy.timer; then
    log "  delivery loop host deploy watcher: on (ok-loop-deploy.path + .timer$([ "$changed" -eq 1 ] && echo ', units updated'))"
  else
    warn "the delivery loop's host deploy watcher is not running: sudo systemctl status ok-loop-deploy.path ok-loop-deploy.timer"
  fi
}

# disk_cleanup_ensure CONFIG — obj 902830: host retention rules (install/disk-cleanup.sh).
#   ok-disk-cleanup.timer    every hour (5 min random delay)
#   ok-disk-cleanup.service  oneshot, low priority: disk-cleanup.sh run --reason timer
#   /etc/systemd/journald.conf.d/operationkit-disk.conf   SystemMaxUse=500M
# The deploy watcher also runs the script before (disk over DISK_CLEAN_PCT) and
# after every deploy. Off: DISK_CLEANUP="off" in client.conf (read here, never
# written) disables and removes the timer units (the journald cap stays).
# Test hooks: OK_SYSTEMD_DIR, OK_SYSTEMCTL, OK_JOURNALD_DIR.
disk_cleanup_ensure() {
  local config=$1 dir=${OK_SYSTEMD_DIR:-/etc/systemd/system} sc=${OK_SYSTEMCTL:-systemctl}
  local jdir=${OK_JOURNALD_DIR:-/etc/systemd/journald.conf.d} changed=0 u jtext
  local script=$OK_LIB_DIR/disk-cleanup.sh
  if [ "$DRY_RUN" -eq 1 ]; then log "  [dry-run] would install ok-disk-cleanup.{timer,service} + a 500M journald cap (host retention rules)"; return 0; fi
  if ! command -v "$sc" >/dev/null 2>&1 || [ ! -d "$dir" ]; then
    warn "no systemd here: the hourly disk cleanup is not installed (the deploy watcher still cleans around deploys)"
    return 0
  fi
  jtext="# Written by install.sh (obj 902830): cap the system journal so it cannot fill the disk.
[Journal]
SystemMaxUse=500M"
  if ! { [ -f "$jdir/operationkit-disk.conf" ] && [ "$(cat "$jdir/operationkit-disk.conf")" = "$jtext" ]; }; then
    install -d -m 755 "$jdir" && printf '%s\n' "$jtext" > "$jdir/operationkit-disk.conf" \
      && { "$sc" restart systemd-journald >/dev/null 2>&1 || true; }
  fi
  if [ "$(conf DISK_CLEANUP on)" = off ]; then
    "$sc" disable --now ok-disk-cleanup.timer >/dev/null 2>&1 || true
    for u in ok-disk-cleanup.timer ok-disk-cleanup.service; do
      [ -f "$dir/$u" ] && { rm -f "$dir/$u"; changed=1; }
    done
    [ "$changed" -eq 0 ] || "$sc" daemon-reload >/dev/null 2>&1 || true
    log "  host disk cleanup: OFF (DISK_CLEANUP=\"off\" in $(basename "$config"))"
    return 0
  fi
  _dc_put() { # NAME TEXT — write only when different
    local f=$dir/$1
    if [ -f "$f" ] && [ "$(cat "$f")" = "$2" ]; then return 0; fi
    printf '%s\n' "$2" > "$f.tmp" && chmod 644 "$f.tmp" && mv -f "$f.tmp" "$f" && changed=1
  }
  _dc_put ok-disk-cleanup.service "# Written by install.sh (obj 902830). Do not edit: re-run install.sh / update.sh.
# Off for good: DISK_CLEANUP=\"off\" in $config, then re-run update.sh.
[Unit]
Description=Operation Kit host disk cleanup (retention rules)

[Service]
Type=oneshot
ExecStart=/bin/bash $script run --config $config --reason timer
Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
Environment=HOME=/root
Nice=10
IOSchedulingClass=idle
TimeoutStartSec=60min"
  _dc_put ok-disk-cleanup.timer "# Written by install.sh (obj 902830).
[Unit]
Description=Operation Kit host disk cleanup (every hour)

[Timer]
OnBootSec=10min
OnCalendar=hourly
RandomizedDelaySec=5min
Persistent=true
Unit=ok-disk-cleanup.service

[Install]
WantedBy=timers.target"
  [ "$changed" -eq 0 ] || "$sc" daemon-reload >/dev/null 2>&1 || warn "systemctl daemon-reload failed"
  "$sc" enable --now ok-disk-cleanup.timer >/dev/null 2>&1 || warn "could not enable ok-disk-cleanup.timer"
  if "$sc" is-enabled --quiet ok-disk-cleanup.timer && "$sc" is-active --quiet ok-disk-cleanup.timer; then
    log "  host disk cleanup: on (ok-disk-cleanup.timer, hourly$([ "$changed" -eq 1 ] && echo ', units updated'))"
  else
    warn "the hourly host disk cleanup is not running: sudo systemctl status ok-disk-cleanup.timer"
  fi
}

# env_get FILE KEY — prints the value (callers must not print it further).
env_get() { [ -f "$1" ] && grep -E "^$2=" "$1" | head -1 | cut -d= -f2- || true; }

# env_set FILE KEY VALUE — position-preserving upsert, file stays mode 600.
env_set() {
  local file=$1 key=$2 val=$3 tmp
  if [ "$DRY_RUN" -eq 1 ]; then printf '  [dry-run] would set %s in %s\n' "$key" "$file"; return 0; fi
  [ -f "$file" ] || install -m 600 /dev/null "$file"
  tmp=$(mktemp "$file.XXXXXX")
  chmod 600 "$tmp"
  # Value travels via the environment, not argv, so it never shows up in `ps`.
  OK_K=$key OK_V=$val awk '
    BEGIN { k = ENVIRON["OK_K"]; v = ENVIRON["OK_V"]; done = 0 }
    (!done && index($0, k "=") == 1) { print k "=" v; done = 1; next }
    { print }
    END { if (!done) print k "=" v }
  ' "$file" > "$tmp"
  mv "$tmp" "$file"
}

# secret_ensure KEY GENERATOR — generate once, keep forever (re-runs are no-ops).
secret_ensure() {
  local key=$1 gen=$2
  if [ -n "$(env_get "$OK_SECRETS_ENV" "$key")" ]; then
    log "  $key: kept (already set)"
  else
    env_set "$OK_SECRETS_ENV" "$key" "$($gen)"
    log "  $key: generated"
  fi
}

# app_internal METHOD PATH [JSON] — call the running app's internal API from
# inside its container (loopback + X-Internal-Secret, read there and never
# printed). Prints the JSON reply; non-zero exit when the call fails.
app_internal() {
  local m=$1 p=$2 b=${3-}
  # shellcheck disable=SC2016  # expanded inside the container, on purpose
  docker exec command-center bash -c '
    S="${INTERNAL_API_SECRET:-}"; [ -n "$S" ] || { echo "INTERNAL_API_SECRET is not set in the app" >&2; exit 1; }
    if [ -n "$3" ]; then
      printf "X-Internal-Secret: %s\n" "$S" | curl -sS --fail-with-body -X "$1" -H @- -H "Content-Type: application/json" --data "$3" "http://127.0.0.1:3002$2"
    else
      printf "X-Internal-Secret: %s\n" "$S" | curl -sS --fail-with-body -X "$1" -H @- "http://127.0.0.1:3002$2"
    fi' _ "$m" "$p" "$b"
}

# wait_healthy [SECONDS] — wait for the app to answer /api/health.
wait_healthy() {
  local limit=${1:-240} waited=0
  until curl -fsS http://127.0.0.1:3002/api/health >/dev/null 2>&1; do
    [ "$waited" -lt "$limit" ] || return 1
    sleep 3; waited=$((waited + 3))
  done
  printf '%s' "$waited"
}

# repo_sha — the commit of this copy of the code. safe.directory: the repo is
# often cloned by one user and the installer run as root (git refuses otherwise).
repo_sha() { git -c safe.directory='*' -C "$OK_REPO_DIR" rev-parse HEAD 2>/dev/null || echo unknown; }

# docker_bridge_ip — IPv4 gateway of the default Docker bridge (docker0): where
# containers on that bridge (card sandboxes) reach the host, so the app is also
# published there (obj 900185). DOCKER_BRIDGE_IP in client.conf wins. Prints
# nothing when no private IPv4 is found.
docker_bridge_ip() {
  local ip
  ip=$(conf DOCKER_BRIDGE_IP)
  [ -n "$ip" ] || ip=$(docker network inspect bridge -f '{{range .IPAM.Config}}{{.Gateway}} {{end}}' 2>/dev/null \
    | tr ' ' '\n' | grep -m1 -E '^[0-9]+(\.[0-9]+){3}$' || true)
  [ -n "$ip" ] || ip=$(ip -4 -o addr show dev docker0 2>/dev/null | awk '{split($4,a,"/"); print a[1]; exit}')
  if private_ipv4 "$ip"; then printf '%s' "$ip"; fi
}

# private_ipv4 IP — true only for an RFC 1918 address (never the public NIC).
private_ipv4() {
  [[ "${1-}" =~ ^(10|172|192)\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] || return 1
  case "${BASH_REMATCH[1]}" in
    10) return 0 ;;
    172) [ "${BASH_REMATCH[2]}" -ge 16 ] && [ "${BASH_REMATCH[2]}" -le 31 ] ;;
    192) [ "${BASH_REMATCH[2]}" = 168 ] ;;
  esac
}

# bridge_firewall_open IP — let containers on docker0 (and only docker0) reach
# the app's bridge publish IP:3002. A container -> host-gateway connection is
# INPUT traffic on the host, which `ufw default deny incoming` drops otherwise.
# The public NIC stays closed. Idempotent (ufw skips an existing rule).
bridge_firewall_open() {
  local ip=$1
  if ufw status 2>/dev/null | grep -q 'Status: active'; then
    run ufw allow in on docker0 to "$ip" port 3002 proto tcp comment 'OperationKit: sandboxes on docker0 -> app' | sed 's/^/    /'
    log "  firewall: 3002 allowed only in on docker0 to $ip (public NIC stays closed)"
  else
    log "  firewall (ufw) not active — nothing to open for the Docker bridge"
  fi
}

# bridge_health IP — HTTP code a container on the default bridge gets from
# http://IP:3002/api/health (000 = unreachable). Uses the sandbox image, which
# is always built by install.sh and has curl.
bridge_health() {
  docker run --rm --network bridge --entrypoint curl ok-jail:local \
    -s -o /dev/null -m 10 -w '%{http_code}' "http://$1:3002/api/health" 2>/dev/null || true
}

# docker compose for this install (project name pinned so uninstall finds it).
dc() {
  docker compose --project-name operationkit \
    --env-file "$OK_SETTINGS_ENV" --env-file "$OK_SECRETS_ENV" \
    -f "$OK_COMPOSE_FILE" "$@"
}

# ── Disk hygiene (obj 902829, L-33): keep the server disk from filling up ──────
# In this file (not one of its own) because host-runner.sh, the deploy watcher and
# several tests load install/lib.sh alone. Four things, each small and testable on its own (install/test/disk-retention-test.sh):
#
#   ok_prune_backups   which backup folders of one label are kept, which are removed
#   ok_space_check     "is there room for this?" before a backup, an update or a restore
#   ok_disk_top        what is using the disk (names and sizes only, never a file's content)
#   ok_disk_report_write  the same, as a small JSON file the app reads for its
#                         "disk is full" message
#
# Rules that never bend:
#   * a folder is removed only when its name is exactly <label>-<UTC stamp> (what
#     backup.sh writes) and it is a real directory directly inside the backups folder;
#   * the newest COMPLETE backup of a label is never removed, and neither is the
#     folder the caller names as "in use" (the backup of the deploy in progress);
#   * nothing here reads a backup's content: sizes and names only.

OK_GIB=1073741824
# A low-disk refusal exits with this code so a caller (update.sh, host-runner.sh) can
# tell it from every other failure. The message always starts with "LOW-DISK:".
OK_LOW_DISK_EXIT=28

# ok_keep_count VALUE DEFAULT — a keep count from client.conf. Never below 1:
# "keep 0 backups" would remove the only rollback point.
ok_keep_count() {
  local v=${1:-} d=${2:-3}
  [[ "$v" =~ ^[0-9]{1,3}$ ]] || v=$d
  v=$((10#$v)); [ "$v" -ge 1 ] || v=1
  printf '%s' "$v"
}

# ok_backup_complete DIR — backup.sh finished this folder. MANIFEST is the last file
# it writes, so a run that died half way (a full disk) never has one.
ok_backup_complete() {
  [ -f "$1/MANIFEST" ] && [ -f "$1/command-center.db" ] && [ -f "$1/data.tar.gz" ] && [ -f "$1/secrets.tar.gz" ]
}

# ok_backup_dirs BACKUPS LABEL — the folders backup.sh wrote for one label, oldest
# first (the UTC stamp sorts by time). Anything else in the folder is not listed, so
# a copy a person made by hand (pre-update-keep-this) is never touched.
ok_backup_dirs() {
  local backups=$1 label=$2
  [ -d "$backups" ] || return 0
  find "$backups" -mindepth 1 -maxdepth 1 -type d -name "$label-*" 2>/dev/null \
    | grep -E "/${label}-[0-9]{8}T[0-9]{6}Z\$" | sort || true
}

# ok_prune_plan BACKUPS LABEL KEEP [PROTECT_DIR] [MODE] — prints the folders that may
# be removed, one per line. It removes nothing itself.
#   MODE complete (default): for backups (pre-update, nightly).
#     - the newest KEEP complete folders stay;
#     - an older complete folder goes;
#     - an INCOMPLETE folder (a run that died) goes only when a complete folder newer
#       than it exists AND it has not been written to for OK_BACKUP_PARTIAL_MIN_AGE_MIN
#       minutes (default 60): it is never counted as one of the KEEP, so a string of
#       failed runs cannot push the last good backup out, and a run still writing is
#       left alone.
#   MODE aside: for pre-restore folders (the data a restore moved out of the way;
#     they have no MANIFEST). The newest KEEP stay, and so does any folder younger
#     than OK_PRE_RESTORE_MIN_AGE_DAYS (default 7), whatever the count.
# PROTECT_DIR (the folder in use right now) is never printed.
ok_prune_plan() {
  local backups=$1 label=$2 keep protect=${4:-} mode=${5:-complete}
  keep=$(ok_keep_count "${3:-}" 3)
  [ -n "$backups" ] && [ "$backups" != / ] || return 0
  local all=() d
  while IFS= read -r d; do [ -n "$d" ] && all+=("$d"); done < <(ok_backup_dirs "$backups" "$label")
  [ "${#all[@]}" -gt 0 ] || return 0
  local now; now=$(date +%s)
  if [ "$mode" = aside ]; then
    local min_age=$(( ${OK_PRE_RESTORE_MIN_AGE_DAYS:-7} * 86400 )) n=${#all[@]} i mt
    for ((i = 0; i < n - keep; i++)); do
      d=${all[$i]}
      [ "$d" = "$protect" ] && continue
      mt=$(stat -c %Y "$d" 2>/dev/null || echo "$now")
      [ $((now - mt)) -ge "$min_age" ] && printf '%s\n' "$d"
    done
    return 0
  fi
  local complete=() newest_complete=""
  for d in "${all[@]}"; do ok_backup_complete "$d" && complete+=("$d"); done
  [ "${#complete[@]}" -gt 0 ] && newest_complete=${complete[$((${#complete[@]} - 1))]}
  local first_kept=0; [ "${#complete[@]}" -gt "$keep" ] && first_kept=$((${#complete[@]} - keep))
  local kept=" " i
  for ((i = first_kept; i < ${#complete[@]}; i++)); do kept+="${complete[$i]} "; done
  local partial_age=$(( ${OK_BACKUP_PARTIAL_MIN_AGE_MIN:-60} * 60 )) mt
  for d in "${all[@]}"; do
    [ "$d" = "$protect" ] && continue
    if ok_backup_complete "$d"; then
      [[ "$kept" == *" $d "* ]] || printf '%s\n' "$d"
    else
      [ -n "$newest_complete" ] && [[ "$d" < "$newest_complete" ]] || continue
      mt=$(find "$d" -maxdepth 1 -printf '%T@\n' 2>/dev/null | sort -n | tail -1 | cut -d. -f1)
      [ -n "$mt" ] || continue
      [ $((now - mt)) -ge "$partial_age" ] && printf '%s\n' "$d"
    fi
  done
  return 0
}

# ok_prune_backups BACKUPS LABEL KEEP [PROTECT_DIR] [MODE] — remove what ok_prune_plan
# lists, logging each folder by name. A dry run only says what it would remove.
ok_prune_backups() {
  local backups=$1 old why
  while IFS= read -r old; do
    [ -n "$old" ] || continue
    # Belt and braces: only a real directory directly inside the backups folder.
    [ -d "$old" ] && [ ! -L "$old" ] && [ "$(dirname "$old")" = "$backups" ] || continue
    why="old backup"; ok_backup_complete "$old" || why="unfinished or set-aside folder"
    if [ "${DRY_RUN:-0}" -eq 1 ]; then log "  [dry-run] would remove $why $(basename "$old")"; continue; fi
    rm -rf --one-file-system "$old"; log "  removed $why $(basename "$old")"
  done < <(ok_prune_plan "$@")
}

# ok_free_bytes PATH — free bytes on the filesystem that holds PATH (or its nearest
# existing parent). Prints nothing when df cannot say. OK_DISK_FREE_BYTES: test hook.
ok_free_bytes() {
  local p=${1:-/}
  if [ -n "${OK_DISK_FREE_BYTES:-}" ]; then printf '%s' "$OK_DISK_FREE_BYTES"; return 0; fi
  while [ ! -e "$p" ] && [ "$p" != / ] && [ -n "$p" ]; do p=$(dirname "$p"); done
  df -PB1 "$p" 2>/dev/null | awk 'NR==2 && $4 ~ /^[0-9]+$/ {print $4}'
}

# ok_disk_used_pct PATH — used % (0-100) of the filesystem holding PATH, as df
# reports it; nothing when df cannot say. One reader for the hourly cleanup and the
# deploy watcher's heartbeat / preflight (obj 902830).
ok_disk_used_pct() {
  local p=${1:-/} v
  while [ ! -e "$p" ] && [ "$p" != / ] && [ -n "$p" ]; do p=$(dirname "$p"); done
  v=$(df -P "$p" 2>/dev/null | awk 'NR==2 { gsub("%", "", $5); print $5 }')
  [[ "$v" =~ ^[0-9]{1,3}$ ]] && printf '%s' "$v"
  return 0
}

# ok_dir_bytes PATH [SECONDS] — bytes used by a folder or file; 0 when it is not
# there; nothing when du failed or took longer than SECONDS (default 60).
ok_dir_bytes() {
  local p=$1 t=${2:-60} out
  [ -e "$p" ] || { printf '0'; return 0; }
  out=$(timeout "$t" du -sb --one-file-system "$p" 2>/dev/null | awk 'NR==1 && $1 ~ /^[0-9]+$/ {print $1}') || true
  printf '%s' "$out"
}

# ok_human_bytes N — "12.3 GiB" / "512 MiB".
ok_human_bytes() {
  local n=${1:-0}
  [[ "$n" =~ ^[0-9]+$ ]] || n=0
  awk -v n="$n" 'BEGIN { if (n >= 1073741824) printf "%.1f GiB", n / 1073741824; else printf "%d MiB", n / 1048576 }'
}

# ok_backup_estimate_bytes BACKUPS LABEL STATE_DIR [HOME_HOW] — about how much room
# the next backup of this label needs. The newest finished folder of the same label
# plus a quarter when there is one (the best predictor); otherwise the size of what
# it copies, uncompressed (an upper bound).
ok_backup_estimate_bytes() {
  local backups=$1 label=$2 state=$3 home_how=${4:-none} d last="" b
  while IFS= read -r d; do ok_backup_complete "$d" && last=$d; done < <(ok_backup_dirs "$backups" "$label")
  if [ -n "$last" ]; then
    b=$(ok_dir_bytes "$last" 120)
    if [ -n "$b" ] && [ "$b" -gt 0 ]; then printf '%s' $((b + b / 4)); return 0; fi
  fi
  b=$(ok_dir_bytes "$state/data" 300); b=${b:-0}
  if [ "$home_how" = archive ]; then
    local h; h=$(ok_dir_bytes "$state/home" 600); b=$((b + ${h:-0}))
  fi
  printf '%s' "$b"
}

# ok_disk_top OK_DIR — "<name>\t<bytes>" per known place on this server, biggest
# first. Cheap by design: the backups folder (a few big files per folder) and what
# Docker says about itself. The big trees under state/ (home, data, tmp) are sized
# only when OK_DISK_REPORT_DEEP=1, each with a time limit; one that takes too long is
# left out, never guessed.
ok_disk_top() {
  local ok_dir=$1 backups=$1/backups label n b
  {
    if [ -d "$backups" ]; then
      for label in pre-update nightly manual pre-restore restored; do
        n=$(find "$backups" -mindepth 1 -maxdepth 1 -type d -name "$label-*" 2>/dev/null | wc -l)
        [ "$n" -gt 0 ] || continue
        b=$(find "$backups" -mindepth 1 -maxdepth 1 -type d -name "$label-*" -print0 2>/dev/null \
          | timeout 60 du -scb --one-file-system --files0-from=- 2>/dev/null | awk 'END { if ($1 ~ /^[0-9]+$/) print $1 }') || true
        [ -z "$b" ] || printf '%s backups (%s folders in %s)\t%s\n' "$label" "$n" "$backups" "$b"
      done
    fi
    if command -v docker >/dev/null 2>&1; then
      # "Images 42.1GB" → bytes. Names and sizes only.
      timeout 30 docker system df --format '{{.Type}}\t{{.Size}}' 2>/dev/null | awk -F'\t' '
        function bytes(s,   v, u) { v = s; sub(/[A-Za-z]+$/, "", v); u = s; sub(/^[0-9.]+/, "", u)
          if (u == "GB") return v * 1e9; if (u == "MB") return v * 1e6; if (u == "kB") return v * 1e3; if (u == "TB") return v * 1e12; return v }
        $1 == "Images" { printf "Docker images\t%d\n", bytes($2) }
        $1 == "Build Cache" { printf "Docker build cache\t%d\n", bytes($2) }
        $1 == "Containers" { printf "Docker containers\t%d\n", bytes($2) }' || true
    fi
    if [ "${OK_DISK_REPORT_DEEP:-0}" = 1 ]; then
      local pair p name
      for pair in "state/tmp:card worktrees and scratch files" "state/data:app data (database, seat logins, uploads)" "state/home:projects and notes" "dev-ops:deploy logs"; do
        p=$ok_dir/${pair%%:*}; name=${pair#*:}
        [ -d "$p" ] || continue
        b=$(ok_dir_bytes "$p" "${OK_DISK_REPORT_DU_TIMEOUT:-90}")
        [ -n "$b" ] && printf '%s (%s)\t%s\n' "$name" "$p" "$b"
      done
    fi
    true
  } | sort -t$'\t' -k2,2nr
}

# ok_disk_top_line OK_DIR [N] — the N biggest (default 4) on one line, for a message.
ok_disk_top_line() {
  local out="" name b i=0
  while IFS=$'\t' read -r name b; do
    [ -n "$name" ] && [ "${b:-0}" -gt 0 ] 2>/dev/null || continue
    out+="${out:+; }$name: $(ok_human_bytes "$b")"
    i=$((i + 1)); [ "$i" -ge "${2:-4}" ] && break
  done < <(ok_disk_top "$1")
  printf '%s' "$out"
}

# ok_space_check WHERE NEED_BYTES WHAT [OK_DIR] — stop (exit OK_LOW_DISK_EXIT) when
# the filesystem holding WHERE has less than NEED_BYTES free. The message says how
# much is free, how much is needed and, when OK_DIR is given, what is using the
# space. It runs BEFORE anything is changed. A df that cannot answer never blocks.
ok_space_check() {
  local where=$1 need=$2 what=$3 ok_dir=${4:-} free top=""
  free=$(ok_free_bytes "$where")
  [[ "$free" =~ ^[0-9]+$ ]] || { warn "could not read the free disk space for $where — carrying on without the check"; return 0; }
  [ "$free" -lt "$need" ] || return 0
  [ -z "$ok_dir" ] || top=$(ok_disk_top_line "$ok_dir")
  printf '[%s] STOP: LOW-DISK: not enough free disk space %s: %s free on the disk that holds %s, about %s needed. Nothing was changed.%s Free some space, then run this again.\n' \
    "$(_ts)" "$what" "$(ok_human_bytes "$free")" "$where" "$(ok_human_bytes "$need")" "${top:+ Biggest on this server: $top.}" >&2
  exit "$OK_LOW_DISK_EXIT"
}

# ok_disk_report_write OK_DIR OUT_FILE — what the app shows in its "disk is full"
# message (the app's container cannot see the backups folder or Docker). A fixed
# shape, names and numbers only:
#   {"v":1,"at":"<UTC>","free_bytes":N,"total_bytes":N,"items":[{"name":"…","bytes":N}]}
# Rewritten at most every OK_DISK_REPORT_EVERY_S seconds (default 900). The big
# trees are sized only when the disk is under 15% free (when the answer matters).
ok_disk_report_write() {
  local ok_dir=$1 out=$2 every=${OK_DISK_REPORT_EVERY_S:-900} now mt free total items
  command -v jq >/dev/null 2>&1 || return 0
  now=$(date +%s)
  if [ -f "$out" ]; then
    mt=$(stat -c %Y "$out" 2>/dev/null || echo 0)
    [ $((now - mt)) -ge "$every" ] || return 0
  fi
  read -r total free < <(df -PB1 "$ok_dir" 2>/dev/null | awk 'NR==2 && $2 ~ /^[0-9]+$/ && $4 ~ /^[0-9]+$/ {print $2, $4}') || true
  [[ "${total:-}" =~ ^[0-9]+$ ]] && [[ "${free:-}" =~ ^[0-9]+$ ]] || return 0
  local deep=0; [ "$total" -gt 0 ] && [ $((free * 100 / total)) -lt 15 ] && deep=1
  items=$(OK_DISK_REPORT_DEEP=$deep ok_disk_top "$ok_dir" | head -12 \
    | jq -Rnc '[inputs | split("\t") | select(length == 2) | {name: .[0][0:160], bytes: (.[1] | tonumber? // 0)} | select(.bytes > 0)]' 2>/dev/null) || items='[]'
  [ -n "$items" ] || items='[]'
  install -d -m 755 "$(dirname "$out")" 2>/dev/null || return 0
  jq -nc --arg at "$(date -u +%FT%TZ)" --argjson free "$free" --argjson total "$total" --argjson items "$items" \
    '{v:1, at:$at, free_bytes:$free, total_bytes:$total, items:$items}' > "$out.tmp" 2>/dev/null \
    && chmod 644 "$out.tmp" && mv -f "$out.tmp" "$out"
}
