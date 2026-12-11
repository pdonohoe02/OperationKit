# Running work: one list of your sessions (obj 901867)

The Bots page sidebar has a **Running work** section. It lists your sessions in ONE workspace: card workers,
AI reviews, your own bot chats, and any terminal or other-machine session the install knows about. Each row
shows what it is, a status, where it runs and how long ago it last moved. Clicking a row opens the page that
already shows that session: the card (`/o/<id>`) or the bot chat (`/chat/<slug>`).

It is display and navigation only. Sending a command into a session is a later card ("command any session").

## Where it lives

| Piece | File |
|---|---|
| Section in the Bots sidebar | `app/client/src/components/sessions/RunningWorkSection.tsx` (rendered by `BotSidebar.tsx`) |
| Data hook (30 s poll + live pings) | `app/client/src/components/sessions/useRunningWork.ts` |
| Route `GET /api/sessions?workspace=<slug>` | `app/server/src/routes/sessions.ts` |
| List builder | `app/server/src/services/sessions-introspection.ts` (`buildSessions`) |
| Shared response shape | `app/shared/sessions-introspection.ts` |
| Other-machine / terminal registry | `app/server/src/db/schema/external-sessions.ts` (table `external_sessions`) |

The workspace comes from the top bar. With one workspace selected, that is the list. With **All** (or
several) selected, the section shows a workspace picker and still lists ONE workspace at a time.

## The workspace wall

- `workspace` is required and must be one slug. `all` or missing is a **400**.
- A member asking for a workspace they do not belong to gets **403**. An admin may ask for any existing
  workspace (**404** for an unknown one).
- An agent API key, a worker session token and a card-browser session get **403**: this is a person's view.
- Card rows carry the board's visibility rule (`visibilityClause`), built from the SAME membership read the
  board list and the card page (`canReadObjective`) use. So a row never links to a card that would refuse to
  open. A member sees only cards they are assigned to, created or are an assignee on, unless that read gives
  them the whole workspace. (Today `getUserWorkspaces` does not return `objective_visibility`, so every member
  gets the own-cards rule on the board, the card page and here alike; that is a separate follow-up.)
- A bot chat is listed in exactly ONE workspace: the one that chat's tools act in
  (`engine.workspaceFor(user, bot)`). It is only ever listed to the person whose chat it is, admins included.
- External sessions: a member sees their own, an admin sees all of them in that workspace. A linked card is
  only linked when the viewer may open it.

Proof: `app/server/src/routes/sessions.test.ts` (workspace B never appears in A, 403 cross-workspace,
own-visibility member, personal chats, registry isolation).

## Status rules (truthful by construction)

| Row | Status | Rule |
|---|---|---|
| card `working` | Running | its tmux / jail session is up (`tmuxSessionAlive`, the state poller's check) |
| card `working` | Session not running | it has a session id but the session is not up |
| card `working` | Starting | no session id yet |
| card `planning` | Planning | the planner session is up (otherwise not listed) |
| card `review` | Agent finishing up | an agent session is still up (the board shows these under Working); otherwise not listed |
| card `ai_review` | AI review running / starting | the reviewer session is up / not up yet |
| bot chat | Replying / Idle | a reply is in flight (`isAgentChatRunning`, the same check behind the bot row's Working/Idle dot) |
| external | Running / Waiting / Idle / Not heard from | its own status, or "Not heard from" after 5 minutes without a heartbeat |

Cards that are queued, done or cancelled have no session and are not listed. A bot you never talked to is not
a session.

## Inventory of session kinds the server tracks

Paths are under `app/server/src`.

| Kind | Stored in | How "live" is decided | Workspace field | Viewed at |
|---|---|---|---|---|
| Card worker | `objectives.session_id` + `status`; in-memory `activeSessions` (`services/session-registry.ts:22`); durable `session_spawns` (`services/session-spawn-clock.ts:29`); attempts in `session_starts` (`db/schema/live-progress.ts:33`); identity lease `obj:<id>` in `session_leases` (`db/schema/leases.ts:31`) | `tmuxSessionAlive` (`services/session-tmux.ts:381`); `getSessionState` working/review/dead (`services/session-control.ts:233`) | `objectives.workspace` | `/o/:id` |
| Planner | `objectives.planning_session_id` (`db/index.ts:277`), id `cc-plan-<id>-<ts>` (`services/session-subsessions.ts:39`) | same tmux check | `objectives.workspace` | `/o/:id` |
| AI reviewer | `objectives.ai_review_session_id` (`db/index.ts:286`), id `cc-review-<id>-<ts>` (`services/session-subsessions.ts:43`) | same tmux check | `objectives.workspace` | `/o/:id` |
| Design arena variants | in memory only, `arenaCohorts` (`services/arena-lifecycle.ts:37`); the winner is written back to `objectives.session_id` | — | `objectives.workspace` | `/o/:id` |
| Bot chat | `agent_chat_messages` / `agent_chat_threads` (`db/schema/agent-chat.ts:24,40`), per person + bot | in-memory `inFlight`, `isAgentChatRunning` (`services/agent-chat/engine.ts:919`); turn records in `agent_chat_turn_jobs` (`db/schema/chat-turn-jobs.ts:22`) | none on the row; the chat's workspace is `workspaceFor` (`engine.ts:252`) | `/chat/:slug` |
| Bot card wakes | `bot_card_wakes` (`db/schema/bot-card-wakes.ts:22`) | `status` + `lease_until` | `workspace` column | bot Activity tab |
| Bot-to-bot messages | `bot_conversations` / `bot_messages` (`db/schema/bot-messages.ts:31,47`) | `status` | `workspace` column | none since obj 902560 (API only: `GET /api/agent-chat/bot-conversations`) |
| Bot follow-ups | `bot_followups` (`db/schema/bot-followups.ts:25`) | `status` + `lease_until` | `workspace` column | the chat lane |
| Admin web terminal | nothing stored: `/ws/shell` spawns a node-pty `bash` per socket (`ws/index.ts:67,138`) | the socket | none | `/shell` (admin) |
| Terminal (TUI/CLI) or other machine | **new:** `external_sessions` (`db/schema/external-sessions.ts`) | heartbeat `last_seen_at` | `workspace` column | listed in Running work |

Running work lists: card worker, planner, AI reviewer and bot chat sessions, plus the registry rows. Wakes,
bot-to-bot messages and follow-ups are short-lived turns that already show in a bot's chat and Activity tab;
they are not listed here. The admin web terminal is not recorded anywhere, so it cannot be listed.

## Other machines and terminals: real vs stub

**Real today:** nothing. Before this card no table, route or service recorded a session that runs outside this
install's own workers, and none does after it.

**Landed as a stub:** the `external_sessions` table and two service functions, `registerExternalSession` and
`heartbeatExternalSession` (`services/sessions-introspection.ts`). No route calls them and nothing writes the
table, so the section shows the honest empty note: "No sessions from other machines or terminals are
registered yet. This install only tracks the work it runs itself."

**For the card that attaches them:** add an authenticated write route (a per-person key scoped to one
workspace), call `registerExternalSession` on start, `heartbeatExternalSession` every minute or so and with
`ended` on exit. The list already shows such rows, isolated by workspace and person, and marks one stale after
`EXTERNAL_SESSION_STALE_SECONDS` (300) without a heartbeat.
