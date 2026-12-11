# Card browser lockdown (Playwright / Chromium)

Review and QA sessions drive a real Chromium through
[Playwright MCP](https://github.com/microsoft/playwright-mcp) to look at pages —
"open the preview and tell me whether the button renders". That browser used to
run **inside the app's own container**, next to the secrets store, the AI seat
logins and the SQLite database, so whatever a page could do to Chromium it
started out being able to do to that container. Since obj 901742 (public issue
#154) it runs in **its own secret-free container** instead — see
[Its own container](#its-own-container-obj-901742) — and the app image carries no
browser at all. The sandbox and egress controls below are unchanged; they now
fence a container that holds nothing of the app's.

This page is what that boundary is, how to configure it, and how to move the
browser forward when a Chromium advisory lands.

## Why it matters, concretely

A bundled browser is always behind the browser you use. Playwright ships a
Chromium build with each release and that build ages until the next one:

| Playwright | bundles Chromium (revision) | notes |
| --- | --- | --- |
| 1.64.1 | 156.0.8078.4 (1248) | behind Chrome 156 Extended Stable (156.0.8078.88) and the whole 157 stable line |
| 1.65.0 (2026-11-05) | 158.0.8127.18 (1254) | **pinned** — a newer major than current stable 157 |
| 1.65.1 | 159.0.8154.6 (1255) | not pinned: no `@playwright/mcp` release yet bundles a playwright-core that expects this revision |

What was verified, and where (2026-11-13):

* **Bundled builds** — read from the `package/browsers.json` inside each official
  `playwright-core` npm tarball (`npm pack playwright-core@<v>`), not from any
  third-party summary.
* **Chrome stable** — Google's version-history API
  (`versionhistory.googleapis.com/v1/chrome/platforms/linux/channels/stable/versions`)
  lists 157.0.8103.38 → .50 → .78 (serving since 2026-11-11). The Chrome Releases
  blog announced 157.0.8103.38 on 2026-11-03 as the stable promotion with a large
  batch of security fixes, and Extended Stable 156.0.8078.88 the same day. So
  Playwright 1.64.1's 156.0.8078.4 is behind **both** supported channels and lacks
  every security fix shipped in them since that build was cut.
* **Not verified** — the individual CVE IDs named in the social-media post that
  prompted this work (the post was not retrievable), and a per-CVE mapping for
  158.0.8127.18 (it is a pre-stable build; fixes land on trunk first, but no
  advisory states which ones it carries). The load-bearing fact is the version
  comparison above, and the defence that does not depend on it is the sandbox +
  egress guard below.

Historically this install made that much worse in two ways:

* Chromium was launched with **`--no-sandbox`**, unconditionally. The OS sandbox
  is the thing that turns "the renderer was compromised" into "the renderer was
  compromised, and that is where it stops". Without it, a renderer exploit is
  immediately code execution as the session user.
* There was **no origin policy at all**. The browser could reach the cloud
  instance-metadata endpoint (`169.254.169.254`), every service on the private
  network, and anything else it was pointed at — including by a redirect from a
  page that looked harmless.

## What it does now

**The OS sandbox stays on.** `--no-sandbox` is passed only if an operator
explicitly sets `BROWSER_SANDBOX="off"`, and that choice is logged at boot and
reported by `install/verify.sh`. The image makes Chromium's `chrome_sandbox`
helper setuid-root so the sandbox works for the unprivileged session account.

**The browser is not root.** Sessions — and therefore the browser — run as the
unprivileged `ccuser` account (`runuser -u ccuser`), never as uid 0.

**Egress is restricted, by a real boundary.** Two layers, and the distinction
matters:

| Layer | What it is | Why it is not enough on its own |
| --- | --- | --- |
| Playwright's `--allowed-origins` / `--blocked-origins` | route interception inside the page | Playwright's own help text says it "*does not* serve as a security boundary and *does not* affect redirects" |
| The **egress guard** (`app/server/src/services/browser-egress-proxy.ts`) | a loopback HTTP/CONNECT proxy Chromium is pointed at with `--proxy-server` | — it is the boundary |

Chromium cannot open an http/https socket without going through the guard, and
the guard re-checks **every** hop, including each hop of a redirect chain. It
also pins DNS: the name is resolved once, the decision is made against those
addresses, and the socket is opened to *that address* — so a name that answers
a public address on the first lookup and `169.254.169.254` on the second cannot
win the race.

The guard fails **closed**. An unresolvable name, an unparseable request, a
policy error — all end in a refusal. And if the guard is supposed to be running
and is not, the server declines to register Playwright for the session at all
rather than handing it an unrestricted browser.

**Versions are pinned.** `@playwright/mcp@latest` used to be re-resolved at
every single session spawn. The versions live in `app/server/src/lib/browser-pins.ts`
and the `ARG` lines in `app/browser/Dockerfile` (the card-browser image) and
`app/jail/Dockerfile` (the browser jail), and `browser-pins.test.ts` fails CI if
they disagree — or if `app/Dockerfile` installs a browser again.

## Out of the box on every install (obj 902618)

A fresh default install needs no browser setup, and an update brings an older
install to the same state:

| What | Where |
| --- | --- |
| The container is built and started with the app (plain `docker compose up -d`, no profile), `restart: unless-stopped` so it is back after a reboot, with a health check (both MCP servers and both guards answer) | `install.sh` steps 4 and 6, `install/docker-compose.yml` |
| A resource cap: 4 GB memory (no extra swap, including its 1 GB /dev/shm and 512 MB /tmp), 2 CPUs, 1024 processes. `BROWSER_MEMORY` / `BROWSER_CPUS` in `client.conf` change it | compose `mem_limit` / `cpus` |
| AI reviews and design arenas get the Playwright tools; card workers get their own jailed browser; the built-in chat bots (Dev, Knowledge Base Setup) ship the `card_browser` screenshot tool, and **Setup → Tools** turns it on for a bot whose tool list an admin set | `CARD_BROWSER_SERVICE_URL` / `_CHAT_SERVICE_URL`, the bots' agent files, `setup-tools-status.ts` |
| Chat bots' browser may open any **public** page by default (the same reach as `web_fetch`); loopback, private network and cloud metadata are refused by resolved address on every hop. `BROWSER_BOTS_PUBLIC_WEB="off"` narrows it to this install's origins. The reviewer browser is unchanged | `chatBrowserPublicWeb` (`lib/browser-policy.ts`), `card-browser-server.ts` |
| Saved logins: the browser container still mounts nothing. Per endpoint a Playwright storage state lives in the APP's data folder (`/app/data/card-browser/review/` and `chat/storage-state.json`, i.e. `<state>/data/card-browser/` on the host), kept by restarts, reboots, updates and the nightly backup. The app pushes it to the browser's internal control port (8939) at boot and every minute, so a restarted browser has it back within a minute; every session STARTS from it and is still its own isolated context. Created empty, never overwritten by the app or by `update.sh`; a broken file is ignored and left in place. Settings → Browser shows cookie counts (never a value) | `services/card-browser-saved-logins.ts`, `createSavedLoginsControlServer` |
| A real smoke test: open a page (this install's own app, `http://localhost:3002/`) and read its title. `install/verify.sh` check 13 and `install/update.sh` print `PASS` / `FAIL`; the app repeats it after each start and every 30 minutes | `POST /api/internal/install/browser-smoke`, `services/card-browser-health.ts` |
| **Settings → Browser** (admins): running / not running (an MCP handshake, no browser launched), the last check with its time and page title or error, and **Check now** | `GET` / `POST /api/admin/card-browser` |

To keep a login for the bots or reviews (for example a staging site on the
allowed list), save a Playwright storage state for it and put it in the app's
data folder. The browser picks it up within a minute (no restart). The file holds
cookies, so treat it like a password:

```bash
sudo docker exec -i command-center sh -c 'cat > /app/data/card-browser/review/storage-state.json' < storage-state.json
```

Use `chat/` instead of `review/` for the chat bots. Everyone on the install who
can drive that browser starts signed in, so only save logins every bot and
review may use.

## Its own container (obj 901742)

Public issue #154 named the structural gap: sandboxed and egress-restricted, but
still sharing the app container. Now:

| | Before | Now |
| --- | --- | --- |
| Where Chromium runs | the app container (`command-center`) | `ok-card-browser`, built from `app/browser/Dockerfile` |
| Its environment | the app's: secrets store, KEK, JWT secret, provider keys | the `CARD_BROWSER_*` policy and the install's domain, nothing else |
| Its files | the app's data dir, homes, seat logins | no volumes; read-only root, tmpfs scratch |
| Docker | the app's Docker API (via the sidecar) | none |
| Networks | the app's | `ok-browser` (internal, shared with the app only) + `ok-browser-egress` (shared with nobody) |
| Privileges | the session account | uid 10042, cap-drop ALL, no-new-privileges, the browser seccomp profile |

**Same interface.** The app still talks to the browser through the Playwright
MCP tools; only the transport changed. Reviewer and design-arena sessions get
`{"mcpServers":{"playwright":{"type":"http","url":"http://card-browser:8931/mcp"}}}`
instead of a stdio `npx @playwright/mcp` child (`CARD_BROWSER_SERVICE_URL`), and
the chat bots' `browser_screenshot` tool calls the container's strict endpoint
(`CARD_BROWSER_CHAT_SERVICE_URL`, `:8932`). Every MCP client gets an isolated
in-memory browser context.

**Same allowlist.** The container runs the same guard code
(`services/browser-egress-proxy.ts`) and resolves the same policy from the same
`BROWSER_*` settings, one guard per endpoint: the reviewer endpoint under the
install policy, the chat endpoint under the strict chat policy (no loopback,
private network or metadata, ever). One translation was needed: `localhost` in
the reviewer's browser used to be the app container, so an allowed loopback
destination is now forwarded to the app container by name
(`CARD_BROWSER_LOOPBACK_UPSTREAM=command-center`). It arrives there as an
ordinary network peer, never as an on-box caller, so the browser no longer gets
the loopback trust the app gives `127.0.0.1`. A preview server it should reach
must listen on the app container's network address (`0.0.0.0`), not only on
`127.0.0.1`.

**Fail closed.** The container's process (`services/card-browser-server.ts`)
refuses to start when its environment has any secret-looking name (an
`env_file` added by mistake would otherwise bring the app's keys back), when the
egress guard is switched off (in this container it is the boundary, not an
option), or when Chromium is missing; if a guard or an MCP server dies, the
container restarts. In the app, with `CARD_BROWSER_SERVICE_URL` unset and no
Chromium in the image, a session is given **no** browser rather than a broken one.

**Worker browsers are unchanged.** A jailed worker's browser already runs in the
card's own jail (`ok-jail-browser`, see below), with the card's own reach, not the
app's.

## Every worker gets the browser (obj 901029, default-on since obj 901075)

Every **worker** session (the one that builds the card) asks for the browser at
spawn, on every card, on fresh spawns and follow-ups alike. There is **no
per-card or per-workspace switch**: obj 901075 removed the `needs_browser`
field from the board API (`POST/PUT /api/objectives` ignore it; the internal
bulk route still accepts and ignores it so older callers are not `400`d; the
DB column stays, unused). Planner, design-arena and sub-sessions do
not take this path (arena keeps its own browser, above).

**Reviewers (obj 901229).** A reviewer whose review needs a browser (a
UI-change PR: not backend-only, and a PR or a non-off vision gate — the
unchanged `attachPlaywright` rule, now `planReviewerBrowser` in
`services/session-subsessions.ts`) takes this path **in jail mode only**: the
`ok-jail-browser:local` image (`SESSION_JAIL_BROWSER_IMAGE`), the browser
seccomp profile, the in-jail egress guard under the worker policy (3002
refused) and the Playwright MCP config in the jail HOME. In tmux mode the
reviewer keeps its own reviewer config behind the control-plane guard (null ⇒
no browser, fail closed), unchanged. A backend-only review stays on the stock
`ok-jail:local` with no Playwright. Both jail images carry `python3`
(base layer of `app/jail/Dockerfile`, asserted at build time and by the
install smoke).

**Fail soft (obj 901075).** The browser never stops a card from starting. When
the lockdown cannot be kept the worker gets **no** browser,
`CC_CARD_BROWSER_REFUSED=<reason>`, and a short "No browser is available in this
session: <reason>. Carry on with the card without one" block in its prompt, and
the session starts anyway:

| cause | what the card gets |
| --- | --- |
| tmux mode (default) | no browser, normal tmux session |
| `ok-jail-browser:local` (or `SESSION_JAIL_BROWSER_IMAGE`) not on the host — checked with `docker image inspect`, cached 60 s | stock `ok-jail:local`, Docker's default seccomp, no guard |
| `docker run` refuses the browser jail (seccomp profile rejected, image removed mid-spawn, …) | the SAME spawn is retried once on the stock image with no browser; a second failure throws, as every jail failure always has (never a tmux fallback) |
| seccomp profile missing / guard down / staging error | no browser |
| Chromium will not launch inside a granted session | the launcher's `check` fails; the prompt tells the worker to carry on without it |

A worker gets the **same** browser this page describes, under a
**stricter** egress policy, and only in a jail by default:

**Jail only by default (obj 901051).** On the tmux path the worker would run
Chromium inside the app container, next to the secrets store, the DB and the
seat logins. So tmux mode **refuses**: the card gets `CC_CARD_BROWSER_REFUSED`
saying the browser is only available in jailed sessions
(`SESSION_ISOLATION=docker`). An operator can allow it with
`CARD_BROWSER_WORKER_IN_APP_CONTAINER=on`, which is logged as a warning at boot
and starts a second, worker-only guard on `CARD_BROWSER_WORKER_PROXY_PORT`
(default `3098`) under the worker policy below — never the reviewer's guard.

**Worker policy: no loopback (obj 901051).** `resolveWorkerBrowserPolicy()` is
`resolveBrowserPolicy()` with `allowLoopback` forced **off**, whatever
`CARD_BROWSER_ALLOW_LOOPBACK` says. Loopback is not harmless for a worker: in a
jail, `127.0.0.1:3002` is the forwarder to the control-plane API
(`JAIL_CC_LOOPBACK_PORT`), and in the app container loopback is the app itself.
Chromium is always started with `--proxy-bypass <-loopback>`, so loopback still
goes through the guard and is refused there. A worker that needs its own preview
server opens only explicit ports with `CARD_BROWSER_WORKER_LOOPBACK_PORTS`
(`;`-separated). That list can never include the API port `3002`, the guard
ports (`3099`, `3098`, `CARD_BROWSER_PROXY_PORT`, `CARD_BROWSER_WORKER_PROXY_PORT`)
or the app's `PORT`: those are dropped with a warning and blocked by origin and
by port even under a `*` allowlist. Private networks, link-local, ULA and cloud
metadata stay refused. The reviewer policy is unchanged.

**Own-sandbox dev servers open by default in a jail (obj 901145).** A jail runs in
its own network namespace, so its loopback holds nothing but the card's own
processes, the CC API forwarder (`3002`) and the in-jail guard (`3099`). The
jail plan therefore calls `resolveWorkerBrowserPolicy(env, { ownSandboxLoopback: true })`,
which allows `localhost` / `127.0.0.1` / `[::1]` on ports `1024-65535`
(`WORKER_OWN_LOOPBACK_RANGE`, carried as `policy.loopbackPortRange`). A dev
server the worker starts (a scratch server on 3912, vite on 5173) is reachable
with no operator config. The forbidden ports above stay on the block list, which
`decideEgress` checks first, so `3002` and the guard ports are still refused.
Another card's sandbox is reachable only by its docker-network address, which
the private-network block refuses, and a public name that resolves to loopback
is still refused as DNS rebinding. Tmux mode never gets this default: loopback
there is the app and every other tmux card, so only the explicit port list
applies. `CARD_BROWSER_WORKER_OWN_LOOPBACK=off` turns the jail default off.

| | tmux mode (`SESSION_ISOLATION` unset) — only with `CARD_BROWSER_WORKER_IN_APP_CONTAINER=on` | jail mode (`SESSION_ISOLATION=docker`) |
| --- | --- | --- |
| Chromium | the app image's pinned install | a **separate** jail image, `ok-jail-browser:local`, built from `app/jail/Dockerfile` with `WITH_BROWSER=1` and the same pins. The stock `ok-jail:local` has no Chromium and no libs. |
| OS sandbox | on (setuid helper, as for reviewers) | on, via Chromium's **user-namespace** sandbox. The jail keeps `--cap-drop ALL` and `no-new-privileges`; it adds only the seccomp profile `app/server/src/lib/jail-browser-seccomp.json` = Docker's default profile **plus clone / unshare / setns, and chroot** (Chromium's zygote chroots inside its own new user namespace; the kernel still refuses chroot to the capless jail outside one) (generated from a pinned moby commit by `scripts/gen-jail-browser-seccomp.mjs`). `mount`, `bpf` etc. stay blocked. |
| Egress guard | a worker-only guard on `127.0.0.1:3098`, worker policy (loopback refused) | the guard runs **inside the jail** (a verbatim copy of `browser-egress-proxy.ts` + `browser-policy.ts`, started by `tsx` before the session) with the worker policy embedded; loopback, including the jail's `127.0.0.1:3002` API forwarder, is refused |
| Playwright MCP | the reviewer's config (`--mcp-config`) | the same args, in the jail HOME |
| Fail closed (browser) / soft (card) | default, or worker guard not running → **no browser**, card runs | image missing, profile missing, docker refuses → **no browser**, card runs on `ok-jail:local` |
| Secrets | none: the MCP server is started with `env -i` and only `PATH`, `HOME`, `LANG`, `PLAYWRIGHT_BROWSERS_PATH` | same; the in-jail guard is also started with `env -i` (`PATH`, `HOME`, `LANG`), so nothing secret sits in its `/proc/<pid>/environ` |

Every session given the browser also gets a launcher, `$CC_BROWSER_LAUNCHER`
(`cc-browser.mjs`), for scripts and the shell:

```sh
node "$CC_BROWSER_LAUNCHER" check                      # launches; reports sandbox namespaces + guard
node "$CC_BROWSER_LAUNCHER" screenshot <url> <out.png> # 1440x900 by default; --full, --width, --height
# or: const { launch } = await import(process.env.CC_BROWSER_LAUNCHER)
```

`launch()` fixes the binary, `headless`, `chromiumSandbox` and the proxy, and
**refuses** `--no-sandbox`, `--disable-setuid-sandbox`, `--no-zygote`, any
`--proxy-*` switch, and overrides of `executablePath` / `proxy` /
`chromiumSandbox` / `env`. Chromium gets only a fixed non-secret env
(`BROWSER_ENV_ALLOWLIST`: `PATH`, `HOME`, `LANG`, `LC_ALL`, `TZ`, `TMPDIR`,
`XDG_RUNTIME_DIR`, `FONTCONFIG_PATH`), never the session env and its secrets
(Playwright would otherwise pass `process.env` through). It waits up to 10 s for the guard and then refuses to start
an unguarded browser. `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` keeps a worker from
quietly installing an unpinned Chromium of its own.

When the server cannot keep the lockdown it gives the session **no** browser and
sets `CC_CARD_BROWSER_REFUSED=<reason>`; the worker prompt says the browser is
unavailable and why, and tells the session to carry on without it (never to
install its own).

Enabling the jail half on an install: `install.sh` (and so `install/update.sh`,
which re-runs it) builds the browser image on every run in docker isolation —
`docker build -t ok-jail-browser:local --build-arg WITH_BROWSER=1 -f app/jail/Dockerfile app/jail`
with the pins from `app/jail/Dockerfile` passed as build args and stamped as
labels (`ok.browser.playwright`, `ok.browser.playwright-mcp`). Docker's layer
cache makes an unchanged rebuild quick; the browser layer is rebuilt when the
pins move (obj 901075). `install/verify.sh` check 10 fails when the image is
missing, or when the Playwright / `@playwright/mcp` installed INSIDE it differ
from the pins. You may pin it by digest with `SESSION_JAIL_BROWSER_IMAGE`. An install that has
not built it still runs every card, on the stock jail with no browser, and the
worker is told so (see "Fail soft" above).

**Honest limit.** The guard fences the *browser* — what a hostile page can
reach. It does not fence the worker's own shell, which already has whatever
network the card was given.

**Proof.** `.github/workflows/jail-browser-proof.yml` builds both jail images
and runs `scripts/jail-browser-proof.sh`: a stock jail has no Chromium; a
browser jail started with the production argv launches Chromium with its
renderers in their own namespaces, loads its own loopback preview by default
(obj 901145), is refused it with `CARD_BROWSER_WORKER_OWN_LOOPBACK=off` and
loads it again once its port is in `CARD_BROWSER_WORKER_LOOPBACK_PORTS`, is refused
`127.0.0.1:3002` by default and even when that port is listed, and is refused `example.com`,
the metadata endpoint, `--no-sandbox` and a missing guard. Hosts that block unprivileged user namespaces
(`kernel.apparmor_restrict_unprivileged_userns=1` on Ubuntu 23.10+, or
`kernel.unprivileged_userns_clone=0`) make `check` fail with "No usable
sandbox" — fix it on the host; never turn the sandbox off to get past it.

## What the browser may reach, out of the box

* this install's own site (`DOMAIN` in `client.conf`)
* anything on `localhost` / `127.0.0.1` / `[::1]` — the preview servers sessions
  start, which is what preview review depends on. **Reviewer and arena browsers
  only**: a worker card's browser refuses loopback (see "Worker policy" above).

Everything else is refused, including the cloud metadata endpoint and the whole
private network, and every refusal is logged as
`[card-browser] BLOCKED <target>: <reason>`.

## Configuring it (`client.conf`)

```sh
# Extra sites your reviews need. ";"-separated; a leading *. matches sub-domains.
BROWSER_ALLOWED_ORIGINS="https://*.vercel.app;https://staging.example.com"

# Refused even if a rule above would allow them. Checked first, so it always wins.
BROWSER_BLOCKED_ORIGINS=""

# Reach other machines on this server's private network (10.x / 192.168.x / 172.16-31.x).
BROWSER_ALLOW_PRIVATE_NETWORK="off"

# Open http://localhost:… — needed for preview review.
BROWSER_ALLOW_LOOPBACK="on"

# Chromium's operating-system sandbox. Do not turn this off.
BROWSER_SANDBOX="on"
```

Re-run `sudo ./install.sh --config client.conf` (or `install/update.sh`) to
apply. The cloud metadata endpoint has **no** `client.conf` switch: it is
blocked by host AND by resolved address, and the only override is the
`CARD_BROWSER_ALLOW_METADATA` environment variable, which exists so the block
is testable, not so it is convenient.

### The full environment surface

| Variable | Default | Effect |
| --- | --- | --- |
| `CARD_BROWSER_SANDBOX` | `on` | keep Chromium's OS sandbox |
| `CARD_BROWSER_EGRESS_GUARD` | `on` | run the loopback proxy and point Chromium at it |
| `CARD_BROWSER_ALLOWED_ORIGINS` | *(empty)* | extra allowed origin patterns, `;`-separated |
| `CARD_BROWSER_BLOCKED_ORIGINS` | *(empty)* | extra blocked origin patterns |
| `CARD_BROWSER_ALLOW_LOOPBACK` | `on` | allow `localhost`/loopback destinations |
| `CARD_BROWSER_ALLOW_PRIVATE_NETWORK` | `off` | allow RFC1918 / CGNAT / link-local |
| `CARD_BROWSER_ALLOW_METADATA` | `off` | allow cloud instance metadata |
| `CARD_BROWSER_PROXY_PORT` | `3099` | loopback port the guard binds |
| `CARD_BROWSER_WORKER_IN_APP_CONTAINER` | `off` | let a worker on the tmux path run Chromium in the app container (warned at boot) |
| `CARD_BROWSER_WORKER_PROXY_PORT` | `3098` | port of the worker-only guard (tmux opt-in) |
| `CARD_BROWSER_WORKER_LOOPBACK_PORTS` | *(empty)* | loopback preview ports a worker browser may reach; never 3002 or a guard port |
| `CARD_BROWSER_WORKER_OWN_LOOPBACK` | `on` | in a jail, the worker browser may reach its own sandbox's loopback ports 1024-65535 (never 3002 or a guard port); `off` = explicit ports only |

`CARD_BROWSER_ALLOW_LOOPBACK` applies to reviewer and arena browsers only; a
worker browser ignores it.

## Sites behind Cloudflare Access (obj 901106)

**Symptom.** A card opens the install's own public URL and gets
`net::ERR_TUNNEL_CONNECTION_FAILED`, while `check` passes and 3002 / metadata
are refused as intended.

**Cause.** The guard allows the install's host and the CONNECT to it succeeds.
But when the site sits behind Cloudflare Access, the first response is a
`302` to `https://<team>.cloudflareaccess.com/cdn-cgi/access/login/…`, the
Access sign-in for people. That host is not on the allowlist, so the guard
refuses that hop with a 403, and Chromium reports the 403 as a tunnel failure.
This is correct: the Access login (email code / identity provider) is no place
for a bot. Since obj 901106 the refusal says
`… is the Cloudflare Access login page …`, and the launcher prints
`the site is behind Cloudflare Access … Re-run with --sign-in` instead of the
bare Chromium error.

A second bug made this worse. A browser that reset its socket after a refusal
crashed the in-jail guard with an unhandled `ECONNRESET`, and every later
navigation in that card then failed. The guard now handles errors on every
socket.

**The sanctioned way in: `--sign-in`.**

```bash
node "$CC_BROWSER_LAUNCHER" sign-in                          # metadata only, never cookie values
node "$CC_BROWSER_LAUNCHER" screenshot https://<your-domain>/ out.png --sign-in
# from a script:
const { launch, signIn } = await import(process.env.CC_BROWSER_LAUNCHER)
const browser = await launch(); const ctx = await browser.newContext(); await signIn(ctx)
```

The launcher calls `POST /api/card-browser/session` with the card's own
`CC_SESSION_TOKEN`. No other credential is accepted. It gets back cookies for
the public host and puts them straight into the browser context:

| cookie | what it is | lifetime |
|---|---|---|
| `token` = `ccb_…` | a **card browser session**, not a login JWT. HMAC'd under its own label, so it cannot be replayed as a login or session token, and a card cannot forge one (JWT_SECRET is stripped from every session env). | 30 min (max 60) |
| `CF_Authorization` | the Access session cookie that Cloudflare issues for this one application. The **control plane** gets it by presenting the install's Access service token. The service token itself never reaches the card. | the browser cookie is capped at the app session, but see below |

The `ccb_` session is the card's bot (`owner_bot`, else `agent_context`), shown
as `bot:<slug> (card #<id>)`. It is:

* **read-only.** GET/HEAD/OPTIONS only (plus logout). Any write is a `403 card_browser_read_only`.
* **membership-free.** Its role is `member` and its user id is SYNTHETIC
  (`-<card id>`, `cardBrowserSyntheticUserId`). No `users`, `user_workspaces`,
  `objective_assignees`, `created_by` or `assigned_user_id` row can match it, so a
  membership or ownership check never passes through the acting user (who is
  often an admin in several workspaces). The acting user is kept on the
  principal for the audit log only. `requireAdmin` refuses it.
* **limited to a route allowlist** (`CARD_BROWSER_GET_ROUTES`): `/api/auth/me`,
  `/api/workspaces`, `/api/objectives` + `/api/objectives/:id`,
  `/api/docs/{tree,file,search,related}`, `/api/files/{search,stat,download}`.
  Each is pinned to the card's ONE workspace: `/me` and `/api/workspaces`
  report only it; docs/files go through `req.sessionFile` like a session-token
  caller, and are refused (`403 session_kb_disabled`) while the install has
  session KB access off (`sessionKbAccessEnabled`, obj 901145). The objectives
  list and a single card are the card's workspace only (obj 901145; it used to
  be `[]`), narrowed to the acting user's view there: an admin or a member with
  `objective_visibility='all'` sees every card in it, an 'own' member only
  their own (`CardBrowserPrincipal.ownOnlyUserId`). Any other workspace is
  `[]` / `403`. Anything else
  (secrets broker, secrets, settings/connectors, users, api keys, agent keys,
  costs, shell, assistant, mcp, agent chat, flows, decisions, …) is
  `403 card_browser_route_not_allowed` before a handler runs.
  `requireWorkspaceAccess` also refuses any workspace but the card's for this
  principal. Covered by `routes/card-browser-scope.test.ts` for a member and
  an admin acting user.
* **why it is not refused on the loopback/forwarder path.** A ccb token can
  be presented to `:3002` directly by anything in the jail. That is accepted on
  purpose: the only thing that can mint one is the card's own
  `CC_SESSION_TOKEN`, which already reads the same workspace's docs and files
  directly, and the ccb session reaches a strict SUBSET of that (the allowlist,
  pinned to the same workspace, read-only). A "public host only" check would
  have to trust `Host` / `CF-*` headers, which a jailed process can forge, so
  it would add no boundary.
* **bound to the live card.** It is re-checked on every request and ends as soon
  as the card leaves `working` / `ai_review`.
* **off with one switch:** `settings.card_browser_sign_in = '0'` (or
  `CC_CARD_BROWSER_SIGN_IN=0`). This also ends sessions already handed out.

The browser's WebSocket live-tail stays cookie-login-only, so a signed-in card
browser sees the board without live updates. The guard does not change. 3002,
the internal API, loopback, metadata and private ranges stay blocked, and the
Access login host stays refused.

**What the operator has to do (one-time).** Without
an Access service token, `sign-in` reports `cf_access: not_configured` and the
browser still lands on the Access login. On an install made by `install/`, two
commands do all of it (obj 902561):

```bash
sudo bash /opt/operationkit-src/install/cloudflare.sh service-auth --config /opt/operationkit-src/client.conf
sudo bash /opt/operationkit-src/install/update.sh --config /opt/operationkit-src/client.conf
```

`service-auth` creates the service token `ok-<CLIENT_SLUG>-phone-app` and the
policy "Phone app / card browser service auth" (Service Auth, that token only,
30-minute session, never Bypass) on the site's Access app, and writes
`CARD_BROWSER_CF_ACCESS_CLIENT_ID` / `CARD_BROWSER_CF_ACCESS_CLIENT_SECRET` into
`secrets/stack.env` (mode 600, never printed). `install/docker-compose.yml`
passes them to the app container only (never the card-browser container, a jail
or the docker-proxy); `update.sh` recreates the container so it picks them up.
The same token serves the phone app ([Home-Screen-App.md](./Home-Screen-App.md)).
`service-auth remove` (or `down`) deletes the token and the policy and blanks the
two values.

By hand, in Cloudflare Zero Trust (other setups):

1. Zero Trust → Access → Service Auth → **Create service token** (e.g.
   `operation-kit-card-browser`, 1 year).
2. On the Access application that protects the install's domain, **add a policy**
   with Action **Service Auth** and Include **Service Token =
   operation-kit-card-browser**. Do not use Bypass, which would open the site
   to everyone.
3. Put the two values in the **app container's environment**, next to
   `JWT_SECRET`, not in a card or a shared secret:
   `CARD_BROWSER_CF_ACCESS_CLIENT_ID`, `CARD_BROWSER_CF_ACCESS_CLIENT_SECRET`.
   Both names are stripped from every card's spawn env and `unset` in the tmux
   wrapper, so a card never holds them even if they reach the server env some
   other way.
   On the operator droplet a compose env change means a container recreate.
   That kills tmux sessions, so plan it. The alternative is a **global** entry
   in Settings → Secrets, which the server loads into its own env at boot.
   It is safe from cards because of the strip above, but it is still a stored
   secret, so that choice is the operator's.
4. **Set a short session duration on that Service Auth policy (e.g. 30 minutes).**
   The `CF_Authorization` value is a JWT that Cloudflare honours for the
   policy's (or application's) session duration. Capping the browser cookie's
   expiry does not shorten that: the card's processes can read the value from
   the `/api/card-browser/session` response and replay it until Cloudflare's
   own expiry. The default application session can be 24 h, so set the policy
   session duration to match the 30-minute app session.
5. Restart the backend (`self-deploy.sh backend`), then from any card run
   `node "$CC_BROWSER_LAUNCHER" sign-in`. It should report `cf_access: {status: "ok"}`.

## Proving it

```sh
sudo bash install/verify.sh --config client.conf
```

Check 9 asserts, live and through the same proxy Chromium uses, that:

* the browser runs in its own container (`ok-card-browser`) and the app
  container carries no Chromium (obj 901742)
* that container holds no secret names and no volumes
* the OS sandbox is on (both MCP endpoints launch with `--sandbox`)
* the browser's user is not root
* the guard is listening
* `http://169.254.169.254/` is refused (**403**)
* an off-allowlist site is refused (**403**)
* an **allowed** origin still loads (**200**) — the other direction matters just
  as much; a policy that breaks preview review has not secured anything
* Playwright is pinned to a version, not `latest`

In CI, the **Card Browser Container Proof** workflow
(`scripts/card-browser-container-proof.sh`) starts the real `card-browser`
service from `install/docker-compose.yml` with the app's secrets set to canary
values, drives it over MCP from the app's network, and proves: no secret name or
canary value in the container's config or any live process, no mounts, only its
two networks, non-root / read-only / no capabilities, a refusal to start with a
secret in its env; off-allowlist sites, an off-allowlist redirect hop, metadata,
private addresses and (on the chat endpoint) localhost refused while the
allowlisted domain and the app still load; renderers in their own namespaces;
and that the built app image carries no Chromium, Playwright or Chromium
libraries.

The same rules are unit-tested, with real sockets, in
`app/server/src/services/browser-egress-proxy.test.ts`, and the policy itself in
`app/server/src/lib/browser-policy.test.ts`.

Ad hoc, on a running install:

```sh
docker exec command-center curl -s -H "X-Internal-Secret: $INTERNAL_API_SECRET" \
  http://127.0.0.1:3002/api/internal/install/browser-status | jq   # mode: "container"
docker logs ok-card-browser | grep '^\[card-browser\]'           # both endpoints, their guards and policy
```

## Updating the card browser

Pinning makes the update an explicit act. When a Chromium advisory lands:

1. See what is out:
   ```sh
   npm view playwright version
   npm view @playwright/mcp version
   ```
2. See which Chromium a Playwright release bundles — read it from the release's
   own tarball, not from a summary:
   ```sh
   npm pack playwright-core@<version> --pack-destination /tmp >/dev/null
   tar -xzOf /tmp/playwright-core-<version>.tgz package/browsers.json \
     | jq -r '.browsers[] | select(.name=="chromium") | .browserVersion'
   ```
3. Compare that against the Chrome stable version in the advisory
   ([Chrome Releases](https://chromereleases.googleblog.com/)). You want a build
   **at or above** the fixed Chrome stable version.
4. Pick the `@playwright/mcp` release whose OWN `playwright-core` dependency
   expects the same Chromium revision — that copy is what speaks CDP to the
   browser, and it ships as an alpha of the next Playwright minor:
   ```sh
   npm view @playwright/mcp@<version> dependencies          # → playwright-core@<x>
   npm pack playwright-core@<x> --pack-destination /tmp >/dev/null
   tar -xzOf /tmp/playwright-core-<x>.tgz package/browsers.json \
     | jq -r '.browsers[] | select(.name=="chromium") | .revision'
   ```
   If no MCP release matches yet, stay on the previous Playwright pin.
5. Bump the versions in **all three** places — CI fails the PR if you miss one:
   * `app/browser/Dockerfile` → `ARG PLAYWRIGHT_VERSION` / `ARG PLAYWRIGHT_MCP_VERSION`
     (the card-browser container; `app/Dockerfile` has no browser since obj 901742)
   * `app/jail/Dockerfile` → the same two `ARG`s (the browser jail image)
   * `app/server/src/lib/browser-pins.ts` → `PLAYWRIGHT_VERSION`,
     `PLAYWRIGHT_MCP_VERSION`, `CHROMIUM_VERSION`, `CHROMIUM_REVISION`
6. Ship it, then rebuild and re-verify on the install:
   ```sh
   sudo bash install/update.sh --config client.conf
   sudo bash install/verify.sh --config client.conf
   ```
   `update.sh` prints the versions the install is now actually running.

## Residual risk (not hidden)

* **Loopback is allowed by default for reviewer and arena browsers** (not for
  worker browsers, which refuse it), because preview review needs it. In the
  card-browser container that means the app container's network address
  (port 3002 included), reached as an ordinary peer that still has to pass the
  app's own auth — no longer as an on-box `127.0.0.1` caller. An install that
  never previews locally should set
  `BROWSER_ALLOW_LOOPBACK="off"`; the guard then forces loopback back through
  itself (`--proxy-bypass <-loopback>`) rather than letting Chromium's default
  bypass apply.
* **The card-browser container has its own way out.** The guard decides what
  Chromium reaches, but a process that fully escaped Chromium inside that
  container could open sockets on `ok-browser-egress` without the guard. That
  bridge is shared with no other container, and the container holds no secret,
  no volume and no Docker API, but from it the host and the internet are as
  reachable as from any container. Splitting the guard into a third container
  (the browser on an internal network only) would close that, at the cost of
  one more service.
* **Anything that can call the MCP endpoint drives the browser.** Playwright MCP
  has no client auth; only the app is on `ok-browser`, and Playwright MCP's own
  `browser_run_code_unsafe` tool runs code in the container — which, by design,
  holds nothing worth taking.
* **Non-proxied protocols.** The guard covers http/https, which is what
  Playwright MCP navigates. WebRTC and raw DNS are not proxied by Chromium's
  `--proxy-server`.
* **Every sandboxed (`SESSION_ISOLATION=docker`) worker now runs the browser
  jail** (obj 901075). That jail runs a separate image and a seccomp profile that
  allows user namespaces (clone/unshare/setns/chroot); the user-namespace sandbox
  widens the kernel surface reachable from inside the jail compared with the
  stock jail. Capabilities, mounts, network and `no-new-privileges` are
  identical to the stock jail (asserted in `card-browser-spawn.test.ts`). The
  owner chose default-on over a per-card switch (obj 901075).
* **In-jail guard runs as the session's uid.** The session can kill it — the
  launcher then refuses to start a browser — but it is not protected from the
  session itself (see "Honest limit" above).
