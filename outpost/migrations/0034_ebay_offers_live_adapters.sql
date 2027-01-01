-- Migration 0034: Rebuild ebay_offers for Tranche 2.1B live offers & watcher adapters.
-- D1-safe table-copy rebuild (no explicit BEGIN/COMMIT; Cloudflare D1 wraps --file atomically).
--
-- Changes:
--   1. Expand source CHECK to include 'ebay_offer_api'.
--   2. Add direction ('incoming' | 'outbound', backfilled from source), counter_price,
--      thread_id, shipping_est_snapshot, fees_snapshot, ad_fee_snapshot,
--      net_proceeds_snapshot, and last_synced_at.
--   3. Preserve all 19 existing columns, rows, FK cascade (user_id -> users.id),
--      and 3 existing indexes (idx_ebay_offers_user_status_exp, idx_ebay_offers_user_item,
--      idx_ebay_offers_user_source_ext).
--   4. Add idx_ebay_offers_user_dir_status for Incoming vs Pending Counter & Attention queries.
--
-- Rollback:
--   - Before new 'ebay_offer_api' rows are written: restore pre-0034 D1 Time Travel bookmark
--     or rebuild back to Migration 0025 shape.
--   - After new 'ebay_offer_api' rows are written: restore Time Travel bookmark or forward-fix.

CREATE TABLE ebay_offers_new (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL,
  source                TEXT NOT NULL DEFAULT 'manual_best_offer'
                          CHECK(source IN ('manual_best_offer', 'negotiation_api', 'ebay_offer_api')),
  direction             TEXT NOT NULL DEFAULT 'incoming'
                          CHECK(direction IN ('incoming', 'outbound')),
  external_offer_id     TEXT,
  thread_id             TEXT,
  item_id               TEXT,
  ebay_listing_id       TEXT,
  sku                   TEXT,
  title_snapshot        TEXT,
  buyer_handle          TEXT,
  offer_price           REAL NOT NULL DEFAULT 0.0,
  counter_price         REAL,
  list_price_snapshot   REAL,
  floor_price_snapshot  REAL,
  shipping_est_snapshot REAL,
  fees_snapshot         REAL,
  ad_fee_snapshot       REAL,
  net_proceeds_snapshot REAL,
  estimated_net_profit  REAL,
  quantity              INTEGER NOT NULL DEFAULT 1,
  status                TEXT NOT NULL DEFAULT 'open'
                          CHECK(status IN ('open', 'accepted', 'declined', 'countered', 'expired', 'withdrawn')),
  expires_at            TEXT,
  last_synced_at        TEXT,
  notes                 TEXT,
  created_at            TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at            TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

INSERT INTO ebay_offers_new (
  id, user_id, source, direction, external_offer_id, thread_id,
  item_id, ebay_listing_id, sku, title_snapshot, buyer_handle,
  offer_price, counter_price, list_price_snapshot, floor_price_snapshot,
  shipping_est_snapshot, fees_snapshot, ad_fee_snapshot, net_proceeds_snapshot,
  estimated_net_profit, quantity, status, expires_at, last_synced_at,
  notes, created_at, updated_at
)
SELECT
  id, user_id, source,
  CASE WHEN source = 'negotiation_api' THEN 'outbound' ELSE 'incoming' END,
  external_offer_id, NULL,
  item_id, ebay_listing_id, sku, title_snapshot, buyer_handle,
  offer_price, NULL, list_price_snapshot, floor_price_snapshot,
  NULL, NULL, NULL, NULL,
  estimated_net_profit, quantity, status, expires_at, NULL,
  notes, created_at, updated_at
FROM ebay_offers;

DROP TABLE ebay_offers;
ALTER TABLE ebay_offers_new RENAME TO ebay_offers;

CREATE INDEX IF NOT EXISTS idx_ebay_offers_user_status_exp
  ON ebay_offers(user_id, status, expires_at ASC);

CREATE INDEX IF NOT EXISTS idx_ebay_offers_user_item
  ON ebay_offers(user_id, item_id)
  WHERE item_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_ebay_offers_user_source_ext
  ON ebay_offers(user_id, source, external_offer_id)
  WHERE external_offer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ebay_offers_user_dir_status
  ON ebay_offers(user_id, direction, status, expires_at ASC);

PRAGMA foreign_key_check;
