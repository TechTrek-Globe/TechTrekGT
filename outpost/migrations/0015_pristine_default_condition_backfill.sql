-- Data-only backfill: Pristine Auction items default to Like New unless game/stage used.
-- Idempotent and non-destructive: never overwrites an existing item_condition.

UPDATE auction_items
SET source_vendor = 'Pristine Auction'
WHERE (source_vendor IS NULL OR TRIM(source_vendor) = '')
  AND COALESCE(is_vinescout, 0) = 0
  AND invoice_id IN (
    SELECT id FROM auction_invoices
    WHERE LOWER(COALESCE(description, '')) LIKE '%pristine%'
       OR LOWER(COALESCE(invoice_ref, '')) LIKE '%pristine%'
       OR invoice_ref GLOB '[0-9][0-9][0-9][0-9][0-9][0-9]*'
  );

UPDATE auction_items
SET item_condition = 'Authentic Used / Game-Used', updated_at = datetime('now')
WHERE source_vendor = 'Pristine Auction'
  AND (item_condition IS NULL OR TRIM(item_condition) = '')
  AND TRIM(COALESCE(json_extract(CASE WHEN json_valid(attributes) THEN attributes ELSE '{}' END, '$.condition'), '')) = ''
  AND (
    LOWER(COALESCE(item_subtype, '')) LIKE '%game-used%'
    OR LOWER(item_name || ' ' || COALESCE(condition_notes, '')) LIKE '%game used%'
    OR LOWER(item_name || ' ' || COALESCE(condition_notes, '')) LIKE '%game-used%'
    OR LOWER(item_name || ' ' || COALESCE(condition_notes, '')) LIKE '%game worn%'
    OR LOWER(item_name || ' ' || COALESCE(condition_notes, '')) LIKE '%game-worn%'
    OR LOWER(item_name || ' ' || COALESCE(condition_notes, '')) LIKE '%stage played%'
    OR LOWER(item_name || ' ' || COALESCE(condition_notes, '')) LIKE '%stage-played%'
    OR LOWER(item_name || ' ' || COALESCE(condition_notes, '')) LIKE '%actual played%'
    OR LOWER(item_name || ' ' || COALESCE(condition_notes, '')) LIKE '%used drumstick%'
    OR LOWER(item_name || ' ' || COALESCE(condition_notes, '')) LIKE '%used drum stick%'
  );

UPDATE auction_items
SET item_condition = 'Like New', updated_at = datetime('now')
WHERE source_vendor = 'Pristine Auction'
  AND (item_condition IS NULL OR TRIM(item_condition) = '')
  AND TRIM(COALESCE(json_extract(CASE WHEN json_valid(attributes) THEN attributes ELSE '{}' END, '$.condition'), '')) = '';
