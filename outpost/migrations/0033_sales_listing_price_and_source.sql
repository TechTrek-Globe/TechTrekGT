-- Migration 0033: Add listing_price_at_sale and sale_price_source to auction_sales
-- Purpose: Preserve display-only asking price at time of sale separate from gross_sale_price
-- (the only price used in profit math) and track sale price provenance.
-- Note: Migration 0033 is allocated to this change; reserve 0034 for deferred ebay_offers rebuild.
-- D1-safe: additive ALTER TABLE + idempotent UPDATEs, no explicit BEGIN/COMMIT.

ALTER TABLE auction_sales ADD COLUMN listing_price_at_sale REAL;
ALTER TABLE auction_sales ADD COLUMN sale_price_source TEXT CHECK (sale_price_source IS NULL OR sale_price_source IN ('ebay_order', 'manual', 'legacy'));

-- Backfill listing_price_at_sale from auction_items.current_list_price where known, else NULL.
-- Never overwrite gross_sale_price during backfill.
UPDATE auction_sales
SET listing_price_at_sale = (
  SELECT CASE WHEN i.current_list_price > 0 THEN i.current_list_price ELSE NULL END
  FROM auction_items i
  WHERE i.id = auction_sales.item_id
)
WHERE listing_price_at_sale IS NULL;

-- Backfill sale_price_source based on eBay order linkage and reconciliation state.
UPDATE auction_sales
SET sale_price_source = CASE
  WHEN ebay_order_id IS NOT NULL AND TRIM(ebay_order_id) != '' AND fee_reconciled_at IS NOT NULL THEN 'ebay_order'
  WHEN ebay_order_id IS NULL OR TRIM(ebay_order_id) = '' THEN 'manual'
  ELSE 'legacy'
END
WHERE sale_price_source IS NULL;
