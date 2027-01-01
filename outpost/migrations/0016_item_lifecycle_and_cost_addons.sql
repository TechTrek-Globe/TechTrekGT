-- Migration 0016: Item type, post-acquisition add-on costs, and invoice buyer's premium.
-- Additive only: no DROP or RENAME. Safe to run before the matching code deploys.
-- Run locally:  npx wrangler d1 execute outpost-db --local --file=./migrations/0016_item_lifecycle_and_cost_addons.sql
-- Run remotely: npx wrangler d1 execute outpost-db --remote --file=./migrations/0016_item_lifecycle_and_cost_addons.sql

ALTER TABLE auction_items ADD COLUMN item_type TEXT;
ALTER TABLE auction_items ADD COLUMN addon_cost REAL NOT NULL DEFAULT 0.0;
ALTER TABLE auction_invoices ADD COLUMN buyers_premium REAL NOT NULL DEFAULT 0.0;

CREATE INDEX IF NOT EXISTS idx_auction_items_user_type
  ON auction_items(user_id, item_type)
  WHERE item_type IS NOT NULL;

-- Idempotent backfills (only touch rows that are still unset)
UPDATE auction_items SET category = 'Other Memorabilia' WHERE category = 'Memorabilia';
UPDATE auction_items SET sport_genre = 'Baseball' WHERE sport_genre = 'MLB';

UPDATE auction_items
SET image_url = json_extract(attributes, '$.ebay_image_url')
WHERE (image_url IS NULL OR image_url = '')
  AND attributes IS NOT NULL
  AND json_valid(attributes)
  AND json_extract(attributes, '$.ebay_image_url') IS NOT NULL
  AND json_extract(attributes, '$.ebay_image_url') != '';

UPDATE auction_items
SET item_type = CASE
  WHEN COALESCE(is_vinescout, 0) = 1 THEN 'amazon_vine_retail'
  WHEN category IN ('Jersey') THEN 'autographed_apparel'
  WHEN category = 'Hat / Cap' AND (LOWER(item_name) LIKE '%signed%' OR LOWER(item_name) LIKE '%autograph%') THEN 'autographed_apparel'
  WHEN category IN ('Baseball', 'Football', 'Basketball', 'Helmet', 'Mini Helmet', 'Bat', 'Puck', 'Glove', 'Mask') THEN 'autographed_sports_equipment'
  WHEN category IN ('Guitar', 'Pickguard', 'Drumhead', 'Drum Stick') THEN 'autographed_music_instrument'
  WHEN category IN ('CD / Vinyl', 'Album Flat') THEN 'autographed_music_media'
  WHEN category IN ('Photo', 'Framed Photo', 'Poster', 'Other Memorabilia') THEN 'autographed_photo_print'
  WHEN category = 'Card' THEN 'trading_card_slab'
  ELSE 'general_resale_merchandise'
END
WHERE item_type IS NULL;
