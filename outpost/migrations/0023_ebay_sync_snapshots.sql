-- Migration 0023: Last-synced snapshot baseline (ebay_sync_snapshots) and rebuild of
-- sync_audit, sync_reconcile_runs, and sync_reconcile_items CHECK constraints.
--
-- Conditions & Design:
--   1. New table ebay_sync_snapshots stores one row per (user_id, item_id) with normalized
--      Outpost-side and eBay-side snapshots plus per-field SHA-256 hashes. No cascade delete
--      from auction_items (same retention model as sync_audit).
--   2. sync_audit.operation: enumerated CHECK replaced with NOT NULL lowercase snake_case
--      format check (allowed values validated in code/tests).
--   3. sync_reconcile_items.outcome: enumerated CHECK replaced with NOT NULL lowercase
--      snake_case format check (enables baseline_missing and future outcomes).
--   4. sync_reconcile_runs: adds baseline_missing_count and dismissed_count (DEFAULT 0).
--   5. sync_reconcile_items: adds field_summary_json and 'dismissed' in apply_status.
--   6. Preserved enumerated CHECK constraints:
--      - sync_audit.phase IN ('intent', 'outcome', 'single') [fixed 3-state pairing machine]
--      - sync_audit.actor IN ('jon_ui', 'muse_api', 'system_job', 'ebay_webhook') [security principal boundary]
--      - sync_audit.direction IN ('ebay_to_outpost', 'outpost_to_ebay', 'read_only', 'local_only') [4 data-flow axes]
--      - sync_audit.result IN ('pending', 'applied', 'no_changes', 'conflict', 'failed', 'partial') [6 result states]
--      - sync_reconcile_runs.actor IN ('jon_ui', 'muse_api', 'system_job', 'ebay_webhook') [matches sync_audit.actor]
--      - sync_reconcile_runs.status IN ('running', 'reviewed', 'partial', 'completed', 'failed') [5 run lifecycle states]
--      - sync_reconcile_items.apply_status IN ('pending', 'applying', 'applied', 'no_changes', 'conflict', 'failed', 'skipped', 'dismissed') [8 apply states]
--   7. Backward compatible with old deployed code between migration apply and Worker deploy:
--      all existing columns keep identical names, types, and defaults; old code uses explicit
--      column lists on every INSERT.
--   8. Foreign-key-safe rebuild without relying on PRAGMA foreign_keys = OFF:
--      sync_reconcile_items_stage holds no FK while old child/parent tables are dropped and
--      replaced; final sync_reconcile_items is created with FK pointing cleanly at
--      sync_reconcile_runs(id) ON DELETE CASCADE.
--
-- Rollback:
--   - Before writes re-enable: restore pre-0023 D1 Time Travel bookmark (whole-database) or
--     DROP TABLE IF EXISTS ebay_sync_snapshots and restore the three 0022 tables from the
--     targeted pre-0023 export.
--   - After writes re-enable: forward-fix only.

-- ============================================================
-- 1. LAST-SYNCED SNAPSHOT BASELINE (no FK cascade from items)
-- ============================================================
CREATE TABLE IF NOT EXISTS ebay_sync_snapshots (
  id                        TEXT PRIMARY KEY,
  user_id                   TEXT NOT NULL,
  item_id                   TEXT NOT NULL,
  ebay_listing_id           TEXT,
  ebay_offer_id             TEXT,
  ebay_inventory_sku        TEXT,
  sku_snapshot              TEXT,
  title_snapshot            TEXT,
  outpost_snapshot_json     TEXT NOT NULL DEFAULT '{}',
  ebay_snapshot_json        TEXT NOT NULL DEFAULT '{}',
  outpost_field_hashes_json TEXT NOT NULL DEFAULT '{}',
  ebay_field_hashes_json    TEXT NOT NULL DEFAULT '{}',
  outpost_hash              TEXT NOT NULL,
  ebay_hash                 TEXT NOT NULL,
  baseline_established_at   TEXT NOT NULL DEFAULT (datetime('now')),
  last_advanced_at          TEXT NOT NULL DEFAULT (datetime('now')),
  last_operation_id         TEXT,
  created_at                TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at                TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, item_id)
);

CREATE INDEX IF NOT EXISTS idx_ebay_sync_snapshots_user_listing
  ON ebay_sync_snapshots(user_id, ebay_listing_id);

CREATE INDEX IF NOT EXISTS idx_ebay_sync_snapshots_user_item
  ON ebay_sync_snapshots(user_id, item_id);

