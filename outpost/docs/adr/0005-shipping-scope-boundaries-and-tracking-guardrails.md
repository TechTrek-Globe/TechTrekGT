# ADR-0005: Shipping Scope Boundaries, Tracking Guardrails, and Migration 0031 Independence

- **Date**: 2026-12-29
- **Status**: Accepted (Tranche 2.2A implemented; zero D1 migrations; tracking upload behind `EBAY_SHIPPING_ACTIONS_ENABLED="false"`; live label purchasing deferred to Tranche 2.2B post-probe)
- **App**: TechTrekGT - Outpost Tracker (`e:/TechTrekGT/outpost`)

## Context

Outpost's existing **Sales Log > Shipping** tab (`src/components/operations/ShippingQueueTab.jsx`) was read-only with static copy delegating label purchase to eBay Seller Hub and zero permission banners, on-demand tracking refresh, or tracking upload guardrails. In addition, `ORDER_SHIP_BY_OVERDUE` and `ORDER_SHIP_BY_SOON` in `functions/utils/attentionEngine.js` embedded `buyer_handle` in `evidence_json`.

Under TechTrekGT's Production 18-scope contract (`docs/adr/0001-ebay-oauth-reconsent-and-marketplace-insights-guardrail.md`), shipping uses `commerce.shipping` and `sell.fulfillment` only. `sell.logistics` is not granted in that contract.

## Decisions

1. **Strict Scope and Protocol Boundary**:
   - Use only `sell.fulfillment` (tracking refresh/upload) and `commerce.shipping` (future label tools).
   - Zero `sell.logistics` calls or scopes, zero Trading XML (`CompleteSale`, `GetOrders`), and zero Production Marketplace Insights outbound calls.
2. **Zero-Migration Tranche 2.2A; Defer Label Purchase to Tranche 2.2B**:
   - Tranche 2.2A adds on-demand tracking refresh via existing `GET /sell/fulfillment/v1/order/{orderId}/shipping_fulfillment` (`AbortSignal.timeout(15000)`, bounded to `6` orders per click) and preview/apply tracking-upload guardrails.
   - Live label quote/purchase adapters and optional Migration `0034_shipping_labels.sql` (coordinated after deferred Phase 2.1B Migration `0033`) stay deferred to Tranche 2.2B after a read-only `commerce.shipping` Production probe confirms exact endpoints and payloads.
3. **Independent Capability Gating and Preview-Before-Apply (`functions/utils/shippingControl.js`)**:
   - Evaluate `fulfillment_read` (`sell.fulfillment` or `sell.fulfillment.readonly`), `fulfillment_write` (`sell.fulfillment` only), `shipping_labels` (`commerce.shipping` only), `label_quotes_live: false`, and `actions_enabled` independently using token-exact helpers in `functions/utils/ebayScopes.js`.
   - Ungranted scopes return plain `"Available after updating eBay permissions"` with `0` outbound eBay calls while local D1 orders remain readable.
   - Add `3` session-authenticated routes (`160 -> 163`): `POST /api/ebay/operations/shipping/sync`, `POST /api/ebay/operations/shipping/preview`, and `POST /api/ebay/operations/shipping/apply` (auto-normalized under `/api/v1/...`).
   - Enforce default kill switch `EBAY_SHIPPING_ACTIONS_ENABLED="false"` (`503`), token-exact write scope (`403`), `confirmed: true` (`400`), `idempotency_key` (`400`), 5-min user-bound HMAC-SHA256 `preview_token` (binding `tracking_hash` and `state_hash`, never storing raw tracking in tokens), 10-min `RATE_LIMIT_KV` idempotency replay (`outpost_shipping_idem:v1:${userId}:${idempotencyKey}`), cancelled/cancel-pending/duplicate conflict checks (`409`), `sync_audit` intent/outcome rows (`SHIPPING_TRACKING_SYNCED`, `SHIPPING_TRACKING_UPLOADED`), and fail-closed `503` while the live tracking-upload adapter is disabled.
4. **Zero Silent Ledger Mutation and Attention Privacy Cleanup**:
   - Tracking sync/upload updates only `ebay_order_fulfillments` and `ebay_orders`; it never mutates `auction_sales` or `auction_items`.
   - Omit `buyer_handle` from `ORDER_SHIP_BY_OVERDUE` and `ORDER_SHIP_BY_SOON` `evidence_json`.
5. **Strict Independence from Migration 0031 Preferences**:
   - `track_shipping_package` and `track_storage_location` in `outpost_sync_settings` control only item modal field visibility and completeness scoring. They never hide orders, block tracking refresh/upload, or alter shipping permissions.
6. **Zero-New-Tab Plain-English UI and Structured Log Redaction**:
   - Merge strictly into existing **Sales Log > Shipping** (`OPS_TABS` remains `5`, net tab change: `0`) with one-line `$0.00` header explainer, two independent capability pills, calm Settings banner, `"Refresh tracking"`, `"Add tracking"` accessible preview modal, and Seller Hub link.
   - Emit single-line allowlisted JSON logs (`scope: 'ebay_shipping'`) excluding `buyer_handle`, buyer PII, full tracking numbers, tokens, cookies, and `preview_token`.

## Rejected Alternatives

- Calling `sell.logistics` (not in the 18-scope Production contract).
- Using legacy Trading XML (`CompleteSale`) for tracking upload.
- One-click tracking upload without preview confirmation, idempotency, and kill switch.
- Silently updating `auction_sales.actual_shipping_cost` or `auction_items.status` on tracking upload.
- Coupling Migration 0031 display toggles (`track_shipping_package`, `track_storage_location`) to API permissions or order visibility.
- Adding a new top-level or Sales Log tab.
- Adding a D1 shipping labels table before probing live `commerce.shipping` payloads.

## Consequences

- Route table expands from `160` to `163` routes (`docs/v1-api-reference.md` regenerated via `npm run docs:api`).
- `EBAY_SHIPPING_ACTIONS_ENABLED` remains `"false"` in `wrangler.jsonc`; `POST /api/ebay/operations/shipping/apply` fails closed with `503`.
- `outpost-db` remains at `43` tables (zero migrations in Tranche 2.2A).
- `docs/_plans/phase22-shipping-workflow.md` is retired (deleted) now that ADR-0005 and `docs/03_features.md` record all permanent decisions. `docs/_plans/phase21-offers-management.md` is retained for Tranche 2.1B.
