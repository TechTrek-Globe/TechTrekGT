-- Migration 0021: Additive eBay readable username column on ebay_oauth_tokens.
-- Additive only: one nullable column. No DROP, no RENAME, no rewrite of existing ebay_user_id values.
-- ebay_user_id stays the immutable eBay userId used for GDPR MARKETPLACE_ACCOUNT_DELETION matching.
-- Run locally:  npx wrangler d1 execute outpost-db --local --file=./migrations/0021_ebay_oauth_username.sql
-- Run remotely: npx wrangler d1 execute outpost-db --remote --file=./migrations/0021_ebay_oauth_username.sql

ALTER TABLE ebay_oauth_tokens ADD COLUMN ebay_username TEXT;
