-- Migration 0014: Product-Specific Item Detail, Prep, Framing, Auth Tier & Condition Fields
-- Adds 8 lean, high-signal operational/valuation columns to auction_items
-- and a partial covering index for non-Ready prep workflow queries.
-- Run locally:  npx wrangler d1 execute outpost-db --local --file=./migrations/0014_item_detail_fields.sql
-- Run remotely: npx wrangler d1 execute outpost-db --remote --file=./migrations/0014_item_detail_fields.sql

ALTER TABLE auction_items ADD COLUMN item_subtype TEXT;
ALTER TABLE auction_items ADD COLUMN item_condition TEXT;
ALTER TABLE auction_items ADD COLUMN condition_notes TEXT;
ALTER TABLE auction_items ADD COLUMN auth_type TEXT;
ALTER TABLE auction_items ADD COLUMN prep_status TEXT NOT NULL DEFAULT 'Ready';
ALTER TABLE auction_items ADD COLUMN framing_status TEXT;
ALTER TABLE auction_items ADD COLUMN source_vendor TEXT;
ALTER TABLE auction_items ADD COLUMN storage_location TEXT;

CREATE INDEX IF NOT EXISTS idx_auction_items_prep_status
  ON auction_items(user_id, prep_status)
  WHERE prep_status IS NOT NULL AND prep_status != 'Ready';
