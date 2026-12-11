# Skill usage — which skills get used, which get ignored (obj 902574)

**Where to find it:** Agent setup (`/agents`) → **Skills (advanced)** tab → **Usage**
(`/agents?tab=graph&view=usage`). Admins only. "All workspaces" or just the workspace you are in.

## What it shows

1. **Use per skill.** For every skill on this install (each `skills/<slug>/SKILL.md` folder, plus every
   row in `skills/registry.json`): how many times it was loaded in the last 7 and 30 days, which bots loaded
   it, when it was last used, and a status:
   - **In use** — loaded in the last 30 days.
   - **Not used in 30 days** — loaded before, not lately.
   - **Never used** — no load recorded at all.
   - **File gone** — loads are on record but the skill file is no longer on this install.
2. **Ignored skills, week of <Monday>.** The never-used and not-used-in-30-days skills that still have a
   file, with **Copy list** (plain markdown) for whoever looks after the skill inventory. **It is a list
   only.** Nothing deletes, moves, disables or edits a skill, automatically or from this page; the person
   decides. The server code has no such path and a test checks it.
3. **Time and cost: cards that used a skill vs similar cards** (last 90 days). For each skill: median hours
   from the card's first worker session to its first AI review, median hours to its first merged pull
   request, and median cost per card (all its sessions), shown as "used the skill vs similar cards".
   **Similar cards** = same workspace AND same card type (task, bug, feature, …), with a worker session in the
   same window (any run of the card started in it), that never loaded the skill. **This is correlation, not proof**: cards that use a skill can
   be bigger, harder or filed by someone else, so a gap does not show the skill caused it. "Few cards" marks a
   row where either side has fewer than 5 cards.

## How a load is recorded

Each load is one row in `skill_usage_events` (additive table, `db/schema/skill-usage.ts`). A row holds
**ids only**: skill slug, bot, workspace, card id, session id, time, and how the load was seen. Never the skill
text, the prompt, a file path, a command line or anything a client wrote.

| How it was seen (`via`) | When it is written | Time |
|---|---|---|
| `read` — a card worker's Read of `skills/<slug>/SKILL.md` (sub-skills: `parent/child`) | when the session's transcript is processed at session end | the transcript event's own time |
| `skill_tool` — a card worker's Skill tool call | same | event time |
| `shell` — a card worker's `cat` / `head` / `sed -n` … of a SKILL.md (writes and greps do not count) | same | event time |
| `chat_read` — a chat bot's `read_file` of a SKILL.md in its knowledge folders (first page only) | at the call | call time |
| `backfill` — copied once from older sessions' `session_intel.skills_used` | first boot with this code | **session end** — the only time on record, marked with `*` in the view |

A follow-up re-processes the same transcript, so a session's rows are **replaced**, never added twice; exact
rows also replace that session's backfill rows. The card's bot is `owner_bot` when set, else
`agent_context` (the agent file it ran as, e.g. `general`). The old per-session `skills_used` set and the
registry counters the dream cycle writes are unchanged.

## API (admin, read-only)

- `GET /api/admin/skill-usage[?workspace=<slug>]` — the per-skill table.
- `GET /api/admin/skill-usage/ignored[?workspace=<slug>]` — the weekly ignored list (+ `markdown`).
- `GET /api/admin/skill-usage/comparison[?workspace=<slug>&window_days=7..365]` — the comparison, with `label`
  and `similar_rule`.

Code: `services/skill-usage.ts` (reading), `services/skill-usage-record.ts` (writing),
`lib/skill-load-match.ts` (which tool call is a load), `components/config/SkillUsagePanel.tsx`.
Tests: `services/skill-usage.test.ts`, `components/config/SkillUsagePanel.test.tsx`.
