-- ============================================================
-- MIGRATION 0011: DEEP RELATIONAL NORMALIZATION (outpost-db)
-- Normalizes item images, item specs/aspects, cross-platform listing IDs,
-- and discrete eBay reconciliation fee lines.
-- ============================================================

-- 1. Normalized Multi-Image Gallery per Inventory Item
CREATE TABLE IF NOT EXISTS auction_item_images (
  item_id      TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  sort_order   INTEGER NOT NULL DEFAULT 0,
  image_url    TEXT NOT NULL,
  is_primary   INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (item_id, sort_order),
  FOREIGN KEY (item_id) REFERENCES auction_items(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_item_images_user ON auction_item_images(user_id, item_id);

-- 2. Normalized Item Specifics / Aspects & Bullet Features per Inventory Item
CREATE TABLE IF NOT EXISTS auction_item_specs (
  item_id      TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  spec_type    TEXT NOT NULL DEFAULT 'aspect' CHECK(spec_type IN ('aspect', 'feature', 'included')),
  spec_key     TEXT NOT NULL,
  spec_value   TEXT NOT NULL,
  sort_order   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (item_id, spec_type, spec_key),
  FOREIGN KEY (item_id) REFERENCES auction_items(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_item_specs_item ON auction_item_specs(item_id, spec_type, sort_order);

-- 3. Normalized Cross-Platform Listing Identifiers
CREATE TABLE IF NOT EXISTS auction_item_platform_listings (
  item_id              TEXT NOT NULL,
  user_id              TEXT NOT NULL,
  platform_name        TEXT NOT NULL,
  external_listing_id  TEXT NOT NULL,
  listing_url          TEXT,
  status               TEXT NOT NULL DEFAULT 'Listed',
  synced_at            TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (item_id, platform_name),
  FOREIGN KEY (item_id) REFERENCES auction_items(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_item_plat_listings_ext
  ON auction_item_platform_listings(platform_name, external_listing_id);

-- 4. Normalized eBay Order Fee Breakdown Lines
CREATE TABLE IF NOT EXISTS ebay_reconciliation_fee_lines (
  id                 TEXT PRIMARY KEY,
  reconciliation_id  TEXT NOT NULL,
  sale_id            TEXT NOT NULL,
  user_id            TEXT NOT NULL,
  ebay_order_id      TEXT NOT NULL,
  transaction_type   TEXT NOT NULL,
  fee_type           TEXT NOT NULL,
  amount             REAL NOT NULL DEFAULT 0.0,
  description        TEXT,
  occurred_at        TEXT,
  FOREIGN KEY (reconciliation_id) REFERENCES ebay_fee_reconciliations(id) ON DELETE CASCADE,
  FOREIGN KEY (sale_id) REFERENCES auction_sales(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_recon_fee_lines_recon ON ebay_reconciliation_fee_lines(reconciliation_id);
CREATE INDEX IF NOT EXISTS idx_recon_fee_lines_order ON ebay_reconciliation_fee_lines(ebay_order_id);

