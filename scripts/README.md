# Scripts Index

Index of every top-level script, data file, and subfolder under `scripts/`.

## Subdirectories

| Folder | Purpose |
|---|---|
| [bench/](bench/) | Benchmark vault generators, context-load scripts, and scratch seeders |
| [hermes-seeds/](hermes-seeds/) | Private agent seed templates (`MEMORY.md`, `USER.md`) |
| [host-boot.d/](host-boot.d/) | Host boot hooks (disk hygiene) |
| [migrate/](migrate/) | Server cutover, backup, and host-bootstrap migration scripts |
| [security/](security/) | Scheduled security review runner and workflow injection tests |

## Deployment, Host Ops & Backups

| Entry | Purpose |
|---|---|
| [backup-db.sh](backup-db.sh) | Create a timestamped backup of the SQLite database |
| [bootstrap.sh](bootstrap.sh) | Initial host bootstrap script |
| [cron-health-check.sh](cron-health-check.sh) | Daily smoke check for installed host cron jobs |
| [deploy.sh](deploy.sh) | Deploy the full stack after host bootstrap |
| [disk-cleanup.sh](disk-cleanup.sh) | Reclaim disk space (Docker images, logs, temporary artifacts) |
| [drift-check.sh](drift-check.sh) | Standalone live-checkout drift checker |
| [fix-vps-cron.sh](fix-vps-cron.sh) | One-shot host cron setup and repair runbook |
| [install-campaign-audit-cron.sh](install-campaign-audit-cron.sh) | Install the daily campaign audit cron entry |
| [install-cron-health-cron.sh](install-cron-health-cron.sh) | Install the daily cron health-check cron entry |
| [install-daily-log-cron.sh](install-daily-log-cron.sh) | Install hourly active-state and daily log cron entries |
| [install-disk-cleanup-cron.sh](install-disk-cleanup-cron.sh) | Install the 6-hourly disk-cleanup cron entry |
| [install-dream-cycle-cron.sh](install-dream-cycle-cron.sh) | Install the nightly dream-cycle cron entry |
| [install-harness-hooks.sh](install-harness-hooks.sh) | Point local git hooks at the versioned `.githooks/` directory |
| [install-preview-spool.sh](install-preview-spool.sh) | Set up the host-side PR preview spool runner |
| [install-reconcile-clients-cron.sh](install-reconcile-clients-cron.sh) | Install the nightly client-reconciliation cron entry |
| [notify-failure.sh](notify-failure.sh) | Post a cron job failure into the alerts feed |
| [preview-deploy.sh](preview-deploy.sh) | Deploy an isolated preview environment for a PR |
| [preview-spool-runner.sh](preview-spool-runner.sh) | Host-side watcher that processes queued PR preview requests |
| [preview-teardown.sh](preview-teardown.sh) | Tear down a PR preview environment |
| [quick-deploy.sh](quick-deploy.sh) | Fast code-only deploy without a full container rebuild |
| [restore-objectives-snapshot.cjs](restore-objectives-snapshot.cjs) | Restore objectives from a gzipped JSON safety snapshot |
| [self-deploy.sh](self-deploy.sh) | Full build-and-restart self-deploy script |
| [setup-check.mjs](setup-check.mjs) | Dependency-free prerequisite check run before `npm ci` |
| [setup-check.test.mjs](setup-check.test.mjs) | Node test suite for `setup-check.mjs` |
| [start-openhands.sh](start-openhands.sh) | Start the OpenHands container |
| [supabase-deploy.sh](supabase-deploy.sh) | Zero-setup Supabase deployment helper for card sessions |
| [sync-showcase.sh](sync-showcase.sh) | Re-emit design showcase assets into the built frontend |
| [vps-schedule.sh](vps-schedule.sh) | Schedule host `claude -p` jobs via crontab or `at` |

## Agent Runtime, Auth, Credentials & Tools

