# Host disk cleanup — retention rules + a disk check before deploys (obj 902830)

On 2026-12-10 the server disk was 100% full (878 GB, 0 free) and card work stopped,
each stuck card raising its own Needs-you decision. Nothing on the host ever removed
what deploys and cards left behind:

| What | Size before | Why it piled up |
|---|---|---|
| docker build cache | 96.8 GB (733 entries, 0 in use) | nothing pruned it after a deploy |
| card worktrees `state/tmp/cc-worktree-*` | ~450 GB (358 dirs, 251 for closed cards) | the in-app reaper only sees worktrees it can `git worktree remove` cleanly |
| sandbox scratch `state/tmp/cc-jail-scratch/*` | 142 GB (864 dirs, 738 for closed cards) | never removed |
| backups `backups/` | 142 GB | 5 pre-update + 7 nightly kept, plus hand-made folders |

## One cleanup system (with obj 902829 / PR #1180)

This page is the *timer and deploy* half of the disk rules; obj 902829 (PR #1180, section
"Server disk" in CLAUDE.md) is the *rules* half. The script has no retention rules of its own:

- **Backups** are chosen by `install/lib.sh` `ok_prune_plan`, the same function `backup.sh`
  prunes with, with the same `client.conf` counts. This card lowered the defaults to the newest
  2 pre-update (`BACKUP_KEEP_PRE_UPDATE`) and 4 nightly (`BACKUP_KEEP_LOCAL`). An install whose
  client.conf still says `BACKUP_KEEP_LOCAL="7"` keeps 7: the file wins.
- **Card worktrees** that are real git worktrees belong to the app's worktree reaper
  (`services/worktree-reaper.ts`: done / cancelled for 30 min, clean and fully pushed, no live
  session). The script never removes one.
- The script adds only what nothing else removed: sandbox scratch, broken worktree folders, old
  `.stale-*` copies, docker build cache, the journal.

## What runs, and where

**`install/disk-cleanup.sh`, as root on the host.** The app never deletes anything there
and gets no host shell; it only answers a read-only question and reads a summary file.

- **Hourly:** `ok-disk-cleanup.timer` → `ok-disk-cleanup.service` (`--reason timer`),
  installed by `install.sh` / `update.sh` (`install/lib.sh` `disk_cleanup_ensure`), with a
  journald drop-in `SystemMaxUse=500M`.
- **Before a deploy:** the host deploy watcher (`install/loop-deploy-watch.sh`) runs it when
  the disk is over `DISK_CLEAN_PCT` (85). A deploy is refused (`disk_full`, retried later)
  only while the disk stays at `DISK_DEPLOY_BLOCK_PCT` (95) or more after that.
- **After every deploy:** `--reason post-deploy` (docker build cache + dangling images).

## Retention rules (an allow-list of folder names; anything else is never touched)

| Folder | Removed when |
|---|---|
| `backups/pre-update-<stamp>` | beyond the newest `BACKUP_KEEP_PRE_UPDATE` (2) finished ones (`ok_prune_plan`) |
| `backups/nightly-<stamp>` | beyond the newest `BACKUP_KEEP_LOCAL` (4) finished ones |
| `backups/pre-restore-<stamp>` | beyond `BACKUP_KEEP_PRE_RESTORE` (2) and older than 7 days |
| `state/tmp/cc-jail-scratch/<id>[-x]` | card `<id>` is done / cancelled and unchanged for 24 h |
| `state/tmp/cc-worktree-<id>` with no `.git` | same (a folder git no longer knows; real worktrees are the reaper's) |
| `state/tmp/cc-worktree-<id>.stale-<time>` | older than 7 days and card `<id>` is not open |
| docker build cache, dangling images | after a deploy, or disk over `DISK_CLEAN_PCT` |
| journald | vacuumed to 500M; `*.log` over 50 MB in `INSTALL_DIR/logs` rotate to one `.1` |

Safety, each covered by `app/server/src/services/host-disk-cleanup.script.test.ts`:

- The **newest backup of any kind** is never removed; other names (`restored-*`,
  `rollout-full-*`, hand-made snapshots, `staging/`) are never chosen; backups are left
  alone while the deploy lock is held (an update writing one).
- A card folder is kept when the card is open (e.g. `working`), unknown, listed as both
  closed and open, when the app does not answer, when a process has its working folder in
  it (host view or the container's `/tmp/...` view), or when a running container mounts it.
- Symlinks are never followed; the last check before `rm -rf --one-file-system` re-matches
  the exact name and parent.
- Never touched: the database and data folder, `state/home` (projects, transcripts, vault),
  `client.conf`, secrets, `/opt/operationkit-private.git`, `/opt/operationkit-src`, docker
  volumes. Images are pruned dangling-only: `update.sh` keeps the last three
  `pre-update-*` image tags as its rollback point.

The card-status question is `POST /api/internal/delivery-loop/host-cleanup/cards`
(localhost + `X-Internal-Secret`, ids only): `closed` = done / cancelled (or deleted, not
working) and unchanged for `closed_hours`; `open` = not finished.

## Disk check and ONE Needs-you decision

The watcher heartbeat (`<data>/delivery-loop/host.json`) carries `disk_used_pct` and the last
cleanup summary (`disk_cleanup: {at, reason, before_pct, after_pct, removed}`, written by the
script to `<data>/delivery-loop/disk-cleanup.json`). `services/host-disk-cleanup.ts`, host only,
every 5 minutes:

- disk over 85% **after a cleanup in the last two hours** → ONE decision ("How should we free
  more disk space?": delete by hand / add disk) on a small server card (origin `host-disk`,
  done + `needs_review`, never started). Not raised again until the disk has been back under 85%.
- disk back under 85% → the decision is withdrawn ("disk space is back").
- A card woken through `POST /api/internal/objectives/:id/message` while the disk is critically
  full gets `202 {reason: 'disk_full', delivery: 'waiting_for_disk'}`: the message is kept as a
  note for its next start and the card restarts on its own once space is back (at most 5 per tick).
- A worker's or bot's own decision about disk space (`lib/disk-space-ask.ts`) folds into the
  open host-disk decision (`planRaise`, `merged`) instead of becoming a second ask.

## Switches

- `DISK_CLEANUP="off"` in `client.conf` (then `update.sh`): timer removed, nothing deleted.
- `BACKUP_KEEP_PRE_UPDATE`, `BACKUP_KEEP_LOCAL`, `BACKUP_KEEP_PRE_RESTORE` (shared with backup.sh), `DISK_CLEAN_PCT`, `DISK_DEPLOY_BLOCK_PCT`.
- `settings.host_disk_decision_enabled='0'`: no decision (cards still wait and restart).
- `settings.host_disk_decision_workspace`: where the decision goes (default: the delivery
  loop's workspace, else the first workspace).
- Dry run on the host: `sudo bash install/disk-cleanup.sh plan --config client.conf`.

## Not covered

- `/opt/operationkit/staging/port-20261102` (34 GB) and hand-made backups are outside the
  allow-list on purpose: deleting them is a person's call (the decision above).
- Old git worktree admin entries (`.git/worktrees/<name>`) for removed folders stay until the
  next `git worktree prune`; they hold no data.
