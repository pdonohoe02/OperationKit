# OperationKit API

Remote HTTP API so a person — or a **third-party agent** (Claude, Grok, ChatGPT, a cron, a bot) — can project-manage the board without sitting in the UI.

Live machine spec: `GET https://<your-install-host>/api/openapi.json`  
Discovery: `GET https://<your-install-host>/api/agent`  
Portable agent prompt: [AGENT-PROMPT.md](./AGENT-PROMPT.md)  
MCP server: `POST https://<your-install-host>/api/mcp` ([below](#mcp-server))  
Host: `<your-install-host>` is the address you open the app at in a browser. To confirm it, `curl -s https://<your-install-host>/api/health` answers `{"status":"ok",…,"commit":…}`.

Standing Grok Bots (names must match exactly). Each has **its own agent key**; setup steps are in [bots/SETUP.md](./bots/SETUP.md):

| Bot | Prompt | Key label | Scopes | Workspaces |
| --- | --- | --- | --- | --- |
| **General** (starred) | [general.md](./bots/general.md) | `Grok: General` | board:read/write/start, vault:read/write | all |
| **Example** | [example.md](./bots/example.md) | `Grok: Example` | board:read/write/start, vault:read/write | `example` |
| **Example Project** | [example-project.md](./bots/example-project.md) | `Grok: Example Project` | board:read/write/start, vault:read/write | `example-project` |
| **example3** | [example2.md](./bots/example2.md) | `Grok: example3` | board:read/write/start, vault:read/write | `example2` |
| **Example Five** | [example5.md](./bots/example5.md) | `Grok: Example Five` | board:read/write/start, vault:read/write | `example5` |
| **Inbox** (peer) | [inbox.md](./bots/inbox.md) | `Grok: Inbox` (optional) | board:read/write | `example`, `operator` |

This is the **board / PM surface**. It is not the whole server. Admin, secrets, shell, deploy, and `/api/internal/*` (localhost sessions on the VPS) stay out of this contract on purpose.

## Auth

| Client | How |
| --- | --- |
| Browser UI | `POST /api/auth/login` → httpOnly cookie. Token is **not** in the JSON. |
| Agent / Grok Bot | Settings → You → **Agent keys** → *New agent key*: one named, scoped key per bot (below). Copy `cc_live_…`; it is never shown again. |
| Legacy full-access key | Settings → You → **Generate API key**. Acts as you everywhere. Kept working for existing integrations; retire it once every bot has its own key. |
| Password script | `POST /api/auth/token` → short-lived JWT (7 days) |
| Hosted agent (Claude.ai, ChatGPT) on `/api/mcp` | OAuth 2.1: discovery from the `401`, dynamic registration, code + PKCE, a 1-hour `cc_oat_…` token that acts like an agent key with the scopes and workspaces you approved. Valid on `/api/mcp` only. **Off by default:** an admin turns it on in Settings → API & MCP → Connected apps. See [MCP OAuth](../wiki/MCP-OAuth.md). |

Every board call:

```
Authorization: Bearer cc_live_…
Content-Type: application/json
```

Rotate or revoke keys on the same Settings page. `GET /api/auth/me` is the identity check.

### Agent keys — one named, scoped key per bot

The key above is the **legacy full-access key**: it acts as you everywhere and keeps working exactly as before. For a Grok Bot, mint an **agent key** instead (Settings → You → **Agent keys** → *New agent key*, or `POST /api/auth/agent-keys` while logged in). Each agent key is its own principal:

- **Label** — e.g. `Grok: Example`. Cards it creates land with `origin: "agent_api"` and `agent_key_label: "Grok: Example"`, and the board chip shows the label. Its creates, status changes and messages are written to `objective_audit` with `actor = agent_key:<id>:<label>`.
- **Scopes** — enforced server-side on every call:

  | Scope | Allows |
  | --- | --- |
  | `board:read` | list / search / read cards, threads, briefing, workspaces, models, agents, **`/api/agent/changes`**, **`/api/agent/attention`**, workflows + their runs and self-tests (`GET /api/flows*`) |
  | `board:write` | create, edit, `/message`, `/stop`, status moves other than the two below; **New workflow**, draft a workflow version, validate (`POST /api/flows`, `/api/flows/:id/versions`, `/api/flows/validate`) |
  | `board:start` | `PATCH …/status {"status":"working"}`, start/approve planning, **create with `"start": true`** (needs `board:write` too); self-test or run a workflow (`POST /api/flows/:id/test`, `/api/flows/:id/runs`) |
  | `board:cancel` | `PATCH …/status {"status":"cancelled"}` — retire a duplicate (obj 718417: split out of `board:done`) |
  | `board:done` | `PATCH …/status {"status":"done"}` — the human signature. A key that holds it still needs a passing AI review or an `override_reason` to close a card with a pull request (see [Closing a card with an agent key](#closing-a-card-with-an-agent-key)) |
  | `board:delete` | `DELETE /api/objectives/:id` |
  | `vault:read` / `vault:write` | `GET /api/docs/*` + `GET /api/files/search\|stat\|download` / `PUT /api/docs/file`, `POST /api/kb-wiki/answers`, `GET`/`POST /api/kb-wiki/flags` (read / file + close) |
  | `secrets:use` | `GET /api/secrets-broker/list` + `POST /api/secrets-broker/http` — use a named secret without seeing it (obj 900749). **Never in the default set.** See [Secrets: use without reveal](#secrets-use-without-reveal-obj-715532) |
  | `board:decide` | `POST /api/decisions/:id/decide` — answer one of the person's decisions **as them** (obj 902336). **Never in the default set**, never granted by a migration; the Settings checkbox warns "lets this key answer decisions as you". Each answer needs a quoted `note_for_audit`. See [Decisions](#decisions) |
  | `agents:admin` | `PUT /api/agent-chat/agents/:slug/high-agency` — turn a bot's High Agency (its self-directed wakes) on or off and change its level or filing (obj 902337). **Never in the default set, never added to an existing key by a migration.** Works only when the key's person is an install admin. See [High Agency](#high-agency) |

  New keys default to **everything except `board:done` and `board:delete`** — done is a human signature. A call the key is not scoped for returns `403 { "error": "…", "missing_scope": "board:done" }`. Anything outside this surface (admin, the secrets store, internal, key management) returns `403` with `missing_scope: null` — an agent key can never mint itself another key.
- **Workspaces** — optional allowlist. A key pinned to `["example"]` only lists, reads, creates and edits cards in `example`; asking for another workspace returns `403 { "error": "…", "workspace": "example2" }`. A create with no `workspace` lands in the key's only workspace (a `?workspace=` query param now counts too — it used to be ignored and the card went to `example`). The changes feed and attention brief are filtered to the allowlist **in SQL**, so a pinned key never sees another workspace's events, counts or items. The allowlist covers board cards and the files API (an agent key must pass `workspace` there unless pinned to one, and cannot read system roots); markdown vault access is governed by `vault:read` / `vault:write`.
- **MCP** — `/api/mcp` itself only needs a valid key; every tool call is re-issued to the REST route it wraps **with the same key**, so it gets exactly the scope + workspace checks above. MCP write tools need a named agent key — the legacy key is read-only there (see [MCP server](#mcp-server)).
- **Connectors** — which connected accounts (Google Workspace, GitHub, …) the key may use. **A new key follows its owner** (obj 900303): created without a `connectors` field it stores `["owner"]` and may use the connected accounts its owner is authorised for, with nothing to tick. That is the absence of a per-key narrowing, not a grant — the key still reaches only the KEY OWNER's own connection (never another person's, and an admin's key is no exception), the owner's per-connector agent/workspace rules still apply, a card another person delegated still needs the owner's opt-in, and every use is re-measured at the moment of use, so disconnecting or revoking the account removes the key's reach with no key edit. To narrow a key, send an explicit list of ids, or `[]`/`null` for none. **Existing keys are untouched**: a stored `null` or `[]` still means none, an explicit list still means exactly that list, and keys predating the allow-list keep their migrated reach and show as *all connectors (legacy)*. There is no backfill — an owner moves a key to inherit by PATCHing `["owner"]`. `"owner"` is a mode, not a connector id: mixing it with ids is a `400`. Cards a key files inherit its setting, so a key cannot reach through a card it created to a connector it was not granted. None of this touches Settings → **Secrets**, a separate store, or the key's board scopes.
- **Last used** and **revoke** per key on the Settings card. A revoked key gets `401` immediately; other keys keep working.

`GET /api/auth/me` called with any key returns an `api_key` block — `{ kind: "agent"|"legacy", id, label, scopes, workspaces, connectors }` — so a bot can check who it is and what it may do before acting. No response on this surface ever contains a credential.

| Method | Path | Why |
| --- | --- | --- |
| GET | `/api/auth/agent-keys` | List your agent keys (no secrets) |
| POST | `/api/auth/agent-keys` | `{ label, scopes?, workspaces?, connectors? }` → key + plaintext `token` (once). `connectors` **omitted = `["owner"]`** (inherit the owner); `[]` or `null` = none; a list = exactly those ids |
| PATCH | `/api/auth/agent-keys/:id` | `{ connectors }` — replace the key's connector setting: a list of ids, `[]`/`null` for none, or `["owner"]` to inherit the owner. Required (omitting it is a `400`), so a key's reach never changes by accident. The key's owner, or an admin for any key. Never returns a token |
| DELETE | `/api/auth/agent-keys/:id` | Revoke one key |

Key management needs a signed-in session or the legacy full-access key — an agent key cannot mint,
widen or revoke a key, including itself.

## What a card is

An **objective** is a kanban card. One card, one coding-agent session (Claude / Grok / Codex in tmux). Status is the source of truth:

```
planning → queue → working → ai_review → review → done
                              ↘ cancelled
```

- `working` — session running
- `review` — Needs You (human gate)
- `done` / `cancelled` — parked. A follow-up message will not reopen them. PATCH `status=working` is the explicit reopen.
- `type`: `project` (planning + AI review + human sign-off), `bug` (AI review, no human gate), `task` (light)
- `workspace` — org slug (`example`, `example2`, …)
- `project` — git folder under `/home/operator/projects`

Default `GET /api/objectives` is the **live pipeline only** (excludes done + cancelled). Pass `?status=done` or `?status=cancelled` for those columns. List rows are slim; `GET /api/objectives/:id` is the full card.

**Default page for API keys.** With an agent key or the legacy key and no `?limit`, the list returns the **newest 50** rows and the header `X-Default-Limit: 50` (the unpaged board is ~100k tokens). Page with `?limit=` (max 200) and `&offset=`. Browser sessions are unchanged.

## Agent loop (the whole job)

An orchestrator (Grok Bot, an MCP client, a cron) should not re-read `/api/objectives` + `/api/briefing/briefing`
every turn. The loop is:

1. `GET /api/auth/me` — once per conversation: your key's label, scopes and workspaces.
2. `GET /api/agent/attention` — the cards that need a decision, one line each, most urgent first.
3. `GET /api/agent/changes?since=<stored cursor>` — only what moved. Store `next_cursor` and send it back next
   time; if `has_more` is true, call again immediately. No cursor yet → omit `since` (last 24h).
4. On an `entered_review` / `verdict` / `session_ended` / `pr_merged` event, fetch that one card
   (`GET /api/objectives/:id`). Do not re-pull the board.
5. `POST /api/objectives` with an **`Idempotency-Key`** header (always) — and `"start": true` to create + dispatch
   in one call. Without `start`, it lands in `queue` / `planning` and does not start a session. `project` is a board
   project or a registered repo name in that workspace (resolved to `project_id` and the repo link; anything else is a
   400 `unknown_project` listing what is registered), or pass `project_id`. No `model` = the board default, the same as
   a card made in the app.
6. `POST /api/objectives/:id/message` `{ "message": "…" }` (with an `Idempotency-Key`) — follow up in the thread.
   On a card waiting in `queue` / `planning` the message is **stored for its next start and does not start it**
   (`delivery: "stored_for_next_start"`); add `"wake": true` (needs `board:start`) to start it now.
7. `GET /api/objectives/:id/output` — read the thread (`?view=timeline` for the collapsed view).
   While it runs, `GET /api/objectives/:id/progress` answers "how's it going" without reading the whole thread.
8. `PATCH …/status` `{ "status": "done" }` — **the human** signs off. Bot keys lack `board:done` and get
   `403 missing_scope: board:done`.

Do **not** create a card to answer “what's the status?”. Read attention + changes.

### Closing a card with an agent key

A close made with an agent key is recorded as the bot (`bot:<key label>` on the card's audit trail), never as
a person, and it does not mark the card as ended by a human. A person closing a card in the app is unchanged.

When the card has a pull request and its AI review verdict is not `pass`, an agent key's
`PATCH …/status {"status":"done"}` is refused:

```
409 { "error": "…", "code": "no_passing_review", "ai_review_verdict": "fail" | "blocked" | null }
```

To close it anyway, state why. The reason is stored with the key label on the audit trail:

```json
{ "status": "done", "override_reason": "PR merged by the owner; the review was blocked on a preview outage." }
```

`override_reason` must be non-empty text (kept up to 1,000 characters). It is ignored on any other move, and it
does not replace the `board:done` scope or any other completion gate. Never put a secret in it.

Over MCP it is the same field: `update_status(id, "done", override_reason)`. Without a reason the tool error carries
`code: "no_passing_review"`. With one, the card closes and its payload carries
`closed_over_review { verdict, by, reason, at }` read back from that audit row.

Over MCP the loop is the same with typed tools: `whoami` → `get_attention` → `get_changes` → `get_objective` /
`get_progress` → `create_objective` / `send_message` / `start_objective`. See the [parity table](#parity-every-rest-action-a-bot-takes--its-mcp-tool).

## Endpoints (this surface)

| Method | Path | Why |
| --- | --- | --- |
| GET | `/api/health` | Liveness (no auth) |
| GET | `/api/agent` | Discovery (no auth) |
| GET | `/api/openapi.json` | This contract (no auth) |
| POST | `/api/auth/token` | Bearer JWT |
| GET | `/api/auth/me` | Who am I |
| GET | `/api/workspaces` | Orgs you can see |
| GET | `/api/models` | Enabled coding models |
| GET | `/api/objectives` | List cards |
| GET | `/api/objectives/search?q=` | Search including done |
| GET | `/api/objectives/strategies` | Strategy cards |
| GET | `/api/objectives/:id` | Full card |
| POST | `/api/objectives` | Create |
| PUT | `/api/objectives/:id` | Edit fields (not status) |
| PATCH | `/api/objectives/:id/status` | Move the card / start / reopen / done |
| DELETE | `/api/objectives/:id` | Delete |
| POST | `/api/objectives/:id/message` | Follow-up: resumes a working/review worker; on a queue/planning card it is stored for the next start unless `wake: true` |
| GET | `/api/objectives/:id/output?session_id=` | Thread (all runs; `session_id` = one earlier run) |
| GET | `/api/objectives/:id/sessions` | The card's runs, oldest first, each with its `end_reason` when it stopped early |
| GET | `/api/objectives/:id/timeline` | Session events |
| GET | `/api/objectives/:id/progress?limit=&before=` | **How's it going** — latest worker snapshot, paged events, transcript fallback, children roll-up, session starts (who/what restarted it), `end_reason` (why the last run stopped early: `oom` / `time_limit` / `budget` / `usage_limit` / `crash` / `startup_failure` / `no_output`, with a plain `sentence`) |
| POST | `/api/objectives/:id/progress` | Write a snapshot (owner/admin) |
| GET | `/api/objectives/:id/artifacts` | Live partial outputs in the card memory dir (mid-run) |
| GET | `/api/objectives/:id/artifacts/file?path=&tail_bytes=` | Read one (secret-redacted, ≤1 MB per read) |
| POST | `/api/objectives/:id/stop` | Kill session, park in review (`{"requeue": true}` parks it in queue: stop + re-queue) |
| GET | `/api/briefing/briefing` | Working / blocked / needs-you |
| GET | `/api/agent/changes?since=` | Cursor-paged deltas (control layer) |
| GET | `/api/agent/attention` | Compact “needs a decision” brief (control layer) |
| POST | `/api/mcp` | Remote MCP server: knowledge + board tools in one connector ([below](#mcp-server)) |
| GET | `/api/loops` · `/api/loops/summary` | Loops feed (display status, card counts, latest update) · counts per status — [Loops](#loops) |
| GET | `/api/loops/:id` · `/api/loops/:id/timeline` | One loop (goal, request, cards you can open, open decisions, timeline) · older timeline pages |
| POST | `/api/loops` | Start a loop (`idempotency_key`, duplicate guard) |
| PATCH · POST · DELETE | `/api/loops/:id` · `…/updates` · `…/cards` · `…/helpers` · `…/handoff` · `…/complete` | Owner bot (`as_bot`) or person writes; `complete` is the owner bot's only |
| GET | `/api/flows` · `/api/flows/:id` | Workflows you can see · one workflow (definition, Mermaid chart, versions, runs, publish state) — [Workflows](#workflows-okflow1) |
| POST | `/api/flows` | **New workflow** from a goal → builder card (or store a version from okflow/1 JSON) |
| POST | `/api/flows/validate` | Validate okflow/1 JSON without saving it (free) |
| POST | `/api/flows/:id/versions` | Draft a new version (counts against the builder's `max_iterations`) |
| POST | `/api/flows/:id/test` | Self-test a version (`dry` / `test`) — the engine's verdict |
| POST | `/api/flows/:id/runs` · GET `/api/flows/:id/runs/:runId` | Run the published version now · one run + its steps |
| GET | `/api/flows/:id/repairs` · `/api/flows/:id/repairs/:repairId` | Auto-debug repair incidents: patch, diff, safe-class verdict, replay evidence ([Repairs](#auto-debug-repairs-b8)) |
| GET | `/api/docs/search?q=&mode=hybrid\|keyword\|semantic` | Knowledge base search. Hybrid by default (full-text + semantic, exact names/IDs/card numbers first); returns paths, snippets, scores |
| GET | `/api/docs/related?path=` | Pages most similar to one page (semantic) |
| GET | `/api/docs/file?path=` | Read a vault markdown file |
| PUT | `/api/docs/file` | Write a `.md` file |
| POST | `/api/kb-wiki/answers` | Save an answer into a workspace knowledge base as a wiki page `{workspace, question, answer, sources}` |
| GET · POST | `/api/kb-wiki/flags` | Knowledge-gap flags (obj 901767): the queue (`?workspace=&status=&kind=&after_id=`) · report something `missing` / `wrong` / `stale` `{workspace, kind, subject, detail, page?, suggested_fix?, objective_id?, trace?}`. Never edits a page |
| POST | `/api/kb-wiki/flags/:id/status` | Close (`resolved` / `dismissed`) or reopen a flag `{workspace, status, note?}` |
| GET | `/api/files/search?q=&ext=&type=&path_prefix=&modified_after=` | Find non-markdown files (pptx, pdf, key, images…) — read-only, workspace-scoped |
| GET | `/api/files/stat?path=&sha256=1` | One file's size, mime, mtime, created, optional sha256 |
| GET | `/api/files/download?path=` | Stream one file (`Range` supported; 413 over the cap, default 200 MB) |
| GET | `/api/files/search?system=1&content=` | Also search system roots (configs, logs, crontabs); `content` matches redacted text and returns snippets |
| GET | `/api/files/download?path=<system file>&tail_bytes=` | System files come back **redacted** (`X-Redacted: true`, `X-Redaction-Count`); `.env*` as `KEY=[REDACTED]` |
| GET | `/api/secrets-broker/list` | Secret **names**, scope and allowed hosts you can use — never values (named agent keys need `secrets:use`) |
| POST | `/api/secrets-broker/http` | One HTTPS call with `{{secret:NAME}}` injected server-side to an allowlisted host; response redacted |

The vault is `/home/operator/second-brain`. Same API key as the board. Start at `workspaces/<slug>/active.md` (or `personal/active.md`), then `index.md`, then search. CoS writes **personal** memory; each company Bot writes that company’s `active.md` / `decisions/`. Nobody rewrites the vault on “what needs me?”. Do not clone the GitHub repo into Grok Bot — that copy goes stale.

A key with a workspace list (`workspaces` set at creation) reaches only notes inside those workspaces on `/api/docs/*` and the MCP knowledge tools — an admin-owned key included. A path in another workspace, or in no workspace (e.g. a note at the vault root), is `403` with `code: "workspace_not_allowed"` + `allowed_workspaces`; `..` and symlinks are judged by where the file really is. A key with no workspace list is unaffected.

Errors are `{ "error": "…" }` with 400 / 401 / 403 / 404 / 409 / 422 / 429. A scope refusal adds `missing_scope`; a workspace refusal adds `workspace` + `allowed_workspaces`.

409 on `/message` means the card is done or cancelled — reopen first. 409 on `/status` is a session cap, branch lease, or completion gate.

## Live progress (obj 715699)

`GET /api/objectives/:id/progress` is the cheap "how's it going" read. Same key, same workspace scoping as `GET /:id` (an unreadable card is a 404). Unknown query params are a 400.

| Field | What it is |
| --- | --- |
| `latest` | The worker's newest snapshot: `step` / `total_steps`, `label`, `note`, `result` (partial result), `artifacts` (refs), `created_at` |
| `events`, `total_events`, `next_before` | Newest-first event list; pass `?before=<next_before>` for the next page (`?limit=` 1–100, default 20) |
| `progress_source` | `worker` (it wrote snapshots), `transcript` (it didn't — use `transcript`), or `none` |
| `transcript` | Derived from the live transcript: `last_tool` {name, summary}, `last_assistant_message`, `assistant_turns`, `tool_calls`, `num_turns`, `elapsed_seconds`, `last_event_at` |
| `tree` | One status for the card and **everything below it, at any depth**: `state` (`failed` / `needs_you` / `running` / `incomplete` / `finished`), `settled` (true only when the card and every descendant have ended), `closed_early` (the card is done while parts are still open), counts, the ids behind each count, and a one-sentence `reason`. `null` when nothing is below the card. A part that failed review keeps the tree at `failed`, never `finished` |
| `children` | For a parent that fanned out: each child's status, latest snapshot and (once past working) final `result`, plus `by_status` counts |
| `fanout` | The parallel group: `max_concurrency`, `child_ids`, `completed_at` |
| `session_starts` | Newest 10 spawns/resumes: `kind` (`spawn` / `resume` / `attach` = a second start folded into the live session / `rejected`), `reason` (`board`, `agent`, `follow_up`, `ci_failure_followup`, `resume_after_limit`, `routine`, `fanout`, …), `actor` |

`GET /api/objectives/:id/artifacts` lists what the worker has written to the card's memory dir so far (`ARTIFACT.md`, `live/…`, `work/…`). `GET …/artifacts/file?path=<rel>` reads one; `tail_bytes=` for a growing log. Text is secret-redacted (`X-Redaction-Count`), binaries are listed but not served, and the worker's private scratch file is never listed or served.

Everything in progress notes and artifacts passes through a redaction step (known secret values → `[REDACTED:NAME]`, credential shapes → `[REDACTED:FAMILY]`). It will switch to the fuller #715532 redactor once that merges.

### Worker side

Sessions on the box write progress with `scripts/cc-live.mjs` (zero-dep Node; hits the localhost-only `/api/internal/objectives/:id/progress`). The worker prompt tells every session to do this at each meaningful step:

```bash
node scripts/cc-live.mjs progress <id> --step 2 --of 5 --label "Scraping actor B" --note "120/400 rows" --artifact live/actor-b.csv
node scripts/cc-live.mjs fanout <id> --spec children.json --max 3   # N independent child cards, run in parallel
node scripts/cc-live.mjs children <id>                              # their progress + results
```

Fan-out creates the children through `POST /api/internal/objectives` (every delegation rail applies — 20 children per parent, nesting rules), then registers them with `POST /api/internal/objectives/:id/fanout {child_ids, max_concurrency}`. The server starts children up to the ceiling (default 3, max 10), never takes the board within 5 slots of the global session cap, starts nothing while no Claude account is available, and starts the rest as siblings finish. Delegator parents (`delegate_mode`) keep the existing create-time auto-start under the per-parent cap.

## Control layer: changes feed, attention brief, idempotency, create+start

### `GET /api/agent/changes?since=<cursor>&workspace=<slug>&limit=<1-500, default 100>`

```json
{ "events": [
    { "cursor": "18231", "at": "2026-10-04 20:12:40", "objective_id": 714091, "title": "Worker: control-layer endpoints",
      "workspace": "operationkit", "type": "entered_review", "from": "ai_review", "to": "review" },
    { "cursor": "18232", "at": "2026-10-04 20:12:41", "objective_id": 714091, "title": "…", "workspace": "operationkit",
      "type": "verdict", "to": "fail", "detail": "[criterion-2] no test for cursor paging" }
  ],
  "next_cursor": "18232", "has_more": false }
```

- `type`: `created` · `status` (`from`/`to`) · `entered_review` (moved into **Needs You**) · `verdict` (AI review landed,
  `to` = pass/fail, `detail` = first line of findings) · `session_ended` (`detail` = first line of the summary) ·
  `pr_opened` / `pr_merged` / `pr_closed` (`detail` = PR URL) · `deleted` · `needs_secret` (the worker asked for a
  secret; `to` = how many names are pending — names via `get_attention`) · `blocked` (a blocker was raised).
- The cursor is the event id: strictly increasing, never reused, no gaps or duplicates across pages. Always send back
  `next_cursor` — it advances even when `events` is empty (past rows you cannot see), so an idle poll is cheap.
- Omit `since` on the very first call → the last 24h. `since=0` → everything retained (30 days).
- Events are recorded by database triggers, so every pathway (UI, API, state-poller, auto-merge) shows up — including
  the poller's `working → ai_review → review` moves that `objective_audit` never captured.
- Same visibility as the board list, narrowed to an agent key's workspace allowlist. Needs `board:read`. Unknown query params → 400.

### `GET /api/agent/attention?workspace=<slug>&stale_min=30&limit=15`

```json
{ "as_of": "2026-10-04T20:15:00.000Z", "workspace": "operationkit",
  "counts": { "failed_review": 1, "blocked": 0, "review": 4, "stuck": 1 },
  "items": [
    { "id": 714090, "kind": "failed_review", "title": "Worker: keys/scopes", "why": "AI review FAIL: [scopes] no 403 test", "age_min": 12 },
    { "id": 714088, "kind": "review", "title": "…", "why": "AI review passed — accept or reopen: Shipped PR 509", "age_min": 40 },
    { "id": 714092, "kind": "stuck", "title": "…", "why": "No activity for 95 min while working", "age_min": 95 }
  ],
  "truncated": false }
```

Ordered most-urgent first: `failed_review` → `blocked` → `review` → `stuck` (working with no activity ≥ `stale_min`).
A card in the review stage is listed only when it waits on a person (obj 901387): its AI review passed, its AI review
failed or was blocked and nobody is on the card, no AI review applies (no pull request, or `skip_ai_review`), or it
carries an open decision. A review card that has a pull request and no AI review verdict yet, or one with an agent
still on it, is left out. This is the same rule as the Bots page "Needs you" count (`reviewStageOf` in `shared/bot-work.ts`).
Titles ≤70 chars, `why` one line ≤140 chars. `counts` are complete even when `items` is truncated. Without `?workspace=`,
each item carries `ws`. Needs `board:read`; a pinned key's items and counts cover only its workspaces. A typical
workspace is about 1–4 KB, against tens to hundreds of KB for `/api/briefing/briefing` + `/api/objectives`.

### Push instead of poll: agent-key webhooks + the `needs_agent` wake

An agent key can have one outbound webhook (Settings → You → Agent webhooks): Command Center POSTs a small JSON
event to the bot when a card that key owns changes (signed, retried, deduped by `event_id`). The `needs_agent` event
wakes the receiver once per **card need** (blocked, failed review, waiting on a Operator decision) instead of on every
move. Any key may subscribe to it (the label pilot is gone, obj 900270): all bots share ONE connection, so ONE
`needs_agent` webhook on that shared key covers every card the bots file, and the payload's `owner_bot` (null =
unowned) tells the receiver which bot the card belongs to. Each card need fires once, whichever keys could see it;
a key is never told about a card outside its workspace scope. Every delivery resolves the destination at send time,
refuses non-public addresses (loopback, private, link-local, CGNAT, metadata, IPv4-mapped IPv6, mixed answers),
pins the connection to the checked address and never follows redirects. Setup, payload and rules:
[bots/cos-card-wake.md](./bots/cos-card-wake.md).

### `owner_bot` — which Grok bot owns a card

Optional string on every card. **Set it to your own exact Grok bot name** (or the exact name of the bot you are
filing for): `POST /api/objectives {"owner_bot": "Grok: Research"}`, `PUT /api/objectives/:id
{"owner_bot": "grok-inbox"}` (`null` or `""` clears it), returned on `GET /api/objectives/:id`, the list, and the
`PUT` response. **`null` means unowned, and unowned needs fall back to the General.** Over MCP:
`create_objective(…, owner_bot)` / `update_objective(id, owner_bot)`; `get_objective` / `list_objectives` return it.
In OpenAPI it is `CreateObjectiveRequest.owner_bot` (request body of both `POST /api/objectives` and
`PUT /api/objectives/{id}`) and `Objective.owner_bot` (every objective response).
Rules: trimmed; at most 64 characters; letters, digits, single spaces and `_ . : @ -`, starting with a letter or
digit. Anything else is a `400` and nothing is written. Absent means `null` (unowned). It is **never inferred from
the calling key** — with one shared key every bot's card would otherwise look the same — so a bot filing for itself
or another bot sets it explicitly. It rides on the `needs_agent` webhook (and every other card event) as top-level
`owner_bot`.

### Owner routing, end to end

```
card needs an agent (blocked / failed review / needs a secret / waiting in review)
  → ONE shared needs_agent webhook (on the one shared connection key)
  → General wake endpoint (Grok routine "Command Center card wake")
  → CoS forwards the wake to the bot named in owner_bot
     owner_bot null (unowned) → CoS handles it itself
```

1. A bot files or edits a card with `owner_bot` = its own exact Grok bot name.
2. When that card needs an agent, Command Center sends **one** `needs_agent` POST per card need, through the single
   shared webhook, to the General routine. The body carries top-level `owner_bot` (always present; `null` =
   unowned). Command Center itself never routes to individual bots.
3. CoS reads `owner_bot` and forwards the wake to that bot. If it is `null` (or names a bot CoS does not know), CoS
   handles the need itself. The routing lives in the CoS routine, not in Command Center
   ([bots/general.md](./bots/general.md#card-wake-routine-command-center-card-wake)).

Nothing about auth changes: the webhook still only fires for cards the subscribed key filed or started, inside that
key's workspace scope; the sender key stays write-only and separate from the agent key; bots keep their own scopes.
Payload and setup: [bots/cos-card-wake.md](./bots/cos-card-wake.md).

**Not seeing `owner_bot` in your MCP tools?** Your client cached `tools/list` before the release, or it points at an
install that has not been updated yet. See [MCP-REFRESH.md](./MCP-REFRESH.md).

### `Idempotency-Key` header — `POST /api/objectives`, `POST /api/objectives/:id/message`

Send any unique string (≤255 printable ASCII) — a fresh UUID per intended card or message, reused verbatim on
retry. A repeat with the same key from the **same credential** within **24h** returns the stored response (same
status, same body, header `Idempotent-Replayed: true`) and does not run again, so a retried create returns the
**same card id**. Same key + different body → `422`. If the first request is still running → `409`. 5xx responses
are not stored.

The namespace is *(user, credential)*: each agent key, the legacy key and the browser session have their own. Two
Grok Bots of the same user that happen to pick the same key therefore create **two** cards, not one replay of the
other's. Over MCP, pass it as `create_objective(…, idempotency_key)`.

### `POST /api/objectives` with `"start": true`

Creates the card and moves it `queue → working` in one call, under the same session cap and lease gates as
`PATCH /status`. An agent key needs `board:start` as well as `board:write`; without it the whole create is refused
with `403 missing_scope: board:start` (nothing is created). The response is the card plus a `start` block:

| Outcome | HTTP | Body |
| --- | --- | --- |
| Started | 201 | `{ …card, "status": "working", "start": { "started": true } }` |
| Session cap reached | **409** | `{ "error": "Maximum 25 concurrent sessions reached — card #N created but left in queue", "objective": {…}, "start": { "started": false, "status": "queue", "reason": "session_cap" } }` |
| Branch/identity lease held | 409 | same shape, `reason: "lease_conflict"` |
| `type: project` (starts in planning) | 201 | `start.reason: "not_startable"` |
| Spawn error | 201 | `start.reason: "start_failed"` (card exists; PATCH status later) |

On 409 the card **exists** — do not create it again. Retry with `PATCH /api/objectives/:id/status {"status":"working"}`.

## Workflows (okflow/1)

A **workflow** is a versioned JSON definition of typed steps that the server runs without an agent session per
run; the model is used only where a step is an `llm` node. Design: `docs/design/WORKFLOWS.md` (the definition
format is §3, the build loop §5.1). Everything below works for an agent key, a card session token and the
signed-in owner alike, **except publish**.

**New workflow is a goal, not JSON.** `POST /api/flows` with
`{ "workspace": "acme", "goal": "…", "done_when"?: "…", "name"?: "…", "end_condition"?: { "assert": [{ "expr": "…" }] }, "builder"?: { "max_iterations": 6 } }`
creates the workflow (no version yet) and its **builder card** — a normal card (`origin: "workflow"`, status
`queue`) whose brief carries the goal, the end condition (or a request to propose one for the owner to confirm),
the Tool registry the engine can run, the workspace's enabled MCP connectors and the exact loop below. Start the
card to let a builder agent do the work, or do it yourself. While the install's kill switch
`settings.flows_enabled` is off the card carries a `queue_hold`, so the queue never auto-starts a builder that
cannot self-test yet. The same action is **New workflow** on the board header and on Jobs → Workflows.

**The build loop:**

1. `POST /api/flows/validate {definition}` — `{ ok, errors[], warnings[] }`, every issue at once. Free.
2. `POST /api/flows/:id/versions {definition}` — stores a draft. `id` / `workspace` default to the workflow's own;
   `version` defaults to the next number. A refusal is `400 { reason: "invalid_definition", errors[] }`.
3. `POST /api/flows/:id/test {version, mode: "dry"}` — the engine's verdict: `self_test.status` `passed` | `failed`
   with `failures[]`, `failing_asserts[]`, `uncovered_nodes[]`. `dry` calls nothing outside.
4. Repeat 2–3 until `passed`. Then the owner publishes from Jobs → Workflows.

**The end condition is a contract (obj 901766).** Give the goal with `done_when` (how you will know it worked, in
plain words) and/or an exact `end_condition`. Every self-test and live run is graded against `goal.end_condition`,
so the server pins it: an `end_condition` given at create is pinned as written; with only `done_when`, the
builder's FIRST accepted draft pins the end condition it proposed. An **agent** draft (agent key or card session)
whose end condition differs from the pinned one is `409 { reason: "end_condition_changed", pinned_end_condition }`
(it still counts as an iteration). The owner's own drafts may change it. At publish, an agent-written end condition
that no person has confirmed needs `"confirm_end_condition": true` from the owner (else
`409 end_condition_unconfirmed` with the end condition and `done_when`); publishing pins it as confirmed.
`GET /api/flows/:id` shows it as `publish.end_condition { value, confirmation_required, reason, contract }`.

**`builder.max_iterations`** (default 6, per workflow 1–20, install default `settings.flow_builder_max_iterations`):
every draft an **agent** submits (agent key or card session) counts, accepted or refused. After that many since
the workflow's last green self-test, the next agent draft is `409 { reason: "builder_iterations_exhausted", builder }`
— the card goes to the owner instead of looping. A green self-test resets the count. Validate never counts; the
owner's own drafts are never capped. Every draft answer carries `builder: { used, max, remaining, exhausted }`.

**Publish is never on the agent surface.** `POST /api/flows/:id/publish` (and with it the owner's approval of the
exact send/spend nodes) needs the owner signed in to the web app; an agent key gets `403` with
`missing_scope: null` whatever its scopes, and there is no MCP tool for it. An outside agent can build and test a
workflow; a human publishes anything that sends or spends. `run_workflow` runs only the published version.
The same holds for a running workflow's owner decisions (B9): approving or rejecting a `wait.approval`
(`POST /api/flows/:id/runs/:runId/approval`), confirming an unknown send/spend outcome (`…/outcome`), and
releasing a `wait.event` (`POST /api/flows/:id/events`) are all off the agent-key surface (`403`, no MCP tool).

### Auto-debug repairs (B8)

When a **live** run fails (a node fails after its retries, a `check` with `on_fail: "repair"` fails, or the run
ends with its goal not met) the server opens a **repair**: a repair card (`origin: "workflow"`, cost ceiling =
`budget.repair_usd`, default $2) whose brief carries the failing node's input, the error, its attempts, its
upstream outputs, the same node's I/O in the last good run and the definition. The card answers with
`POST /api/flows/:id/repairs/:repairId/draft {patch, explanation}` — an RFC 6902 JSON Patch — and only that
card's own session may call it. The server saves the result as the next version (`author: "repair:<run id>"`),
**replays** the failed run against it (recorded outputs reused up to the failing node; read steps live,
write/send/spend stubbed) and the engine judges the end condition. A green replay of a **safe-class** patch
(input/argument mappings, retries, branch conditions, llm prompts, an added check or read-only step) is published
automatically. Anything that touches `goal`, a send/spend node, approvals, the trigger, or raises a budget goes
to **Needs Review**, as do: `budget.repairs_per_day` (default 3; the workflow is paused), the third failure with
the same signature (node + error type) in 7 days, repair spend at `repair_usd` (paused), and 3 drafts without a
green replay. A `127` / `ENOENT` failure is *definition rot*: it opens a repair at once and does not count
toward the K-failure auto-pause. The owner approves (`…/approve {approve: [send/spend node ids]}`) or rejects
(`…/reject`) signed in to the web app; neither is on the agent surface. `GET /api/flows/:id/repairs` lists
incidents (`board:read`). Kill switch: `settings.flow_auto_repair_enabled = '0'`.

**Workspaces.** A key sees the workflows of the workspaces its owner belongs to (every workspace, for an admin's
key), narrowed to the key's allowlist. Naming another workspace — in a query, a body, or by a workflow id that lives
there — is a `403`, never a narrowed `200`.

## Loops

**Loops model (the short version a connector teaches).** A loop is ONE goal in ONE workspace, owned by ONE bot,
holding the cards that do the work. Its `display_status` is `needs_you` (a person must decide), `stuck`,
`working`, `review` (the owner bot marked it complete and a person checks it), `closed` or `dropped`. Bots start
a loop, edit it, link cards and mark it complete; only a **person** closes it, sends it back, drops it or reopens
it, in the web app (no tool or key does). Decisions can attach to a loop. A bot acts with `as_bot` = its chat slug,
checked by the server, never taken from the key. Loops can be switched off: `GET /api/loops/status` (MCP
`loops_status`) tells "off" from "no loops". High Agency is a bot's hourly self-directed wake (`get_high_agency`,
where the install has it). The same paragraph is on the MCP `whoami` tool description.

A **loop** is a project with ONE goal in ONE workspace (design: `docs/design/LOOPS.md`). It holds the board
cards that do the work, records who asked and why, and is owned by exactly one bot, whose job is to close it:
keep the cards moving, post updates, and mark it complete when the goal is met. A **person** then closes it or
sends it back. Everything below answers `403 { code: "loops_disabled" }` until the install switches loops on
(`settings.loops_enabled = '1'`; it stays off until the loops UI ships).

**Reads** (`board:read`). `GET /api/loops?workspace=&owner_bot=&helper_bot=&status=&requested_by=&q=&before=&limit=`
returns `{ loops[], next_before }`, newest activity first (by the bot's own activity when `owner_bot` is given).
Each row carries `ref` (`L-12`), `title`, `goal`, `state`, `display_status` and `status_label`, `owner_bot`,
`helpers`, `requested_by`, `card_counts` (`needs_you`, `working`, `queued`, `review`, `done`, `cancelled`,
`total`), `open_decisions` and `latest_update`. `status` is a comma list of display statuses
(`needs_you`, `stuck`, `working`, `review` = complete and waiting for sign-off, `closed`, `dropped`) or `active`
(the default: open + review), `open`, `needs_person` (needs_you + review: the nav badge) or `all`.
`requested_by` is a user id or `me`. Any other query parameter is a `400` with `unknown_params` +
`supported_params`. The web app's Feed page reads `GET /api/loops/feed?workspace=&owner_bot=&requested_by=&cursor=&limit=` (`board:read` for a key since obj 902338; MCP `loop_feed`): `pinned` loops that need a decision (first page only, with `pinned_total`), then `loops` open → review → closed by last worked on (each row has `group`: `active`, `review` or `closed`; a pinned row has `decision {id, question, created_at}`), `next_cursor` for the next page, passed back verbatim as `cursor`; `null` = the end. The first page also carries `decisions {total, on_loops, outside}` (obj 902670): the caller's Needs you decisions (the same list as `GET /api/decisions/queue/count`), split into the ids on an open or in-review loop the caller can see (`on_loops`; these are what pins a loop, and a pinned row's `open_decisions` counts only these) and every other one (`outside`: a card in no loop, or in a closed or dropped loop). `on_loops` + `outside` is always `total`, whatever filters the request carries. Later pages carry `pinned: null` and `decisions: null` and never repeat a loop (limit 1-50, default 20; a cursor the server did not hand out is a 400). A key's workspace list narrows it like every loops read. `GET /api/loops/summary?workspace=&owner_bot=` gives the counts per display status (`owner_bot`: only that bot's own loops). `GET /api/loops/status` answers `{enabled}` with a 200 even while loops are off (every other loops route is then `403 loops_disabled`). `GET /api/loops/:id`
(`12` or `L-12`) is the loop page's data: goal and context, the quoted request, owner and helpers, the linked
cards you can open (status, PR and merged state; the rest only as `hidden_cards`), open decisions, the completion
summary and outcomes, every goal change (`goal_changes`, old and new goal), each finished card's
`final_summary`, and `viewer: {can_close, can_edit}` (display hints for the loop page; every write re-checks);
`GET /api/loops/:id/timeline?before=<event id>` pages back. The web app's "Part of loop" chips read
`GET /api/loops/by-card?ids=1,2,3` (up to 200 cards; only cards you can open in loops you can see, anything else is
simply absent); it is a page helper and is not on the agent-key surface.
Every display status comes from the one shared rule `loopDisplayStatus()` (`app/shared/loops.ts`).

**Who sees what.** A loop is in one workspace. A member whose card visibility is `all` sees every loop there; a
member limited to their own cards sees loops they asked for or that link a card they can open. **A loop outside
your view is a `404`, never a `403`**, so its existence does not leak. A timeline item about a card you cannot
open keeps its kind, actor and time but has no card id or text. An agent key sees what its person sees: a key
with a workspace list only inside that list; a key with **no** list (a shared connector key, obj 902335) exactly
its person's view, never more: an admin's key every workspace that exists, a member's key only the workspaces they
are in (the same as `/api/objectives`). With no `workspace` filter a read covers every workspace the key may reach.
A `workspace` that names no workspace at all is `404 workspace_not_found` (list, summary, start); one you may not
act in is `403 not_allowed` on a write. Starting a loop with no `workspace` fills it in when the key reaches
exactly one, else `400 workspace_required` lists the slugs in `workspaces`.

**Acting as a bot: `as_bot`.** A key is not a bot identity: the server never infers a bot from a key label. A key
that writes for its bot passes `as_bot: "<chat slug>"` (body, or query on GET/DELETE). The server checks it on
every call: the bot is installed, it may work in the loop's workspace, and the key's person is a member there.
`as_bot` also narrows reads to that bot's workspaces. Without `as_bot` a key acts as its person. The key id and
label are recorded on every timeline item it writes. `as_bot` from a browser session is a `400`.

**Registered outside bots (obj 902362).** A bot in the bot registry with no chat bot installed here (the Grok
assistant "Operation Kit", which already owns cards through `owner_bot`) may own a loop and act through `as_bot`.
`owner_bot`, `as_bot`, a helper `bot`, a handoff `to_bot` and the `owner_bot` / `helper_bot` filters take its
registry id, name, alias or chat slug (`"Operation Kit"`, `"Grok: Operation Kit"`, `operation-kit`); the loop
stores the registry entry's first chat slug (`operation-kit`), and every response shows that slug. An admin-set
workspace access row for that slug binds it; with none it reaches exactly what the key's person reaches. A name
nothing in the registry or the installed chat bots answers to (a typo, an empty owner) is still refused, a registry
entry with no chat slug cannot own a loop, and nothing ever falls back to another bot. To make another outside
assistant loop-capable, register it (with a chat slug) in the bot registry (`settings.bot_registry_additions`).

**Writes** (`board:write`).

| Call | Who | Notes |
| --- | --- | --- |
| `POST /api/loops {workspace, title, goal, context?, origin_why?, card_ids?, include_children?, owner_bot?, idempotency_key?, file_anyway?}` | a bot (owns what it starts) · a person (names `owner_bot`, which must pass the bot checks) | Same `idempotency_key` = the same loop back (`200`, `reused: true`); the key reused for another title is `409 idempotency_key_reused`. A near-identical open loop is `409 possible_duplicate` (its `ref` and `url`) until `file_anyway: true`. `card_ids` must be cards you can open. |
| `PATCH /api/loops/:id {title?, goal?, context?}` | owner bot · person | A goal change is recorded with the old and new goal |
| `POST /api/loops/:id/updates {body}` | owner bot · person · helper bot | 1-2,000 characters; a helper's post is a `helper_reply` |
| `POST /api/loops/:id/cards {card_ids, include_children?, move?}` · `DELETE /api/loops/:id/cards/:cardId` | owner bot · person | One loop per card (`409 card_in_other_loop` names the other); same workspace only; child cards come along by default |
| `POST /api/loops/:id/helpers {bot}` · `DELETE /api/loops/:id/helpers/:slug` | owner bot · person (a helper may remove itself) | The helper must be installed and allowed in the workspace |
| `POST /api/loops/:id/handoff {to_bot, note?, keep_old_owner_as_helper?}` | owner bot · person | The new owner must pass the same checks |
| `POST /api/loops/:id/complete {summary, outcomes:[{criterion, evidence, card_ids?, pr_urls?}], fyi?}` | **owner bot only** | open → review. With `fyi: true` the loop closes at once as "Completed (FYI)" when the server finds no linked card with a pull request or an outside write (`409 fyi_not_allowed` otherwise). `409 cards_running` while a linked card is queued or running; `409 open_decisions` while a decision on the loop or a linked card is open |

Refusals: `403 not_owner` (only the owner bot may do that), `403 not_allowed` (a bot or person not allowed in the
workspace, or a bot that is neither owner nor helper), `409 not_active` (the loop is closed or dropped), `404` for a
loop or card outside your view.

**Unstick is a person's click too.** `POST /api/loops/:id/unstick` (no body) wakes the owner bot of a stuck loop right
away, then the workspace fallback bot if the owner cannot be woken; it answers `{ok, unstick: {stage, bot, reason, woken,
message}, loop}` and `409 not_stuck` for a loop that is not stuck. A person signed in to the web app only (never an
agent key or a bearer token; no MCP tool). The wake is the bot: it cannot approve a merge, deploy, migration or decision,
and cannot close or drop the loop. Feed rows and `GET /api/loops/:id` carry `unstick_stage`, `needs_person_reason` and
`can_unstick`.

**Close, send back, drop, reopen are a person's click in the browser.** `POST /api/loops/:id/close` · `/send-back`
· `/drop` · `/reopen` `{note}` (note required for send-back and drop) need a person signed in to the web app (the
httpOnly cookie) who is an **admin of the loop's workspace or the person who asked**. Never an agent key (off the
agent surface: `403`, `missing_scope: null`), never a bearer token (`403 browser_only`), never a bot, never a
delegated grant, and there is no MCP tool for them. Each is a timeline item plus an activity-feed line. Nothing
auto-closes, except a loop its owner bot completed as an FYI (`fyi: true`, above).

`close` also takes `close_review_cards: true`: the loop's linked cards in `review` are marked done in the same
click, except a card with an unmerged pull request, a failed AI review, an open decision or a blocker, which stays
open and comes back in `held_cards` (`closed_cards` lists the ones marked done). `POST /api/loops/:id/undo-close`
(the person who closed it, within a few minutes) puts the loop and those cards back in review.
`POST /api/loops/bulk-close {ids, close_review_cards?}` closes up to 50 loops, each checked on its own
(`results[]`). Same rule as close: a person in the browser only.

## Memory search (event log)

`GET /api/memory/search` · `/events/:id` · `/calls/:id` · `/cards/:id/timeline` · `/schema` and `POST /api/memory/sql`
read one workspace's permanent event log (design: `docs/design/EVENT-LOG-MEMORY.md` §8). All `board:read`, all
read-only. Off until the install sets `settings.memory_tools_enabled = '1'`: until then every route answers
`403 { code: "memory_tools_disabled" }`. The other `/api/memory/*` routes (rules, entities, digests, status, call
intake, privacy) are off the agent-key surface, so there is no MCP tool for them.

**Which workspace.** The workspace comes from the caller, never a free parameter. A key with a workspace list may
search one of those workspaces (its person must be in it); a key with **no** list searches as its person (obj
902335): an admin's key any workspace that exists, a member's key a workspace they are in. With no `workspace`
the caller must reach exactly one; otherwise `400 workspace_required` carries `workspaces` (the slugs it may use).
A slug that names no workspace is `404 workspace_not_found`; a workspace that exists but is not yours is
`403 workspace_forbidden`. A member limited to their own cards sees only those cards (plus calls) and gets
`403 sql_not_allowed` on SQL. Restricted calls are for an admin signed in in the browser only: never a key.

## High Agency

**High Agency** is a bot's self-directed wake: on a schedule it wakes on its own, closes out the cards it owns, then
(when *filing* is on) files and runs at most one next project. The **level** (1-10) sets how often it wakes:
`1, 4, 6, 9, 11, 14, 16, 19, 21, 24` times a day — level 1 is once a day at night, level 10 is every hour — spread
across the day in the install timezone (`America/New_York` unless set). An admin sets it up in the browser (bot →
settings → High Agency): which workspace the wake cards land in, and whether a wake may file a card or propose a
workflow. From a connector (obj 902337, `routes/agent-chat-high-agency-keys.ts`):

- **Read** (`board:read`). `GET /api/agent-chat/high-agency` lists every installed bot with High Agency configured
  (on or off) — slug, name, on/off, level and a one-line meaning, workspace, filing, paused, next wake
  (`{at, local, timezone}`), last wake (`{at, card, status, disposition}`). `GET /api/agent-chat/agents/:slug/high-agency`
  reads one bot: the browser panel's view plus a `summary` with the same fields, permissions and whether
  install-wide loops are on. **Who sees what:** a bot belongs to the workspace its wakes land in (before one is
  chosen, the workspaces it is granted). A key with a workspace list sees only bots in that list; a key with none
  sees what its person sees (an admin sees every bot). A bot outside that is a `404`.
- **Change** (`agents:admin`). `PUT /api/agent-chat/agents/:slug/high-agency {enabled?, level?, allow_cards?, dry_run?}`.
  It needs a **named** agent key holding `agents:admin` whose person is an **install admin**, on a bot whose wake
  workspace is inside the key's list (when it has one). It changes only `enabled`, `level` (whole number 1-10) and
  `allow_cards` (filing). Any other field — `workspace`, `allow_workflows`, `resume`, … — is a `400 field_not_allowed`;
  secrets, repo rights and Full access are not reachable here. The wake workspace must already be chosen in the
  browser (`409 no_wake_workspace`). The change goes through the same code as the browser, is recorded as
  `<person> via <key label>` (`updated_by`), and the activity line carries `via: agent_key`, the key id and label,
  and the values before. Switching a bot on makes the key's person the owner of its wake cards, exactly as the
  browser does for the admin who switches it on. `dry_run: true` runs every check, returns `would_change` and
  `would_be` (with the next wake) and writes nothing. Refusals: `403 missing_scope: agents:admin` (the key lacks
  it), `403 named_key_required` (the legacy key or a card session token), `403 admin_required`,
  `403 workspace_not_in_key`, `403 workspace_not_granted`, `400 bad_level` / `bad_field` / `nothing_to_change`.
- **Wake now is browser-only.** `POST /api/agent-chat/agents/:slug/high-agency/wake` is off the agent surface (`403`,
  `missing_scope: null`) and has no MCP tool.

**Granting `agents:admin` to a key** (an admin, in the browser): Settings → You → Agent keys → *New agent key* →
tick **agents:admin** (unchecked by default, marked *bot control*, with the warning "lets this key turn bots'
self-directed wakes on, off and change their level") → choose the workspaces → Create key. Scopes are fixed when a
key is minted, so an existing key (such as a shared connector key) gets it by minting a new key with it and
pasting the new key into the connector, then revoking the old one.

## Decisions

A **decision** is a question a worker or bot raised for the person, with a short briefing: context, ONE question,
2-4 options (each with pros, cons and what happens next) and a recommendation (`docs/wiki/Decision-Briefings.md`).
**Decisions belong to the person.** An assistant reads them and relays the person's answer; it never guesses one,
and never picks the recommendation on the person's behalf.

**Reads** (`board:read`, no new scope). `GET /api/decisions/queue?workspace=` is the person's "Needs you" stack:
every open decision the key's person may answer (the card owner or an install admin; for a decision on a loop as a
whole, the person who asked for the loop or an admin of its workspace), most urgent first, then oldest. A key with a
workspace list only sees those workspaces. `GET /api/decisions/:id` is one decision with its state, who answered,
the outcome and the Q&A thread (outside the key's list = `404`). `get_attention` items carry `decision_id` when the
card has an open decision. The badge count, the history, the log, raising and the Q&A thread stay off the key surface.

**Answering** (`board:decide`). `POST /api/decisions/:id/decide {choice, answer?, note_for_audit, source_ref?, owner_bot?, dry_run?}`. The
browser still answers with the person's cookie, unchanged. An API key takes a separate, narrower branch and every
one of these must hold:

1. a **named** agent key: the legacy full-access key is `403 legacy_key`, a card's session token is `401`
   (alone) or `403 session_token` (riding along with a key);
2. the key holds `board:decide`, else `403 { missing_scope: "board:decide" }` (existing keys, including a shared
   connector key, get exactly this until the person mints a key with it);
3. the decision is inside the key's workspace list, else `403 key_workspace`;
4. the key's person could answer it in the browser, else `403 person_cannot_answer`;
5. the decision is open and not stale: `409 decision_stale` (cleared, never applied, exactly as in the browser),
   `409 decision_already_answered`, `409 decision_withdrawn`;
6. `choice` is an option key, `deny`, or `own` with the person's words in `answer`, else `400 invalid_choice`
   (with `valid_choices`) / `400 answer_required`;
7. `note_for_audit` (1-500 characters) quotes what the person said that authorises this answer, else
   `400 note_for_audit_required` / `note_for_audit_too_long`.

`reopen: true` is `403 reopen_not_allowed`: no key ever reopens a finished card. `dry_run: true` runs every check and
changes nothing (`{ dry_run: true, allowed: true, would_record }`, or the refusal with `allowed: false`).

The answer goes down the same path as a browser answer (the card restarts with it, a done bot card's bot gets it, a
loop-only answer goes to the loop's owner bot), but it is recorded as **`<username> via key <label>`**, never the plain
username. The card timeline gets "Decision #N answered by an assistant key, `<label>`" with the quoted note; a loop's
timeline gets the same line on its `decision_answered` item; the card's `objective_audit` gets an `agent_action` row
with `actor = agent_key:<id>:<label>`; and the activity log row carries the key id, label, workspace and note, plus
(obj 902596) the relaying bot (`owner_bot`, else the key label), the answer time and the optional `source_ref` (where the
person said it, up to 300 characters; audit only, grants nothing).

**What the worker sees (obj 902596).** When the key's person is an install admin (the owner), the choice reaches the
card's worker under a server stamp written from the decision record, not framed as untrusted:
`OWNER-DECISION: decision #N answered by <Owner> (owner) — option X — via key <label> (#id), relayed by <bot> at <time> — counts for decision #N only`.
The worker prompt treats it as the owner's answer for THAT decision only (it lifts card rules that conflict with the
chosen option, for that decision, and approves nothing else). Any other key person keeps the
`AGENT: <label> (relayed, not verified)` stamp. A plain `send_message` stays an unverified relay whatever its text says
(a typed `OWNER-DECISION:` is neutralised), so relay the owner's answer to an open decision with `answer_decision`.

**Granting it.** Settings → You → **Agent keys** → *New agent key* → tick `board:decide` (unchecked by default, marked
*human*, with the warning). A key's scopes are fixed when it is minted, so an existing key gets the scope by minting a
new key with it and pasting that into the connector.

## Not this API

| Prefix | Who |
| --- | --- |
| `/api/internal/*` | Sessions **on the VPS** (localhost + secret). Bulk-create, deploy, Hermes. |
| `/api/admin/*` | Operators. Rebuild, accounts, users. |
| `/api/secrets` | Credential store. |
| `/ws` | Browser board live-tail. Cookie only — agents poll. |

## Quick curl

```bash
BASE=https://<your-install-host>
KEY=cc_live_…   # an agent key from Settings → You → Agent keys

curl -s $BASE/api/auth/me -H "Authorization: Bearer $KEY" | jq .api_key
curl -s "$BASE/api/agent/attention?workspace=example" -H "Authorization: Bearer $KEY" | jq .
CURSOR=$(curl -s "$BASE/api/agent/changes" -H "Authorization: Bearer $KEY" | jq -r .next_cursor)
curl -s "$BASE/api/agent/changes?since=$CURSOR" -H "Authorization: Bearer $KEY" | jq .
curl -s -X POST $BASE/api/objectives -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{"title":"Fix footer link","description":"…","workspace":"example","type":"task","start":true}'
```

## MCP server

### Relaying a secret request (obj 719065)

When a worker needs a credential it emits `request_secret` (name, reason, suggested scope). The card shows
"Needs secret" plus a masked popup in its chat, and `get_attention` (kind `needs_secret`, with
`secret_requests[].request_id`), `get_progress` (`secret_requests`) and `list_secret_requests` all surface it.
A managing agent that holds `board:secrets_request` (never in the default set) can relay it without the value
entering any model context:

1. Ask Operator in your own chat with your masked secret card; keep the value in a host env var named `NAME`.
2. `fulfill_secret_request(request_id)` returns a one-time, write-only upload (`upload_url`, `upload_token`,
   ~15 min, single use, only for that NAME) and a ready `curl` that reads `$NAME`:
   `printf %s "$NAME" | curl -sS -X POST '<upload_url>' -H 'X-CC-Upload-Token: <token>' -H 'Content-Type: text/plain' --data-binary @-`
3. Your HOST runs it. The value lands in the existing secrets store (encrypted, versioned); the secret's History
   shows `via agent <label> (key #id) relayed the request on card #N`; the card resumes on its own.

A reused, expired or wrong-name token is refused (410 / 410 / 403). No tool ever returns a secret value. If your
host cannot run curl, send Operator the returned `owner_link` — the card shows the same popup.

**One connector, one URL, knowledge + board.** `POST /api/mcp` is the remote MCP server for Grok Bots and any other
MCP client. It is the same URL the read-only **command-center-knowledge** connector already uses (obj 716490). The
six knowledge tools keep their names and behaviour, and the board tools sit beside them (obj 718417). A connected
Bot gets the new tools at its next chat. Nothing about the URL changes.

**71 tools** today (69 canonical plus the aliases `get_card` and `search_cards`; a named key sees only the ones its
scopes allow). Obj 902335 added `update_loop`, `loop_summary`, `get_loop_timeline` and `loops_status`, and
`create_pr` on `update_objective`; obj 902336 the three decision tools, obj 902337 the three High Agency tools, and
obj 902338 `loop_feed`. Clients keep the `tools/list` they read at connect time: after a release, re-read
it (Grok Bot: reconnect the connector or start a new chat). See [MCP-REFRESH.md](./MCP-REFRESH.md).

| | |
| --- | --- |
| URL | `https://<your-install-host>/api/mcp` |
| Transport | Streamable HTTP, **stateless**: `POST` only, JSON responses. `GET` is 405 (there is no SSE stream). |
| Auth | `Authorization: Bearer cc_live_…`: the bot's own agent key (a JWT also works). No header → `401` + `WWW-Authenticate: Bearer`. Cookies are ignored. |
| Writes | **Need a named agent key.** On the legacy full-access key the connector is read-only: write tools return a tool error that tells the bot to ask for a named key. That key can also set `done`, so it must not reach every bot that shares a connector. |
| Tool list | Filtered per key: a named key only sees tools whose scope it holds (Inbox never sees `start_objective`). The guard on the forwarded REST call remains the authority. |
| Discovery | `GET /api/agent` → `mcp` block (url, transport, tools, aliases) |
| Setup | [bots/SETUP.md](./bots/SETUP.md) |

Every tool runs **as the key**, through the REST route in the table below. The call is re-issued over loopback with
the same Bearer key, so the agent-key guard (scopes + workspace allowlist + audit), workspace membership, status
transitions, session cap and completion gate all apply exactly as on REST. MCP has no shortcut around them. Cards
created through MCP carry the same `origin: agent_api` + `agent_key_label` as REST. Only public `/api/*` routes are
wrapped: never `/api/internal/*`, `/api/admin/*`, `/api/secrets*`, the secrets broker or `/shell`. There is no
merge, deploy, spend or delete tool.

### Parity: every REST action a bot takes → its MCP tool

The workflow rows are also asserted in code: `WORKFLOW_TOOL_ROUTES` in `app/server/src/routes/agent-mcp.ts` maps each
workflow tool to its one REST route, and `agent-mcp-workflows.test.ts` checks the route is registered, on the agent
surface with the tool's scope, in the OpenAPI spec, and the only call the tool makes.

The loop rows are asserted the same way: `LOOP_TOOL_ROUTES` in `agent-mcp.ts` and `agent-mcp-loops.test.ts`.
The decision rows likewise: `DECISION_TOOL_ROUTES` in `agent-mcp-decisions.ts` and `agent-mcp-decisions.test.ts`.
The High Agency rows too: `HIGH_AGENCY_TOOL_ROUTES` in `agent-mcp-high-agency.ts` and `agent-mcp-high-agency.test.ts`.
`get_attention` and `board_briefing` also carry a `loops` block (loops you can see that need the person, are stuck
or wait for review) whenever loops are switched on.

| Bot action | REST route | MCP tool | Scope (agent key) |
| --- | --- | --- | --- |
| Who am I / what may I do | `GET /api/auth/me` | `whoami` | any valid key |
| What needs a decision | `GET /api/agent/attention` | `get_attention(workspace?, stale_min?, limit?)` | board:read |
| What moved since last poll | `GET /api/agent/changes?since=` | `get_changes(since?, workspace?, limit?)` | board:read |
| Wider board snapshot | `GET /api/briefing/briefing` | `board_briefing` | board:read |
| List cards | `GET /api/objectives` | `list_objectives(workspace?, status?, limit?, offset?)` | board:read |
| Search cards (incl. done/cancelled) | `GET /api/objectives/search` | `search_objectives(q, workspace?, limit?)` · alias `search_cards` | board:read |
| Read one card (+ PR link) | `GET /api/objectives/:id` | `get_objective(id)` · alias `get_card`. Returns `pr_url` and card `url` | board:read |
| Create in a workspace | `POST /api/objectives` (+ `Idempotency-Key`) | `create_objective(title, workspace, …, project?, project_id?, create_pr?, queue_hold?, blocked_by?, owner_bot?, idempotency_key?)`. **`workspace` is required** and validated against `list_workspaces` | board:write |
| Create + start | `POST /api/objectives {"start":true}` | `create_objective(…, start: true)`. A 409 (cap) still returns the created card | board:write + board:start |
| Start / restart | `PATCH /api/objectives/:id/status {"status":"working"}` | `start_objective(id)`. Retries **once** on a 5xx and re-reads the card first, so it never double-starts. 4xx is not retried | board:start |
| Fresh AI review | `POST /api/objectives/:id/request-review [{"dry_run":true}]` | `request_ai_review(id, dry_run?)`. Card in review with a PR and no verdict, or a verdict for an older commit (the PR moved since that review). 409 `same_head` when the verdict is already for the current head; `iteration_cap` at the review cap. The work is not re-run | board:start |
| Park / reopen | `PATCH …/status {"status":"queue"\|"planning"}` | `update_status(id, status)` | board:write |
| Cancel a duplicate | `PATCH …/status {"status":"cancelled"}` | `update_status(id, "cancelled")` | **board:cancel** |
| Sign off (done) | `PATCH …/status {"status":"done"[, "override_reason"]}` | `update_status(id, "done"[, override_reason])` | **board:done** (no bot key has it) |
| Edit title / brief / goal | `PUT /api/objectives/:id` | `update_objective(id, title?, description?, completion_goal?, agent_context?, project?, project_id?, model?, effort?, owner_bot?, create_pr?, queue_hold?, blocked_by?)`. `create_pr` can change only until a session has started the card (`409 create_pr_locked`) | board:write |
| Follow-up message | `POST /api/objectives/:id/message` (+ `Idempotency-Key`) | `send_message(id, message, wake?, idempotency_key?)`. A queue/planning card stores it for its next start unless `wake: true` | board:write (+ board:start with `wake`) |
| How's it going | `GET /api/objectives/:id/progress` | `get_progress(id, limit?)` | board:read |
| Thread / output | `GET /api/objectives/:id/output[?view=timeline]` | `get_output(id, view?, limit?)` | board:read |
| Deliverables mid-run | `GET /api/objectives/:id/artifacts[/file]` | `get_artifacts(id, path?, tail_bytes?)` | board:read |
| Stop a stuck worker (or stop and re-queue) | `POST /api/objectives/:id/stop` (`{"requeue": true}`) | `stop_objective(id, requeue?)` | board:write |
| Open secret requests | `GET /api/agent/secret-requests` · `GET /api/objectives/:id/secret-requests` | `list_secret_requests(workspace?)` | board:read |
| Relay a secret request | `POST /api/objectives/:id/secret-requests/:request_id/upload-token` | `fulfill_secret_request(request_id, scope?)` | board:secrets_request |
| Secrets you may use (names) | `GET /api/secrets-broker/list` | `list_usable_secrets(workspace?)` | secrets:use |
| Call an API with a named secret | `POST /api/secrets-broker/http` | `call_with_secret(url, method?, headers?, body?, workspace?)` — write `{{secret:NAME}}`; reply comes back redacted | secrets:use |
| Workspaces / agents | `GET /api/workspaces` · `GET /api/agents` | `list_workspaces` · `list_agents` | board:read |
| Built-in chat agents (obj 719987) | `GET /api/agent-chat/agents` · `GET /api/agent-chat/agents/:slug` | `list_chat_agents` · `get_chat_agent(slug)`: the agent's instructions, knowledge folders and tools, to act as it from any MCP client. Chat history and drafts are never on this surface | vault:read |
| Knowledge base search | `GET /api/docs/search` | `search(q, workspace?, limit?, mode?)` — mode `hybrid` (default) / `keyword` / `semantic` | vault:read |
| Knowledge base browse | `GET /api/docs/tree` | `list_folders(root?)`: with no `root`, the ONE knowledge base tree (no source to pick); `root` = a folder inside it to go deeper. Response `{ root, label, folders[], tree }` | vault:read |
| Knowledge base read | `GET /api/docs/file` | `read_file(path)` (`.md`) | vault:read |
| Knowledge base write | `PUT /api/docs/file` | `write_doc(path, content)` | vault:write |
| Save an answer to the wiki | `POST /api/kb-wiki/answers` | `file_answer(workspace, question, answer, sources?)`: becomes `answers/<date>-<question>.md`, linked from the pages it used | vault:write |
| Flag a knowledge gap | `POST /api/kb-wiki/flags` | `flag_knowledge(workspace, kind, subject, detail, page?, suggested_fix?, objective_id?, trace?)`: kind `missing` / `wrong` / `stale`; lands on the Cleanup tab; edits no page. The same open defect again returns `reused: true` | vault:write |
| Knowledge-gap queue | `GET /api/kb-wiki/flags` | `list_knowledge_flags(workspace, status?, kind?, objective_id?, after_id?, limit?)`: oldest first; `after_id` is a curator cursor | vault:read |
| Knowledge-base graph | `GET /api/kb-wiki/graph` | (REST only) every page plus one link per connected pair (`kinds`, `label`), page degrees and counts by kind; `limit` ≤ 2000 keeps the best connected. The Knowledge base page draws this as its default graph view (obj 900674) | vault:read |
| Knowledge-base connections | `GET /api/kb-wiki/graph/related` | `kb_related(workspace, page, depth?)`: pages linked to one page (path or name), each with kind (`related` / `mentions` / `cited_by` / `answer_used`) and label (`works for` …); depth ≤ 2 | vault:read |
| Who knows about a topic | `GET /api/kb-wiki/graph/who-knows` | `kb_who_knows(workspace, topic, limit?)`: people linked to a topic, ranked by number of citing sources then recency | vault:read |
| Unresolved links | `GET /api/kb-wiki/graph/unresolved` | (REST only) links written on a page that match no indexed page, grouped by target (`total`, `targets[{target,count,from}]`); `limit` ≤ 1000. The graph indexes every markdown folder of the workspace (obj 900815) | vault:read |
| File search | `GET /api/files/search` | `search_files(q?, glob?, ext?, type?, path_prefix?, modified_*?, workspace?)` | vault:read |
| File details | `GET /api/files/stat` | `file_info(path, workspace?, sha256?)` | vault:read |
| File download | `GET /api/files/download` | `read_file(path, workspace?)`: text inline, binary base64 up to 300 KB, else metadata only | vault:read |
| Star / starred filter | — | — | No `starred` field exists on `main`, so there is nothing to wrap |
| Delete a card | `DELETE /api/objectives/:id` | **none on purpose** | board:delete (REST only) |
| List workflows | `GET /api/flows` | `list_workflows(workspace?)` | board:read |
| Read a workflow | `GET /api/flows/:id` | `get_workflow(id, version?)`: definition, Mermaid text, versions, recent runs, publish state | board:read |
| New workflow from a goal | `POST /api/flows` | `create_workflow(workspace, goal, done_when?, name?, end_condition?, max_iterations?)`: files the builder card | board:write |
| Draft a version | `POST /api/flows/:id/versions` | `draft_workflow_version(id, definition)`: a refusal lists every validator issue | board:write |
| Validate without saving | `POST /api/flows/validate` | `validate_workflow(definition)` (free) | board:write |
| Self-test | `POST /api/flows/:id/test` | `test_workflow(id, version?, mode?, fixtures?)` | board:start |
| Run now | `POST /api/flows/:id/runs` | `run_workflow(id, payload?)` | board:start |
| Read a run | `GET /api/flows/:id/runs/:runId` | `get_workflow_run(id, run_id)` | board:read |
| Publish a workflow / approve its send-spend nodes | `POST /api/flows/:id/publish` | **none on purpose** | not on the agent surface — the owner, signed in to the web app |
| List loops | `GET /api/loops` | `list_loops(workspace?, owner_bot?, helper_bot?, status?, requested_by?, q?, before?, limit?, as_bot?)` | board:read |
| Read a loop | `GET /api/loops/:id` | `get_loop(id, as_bot?)`: goal, request, cards you can open, open decisions, newest timeline items | board:read |
| Start a loop | `POST /api/loops` | `start_loop(title, goal, workspace?, context?, origin_why?, card_ids?, include_children?, owner_bot?, idempotency_key?, file_anyway?, as_bot?)`. A possible duplicate comes back as `{ started: false, possible_duplicate }`, not an error | board:write |
| Post a progress note | `POST /api/loops/:id/updates` | `post_loop_update(id, body, as_bot?)` | board:write |
| Link / unlink cards | `POST /api/loops/:id/cards` · `DELETE /api/loops/:id/cards/:cardId` | `link_loop_cards(id, card_ids, include_children?, move?, as_bot?)` · `unlink_loop_card(id, card_id, include_children?, as_bot?)` | board:write |
| Add / remove a helper bot | `POST /api/loops/:id/helpers` · `DELETE /api/loops/:id/helpers/:slug` | `add_loop_helper(id, bot, as_bot?)` · `remove_loop_helper(id, bot, as_bot?)` | board:write |
| Hand a loop to another bot | `POST /api/loops/:id/handoff` | `handoff_loop(id, to_bot, note?, keep_old_owner_as_helper?, as_bot?)` | board:write |
| Mark a loop complete | `POST /api/loops/:id/complete` | `complete_loop(id, summary, outcomes, as_bot)`: owner bot only | board:write |
| Edit a loop | `PATCH /api/loops/:id` | `update_loop(id, title?, goal?, context?, as_bot?)`: owner bot or a person; a goal change is recorded with the old and new goal | board:write |
| Browse the Feed | `GET /api/loops/feed` | `loop_feed(workspace?, owner_bot?, requested_by?, cursor?, limit?)`: first page = `pinned` loops waiting on a decision (with the decision's id and question, plus `pinned_total`), then `loops` open → review → closed by recent work; pass `next_cursor` back as `cursor` until it is `null`. Use `list_loops` to filter by status, helper or words | board:read |
| Loop counts | `GET /api/loops/summary` | `loop_summary(workspace?, owner_bot?, as_bot?)`: counts per display status, `needs_person`, `active`, and `by_owner` (the same counts per owner bot: `active`, `needs_you`, `review`, `closed`) | board:read |
| Older timeline pages | `GET /api/loops/:id/timeline?before=` | `get_loop_timeline(id, before?, as_bot?)` | board:read |
| Are loops on | `GET /api/loops/status` | `loops_status`: `{ enabled }`, answers while loops are off | board:read |
| Close / send back / drop / reopen a loop | `POST /api/loops/:id/close` · `/send-back` · `/drop` · `/reopen` | **none on purpose** | not on the agent surface — a person (workspace admin or the requester), signed in to the web app |
| The person's pending decisions | `GET /api/decisions/queue` | `list_decisions(workspace?)`: id, question, options with pros / cons / next, recommendation, card or loop with URL, age | board:read |
| Read one decision | `GET /api/decisions/:id` | `get_decision(id)`: state, chosen, who answered, outcome, Q&A thread | board:read |
| Relay the person's answer | `POST /api/decisions/:id/decide` | `answer_decision(id, choice, answer?, note_for_audit, source_ref?, owner_bot?, dry_run?)`: named key only, quoted `note_for_audit` required, recorded as `<user> via key <label>`; never reopens a card | **board:decide** (never a default) |
| Raise a decision / ask in its Q&A thread / reopen and apply | `POST /api/decisions` · `/:id/questions` · `decide {reopen:true}` | **none on purpose** | raising is a card worker's; the thread and reopen are the person's, in the web app |
| Search the event log | `GET /api/memory/search` | `memory_search(q, workspace?, kinds?, card?, call?, company?, since?, until?, limit?, cursor?)` | board:read |
| Read events, a call, a card timeline | `GET /api/memory/events/:id` · `/calls/:id` · `/cards/:id/timeline` | `memory_read(event_id \| call_id \| card_id, workspace?, …)` | board:read |
| Read-only SQL over the log | `GET /api/memory/schema` · `POST /api/memory/sql` | `memory_sql(sql?, workspace?, params?, limit?)`: without `sql` it returns the schema | board:read |
| Which bots wake on their own | `GET /api/agent-chat/high-agency` | `list_high_agency`: one row per configured bot (on/off, level and meaning, filing, next wake, last wake result) | board:read |
| One bot's High Agency | `GET /api/agent-chat/agents/:slug/high-agency` | `get_high_agency(slug)`: on/off, level and meaning, workspace, filing, permissions, last wake, next wake (ISO + local), loops on | board:read |
| Change High Agency | `PUT /api/agent-chat/agents/:slug/high-agency` | `set_high_agency(slug, enabled?, level?, filing?, dry_run?)`: only those three fields; named key, admin person, bot's workspace in the key's list | **agents:admin** (opt-in) |
| Wake a bot now | `POST /api/agent-chat/agents/:slug/high-agency/wake` | **none on purpose** | not on the agent surface — a person's click in the browser |

**Canonical names.** `get_objective` and `search_objectives` are canonical. `get_card` and `search_cards` are
aliases with identical output, kept because connectors were set up against them. #514's `vault_search` /
`vault_read` never shipped; `search` / `read_file` cover them.

**Agent keys on the files API** must name a `workspace`, except a key pinned to exactly one, which is filled in
automatically. They cannot use `system` / `root` / `content`, so the redacted system roots (configs, logs,
crontabs) stay a human surface.

Every **write** answers with a short receipt: `{ confirmation: "Created #1234 \"…\" in example and started it.", id,
url: "https://<your-install-host>/o/1234", title, status, workspace }`. The base URL follows `APP_BASE_URL` if the app
moves hosts.

Outputs are trimmed to save tokens: slim rows, long prose clipped, and tool payloads stripped from thread output. A successful call returns that JSON object as `structuredContent` and the same JSON in the text block, so a client can read the object directly and an older client can keep parsing the text. A REST error comes back as a tool result with `isError: true` and text `Error <status>: <message>`, so the model can see a `409` and react to it. A scope refusal adds ` (missing_scope: board:done)` to that text and `structuredContent: { error, status, missing_scope }`. The server `instructions` and tool descriptions carry the bot rules: **attention → changes, not the board**, **always an idempotency_key on create**, **read before you write**, and **`done` is a human signature (Operator's)**.

### xAI API (Grok) — remote MCP tool

```json
{
  "model": "grok-4",
  "input": "What needs me on the example board?",
  "tools": [{
    "type": "mcp",
    "server_url": "https://<your-install-host>/api/mcp",
    "server_label": "command_center",
    "authorization": "Bearer cc_live_…"
  }]
}
```

Python SDK: `mcp(server_url="https://<your-install-host>/api/mcp", server_label="command_center", authorization="Bearer cc_live_…")`. A bare token (without `Bearer `) is accepted too. The scoped key is the real limit (a key without `board:write` cannot write, whatever tools are listed). Add `allowed_tools` (REST) / `allowed_tool_names` (SDK) to also hide tools from the model, e.g. read-only access without `create_objective`, `update_status`, `send_message` or `stop_objective`.

### Claude

Claude Code:

```bash
claude mcp add --transport http command-center https://<your-install-host>/api/mcp \
  --header "Authorization: Bearer cc_live_…"
```

Messages API MCP connector (beta `mcp-client-2025-11-20`). This needs both halves: the server entry and a toolset that names it.

```json
{
  "model": "claude-opus-5",
  "max_tokens": 16000,
  "mcp_servers": [{
    "type": "url",
    "url": "https://<your-install-host>/api/mcp",
    "name": "command-center",
    "authorization_token": "cc_live_…"
  }],
  "tools": [{ "type": "mcp_toolset", "mcp_server_name": "command-center" }],
  "messages": [{ "role": "user", "content": "Brief me on the board." }]
}
```

**Claude.ai custom connector** (Settings → Connectors → Add custom connector). First, an admin turns on **Let hosted AI apps sign in (MCP OAuth)** in Settings → API & MCP → Connected apps; it is off by default. Then set the URL to `https://<your-install-host>/api/mcp` and nothing else. Claude.ai discovers our OAuth server from the `401`, registers itself, and opens the consent screen, where you pick the workspaces and permissions it gets. ChatGPT connectors work the same way. Connected apps are listed (and disconnected) in Settings → API & MCP. On a Cloudflare Access install, the OAuth discovery/token paths and `/api/mcp` must bypass Access first — see [MCP OAuth](../wiki/MCP-OAuth.md).

### Raw JSON-RPC (debugging)

```bash
curl -s https://<your-install-host>/api/mcp \
  -H "Authorization: Bearer $CC_KEY" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | jq '.result.tools[].name'
```


## Secrets: use without reveal (obj 715532)

Bots never see a credential value. Two ways to use one:

1. **Broker call** — `GET /api/secrets-broker/list` shows the names you may use and the hosts each may go to.
   Then `POST /api/secrets-broker/http` with a placeholder:

   ```json
   {
     "method": "GET",
     "url": "https://abc.supabase.co/rest/v1/contacts?select=id&limit=1",
     "headers": { "apikey": "{{secret:SUPABASE_SERVICE_ROLE}}", "Authorization": "Bearer {{secret:SUPABASE_SERVICE_ROLE}}" }
   }
   ```

   The server injects the value, sends the request (https, port 443, no redirects), and returns
   `{ status, headers, body, redacted, redaction_count }` with every secret value and credential pattern
   replaced. A host not on that secret's allowlist is a `403`; a secret your key can't see is a `404`.

   **From an MCP-connected bot** (obj 900749): give its named key the `secrets:use` scope (never a default),
   then `list_usable_secrets` → `call_with_secret`. The tool wraps the same route with the bot's own key.
   A named agent key is **never an admin caller** on the broker, even when its owner is an admin: it sees its
   owner's own user secrets, workspace secrets of the key's workspaces, and global secrets whose policy
   `workspaces` names one of them.

   **From an in-app chat bot** (obj 900749): tick **Use secrets by name** on the bot's page (or list
   `secrets` under `tools:` in its agent file). "All tools" does NOT include it. The bot gets
   `secrets_list` / `secret_http`, runs as the person chatting inside the chat's ONE workspace (never an
   admin view), and the model, chat history and UI only ever see names and the redacted reply.

2. **Worker sessions** already get their workspace's secrets as environment variables. Anywhere a value
   would be stored — transcripts, card threads, follow-ups, session summaries, activity rows — it is
   replaced by `[REDACTED:<NAME>]`, where `NAME` is the env var to use instead.

Policy is edited per secret in **Settings → Secrets → Bot access** (global admin, signed in to the web app;
`PUT/DELETE /api/secrets/bot-access/:name`, never on the agent surface). It lives in the `settings` row
`secrets_broker_policy` (JSON), else env `CC_SECRETS_BROKER_POLICY` (the first UI edit copies an env policy
into settings). Editing it never touches a secret row or value:

```json
{
  "SUPABASE_SERVICE_ROLE": { "hosts": ["*.supabase.co"], "description": "example-platform service role", "workspaces": ["example"] },
  "GITHUB_TOKEN":          { "hosts": ["api.github.com"], "methods": ["GET"] }
}
```

`hosts`: exact host or `*.suffix` (subdomains only — not the apex, not look-alikes). `workspaces`: lets members of
those workspaces see/use a **global** secret (workspace-scoped secrets are already visible to their workspace).
`methods`: optional. A secret with no entry is listed but unusable.

Redaction markers: `[REDACTED:<SECRET_NAME>]` for a known configured value; `[REDACTED:<FAMILY>]` for a detected
shape (`OPENAI_KEY`, `ANTHROPIC_KEY`, `CC_API_KEY`, `GITHUB_TOKEN`, `SLACK_TOKEN`, `AWS_ACCESS_KEY`, `GOOGLE_API_KEY`,
`STRIPE_KEY`, `SUPABASE_KEY`, `JWT`, `PRIVATE_KEY`, `BEARER`, `ASSIGNMENT`, `CONN_PASSWORD`).
