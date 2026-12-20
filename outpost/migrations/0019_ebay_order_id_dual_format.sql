-- Migration 0019: Additive dual-format eBay order ID columns for the Sell Fulfillment API migration.
-- Additive only: nullable columns plus an index. No DROP, no RENAME, no rewrite of existing ebay_order_id values.
-- Run locally:  npx wrangler d1 execute outpost-db --local --file=./migrations/0019_ebay_order_id_dual_format.sql
-- Run remotely: npx wrangler d1 execute outpost-db --remote --file=./migrations/0019_ebay_order_id_dual_format.sql

ALTER TABLE auction_sales ADD COLUMN ebay_order_id_legacy TEXT;
ALTER TABLE auction_sales ADD COLUMN ebay_order_id_source TEXT;

ALTER TABLE ebay_fee_reconciliations ADD COLUMN ebay_order_id_legacy TEXT;
ALTER TABLE ebay_reconciliation_fee_lines ADD COLUMN ebay_order_id_legacy TEXT;

CREATE INDEX IF NOT EXISTS idx_auction_sales_ebay_order_legacy
  ON auction_sales(ebay_order_id_legacy)
  WHERE ebay_order_id_legacy IS NOT NULL;
