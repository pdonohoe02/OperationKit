# shellcheck shell=bash
# install/card-browser-lib.sh — the card browser's install-side checks
# (obj 902618), kept PURE so install/test/card-browser-install-test.sh (and the
# server's vitest wrapper, app/server/src/lib/install-card-browser.test.ts) can
# run them with no Docker and no network.
#
# The card browser is the ok-card-browser container (obj 901742): Chromium +
# Playwright MCP that reviewer / design-arena sessions and chat bots use. A
# fresh install builds it (install.sh step 4) and starts it with the app (step
# 6, plain `docker compose up -d`, no profile); install/update.sh re-runs
# install.sh, so an existing install that lacks it gets it the same way. It
# has NO volume (obj 901742): its saved logins live in the APP's data folder
# (card-browser/<endpoint>/storage-state.json), which no update touches, and
# the app hands them to the browser over the internal network.

OK_CB_CONTAINER="ok-card-browser"

# ok_cb_mounts_ok "TYPE:NAME:DEST ..." — the container mounts nothing at all.
# Any bind mount or volume = not ok: the browser must hold nothing of the app's.
ok_cb_mounts_ok() {
  [ -z "${1// /}" ]
}

# ok_cb_saved_logins_report JSON — the `saved_logins` list of the smoke-test
# reply as ONE line starting PASS, NOTE or FAIL (counts only, never a cookie).
# Returns 0 on PASS/NOTE, 1 on FAIL. Pure: needs jq.
ok_cb_saved_logins_report() {
  local j=$1 bad skipped summary
  if ! jq -e '.saved_logins | type == "array" and length > 0' <<<"$j" >/dev/null 2>&1; then
    printf 'FAIL saved browser logins: the app did not hand them to the browser (no result)\n'
    return 1
  fi
  summary=$(jq -r '[.saved_logins[] | "\(.endpoint) \(.result) (\(.cookies // 0) cookies)"] | join(", ")' <<<"$j")
  bad=$(jq -r '[.saved_logins[] | select(.result == "error") | "\(.endpoint): \(.detail // "error")"] | join("; ")' <<<"$j")
  skipped=$(jq -r '[.saved_logins[] | select(.result == "skipped") | "\(.endpoint): \(.detail // "skipped")"] | join("; ")' <<<"$j")
  if [ -n "$bad" ]; then
    printf 'FAIL saved browser logins: the browser did not take them (%s)\n' "$bad"
    return 1
  fi
  if [ -n "$skipped" ]; then
    printf 'NOTE saved browser logins: %s — not used (%s)\n' "$summary" "$skipped"
    return 0
  fi
  printf 'PASS saved browser logins handed to the browser from the app data folder: %s\n' "$summary"
  return 0
}

# ok_cb_restart_ok POLICY — the container comes back after a reboot / crash.
ok_cb_restart_ok() { case "$1" in unless-stopped|always) return 0 ;; *) return 1 ;; esac; }

# ok_cb_smoke_report JSON — the reply of POST /api/internal/install/browser-smoke
# as ONE line starting PASS or FAIL. Returns 0 on PASS, 1 on FAIL. Pure: needs jq.
ok_cb_smoke_report() {
  local j=$1 ok title url err ms
  if ! ok=$(jq -er '.ok | if type == "boolean" then tostring else error("no ok") end' <<<"$j" 2>/dev/null); then
    printf 'FAIL card browser smoke test: the app gave no result (%s)\n' "$(head -c 200 <<<"$j" | tr '\n' ' ')"
    return 1
  fi
  title=$(jq -r '.title // ""' <<<"$j"); url=$(jq -r '.url // ""' <<<"$j")
  err=$(jq -r '.error // ""' <<<"$j"); ms=$(jq -r '.ms // 0' <<<"$j")
  if [ "$ok" = true ]; then
    printf 'PASS card browser smoke test: opened %s and read its title "%s" (%sms)\n' "$url" "$title" "$ms"
    return 0
  fi
  printf 'FAIL card browser smoke test: could not open %s and read its title: %s\n' "$url" "${err:-unknown error}"
  return 1
}
