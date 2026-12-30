-- =============================================================================
-- Migration 0013: Delta Sync Constraints (FIX-31)
-- Enables atomic targeted ON CONFLICT(ledger_id, field_key) upserts for finance_daily_matrix
-- =============================================================================

CREATE UNIQUE INDEX IF NOT EXISTS idx_finance_daily_matrix_ledger_field
  ON finance_daily_matrix(ledger_id, field_key);

