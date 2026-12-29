# Outpost Tracker v1 API Reference (Generated from Route Table)

Generated directly from `ROUTES` / `ROUTE_MANIFEST` in `outpost/src/worker.js` and `outpost/functions/utils/v1RouteCatalog.js`.

- **Canonical Prefix**: `/outpost/api/v1/*` (emits `X-Outpost-Api-Version: 1`)
- **Legacy Alias Prefix**: `/outpost/api/*` (emits `X-Outpost-Api-Version: 1` and `X-Outpost-Api-Alias: legacy`)
- **Total Routes**: 157
- **Muse Auth Header**: `X-Muse-Api-Key: <key>` (owner-scoped across all `session` and `bearer_or_secret` routes; `session_admin` routes are cookie-only)
- **Strict Validation**: Write endpoints (`POST /v1/items`, `PUT /v1/items/:id`, `POST /v1/items/:id/duplicate`, `POST /v1/sales`, `PUT /v1/sales/:id`, `POST /v1/items/:id/ebay/relist`) return HTTP `400` naming any unknown or disallowed field.
- **End-Listing Note**: No standalone `end-listing` route exists in the Outpost route table; listings are ended in eBay Seller Hub or transitioned via Sale/Relist flows.

| Group | Method | v1 Path | Auth Scope | Payload / Query | Audit Behavior | Summary |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| eBay Operations | `POST` | `/outpost/api/v1/ebay/operations/offers/apply` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ preview_token, confirmed: true, idempotency_key, message? }` | sync_audit (offer_accepted/countered/declined) | Apply confirmed offer response with preview_token and idempotency_key |
| eBay Operations | `POST` | `/outpost/api/v1/ebay/operations/offers/preview` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ offer_id, action, counter_price?, quantity?, message? }` | Read-only | Preview offer response fee/profit ledger and issue 5-min preview_token |
| eBay Operations | `POST` | `/outpost/api/v1/ebay/operations/offers/sync` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | On-demand read-only eBay offers check (gated on sell.offer) |
| Channels | `POST` | `/outpost/api/v1/items/:id/channels/facebook/renew` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{}` | sync_audit (facebook_channel_renewed) | Mark Facebook Marketplace listing renewed today |
| Channels | `GET` | `/outpost/api/v1/channels/facebook/summary` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | Read Facebook Marketplace portfolio summary |
| eBay | `POST` | `/outpost/api/v1/ebay/analytics/ingest-traffic` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ days? }` | sync_audit (pull_ebay_analytics) | Ingest store-wide eBay traffic metrics |
| eBay Operations | `GET` | `/outpost/api/v1/ebay/operations/cases` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?status&type&q&from&to&page&limit&offset` | Read-only | Paginated, date-filtered returns, cancellations, and disputes |
| eBay Operations | `POST` | `/outpost/api/v1/ebay/operations/fee-reconcile-apply` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ preview_token, selected_sale_ids?, idempotency_key? }` | sync_audit + D1 batch | Apply verified fee reconciliation to auction_sales |
| eBay Operations | `POST` | `/outpost/api/v1/ebay/operations/fee-reconcile-preview` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ sale_ids? }` | Read-only | Preview fee and shipping label reconciliation diff with preview_token |
| eBay Operations | `GET` | `/outpost/api/v1/ebay/operations/offers` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?status` | Read-only | List tracked buyer Best Offers with floor check |
| eBay Operations | `POST` | `/outpost/api/v1/ebay/operations/offers` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ item_id, offer_price, buyer_handle?, ... }` | sync_audit (offer_logged) | Log buyer Best Offer locally |
| eBay Operations | `GET` | `/outpost/api/v1/ebay/operations/orders` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?status&q&from&to&page&limit&offset` | Read-only | Paginated, date-filtered eBay orders queue with fulfillment tracking |
| eBay Operations | `GET` | `/outpost/api/v1/ebay/operations/payouts` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | List bank payouts, funds summary, and fee variances |
| eBay Operations | `POST` | `/outpost/api/v1/ebay/operations/pull` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ since_days?, probe_post_order? }` | sync_audit (pull_ebay_operations) | Pull Fulfillment orders, tracking, Finances transactions, payouts, and Post-Order cases |
| eBay Operations | `POST` | `/outpost/api/v1/ebay/operations/return-reconcile-apply` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ case_id, preview_token, target_status?, shipping_loss? }` | sync_audit (reconcile_return_local) | Apply verified local return settlement |
| eBay Operations | `POST` | `/outpost/api/v1/ebay/operations/return-reconcile-preview` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ case_id, target_status?, shipping_loss? }` | Read-only | Preview local return settlement diff with preview_token |
| eBay Operations | `GET` | `/outpost/api/v1/ebay/operations/summary` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | Read shipping, case, fee drift, offer, and funds counts |
| eBay | `POST` | `/outpost/api/v1/ebay/reconcile-runs/dismiss` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ item_id, fields }` | sync_audit (reconcile_dismissed) | Dismiss Reconcile field diff |
| eBay | `POST` | `/outpost/api/v1/ebay/reconcile-runs/item-status` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ run_id, item_id, apply_status }` | D1 write | Update per-item Reconcile queue status |
| eBay | `GET` | `/outpost/api/v1/ebay/reconcile-runs/latest` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | Read latest persisted Reconcile review queue |
| eBay | `GET` | `/outpost/api/v1/ebay/taxonomy/aspects` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?category_id=...` | Read-only | Fetch required and recommended eBay aspects for category |
| eBay | `GET` | `/outpost/api/v1/ebay/taxonomy/suggest` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?q=...` | Read-only | Suggest eBay leaf categories for query |
| Webhooks | `POST` | `/outpost/api/v1/webhooks/subscriptions/apply` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ preview_token, confirmed: true, idempotency_key }` | sync_audit (webhook_subscription_updated) | Apply confirmed eBay notification subscription change with idempotency_key |
| Webhooks | `POST` | `/outpost/api/v1/webhooks/subscriptions/preview` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ action, topic_key, subscription_id? }` | Read-only | Preview eBay notification subscription change and issue 5-min preview_token |
| eBay Operations | `PUT` | `/outpost/api/v1/ebay/operations/offers/:id` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ status?, offer_price?, notes? }` | sync_audit (offer_updated) | Update local buyer Best Offer status or price |
| Imports | `GET` | `/outpost/api/v1/import/batches/:id/file` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | Download archived import batch file |
| Channels | `GET` | `/outpost/api/v1/items/:id/channels/facebook` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | Read Facebook Marketplace channel state and 0%/5% economics |
| Channels | `PUT` | `/outpost/api/v1/items/:id/channels/facebook` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ channel_status, list_price?, fulfillment_mode?, listing_url?, ... }` | sync_audit (facebook_channel_updated) | Create or update Facebook Marketplace channel listing |
| Channels | `DELETE` | `/outpost/api/v1/items/:id/channels/facebook` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | sync_audit (facebook_channel_removed) | Remove Facebook Marketplace channel listing |
| eBay | `POST` | `/outpost/api/v1/items/:id/ebay/migrate` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ mode: "preview"\|"execute", dry_run?, preview_token? }` | sync_audit (migrate_listing intent+outcome) | Preview-first single-listing Seller Hub -> Inventory API migration |
| eBay | `POST` | `/outpost/api/v1/items/:id/ebay/relist` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ mode: "preview"\|"execute", dry_run?, preview_token?, idempotency_key?, price?, quantity? }` | sync_audit (relist_on_ebay intent+outcome) | Preview-first Inventory API relist via publishOffer (0->1 qty bump, SKU/offer continuity) |
| Admin | `GET` | `/outpost/api/v1/admin/stats` | Cookie Admin Only (`is_admin = 1`; Muse API Key excluded) | `None` | Read-only | Platform admin metrics (cookie-only admin, excluded from Muse API Key) |
| AI | `POST` | `/outpost/api/v1/ai/generate-ebay-details` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ item_id?, title, category?, notes? }` | None | Generate Gemini eBay listing condition and key details HTML |
| Attention | `POST` | `/outpost/api/v1/attention/run` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ mode?: "full"\|"d1_only" }` | sync_audit (attention_detection_run) | Run Attention detection (full or d1_only) |
| Auth | `POST` | `/outpost/api/v1/auth/forgot-password` | Public (No auth required) | `{ email }` | None | Initiate password recovery flow |
| Auth | `POST` | `/outpost/api/v1/auth/login` | Public (No auth required) | `{ email, password }` | None | Authenticate and issue HttpOnly session cookie |
| Auth | `POST` | `/outpost/api/v1/auth/logout` | Public (No auth required) | `{ all?: boolean }` | None | Clear session cookie (optional global logout) |
| Auth | `GET` | `/outpost/api/v1/auth/me` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | Read current authenticated user profile |
| Auth | `POST` | `/outpost/api/v1/auth/register` | Public (No auth required) | `{ email, password, name? }` | None | Register user account |
| Auth | `POST` | `/outpost/api/v1/auth/reset-password` | Public (No auth required) | `{ token, new_password }` | None | Complete password reset and bump token_version |
| Auth | `POST` | `/outpost/api/v1/auth/security-question` | Public (No auth required) | `{ email, answer }` | None | Verify security question challenge |
| Auth | `POST` | `/outpost/api/v1/auth/update-profile` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ name?, current_password?, new_password? }` | None | Update authenticated user profile or password |
| Auth | `GET` | `/outpost/api/v1/auth/verify-email` | Public (No auth required) | `?token=...` | Read-only | Inspect email verification token status |
| Auth | `POST` | `/outpost/api/v1/auth/verify-email` | Public (No auth required) | `{ token \| code }` | None | Consume email verification OTP/token |
| Comps | `GET` | `/outpost/api/v1/comps/capabilities` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?force=1` | Read-only | Probe Browse vs Marketplace Insights API availability |
| Comps | `GET` | `/outpost/api/v1/comps/market` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?item_id` | Read-only | List market comps |
| Comps | `POST` | `/outpost/api/v1/comps/market` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ item_id, title, price, source? }` | sync_audit (comp_logged) | Log manual or Muse market comp |
| Comps | `POST` | `/outpost/api/v1/comps/refresh` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ item_id?, query?, force? }` | sync_audit (pull_ebay_comps) | Refresh active eBay Browse comps for an item or query |
| Comps | `POST` | `/outpost/api/v1/comps/refresh-batch` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ mode?, item_ids?, force? }` | sync_audit (pull_ebay_comps) | Bounded sequential batch comp refresh |
| Comps | `GET` | `/outpost/api/v1/comps/snapshots` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?item_id` | Read-only | Read cached comp snapshots and price guidance |
| eBay | `GET` | `/outpost/api/v1/ebay/account-policies` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | Fetch eBay fulfillment, return, and payment policies |
| eBay | `GET` | `/outpost/api/v1/ebay/active-listings` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?refresh=1` | sync_audit (pull_ebay_listings_cache on refresh) | List active eBay store listings from Inventory API / cache |
| eBay | `GET` | `/outpost/api/v1/ebay/analytics` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?item_id&days&quota_only=1` | Read-only / pull_ebay_analytics | Read item traffic metrics and daily Analytics API quota |
| eBay | `GET` | `/outpost/api/v1/ebay/category-conditions` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?category_id=...&force=1` | Read-only | Fetch eBay item condition policies for category |
| eBay | `POST` | `/outpost/api/v1/ebay/create-listing` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ item_id, title, price, category_id, ... }` | sync_audit (publish_to_ebay intent+outcome) | Create and publish new eBay Inventory API listing |
| eBay | `GET` | `/outpost/api/v1/ebay/find-listings` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?q` | Read-only | Search seller eBay listings |
| eBay | `GET` | `/outpost/api/v1/ebay/item-snapshot` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?listing_id=...` | Read-only | Read live or ended eBay listing snapshot |
| eBay | `GET` | `/outpost/api/v1/ebay/match-sold-vinescout` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | Suggest VineScout matches for sold eBay orders |
| eBay | `POST` | `/outpost/api/v1/ebay/match-sold-vinescout` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ item_id, sale_price, sale_date, ebay_order_id? }` | sync_audit (sale_create) | Confirm VineScout sold order match |
| eBay | `POST` | `/outpost/api/v1/ebay/migrate-listings` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ listing_ids? }` | sync_audit (migrate_listing) | Batch migrate Seller Hub listings to Inventory API |
| eBay | `GET` | `/outpost/api/v1/ebay/oauth-status` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | Validate eBay OAuth connection, expiry, and scopes |
| eBay | `POST` | `/outpost/api/v1/ebay/push-sku` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ item_ids? }` | sync_audit (push_to_ebay) | Push Outpost SKUs to eBay listings |
| eBay | `POST` | `/outpost/api/v1/ebay/reconcile` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{}` | sync_audit (pull_ebay_fees) | Pull eBay Finances fees (deprecated alias) |
| eBay | `POST` | `/outpost/api/v1/ebay/reconcile-baseline` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ item_id?, item_ids?, all? }` | sync_audit (baseline_established) | Establish last-synced snapshot baseline |
| eBay | `POST` | `/outpost/api/v1/ebay/reconcile-inventory` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ item_ids?, deep? }` | sync_audit (reconcile) | Three-way read-only compare across Listed items vs live eBay vs baseline |
| eBay | `POST` | `/outpost/api/v1/ebay/revise-item` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ item_id, dry_run?, preview_token?, idempotency_key?, ... }` | sync_audit (push_to_ebay intent+outcome) | Push title/description/aspects updates to live listing (preview_token required) |
| eBay | `POST` | `/outpost/api/v1/ebay/sync-all` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ manual?, force_analytics? }` | sync_audit + outpost_sync_history | Batch pull from eBay (eBay-authoritative fields + exact PAID order auto-record) |
| eBay | `POST` | `/outpost/api/v1/ebay/sync-apply` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ item_id, preview_token, selected_fields?, idempotency_key? }` | sync_audit (pull_from_ebay / push_to_ebay) | Apply verified pull/push sync diff using preview_token |
| eBay | `POST` | `/outpost/api/v1/ebay/sync-item` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ item_id }` | sync_audit (pull_from_ebay) | Pull single item from eBay (deprecated alias) |
| eBay | `POST` | `/outpost/api/v1/ebay/sync-preview` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ item_id, direction, patch?, selected_fields? }` | Read-only | Unified read-only pull/push diff preview with 15m HMAC preview_token |
| eBay | `POST` | `/outpost/api/v1/ebay/sync-undo` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ operation_id, dry_run?, preview_token? }` | sync_audit (undo) | Preview or execute guarded undo of reversible sync_audit operation |
| Webhooks | `GET` | `/outpost/api/v1/ebay/webhook` | Public (No auth required) | `?challenge_code=...` | None | eBay challenge handshake verification |
| Webhooks | `POST` | `/outpost/api/v1/ebay/webhook` | eBay Cryptographic Signature (`X-EBAY-SIGNATURE` / HMAC) | `eBay notification JSON` | webhook_events + sync_audit | Ingest cryptographically verified eBay marketplace webhook event |
| Export & Sync | `GET` | `/outpost/api/v1/export/vinescout-inventory` | Muse API Key (`X-Muse-Api-Key`), Bearer/Integration Secret, or Session Cookie | `None` | Read-only | Export inventory catalog for VineScout |
| Export & Sync | `GET` | `/outpost/api/v1/export/vinescout-sales` | Muse API Key (`X-Muse-Api-Key`), Bearer/Integration Secret, or Session Cookie | `None` | Read-only | Export sales log for VineScout |
| Imports | `POST` | `/outpost/api/v1/import/amazon` | Muse API Key (`X-Muse-Api-Key`), Bearer/Integration Secret, or Session Cookie | `{ order_id, asin, title, etv?, ... }` | D1 batch | Ingest Amazon / Vine order payload |
| Imports | `GET` | `/outpost/api/v1/import/amazon-token` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | Get Amazon import token status |
| Imports | `POST` | `/outpost/api/v1/import/amazon-token` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ token }` | D1 write | Update Amazon import token |
| Imports | `POST` | `/outpost/api/v1/import/amazon-url` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ url }` | D1 batch | Parse single Amazon product/order URL |
| Imports | `POST` | `/outpost/api/v1/import/batch` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ items, invoice, strategy? }` | D1 batch | Batch spreadsheet/JSON import |
| Imports | `GET` | `/outpost/api/v1/import/batches` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | List import batch history |
| Items | `POST` | `/outpost/api/v1/items/auto-sku` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{}` | D1 batch | Assign OP-YYMMDD-XXXX SKUs to items missing SKUs |
| Items | `POST` | `/outpost/api/v1/items/bulk-update` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ item_ids, patch }` | sync_audit (bulk_update) | Bulk update inventory items |
| Items | `GET` | `/outpost/api/v1/items/completeness` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?status` | Read-only | Listing completeness 0-100 scores and grades |
| Items | `GET` | `/outpost/api/v1/items/enriched` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?q&status&channel&category&page&limit` | Read-only | Enriched inventory search with status counts and ?channel= filter |
| Items | `GET` | `/outpost/api/v1/items/image-preview` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?url\|asin\|item_id` | Read-only | Preview external product image URL (no D1 write) |
| Items | `POST` | `/outpost/api/v1/items/image-preview` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ item_id, image_url }` | sync_audit (pull_item_image) | Pull and persist item primary image URL |
| Items | `POST` | `/outpost/api/v1/items/reprice-apply` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ items, preview_token, idempotency_key? }` | sync_audit (reprice_apply) | Apply repricing changes (preview_token required) |
| Items | `GET` | `/outpost/api/v1/items/reprice-candidates` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?tier` | Read-only | List aging decay reprice candidates |
| Alerts | `POST` | `/outpost/api/v1/market-alerts/refresh-all` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{}` | sync_audit (pull_ebay_comps) | Refresh active comp alerts |
| Photos | `GET` | `/outpost/api/v1/photos/summary` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?item_id` | Read-only | Read portfolio or single-item photo health and parity summary |
| Photos | `POST` | `/outpost/api/v1/photos/verify-batch` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ primary_only?, force? }` | sync_audit (photo_health_batch_checked) | Bounded batch photo URL health verification |
| Sync & Reports | `GET` | `/outpost/api/v1/reports/non-vine-pnl` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?from&to` | Read-only | Non-Vine invoice spend vs realized sales P&L |
| Sync & Reports | `GET` | `/outpost/api/v1/reports/tax` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?year` | Read-only | Generate Schedule C tax summary report |
| Export & Sync | `POST` | `/outpost/api/v1/sync/all` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ force_analytics? }` | sync_audit (sync_all) + freshness timestamps | Run full 4-step pipeline (Listing Pull -> Operations Pull -> Reconcile -> Attention) under 50 subrequests |
| Export & Sync | `GET` | `/outpost/api/v1/sync/audit` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?actor&direction&operation&item_id&limit&offset` | Read-only | Read global append-only sync_audit activity feed |
| Sync & Reports | `GET` | `/outpost/api/v1/sync/finance` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | Export resale cash-flow summary for Finance OS |
| Sync & Reports | `POST` | `/outpost/api/v1/sync/finance` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{}` | D1 write | Push reconciled revenue summary |
| Export & Sync | `POST` | `/outpost/api/v1/sync/item` | Muse API Key (`X-Muse-Api-Key`), Bearer/Integration Secret, or Session Cookie | `{ order_id, asin, title, ... }` | D1 batch | Ingest single VineScout/Amazon item |
| Export & Sync | `GET` | `/outpost/api/v1/sync/settings` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | Read sync automation settings, history, and per-pipeline freshness |
| Export & Sync | `PUT` | `/outpost/api/v1/sync/settings` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ ebay_auto_sync?, ebay_sync_interval_m?, vscout_auto_sync?, vscout_sync_interval_m?, track_shipping_package?, track_storage_location? }` | D1 write | Update sync automation intervals and toggles |
| Export & Sync | `GET` | `/outpost/api/v1/sync/vinescout-catalog` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | Pull VineScout catalog feed |
| Export & Sync | `POST` | `/outpost/api/v1/sync/vinescout-catalog` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ items }` | D1 batch | Push VineScout catalog sync updates |
| Webhooks | `PUT` | `/outpost/api/v1/webhooks/pause` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ paused: boolean, reason? }` | sync_audit (webhook_pause_updated) | Pause or resume automatic webhook store updates (KV-backed) |
| Webhooks | `GET` | `/outpost/api/v1/webhooks/status` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | Read webhook configuration booleans, pause state, freshness, 7-day counts, and recent deliveries |
| Webhooks | `GET` | `/outpost/api/v1/webhooks/subscriptions` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | List allowlisted eBay notification topics (gated on commerce.notification.subscription) |
| Attention | `POST` | `/outpost/api/v1/attention/:id/dismiss` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ reason }` | sync_audit (attention_dismissed) | Dismiss attention item with required reason |
| Attention | `POST` | `/outpost/api/v1/attention/:id/reopen` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{}` | sync_audit (attention_reopened) | Reopen snoozed or dismissed attention item |
| Attention | `POST` | `/outpost/api/v1/attention/:id/snooze` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ days: 7\|30, reason? }` | sync_audit (attention_snoozed) | Snooze attention item for 7 or 30 days |
| Comps | `PUT` | `/outpost/api/v1/comps/market/:id` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ title?, price?, notes? }` | sync_audit (comp_updated) | Update market comp entry |
| Comps | `DELETE` | `/outpost/api/v1/comps/market/:id` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | D1 write | Delete market comp entry |
| Imports | `GET` | `/outpost/api/v1/import/batches/:id` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | Get import batch details |
| Integrations | `POST` | `/outpost/api/v1/integrations/:id/revoke` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | D1 write | Revoke integration secret |
| Items | `POST` | `/outpost/api/v1/items/:id/duplicate` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ sku?, overrides?, idempotency_key? }` | sync_audit (item_duplicate) | Duplicate an item for multi-unit inventory with fresh SKU |
| Items | `GET` | `/outpost/api/v1/items/:id/history` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?actor&direction&operation&limit` | Read-only | Read append-only sync_audit history for an item |
| Photos | `PUT` | `/outpost/api/v1/items/:id/photo-review` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ visual_status, observed_cert_number?, review_notes? }` | sync_audit (photo_review_updated) | Record human visual hologram/photo review |
| Photos | `POST` | `/outpost/api/v1/items/:id/photo-verify` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{}` | sync_audit (photo_health_checked) | Verify item photo URL health and eBay parity |
| Channels | `GET` | `/outpost/api/v1/items/:id/platform-listings` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | List cross-channel platform listings for item |
| Channels | `POST` | `/outpost/api/v1/items/:id/platform-listings` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ platform_name, external_listing_id?, listing_url?, status? }` | sync_audit (platform_listing_change) | Create cross-channel platform listing |
| Channels | `PUT` | `/outpost/api/v1/items/:id/platform-listings` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ platform_name, status?, listing_url?, ... }` | sync_audit (platform_listing_change) | Update cross-channel platform listing |
| Channels | `DELETE` | `/outpost/api/v1/items/:id/platform-listings` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?platform_name=...` | sync_audit (platform_listing_change) | Delete cross-channel platform listing |
| Attention | `GET` | `/outpost/api/v1/attention` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?status&severity&rule` | Read-only (auto-wakes expired snoozes) | Read unified Attention Queue items and counts |
| Comps | `GET` | `/outpost/api/v1/comps` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?item_id` | Read-only | List item comp records |
| Comps | `POST` | `/outpost/api/v1/comps` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ item_id, comp_1?, comp_2?, comp_3? }` | D1 write | Create item comp record |
| Dashboard | `GET` | `/outpost/api/v1/dashboard` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | Portfolio KPIs, attribution, non-Vine P&L, and pipeline freshness |
| Integrations | `GET` | `/outpost/api/v1/integrations` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | List API integration keys |
| Integrations | `POST` | `/outpost/api/v1/integrations` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ label }` | D1 write | Create scoped integration secret |
| Invoices | `GET` | `/outpost/api/v1/invoices` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?page&limit` | Read-only | List vendor invoices |
| Invoices | `POST` | `/outpost/api/v1/invoices` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ invoice_ref, invoice_date, items, ... }` | D1 batch | Create vendor invoice and line items |
| Items | `GET` | `/outpost/api/v1/items` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?status&prep_status&invoice_id&q&page&limit` | Read-only | List inventory items with filters and pagination |
| Items | `POST` | `/outpost/api/v1/items` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ item_name, sku?, unit_price?, source?, date_acquired?, asin?, notes?, ... }` | sync_audit (item_create) | Create standalone or invoice-linked inventory item (auto SKU or supplied SKU) |
| Alerts | `GET` | `/outpost/api/v1/market-alerts` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?unread_only` | Read-only | List market and pending sale alerts |
| Platforms | `GET` | `/outpost/api/v1/platforms` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | List selling platforms and fee schedules |
| Platforms | `POST` | `/outpost/api/v1/platforms` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ name, fee_pct, flat_fee, is_default? }` | D1 batch | Create selling platform preset |
| Sales | `GET` | `/outpost/api/v1/sales` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `?platform&channel_group&q&from&to&category&page&limit` | Read-only | List sales with profit/ROI summary and fulfillment joins |
| Sales | `POST` | `/outpost/api/v1/sales` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ item_id, sale_date, platform, gross_sale_price, ebay_order_id?, ... }` | sync_audit (sale_create) | Create or merge-upsert a sale (strict 400 on unknown fields) |
| Supplies | `GET` | `/outpost/api/v1/supplies` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | List shipping and packing supplies |
| Supplies | `POST` | `/outpost/api/v1/supplies` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ name, cost, quantity?, purchased_at? }` | D1 write | Add supply purchase |
| Platform | `GET` | `/outpost/api/v1/version` | Public (No auth required) | `None` | Read-only | Public API version discovery (X-Outpost-Api-Version: 1) |
| Comps | `GET` | `/outpost/api/v1/comps/:id` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | Get single comp record |
| Comps | `PUT` | `/outpost/api/v1/comps/:id` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ comp_1?, comp_2?, comp_3?, recommended_list_price? }` | D1 write | Update item comp record |
| Comps | `DELETE` | `/outpost/api/v1/comps/:id` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | D1 write | Delete item comp record |
| Integrations | `DELETE` | `/outpost/api/v1/integrations/:id` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | D1 write | Delete revoked integration secret |
| Invoices | `GET` | `/outpost/api/v1/invoices/:id` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | Get single invoice and attached items |
| Invoices | `PUT` | `/outpost/api/v1/invoices/:id` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ invoice_ref?, shipping?, tax?, discount? }` | D1 batch | Update invoice metadata and reprorate |
| Invoices | `DELETE` | `/outpost/api/v1/invoices/:id` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | D1 batch | Delete invoice and cascading items |
| Items | `GET` | `/outpost/api/v1/items/:id` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | Get single item with attributes, comps, sale, and bundle info |
| Items | `PUT` | `/outpost/api/v1/items/:id` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ item_name?, status?, source?, date_acquired?, asin?, notes?, dry_run?, ... }` | sync_audit (local_edit with operation_id & before/after) | Update item fields and attributes (strict 400 on unknown fields) |
| Items | `DELETE` | `/outpost/api/v1/items/:id` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ confirm: true } \| { preview_token } \| { dry_run: true }` | sync_audit (item_delete) | Delete unsold item (requires confirm: true or preview_token) |
| Alerts | `PUT` | `/outpost/api/v1/market-alerts/:id` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ is_read? }` | D1 write | Mark market alert read or update threshold |
| Platforms | `PUT` | `/outpost/api/v1/platforms/:id` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ name?, fee_pct?, flat_fee?, is_default? }` | D1 batch | Update selling platform preset |
| Platforms | `DELETE` | `/outpost/api/v1/platforms/:id` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | D1 write | Delete selling platform preset |
| Sales | `GET` | `/outpost/api/v1/sales/:id` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | Read-only | Get single sale record |
| Sales | `PUT` | `/outpost/api/v1/sales/:id` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ ebay_order_id?, ebay_order_id_source?, fee_reconciled_at?, gross_sale_price?, ... }` | sync_audit (sale_update) | Update any writable sale field including ebay_order_id and fee_reconciled_at (strict 400 on unknown fields) |
| Sales | `DELETE` | `/outpost/api/v1/sales/:id` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ confirm: true } \| { preview_token } \| { dry_run: true }` | sync_audit (sale_delete) | Delete sale or record buyer return (requires confirm: true or preview_token) |
| Supplies | `PUT` | `/outpost/api/v1/supplies/:id` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `{ name?, cost?, quantity? }` | D1 write | Update supply purchase |
| Supplies | `DELETE` | `/outpost/api/v1/supplies/:id` | Muse API Key (`X-Muse-Api-Key`) or Session Cookie | `None` | D1 write | Delete supply purchase |
