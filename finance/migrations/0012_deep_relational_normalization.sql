-- =============================================================================
-- Migration 0012: Deep Relational Normalization for Finance OS (finance-os-db)
-- Promotes scalar fields, normalizes statement rows, splits, widgets & categories
-- =============================================================================

-- 1. Promote explicit scalar columns
ALTER TABLE finance_accounts ADD COLUMN starting_balance REAL DEFAULT 0.0;
ALTER TABLE finance_accounts ADD COLUMN extra_starting_balance REAL DEFAULT 0.0;
ALTER TABLE finance_accounts ADD COLUMN balance_as_of_date TEXT;
ALTER TABLE finance_accounts ADD COLUMN start_date TEXT;
ALTER TABLE finance_accounts ADD COLUMN ledger_mode TEXT DEFAULT 'auto';
ALTER TABLE finance_accounts ADD COLUMN is_archived INTEGER NOT NULL DEFAULT 0;

ALTER TABLE finance_bills ADD COLUMN bank_match_names TEXT DEFAULT '[]';

ALTER TABLE finance_transactions ADD COLUMN person_id TEXT;
ALTER TABLE finance_transactions ADD COLUMN is_other INTEGER NOT NULL DEFAULT 0;

ALTER TABLE finance_line_items ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;

ALTER TABLE finance_funding_goals ADD COLUMN contributor_id TEXT;
ALTER TABLE finance_funding_goals ADD COLUMN frequency TEXT DEFAULT 'monthly';
ALTER TABLE finance_funding_goals ADD COLUMN amount_per_pay REAL DEFAULT 0.0;

-- 2. Normalized Bank Statement Comparison Rows (replaces 69 KB importedLedgerRows JSON blob)
CREATE TABLE IF NOT EXISTS finance_account_statement_rows (
  ledger_id     TEXT NOT NULL,
  account_id    TEXT NOT NULL,
  date_key      TEXT NOT NULL,
  reg_beg       REAL,
  extra_beg     REAL,
  total_beg     REAL,
  reg_end       REAL,
  extra_end     REAL,
  total_end     REAL,
  bank_balance  REAL,
  extra_json    TEXT DEFAULT '{}',
  PRIMARY KEY (ledger_id, account_id, date_key)
);
CREATE INDEX IF NOT EXISTS idx_finance_stmt_rows_acct
  ON finance_account_statement_rows(ledger_id, account_id);

-- 3. Normalized Bill Splits Junction Table
CREATE TABLE IF NOT EXISTS finance_bill_splits (
  ledger_id   TEXT NOT NULL,
  bill_id     TEXT NOT NULL,
  person_id   TEXT NOT NULL,
  percentage  REAL NOT NULL DEFAULT 0.0,
  PRIMARY KEY (ledger_id, bill_id, person_id)
);
CREATE INDEX IF NOT EXISTS idx_finance_bill_splits_ledger
  ON finance_bill_splits(ledger_id, bill_id);

-- 4. Normalized Earner Account Allocations Junction Table
CREATE TABLE IF NOT EXISTS finance_person_allocations (
  ledger_id         TEXT NOT NULL,
  person_id         TEXT NOT NULL,
  account_id        TEXT NOT NULL,
  allocation_value  REAL NOT NULL DEFAULT 0.0,
  PRIMARY KEY (ledger_id, person_id, account_id)
);
CREATE INDEX IF NOT EXISTS idx_finance_person_alloc_ledger
  ON finance_person_allocations(ledger_id, person_id);

-- 5. Normalized Account Savings & Overflow Splits Junction Table
CREATE TABLE IF NOT EXISTS finance_account_splits (
  ledger_id   TEXT NOT NULL,
  account_id  TEXT NOT NULL,
  split_type  TEXT NOT NULL CHECK(split_type IN ('save_extra', 'overflow')),
  person_id   TEXT NOT NULL,
  percentage  REAL NOT NULL DEFAULT 0.0,
  PRIMARY KEY (ledger_id, account_id, split_type, person_id)
);
CREATE INDEX IF NOT EXISTS idx_finance_acct_splits_ledger
  ON finance_account_splits(ledger_id, account_id);

-- 6. Normalized Dashboard Widgets Table
CREATE TABLE IF NOT EXISTS finance_dashboard_widgets (
  ledger_id    TEXT NOT NULL,
  id           TEXT NOT NULL,
  title        TEXT NOT NULL DEFAULT '',
  description  TEXT DEFAULT '',
  category     TEXT DEFAULT '',
  visible      INTEGER NOT NULL DEFAULT 1,
  width        TEXT DEFAULT 'full',
  sort_order   INTEGER NOT NULL DEFAULT 0,
  extra_json   TEXT DEFAULT '{}',
  PRIMARY KEY (ledger_id, id)
);
CREATE INDEX IF NOT EXISTS idx_finance_widgets_ledger
  ON finance_dashboard_widgets(ledger_id, sort_order);

-- 7. Normalized Custom Categories Table
CREATE TABLE IF NOT EXISTS finance_categories (
  ledger_id    TEXT NOT NULL,
  id           TEXT NOT NULL,
  name         TEXT NOT NULL,
  sort_order   INTEGER NOT NULL DEFAULT 0,
  extra_json   TEXT DEFAULT '{}',
  PRIMARY KEY (ledger_id, id)
);
CREATE INDEX IF NOT EXISTS idx_finance_categories_ledger
  ON finance_categories(ledger_id, sort_order);

-- 8. Backfill promoted scalar fields from existing extra_json
UPDATE finance_accounts SET
  starting_balance = COALESCE(CAST(json_extract(extra_json, '$.startingBalance') AS REAL), 0.0),
  extra_starting_balance = COALESCE(CAST(json_extract(extra_json, '$.extraStartingBalance') AS REAL), 0.0),
  balance_as_of_date = json_extract(extra_json, '$.balanceAsOfDate'),
  start_date = json_extract(extra_json, '$.startDate'),
  ledger_mode = COALESCE(json_extract(extra_json, '$.ledgerMode'), 'auto'),
  is_archived = CASE WHEN json_extract(extra_json, '$.isArchived') = 1 OR json_extract(extra_json, '$.isArchived') = true THEN 1 ELSE 0 END
WHERE extra_json IS NOT NULL AND extra_json != '{}';

UPDATE finance_bills SET
  bank_match_names = COALESCE(json_extract(extra_json, '$.bankMatchNames'), '[]')
WHERE extra_json IS NOT NULL AND extra_json != '{}' AND json_extract(extra_json, '$.bankMatchNames') IS NOT NULL;

UPDATE finance_transactions SET
  person_id = json_extract(extra_json, '$.personId'),
  is_other = CASE WHEN json_extract(extra_json, '$.isOther') = 1 OR json_extract(extra_json, '$.isOther') = true THEN 1 ELSE 0 END
WHERE extra_json IS NOT NULL AND extra_json != '{}';

UPDATE finance_line_items SET
  updated_at = COALESCE(CAST(json_extract(extra_json, '$.updatedAt') AS INTEGER), 0)
WHERE extra_json IS NOT NULL AND extra_json != '{}' AND json_extract(extra_json, '$.updatedAt') IS NOT NULL;

UPDATE finance_funding_goals SET
  contributor_id = COALESCE(json_extract(extra_json, '$.contributorId'), json_extract(extra_json, '$.personId')),
  frequency = COALESCE(json_extract(extra_json, '$.frequency'), 'monthly'),
  amount_per_pay = COALESCE(CAST(json_extract(extra_json, '$.amountPerPay') AS REAL), 0.0)
WHERE extra_json IS NOT NULL AND extra_json != '{}';

