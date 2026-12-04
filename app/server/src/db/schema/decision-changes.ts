/**
 * `decision_changes` — an append-only change feed for `decisions` (obj 902190,
 * docs/design/EVENT-LOG-MEMORY.md §5 "decisions").
 *
 * `decisions` is edited IN PLACE (state, choice, outcome, delivery), its
 * `updated_at` has one-second resolution, and several delivery updates never
 * touch it, so polling the table would miss changes. Instead two additive
 * triggers copy a snapshot of the row into this table whenever something the
 * event log cares about changes — the same pattern as `objective_events`. The
 * event-log ingester (`services/memory-log/ingest/sources-decisions.ts`) reads
 * it by id: one or more events per real change (raised, decided, applied,
 * delivered, withdrawn).
 *
 * Safe for the action that wrote the decision: the table has no CHECK, no FK
 * and no NOT NULL a trigger insert could trip, so a trigger can never fail a
 * decision update. Rows are never edited (a no-UPDATE trigger); a retention
 * pass may delete old rows once they are in the log.
 *
 * First creation seeds one `backfill` row per existing decision, so the log can
 * be filled from cursor 0 without a separate script.
 */
import type Database from 'better-sqlite3'

/** The decision columns snapshotted on every change (NEW.<col> in the triggers). */
const SNAPSHOT_COLUMNS = [
  'objective_id', 'workspace', 'agent_slug', 'source', 'incomplete', 'context', 'question', 'options',
  'recommended', 'recommended_why', 'raw_note', 'chosen', 'decided_by', 'decided_at', 'decision_note',
  'outcome', 'outcome_text', 'withdrawn_reason', 'delivered_to', 'delivered_user_id', 'delivered_at',
  'created_at', 'updated_at',
] as const

function tableExists(db: Database.Database, name: string): boolean {
  return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name)
}

/** Call AFTER `decisions` and its additive columns exist (end of initDecisionSchema). */
export function initDecisionChangesSchema(db: Database.Database): void {
  if (!tableExists(db, 'decisions')) return
  const fresh = !tableExists(db, 'decision_changes')
  db.exec(`
    CREATE TABLE IF NOT EXISTS decision_changes (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      decision_id       INTEGER,
      change            TEXT,              -- 'insert' | 'update' | 'backfill'
      old_state         TEXT,
      new_state         TEXT,
      old_chosen        TEXT,
      old_outcome       TEXT,
      old_outcome_text  TEXT,
      old_delivered_at  TEXT,
      briefing_changed  INTEGER,
      objective_id      INTEGER,
      workspace         TEXT,
      agent_slug        TEXT,
      source            TEXT,
      incomplete        INTEGER,
      context           TEXT,
      question          TEXT,
      options           TEXT,
      recommended       TEXT,
      recommended_why   TEXT,
      raw_note          TEXT,
      chosen            TEXT,
      decided_by        TEXT,
      decided_at        TEXT,
      decision_note     TEXT,
      outcome           TEXT,
      outcome_text      TEXT,
      withdrawn_reason  TEXT,
      delivered_to      TEXT,
      delivered_user_id INTEGER,
      delivered_at      TEXT,
      created_at        TEXT,
      updated_at        TEXT,
      changed_at        TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_decision_changes_decision ON decision_changes(decision_id, id);

    CREATE TRIGGER IF NOT EXISTS trg_decision_changes_no_update BEFORE UPDATE ON decision_changes
      BEGIN SELECT RAISE(ABORT, 'decision_changes is append-only'); END;
  `)

  const cols = SNAPSHOT_COLUMNS.join(', ')
  const newVals = SNAPSHOT_COLUMNS.map(c => `NEW.${c}`).join(', ')
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_decision_changes_insert
    AFTER INSERT ON decisions
    BEGIN
      INSERT INTO decision_changes (decision_id, change, new_state, briefing_changed, ${cols})
      VALUES (NEW.id, 'insert', NEW.state, 1, ${newVals});
    END;

    CREATE TRIGGER IF NOT EXISTS trg_decision_changes_update
    AFTER UPDATE ON decisions
    WHEN OLD.state IS NOT NEW.state
      OR OLD.chosen IS NOT NEW.chosen
      OR OLD.outcome IS NOT NEW.outcome
      OR OLD.outcome_text IS NOT NEW.outcome_text
      OR OLD.delivered_at IS NOT NEW.delivered_at
      OR OLD.question IS NOT NEW.question
      OR OLD.options IS NOT NEW.options
      OR OLD.context IS NOT NEW.context
      OR OLD.incomplete IS NOT NEW.incomplete
    BEGIN
      INSERT INTO decision_changes (decision_id, change, old_state, new_state, old_chosen, old_outcome, old_outcome_text,
        old_delivered_at, briefing_changed, ${cols})
      VALUES (NEW.id, 'update', OLD.state, NEW.state, OLD.chosen, OLD.outcome, OLD.outcome_text, OLD.delivered_at,
        CASE WHEN OLD.question IS NOT NEW.question OR OLD.options IS NOT NEW.options OR OLD.context IS NOT NEW.context
               OR OLD.incomplete IS NOT NEW.incomplete THEN 1 ELSE 0 END,
        ${newVals});
    END;
  `)

  if (fresh) {
    db.exec(`
      INSERT INTO decision_changes (decision_id, change, new_state, briefing_changed, ${cols})
      SELECT id, 'backfill', state, 1, ${cols} FROM decisions ORDER BY id;
    `)
  }
}
