/**
 * Golden tests (obj 902573, docs/testing/golden-tests.md): a fixed, versioned set of
 * cases (src/golden-set/) re-run on every model a card can use, so a model that gets
 * worse after a provider update is noticed. Additive CREATE TABLE only; nothing here is
 * read by anything but services/golden-eval/.
 *
 *   golden_runs                one row per (model, run). `dedupe_key` is UNIQUE when set:
 *                              `auto:<model>:<fingerprint>:<set version>` and
 *                              `weekly:<model>:<ISO week>:<set version>`, so a refresh tick
 *                              or a restart never runs the same thing twice. Manual runs
 *                              carry no key.
 *   golden_case_results        one row per case of a run: pass/fail, score, cost, tokens,
 *                              latency, the model that answered and the check list.
 *   golden_model_fingerprints  the last seen "version" of each model in use: the model
 *                              name the provider actually served, the CLI version, the
 *                              display name, and when it was listed again after going
 *                              missing. A change here is an automatic trigger.
 *   golden_regressions         one row per (model, fingerprint) that got a regression card,
 *                              so the same model version never files twice.
 *   golden_state               the runner's own bookkeeping (last refresh report seen, the
 *                              missing-model list). Kept out of `settings` on purpose: a run
 *                              never writes a setting.
 */
import type Database from 'better-sqlite3'

export function initGoldenSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS golden_runs (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      model               TEXT NOT NULL,
      engine              TEXT,
      golden_set_version  INTEGER NOT NULL,
      fingerprint         TEXT NOT NULL,
      fingerprint_json    TEXT,
      trigger             TEXT NOT NULL,
      reason              TEXT,
      status              TEXT NOT NULL DEFAULT 'running',
      dedupe_key          TEXT,
      cases_total         INTEGER NOT NULL DEFAULT 0,
      cases_run           INTEGER NOT NULL DEFAULT 0,
      cases_passed        INTEGER NOT NULL DEFAULT 0,
      cost_usd            REAL NOT NULL DEFAULT 0,
      tokens              INTEGER NOT NULL DEFAULT 0,
      latency_ms          INTEGER NOT NULL DEFAULT 0,
      run_cap_usd         REAL,
      day_cap_usd         REAL,
      capped_reason       TEXT,
      compare_run_id      INTEGER,
      diff_json           TEXT,
      regression          INTEGER NOT NULL DEFAULT 0,
      regression_card_id  INTEGER,
      error               TEXT,
      started_at          TEXT NOT NULL DEFAULT (datetime('now')),
      finished_at         TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_golden_runs_dedupe ON golden_runs(dedupe_key) WHERE dedupe_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_golden_runs_model ON golden_runs(model, id);
    CREATE INDEX IF NOT EXISTS idx_golden_runs_started ON golden_runs(started_at);

    CREATE TABLE IF NOT EXISTS golden_case_results (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id              INTEGER NOT NULL,
      case_id             TEXT NOT NULL,
      kind                TEXT NOT NULL,
      status              TEXT NOT NULL,
      passed              INTEGER NOT NULL DEFAULT 0,
      score               REAL NOT NULL DEFAULT 0,
      checks_json         TEXT,
      cost_usd            REAL NOT NULL DEFAULT 0,
      tokens              INTEGER NOT NULL DEFAULT 0,
      latency_ms          INTEGER NOT NULL DEFAULT 0,
      model               TEXT NOT NULL,
      served_model        TEXT,
      cli_version         TEXT,
      seat                TEXT,
      golden_set_version  INTEGER NOT NULL,
      trigger             TEXT NOT NULL,
      error               TEXT,
      output_excerpt      TEXT,
      created_at          TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (run_id, case_id)
    );

    CREATE TABLE IF NOT EXISTS golden_model_fingerprints (
      model               TEXT PRIMARY KEY,
      fingerprint         TEXT NOT NULL,
      served_model        TEXT,
      cli_version         TEXT,
      label               TEXT,
      relisted_at         TEXT,
      first_seen_at       TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at          TEXT NOT NULL DEFAULT (datetime('now')),
      last_change_reason  TEXT
    );

    CREATE TABLE IF NOT EXISTS golden_regressions (
      model               TEXT NOT NULL,
      fingerprint         TEXT NOT NULL,
      golden_set_version  INTEGER NOT NULL,
      run_id              INTEGER NOT NULL,
      card_id             INTEGER,
      failing_cases       TEXT,
      created_at          TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (model, fingerprint)
    );

    CREATE TABLE IF NOT EXISTS golden_state (
      key         TEXT PRIMARY KEY,
      value       TEXT,
      updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `)
}
