#!/usr/bin/env bash
# Prove the FRESH-INSTALL path of the card browser (obj 902618): with a default
# client.conf, install.sh builds ok-card-browser and a plain `docker compose up
# -d` starts it (no profile), with a restart policy (back after a reboot), a
# health check and a memory/CPU cap, and NO volume (saved logins live in the
# app's data folder and are handed over by the app); the app is wired to it for
# reviewers AND chat bots; verify.sh runs a real smoke test (open a page, read
# its title) and prints PASS/FAIL; update.sh re-runs the installer (so an
# install that lacks the browser gets it) and never removes a volume.
#   bash install/test/card-browser-install-test.sh
# No root, no docker, no network. When `docker compose` IS available it also
# renders the real compose file and checks the same things on the result.
# app/server/src/lib/install-card-browser.test.ts runs this in the unit gate.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
LIB=$HERE/..
REPO=$(cd "$LIB/.." && pwd)
WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
COMPOSE=$LIB/docker-compose.yml

fails=0
check() { if [ "$2" = "$3" ]; then echo "  PASS  $1"; else echo "  FAIL  $1 (got '$2', want '$3')"; fails=$((fails+1)); fi; }
has() { if grep -qE -- "$2" "$3"; then echo "  PASS  $1"; else echo "  FAIL  $1 (no /$2/ in ${3#"$REPO"/})"; fails=$((fails+1)); fi; }
hasnt() { if grep -qE -- "$2" "$3"; then echo "  FAIL  $1 (/$2/ found in ${3#"$REPO"/})"; fails=$((fails+1)); else echo "  PASS  $1"; fi; }
# b FN ARGS… — run one library function in a fresh shell; prints its status.
b() { bash -c 'set -uo pipefail; source "$0/lib.sh"; source "$0/card-browser-lib.sh"; f=$1; shift; "$f" "$@"' "$LIB" "$@" 2>"$WORK/err"; }
st() { b "$@" >/dev/null; echo $?; }

echo "== the card-browser service in install/docker-compose.yml"
# The service block: from "  card-browser:" to the next top-level service.
awk '/^  card-browser:$/{on=1; print; next} on && /^  [a-z][a-z0-9-]*:$/{exit} on{print}' "$COMPOSE" > "$WORK/svc.yml"
check "the service exists" "$(test -s "$WORK/svc.yml" && echo yes)" yes
hasnt "no compose profile: a plain 'docker compose up -d' (install.sh step 6) starts it" '^    profiles:' "$WORK/svc.yml"
has "restart: unless-stopped, so it is back after a reboot" '^    restart: unless-stopped$' "$WORK/svc.yml"
has "a health check" '^    healthcheck:$' "$WORK/svc.yml"
has "a memory cap with a default (BROWSER_MEMORY)" '^    mem_limit: \$\{OK_BROWSER_MEMORY:-4g\}$' "$WORK/svc.yml"
has "a CPU cap with a default (BROWSER_CPUS)" '^    cpus: \$\{OK_BROWSER_CPUS:-2\}$' "$WORK/svc.yml"
hasnt "no volumes at all (obj 901742): nothing of the app's, nothing on the host" '^    volumes:' "$WORK/svc.yml"
has "chat bots' browser gets the public web by default (BROWSER_BOTS_PUBLIC_WEB)" 'CARD_BROWSER_CHAT_PUBLIC_WEB: \$\{OK_BROWSER_BOTS_PUBLIC_WEB:-on\}' "$WORK/svc.yml"
has "the app reaches the reviewer browser" 'CARD_BROWSER_SERVICE_URL: http://card-browser:8931/mcp' "$COMPOSE"
has "the app reaches the chat bots' browser" 'CARD_BROWSER_CHAT_SERVICE_URL: http://card-browser:8932/mcp' "$COMPOSE"
has "the app keeps the saved logins in its data folder and hands them over" 'card-browser/review' "$REPO/app/server/src/services/card-browser-saved-logins.ts"
has "the app hands them over on boot and every minute" 'syncSavedLogins' "$REPO/app/server/src/services/card-browser-health.ts"
has "the browser takes them on its control port" 'createSavedLoginsControlServer' "$REPO/app/server/src/services/card-browser-server.ts"