| Entry | Purpose |
|---|---|
| [agent-template.sh](agent-template.sh) | List, install, import, export, and validate single-file agent templates |
| [backfill-fable-attribution.ts](backfill-fable-attribution.ts) | One-off backfill for transcript-derived model attribution |
| [campaign-audit.sh](campaign-audit.sh) | Daily campaign audit runner (private operator ops) |
| [cc-live.mjs](cc-live.mjs) | Worker CLI helper for live card progress snapshots and child fan-out |
| [dream-cycle.sh](dream-cycle.sh) | Nightly Dream Cycle consolidation runner |
| [generate-daily-digest.sh](generate-daily-digest.sh) | End-of-day rollup generator for workspaces |
| [inbox-triage-himalaya.sh](inbox-triage-himalaya.sh) | Inbox triage helper using the `himalaya` CLI |
| [migrate-google-credential.ts](migrate-google-credential.ts) | Register an on-disk Google OAuth credential in Operation Kit |
| [mint-service-token.sh](mint-service-token.sh) | Mint a long-lived admin JWT for service clients |
| [pick-claude-account.sh](pick-claude-account.sh) | Pick an available signed-in Claude account HOME directory |
| [reconcile-clients.sh](reconcile-clients.sh) | Nightly client reconciliation script (private operator ops) |
| [run-claude-host.sh](run-claude-host.sh) | Invoke `claude -p` for host-side scheduled jobs |
| [run-claude-scheduled.sh](run-claude-scheduled.sh) | Wrapper invoked by cron/at entries created via `vps-schedule.sh` |
| [run-gmail-triage.sh](run-gmail-triage.sh) | Hourly Gmail inbox triage trigger via internal API |
| [run-granola-ingest.sh](run-granola-ingest.sh) | Periodic Granola meeting ingest runner |
| [secrets-import-from-doppler.d.mts](secrets-import-from-doppler.d.mts) | Type declarations for `secrets-import-from-doppler.mjs` |
| [secrets-import-from-doppler.mjs](secrets-import-from-doppler.mjs) | One-time Doppler-to-native secrets-store importer |
| [seed-git-identity.sh](seed-git-identity.sh) | Seed per-account `~/.gitconfig` identity on host |
| [setup-gmail-oauth.sh](setup-gmail-oauth.sh) | Import Gmail OAuth credentials into secret storage |
| [setup-hermes.sh](setup-hermes.sh) | Install and configure the Hermes agent on the host |
| [setup-playwright-mcp.sh](setup-playwright-mcp.sh) | Ensure Playwright MCP is not globally registered in user scopes |
| [starter-pack.sh](starter-pack.sh) | List or toggle built-in starter packs |

## Knowledge Base & Vault

| Entry | Purpose |
|---|---|
| [update-active-state.sh](update-active-state.sh) | Legacy host-side hourly `active.md` refresher (superseded by server `vault-index-pages.ts`) |
| [vault-migrate.mjs](vault-migrate.mjs) | Move knowledge-base files within a workspace, rewrite links, add frontmatter, and call `noteKbChanged` |

## CI, Branch Protection, Security Proofs & Testing

| Entry | Purpose |
|---|---|
| [apply-branch-protection.sh](apply-branch-protection.sh) | Apply branch protection rulesets to repositories |
| [branch-protection-ruleset.json](branch-protection-ruleset.json) | Evaluate-mode GitHub branch protection ruleset payload |
| [branch-protection-ruleset-enforce.json](branch-protection-ruleset-enforce.json) | Enforce-mode GitHub branch protection ruleset payload |
| [card-browser-container-proof.sh](card-browser-container-proof.sh) | Live proof that the card browser runs in an isolated secret-free container |
| [card-browser-proof-client.mjs](card-browser-proof-client.mjs) | Dependency-free MCP client for card-browser live proofs |
| [ci-docs-only.py](ci-docs-only.py) | Classify whether a PR diff is strictly docs/vault-only for `gate.yml` |
| [ci-docs-only-test.sh](ci-docs-only-test.sh) | Fixture tests for `ci-docs-only.py` |
| [codeql-drop-suppressed.mjs](codeql-drop-suppressed.mjs) | Filter suppressed findings from CodeQL SARIF output |
| [codeql-drop-suppressed.test.mjs](codeql-drop-suppressed.test.mjs) | Node tests for `codeql-drop-suppressed.mjs` |
| [docker-proxy-proof.sh](docker-proxy-proof.sh) | Live fail-closed proof for the Docker policy sidecar |
| [gate-docs-only-test.py](gate-docs-only-test.py) | Verify `gate.yml` aggregate logic on docs-only diffs |
| [gen-jail-browser-seccomp.mjs](gen-jail-browser-seccomp.mjs) | Regenerate the browser jail seccomp profile JSON |
| [jail-browser-proof.sh](jail-browser-proof.sh) | Live proof for the opt-in worker browser inside a session jail |
| [jail-browser-proof-stage.ts](jail-browser-proof-stage.ts) | Stage a browser jail matching server behavior for live proofs |
| [rollout-branch-protection.sh](rollout-branch-protection.sh) | Roll out branch protection rules across managed repositories |
| [session-jail-proof.sh](session-jail-proof.sh) | Live fail-closed proof for the per-session Docker jail |
| [test-integrity.py](test-integrity.py) | CI check blocking new test skips and unjustified test deletions |
| [test-integrity-fixture-test.sh](test-integrity-fixture-test.sh) | Fixture tests for `test-integrity.py` |
| [ui-conformance.sh](ui-conformance.sh) | Deterministic UI conformance linter |

