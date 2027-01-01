-- ============================================================
-- MIGRATION 0012: REPRICING & CHANNEL ROUTING INTELLIGENCE (outpost-db)
-- Adds tracking columns for aging inventory decay, automated
-- repricing schedules, and locked price protection.
-- ============================================================

ALTER TABLE auction_items ADD COLUMN original_list_price REAL;
ALTER TABLE auction_items ADD COLUMN last_repriced_at TEXT;
ALTER TABLE auction_items ADD COLUMN reprice_locked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE auction_items ADD COLUMN reprice_tier TEXT;

CREATE INDEX IF NOT EXISTS idx_auction_items_reprice
  ON auction_items(user_id, status, reprice_locked, date_listed);