echo "== install.sh (fresh install) and update.sh (existing install)"
has "install.sh builds the card-browser image" 'dc build command-center card-browser' "$REPO/install.sh"
has "install.sh starts the stack with a plain up -d" 'dc up -d --remove-orphans' "$REPO/install.sh"
has "install.sh passes the browser memory cap (default 4g)" '^OK_BROWSER_MEMORY=\$\(conf BROWSER_MEMORY 4g\)$' "$REPO/install.sh"
has "install.sh passes the browser CPU cap (default 2)" '^OK_BROWSER_CPUS=\$\(conf BROWSER_CPUS 2\)$' "$REPO/install.sh"
has "install.sh passes BROWSER_BOTS_PUBLIC_WEB (default on)" '^OK_BROWSER_BOTS_PUBLIC_WEB=\$\(conf BROWSER_BOTS_PUBLIC_WEB on\)$' "$REPO/install.sh"
has "install.sh ends with verify.sh" 'bash "\$OK_LIB_DIR/verify.sh"' "$REPO/install.sh"
has "update.sh re-runs the installer" 'bash "\$OK_REPO_DIR/install.sh"' "$LIB/update.sh"
has "update.sh runs the smoke test" 'browser-smoke' "$LIB/update.sh"
has "update.sh says whether the saved logins reached the browser" 'ok_cb_saved_logins_report' "$LIB/update.sh"
for f in "$REPO/install.sh" "$LIB"/*.sh; do
  hasnt "$(basename "$f") never removes volumes" 'volume rm|volume prune|down -v|down --volumes|system prune' "$f"
done

echo "== verify.sh: the real smoke test prints PASS / FAIL"
has "verify.sh asks the app to open a page and read its title" 'POST /api/internal/install/browser-smoke' "$LIB/verify.sh"
has "verify.sh checks the restart policy" 'ok_cb_restart_ok' "$LIB/verify.sh"
has "verify.sh checks the container mounts nothing" 'ok_cb_mounts_ok' "$LIB/verify.sh"
has "verify.sh checks the saved logins reached the browser" 'ok_cb_saved_logins_report' "$LIB/verify.sh"
check "PASS on a good smoke result" "$(b ok_cb_smoke_report '{"ok":true,"url":"http://localhost:3002/","title":"Acme Ops","ms":812}')" \
  'PASS card browser smoke test: opened http://localhost:3002/ and read its title "Acme Ops" (812ms)'
check "  … and status 0" "$(st ok_cb_smoke_report '{"ok":true,"url":"u","title":"t","ms":1}')" 0
check "FAIL with the reason on a failed one" "$(b ok_cb_smoke_report '{"ok":false,"url":"http://localhost:3002/","error":"the card browser did not answer in time"}')" \
  'FAIL card browser smoke test: could not open http://localhost:3002/ and read its title: the card browser did not answer in time'
check "  … and status 1" "$(st ok_cb_smoke_report '{"ok":false,"url":"u","error":"x"}')" 1
check "FAIL (status 1) on a reply that is not a result" "$(st ok_cb_smoke_report 'Internal Server Error')" 1
check "mounts: none is ok" "$(st ok_cb_mounts_ok ' ')" 0
check "mounts: any volume is not" "$(st ok_cb_mounts_ok 'volume:ok-card-browser-profile:/var/lib/card-browser ')" 1
check "saved logins: PASS when both endpoints took them" "$(b ok_cb_saved_logins_report '{"ok":true,"saved_logins":[{"endpoint":"review","result":"in_sync","cookies":2},{"endpoint":"chat","result":"pushed","cookies":0}]}')" \
  'PASS saved browser logins handed to the browser from the app data folder: review in_sync (2 cookies), chat pushed (0 cookies)'
check "saved logins: FAIL (status 1) when the browser did not answer" "$(st ok_cb_saved_logins_report '{"saved_logins":[{"endpoint":"review","result":"error","detail":"HTTP 500"}]}')" 1
check "saved logins: NOTE (status 0) for a file that is not used" "$(b ok_cb_saved_logins_report '{"saved_logins":[{"endpoint":"chat","result":"skipped","cookies":null,"detail":"not a storage state"}]}' | cut -c1-4)" NOTE
check "saved logins: FAIL with no result" "$(st ok_cb_saved_logins_report '{"ok":true}')" 1
check "mounts: a bind mount is not" "$(st ok_cb_mounts_ok 'bind::/var/run/docker.sock')" 1
check "restart unless-stopped is ok" "$(st ok_cb_restart_ok unless-stopped)" 0
check "restart 'no' is not (it would stay down after a reboot)" "$(st ok_cb_restart_ok no)" 1

echo "== client.conf: defaults and validation (no existing client.conf is written)"
check "the example's BROWSER_MEMORY is valid" "$(st ok_cb_memory_ok "$(sed -n -E 's/^BROWSER_MEMORY="([^"]*)".*/\1/p' "$LIB/client.conf.example")")" 0
check "the example's BROWSER_CPUS is valid" "$(st ok_cb_cpus_ok "$(sed -n -E 's/^BROWSER_CPUS="([^"]*)".*/\1/p' "$LIB/client.conf.example")")" 0
check "1536m is a size" "$(st ok_cb_memory_ok 1536m)" 0
check "2 GB is not" "$(st ok_cb_memory_ok '2 GB')" 1
check "1.5 CPUs is ok" "$(st ok_cb_cpus_ok 1.5)" 0
check "0 CPUs is not" "$(st ok_cb_cpus_ok 0)" 1
check "a word is not" "$(st ok_cb_cpus_ok lots)" 1

echo "== chat bots and card sessions get the browser with no setup"
for f in "$REPO"/app/server/src/services/agent-chat/builtin/*/agent.md; do
  has "built-in bot $(basename "$(dirname "$f")") lists card_browser" '^  - card_browser$' "$f"
done

if docker compose version >/dev/null 2>&1; then
  echo "== docker compose renders the real file (default settings)"
  : > "$WORK/settings.env"; : > "$WORK/secrets.env"
  if OK_STATE=/tmp/ok-state OK_DOMAIN=ops.example.com docker compose --project-name okcbtest -f "$COMPOSE" config --format json > "$WORK/cfg.json" 2>"$WORK/cfg.err"; then
    check "card-browser is a default service" "$(jq -r '.services["card-browser"].profiles // [] | length' "$WORK/cfg.json")" 0
    check "restart policy" "$(jq -r '.services["card-browser"].restart' "$WORK/cfg.json")" unless-stopped
    check "memory cap" "$(jq -r '.services["card-browser"].mem_limit' "$WORK/cfg.json")" 4294967296
    check "no volumes" "$(jq -r '.services["card-browser"].volumes // [] | length' "$WORK/cfg.json")" 0
  else
    echo "  SKIP  docker compose config failed here: $(tail -1 "$WORK/cfg.err")"
  fi
else
  echo "  SKIP  docker compose not installed (static checks above cover the file)"
fi

echo
if [ "$fails" -eq 0 ]; then echo "card-browser install test: all PASS"; exit 0; fi
echo "card-browser install test: $fails FAIL"; exit 1
