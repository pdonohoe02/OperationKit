#!/usr/bin/env bash
# install/admin-password.sh issues a password and NOTHING else (obj 902608,
# client issue #17: issuing a break-glass password re-ran the full bootstrap,
# which archived a real, still-empty client workspace).
#   bash install/test/admin-password-test.sh
# No root, no network, no running app: `docker` and `id` are exported fakes. The
# fake docker records its arguments and the JSON piped to install-bootstrap.ts.
# When the app's node_modules are installed (tsx present) the same JSON is also
# run through the REAL install-bootstrap.ts against a throwaway database, which
# must leave every workspace and agent untouched.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)

fails=0
check() { if [ "$2" = "$3" ]; then echo "  PASS  $1"; else echo "  FAIL  $1 (got '$2', want '$3')"; fails=$((fails+1)); fi; }

command -v jq >/dev/null || { echo "jq is required"; exit 1; }
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/opt/secrets"
# Fakes as exported bash functions (the script under test is bash, so it
# inherits them); works even where /tmp is mounted noexec.
id() { if [ "${1-}" = "-u" ]; then echo 0; else command id "$@"; fi; }
docker() { printf '%s\n' "$*" > "$OK_TEST_DIR/docker.args"; cat > "$OK_TEST_DIR/bootstrap.json"; echo "bootstrap: ok"; }
export -f id docker
export OK_TEST_DIR=$T
cat >"$T/client.conf" <<EOF
CLIENT_NAME="Test Client"
CLIENT_SLUG="test-client"
DOMAIN="ok.example.com"
ZONE="example.com"
ADMIN_USERNAME="admin"
ACCESS_ALLOWED_EMAILS="owner@example.com"
INSTALL_DIR="$T/opt"
EOF

echo "== admin-password.sh calls the bootstrap in password-only mode"
out=$(bash "$REPO/install/admin-password.sh" --config "$T/client.conf" 2>&1); rc=$?
check "exits 0" "$rc" 0
[ "$rc" -eq 0 ] || { echo "$out" | sed "s/^/    /"; echo "admin-password-test: admin-password.sh failed"; exit 1; }
check "runs install-bootstrap.ts in the app container" \
  "$(grep -c 'exec -i command-center tsx server/src/scripts/install-bootstrap.ts' "$T/docker.args")" 1
J=$T/bootstrap.json
check "password_only is true" "$(jq -r '.password_only' "$J")" true
check "no reset flag (that is the full bootstrap's admin reset)" "$(jq -r 'has("reset")' "$J")" false
check "no agents list (would archive every other agent)" "$(jq -r 'has("agents")' "$J")" false
check "admin username from the config" "$(jq -r '.admin_username' "$J")" admin
check "client slug passed (validated, not used to change anything)" "$(jq -r '.client_slug' "$J")" test-client
check "password is the file's value" "$(jq -r '.setup_password' "$J")" "$(tr -d '\n' < "$T/opt/secrets/first-admin-setup-password")"
check "password file is mode 600" "$(stat -c %a "$T/opt/secrets/first-admin-setup-password")" 600
pw=$(tr -d '\n' < "$T/opt/secrets/first-admin-setup-password")
check "password never printed" "$(grep -cF -- "$pw" <<<"$out")" 0

TSX=$REPO/app/node_modules/.bin/tsx
if [ -x "$TSX" ] && [ -d "$REPO/app/node_modules/better-sqlite3" ]; then
  echo "== the real install-bootstrap.ts, password-only, against a throwaway DB"
  DB=$T/cc.db
  (cd "$REPO/app/server" && DB_PATH=$DB "$TSX" -e '(async () => {
    const { initDb, getDb } = await import("./src/db/index.ts")
    initDb(); const db = getDb()
    const ws = db.prepare("INSERT INTO workspaces (slug, name, archived) VALUES (?, ?, ?)")
    ws.run("test-client", "Test Client", 0); ws.run("client-two", "Client Two", 0); ws.run("sample-one", "Sample", 0)
    db.prepare("INSERT INTO workspace_repos (workspace, name, repo_path) VALUES (?, ?, ?)").run("client-two", "app", "/tmp/x")
    db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)").run("admin", "old", "admin")
    db.prepare("UPDATE agents SET archived = 0").run()
    db.close()
  })()' >/dev/null 2>&1) || { echo "  FAIL  could not seed the throwaway DB"; fails=$((fails+1)); }
  snap() { (cd "$REPO/app/server" && DB_PATH=$DB "$TSX" -e '(async () => {
    const D = (await import("better-sqlite3")).default; const db = new D(process.env.DB_PATH, { readonly: true })
    const q = (s) => JSON.stringify(db.prepare(s).all())
    console.log(q("SELECT slug, archived FROM workspaces ORDER BY slug") + q("SELECT slug, archived FROM agents ORDER BY slug") + q("SELECT * FROM user_workspaces ORDER BY user_id, workspace"))
  })()' 2>/dev/null); }
  pwhash() { (cd "$REPO/app/server" && DB_PATH=$DB "$TSX" -e '(async () => {
    const D = (await import("better-sqlite3")).default; const db = new D(process.env.DB_PATH, { readonly: true })
    console.log(db.prepare("SELECT password_hash FROM users WHERE username = ?").get("admin").password_hash)
  })()' 2>/dev/null); }
  before=$(snap)
  check "snapshot readable" "$([ -n "$before" ] && echo yes)" yes
  real=$(cd "$REPO/app/server" && DB_PATH=$DB "$TSX" src/scripts/install-bootstrap.ts < "$J" 2>&1); rrc=$?
  check "bootstrap exits 0" "$rrc" 0
  check "says bootstrap: ok" "$(grep -c '^bootstrap: ok$' <<<"$real")" 1
  check "workspaces, agents and memberships unchanged" "$(snap)" "$before"
  check "client-two (repo, no cards) still visible" "$(snap | grep -c '"slug":"client-two","archived":0')" 1
  h=$(pwhash); check "admin password changed (new bcrypt hash)" "$([[ "$h" == '$2'* ]] && echo yes)" yes
  check "password never printed by the bootstrap" "$(grep -cF -- "$pw" <<<"$real")" 0
else
  echo "== (skipped the real bootstrap run: app/node_modules not installed)"
fi

echo
[ "$fails" -eq 0 ] && echo "admin-password-test: all passed" || { echo "admin-password-test: $fails failed"; exit 1; }
