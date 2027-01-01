-- Migration 0018: Enforce minimum $6.95 estimated outbound shipping cost across all items
-- and recalculate break-even / suggested list prices on active (non-Sold) inventory.
-- Run locally:  npx wrangler d1 execute outpost-db --local --file=./migrations/0018_min_shipping_695.sql
-- Run remotely: npx wrangler d1 execute outpost-db --remote --file=./migrations/0018_min_shipping_695.sql

-- 1. Backfill est_shipping_cost and recalculate min_sell_price / suggested_list_price on non-Sold items below $6.95
UPDATE auction_items
SET
  est_shipping_cost = CASE
    WHEN COALESCE(est_shipping_cost, 0) > 0 AND est_shipping_cost < 6.95 THEN 6.95
    WHEN COALESCE(framing_status, '') LIKE 'Framed%' OR category = 'Framed Photo' THEN 18.0
    WHEN category = 'Guitar' THEN 45.0
    WHEN category IN ('Helmet', 'Bat', 'Basketball') THEN 14.5
    ELSE 6.95
  END,
  min_sell_price = CASE
    WHEN (1.0 - COALESCE(platform_fee_pct, 0) - COALESCE(boost_pct, 0)) > 0.0001 THEN
      ROUND(MAX(0.0, (
        COALESCE(true_total_cost, unit_price, 0.0)
        + CASE
            WHEN COALESCE(est_shipping_cost, 0) > 0 AND est_shipping_cost < 6.95 THEN 6.95
            WHEN COALESCE(framing_status, '') LIKE 'Framed%' OR category = 'Framed Photo' THEN 18.0
            WHEN category = 'Guitar' THEN 45.0
            WHEN category IN ('Helmet', 'Bat', 'Basketball') THEN 14.5
            ELSE 6.95
          END
        + COALESCE(platform_flat_fee, 0.0)
        - (MAX(0.0, COALESCE(buyer_shipping_cost, 0.0)) * (1.0 - COALESCE(platform_fee_pct, 0.0)))
      ) / (1.0 - COALESCE(platform_fee_pct, 0.0) - COALESCE(boost_pct, 0.0))), 2)
    ELSE min_sell_price
  END,
  suggested_list_price = CASE
    WHEN (1.0 - COALESCE(platform_fee_pct, 0) - COALESCE(boost_pct, 0)) > 0.0001 THEN
      ROUND(
        ROUND(MAX(0.0, (
          COALESCE(true_total_cost, unit_price, 0.0)
          + CASE
              WHEN COALESCE(est_shipping_cost, 0) > 0 AND est_shipping_cost < 6.95 THEN 6.95
              WHEN COALESCE(framing_status, '') LIKE 'Framed%' OR category = 'Framed Photo' THEN 18.0
              WHEN category = 'Guitar' THEN 45.0
              WHEN category IN ('Helmet', 'Bat', 'Basketball') THEN 14.5
              ELSE 6.95
            END
          + COALESCE(platform_flat_fee, 0.0)
          - (MAX(0.0, COALESCE(buyer_shipping_cost, 0.0)) * (1.0 - COALESCE(platform_fee_pct, 0.0)))
        ) / (1.0 - COALESCE(platform_fee_pct, 0.0) - COALESCE(boost_pct, 0.0))), 2)
        * (1.0 + COALESCE(target_margin_pct, 0.0))
      , 2)
    ELSE suggested_list_price
  END,
  updated_at = datetime('now')
WHERE status != 'Sold'
  AND (est_shipping_cost IS NULL OR est_shipping_cost < 6.95);

-- 2. Backfill est_shipping_cost on Sold items (preserving historical min_sell_price / suggested_list_price)
UPDATE auction_items
SET
  est_shipping_cost = CASE
    WHEN COALESCE(est_shipping_cost, 0) > 0 AND est_shipping_cost < 6.95 THEN 6.95
    WHEN COALESCE(framing_status, '') LIKE 'Framed%' OR category = 'Framed Photo' THEN 18.0
    WHEN category = 'Guitar' THEN 45.0
    WHEN category IN ('Helmet', 'Bat', 'Basketball') THEN 14.5
    ELSE 6.95
  END,
  updated_at = datetime('now')
WHERE est_shipping_cost IS NULL OR est_shipping_cost < 6.95;
