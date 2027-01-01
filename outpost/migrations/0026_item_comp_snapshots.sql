-- Migration 0026: Recommendation #4 - Pricing comp snapshots.
-- Strictly additive. One new table, one nullable column on market_comps, three indexes.
-- Rollback:
--   DROP INDEX IF EXISTS idx_market_comps_snapshot;
--   ALTER TABLE market_comps DROP COLUMN snapshot_id;
--   DROP INDEX IF EXISTS idx_item_comp_snapshots_user_fetched;
--   DROP INDEX IF EXISTS idx_item_comp_snapshots_user_item_fetched;
--   DROP TABLE IF EXISTS item_comp_snapshots;

CREATE TABLE IF NOT EXISTS item_comp_snapshots (
  id                      TEXT PRIMARY KEY,
  user_id                 TEXT NOT NULL,
  item_id                 TEXT NOT NULL,
  source                  TEXT NOT NULL
                            CHECK(source IN ('ebay_browse', 'ebay_insights')),
  status                  TEXT NOT NULL DEFAULT 'success'
                            CHECK(status IN ('success', 'empty', 'failed')),
  query_text              TEXT NOT NULL,
  category_id             TEXT,
  filters_json            TEXT NOT NULL DEFAULT '{}',
  http_status             INTEGER,
  error_code              TEXT,
  error_message           TEXT,
  upstream_total          INTEGER NOT NULL DEFAULT 0,
  entries_count           INTEGER NOT NULL DEFAULT 0,
  valid_count             INTEGER NOT NULL DEFAULT 0,
  excluded_own_count      INTEGER NOT NULL DEFAULT 0,
  shipping_unknown_count  INTEGER NOT NULL DEFAULT 0,
  min_landed              REAL,
  p25_landed              REAL,
  median_landed           REAL,
  p75_landed              REAL,
  max_landed              REAL,
  item_price_at_fetch     REAL,
  item_floor_at_fetch     REAL,
  subrequest_count        INTEGER NOT NULL DEFAULT 0,
  actor                   TEXT NOT NULL
                            CHECK(actor IN ('jon_ui', 'muse_api', 'system_job', 'ebay_webhook')),
  fetched_at              TEXT NOT NULL DEFAULT (datetime('now')),
  created_at              TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (item_id) REFERENCES auction_items(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_item_comp_snapshots_user_item_fetched
  ON item_comp_snapshots(user_id, item_id, fetched_at DESC);

CREATE INDEX IF NOT EXISTS idx_item_comp_snapshots_user_fetched
  ON item_comp_snapshots(user_id, fetched_at DESC);

ALTER TABLE market_comps ADD COLUMN snapshot_id TEXT;

CREATE INDEX IF NOT EXISTS idx_market_comps_snapshot
  ON market_comps(snapshot_id)
  WHERE snapshot_id IS NOT NULL;
