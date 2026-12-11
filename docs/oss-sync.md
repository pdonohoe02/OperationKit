# How a private change reaches the public repo

This page explains, in plain words, how a change merged in the private upstream
repository ends up in the public repository, what the checks along the way mean,
and what the automatic helpers may and may not do.

## The path of one change

1. **A pull request is merged into `main` in the private repo.**
2. **The sync runs** (`.github/workflows/oss-sync.yml`, about a minute). It:
   - decides whether the change touches anything that is published at all
     (a change that only touches private files is skipped);
   - builds the public tree with `scripts/oss-assemble.sh` (strip private
     files, genericize names);
   - runs the fail-closed publish gate (secrets, identity strings, private
     content). If the gate trips, nothing is published and the merged PR gets a
     comment saying so;
   - refreshes **one rolling pull request** in the public repo, on the branch
     `sync/from-upstream`, always as a single commit.
3. **The public repo checks that pull request** with its normal CI and its
   CodeQL code scanning.
4. **A person or bot merges it** with a normal merge, once every check is clean.
   That merge is always deliberate. Nothing merges the public pull request
   automatically.

Every applicable private merge refreshes the public pull request right away.
Nothing waits to batch changes together, so the public PR stays small and
recent.

## What the public pull request says

The PR body has three parts:

- **Public-tree CodeQL**: the result of the private check described below:
  `Public-tree CodeQL: clean`, or `Public-tree CodeQL: N open findings (rule,
  file) from private PR #X`. It can also say the check was still running or
  did not run for that commit.
- **Carries**: every private PR (number and title) merged since the commit
  public `main` last synced from. Each sync commit records that commit in an
  `Upstream-Commit:` trailer, so the next sync can work out the range.
- **Source of this sync**: the private PR whose merge started this refresh.

The body is public text, so it goes through the publish text gate. If a title
trips the gate, the body drops to numbers only. If that still trips, it drops
to a short fixed body. If even that trips, the sync stops and nothing is
published.

## The private "Public-tree CodeQL" check

Before this check existed, CodeQL first saw the public tree after the private
merge, on the public PR. Its findings then blocked the public PR, sometimes for
days.

Now every private pull request also runs **Public-tree CodeQL**. It builds the
exact tree the sync would publish and runs CodeQL on it the same way the public
repo does: same CodeQL action version, same languages and query packs, the
public tree's own `codeql-config.yml`, and the same step that drops findings a
justified `codeql[...]` comment suppressed. Nothing is uploaded and nothing is
dismissed.

What you see on the private PR:

- a job summary and **one** PR comment (edited in place, never duplicated)
  listing each finding: rule, severity, file and line;
- each finding marked **NEW** or **already open on public main**, when the
  public alerts can be read;
- a **red check** when there are findings.

The check is **not required**. A red result does not stop the merge. It tells
you, before you merge, what the public pull request will report. The right
response is a real code fix with a test, not a suppression.

## The sync watcher

A small timer inside the app watches the open public sync pull request. It
looks about 15 minutes after each refresh, or at once when the private check
already reported findings. While the PR stays blocked it looks again every 45
minutes.

The PR counts as **blocked** when it has any unresolved review thread, a failing
or cancelled required or CodeQL check, `mergeable` false, or a merge state that
is not clean. While checks are still running it waits instead.

When the PR is blocked, the watcher files **one card** that lists the exact
CodeQL alerts (number, rule, severity, file, line, link), the failing checks and
the head commit, and asks for real code fixes with tests. It files at most one
card per distinct set of blockers (open alert numbers, rule ids, failing check
names and merge state). It never files the same set twice. A new alert or a new
failure is a new set, so it gets a new card.

The watcher never dismisses an alert, never merges or admin-merges, never
bypasses a rule, and never changes a setting.

## Which review threads may be resolved automatically

GitHub code scanning leaves a review thread on the PR for each finding, and the
public repo requires every thread to be resolved before merging. When a refresh
fixes a finding, its old thread stays open.

The watcher resolves a code-scanning thread **only when GitHub itself says the
alert is fixed**:

- the alert's state is `fixed`, **or** every instance of it on the PR's merge
  ref, from the analysis of the current head, is `fixed`;
- **and** the alert is not dismissed;
- **and** CodeQL has finished analysing the current head.

It **never** resolves a thread when:

- the alert, or any instance of it on the PR, is still `open`;
- the alert is `dismissed`;
- the alert number cannot be read from the thread;
- the analysis for the current head is missing or still running;
- the thread was opened by a person or by any other bot.

Those threads stay for a person or a card. Every thread it does resolve is
logged with the thread id, alert number, the states it saw and the head commit.

## The public merge

The public pull request is always merged as a normal merge, by a person or bot,
after every check is clean. Nothing in this pipeline turns on auto-merge.
