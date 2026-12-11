# Delivery loop: the host deploy watcher (obj 902638)

The delivery loop (obj 902598) reviews, merges and deploys its own pull requests. Until this
change its deploy step needed the **host runner**: a privileged helper container the Docker
policy sidecar only allows when `HOST_RUNNER="on"` in `client.conf`. On an install with the host
runner off the loop merged and then refused every deploy with `host_runner_off` (obj 902635).

The host runner stays off. Instead, `install.sh` (and therefore every `update.sh`) puts a small
root systemd unit on the host that does exactly one thing: run the loop's existing deploy steps
when the app asks, after checking the ask itself.

## What runs where

| Piece | Where | What it may do |
|---|---|---|
| The app (`services/delivery-loop/host-watcher.ts`) | container | write ONE request file into its own data folder; read a heartbeat and result files back |
| `ok-loop-deploy.path` | host, root | start the service when `$OK_STATE/data/delivery-loop/deploy-request.json` appears |
| `ok-loop-deploy.timer` | host, root | start the service every minute (heartbeat; picks up a missed request) |
| `ok-loop-deploy.service` | host, root, oneshot | `install/loop-deploy-watch.sh run --config <client.conf>` |

The app gets no host shell, starts no privileged container, and no Docker policy rule is
widened.

## The request (app → host)

Delivery loop deploy:
```json
{"v":1,"deploy_id":42,"target_sha":"<40 lower-case hex>","requested_at":"2026-12-08T12:00:00.000Z"}
```

Operation Kit Dev chat deploy (`dev_deploy`, obj 902740):
```json
{"v":1,"kind":"dev_deploy","deploy_id":42,"requested_at":"2026-12-08T12:00:00.000Z"}
```

Exactly those four keys for each kind. The watcher refuses anything else before it acts: an extra key, a
short, upper-case or option-carrying sha, an unknown `kind`, a non-integer id, a request more than an hour old,
a symlink, or a file over 4 KB. It deletes the request as soon as it has read it.

## What the watcher checks, then runs

1. `LOOP_DEPLOY_WATCHER` is not `off`, and the rate limit allows a start: one per 10 minutes,
   at most 12 a day.
2. Cross-checks the app's read-only `GET /api/internal/delivery-loop/host-status?deploy_id=<id>`
   (through `app_internal`, loopback + internal secret):
   - For a **delivery loop deploy**: the delivery loop is **on** (`loop_enabled: true`) and deploy
     `<id>` is a **started** loop deploy of exactly that sha, a commit the loop merged. If the loop
     switch is off, the result is `loop_off`.
   - For a **Dev chat deploy** (`kind: "dev_deploy"`): Operation Kit Dev operator tools are **on**
     (`dev_ops_enabled: true`) and deploy `<id>` is a **started** `operation-kit-dev` deploy filed
     by an admin (`by_admin: true`). No delivery-loop switch or bare store is required; it runs
     `host-runner.sh deploy` (`update.sh --config <client.conf>`, backup, verify.sh, public health,
     and automatic rollback on failure).
3. For a delivery loop deploy, the app checkout's host path comes from the loop's own request file
   (`dev-ops/loop-deploy-<id>.request.json`). It must be a plain absolute path to a git
   checkout.
4. A private copy of `host-runner.sh loop-deploy` runs, with the same steps the privileged
   helper ran:
   - the server's ONE deploy lock (`$OK_DIR/dev-ops/deploy.lock`), which a person's `update.sh` now takes too;
   - the "update.sh already running" check;
   - the target fetched from the app's own checkout. The app fetched it server-side with its
     own credential, so the host holds no GitHub token;
   - the target must be **on the private repo's main** (ancestor-or-equal of its tip,
     `not_on_main`) and descend from the bare store's main;
   - ride-along and foreign-key preflight;
   - a non-force fast-forward of main in `/opt/operationkit-private.git`
     (`LOOP_DEPLOY_BARE_STORE`);
   - then exactly `update.sh --config <client.conf> --remote <bare store> --ref main`, which
     includes the backup, Cloudflare and health checks;
   - the post-checks, and the automatic rollback if any of them fails.
5. The watcher writes the result to `delivery-loop/results/<id>.json`:
   `{v, deploy_id, status, step, code, live_sha, backup_dir, at}`. That is codes, shas and a
   path only, never a log line or a message. The runner's own outcome file
   (`dev-ops/deploy-<id>.json`) is written with no log tail on this path.

