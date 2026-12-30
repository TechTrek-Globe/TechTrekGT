-- =============================================================================
-- Migration 0016: Finance OS admin action audit (append-only)
-- =============================================================================
-- Purpose (FIN-SEC-05): record every destructive admin action (suspend,
-- activate, verify-email, delete) with the actor resolved strictly from the
-- authenticated session. This is the append-only audit trail for the admin
-- step-up re-auth introduced in Tranche 1.
--
-- Strict positional ? bindings only (FIN-AUDIT-001). No secrets are stored.
--
-- Rollback / forward-fix plan:
--   * Forward-fix: apply this file with `wrangler d1 execute <DB> --remote --file=<path>`
--     after a full backup of finance-os-db.
--   * Rollback: `DROP TABLE IF EXISTS finance_admin_audit;` is safe because the
--     table is write-only audit data with no foreign-key dependents.
--   * Verification (read-only): run
--     `SELECT COUNT(*) FROM finance_admin_audit;`
--     and confirm 0 rows exist immediately after a clean apply.

CREATE TABLE IF NOT EXISTS finance_admin_audit (
  id            TEXT PRIMARY KEY,
  actor_user_id TEXT NOT NULL,
  target_user_id TEXT NOT NULL,
  action        TEXT NOT NULL,
  reason        TEXT,
  ip            TEXT,
  user_agent    TEXT,
  request_id    TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_finance_admin_audit_actor
  ON finance_admin_audit(actor_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_finance_admin_audit_target
  ON finance_admin_audit(target_user_id, created_at DESC);
