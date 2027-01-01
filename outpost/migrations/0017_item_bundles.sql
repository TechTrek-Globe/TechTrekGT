-- Migration 0017: Non-destructive parent-child item bundling (tie items into one listing).
-- Run locally:  npx wrangler d1 execute outpost-db --local --file=./migrations/0017_item_bundles.sql
-- Run remotely: npx wrangler d1 execute outpost-db --remote --file=./migrations/0017_item_bundles.sql

ALTER TABLE auction_items ADD COLUMN bundle_parent_id TEXT;

CREATE INDEX IF NOT EXISTS idx_auction_items_bundle_parent
  ON auction_items(user_id, bundle_parent_id)
  WHERE bundle_parent_id IS NOT NULL;
