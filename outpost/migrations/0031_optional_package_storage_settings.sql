-- Migration 0031: Optional Shipping Package and Storage Bin tracking toggles on outpost_sync_settings
-- Additive only: 2 INTEGER NOT NULL DEFAULT 1 columns. Zero DROP/rename, zero table rebuilds.
-- Run locally:  npx wrangler d1 execute outpost-db --local --file=./migrations/0031_optional_package_storage_settings.sql
-- Run remotely: npx wrangler d1 execute outpost-db --remote --file=./migrations/0031_optional_package_storage_settings.sql

ALTER TABLE outpost_sync_settings ADD COLUMN track_shipping_package INTEGER NOT NULL DEFAULT 1;
ALTER TABLE outpost_sync_settings ADD COLUMN track_storage_location INTEGER NOT NULL DEFAULT 1;
