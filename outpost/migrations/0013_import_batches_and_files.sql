-- ============================================================
-- MIGRATION 0013: IMPORT BATCHES & FILE ARCHIVING (outpost-db)
-- Persists import batch metadata, chunked raw PDF/XLS/CSV payloads,
-- indexes batch lookups, and backfills legacy import_batch_id rows.
-- ============================================================

CREATE TABLE IF NOT EXISTS import_batches (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL,
  source_type      TEXT NOT NULL DEFAULT 'xlsx'
                     CHECK(source_type IN ('pdf', 'xlsx', 'xls', 'csv', 'manual_batch', 'legacy_batch')),
  file_name        TEXT,
  mime_type        TEXT,
  file_size        INTEGER NOT NULL DEFAULT 0,
  file_sha256      TEXT,
  strategy         TEXT NOT NULL DEFAULT 'append'
                     CHECK(strategy IN ('append', 'replace')),
  invoice_count    INTEGER NOT NULL DEFAULT 0,
  item_count       INTEGER NOT NULL DEFAULT 0,
  sale_count       INTEGER NOT NULL DEFAULT 0,
  comp_count       INTEGER NOT NULL DEFAULT 0,
  total_cost_basis REAL NOT NULL DEFAULT 0.0,
  has_file_blob    INTEGER NOT NULL DEFAULT 0,
  status           TEXT NOT NULL DEFAULT 'completed'
                     CHECK(status IN ('completed', 'rolled_back')),
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_import_batches_user_created
  ON import_batches(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS import_batch_file_chunks (
  batch_id    TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  data        TEXT NOT NULL,
  PRIMARY KEY (batch_id, chunk_index),
  FOREIGN KEY (batch_id) REFERENCES import_batches(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_auction_invoices_batch
  ON auction_invoices(user_id, import_batch_id)
  WHERE import_batch_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_auction_items_batch
  ON auction_items(user_id, import_batch_id)
  WHERE import_batch_id IS NOT NULL;

INSERT OR IGNORE INTO import_batches (
  id, user_id, source_type, file_name, mime_type, file_size,
  strategy, invoice_count, item_count, sale_count, comp_count,
  total_cost_basis, has_file_blob, status, created_at
)
SELECT
  b.batch_id AS id,
  b.user_id AS user_id,
  'legacy_batch' AS source_type,
  NULL AS file_name,
  NULL AS mime_type,
  0 AS file_size,
  'append' AS strategy,
  (SELECT COUNT(*) FROM auction_invoices inv WHERE inv.user_id = b.user_id AND inv.import_batch_id = b.batch_id) AS invoice_count,
  (SELECT COUNT(*) FROM auction_items it WHERE it.user_id = b.user_id AND it.import_batch_id = b.batch_id) AS item_count,
  (SELECT COUNT(*) FROM auction_sales s WHERE s.user_id = b.user_id AND s.import_batch_id = b.batch_id) AS sale_count,
  (SELECT COUNT(*) FROM auction_comps c WHERE c.user_id = b.user_id AND c.import_batch_id = b.batch_id) AS comp_count,
  COALESCE((SELECT ROUND(SUM(COALESCE(it.true_total_cost, 0)), 2) FROM auction_items it WHERE it.user_id = b.user_id AND it.import_batch_id = b.batch_id), 0.0) AS total_cost_basis,
  0 AS has_file_blob,
  'completed' AS status,
  COALESCE(
    (SELECT MIN(inv.created_at) FROM auction_invoices inv WHERE inv.user_id = b.user_id AND inv.import_batch_id = b.batch_id),
    (SELECT MIN(it.created_at) FROM auction_items it WHERE it.user_id = b.user_id AND it.import_batch_id = b.batch_id),
    datetime('now')
  ) AS created_at
FROM (
  SELECT DISTINCT import_batch_id AS batch_id, user_id FROM auction_invoices WHERE import_batch_id IS NOT NULL AND TRIM(import_batch_id) != ''
  UNION
  SELECT DISTINCT import_batch_id AS batch_id, user_id FROM auction_items WHERE import_batch_id IS NOT NULL AND TRIM(import_batch_id) != ''
) b;