## OSS Publish Pipeline, Gates & Wiki

| Entry | Purpose |
|---|---|
| [oss-agent-allowlist.txt](oss-agent-allowlist.txt) | Agent slugs allowed to ship in the public OSS tree |
| [oss-applicability.sh](oss-applicability.sh) | Classify whether a merged PR touches any non-stripped OSS path |
| [oss-assemble.sh](oss-assemble.sh) | Assemble and genericize the public OSS tree from private `main` |
| [oss-blank-slate.py](oss-blank-slate.py) | Publish-time identity de-seeding for the OSS cut |
| [oss-codeql-findings.mjs](oss-codeql-findings.mjs) | Public-tree CodeQL SARIF -> findings list, NEW vs open on public main, one PR comment (private-only) |
| [oss-codeql-findings.test.mjs](oss-codeql-findings.test.mjs) | Node tests for `oss-codeql-findings.mjs` |
| [oss-denylist.example.txt](oss-denylist.example.txt) | Example template for the OSS business-identity denylist |
| [oss-denylist.txt](oss-denylist.txt) | Private business-identity denylist for the OSS publish gate |
| [oss-gate-identity-test.sh](oss-gate-identity-test.sh) | Negative-control tests for regex identity and PR-body text gates |
| [oss-gate-roster-test.sh](oss-gate-roster-test.sh) | Negative-control tests for OSS agent-roster gate checks |
| [oss-gate-scan.py](oss-gate-scan.py) | Batched content scanner backing `oss-sync-gate.sh` |
| [oss-genericize.sh](oss-genericize.sh) | Inline identifier genericization wrapper for the assembled OSS tree |
| [oss-genericize-engine.py](oss-genericize-engine.py) | Single-process genericization engine used by `oss-genericize.sh` |
| [oss-genericize-parity-test.sh](oss-genericize-parity-test.sh) | Parity test pinning `oss-genericize-engine.py` to the reference transform |
| [oss-gitleaks.toml](oss-gitleaks.toml) | Gitleaks secret-scanning configuration for the published OSS tree |
| [oss-gitleaks-config-check.sh](oss-gitleaks-config-check.sh) | Negative-control check proving `oss-gitleaks.toml` hides no real secret shapes |
| [oss-identity-patterns.txt](oss-identity-patterns.txt) | Regex identity guard patterns for the OSS publish gate |
| [oss-legal-holder.txt](oss-legal-holder.txt) | Legal holder string allowed in license/notice files |
| [oss-pipeline-fixture-test.sh](oss-pipeline-fixture-test.sh) | Fixture dry-run test for the full OSS publish transform |
| [oss-public-repo.txt](oss-public-repo.txt) | Canonical public repository owner/name for published links |
| [oss-public-repo-shield-test.sh](oss-public-repo-shield-test.sh) | Test proving public repo links survive genericize and gate |
| [oss-reserved-pr-shield.txt](oss-reserved-pr-shield.txt) | Reserved-PR seed literal preserved across OSS publish |
| [oss-reserved-pr-shield-test.sh](oss-reserved-pr-shield-test.sh) | Test proving the reserved-PR seed survives genericize and gate |
| [oss-strip-paths.txt](oss-strip-paths.txt) | Single source of truth for paths stripped from the public OSS tree |
| [oss-sync-gate.sh](oss-sync-gate.sh) | Fail-closed safety gate (gitleaks, denylist, roster, regex) for OSS publish |
| [oss-sync-pr-body.mjs](oss-sync-pr-body.mjs) | Public sync PR body: Carries list + CodeQL line, text-gate fallback full -> numbers -> minimal (private-only) |
| [oss-sync-pr-body.test.mjs](oss-sync-pr-body.test.mjs) | Node tests for `oss-sync-pr-body.mjs` |
| [oss-text-gate.sh](oss-text-gate.sh) | Fail-closed identity scan for OSS sync PR titles and bodies |
| [oss-wiki-gate.sh](oss-wiki-gate.sh) | Fail-closed safety gate for public wiki publishing |
| [oss-wiki-genericize.sh](oss-wiki-genericize.sh) | Text-only identifier genericization for `docs/wiki/` |
| [publish-wiki.sh](publish-wiki.sh) | Publish `docs/wiki/` to the public GitHub wiki after passing `oss-wiki-gate.sh` |
