-- Migration 0032: Expand ebay_post_order_cases CHECK constraints for Tranche 2.6B
-- (Buyer Requests Inbox read-only live sync across all 4 eBay families).
--
-- Changes (table-copy rebuild, D1-safe without explicit BEGIN/COMMIT because
-- Cloudflare D1 wraps --file execution atomically):
--   1. Expand case_source CHECK to include:
--      'post_order_cancel', 'post_order_inquiry', 'fulfillment_payment_dispute'
--   2. Expand case_type CHECK to include:
--      'inquiry'
--   3. Preserve all existing rows, columns, defaults, UNIQUE constraint, FK cascade,
--      and both indexes (idx_ebay_cases_user_status, idx_ebay_cases_user_order).
--
-- Rollback:
--   - Before new family rows are written: restore pre-0032 D1 Time Travel bookmark
--     or rebuild table with original 0025 CHECK constraints.
--   - After new family rows are written: forward-fix only.

CREATE TABLE ebay_post_order_cases_new (
  id                   TEXT PRIMARY KEY,
  user_id              TEXT NOT NULL,
  case_source          TEXT NOT NULL
                         CHECK(case_source IN ('fulfillment_cancel', 'fulfillment_refund', 'finances_refund', 'finances_dispute', 'post_order_return', 'post_order_cancel', 'post_order_inquiry', 'fulfillment_payment_dispute', 'manual')),
  external_case_id     TEXT NOT NULL,
  case_type            TEXT NOT NULL
                         CHECK(case_type IN ('return', 'cancellation', 'inquiry', 'refund', 'dispute')),
  ebay_order_id        TEXT,
  sale_id              TEXT,
  item_id              TEXT,
  buyer_handle         TEXT,
  case_status          TEXT NOT NULL DEFAULT 'OPEN',
  requires_action      INTEGER NOT NULL DEFAULT 0,
  reason               TEXT,
  claim_amount         REAL NOT NULL DEFAULT 0.0,
  refund_amount        REAL NOT NULL DEFAULT 0.0,
  currency             TEXT NOT NULL DEFAULT 'USD',
  response_due_at      TEXT,
  opened_at            TEXT,
  closed_at            TEXT,
  local_reconciled_at  TEXT,
  raw_summary_json     TEXT NOT NULL DEFAULT '{}',
  synced_at            TEXT NOT NULL DEFAULT (datetime('now')),
  created_at           TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at           TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, case_source, external_case_id),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

INSERT INTO ebay_post_order_cases_new (
  id, user_id, case_source, external_case_id, case_type,
  ebay_order_id, sale_id, item_id, buyer_handle,
  case_status, requires_action, reason, claim_amount, refund_amount,
  currency, response_due_at, opened_at, closed_at, local_reconciled_at,
  raw_summary_json, synced_at, created_at, updated_at
)
SELECT
  id, user_id, case_source, external_case_id, case_type,
  ebay_order_id, sale_id, item_id, buyer_handle,
  case_status, requires_action, reason, claim_amount, refund_amount,
  currency, response_due_at, opened_at, closed_at, local_reconciled_at,
  raw_summary_json, synced_at, created_at, updated_at
FROM ebay_post_order_cases;

DROP TABLE ebay_post_order_cases;
ALTER TABLE ebay_post_order_cases_new RENAME TO ebay_post_order_cases;

CREATE INDEX IF NOT EXISTS idx_ebay_cases_user_status
  ON ebay_post_order_cases(user_id, case_status, requires_action DESC, response_due_at ASC);

CREATE INDEX IF NOT EXISTS idx_ebay_cases_user_order
  ON ebay_post_order_cases(user_id, ebay_order_id)
  WHERE ebay_order_id IS NOT NULL;

PRAGMA foreign_key_check;
