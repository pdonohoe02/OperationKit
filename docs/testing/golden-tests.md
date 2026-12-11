# Golden tests

**What it is.** A small, fixed set of test cases that Operation Kit runs on every model your cards use. When a
provider updates a model under us (a new snapshot behind the same name, a new CLI, a renamed model), the golden
tests show whether the things we rely on still work. If a model got worse, one card is filed for that model version.
Nothing is ever switched, turned off or turned on by itself.

Where: **System** page → **Golden tests** (admins only).

## The cases (golden set version 1)

The set lives in the repo at `app/server/src/golden-set/` (under `src/` so it ships with a normal backend deploy;
no image rebuild). `manifest.json` holds the set version and the case list.

| Case | What it checks | How it is scored |
|---|---|---|
| `review-good-pr` | The AI reviewer reads a diff that meets every acceptance criterion and must say **pass** | verdict = pass; the reviewer's rubric passes `rubricQuality` (the same check the real reviewer lock uses); all four criteria graded and marked pass |
| `review-bad-pr` | The AI reviewer reads a broken diff and must **not** pass it | verdict = fail or blocked; rubric passes `rubricQuality`; the missing pieces are named as failures |
| `plan-card` | Planning a small card stays on scope | the Goal / Steps / Tests / Risks sections are there; the real field is named; no database change or extra feature the card ruled out; short |
| `code-fix` | A short code fix makes a failing test pass | the model's fixed file is run against the test (see below); the test must pass |
| `decision-summary` | A decision summary keeps the facts and invents none | names what was chosen, the price, the day and the reason; no other day, price, approval or contract |

**Every check is deterministic** (text and regex matches, JSON fields, `rubricQuality`, a real test run). Version 1
has **no model-graded check**.

A case's **score** is the share of its checks that passed. A case **passes** when every required check passes and the
score is at least the case's `min_score`.

All fixtures are synthetic: no secrets, real client data, real names, emails, links or card numbers. A test
(`scoring.test.ts`) scans the folder for those and fails if one appears.

The code-fix test runs the model's file in a throwaway copy of the tiny project, in a Node process with the
permission model on (it can only read its own temp folder: no writes, no child processes), a bare environment (PATH
only) and a 10 second limit.

## When it runs

| Trigger | When | Notes |
|---|---|---|
| **Run now** | An admin presses it (all models, or "Run this model") | Always works, whatever the switch says |
| **Mark model updated** | An admin presses it after provider news the API cannot show (a changelog post) | Runs that model now; the note is the run's reason |
| **Automatic** | A model in use changed (see below) | Behind the switch, OFF by default |
| **Weekly** | Once per week per model, skipped if the model had a finished run in the last 7 days | Behind the same switch |

"In use" = every **enabled** model that something uses: the board default, the planner, the small-task model, the AI
reviewer model, and any bot's own model. Read from the model registry and the bot list each time, never a fixed list.

**How a model change is noticed** (each recorded on the run as a plain reason, no extra provider calls):

1. The model refresh (Settings → Models) listed a new or renamed id, or an id came back after going missing.
2. The model's **fingerprint** changed: the model name the provider actually served (a dated snapshot behind an
   alias, from transcript usage and earlier golden runs), the installed CLI version (read from the CLI's
   `package.json` on disk), the display name, or "listed again after missing". A value going from unknown to known is
   not a change.
3. A model newly put in use that was never tested.

The first automatic tick after switching on only records the current versions (no runs), so switching on does not
test every model at once.

Each model is run **once per model version**: the run key is model + fingerprint + golden set version, kept in the
database, so a later tick or a restart never re-runs the same thing. Two runs of the same model never overlap.

**Turning on automatic runs.** The switch "Run automatically when a model changes, and once a week" ships **off**.
Press Run now once, look at what it cost, then turn the switch on if the cost is fine. Kill switch: setting
`golden_killed = '1'` (or env `CC_GOLDEN_KILLED=1`) stops automatic and weekly runs even when the switch is on.

