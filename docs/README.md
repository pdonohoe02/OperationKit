# Documentation Index

Index of every top-level file and folder under `docs/`.

## Directories

| Folder | Contents |
|---|---|
| [agents/](agents/) | Agent file format, starter templates, marketplace scoping, and roster docs |
| [api/](api/) | Operation Kit REST, MCP, and OpenAPI reference ([api/README.md](api/README.md)) |
| [architecture/](architecture/) | System architecture, module map, contracts, and god-file split history ([architecture/README.md](architecture/README.md)) |
| [audits/](audits/) | Internal codebase, UI/UX, and quality audit archives |
| [bench/](bench/) | Reproducible board-vs-single-agent benchmark docs and harnesses ([bench/README.md](bench/README.md)) |
| [bots/](bots/) | Built-in bot specs, acceptance matrices, and smoke runbooks |
| [connectors/](connectors/) | Connector setup and authoring guides ([connectors/README.md](connectors/README.md)) |
| [design/](design/) | Architecture and feature design docs (event-log memory, bot messaging, secret scope, Calm UI) |
| [diagnostics/](diagnostics/) | Targeted performance and CI diagnostic notes |
| [evals/](evals/) | Evaluation sets and scoring docs (KB hybrid search, saved-answer checks, memory recall) |
| [evidence/](evidence/) | Verification evidence records for past objectives |
| [incidents/](incidents/) | Incident write-ups and root-cause analyses |
| [knowledge-base/](knowledge-base/) | Knowledge base guide, hybrid search, and vault migration tool ([knowledge-base/README.md](knowledge-base/README.md)) |
| [migration/](migration/) | Host and infrastructure migration runbooks |
| [mobile/](mobile/) | Mobile PWA and native iOS wrapper setup and build guides |
| [navigation/](navigation/) | App navigation structure and layout history |
| [notifications/](notifications/) | Notification delivery rollout and verification runbooks |
| [ops/](ops/) | Operational runbooks (workspace merges and inventories) |
| [oss/](oss/) | Open-source release manifest and public-mirror notes |
| [oss-audit/](oss-audit/) | Private OSS publish audits and CodeQL triage logs |
| [plans/](plans/) | Private plan docs for proposed features (plan only, nothing built) |
| [pr-health/](pr-health/) | PR triage and branch-health records |
| [product/](product/) | User-facing Operation Kit product documentation ([product/README.md](product/README.md)) |
| [proposals/](proposals/) | Design proposals (native secrets store) |
| [runbooks/](runbooks/) | Day-to-day operational runbooks (auto-deploy, backups, board hygiene, GitHub webhooks) |
| [security/](security/) | Security threat-model and untrusted-content handling guides |
| [settings/](settings/) | Settings page organization and secrets cleanup specs |
| [testing/](testing/) | Digital-twin e2e testing docs and test-credential conventions |
| [wiki/](wiki/) | Public GitHub wiki source pages |

## Top-Level Guides & Reference Docs

| Document | Summary |
|---|---|
| [branding.md](branding.md) | White-label branding: logo, accent color, and product name customization |
| [canary-harness-ENABLEMENT.md](canary-harness-ENABLEMENT.md) | Anti-signal canary harness enablement guide |
| [CLOUDFLARE-API-ACCESS.md](CLOUDFLARE-API-ACCESS.md) | Cloudflare Access and API authentication troubleshooting |
| [command-center-prd.md](command-center-prd.md) | Original Command Center product requirements document |
| [CONNECT-CLAUDE-AND-CHATGPT.md](CONNECT-CLAUDE-AND-CHATGPT.md) | Adding Operation Kit as a custom connector in Claude or ChatGPT (sign-in, no key) |
| [CONNECT-YOUR-AGENT.md](CONNECT-YOUR-AGENT.md) | Connecting external AI agents and MCP clients to Operation Kit |
| [custom-domain.md](custom-domain.md) | Custom domain and DNS setup |
| [DEMO-RUNBOOK.md](DEMO-RUNBOOK.md) | 45-minute end-to-end Operation Kit demo runbook |
| [email.md](email.md) | Transactional outbound email configuration |
| [floor-pilot-ENABLEMENT.md](floor-pilot-ENABLEMENT.md) | Deterministic floor pilot enablement guide |
| [glossary.md](glossary.md) | Operation Kit terminology glossary |
| [MIGRATION.md](MIGRATION.md) | Migrating from hardcoded workspaces and agents to config-driven seeds |
| [MIGRATION-card-browser-lockdown.md](MIGRATION-card-browser-lockdown.md) | Migrating to the sandboxed, origin-restricted card browser |
| [OSS-SYNC.md](OSS-SYNC.md) | Private-to-public gated one-way OSS sync architecture |
| [OSS-SYNC-ENABLE.md](OSS-SYNC-ENABLE.md) | Operator enablement and rollback runbook for OSS sync |
| [oss-sync.md](oss-sync.md) | Plain-words guide: how a private merge reaches the public repo, the public-tree CodeQL check, the sync watcher |
| [outcome-verification-ENABLEMENT.md](outcome-verification-ENABLEMENT.md) | Outcome verification enablement and rollback guide |
| [per-user-google-workspace.md](per-user-google-workspace.md) | Per-user Google Workspace OAuth connection setup |
| [PLANNING-AND-OBJECTIVE-TYPES.md](PLANNING-AND-OBJECTIVE-TYPES.md) | Planning step and objective type classification design |
| [PLANNING-AND-TYPES-IMPLEMENTATION-SUMMARY.md](PLANNING-AND-TYPES-IMPLEMENTATION-SUMMARY.md) | Implementation summary for planning and objective types |
| [pr-gate-rollout.md](pr-gate-rollout.md) | Repository PR-gate rollout plan and inventory |
| [RECOMMENDED-STACK.md](RECOMMENDED-STACK.md) | Recommended hosting stack (VPS, object storage, Cloudflare) |
| [security.md](security.md) | Detailed security controls and hardening reference |
| [SECURITY-OVERVIEW.md](SECURITY-OVERVIEW.md) | One-page Operation Kit security overview |
| [showcase-small-things.md](showcase-small-things.md) | Design showcase notes for small UI details |
| [strategy-governance-ENABLEMENT.md](strategy-governance-ENABLEMENT.md) | Stage-0 human-confirm strategy governance enablement |
| [supabase-webhook-setup.md](supabase-webhook-setup.md) | Supabase webhook integration setup |
| [terminology-glossary.md](terminology-glossary.md) | Redirect pointer to [glossary.md](glossary.md) |
| [UNIFIED-TASK-ARCHITECTURE.md](UNIFIED-TASK-ARCHITECTURE.md) | Unified task and objective management architecture |
