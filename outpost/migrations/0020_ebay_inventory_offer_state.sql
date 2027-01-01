-- Migration 0020: Additive Sell Inventory offer state columns for eBay Phase 2C writes.
-- Additive only: nullable columns plus partial indexes. No DROP, no RENAME, no rewrite of existing sku values.
-- Run locally:  npx wrangler d1 execute outpost-db --local --file=./migrations/0020_ebay_inventory_offer_state.sql
-- Run remotely: npx wrangler d1 execute outpost-db --remote --file=./migrations/0020_ebay_inventory_offer_state.sql

ALTER TABLE auction_items ADD COLUMN ebay_offer_id TEXT;
ALTER TABLE auction_items ADD COLUMN ebay_inventory_sku TEXT;
ALTER TABLE auction_items ADD COLUMN ebay_offer_synced_at TEXT;

CREATE INDEX IF NOT EXISTS idx_auction_items_ebay_offer
  ON auction_items(ebay_offer_id)
  WHERE ebay_offer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_auction_items_ebay_inventory_sku
  ON auction_items(ebay_inventory_sku)
  WHERE ebay_inventory_sku IS NOT NULL;
