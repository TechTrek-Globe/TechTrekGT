-- Migration 0025: Recommendation #3 - Offers, Shipping/Fulfillment, Returns/Cases, and Payouts/Funds.
-- Strictly additive. Zero existing tables altered, rebuilt, or dropped.
-- Rollback:
--   DROP INDEX IF EXISTS idx_ebay_offers_user_source_ext;
--   DROP INDEX IF EXISTS idx_ebay_offers_user_item;
--   DROP INDEX IF EXISTS idx_ebay_offers_user_status_exp;
--   DROP TABLE IF EXISTS ebay_offers;
--   DROP TABLE IF EXISTS ebay_funds_snapshots;
--   DROP INDEX IF EXISTS idx_ebay_payouts_user_date;
--   DROP TABLE IF EXISTS ebay_payouts;
--   DROP INDEX IF EXISTS idx_ebay_cases_user_order;
--   DROP INDEX IF EXISTS idx_ebay_cases_user_status;
--   DROP TABLE IF EXISTS ebay_post_order_cases;
--   DROP INDEX IF EXISTS idx_ebay_fulfillments_user_order;
--   DROP TABLE IF EXISTS ebay_order_fulfillments;
--   DROP INDEX IF EXISTS idx_ebay_orders_user_created;
--   DROP INDEX IF EXISTS idx_ebay_orders_user_item;
--   DROP INDEX IF EXISTS idx_ebay_orders_user_sale;
--   DROP INDEX IF EXISTS idx_ebay_orders_user_fulfillment;
--   DROP TABLE IF EXISTS ebay_orders;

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
                         CHECK(case_source IN ('fulfillment_cancel', 'fulfillment_refund', 'finances_refund', 'finances_dispute', 'post_order_return', 'manual')),
  external_case_id     TEXT NOT NULL,
  case_type            TEXT NOT NULL
                         CHECK(case_type IN ('return', 'cancellation', 'refund', 'dispute')),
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
                          CHECK(source IN ('manual_best_offer', 'negotiation_api')),
  external_offer_id     TEXT,
  item_id               TEXT,
  ebay_listing_id       TEXT,
  sku                   TEXT,
  title_snapshot        TEXT,
  buyer_handle          TEXT,
  offer_price           REAL NOT NULL DEFAULT 0.0,
  list_price_snapshot   REAL,
  floor_price_snapshot  REAL,
  estimated_net_profit  REAL,
  quantity              INTEGER NOT NULL DEFAULT 1,
  status                TEXT NOT NULL DEFAULT 'open'
                          CHECK(status IN ('open', 'accepted', 'declined', 'countered', 'expired', 'withdrawn')),
  expires_at            TEXT,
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
