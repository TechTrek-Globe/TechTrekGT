-- Migration 0030: Per-pipeline freshness timestamps on outpost_sync_settings
-- Additive only: 8 nullable TEXT columns. Zero DROP/rename, zero table rebuilds.
-- Run locally:  npx wrangler d1 execute outpost-db --local --file=./migrations/0030_sync_pipeline_freshness.sql
-- Run remotely: npx wrangler d1 execute outpost-db --remote --file=./migrations/0030_sync_pipeline_freshness.sql

ALTER TABLE outpost_sync_settings ADD COLUMN last_operations_sync_at TEXT;
ALTER TABLE outpost_sync_settings ADD COLUMN last_operations_sync_status TEXT;
ALTER TABLE outpost_sync_settings ADD COLUMN last_reconcile_at TEXT;
ALTER TABLE outpost_sync_settings ADD COLUMN last_reconcile_status TEXT;
ALTER TABLE outpost_sync_settings ADD COLUMN last_attention_run_at TEXT;
ALTER TABLE outpost_sync_settings ADD COLUMN last_attention_run_status TEXT;
ALTER TABLE outpost_sync_settings ADD COLUMN last_sync_all_at TEXT;
ALTER TABLE outpost_sync_settings ADD COLUMN last_sync_all_status TEXT;