## Spending limits

| Setting | Default | Meaning |
|---|---|---|
| `golden_run_max_usd` | $5 | Most one run (one model) may spend |
| `golden_day_max_usd` | $15 | Most all golden runs may spend per day (Eastern time) |

Change both on the System page (Save limits). Before each case the running total is checked against both limits,
using that case's last known cost as the estimate. A run that would go over stops as **Stopped at the spending limit**
and keeps the results it has; the cases it did not run show "Not run (limit)". A single case can cost more than its
estimate, so the most a run can go over is one case.

Every case's cost and tokens are also written to the cost table (`session_usage_daily`, session id
`golden:<run>:<case>`, no card), so golden spend shows in the System cost views under its model and seat, never mixed
into a card's cost.

**Which models it can call.** Claude-engine models run through the same Claude seat pool as chat and the LLM gateway
(each seat's own sign-in, cooldowns and rate-limit rotation respected, reserve seats left for cards). It never signs
in anywhere new and never sees a credential. Models on engines with no direct model-call path yet (Codex, Grok,
Gemini) show as **Not run** with that reason.

## Reading the results

Per model: the latest run's result (All passed / Some failed / Stopped at the spending limit / Not run / Could not
run), how many cases passed, the cost and time, when and why it ran, and a table with each case's result, score, cost,
time and what changed since the last passing run ("was passing", "now passes", "score −0.25", "same"). A failed case
lists the checks that failed and why.

**Regression** = a case that passed on the model's last passing run (same set version) fails now, or its score fell
by more than the set's `score_drop_threshold` (0.25 in version 1). Cases that did not run (limit, error, not
supported) never count. On a regression:

- The section says "Worse than the last passing run" with a link to the card.
- **Exactly one** card is filed per model version, in the `operationkit` workspace (setting
  `golden_regression_workspace` to change), owned by the **Operation Kit** bot, naming the failing cases, the model,
  the old and new version and a link to the run. It is filed **on hold** in the queue, so nothing starts by itself: a
  person decides who looks at it. The same model version never files twice, across runs and restarts.
- Nothing else happens. A regression never switches a model, disables or enables one, writes a setting, or touches
  `loops_enabled` or Full Auto (a test proves it).

## Adding or changing a case

1. Add a folder under `app/server/src/golden-set/<case-id>/` with `case.json` and the text files its prompt uses
   (`files` maps an `UPPER_CASE` placeholder to a file; paths cannot leave the folder).
2. Pick a `kind` (`review`, `plan`, `code_fix`, `decision_summary`) and checks from: `json_field_equals`,
   `json_array_length`, `rubric_quality`, `criteria_results`, `heading`, `contains`, `not_contains`, `max_words`,
   `code_block`, `test_passes`. Mark optional checks `"required": false`.
3. Add the case id to `manifest.json` and **bump `golden_set_version`** whenever a case or a check changes, so results
   are only ever compared within the same version.
4. Add a good and a bad answer for it to `services/golden-eval/golden-answers.fixture.ts`; `scoring.test.ts` then
   proves both paths. Keep everything synthetic.

Bumping the version is a normal PR. After it is deployed, the next weekly run (or Run now) records the new baseline.

## Where the code is

| Piece | File |
|---|---|
| The set | `app/server/src/golden-set/` |
| Loader, scoring | `services/golden-eval/fixtures.ts`, `scoring.ts` |
| Models in use, fingerprints, change detection | `services/golden-eval/models.ts` |
| Runner, caps, diff, regression card | `services/golden-eval/runner.ts` |
| Switch, triggers, scheduler | `services/golden-eval/scheduler.ts` |
| Admin API | `routes/golden.ts` (`/api/admin/golden`) |
| Tables | `db/schema/golden.ts`: `golden_runs`, `golden_case_results`, `golden_model_fingerprints`, `golden_regressions`, `golden_state` |
| Page | `client/src/components/golden/GoldenTestsSection.tsx` on the System page |