-- ============================================================
-- 2. REBUILD sync_audit (preserve every row, indexes & triggers)
-- ============================================================
CREATE TABLE sync_audit_new (
  id                  TEXT PRIMARY KEY,
  operation_id        TEXT NOT NULL,
  phase               TEXT NOT NULL DEFAULT 'single'
                        CHECK(phase IN ('intent', 'outcome', 'single')),
  user_id             TEXT NOT NULL,
  item_id             TEXT,
  sku_snapshot        TEXT,
  title_snapshot      TEXT,
  actor               TEXT NOT NULL
                        CHECK(actor IN ('jon_ui', 'muse_api', 'system_job', 'ebay_webhook')),
  operation           TEXT NOT NULL
                        CHECK(
                          length(operation) > 0
                          AND substr(operation, 1, 1) GLOB '[a-z]'
                          AND operation NOT GLOB '*[^a-z0-9_]*'
                        ),
  direction           TEXT NOT NULL
                        CHECK(direction IN (
                          'ebay_to_outpost',
                          'outpost_to_ebay',
                          'read_only',
                          'local_only'
                        )),
  route               TEXT,
  ebay_listing_id     TEXT,
  ebay_offer_id       TEXT,
  ebay_inventory_sku  TEXT,
  preview_token       TEXT,
  idempotency_key     TEXT,
  payload_hash        TEXT,
  changes_json        TEXT NOT NULL DEFAULT '[]',
  result              TEXT NOT NULL
                        CHECK(result IN ('pending', 'applied', 'no_changes', 'conflict', 'failed', 'partial')),
  ebay_error_json     TEXT,
  reversible          INTEGER NOT NULL DEFAULT 0,
  irreversible_reason TEXT,
  undo_of             TEXT,
  notes               TEXT,
  created_at          TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO sync_audit_new (
  id, operation_id, phase, user_id, item_id, sku_snapshot, title_snapshot,
  actor, operation, direction, route,
  ebay_listing_id, ebay_offer_id, ebay_inventory_sku,
  preview_token, idempotency_key, payload_hash,
  changes_json, result, ebay_error_json,
  reversible, irreversible_reason, undo_of, notes, created_at
)
SELECT
  id, operation_id, phase, user_id, item_id, sku_snapshot, title_snapshot,
  actor, operation, direction, route,
  ebay_listing_id, ebay_offer_id, ebay_inventory_sku,
  preview_token, idempotency_key, payload_hash,
  changes_json, result, ebay_error_json,
  reversible, irreversible_reason, undo_of, notes, created_at
FROM sync_audit;

DROP TRIGGER IF EXISTS trg_sync_audit_no_update;
DROP TRIGGER IF EXISTS trg_sync_audit_no_delete;
DROP TABLE sync_audit;
ALTER TABLE sync_audit_new RENAME TO sync_audit;

CREATE TRIGGER trg_sync_audit_no_update
BEFORE UPDATE ON sync_audit
BEGIN
  SELECT RAISE(ABORT, 'sync_audit is append-only and immutable');
END;

CREATE TRIGGER trg_sync_audit_no_delete
BEFORE DELETE ON sync_audit
BEGIN
  SELECT RAISE(ABORT, 'sync_audit is append-only and immutable');
END;

CREATE INDEX idx_sync_audit_item_history
  ON sync_audit(user_id, item_id, created_at DESC);

CREATE INDEX idx_sync_audit_global_activity
  ON sync_audit(user_id, created_at DESC);

CREATE INDEX idx_sync_audit_operation_id
  ON sync_audit(user_id, operation_id);

CREATE INDEX idx_sync_audit_undo_of
  ON sync_audit(user_id, undo_of)
  WHERE undo_of IS NOT NULL;

CREATE INDEX idx_sync_audit_actor_op
  ON sync_audit(user_id, actor, operation, created_at DESC);

CREATE UNIQUE INDEX idx_sync_audit_idempotency
  ON sync_audit(user_id, operation, idempotency_key, phase)
  WHERE idempotency_key IS NOT NULL AND idempotency_key != '';

-- ============================================================
-- 3. REBUILD sync_reconcile_runs & sync_reconcile_items (FK-safe)
-- ============================================================
CREATE TABLE sync_reconcile_runs_new (
  id                     TEXT PRIMARY KEY,
  user_id                TEXT NOT NULL,
  actor                  TEXT NOT NULL
                           CHECK(actor IN ('jon_ui', 'muse_api', 'system_job', 'ebay_webhook')),
  status                 TEXT NOT NULL DEFAULT 'reviewed'
                           CHECK(status IN ('running', 'reviewed', 'partial', 'completed', 'failed')),
  total_items            INTEGER NOT NULL DEFAULT 0,
  no_changes_count       INTEGER NOT NULL DEFAULT 0,
  pull_count             INTEGER NOT NULL DEFAULT 0,
  push_count             INTEGER NOT NULL DEFAULT 0,
  conflict_count         INTEGER NOT NULL DEFAULT 0,
  baseline_missing_count INTEGER NOT NULL DEFAULT 0,
  dismissed_count        INTEGER NOT NULL DEFAULT 0,
  error_count            INTEGER NOT NULL DEFAULT 0,
  applied_count          INTEGER NOT NULL DEFAULT 0,
  failed_count           INTEGER NOT NULL DEFAULT 0,
  summary_json           TEXT,
  started_at             TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at           TEXT,
  updated_at             TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO sync_reconcile_runs_new (
  id, user_id, actor, status, total_items,
  no_changes_count, pull_count, push_count, conflict_count,
  baseline_missing_count, dismissed_count, error_count,
  applied_count, failed_count, summary_json, started_at, completed_at, updated_at
)
SELECT
  id, user_id, actor, status, total_items,
  no_changes_count, pull_count, push_count, conflict_count,
  0, 0, error_count,
  applied_count, failed_count, summary_json, started_at, completed_at, updated_at
FROM sync_reconcile_runs;

CREATE TABLE sync_reconcile_items_stage (
  id                 TEXT PRIMARY KEY,
  run_id             TEXT NOT NULL,
  user_id            TEXT NOT NULL,
  item_id            TEXT NOT NULL,
  sku_snapshot       TEXT,
  title_snapshot     TEXT,
  ebay_listing_id    TEXT,
  outcome            TEXT NOT NULL,
  diff_json          TEXT,
  field_summary_json TEXT,
  preview_token      TEXT,
  error_message      TEXT,
  apply_status       TEXT NOT NULL DEFAULT 'pending',
  apply_operation_id TEXT,
  apply_error        TEXT,
  applied_at         TEXT,
  updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO sync_reconcile_items_stage (
  id, run_id, user_id, item_id, sku_snapshot, title_snapshot, ebay_listing_id,
  outcome, diff_json, field_summary_json, preview_token, error_message,
  apply_status, apply_operation_id, apply_error, applied_at, updated_at
)
SELECT
  id, run_id, user_id, item_id, sku_snapshot, title_snapshot, ebay_listing_id,
  outcome, diff_json, NULL, preview_token, error_message,
  apply_status, apply_operation_id, apply_error, applied_at, updated_at
FROM sync_reconcile_items;

DROP TABLE sync_reconcile_items;
DROP TABLE sync_reconcile_runs;
ALTER TABLE sync_reconcile_runs_new RENAME TO sync_reconcile_runs;

CREATE INDEX idx_sync_reconcile_runs_user
  ON sync_reconcile_runs(user_id, started_at DESC);

CREATE TABLE sync_reconcile_items (
  id                 TEXT PRIMARY KEY,
  run_id             TEXT NOT NULL,
  user_id            TEXT NOT NULL,
  item_id            TEXT NOT NULL,
  sku_snapshot       TEXT,
  title_snapshot     TEXT,
  ebay_listing_id    TEXT,
  outcome            TEXT NOT NULL
                       CHECK(
                         length(outcome) > 0
                         AND substr(outcome, 1, 1) GLOB '[a-z]'
                         AND outcome NOT GLOB '*[^a-z0-9_]*'
                       ),
  diff_json          TEXT,
  field_summary_json TEXT,
  preview_token      TEXT,
  error_message      TEXT,
  apply_status       TEXT NOT NULL DEFAULT 'pending'
                       CHECK(apply_status IN ('pending', 'applying', 'applied', 'no_changes', 'conflict', 'failed', 'skipped', 'dismissed')),
  apply_operation_id TEXT,
  apply_error        TEXT,
  applied_at         TEXT,
  updated_at         TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (run_id) REFERENCES sync_reconcile_runs(id) ON DELETE CASCADE
);

INSERT INTO sync_reconcile_items (
  id, run_id, user_id, item_id, sku_snapshot, title_snapshot, ebay_listing_id,
  outcome, diff_json, field_summary_json, preview_token, error_message,
  apply_status, apply_operation_id, apply_error, applied_at, updated_at
)
SELECT
  id, run_id, user_id, item_id, sku_snapshot, title_snapshot, ebay_listing_id,
  outcome, diff_json, field_summary_json, preview_token, error_message,
  apply_status, apply_operation_id, apply_error, applied_at, updated_at
FROM sync_reconcile_items_stage;

DROP TABLE sync_reconcile_items_stage;

CREATE UNIQUE INDEX idx_sync_reconcile_items_run_item
  ON sync_reconcile_items(run_id, item_id);

CREATE INDEX idx_sync_reconcile_items_user_run
  ON sync_reconcile_items(user_id, run_id, outcome);

PRAGMA foreign_key_check;