`client.conf` is never written or edited. Cloudflare and the backup are never skipped.

## How the app uses it

- `startLoopDeploy` hands the deploy to the watcher whenever its heartbeat
  (`delivery-loop/host.json`) is fresh (under 5 minutes) and on. If the heartbeat says an
  `update.sh` is running, or gives a `next_allowed_at` in the future, the loop waits and no
  row is written.
- With the host runner off and no usable watcher, the deploy refuses `host_runner_off` and
  says why: the watcher never checked in, it is stale, or it is switched off.
- `settleWatcherDeploys` settles a deploy the watcher refused before the runner ran, using its
  result file. Those refusals are retryable (step `request`). It also settles a request nobody
  picked up within 10 minutes as `not_picked_up`. Deploys the runner ran are still settled from
  `dev-ops/deploy-<id>.json` (`settleDeploys`), including the backup path and the rollback.
- When src-info can't be read, the heartbeat's `head` is the live commit
  (`resolveLiveCommit`: src-info, then the host watcher, then `GIT_SHA`).
- Settings → Full Auto → Delivery loop shows a "Host deploy watcher" line: running or not, when
  it was last seen, the live commit, and the last deploy with its code
  (`GET /api/admin/delivery-loop` → `host_watcher`).

## Switching it off

- **Loop switch** (app): with Settings → Full Auto → Delivery loop off, the app writes no
  request, and the watcher refuses `loop_off` if one appears anyway.
- **On this server, for good**: set `LOOP_DEPLOY_WATCHER="off"` in `client.conf` and re-run
  `update.sh`. The units are disabled and removed. You make that edit by hand; nothing in the
  product writes `client.conf`.
- **Right now, until the next update**:
  `sudo systemctl disable --now ok-loop-deploy.path ok-loop-deploy.timer`. The next `update.sh`
  turns it back on unless `client.conf` says `off`.

## First install on an existing server

The watcher reaches a server the first time `update.sh` runs with this code. It can't deploy
itself there, because the server has no watcher yet. After that one update, the loop deploys
its own merged PRs.

## Tests

- `services/delivery-loop/loop-deploy-watch.test.ts` runs the real watcher under bash with
  git, docker and the runner stubbed. It covers: the exact runner argv; schema refusals; the
  app cross-check; the rate limit; `LOOP_DEPLOY_WATCHER=off`; bad checkouts; lock codes; no
  secrets in result, heartbeat or log; `ok_deploy_lock` against a concurrent holder; and the
  units written idempotently and removed when off.
- `services/delivery-loop/host-watcher.test.ts` checks that the request schema matches the
  host's jq check, and covers the heartbeat and result parsers.
- `services/delivery-loop/deploy.test.ts` (the watcher block) covers the watcher path in
  `startLoopDeploy`, settling, and `loopDeployFacts`.
- `services/dev-ops/host-runner-loop.test.ts` covers `not_on_main`, the deploy lock held, and
  `OK_DEPLOY_LOCK_HELD` / no log tail.

## Hand merges no longer block the loop deploy forever (obj 902739)

- A PR Operation Kit Dev squash-merged for an install admin (`dev_ops_audit` action `merge` /
  `merge_on_green` / `repo_merge`, outcome `done`, code `merged`) with every check green on its
  final head (read from GitHub now) counts as qualified (`devAdminMergeQualifies`).
- A hand-merged PR still gets the independent review of its final head (`reviewMergedPrCommit`,
  stored per head, 3 per pass; the loop waits `ride_along_reviewing` until each had its turn).
- Commits still unaccounted for raise ONE Needs-you decision ("Deploy anyway" / "Hold";
  `services/delivery-loop/ride-along-hold.ts`, table `delivery_loop_ride_along_holds`) on a small
  server card (status done, `job_disposition = needs_review`, origin `delivery-loop`, so the stale
  sweep keeps the ask). While it is open the loop waits quietly (`ride_along_open`, one audit line,
  no refusal, no chat line). "Deploy anyway" lets exactly those commits ride along; "Hold" (or an
  own-words answer) keeps waiting; a NEW unaccounted commit gets a new decision; a withdrawn one is
  asked again.
