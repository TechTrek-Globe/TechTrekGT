-- Prestine Auction Tracker -- D1 Schema
-- Run: npm run db:migrate (remote) or npm run db:migrate:local (local)
-- Initializes users and auction_* tables in the dedicated outpost-db database.

-- ============================================================
-- USERS (Identity, Authentication, and Session State)
-- ============================================================
CREATE TABLE IF NOT EXISTS users (
  id                    TEXT PRIMARY KEY,
  email                 TEXT UNIQUE NOT NULL COLLATE NOCASE,
  password_hash         TEXT NOT NULL,
  name                  TEXT NOT NULL,
  status                TEXT NOT NULL DEFAULT 'Active',
  security_question     TEXT,
  security_answer_hash  TEXT,
  role                  TEXT NOT NULL DEFAULT 'user',
  token_version         INTEGER NOT NULL DEFAULT 1,
  email_verified        INTEGER NOT NULL DEFAULT 0,
  email_verified_at     TEXT,
  pending_email         TEXT,
  is_admin              INTEGER NOT NULL DEFAULT 0,
  api_key_enabled       INTEGER NOT NULL DEFAULT 0,
  amazon_api_token      TEXT,
  amazon_api_token_hash TEXT,
  force_password_reset  INTEGER NOT NULL DEFAULT 0,
  created_app           TEXT,
  sign_in_count         INTEGER NOT NULL DEFAULT 0,
  created_at            TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at            TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE INDEX IF NOT EXISTS idx_users_status ON users(status);

-- ============================================================
-- AUCTION INVOICES (purchase batches)
-- ============================================================
CREATE TABLE IF NOT EXISTS auction_invoices (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  invoice_ref   TEXT NOT NULL,
  description   TEXT,
  base_total    REAL NOT NULL DEFAULT 0.0,
  discount      REAL NOT NULL DEFAULT 0.0,
  shipping      REAL NOT NULL DEFAULT 0.0,
  tax           REAL NOT NULL DEFAULT 0.0,
  date_acquired TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_auction_invoices_user ON auction_invoices(user_id);

-- ============================================================
-- AUCTION ITEMS (signed memorabilia pieces)
-- ============================================================
CREATE TABLE IF NOT EXISTS auction_items (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL,
  invoice_id            TEXT NOT NULL,

  item_name             TEXT NOT NULL,
  category              TEXT,
  sport_genre           TEXT,
  athlete_person        TEXT,
  authenticator         TEXT,
  cert_number           TEXT,

  unit_price            REAL NOT NULL DEFAULT 0.0,
  item_base_total       REAL NOT NULL DEFAULT 0.0,
  proration_weight      REAL NOT NULL DEFAULT 0.0,
  prorated_discount     REAL NOT NULL DEFAULT 0.0,
  prorated_shipping     REAL NOT NULL DEFAULT 0.0,
  prorated_tax          REAL NOT NULL DEFAULT 0.0,
  true_total_cost       REAL NOT NULL DEFAULT 0.0,

  status                TEXT NOT NULL DEFAULT 'Available',
  platform              TEXT,
  platform_fee_pct      REAL NOT NULL DEFAULT 0.0,
  platform_flat_fee     REAL NOT NULL DEFAULT 0.0,
  est_shipping_cost     REAL NOT NULL DEFAULT 6.95,
  buyer_shipping_cost   REAL DEFAULT 0.0,
  boost_pct             REAL NOT NULL DEFAULT 0.0,
  min_sell_price        REAL NOT NULL DEFAULT 0.0,
  suggested_list_price  REAL NOT NULL DEFAULT 0.0,
  current_list_price    REAL,
  actual_sell_price     REAL,
  target_margin_pct     REAL NOT NULL DEFAULT 0.15,

  date_acquired         TEXT,
  date_listed           TEXT,
  date_sold             TEXT,
  days_on_market        INTEGER,

  notes                 TEXT,
  best_listing_window   TEXT,

  created_at            TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at            TEXT NOT NULL DEFAULT (datetime('now')),

  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (invoice_id) REFERENCES auction_invoices(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_auction_items_user    ON auction_items(user_id);
CREATE INDEX IF NOT EXISTS idx_auction_items_invoice ON auction_items(invoice_id);
CREATE INDEX IF NOT EXISTS idx_auction_items_status  ON auction_items(status);

-- ============================================================
-- AUCTION SALES (completed sale records)
-- ============================================================
CREATE TABLE IF NOT EXISTS auction_sales (
  id                      TEXT PRIMARY KEY,
  user_id                 TEXT NOT NULL,
  item_id                 TEXT NOT NULL UNIQUE,
  sale_date               TEXT NOT NULL,
  platform                TEXT NOT NULL,
  buyer_handle            TEXT,
  gross_sale_price        REAL NOT NULL DEFAULT 0.0,
  buyer_shipping_paid     REAL NOT NULL DEFAULT 0.0,
  actual_shipping_cost    REAL NOT NULL DEFAULT 0.0,
  platform_fee_pct        REAL NOT NULL DEFAULT 0.0,
  platform_flat_fee       REAL NOT NULL DEFAULT 0.0,
  platform_fees_amt       REAL NOT NULL DEFAULT 0.0,
  payment_processing_amt  REAL NOT NULL DEFAULT 0.0,
  promoted_listing_fee    REAL NOT NULL DEFAULT 0.0,
  net_proceeds            REAL NOT NULL DEFAULT 0.0,
  true_total_cost         REAL NOT NULL DEFAULT 0.0,
  net_profit              REAL NOT NULL DEFAULT 0.0,
  -- UNIT (T-09): roi_pct is a FRACTION, not a percentage. 0.35 means 35% ROI.
  -- Display code (formulaPreview.fmtPct) multiplies by 100 for rendering.
  -- Never store 35.0 here: POST /api/ebay/match-sold-vinescout used to do exactly
  -- that, which rendered as 3500% beside a correct portfolio figure.
  -- Produced exclusively by computeSaleMetrics() in functions/utils/auction.js.
  --
  -- The CHECK enforces DERIVATION, not a range. Deliberately NO lower bound:
  -- roi_pct = net_profit / true_total_cost, and net_profit = net_proceeds - cost,
  -- so any sale whose net proceeds are negative yields roi_pct < -1. That is a
  -- supported case, not a unit error: T-06 pins a $6.00 sale with $6.50 shipping
  -- on a $5.00 item at roi_pct = -1.344, and a worse one reaches -12.5. A
  -- "roi_pct >= -1" guard would reject those legitimate loss sales at INSERT.
  --
  -- A consistency test IS safe, and it is what actually catches a leaked
  -- percentage: net_profit and true_total_cost are unit-unambiguous dollars, so
  -- a row written in percent convention cannot satisfy this unless it also
  -- corrupted those columns. The 0.01 window is deliberately looser than the
  -- 0.0001 needed to absorb the migration's 4-decimal ROUND, because hand-written
  -- admin SQL has historically stored rounded values such as 0.848 for an exact
  -- 0.8483478. It is still ~9900x tighter than the smallest possible unit error
  -- (a leak is 100x the true value, so |leak - true| = 99 * |roi|), which is
  -- orders of magnitude larger than any rounding a human or this codebase
  -- produces. Rows with no positive cost basis are exempt, which keeps every
  -- legitimate zero-cost / $0-ETV Vine flip insertable and updatable.
  roi_pct                 REAL NOT NULL DEFAULT 0.0
                            CHECK (
                              true_total_cost IS NULL
                              OR true_total_cost <= 0
                              OR ABS(roi_pct - (net_profit / true_total_cost)) < 0.01
                            ),
  days_to_sell            INTEGER,
  listing_price_at_sale   REAL,
  sale_price_source       TEXT CHECK (sale_price_source IS NULL OR sale_price_source IN ('ebay_order', 'manual', 'legacy')),
  created_at              TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (item_id) REFERENCES auction_items(id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_auction_sales_user ON auction_sales(user_id);
-- OPT-D: Duplicate idx_auction_sales_item retired; canonical idx_auction_sales_item_unique retained.
CREATE UNIQUE INDEX IF NOT EXISTS idx_auction_sales_item_unique ON auction_sales(item_id);

-- ============================================================
-- AUCTION COMPS (pricing intelligence per item)
-- ============================================================
CREATE TABLE IF NOT EXISTS auction_comps (
  id                     TEXT PRIMARY KEY,
  item_id                TEXT NOT NULL,
  user_id                TEXT NOT NULL,
  comp_1                 REAL,
  comp_2                 REAL,
  comp_3                 REAL,
  manual_avg             REAL,
  live_avg               REAL,
  ebay_search_url        TEXT,
  recommended_list_price REAL,
  updated_at             TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (item_id) REFERENCES auction_items(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_auction_comps_item ON auction_comps(item_id);

-- ============================================================
-- AUCTION PLATFORMS (fee reference table)
-- ============================================================
CREATE TABLE IF NOT EXISTS auction_platforms (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  name        TEXT NOT NULL,
  fee_pct     REAL NOT NULL DEFAULT 0.0,
  flat_fee    REAL NOT NULL DEFAULT 0.0,
  notes       TEXT,
  is_default  INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- ============================================================
-- AUCTION SUPPLIES (packaging, mailers, slabs, overhead)
-- ============================================================
CREATE TABLE IF NOT EXISTS auction_supplies (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  name          TEXT NOT NULL,
  category      TEXT NOT NULL DEFAULT 'Packaging',
  purchase_date TEXT NOT NULL,
  cost          REAL NOT NULL DEFAULT 0.0,
  quantity      INTEGER NOT NULL DEFAULT 1,
  unit_cost     REAL NOT NULL DEFAULT 0.0,
  notes         TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_auction_supplies_user ON auction_supplies(user_id);

-- ============================================================
-- PASSWORD RESETS (server-side reset sessions)
-- ============================================================
CREATE TABLE IF NOT EXISTS password_resets (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  email       TEXT NOT NULL,
  token       TEXT NOT NULL,
  expires_at  INTEGER NOT NULL,
  used        INTEGER DEFAULT 0,
  attempts    INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_password_resets_email ON password_resets(email, used);

-- ============================================================
-- USERS TABLE - additional columns for security Q&A
-- (applied via ALTER TABLE on first migration if not present)
-- ============================================================
-- ALTER TABLE users ADD COLUMN security_question TEXT;
-- ALTER TABLE users ADD COLUMN security_answer_hash TEXT;
-- ALTER TABLE users ADD COLUMN email_verified_at TEXT;

-- ============================================================
-- MARKET ALERTS (Feature B)
-- ============================================================
CREATE TABLE IF NOT EXISTS auction_market_alerts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  alert_type TEXT NOT NULL,       -- 'SPIKE' or 'DROP'
  old_value REAL NOT NULL,
  new_value REAL NOT NULL,
  percentage_change REAL NOT NULL,
  is_read INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (item_id) REFERENCES auction_items(id) ON DELETE CASCADE
);

-- ============================================================
-- PHASE 3 MIGRATIONS - eBay Real-Time Sync Engine
-- Added: 2026-08-29
-- All migrations are additive (CREATE IF NOT EXISTS + ALTER ADD COLUMN).
-- Run: npm run db:migrate:local (local) | npm run db:migrate (production)
-- ============================================================

-- P3-1: eBay User OAuth Tokens (Authorization Code Grant)
CREATE TABLE IF NOT EXISTS ebay_oauth_tokens (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL UNIQUE,
  access_token       TEXT NOT NULL,
  refresh_token      TEXT NOT NULL,
  access_token_exp   TEXT NOT NULL,
  refresh_token_exp  TEXT NOT NULL,
  scopes             TEXT NOT NULL,
  ebay_user_id       TEXT,
  ebay_username      TEXT,
  connected_at       TEXT NOT NULL DEFAULT (datetime('now')),
  last_refreshed_at  TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ebay_oauth_user ON ebay_oauth_tokens(user_id);

-- P3-2: eBay Webhook Event Log
CREATE TABLE IF NOT EXISTS ebay_webhook_events (
  id              TEXT PRIMARY KEY,
  event_type      TEXT NOT NULL,
  ebay_item_id    TEXT,
  ebay_order_id   TEXT,
  raw_payload     TEXT NOT NULL,
  processed       INTEGER NOT NULL DEFAULT 0,
  processed_at    TEXT,
  error_message   TEXT,
  received_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_webhook_events_processed ON ebay_webhook_events(processed, received_at);
CREATE INDEX IF NOT EXISTS idx_webhook_events_item ON ebay_webhook_events(ebay_item_id);
CREATE INDEX IF NOT EXISTS idx_webhook_events_order ON ebay_webhook_events(ebay_order_id);

-- P3-3: eBay Fee Reconciliations (Finances API actual charges per sale)
CREATE TABLE IF NOT EXISTS ebay_fee_reconciliations (
  id                      TEXT PRIMARY KEY,
  sale_id                 TEXT NOT NULL,
  user_id                 TEXT NOT NULL,
  ebay_order_id           TEXT NOT NULL,
  ebay_transaction_id     TEXT,
  final_value_fee         REAL NOT NULL DEFAULT 0.0,
  promoted_listing_fee    REAL NOT NULL DEFAULT 0.0,
  shipping_label_cost     REAL NOT NULL DEFAULT 0.0,
  payment_processing_fee  REAL NOT NULL DEFAULT 0.0,
  regulatory_fee          REAL NOT NULL DEFAULT 0.0,
  total_ebay_fees         REAL NOT NULL DEFAULT 0.0,
  estimated_fees          REAL NOT NULL DEFAULT 0.0,
  fee_delta               REAL NOT NULL DEFAULT 0.0,
  reconciled_net_profit   REAL NOT NULL DEFAULT 0.0,
  promoted_listing_rate   REAL,
  promoted_listing_active INTEGER DEFAULT 0,
  finances_api_raw        TEXT,
  reconciled_at           TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (sale_id) REFERENCES auction_sales(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_fee_recon_sale ON ebay_fee_reconciliations(sale_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_fee_recon_order ON ebay_fee_reconciliations(ebay_order_id);
CREATE INDEX IF NOT EXISTS idx_fee_recon_user ON ebay_fee_reconciliations(user_id);

-- P3-4: auction_items column additions (cross-listing defense + cert mapping)
ALTER TABLE auction_items ADD COLUMN ebay_listing_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_items_ebay_listing
  ON auction_items(ebay_listing_id) WHERE ebay_listing_id IS NOT NULL;
ALTER TABLE auction_items ADD COLUMN cert_verification_url TEXT;
ALTER TABLE auction_items ADD COLUMN other_platform_listing_ids TEXT;
ALTER TABLE auction_items ADD COLUMN ebay_promoted_rate REAL;

-- P3-5: auction_sales column additions (eBay order tracking + reconciliation flag)
ALTER TABLE auction_sales ADD COLUMN ebay_order_id TEXT;
ALTER TABLE auction_sales ADD COLUMN fee_reconciled_at TEXT;

-- ============================================================
-- PHASE 4 MIGRATIONS - Inventory & Pricing Engine Rebuild
-- Added: 2026-08-30
-- Additive columns for eBay listing details, comps, and pricing
-- ============================================================

-- P4-1: auction_items column additions (SKU, listing metadata, quantity, custom floor/BIN)
ALTER TABLE auction_items ADD COLUMN sku TEXT;
ALTER TABLE auction_items ADD COLUMN listing_format TEXT;
ALTER TABLE auction_items ADD COLUMN listing_status TEXT;
ALTER TABLE auction_items ADD COLUMN quantity INTEGER DEFAULT 1;
ALTER TABLE auction_items ADD COLUMN purchase_date TEXT;
ALTER TABLE auction_items ADD COLUMN floor_price REAL;
ALTER TABLE auction_items ADD COLUMN buy_it_now_price REAL;

-- P4-2: auction_comps column additions (Active comps and sold count)
ALTER TABLE auction_comps ADD COLUMN active_comp_1 REAL;
ALTER TABLE auction_comps ADD COLUMN active_comp_2 REAL;
ALTER TABLE auction_comps ADD COLUMN active_comp_3 REAL;
ALTER TABLE auction_comps ADD COLUMN active_avg REAL;
ALTER TABLE auction_comps ADD COLUMN sold_count INTEGER DEFAULT 0;

-- ============================================================
-- PHASE 5 MIGRATIONS - eBay Sell Analytics & Performance Engine
-- Added: 2026-08-30
-- Listing performance traffic data (impressions, page views, CTR, conversion)
-- ============================================================

-- P5-1: Listing performance analytics (eBay Sell Analytics API traffic data)
CREATE TABLE IF NOT EXISTS auction_item_analytics (
  id                        TEXT PRIMARY KEY,
  item_id                   TEXT NOT NULL,
  user_id                   TEXT NOT NULL,
  ebay_listing_id           TEXT NOT NULL,
  period_start              TEXT NOT NULL,
  period_end                TEXT NOT NULL,
  granularity               TEXT NOT NULL DEFAULT 'DAY',
  range_days                INTEGER NOT NULL DEFAULT 30,
  total_impressions         INTEGER DEFAULT 0,
  promoted_impressions      INTEGER DEFAULT 0,
  organic_impressions       INTEGER DEFAULT 0,
  total_page_views          INTEGER DEFAULT 0,
  click_through_rate        REAL DEFAULT 0.0,
  sales_conversion_rate     REAL DEFAULT 0.0,
  dates_json                TEXT,
  impressions_json          TEXT,
  promoted_impressions_json TEXT,
  page_views_json           TEXT,
  ctr_json                  TEXT,
  conversion_json           TEXT,
  raw_response              TEXT,
  fetched_at                TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (item_id) REFERENCES auction_items(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_analytics_item ON auction_item_analytics(item_id, range_days);
CREATE INDEX IF NOT EXISTS idx_analytics_ebay ON auction_item_analytics(ebay_listing_id);
CREATE INDEX IF NOT EXISTS idx_analytics_user ON auction_item_analytics(user_id);

-- P5-2: auction_items column additions (snapshot KPI columns for quick access)
ALTER TABLE auction_items ADD COLUMN analytics_fetched_at TEXT;
ALTER TABLE auction_items ADD COLUMN total_impressions_30d INTEGER DEFAULT 0;
ALTER TABLE auction_items ADD COLUMN total_page_views_30d INTEGER DEFAULT 0;
ALTER TABLE auction_items ADD COLUMN avg_ctr_30d REAL DEFAULT 0.0;
ALTER TABLE auction_items ADD COLUMN avg_conversion_30d REAL DEFAULT 0.0;

-- ============================================================
-- PHASE 6 MIGRATIONS - Amazon Ingestion, Market Comps & Traffic
-- Added: 2026-09-01
-- All migrations are additive (CREATE IF NOT EXISTS + ALTER ADD COLUMN).
-- Run: npm run db:migrate:local (local) | npm run db:migrate (production)
-- NOTE: Execute ALTER TABLE statements individually; SQLite D1 does not
--       support transactional DDL mixing ALTER TABLE + CREATE TABLE in one batch.
-- ============================================================

-- P6-1: Structured attributes JSON column on auction_items.
-- Stores Amazon-specific identifiers (ASIN, image_urls, specs, ETV, order_id, condition)
-- as a JSON TEXT blob. Query individual keys via json_extract(attributes, '$.asin').
ALTER TABLE auction_items ADD COLUMN attributes TEXT;

-- P6-2: Net profit audit columns on auction_sales.
-- net_profit_formula stores the full calculation breakdown as a JSON TEXT blob.
-- cogs_source tags the origin of the COGS value for ledger reconciliation.
ALTER TABLE auction_sales ADD COLUMN net_profit_formula TEXT;
ALTER TABLE auction_sales ADD COLUMN cogs_source TEXT DEFAULT 'manual';
-- cogs_source values: 'amazon_vine' | 'amazon_url' | 'manual' | 'invoice'

-- ============================================================
-- P6-3: Market Comps Engine
-- Normalized comp observations table. One row per comparable item.
-- Replaces the scalar comp_1/comp_2/comp_3 slot system in auction_comps
-- (auction_comps is retained as a read fallback; no DROP).
-- ============================================================
CREATE TABLE IF NOT EXISTS market_comps (
  id              TEXT PRIMARY KEY,
  item_id         TEXT NOT NULL,
  user_id         TEXT NOT NULL,

  -- Source of this comp row
  source          TEXT NOT NULL DEFAULT 'manual',
  -- 'ebay_browse' = active eBay listing from Browse API
  -- 'ebay_sold'   = completed/sold eBay listing
  -- 'manual'      = user-entered via UI

  -- Pricing data
  comp_title      TEXT,
  list_price      REAL,
  shipping_fee    REAL NOT NULL DEFAULT 0.0,
  landed_cost     REAL,
  -- landed_cost = list_price + shipping_fee (computed on insert in Worker)

  -- eBay condition classification
  condition_id    TEXT,
  -- Known IDs: 1000=New, 1500=New other, 2500=Seller refurb, 3000=Used, 7000=For Parts
  -- Rows with condition_id = '7000' are auto-set is_valid = 0
  condition_label TEXT,

  -- Comp metadata
  ebay_item_id    TEXT,
  comp_url        TEXT,
  observed_at     TEXT NOT NULL DEFAULT (datetime('now')),

  -- Validity flag - 0 excluded from median benchmark calculations
  -- Invalid when: condition_id='7000', list_price<=0, extreme outlier, or user-flagged
  is_valid        INTEGER NOT NULL DEFAULT 1,

  notes           TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),

  FOREIGN KEY (item_id) REFERENCES auction_items(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_market_comps_item   ON market_comps(item_id, is_valid);
CREATE INDEX IF NOT EXISTS idx_market_comps_user   ON market_comps(user_id);
CREATE INDEX IF NOT EXISTS idx_market_comps_source ON market_comps(item_id, source, observed_at);

-- ============================================================
-- P6-4: Per-day listing traffic time-series
-- One row per ebay_listing_id per day (UNIQUE constraint enforces deduplication).
-- Coexists with auction_item_analytics (aggregate 30-day windows).
-- This table is the append-only store for per-day trend charts and drill-downs.
-- ============================================================
CREATE TABLE IF NOT EXISTS listing_traffic (
  id                    TEXT PRIMARY KEY,
  item_id               TEXT NOT NULL,
  user_id               TEXT NOT NULL,
  ebay_listing_id       TEXT NOT NULL,

  -- Date of the datapoint in Pacific Time (YYYYMMDD format, e.g. '20260901')
  traffic_date          TEXT NOT NULL,

  -- eBay Sell Analytics API metric values
  impressions_total     INTEGER DEFAULT 0,
  -- Maps to: LISTING_IMPRESSION_TOTAL (all search + non-search impressions)
  impressions_search    INTEGER DEFAULT 0,
  -- Maps to: LISTING_IMPRESSION_SEARCH_RESULTS_PAGE (search results page only)
  page_views_total      INTEGER DEFAULT 0,
  -- Maps to: LISTING_VIEWS_TOTAL (listing page views / clicks into item)
  click_through_rate    REAL DEFAULT 0.0,
  -- Maps to: CLICK_THROUGH_RATE (page_views / impressions as decimal)
  sales_conversion_rate REAL DEFAULT 0.0,
  -- Maps to: SALES_CONVERSION_RATE (units_sold / page_views as decimal)

  fetched_at            TEXT NOT NULL DEFAULT (datetime('now')),

  FOREIGN KEY (item_id) REFERENCES auction_items(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,

  -- Deduplication: one row per listing per calendar day
  UNIQUE(ebay_listing_id, traffic_date)
);

CREATE INDEX IF NOT EXISTS idx_traffic_item_date ON listing_traffic(item_id, traffic_date);
CREATE INDEX IF NOT EXISTS idx_traffic_ebay_date ON listing_traffic(ebay_listing_id, traffic_date);
CREATE INDEX IF NOT EXISTS idx_traffic_user      ON listing_traffic(user_id);

-- ============================================================
-- PHASE 7 MIGRATIONS - Bi-Directional Sync Engine
-- Added: 2026-09-02
-- Additive only (CREATE TABLE IF NOT EXISTS). No DROP or ALTER.
-- Run: npm run db:migrate:local (local) | npm run db:migrate (production)
-- ============================================================

-- P7-1: Per-user sync automation preferences (eBay auto-sync + VScout auto-sync)
CREATE TABLE IF NOT EXISTS outpost_sync_settings (
  user_id                TEXT PRIMARY KEY,
  ebay_auto_sync         INTEGER NOT NULL DEFAULT 0,
  ebay_sync_interval_m   INTEGER NOT NULL DEFAULT 30,
  vscout_auto_sync       INTEGER NOT NULL DEFAULT 0,
  vscout_sync_interval_m INTEGER NOT NULL DEFAULT 60,
  last_ebay_sync_at            TEXT,
  last_vscout_sync_at          TEXT,
  last_operations_sync_at      TEXT,
  last_operations_sync_status  TEXT,
  last_reconcile_at            TEXT,
  last_reconcile_status        TEXT,
  last_attention_run_at        TEXT,
  last_attention_run_status    TEXT,
  last_sync_all_at             TEXT,
  last_sync_all_status         TEXT,
  track_shipping_package       INTEGER NOT NULL DEFAULT 1,
  track_storage_location       INTEGER NOT NULL DEFAULT 1,
  updated_at                   TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_settings_user ON outpost_sync_settings(user_id);

-- ============================================================
-- HIGH-2 MIGRATION - Per-Installation API Integration Secrets
-- Table: api_integrations
-- Replaces shared OUTPOST_SECRET_KEY with per-user/device hashed secrets
-- ============================================================
CREATE TABLE IF NOT EXISTS api_integrations (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  label       TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  revoked_at  TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_api_integrations_hash ON api_integrations(secret_hash);
CREATE INDEX IF NOT EXISTS idx_api_integrations_user ON api_integrations(user_id);

-- ============================================================
-- EMAIL VERIFICATIONS (MED-3)
-- ============================================================
CREATE TABLE IF NOT EXISTS email_verifications (
  id         TEXT    PRIMARY KEY,
  user_id    TEXT    NOT NULL,
  email      TEXT    NOT NULL,
  token      TEXT    NOT NULL,
  expires_at INTEGER NOT NULL,
  used       INTEGER NOT NULL DEFAULT 0,
  attempts   INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  change_type TEXT DEFAULT 'register',
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_email_verifications_user ON email_verifications(user_id, used);
CREATE INDEX IF NOT EXISTS idx_email_verifications_token ON email_verifications(token, used);
CREATE INDEX IF NOT EXISTS idx_email_verifications_email ON email_verifications(email, token);

-- MED-9 MIGRATION: UNIQUE CONSTRAINT ON AUCTION_SALES(ITEM_ID)
-- Prevents duplicate sale records and reconciliation race conditions
-- OPT-D: idx_auction_sales_item_unique also removed above (line ~167); this duplicate entry retired.
-- Retained as a no-op comment to preserve migration history.

-- ============================================================
-- MED-15 MIGRATION: EBAY LISTINGS CACHE TABLE
-- Caches active seller listings per user with 15-minute TTL
-- ============================================================
CREATE TABLE IF NOT EXISTS ebay_listings_cache (
  user_id       TEXT PRIMARY KEY,
  listings_json TEXT NOT NULL,
  fetched_at    TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ebay_listings_cache_user ON ebay_listings_cache(user_id);

-- ============================================================
-- LOW-2 MIGRATION: INDEX ON AUCTION_ITEMS(USER_ID, SKU)
-- Optimizes SKU collision detection and uniqueness lookups
-- ============================================================
CREATE INDEX IF NOT EXISTS idx_auction_items_user_sku ON auction_items(user_id, sku);

-- ============================================================
-- T-02 MIGRATION: IMPORT BATCH ID COLUMNS
-- Stamps every row created during batch import so that
-- partial-failure recovery can delete only new rows.
-- ============================================================
ALTER TABLE auction_invoices ADD COLUMN import_batch_id TEXT;
ALTER TABLE auction_items ADD COLUMN import_batch_id TEXT;
ALTER TABLE auction_sales ADD COLUMN import_batch_id TEXT;
ALTER TABLE auction_comps ADD COLUMN import_batch_id TEXT;

-- ============================================================
-- AUDIT-003 MIGRATION: SYNC HISTORY & STATUS TRACKING
-- ============================================================
CREATE TABLE IF NOT EXISTS outpost_sync_history (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL,
  sync_type       TEXT NOT NULL,
  status          TEXT NOT NULL,
  items_total     INTEGER NOT NULL DEFAULT 0,
  items_synced    INTEGER NOT NULL DEFAULT 0,
  items_failed    INTEGER NOT NULL DEFAULT 0,
  error_message   TEXT,
  details         TEXT,
  started_at      TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at    TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_sync_history_user ON outpost_sync_history(user_id, started_at DESC);

ALTER TABLE outpost_sync_settings ADD COLUMN last_ebay_sync_status TEXT;
ALTER TABLE outpost_sync_settings ADD COLUMN last_ebay_sync_error TEXT;
ALTER TABLE outpost_sync_settings ADD COLUMN last_vscout_sync_status TEXT;
ALTER TABLE outpost_sync_settings ADD COLUMN last_vscout_sync_error TEXT;

-- ============================================================
-- PHASE 8 MIGRATIONS: SKU DECOUPLING & ORDER DEDUPLICATION
-- Enforces global SKU uniqueness and indexes order_id for idempotent sync
-- ============================================================
CREATE UNIQUE INDEX IF NOT EXISTS idx_auction_items_sku_unique
  ON auction_items(sku)
  WHERE sku IS NOT NULL AND sku != '';

CREATE INDEX IF NOT EXISTS idx_auction_items_user_order_id
  ON auction_items(user_id, json_extract(attributes, '$.order_id'))
  WHERE attributes IS NOT NULL AND json_valid(attributes);

-- ============================================================
-- RELATIONAL NORMALIZATION (MIGRATION 0010)
-- 1. Normalizes ebay_listings_cache JSON blob into 1-to-many ebay_active_listings table.
-- 2. Promotes recurring attributes JSON keys (asin, image_url, order_id, is_vinescout, etv, tax_cost, cert_verified, cert_verified_at) to explicit columns on auction_items.
-- ============================================================
CREATE TABLE IF NOT EXISTS ebay_active_listings (
  ebay_listing_id     TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL,
  sku                 TEXT,
  title               TEXT NOT NULL,
  price               REAL NOT NULL DEFAULT 0.0,
  quantity            INTEGER NOT NULL DEFAULT 1,
  quantity_sold       INTEGER NOT NULL DEFAULT 0,
  buyer_shipping_cost REAL NOT NULL DEFAULT 0.0,
  is_free_shipping    INTEGER NOT NULL DEFAULT 0,
  condition           TEXT,
  status              TEXT NOT NULL DEFAULT 'Active',
  image_url           TEXT,
  listing_url         TEXT,
  synced_at           TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ebay_active_user_sku ON ebay_active_listings(user_id, sku);
CREATE INDEX IF NOT EXISTS idx_ebay_active_user_synced ON ebay_active_listings(user_id, synced_at);

ALTER TABLE auction_items ADD COLUMN asin TEXT;
ALTER TABLE auction_items ADD COLUMN image_url TEXT;
ALTER TABLE auction_items ADD COLUMN order_id TEXT;
ALTER TABLE auction_items ADD COLUMN is_vinescout INTEGER NOT NULL DEFAULT 0;
ALTER TABLE auction_items ADD COLUMN etv REAL;
ALTER TABLE auction_items ADD COLUMN tax_cost REAL;
ALTER TABLE auction_items ADD COLUMN cert_verified INTEGER NOT NULL DEFAULT 0;
ALTER TABLE auction_items ADD COLUMN cert_verified_at TEXT;

CREATE INDEX IF NOT EXISTS idx_auction_items_asin ON auction_items(asin) WHERE asin IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_auction_items_order_id ON auction_items(order_id) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_auction_items_vinescout ON auction_items(user_id, is_vinescout) WHERE is_vinescout = 1;

-- ============================================================
-- RELATIONAL NORMALIZATION (MIGRATION 0011)
-- 1. Normalizes attributes.image_urls into auction_item_images
-- 2. Normalizes attributes.specs/features into auction_item_specs
-- 3. Normalizes other_platform_listing_ids into auction_item_platform_listings
-- 4. Normalizes finances_api_raw into ebay_reconciliation_fee_lines
-- ============================================================
CREATE TABLE IF NOT EXISTS auction_item_images (
  item_id      TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  sort_order   INTEGER NOT NULL DEFAULT 0,
  image_url    TEXT NOT NULL,
  is_primary   INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (item_id, sort_order),
  FOREIGN KEY (item_id) REFERENCES auction_items(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_item_images_user ON auction_item_images(user_id, item_id);

CREATE TABLE IF NOT EXISTS auction_item_specs (
  item_id      TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  spec_type    TEXT NOT NULL DEFAULT 'aspect' CHECK(spec_type IN ('aspect', 'feature', 'included')),
  spec_key     TEXT NOT NULL,
  spec_value   TEXT NOT NULL,
  sort_order   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (item_id, spec_type, spec_key),
  FOREIGN KEY (item_id) REFERENCES auction_items(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_item_specs_item ON auction_item_specs(item_id, spec_type, sort_order);

CREATE TABLE IF NOT EXISTS auction_item_platform_listings (
  item_id              TEXT NOT NULL,
  user_id              TEXT NOT NULL,
  platform_name        TEXT NOT NULL,
  external_listing_id  TEXT NOT NULL,
  listing_url          TEXT,
  status               TEXT NOT NULL DEFAULT 'Listed',
  synced_at            TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (item_id, platform_name),
  FOREIGN KEY (item_id) REFERENCES auction_items(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_item_plat_listings_ext
  ON auction_item_platform_listings(platform_name, external_listing_id);

CREATE TABLE IF NOT EXISTS ebay_reconciliation_fee_lines (
  id                 TEXT PRIMARY KEY,
  reconciliation_id  TEXT NOT NULL,
  sale_id            TEXT NOT NULL,
  user_id            TEXT NOT NULL,
  ebay_order_id      TEXT NOT NULL,
  transaction_type   TEXT NOT NULL,
  fee_type           TEXT NOT NULL,
  amount             REAL NOT NULL DEFAULT 0.0,
  description        TEXT,
  occurred_at        TEXT,
  FOREIGN KEY (reconciliation_id) REFERENCES ebay_fee_reconciliations(id) ON DELETE CASCADE,
  FOREIGN KEY (sale_id) REFERENCES auction_sales(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_recon_fee_lines_recon ON ebay_reconciliation_fee_lines(reconciliation_id);
CREATE INDEX IF NOT EXISTS idx_recon_fee_lines_order ON ebay_reconciliation_fee_lines(ebay_order_id);

-- ============================================================
-- OPT-E MIGRATION: COMPOSITE COVERING INDEX ON AUCTION_ITEMS
-- Covers the dominant query: WHERE user_id=? AND status!='Sold' ORDER BY created_at DESC
-- Eliminates the per-query sort pass that idx_auction_items_user (user_id only) cannot avoid.
-- ============================================================
CREATE INDEX IF NOT EXISTS idx_auction_items_user_status_created
  ON auction_items(user_id, status, created_at DESC);

-- ============================================================
-- OPT-F MIGRATION: INDEX ON AUCTION_MARKET_ALERTS
-- Covers GET /api/market-alerts: WHERE user_id=? AND is_read=0 ORDER BY created_at DESC
-- Previously a full primary-key scan on a table with zero indexes.
-- ============================================================
CREATE INDEX IF NOT EXISTS idx_market_alerts_user_unread
  ON auction_market_alerts(user_id, is_read, created_at DESC);

-- ============================================================
-- MIGRATION 0012: REPRICING & CHANNEL ROUTING INTELLIGENCE
-- Adds tracking columns for aging inventory decay, automated
-- repricing schedules, and locked price protection.
-- ============================================================
ALTER TABLE auction_items ADD COLUMN original_list_price REAL;
ALTER TABLE auction_items ADD COLUMN last_repriced_at TEXT;
ALTER TABLE auction_items ADD COLUMN reprice_locked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE auction_items ADD COLUMN reprice_tier TEXT;

CREATE INDEX IF NOT EXISTS idx_auction_items_reprice
  ON auction_items(user_id, status, reprice_locked, date_listed);

-- ============================================================
-- MIGRATION 0013: IMPORT BATCHES & FILE ARCHIVING
-- Persists import batch metadata, chunked raw PDF/XLS/CSV payloads,
-- and indexes batch lookups.
-- ============================================================
CREATE TABLE IF NOT EXISTS import_batches (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL,
  source_type      TEXT NOT NULL DEFAULT 'xlsx'
                     CHECK(source_type IN ('pdf', 'xlsx', 'xls', 'csv', 'manual_batch', 'legacy_batch')),
  file_name        TEXT,
  mime_type        TEXT,
  file_size        INTEGER NOT NULL DEFAULT 0,
  file_sha256      TEXT,
  strategy         TEXT NOT NULL DEFAULT 'append'
                     CHECK(strategy IN ('append', 'replace')),
  invoice_count    INTEGER NOT NULL DEFAULT 0,
  item_count       INTEGER NOT NULL DEFAULT 0,
  sale_count       INTEGER NOT NULL DEFAULT 0,
  comp_count       INTEGER NOT NULL DEFAULT 0,
  total_cost_basis REAL NOT NULL DEFAULT 0.0,
  has_file_blob    INTEGER NOT NULL DEFAULT 0,
  status           TEXT NOT NULL DEFAULT 'completed'
                     CHECK(status IN ('completed', 'rolled_back')),
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_import_batches_user_created
  ON import_batches(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS import_batch_file_chunks (
  batch_id    TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  data        TEXT NOT NULL,
  PRIMARY KEY (batch_id, chunk_index),
  FOREIGN KEY (batch_id) REFERENCES import_batches(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_auction_invoices_batch
  ON auction_invoices(user_id, import_batch_id)
  WHERE import_batch_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_auction_items_batch
  ON auction_items(user_id, import_batch_id)
  WHERE import_batch_id IS NOT NULL;

-- ============================================================
-- MIGRATION 0014: PRODUCT-SPECIFIC ITEM DETAIL, PREP, FRAMING,
-- AUTH TIER & CONDITION FIELDS
-- ============================================================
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

-- ============================================================
-- MIGRATION 0016: ITEM TYPE, ADD-ON COSTS & BUYER'S PREMIUM
-- ============================================================
ALTER TABLE auction_items ADD COLUMN item_type TEXT;
ALTER TABLE auction_items ADD COLUMN addon_cost REAL NOT NULL DEFAULT 0.0;
ALTER TABLE auction_invoices ADD COLUMN buyers_premium REAL NOT NULL DEFAULT 0.0;

CREATE INDEX IF NOT EXISTS idx_auction_items_user_type
  ON auction_items(user_id, item_type)
  WHERE item_type IS NOT NULL;

-- ============================================================
-- MIGRATION 0017: NON-DESTRUCTIVE ITEM BUNDLING (TIED LISTINGS)
-- ============================================================
ALTER TABLE auction_items ADD COLUMN bundle_parent_id TEXT;

CREATE INDEX IF NOT EXISTS idx_auction_items_bundle_parent
  ON auction_items(user_id, bundle_parent_id)
  WHERE bundle_parent_id IS NOT NULL;

-- ============================================================
-- MIGRATION 0019: DUAL-FORMAT EBAY ORDER ID COLUMNS (FULFILLMENT API)
-- ============================================================
ALTER TABLE auction_sales ADD COLUMN ebay_order_id_legacy TEXT;
ALTER TABLE auction_sales ADD COLUMN ebay_order_id_source TEXT;

ALTER TABLE ebay_fee_reconciliations ADD COLUMN ebay_order_id_legacy TEXT;
ALTER TABLE ebay_reconciliation_fee_lines ADD COLUMN ebay_order_id_legacy TEXT;

CREATE INDEX IF NOT EXISTS idx_auction_sales_ebay_order_legacy
  ON auction_sales(ebay_order_id_legacy)
  WHERE ebay_order_id_legacy IS NOT NULL;

-- ============================================================
-- MIGRATION 0020: EBAY INVENTORY OFFER STATE (SELL INVENTORY WRITES)
-- ============================================================
ALTER TABLE auction_items ADD COLUMN ebay_offer_id TEXT;
ALTER TABLE auction_items ADD COLUMN ebay_inventory_sku TEXT;
ALTER TABLE auction_items ADD COLUMN ebay_offer_synced_at TEXT;

CREATE INDEX IF NOT EXISTS idx_auction_items_ebay_offer
  ON auction_items(ebay_offer_id)
  WHERE ebay_offer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_auction_items_ebay_inventory_sku
  ON auction_items(ebay_inventory_sku)
  WHERE ebay_inventory_sku IS NOT NULL;

-- ============================================================
-- MIGRATION 0022: APPEND-ONLY SYNC AUDIT LOG & RECONCILE QUEUE
-- ============================================================
CREATE TABLE IF NOT EXISTS sync_audit (
  id                  TEXT PRIMARY KEY,
  operation_id        TEXT NOT NULL,
  phase               TEXT NOT NULL DEFAULT 'single'
                        CHECK(phase IN ('intent', 'outcome', 'single')),
  user_id             TEXT NOT NULL,
  item_id             TEXT,
  sku_snapshot        TEXT,
  title_snapshot      TEXT,
  actor               TEXT NOT NULL
                        CHECK(actor IN ('jon_ui', 'muse_api', 'system_job', 'ebay_webhook')),
  operation           TEXT NOT NULL
                        CHECK(
                          length(operation) > 0
                          AND substr(operation, 1, 1) GLOB '[a-z]'
                          AND operation NOT GLOB '*[^a-z0-9_]*'
                        ),
  direction           TEXT NOT NULL
                        CHECK(direction IN (
                          'ebay_to_outpost',
                          'outpost_to_ebay',
                          'read_only',
                          'local_only'
                        )),
  route               TEXT,
  ebay_listing_id     TEXT,
  ebay_offer_id       TEXT,
  ebay_inventory_sku  TEXT,
  preview_token       TEXT,
  idempotency_key     TEXT,
  payload_hash        TEXT,
  changes_json        TEXT NOT NULL DEFAULT '[]',
  result              TEXT NOT NULL
                        CHECK(result IN ('pending', 'applied', 'no_changes', 'conflict', 'failed', 'partial')),
  ebay_error_json     TEXT,
  reversible          INTEGER NOT NULL DEFAULT 0,
  irreversible_reason TEXT,
  undo_of             TEXT,
  notes               TEXT,
  created_at          TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TRIGGER IF NOT EXISTS trg_sync_audit_no_update
BEFORE UPDATE ON sync_audit
BEGIN
  SELECT RAISE(ABORT, 'sync_audit is append-only and immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_sync_audit_no_delete
BEFORE DELETE ON sync_audit
BEGIN
  SELECT RAISE(ABORT, 'sync_audit is append-only and immutable');
END;

CREATE INDEX IF NOT EXISTS idx_sync_audit_item_history
  ON sync_audit(user_id, item_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_sync_audit_global_activity
  ON sync_audit(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_sync_audit_operation_id
  ON sync_audit(user_id, operation_id);

CREATE INDEX IF NOT EXISTS idx_sync_audit_undo_of
  ON sync_audit(user_id, undo_of)
  WHERE undo_of IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_sync_audit_actor_op
  ON sync_audit(user_id, actor, operation, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_audit_idempotency
  ON sync_audit(user_id, operation, idempotency_key, phase)
  WHERE idempotency_key IS NOT NULL AND idempotency_key != '';

CREATE TABLE IF NOT EXISTS sync_reconcile_runs (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL,
  actor             TEXT NOT NULL
                      CHECK(actor IN ('jon_ui', 'muse_api', 'system_job', 'ebay_webhook')),
  status            TEXT NOT NULL DEFAULT 'reviewed'
                      CHECK(status IN ('running', 'reviewed', 'partial', 'completed', 'failed')),
  total_items            INTEGER NOT NULL DEFAULT 0,
  no_changes_count       INTEGER NOT NULL DEFAULT 0,
  pull_count             INTEGER NOT NULL DEFAULT 0,
  push_count             INTEGER NOT NULL DEFAULT 0,
  conflict_count         INTEGER NOT NULL DEFAULT 0,
  baseline_missing_count INTEGER NOT NULL DEFAULT 0,
  dismissed_count        INTEGER NOT NULL DEFAULT 0,
  error_count            INTEGER NOT NULL DEFAULT 0,
  applied_count          INTEGER NOT NULL DEFAULT 0,
  failed_count           INTEGER NOT NULL DEFAULT 0,
  summary_json           TEXT,
  started_at             TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at           TEXT,
  updated_at             TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_sync_reconcile_runs_user
  ON sync_reconcile_runs(user_id, started_at DESC);

CREATE TABLE IF NOT EXISTS sync_reconcile_items (
  id                 TEXT PRIMARY KEY,
  run_id             TEXT NOT NULL,
  user_id            TEXT NOT NULL,
  item_id            TEXT NOT NULL,
  sku_snapshot       TEXT,
  title_snapshot     TEXT,
  ebay_listing_id    TEXT,
  outcome            TEXT NOT NULL
                       CHECK(
                         length(outcome) > 0
                         AND substr(outcome, 1, 1) GLOB '[a-z]'
                         AND outcome NOT GLOB '*[^a-z0-9_]*'
                       ),
  diff_json          TEXT,
  field_summary_json TEXT,
  preview_token      TEXT,
  error_message      TEXT,
  apply_status       TEXT NOT NULL DEFAULT 'pending'
                       CHECK(apply_status IN ('pending', 'applying', 'applied', 'no_changes', 'conflict', 'failed', 'skipped', 'dismissed')),
  apply_operation_id TEXT,
  apply_error        TEXT,
  applied_at         TEXT,
  updated_at         TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (run_id) REFERENCES sync_reconcile_runs(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_reconcile_items_run_item
  ON sync_reconcile_items(run_id, item_id);

CREATE INDEX IF NOT EXISTS idx_sync_reconcile_items_user_run
  ON sync_reconcile_items(user_id, run_id, outcome);

-- ============================================================
-- MIGRATION 0023: LAST-SYNCED SNAPSHOT BASELINE
-- ============================================================
CREATE TABLE IF NOT EXISTS ebay_sync_snapshots (
  id                        TEXT PRIMARY KEY,
  user_id                   TEXT NOT NULL,
  item_id                   TEXT NOT NULL,
  ebay_listing_id           TEXT,
  ebay_offer_id             TEXT,
  ebay_inventory_sku        TEXT,
  sku_snapshot              TEXT,
  title_snapshot            TEXT,
  outpost_snapshot_json     TEXT NOT NULL DEFAULT '{}',
  ebay_snapshot_json        TEXT NOT NULL DEFAULT '{}',
  outpost_field_hashes_json TEXT NOT NULL DEFAULT '{}',
  ebay_field_hashes_json    TEXT NOT NULL DEFAULT '{}',
  outpost_hash              TEXT NOT NULL,
  ebay_hash                 TEXT NOT NULL,
  baseline_established_at   TEXT NOT NULL DEFAULT (datetime('now')),
  last_advanced_at          TEXT NOT NULL DEFAULT (datetime('now')),
  last_operation_id         TEXT,
  created_at                TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at                TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, item_id)
);

CREATE INDEX IF NOT EXISTS idx_ebay_sync_snapshots_user_listing
  ON ebay_sync_snapshots(user_id, ebay_listing_id);

CREATE INDEX IF NOT EXISTS idx_ebay_sync_snapshots_user_item
  ON ebay_sync_snapshots(user_id, item_id);

-- ============================================================
-- MIGRATION 0024: UNIFIED ATTENTION QUEUE & DETECTION RUNS
-- ============================================================
CREATE TABLE IF NOT EXISTS attention_items (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL,
  rule                TEXT NOT NULL
                        CHECK(
                          length(rule) > 0
                          AND substr(rule, 1, 1) GLOB '[a-z]'
                          AND rule NOT GLOB '*[^a-z0-9_]*'
                        ),
  severity            TEXT NOT NULL
                        CHECK(severity IN ('critical', 'warning', 'info')),
  fingerprint         TEXT NOT NULL,
  item_id             TEXT,
  title               TEXT NOT NULL,
  evidence_json       TEXT NOT NULL DEFAULT '{}',
  status              TEXT NOT NULL DEFAULT 'open'
                        CHECK(status IN ('open', 'snoozed', 'dismissed', 'resolved')),
  first_seen_at       TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen_at        TEXT NOT NULL DEFAULT (datetime('now')),
  occurrence_count    INTEGER NOT NULL DEFAULT 1,
  snoozed_until       TEXT,
  dismissed_reason    TEXT,
  dismissed_by        TEXT
                        CHECK(dismissed_by IS NULL OR dismissed_by IN ('jon_ui', 'muse_api', 'system_job', 'ebay_webhook')),
  resolved_at         TEXT,
  resolution_evidence TEXT,
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at          TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, fingerprint)
);

CREATE INDEX IF NOT EXISTS idx_attention_items_user_status_sev
  ON attention_items(user_id, status, severity, first_seen_at ASC);

CREATE INDEX IF NOT EXISTS idx_attention_items_user_rule_status
  ON attention_items(user_id, rule, status);

CREATE INDEX IF NOT EXISTS idx_attention_items_user_item
  ON attention_items(user_id, item_id)
  WHERE item_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_attention_items_snoozed_until
  ON attention_items(user_id, snoozed_until)
  WHERE status = 'snoozed' AND snoozed_until IS NOT NULL;

CREATE TABLE IF NOT EXISTS detection_runs (
  run_id              TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL,
  trigger             TEXT NOT NULL
                        CHECK(trigger IN ('nightly', 'manual', 'post_pull')),
  started_at          TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at        TEXT,
  rules_evaluated     INTEGER NOT NULL DEFAULT 0,
  items_opened        INTEGER NOT NULL DEFAULT 0,
  items_updated       INTEGER NOT NULL DEFAULT 0,
  items_auto_resolved INTEGER NOT NULL DEFAULT 0,
  errors_json         TEXT NOT NULL DEFAULT '[]',
  subrequest_count    INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_detection_runs_user_started
  ON detection_runs(user_id, started_at DESC);

-- ============================================================
-- MIGRATION 0025: OFFERS, SHIPPING, RETURNS, AND PAYOUTS (REC #3)
-- ============================================================
CREATE TABLE IF NOT EXISTS ebay_orders (
  id                          TEXT PRIMARY KEY,
  user_id                     TEXT NOT NULL,
  ebay_order_id               TEXT NOT NULL,
  legacy_order_id             TEXT,
  sale_id                     TEXT,
  item_id                     TEXT,
  ebay_listing_id             TEXT,
  sku                         TEXT,
  title_snapshot              TEXT,
  buyer_handle                TEXT,
  order_created_at            TEXT,
  order_last_modified_at      TEXT,
  order_payment_status        TEXT NOT NULL DEFAULT 'UNKNOWN',
  order_fulfillment_status    TEXT NOT NULL DEFAULT 'UNKNOWN',
  ship_by_date                TEXT,
  max_estimated_delivery_date TEXT,
  cancel_state                TEXT NOT NULL DEFAULT 'NONE_REQUESTED',
  shipping_service_code       TEXT,
  gross_item_amount           REAL NOT NULL DEFAULT 0.0,
  buyer_shipping_amount       REAL NOT NULL DEFAULT 0.0,
  refund_total_amount         REAL NOT NULL DEFAULT 0.0,
  currency                    TEXT NOT NULL DEFAULT 'USD',
  line_item_count             INTEGER NOT NULL DEFAULT 1,
  tracking_synced_at          TEXT,
  raw_summary_json            TEXT NOT NULL DEFAULT '{}',
  synced_at                   TEXT NOT NULL DEFAULT (datetime('now')),
  created_at                  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at                  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, ebay_order_id),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ebay_orders_user_fulfillment
  ON ebay_orders(user_id, order_fulfillment_status, ship_by_date ASC);

CREATE INDEX IF NOT EXISTS idx_ebay_orders_user_sale
  ON ebay_orders(user_id, sale_id)
  WHERE sale_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ebay_orders_user_item
  ON ebay_orders(user_id, item_id)
  WHERE item_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ebay_orders_user_created
  ON ebay_orders(user_id, order_created_at DESC);

CREATE TABLE IF NOT EXISTS ebay_order_fulfillments (
  id                     TEXT PRIMARY KEY,
  user_id                TEXT NOT NULL,
  ebay_order_id          TEXT NOT NULL,
  fulfillment_id         TEXT NOT NULL,
  tracking_number        TEXT,
  shipping_carrier_code  TEXT,
  shipped_date           TEXT,
  line_items_json        TEXT NOT NULL DEFAULT '[]',
  synced_at              TEXT NOT NULL DEFAULT (datetime('now')),
  created_at             TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at             TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, ebay_order_id, fulfillment_id),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ebay_fulfillments_user_order
  ON ebay_order_fulfillments(user_id, ebay_order_id);

CREATE TABLE IF NOT EXISTS ebay_post_order_cases (
  id                   TEXT PRIMARY KEY,
  user_id              TEXT NOT NULL,
  case_source          TEXT NOT NULL
                         CHECK(case_source IN ('fulfillment_cancel', 'fulfillment_refund', 'finances_refund', 'finances_dispute', 'post_order_return', 'post_order_cancel', 'post_order_inquiry', 'fulfillment_payment_dispute', 'manual')),
  external_case_id     TEXT NOT NULL,
  case_type            TEXT NOT NULL
                         CHECK(case_type IN ('return', 'cancellation', 'inquiry', 'refund', 'dispute')),
  ebay_order_id        TEXT,
  sale_id              TEXT,
  item_id              TEXT,
  buyer_handle         TEXT,
  case_status          TEXT NOT NULL DEFAULT 'OPEN',
  requires_action      INTEGER NOT NULL DEFAULT 0,
  reason               TEXT,
  claim_amount         REAL NOT NULL DEFAULT 0.0,
  refund_amount        REAL NOT NULL DEFAULT 0.0,
  currency             TEXT NOT NULL DEFAULT 'USD',
  response_due_at      TEXT,
  opened_at            TEXT,
  closed_at            TEXT,
  local_reconciled_at  TEXT,
  raw_summary_json     TEXT NOT NULL DEFAULT '{}',
  synced_at            TEXT NOT NULL DEFAULT (datetime('now')),
  created_at           TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at           TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, case_source, external_case_id),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ebay_cases_user_status
  ON ebay_post_order_cases(user_id, case_status, requires_action DESC, response_due_at ASC);

CREATE INDEX IF NOT EXISTS idx_ebay_cases_user_order
  ON ebay_post_order_cases(user_id, ebay_order_id)
  WHERE ebay_order_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS ebay_payouts (
  id                   TEXT PRIMARY KEY,
  user_id              TEXT NOT NULL,
  payout_id            TEXT NOT NULL,
  payout_status        TEXT NOT NULL,
  payout_date          TEXT,
  amount               REAL NOT NULL DEFAULT 0.0,
  currency             TEXT NOT NULL DEFAULT 'USD',
  transaction_count    INTEGER NOT NULL DEFAULT 0,
  payout_instrument    TEXT,
  raw_summary_json     TEXT NOT NULL DEFAULT '{}',
  synced_at            TEXT NOT NULL DEFAULT (datetime('now')),
  created_at           TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at           TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, payout_id),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ebay_payouts_user_date
  ON ebay_payouts(user_id, payout_date DESC);

CREATE TABLE IF NOT EXISTS ebay_funds_snapshots (
  user_id              TEXT PRIMARY KEY,
  available_funds      REAL NOT NULL DEFAULT 0.0,
  processing_funds     REAL NOT NULL DEFAULT 0.0,
  funds_on_hold        REAL NOT NULL DEFAULT 0.0,
  total_funds          REAL NOT NULL DEFAULT 0.0,
  currency             TEXT NOT NULL DEFAULT 'USD',
  capabilities_json    TEXT NOT NULL DEFAULT '{}',
  last_pull_status     TEXT NOT NULL DEFAULT 'never',
  last_pull_error      TEXT,
  last_pull_subreqs    INTEGER NOT NULL DEFAULT 0,
  synced_at            TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at           TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ebay_offers (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL,
  source                TEXT NOT NULL DEFAULT 'manual_best_offer'
                          CHECK(source IN ('manual_best_offer', 'negotiation_api', 'ebay_offer_api')),
  direction             TEXT NOT NULL DEFAULT 'incoming'
                          CHECK(direction IN ('incoming', 'outbound')),
  external_offer_id     TEXT,
  thread_id             TEXT,
  item_id               TEXT,
  ebay_listing_id       TEXT,
  sku                   TEXT,
  title_snapshot        TEXT,
  buyer_handle          TEXT,
  offer_price           REAL NOT NULL DEFAULT 0.0,
  counter_price         REAL,
  list_price_snapshot   REAL,
  floor_price_snapshot  REAL,
  shipping_est_snapshot REAL,
  fees_snapshot         REAL,
  ad_fee_snapshot       REAL,
  net_proceeds_snapshot REAL,
  estimated_net_profit  REAL,
  quantity              INTEGER NOT NULL DEFAULT 1,
  status                TEXT NOT NULL DEFAULT 'open'
                          CHECK(status IN ('open', 'accepted', 'declined', 'countered', 'expired', 'withdrawn')),
  expires_at            TEXT,
  last_synced_at        TEXT,
  notes                 TEXT,
  created_at            TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at            TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ebay_offers_user_status_exp
  ON ebay_offers(user_id, status, expires_at ASC);

CREATE INDEX IF NOT EXISTS idx_ebay_offers_user_item
  ON ebay_offers(user_id, item_id)
  WHERE item_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_ebay_offers_user_source_ext
  ON ebay_offers(user_id, source, external_offer_id)
  WHERE external_offer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ebay_offers_user_dir_status
  ON ebay_offers(user_id, direction, status, expires_at ASC);

-- ============================================================
-- MIGRATION 0026: PRICING COMP SNAPSHOTS (Rec #4)
-- ============================================================
CREATE TABLE IF NOT EXISTS item_comp_snapshots (
  id                      TEXT PRIMARY KEY,
  user_id                 TEXT NOT NULL,
  item_id                 TEXT NOT NULL,
  source                  TEXT NOT NULL
                            CHECK(source IN ('ebay_browse', 'ebay_insights')),
  status                  TEXT NOT NULL DEFAULT 'success'
                            CHECK(status IN ('success', 'empty', 'failed')),
  query_text              TEXT NOT NULL,
  category_id             TEXT,
  filters_json            TEXT NOT NULL DEFAULT '{}',
  http_status             INTEGER,
  error_code              TEXT,
  error_message           TEXT,
  upstream_total          INTEGER NOT NULL DEFAULT 0,
  entries_count           INTEGER NOT NULL DEFAULT 0,
  valid_count             INTEGER NOT NULL DEFAULT 0,
  excluded_own_count      INTEGER NOT NULL DEFAULT 0,
  shipping_unknown_count  INTEGER NOT NULL DEFAULT 0,
  min_landed              REAL,
  p25_landed              REAL,
  median_landed           REAL,
  p75_landed              REAL,
  max_landed              REAL,
  item_price_at_fetch     REAL,
  item_floor_at_fetch     REAL,
  subrequest_count        INTEGER NOT NULL DEFAULT 0,
  actor                   TEXT NOT NULL
                            CHECK(actor IN ('jon_ui', 'muse_api', 'system_job', 'ebay_webhook')),
  fetched_at              TEXT NOT NULL DEFAULT (datetime('now')),
  created_at              TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (item_id) REFERENCES auction_items(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_item_comp_snapshots_user_item_fetched
  ON item_comp_snapshots(user_id, item_id, fetched_at DESC);

CREATE INDEX IF NOT EXISTS idx_item_comp_snapshots_user_fetched
  ON item_comp_snapshots(user_id, fetched_at DESC);

ALTER TABLE market_comps ADD COLUMN snapshot_id TEXT;

CREATE INDEX IF NOT EXISTS idx_market_comps_snapshot
  ON market_comps(snapshot_id)
  WHERE snapshot_id IS NOT NULL;

-- ============================================================
-- MIGRATION 0027: PHOTO VERIFICATION (Rec #5)
-- Additive only. Does not alter existing tables or auction_item_images.
-- ============================================================
CREATE TABLE IF NOT EXISTS item_photo_verifications (
  id                       TEXT PRIMARY KEY,
  user_id                  TEXT NOT NULL,
  item_id                  TEXT NOT NULL,
  -- Technical URL health state
  health_status            TEXT NOT NULL DEFAULT 'unchecked'
                             CHECK(health_status IN ('unchecked', 'ok', 'warning', 'broken', 'blocked', 'error')),
  total_urls_checked       INTEGER NOT NULL DEFAULT 0,
  healthy_url_count        INTEGER NOT NULL DEFAULT 0,
  broken_url_count         INTEGER NOT NULL DEFAULT 0,
  blocked_url_count        INTEGER NOT NULL DEFAULT 0,
  low_res_url_count        INTEGER NOT NULL DEFAULT 0,
  url_results_json         TEXT NOT NULL DEFAULT '[]',
  -- Cross-SKU duplicate primary photo snapshot
  primary_photo_identity   TEXT,
  -- Outpost vs eBay snapshot parity state
  parity_status            TEXT NOT NULL DEFAULT 'unknown'
                             CHECK(parity_status IN ('unknown', 'matched', 'cover_mismatch', 'count_mismatch', 'set_mismatch', 'outpost_primary_only')),
  outpost_photo_count      INTEGER NOT NULL DEFAULT 0,
  ebay_photo_count         INTEGER NOT NULL DEFAULT 0,
  parity_detail_json       TEXT NOT NULL DEFAULT '{}',
  -- Human-in-the-loop memorabilia / hologram visual review
  visual_status            TEXT NOT NULL DEFAULT 'unverified'
                             CHECK(visual_status IN ('unverified', 'verified', 'mismatch_flagged', 'not_applicable')),
  checklist_json           TEXT NOT NULL DEFAULT '{}',
  observed_cert_number     TEXT,
  review_notes             TEXT,
  -- Audit & timing metadata
  health_subrequest_count  INTEGER NOT NULL DEFAULT 0,
  health_checked_at        TEXT,
  health_checked_by        TEXT
                             CHECK(health_checked_by IS NULL OR health_checked_by IN ('jon_ui', 'muse_api', 'system_job', 'ebay_webhook')),
  visual_reviewed_at       TEXT,
  visual_reviewed_by       TEXT
                             CHECK(visual_reviewed_by IS NULL OR visual_reviewed_by IN ('jon_ui', 'muse_api', 'system_job', 'ebay_webhook')),
  created_at               TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at               TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, item_id),
  FOREIGN KEY (item_id) REFERENCES auction_items(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_photo_verif_user_health
  ON item_photo_verifications(user_id, health_status, broken_url_count DESC);

CREATE INDEX IF NOT EXISTS idx_photo_verif_user_visual
  ON item_photo_verifications(user_id, visual_status);

CREATE INDEX IF NOT EXISTS idx_photo_verif_user_checked
  ON item_photo_verifications(user_id, health_checked_at ASC);




-- ============================================================
-- MIGRATION 0028: FACEBOOK MARKETPLACE CHANNEL LISTINGS (Rec #6)
-- Safe additive DDL only. Zero existing tables altered or dropped.
-- ============================================================
CREATE TABLE IF NOT EXISTS channel_listings (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL,
  item_id           TEXT NOT NULL,
  channel           TEXT NOT NULL CHECK (channel IN ('facebook_marketplace')),
  channel_status    TEXT NOT NULL DEFAULT 'draft' CHECK (channel_status IN ('draft', 'active', 'pending_pickup', 'needs_delist', 'sold', 'ended')),
  external_id       TEXT,
  listing_url       TEXT,
  delivery_mode     TEXT NOT NULL DEFAULT 'local_pickup' CHECK (delivery_mode IN ('local_pickup', 'shipping', 'local_and_shipping')),
  list_price        REAL,
  est_shipping_cost REAL NOT NULL DEFAULT 0.0,
  pickup_area       TEXT,
  notes             TEXT,
  posted_at         TEXT,
  last_renewed_at   TEXT,
  ended_at          TEXT,
  sold_at           TEXT,
  sold_price        REAL,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, item_id, channel),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (item_id) REFERENCES auction_items(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_channel_listings_user_channel_status
  ON channel_listings(user_id, channel, channel_status);

CREATE INDEX IF NOT EXISTS idx_channel_listings_user_item
  ON channel_listings(user_id, item_id);

CREATE INDEX IF NOT EXISTS idx_channel_listings_user_renewed
  ON channel_listings(user_id, channel, last_renewed_at)
  WHERE channel_status = 'active';

-- ============================================================
-- Recommendation #7: Webhooks Hardening & Event Ingestion (Migration 0029)
-- ============================================================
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

