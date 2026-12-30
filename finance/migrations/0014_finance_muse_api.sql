-- =============================================================================
-- Migration 0014: Finance OS MUSE API v1 (audit + idempotency + optimistic concurrency)
-- =============================================================================
-- Append-only API audit log backing GET /finance/api/audit and Idempotency-Key replay.
-- Strict positional ? bindings only (FIN-AUDIT-001). No raw API keys are ever stored.

CREATE TABLE IF NOT EXISTS finance_api_audit (
  id              TEXT PRIMARY KEY,
  ledger_id       TEXT NOT NULL,
  user_id         TEXT NOT NULL,
  api_key_id      TEXT,
  actor           TEXT NOT NULL DEFAULT 'muse_api',
  operation       TEXT NOT NULL,
  endpoint        TEXT,
  record_ids_json TEXT DEFAULT '[]',
  before_json     TEXT,
  after_json      TEXT,
  reason          TEXT,
  idempotency_key TEXT,
  payload_hash    TEXT,
  response_json   TEXT,
  result          TEXT NOT NULL DEFAULT 'applied',
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_finance_api_audit_ledger
  ON finance_api_audit(ledger_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_finance_api_audit_idem
  ON finance_api_audit(ledger_id, operation, idempotency_key);

-- Optimistic concurrency token for PATCH /finance/api/transactions/{id}.
ALTER TABLE finance_transactions ADD COLUMN updated_at_ms INTEGER NOT NULL DEFAULT 0;
