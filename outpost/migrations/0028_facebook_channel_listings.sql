-- Migration 0028: Additive multi-channel listing tracking (Recommendation #6: Facebook Marketplace)
-- Safe additive DDL only. Zero existing tables altered or dropped.
-- Mirror verbatim into outpost/auction-schema.sql.

CREATE TABLE IF NOT EXISTS channel_listings (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL,
  item_id           TEXT NOT NULL,
  channel           TEXT NOT NULL CHECK (channel IN ('facebook_marketplace')),
  channel_status    TEXT NOT NULL DEFAULT 'draft' CHECK (channel_status IN ('draft', 'active', 'pending_pickup', 'needs_delist', 'sold', 'ended')),
  external_id       TEXT,
  listing_url       TEXT,
  delivery_mode     TEXT NOT NULL DEFAULT 'local_pickup' CHECK (delivery_mode IN ('local_pickup', 'shipping', 'local_and_shipping')),
  list_price        REAL,
  est_shipping_cost REAL NOT NULL DEFAULT 0.0,
  pickup_area       TEXT,
  notes             TEXT,
  posted_at         TEXT,
  last_renewed_at   TEXT,
  ended_at          TEXT,
  sold_at           TEXT,
  sold_price        REAL,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, item_id, channel),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (item_id) REFERENCES auction_items(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_channel_listings_user_channel_status
  ON channel_listings(user_id, channel, channel_status);

CREATE INDEX IF NOT EXISTS idx_channel_listings_user_item
  ON channel_listings(user_id, item_id);

CREATE INDEX IF NOT EXISTS idx_channel_listings_user_renewed
  ON channel_listings(user_id, channel, last_renewed_at)
  WHERE channel_status = 'active';
