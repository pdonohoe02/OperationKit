# Decision rules — bots only ask real calls, never twice, and remember answers (obj 902656)

Operator, 2026-12-08: "Decisions pile up so quickly and are repetitive ... we need better rules for decisions."

## What happens when a worker or bot raises a decision

Every raise with a full briefing (worker `POST /api/decisions`, job disposition `needs_review` + `decision`,
chat `raise_decision`, the auto-briefing of a bare note) goes through `planRaise`
(`app/server/src/services/decision-raise-policy.ts`). In order:

| step | rule | result |
|---|---|---|
| merged | the same question is already open in the workspace (same card/loop at a looser match, or a near-identical question anywhere in the workspace) | nothing new; a thread line on the waiting decision; reply `asked: false`, `policy.action: merged` |
| remembered | a saved answer for the workspace matches | not asked; the saved answer is the default |
| answered_before | the same question was answered in the last 30 days (not for money / legal / destructive / deploy) | not asked; the earlier answer is reused |
| not_a_person_call | the ask names none of: money, legal/contract, change of direction or scope, a sign-in only the person can give, a destructive/irreversible step, deploying or sending to outside people | not asked; the raiser's recommended option is the logged default |
| over_cap | the bot already has 3 open asks in this workspace (`DECISION_CAP_PER_BOT`) | not asked; take the safe default (no spending, sending, deploying, deleting or signing in) |

A raise that is not asked is STORED `withdrawn` with the reason, flags `auto_default` + `policy:<action>`, one
system line in its thread and one card line in `activity_log` (`metadata.kind` `decision_defaulted` or
`decision_merged`). It is never `decided`: nothing answers a decision as the person. A job whose ask was settled
finishes `complete` with the default in its review note. A person raising one themselves is never gated.

Switch: on by default. `settings.decision_rules_enabled='0'` turns it off; env `CC_DECISION_RULES_ENABLED` wins.
(The vitest setup turns it off for the rest of the suite; `routes/decision-rules-902656.test.ts` turns it on.)

## Remembered answers

The answer box in Needs you and on the card has **Apply this to similar ones**, ticked by default except for a
money or legal decision. When ticked, `POST /api/decisions/:id/decide` saves the answer as a `decision_rules` row
for the workspace (`maybeRememberAnswer`; a Deny is never saved) and returns `saved_rule`. Every worker, High
Agency wake and chat bot prompt lists the workspace's saved answers (`decisionRulesPromptLines`). People edit,
switch off or delete them on the Needs you page → **Saved answers** (`GET|POST /api/decisions/rules`,
`PUT|DELETE /api/decisions/rules/:id`; a person in the browser in that workspace, never an agent key).

## Batching

The Needs you list groups decisions from one loop (or card) as ONE item with sub-questions
(`groupQueueItems`, `group: {key, index, size}` on each queue item). Answers to several loop-only questions are
held (`Held: sent together with …`) until the last one is answered, then all go to the loop's owner bot in ONE wake.

## Cleanup of the pile

`cleanupOpenDecisions` (`services/decision-cleanup.ts`) runs the same rules over decisions already open:
non-person calls and duplicates of an older open question are withdrawn with a logged default; real calls stay.
It runs once per install at the first host boot (marker `decision_rules_cleanup_v1`, one `activity_log` line
`metadata.kind='decision_cleanup'` with the before/after counts), and on demand:
`tsx src/scripts/decision-cleanup.ts [--workspace ws] [--apply]` (dry run by default).
