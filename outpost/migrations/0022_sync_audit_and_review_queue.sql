-- Migration 0022: Append-only sync_audit log and reload-persistent reconcile review queue.
-- Additive only. No existing tables or columns are modified or dropped.
-- Rollback: DROP TABLE IF EXISTS sync_reconcile_items; DROP TABLE IF EXISTS sync_reconcile_runs;
--           DROP TRIGGER IF EXISTS trg_sync_audit_no_update; DROP TRIGGER IF EXISTS trg_sync_audit_no_delete;
--           DROP TABLE IF EXISTS sync_audit;

-- ============================================================
-- 1. APPEND-ONLY AUDIT LOG (survives item deletion: no FK cascade)
-- ============================================================
CREATE TABLE IF NOT EXISTS sync_audit (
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
                        CHECK(operation IN (
                          'pull_from_ebay',
                          'push_to_ebay',
                          'publish_to_ebay',
                          'reconcile',
                          'pull_ebay_fees',
                          'pull_ebay_analytics',
                          'pull_ebay_listings_cache',
                          'pull_item_image',
                          'migrate_listing',
                          'local_edit',
                          'bulk_update',
                          'reprice_apply',
                          'sale_create',
                          'sale_update',
                          'sale_delete',
                          'platform_listing_change',
                          'undo'
                        )),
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

-- Immutability triggers: enforce append-only behavior inside SQLite.
CREATE TRIGGER IF NOT EXISTS trg_sync_audit_no_update
BEFORE UPDATE ON sync_audit
BEGIN
  SELECT RAISE(ABORT, 'sync_audit is append-only and immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_sync_audit_no_delete
BEFORE DELETE ON sync_audit
BEGIN
  SELECT RAISE(ABORT, 'sync_audit is append-only and immutable');
END;

-- Item history, global activity, operation pairing, undo lookup, and actor/operation filters.
CREATE INDEX IF NOT EXISTS idx_sync_audit_item_history
  ON sync_audit(user_id, item_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_sync_audit_global_activity
  ON sync_audit(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_sync_audit_operation_id
  ON sync_audit(user_id, operation_id);

CREATE INDEX IF NOT EXISTS idx_sync_audit_undo_of
  ON sync_audit(user_id, undo_of)
  WHERE undo_of IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_sync_audit_actor_op
  ON sync_audit(user_id, actor, operation, created_at DESC);

-- Unique idempotency scope: user + operation + idempotency_key (+ phase so intent and outcome pair cleanly).
CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_audit_idempotency
  ON sync_audit(user_id, operation, idempotency_key, phase)
  WHERE idempotency_key IS NOT NULL AND idempotency_key != '';

-- ============================================================
-- 2. RECONCILE REVIEW QUEUE (reload-persistent sync-all review state)
-- ============================================================
CREATE TABLE IF NOT EXISTS sync_reconcile_runs (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL,
  actor             TEXT NOT NULL
                      CHECK(actor IN ('jon_ui', 'muse_api', 'system_job', 'ebay_webhook')),
  status            TEXT NOT NULL DEFAULT 'reviewed'
                      CHECK(status IN ('running', 'reviewed', 'partial', 'completed', 'failed')),
  total_items       INTEGER NOT NULL DEFAULT 0,
  no_changes_count  INTEGER NOT NULL DEFAULT 0,
  pull_count        INTEGER NOT NULL DEFAULT 0,
  push_count        INTEGER NOT NULL DEFAULT 0,
  conflict_count    INTEGER NOT NULL DEFAULT 0,
  error_count       INTEGER NOT NULL DEFAULT 0,
  applied_count     INTEGER NOT NULL DEFAULT 0,
  failed_count      INTEGER NOT NULL DEFAULT 0,
  summary_json      TEXT,
  started_at        TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at      TEXT,
  updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_sync_reconcile_runs_user
  ON sync_reconcile_runs(user_id, started_at DESC);

CREATE TABLE IF NOT EXISTS sync_reconcile_items (
  id                 TEXT PRIMARY KEY,
  run_id             TEXT NOT NULL,
  user_id            TEXT NOT NULL,
  item_id            TEXT NOT NULL,
  sku_snapshot       TEXT,
  title_snapshot     TEXT,
  ebay_listing_id    TEXT,
  outcome            TEXT NOT NULL
                       CHECK(outcome IN ('no_changes', 'pull_available', 'push_available', 'conflict', 'error')),
  diff_json          TEXT,
  preview_token      TEXT,
  error_message      TEXT,
  apply_status       TEXT NOT NULL DEFAULT 'pending'
                       CHECK(apply_status IN ('pending', 'applying', 'applied', 'no_changes', 'conflict', 'failed', 'skipped')),
  apply_operation_id TEXT,
  apply_error        TEXT,
  applied_at         TEXT,
  updated_at         TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (run_id) REFERENCES sync_reconcile_runs(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_reconcile_items_run_item
  ON sync_reconcile_items(run_id, item_id);

CREATE INDEX IF NOT EXISTS idx_sync_reconcile_items_user_run
  ON sync_reconcile_items(user_id, run_id, outcome);
