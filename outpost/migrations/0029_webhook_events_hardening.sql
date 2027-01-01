-- Migration 0029: Webhooks Hardening & Idempotent Event Ingestion (Recommendation #7)
-- Strictly additive: zero ALTER TABLE or table rebuilds; ebay_webhook_events remains intact.

CREATE TABLE IF NOT EXISTS webhook_events (
  id                  TEXT PRIMARY KEY,
  provider            TEXT NOT NULL DEFAULT 'ebay',
  delivery_id         TEXT NOT NULL,
  topic               TEXT NOT NULL,
  api_version         TEXT NOT NULL DEFAULT 'legacy',
  signature_scheme    TEXT NOT NULL DEFAULT 'unknown',
  verification_status TEXT NOT NULL,
  processing_outcome  TEXT NOT NULL DEFAULT 'received',
  http_status         INTEGER NOT NULL DEFAULT 200,
  payload_sha256      TEXT NOT NULL,
  ebay_item_id        TEXT,
  ebay_order_id       TEXT,
  event_timestamp     TEXT,
  error_message       TEXT,
  received_at         TEXT NOT NULL DEFAULT (datetime('now')),
  processed_at        TEXT,
  UNIQUE(provider, delivery_id)
);

CREATE INDEX IF NOT EXISTS idx_webhook_events_provider_received
  ON webhook_events(provider, received_at DESC);

CREATE INDEX IF NOT EXISTS idx_webhook_events_status_received
  ON webhook_events(verification_status, received_at DESC);

CREATE INDEX IF NOT EXISTS idx_webhook_events_payload_hash
  ON webhook_events(provider, payload_sha256);
