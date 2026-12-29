/**
 * v1RouteCatalog.js - Route-table-driven metadata catalog for all 160 Outpost v1 API routes.
 * Pure ESM: shared between scripts/generate-v1-api-reference.mjs and tests/v1-api-reference-parity.test.js.
 */

export const V1_ROUTE_CATALOG = Object.freeze({
  // Auth
  'POST /api/auth/register': { group: 'Auth', summary: 'Register user account', payload: '{ email, password, name? }', audit: 'None' },
  'POST /api/auth/login': { group: 'Auth', summary: 'Authenticate and issue HttpOnly session cookie', payload: '{ email, password }', audit: 'None' },
  'POST /api/auth/forgot-password': { group: 'Auth', summary: 'Initiate password recovery flow', payload: '{ email }', audit: 'None' },
  'POST /api/auth/reset-password': { group: 'Auth', summary: 'Complete password reset and bump token_version', payload: '{ token, new_password }', audit: 'None' },
  'POST /api/auth/security-question': { group: 'Auth', summary: 'Verify security question challenge', payload: '{ email, answer }', audit: 'None' },
  'POST /api/auth/update-profile': { group: 'Auth', summary: 'Update authenticated user profile or password', payload: '{ name?, current_password?, new_password? }', audit: 'None' },
  'GET /api/auth/me': { group: 'Auth', summary: 'Read current authenticated user profile', payload: 'None', audit: 'Read-only' },
  'GET /api/auth/verify-email': { group: 'Auth', summary: 'Inspect email verification token status', payload: '?token=...', audit: 'Read-only' },
  'POST /api/auth/verify-email': { group: 'Auth', summary: 'Consume email verification OTP/token', payload: '{ token | code }', audit: 'None' },
  'POST /api/auth/logout': { group: 'Auth', summary: 'Clear session cookie (optional global logout)', payload: '{ all?: boolean }', audit: 'None' },

  // Invoices
  'GET /api/invoices': { group: 'Invoices', summary: 'List vendor invoices', payload: '?page&limit', audit: 'Read-only' },
  'POST /api/invoices': { group: 'Invoices', summary: 'Create vendor invoice and line items', payload: '{ invoice_ref, invoice_date, items, ... }', audit: 'D1 batch' },
  'GET /api/invoices/:id': { group: 'Invoices', summary: 'Get single invoice and attached items', payload: 'None', audit: 'Read-only' },
  'PUT /api/invoices/:id': { group: 'Invoices', summary: 'Update invoice metadata and reprorate', payload: '{ invoice_ref?, shipping?, tax?, discount? }', audit: 'D1 batch' },
  'DELETE /api/invoices/:id': { group: 'Invoices', summary: 'Delete invoice and cascading items', payload: 'None', audit: 'D1 batch' },

  // Items
  'GET /api/items': { group: 'Items', summary: 'List inventory items with filters and pagination', payload: '?status&prep_status&invoice_id&q&page&limit', audit: 'Read-only' },
  'POST /api/items': { group: 'Items', summary: 'Create standalone or invoice-linked inventory item (auto SKU or supplied SKU)', payload: '{ item_name, sku?, unit_price?, source?, date_acquired?, asin?, notes?, ... }', audit: 'sync_audit (item_create)' },
  'GET /api/items/enriched': { group: 'Items', summary: 'Enriched inventory search with status counts and ?channel= filter', payload: '?q&status&channel&category&page&limit', audit: 'Read-only' },
  'GET /api/items/completeness': { group: 'Items', summary: 'Listing completeness 0-100 scores and grades', payload: '?status', audit: 'Read-only' },
  'POST /api/items/auto-sku': { group: 'Items', summary: 'Assign OP-YYMMDD-XXXX SKUs to items missing SKUs', payload: '{}', audit: 'D1 batch' },
  'GET /api/items/image-preview': { group: 'Items', summary: 'Preview external product image URL (no D1 write)', payload: '?url|asin|item_id', audit: 'Read-only' },
  'POST /api/items/image-preview': { group: 'Items', summary: 'Pull and persist item primary image URL', payload: '{ item_id, image_url }', audit: 'sync_audit (pull_item_image)' },
  'GET /api/items/reprice-candidates': { group: 'Items', summary: 'List aging decay reprice candidates', payload: '?tier', audit: 'Read-only' },
  'POST /api/items/reprice-apply': { group: 'Items', summary: 'Apply repricing changes (preview_token required)', payload: '{ items, preview_token, idempotency_key? }', audit: 'sync_audit (reprice_apply)' },
  'POST /api/items/bulk-update': { group: 'Items', summary: 'Bulk update inventory items', payload: '{ item_ids, patch }', audit: 'sync_audit (bulk_update)' },
  'GET /api/items/:id': { group: 'Items', summary: 'Get single item with attributes, comps, sale, and bundle info', payload: 'None', audit: 'Read-only' },
  'PUT /api/items/:id': { group: 'Items', summary: 'Update item fields and attributes (strict 400 on unknown fields)', payload: '{ item_name?, status?, source?, date_acquired?, asin?, notes?, dry_run?, ... }', audit: 'sync_audit (local_edit with operation_id & before/after)' },
  'DELETE /api/items/:id': { group: 'Items', summary: 'Delete unsold item (requires confirm: true or preview_token)', payload: '{ confirm: true } | { preview_token } | { dry_run: true }', audit: 'sync_audit (item_delete)' },
  'POST /api/items/:id/duplicate': { group: 'Items', summary: 'Duplicate an item for multi-unit inventory with fresh SKU', payload: '{ sku?, overrides?, idempotency_key? }', audit: 'sync_audit (item_duplicate)' },
  'GET /api/items/:id/history': { group: 'Items', summary: 'Read append-only sync_audit history for an item', payload: '?actor&direction&operation&limit', audit: 'Read-only' },
  'POST /api/items/:id/photo-verify': { group: 'Photos', summary: 'Verify item photo URL health and eBay parity', payload: '{}', audit: 'sync_audit (photo_health_checked)' },
  'PUT /api/items/:id/photo-review': { group: 'Photos', summary: 'Record human visual hologram/photo review', payload: '{ visual_status, observed_cert_number?, review_notes? }', audit: 'sync_audit (photo_review_updated)' },
  'GET /api/items/:id/platform-listings': { group: 'Channels', summary: 'List cross-channel platform listings for item', payload: 'None', audit: 'Read-only' },
  'POST /api/items/:id/platform-listings': { group: 'Channels', summary: 'Create cross-channel platform listing', payload: '{ platform_name, external_listing_id?, listing_url?, status? }', audit: 'sync_audit (platform_listing_change)' },
  'PUT /api/items/:id/platform-listings': { group: 'Channels', summary: 'Update cross-channel platform listing', payload: '{ platform_name, status?, listing_url?, ... }', audit: 'sync_audit (platform_listing_change)' },
  'DELETE /api/items/:id/platform-listings': { group: 'Channels', summary: 'Delete cross-channel platform listing', payload: '?platform_name=...', audit: 'sync_audit (platform_listing_change)' },

  // Sales
  'GET /api/sales': { group: 'Sales', summary: 'List sales with profit/ROI summary and fulfillment joins', payload: '?platform&channel_group&q&from&to&category&page&limit', audit: 'Read-only' },
  'POST /api/sales': { group: 'Sales', summary: 'Create or merge-upsert a sale (strict 400 on unknown fields)', payload: '{ item_id, sale_date, platform, gross_sale_price, ebay_order_id?, ... }', audit: 'sync_audit (sale_create)' },
  'GET /api/sales/:id': { group: 'Sales', summary: 'Get single sale record', payload: 'None', audit: 'Read-only' },
  'PUT /api/sales/:id': { group: 'Sales', summary: 'Update any writable sale field including ebay_order_id and fee_reconciled_at (strict 400 on unknown fields)', payload: '{ ebay_order_id?, ebay_order_id_source?, fee_reconciled_at?, gross_sale_price?, ... }', audit: 'sync_audit (sale_update)' },
  'DELETE /api/sales/:id': { group: 'Sales', summary: 'Delete sale or record buyer return (requires confirm: true or preview_token)', payload: '{ confirm: true } | { preview_token } | { dry_run: true }', audit: 'sync_audit (sale_delete)' },

  // Platforms
  'GET /api/platforms': { group: 'Platforms', summary: 'List selling platforms and fee schedules', payload: 'None', audit: 'Read-only' },
  'POST /api/platforms': { group: 'Platforms', summary: 'Create selling platform preset', payload: '{ name, fee_pct, flat_fee, is_default? }', audit: 'D1 batch' },
  'PUT /api/platforms/:id': { group: 'Platforms', summary: 'Update selling platform preset', payload: '{ name?, fee_pct?, flat_fee?, is_default? }', audit: 'D1 batch' },
  'DELETE /api/platforms/:id': { group: 'Platforms', summary: 'Delete selling platform preset', payload: 'None', audit: 'D1 write' },

  // Comps
  'GET /api/comps': { group: 'Comps', summary: 'List item comp records', payload: '?item_id', audit: 'Read-only' },
  'POST /api/comps': { group: 'Comps', summary: 'Create item comp record', payload: '{ item_id, comp_1?, comp_2?, comp_3? }', audit: 'D1 write' },
  'GET /api/comps/:id': { group: 'Comps', summary: 'Get single comp record', payload: 'None', audit: 'Read-only' },
  'PUT /api/comps/:id': { group: 'Comps', summary: 'Update item comp record', payload: '{ comp_1?, comp_2?, comp_3?, recommended_list_price? }', audit: 'D1 write' },
  'DELETE /api/comps/:id': { group: 'Comps', summary: 'Delete item comp record', payload: 'None', audit: 'D1 write' },
  'GET /api/comps/capabilities': { group: 'Comps', summary: 'Probe Browse vs Marketplace Insights API availability', payload: '?force=1', audit: 'Read-only' },
  'POST /api/comps/refresh': { group: 'Comps', summary: 'Refresh active eBay Browse comps for an item or query', payload: '{ item_id?, query?, force? }', audit: 'sync_audit (pull_ebay_comps)' },
  'POST /api/comps/refresh-batch': { group: 'Comps', summary: 'Bounded sequential batch comp refresh', payload: '{ mode?, item_ids?, force? }', audit: 'sync_audit (pull_ebay_comps)' },
  'GET /api/comps/snapshots': { group: 'Comps', summary: 'Read cached comp snapshots and price guidance', payload: '?item_id', audit: 'Read-only' },
  'GET /api/comps/market': { group: 'Comps', summary: 'List market comps', payload: '?item_id', audit: 'Read-only' },
  'POST /api/comps/market': { group: 'Comps', summary: 'Log manual or Muse market comp', payload: '{ item_id, title, price, source? }', audit: 'sync_audit (comp_logged)' },
  'PUT /api/comps/market/:id': { group: 'Comps', summary: 'Update market comp entry', payload: '{ title?, price?, notes? }', audit: 'sync_audit (comp_updated)' },
  'DELETE /api/comps/market/:id': { group: 'Comps', summary: 'Delete market comp entry', payload: 'None', audit: 'D1 write' },

  // Dashboard & Admin
  'GET /api/dashboard': { group: 'Dashboard', summary: 'Portfolio KPIs, attribution, non-Vine P&L, and pipeline freshness', payload: 'None', audit: 'Read-only' },
  'GET /api/admin/stats': { group: 'Admin', summary: 'Platform admin metrics (cookie-only admin, excluded from Muse API Key)', payload: 'None', audit: 'Read-only' },

  // Imports & Reports
  'POST /api/import/batch': { group: 'Imports', summary: 'Batch spreadsheet/JSON import', payload: '{ items, invoice, strategy? }', audit: 'D1 batch' },
  'GET /api/import/batches': { group: 'Imports', summary: 'List import batch history', payload: 'None', audit: 'Read-only' },
  'GET /api/import/batches/:id': { group: 'Imports', summary: 'Get import batch details', payload: 'None', audit: 'Read-only' },
  'GET /api/import/batches/:id/file': { group: 'Imports', summary: 'Download archived import batch file', payload: 'None', audit: 'Read-only' },
  'POST /api/import/amazon': { group: 'Imports', summary: 'Ingest Amazon / Vine order payload', payload: '{ order_id, asin, title, etv?, ... }', audit: 'D1 batch' },
  'POST /api/import/amazon-url': { group: 'Imports', summary: 'Parse single Amazon product/order URL', payload: '{ url }', audit: 'D1 batch' },
  'GET /api/import/amazon-token': { group: 'Imports', summary: 'Get Amazon import token status', payload: 'None', audit: 'Read-only' },
  'POST /api/import/amazon-token': { group: 'Imports', summary: 'Update Amazon import token', payload: '{ token }', audit: 'D1 write' },
  'GET /api/sync/finance': { group: 'Sync & Reports', summary: 'Export resale cash-flow summary for Finance OS', payload: 'None', audit: 'Read-only' },
  'POST /api/sync/finance': { group: 'Sync & Reports', summary: 'Push reconciled revenue summary', payload: '{}', audit: 'D1 write' },
  'GET /api/reports/tax': { group: 'Sync & Reports', summary: 'Generate Schedule C tax summary report', payload: '?year', audit: 'Read-only' },
  'GET /api/reports/non-vine-pnl': { group: 'Sync & Reports', summary: 'Non-Vine invoice spend vs realized sales P&L', payload: '?from&to', audit: 'Read-only' },
  'GET /api/supplies': { group: 'Supplies', summary: 'List shipping and packing supplies', payload: 'None', audit: 'Read-only' },
  'POST /api/supplies': { group: 'Supplies', summary: 'Add supply purchase', payload: '{ name, cost, quantity?, purchased_at? }', audit: 'D1 write' },
  'PUT /api/supplies/:id': { group: 'Supplies', summary: 'Update supply purchase', payload: '{ name?, cost?, quantity? }', audit: 'D1 write' },
  'DELETE /api/supplies/:id': { group: 'Supplies', summary: 'Delete supply purchase', payload: 'None', audit: 'D1 write' },
  'GET /api/market-alerts': { group: 'Alerts', summary: 'List market and pending sale alerts', payload: '?unread_only', audit: 'Read-only' },
  'POST /api/market-alerts/refresh-all': { group: 'Alerts', summary: 'Refresh active comp alerts', payload: '{}', audit: 'sync_audit (pull_ebay_comps)' },
  'PUT /api/market-alerts/:id': { group: 'Alerts', summary: 'Mark market alert read or update threshold', payload: '{ is_read? }', audit: 'D1 write' },

  // eBay Listing, Sync, Migrate, Relist & Reconcile
  'GET /api/ebay/oauth-status': { group: 'eBay', summary: 'Validate eBay OAuth connection, expiry, and scopes', payload: 'None', audit: 'Read-only' },
  'GET /api/ebay/find-listings': { group: 'eBay', summary: 'Search seller eBay listings', payload: '?q', audit: 'Read-only' },
  'GET /api/ebay/active-listings': { group: 'eBay', summary: 'List active eBay store listings from Inventory API / cache', payload: '?refresh=1', audit: 'sync_audit (pull_ebay_listings_cache on refresh)' },
  'GET /api/ebay/item-snapshot': { group: 'eBay', summary: 'Read live or ended eBay listing snapshot', payload: '?listing_id=...', audit: 'Read-only' },
  'GET /api/ebay/taxonomy/suggest': { group: 'eBay', summary: 'Suggest eBay leaf categories for query', payload: '?q=...', audit: 'Read-only' },
  'GET /api/ebay/taxonomy/aspects': { group: 'eBay', summary: 'Fetch required and recommended eBay aspects for category', payload: '?category_id=...', audit: 'Read-only' },
  'GET /api/ebay/category-conditions': { group: 'eBay', summary: 'Fetch eBay item condition policies for category', payload: '?category_id=...&force=1', audit: 'Read-only' },
  'GET /api/ebay/account-policies': { group: 'eBay', summary: 'Fetch eBay fulfillment, return, and payment policies', payload: 'None', audit: 'Read-only' },
  'POST /api/ebay/create-listing': { group: 'eBay', summary: 'Create and publish new eBay Inventory API listing', payload: '{ item_id, title, price, category_id, ... }', audit: 'sync_audit (publish_to_ebay intent+outcome)' },
  'POST /api/ebay/revise-item': { group: 'eBay', summary: 'Push title/description/aspects updates to live listing (preview_token required)', payload: '{ item_id, dry_run?, preview_token?, idempotency_key?, ... }', audit: 'sync_audit (push_to_ebay intent+outcome)' },
  'POST /api/ebay/sync-preview': { group: 'eBay', summary: 'Unified read-only pull/push diff preview with 15m HMAC preview_token', payload: '{ item_id, direction, patch?, selected_fields? }', audit: 'Read-only' },
  'POST /api/ebay/sync-apply': { group: 'eBay', summary: 'Apply verified pull/push sync diff using preview_token', payload: '{ item_id, preview_token, selected_fields?, idempotency_key? }', audit: 'sync_audit (pull_from_ebay / push_to_ebay)' },
  'POST /api/ebay/sync-undo': { group: 'eBay', summary: 'Preview or execute guarded undo of reversible sync_audit operation', payload: '{ operation_id, dry_run?, preview_token? }', audit: 'sync_audit (undo)' },
  'POST /api/ebay/reconcile-inventory': { group: 'eBay', summary: 'Three-way read-only compare across Listed items vs live eBay vs baseline', payload: '{ item_ids?, deep? }', audit: 'sync_audit (reconcile)' },
  'POST /api/ebay/reconcile-baseline': { group: 'eBay', summary: 'Establish last-synced snapshot baseline', payload: '{ item_id?, item_ids?, all? }', audit: 'sync_audit (baseline_established)' },
  'GET /api/ebay/reconcile-runs/latest': { group: 'eBay', summary: 'Read latest persisted Reconcile review queue', payload: 'None', audit: 'Read-only' },
  'POST /api/ebay/reconcile-runs/item-status': { group: 'eBay', summary: 'Update per-item Reconcile queue status', payload: '{ run_id, item_id, apply_status }', audit: 'D1 write' },
  'POST /api/ebay/reconcile-runs/dismiss': { group: 'eBay', summary: 'Dismiss Reconcile field diff', payload: '{ item_id, fields }', audit: 'sync_audit (reconcile_dismissed)' },
  'POST /api/ebay/migrate-listings': { group: 'eBay', summary: 'Batch migrate Seller Hub listings to Inventory API', payload: '{ listing_ids? }', audit: 'sync_audit (migrate_listing)' },
  'POST /api/items/:id/ebay/migrate': { group: 'eBay', summary: 'Preview-first single-listing Seller Hub -> Inventory API migration', payload: '{ mode: "preview"|"execute", dry_run?, preview_token? }', audit: 'sync_audit (migrate_listing intent+outcome)' },
  'POST /api/items/:id/ebay/relist': { group: 'eBay', summary: 'Preview-first Inventory API relist via publishOffer (0->1 qty bump, SKU/offer continuity)', payload: '{ mode: "preview"|"execute", dry_run?, preview_token?, idempotency_key?, price?, quantity? }', audit: 'sync_audit (relist_on_ebay intent+outcome)' },
  'POST /api/ebay/sync-item': { group: 'eBay', summary: 'Pull single item from eBay (deprecated alias)', payload: '{ item_id }', audit: 'sync_audit (pull_from_ebay)' },
  'POST /api/ebay/sync-all': { group: 'eBay', summary: 'Batch pull from eBay (eBay-authoritative fields + exact PAID order auto-record)', payload: '{ manual?, force_analytics? }', audit: 'sync_audit + outpost_sync_history' },
  'GET /api/ebay/match-sold-vinescout': { group: 'eBay', summary: 'Suggest VineScout matches for sold eBay orders', payload: 'None', audit: 'Read-only' },
  'POST /api/ebay/match-sold-vinescout': { group: 'eBay', summary: 'Confirm VineScout sold order match', payload: '{ item_id, sale_price, sale_date, ebay_order_id? }', audit: 'sync_audit (sale_create)' },
  'POST /api/ebay/push-sku': { group: 'eBay', summary: 'Push Outpost SKUs to eBay listings', payload: '{ item_ids? }', audit: 'sync_audit (push_to_ebay)' },
  'GET /api/ebay/analytics': { group: 'eBay', summary: 'Read item traffic metrics and daily Analytics API quota', payload: '?item_id&days&quota_only=1', audit: 'Read-only / pull_ebay_analytics' },
  'POST /api/ebay/analytics/ingest-traffic': { group: 'eBay', summary: 'Ingest store-wide eBay traffic metrics', payload: '{ days? }', audit: 'sync_audit (pull_ebay_analytics)' },
  'POST /api/ebay/reconcile': { group: 'eBay', summary: 'Pull eBay Finances fees (deprecated alias)', payload: '{}', audit: 'sync_audit (pull_ebay_fees)' },
  'GET /api/ebay/webhook': { group: 'Webhooks', summary: 'eBay challenge handshake verification', payload: '?challenge_code=...', audit: 'None' },
  'POST /api/ebay/webhook': { group: 'Webhooks', summary: 'Ingest cryptographically verified eBay marketplace webhook event', payload: 'eBay notification JSON', audit: 'webhook_events + sync_audit' },

  // Export, VineScout & Sync All
  'GET /api/export/vinescout-sales': { group: 'Export & Sync', summary: 'Export sales log for VineScout', payload: 'None', audit: 'Read-only' },
  'GET /api/export/vinescout-inventory': { group: 'Export & Sync', summary: 'Export inventory catalog for VineScout', payload: 'None', audit: 'Read-only' },
  'GET /api/sync/vinescout-catalog': { group: 'Export & Sync', summary: 'Pull VineScout catalog feed', payload: 'None', audit: 'Read-only' },
  'POST /api/sync/vinescout-catalog': { group: 'Export & Sync', summary: 'Push VineScout catalog sync updates', payload: '{ items }', audit: 'D1 batch' },
  'GET /api/sync/settings': { group: 'Export & Sync', summary: 'Read sync automation settings, history, and per-pipeline freshness', payload: 'None', audit: 'Read-only' },
  'PUT /api/sync/settings': { group: 'Export & Sync', summary: 'Update sync automation intervals and toggles', payload: '{ ebay_auto_sync?, ebay_sync_interval_m?, vscout_auto_sync?, vscout_sync_interval_m?, track_shipping_package?, track_storage_location? }', audit: 'D1 write' },
  'POST /api/sync/all': { group: 'Export & Sync', summary: 'Run full 4-step pipeline (Listing Pull -> Operations Pull -> Reconcile -> Attention) under 50 subrequests', payload: '{ force_analytics? }', audit: 'sync_audit (sync_all) + freshness timestamps' },
  'GET /api/sync/audit': { group: 'Export & Sync', summary: 'Read global append-only sync_audit activity feed', payload: '?actor&direction&operation&item_id&limit&offset', audit: 'Read-only' },
  'POST /api/sync/item': { group: 'Export & Sync', summary: 'Ingest single VineScout/Amazon item', payload: '{ order_id, asin, title, ... }', audit: 'D1 batch' },

  // API Integrations & AI
  'GET /api/integrations': { group: 'Integrations', summary: 'List API integration keys', payload: 'None', audit: 'Read-only' },
  'POST /api/integrations': { group: 'Integrations', summary: 'Create scoped integration secret', payload: '{ label }', audit: 'D1 write' },
  'POST /api/integrations/:id/revoke': { group: 'Integrations', summary: 'Revoke integration secret', payload: 'None', audit: 'D1 write' },
  'DELETE /api/integrations/:id': { group: 'Integrations', summary: 'Delete revoked integration secret', payload: 'None', audit: 'D1 write' },
  'POST /api/ai/generate-ebay-details': { group: 'AI', summary: 'Generate Gemini eBay listing condition and key details HTML', payload: '{ item_id?, title, category?, notes? }', audit: 'None' },

  // Photos
  'GET /api/photos/summary': { group: 'Photos', summary: 'Read portfolio or single-item photo health and parity summary', payload: '?item_id', audit: 'Read-only' },
  'POST /api/photos/verify-batch': { group: 'Photos', summary: 'Bounded batch photo URL health verification', payload: '{ primary_only?, force? }', audit: 'sync_audit (photo_health_batch_checked)' },

  // Facebook Marketplace Channel
  'GET /api/channels/facebook/summary': { group: 'Channels', summary: 'Read Facebook Marketplace portfolio summary', payload: 'None', audit: 'Read-only' },
  'GET /api/items/:id/channels/facebook': { group: 'Channels', summary: 'Read Facebook Marketplace channel state and 0%/5% economics', payload: 'None', audit: 'Read-only' },
  'PUT /api/items/:id/channels/facebook': { group: 'Channels', summary: 'Create or update Facebook Marketplace channel listing', payload: '{ channel_status, list_price?, fulfillment_mode?, listing_url?, ... }', audit: 'sync_audit (facebook_channel_updated)' },
  'POST /api/items/:id/channels/facebook/renew': { group: 'Channels', summary: 'Mark Facebook Marketplace listing renewed today', payload: '{}', audit: 'sync_audit (facebook_channel_renewed)' },
  'DELETE /api/items/:id/channels/facebook': { group: 'Channels', summary: 'Remove Facebook Marketplace channel listing', payload: 'None', audit: 'sync_audit (facebook_channel_removed)' },

  // Attention Queue
  'GET /api/attention': { group: 'Attention', summary: 'Read unified Attention Queue items and counts', payload: '?status&severity&rule', audit: 'Read-only (auto-wakes expired snoozes)' },
  'POST /api/attention/run': { group: 'Attention', summary: 'Run Attention detection (full or d1_only)', payload: '{ mode?: "full"|"d1_only" }', audit: 'sync_audit (attention_detection_run)' },
  'POST /api/attention/:id/dismiss': { group: 'Attention', summary: 'Dismiss attention item with required reason', payload: '{ reason }', audit: 'sync_audit (attention_dismissed)' },
  'POST /api/attention/:id/snooze': { group: 'Attention', summary: 'Snooze attention item for 7 or 30 days', payload: '{ days: 7|30, reason? }', audit: 'sync_audit (attention_snoozed)' },
  'POST /api/attention/:id/reopen': { group: 'Attention', summary: 'Reopen snoozed or dismissed attention item', payload: '{}', audit: 'sync_audit (attention_reopened)' },

  // eBay Operations
  'GET /api/ebay/operations/summary': { group: 'eBay Operations', summary: 'Read shipping, case, fee drift, offer, and funds counts', payload: 'None', audit: 'Read-only' },
  'POST /api/ebay/operations/pull': { group: 'eBay Operations', summary: 'Pull Fulfillment orders, tracking, Finances transactions, payouts, and Post-Order cases', payload: '{ since_days?, probe_post_order? }', audit: 'sync_audit (pull_ebay_operations)' },
  'GET /api/ebay/operations/orders': { group: 'eBay Operations', summary: 'Paginated, date-filtered eBay orders queue with fulfillment tracking', payload: '?status&q&from&to&page&limit&offset', audit: 'Read-only' },
  'GET /api/ebay/operations/cases': { group: 'eBay Operations', summary: 'Paginated, date-filtered returns, cancellations, and disputes', payload: '?status&type&q&from&to&page&limit&offset', audit: 'Read-only' },
  'GET /api/ebay/operations/payouts': { group: 'eBay Operations', summary: 'List bank payouts, funds summary, and fee variances', payload: 'None', audit: 'Read-only' },
  'POST /api/ebay/operations/fee-reconcile-preview': { group: 'eBay Operations', summary: 'Preview fee and shipping label reconciliation diff with preview_token', payload: '{ sale_ids? }', audit: 'Read-only' },
  'POST /api/ebay/operations/fee-reconcile-apply': { group: 'eBay Operations', summary: 'Apply verified fee reconciliation to auction_sales', payload: '{ preview_token, selected_sale_ids?, idempotency_key? }', audit: 'sync_audit + D1 batch' },
  'POST /api/ebay/operations/return-reconcile-preview': { group: 'eBay Operations', summary: 'Preview local return settlement diff with preview_token', payload: '{ case_id, target_status?, shipping_loss? }', audit: 'Read-only' },
  'POST /api/ebay/operations/return-reconcile-apply': { group: 'eBay Operations', summary: 'Apply verified local return settlement', payload: '{ case_id, preview_token, target_status?, shipping_loss? }', audit: 'sync_audit (reconcile_return_local)' },
  'GET /api/ebay/operations/offers': { group: 'eBay Operations', summary: 'List tracked buyer Best Offers with floor check', payload: '?status', audit: 'Read-only' },
  'POST /api/ebay/operations/offers': { group: 'eBay Operations', summary: 'Log buyer Best Offer locally', payload: '{ item_id, offer_price, buyer_handle?, ... }', audit: 'sync_audit (offer_logged)' },
  'PUT /api/ebay/operations/offers/:id': { group: 'eBay Operations', summary: 'Update local buyer Best Offer status or price', payload: '{ status?, offer_price?, notes? }', audit: 'sync_audit (offer_updated)' },
  'POST /api/ebay/operations/offers/sync': { group: 'eBay Operations', summary: 'On-demand read-only eBay offers check (gated on sell.offer)', payload: 'None', audit: 'Read-only' },
  'POST /api/ebay/operations/offers/preview': { group: 'eBay Operations', summary: 'Preview offer response fee/profit ledger and issue 5-min preview_token', payload: '{ offer_id, action, counter_price?, quantity?, message? }', audit: 'Read-only' },
  'POST /api/ebay/operations/offers/apply': { group: 'eBay Operations', summary: 'Apply confirmed offer response with preview_token and idempotency_key', payload: '{ preview_token, confirmed: true, idempotency_key, message? }', audit: 'sync_audit (offer_accepted/countered/declined)' },
  'POST /api/ebay/operations/buyer-requests/sync': { group: 'eBay Operations', summary: 'On-demand read-only buyer requests check (gated independently per family)', payload: '{ family? }', audit: 'sync_audit (buyer_request_synced)' },
  'POST /api/ebay/operations/buyer-requests/preview': { group: 'eBay Operations', summary: 'Preview buyer request response financial waterfall and issue 5-min preview_token', payload: '{ case_id, action, refund_amount?, shipping_loss?, message? }', audit: 'Read-only' },
  'POST /api/ebay/operations/buyer-requests/apply': { group: 'eBay Operations', summary: 'Apply confirmed buyer request response with preview_token, kill switch, and idempotency_key', payload: '{ preview_token, confirmed: true, idempotency_key, message? }', audit: 'sync_audit (buyer_request_responded)' },

  // Versioning & Webhooks Status
  'GET /api/version': { group: 'Platform', summary: 'Public API version discovery (X-Outpost-Api-Version: 1)', payload: 'None', audit: 'Read-only' },
  'GET /api/webhooks/status': { group: 'Webhooks', summary: 'Read webhook configuration booleans, pause state, freshness, 7-day counts, and recent deliveries', payload: 'None', audit: 'Read-only' },
  'PUT /api/webhooks/pause': { group: 'Webhooks', summary: 'Pause or resume automatic webhook store updates (KV-backed)', payload: '{ paused: boolean, reason? }', audit: 'sync_audit (webhook_pause_updated)' },
  'GET /api/webhooks/subscriptions': { group: 'Webhooks', summary: 'List allowlisted eBay notification topics (gated on commerce.notification.subscription)', payload: 'None', audit: 'Read-only' },
  'POST /api/webhooks/subscriptions/preview': { group: 'Webhooks', summary: 'Preview eBay notification subscription change and issue 5-min preview_token', payload: '{ action, topic_key, subscription_id? }', audit: 'Read-only' },
  'POST /api/webhooks/subscriptions/apply': { group: 'Webhooks', summary: 'Apply confirmed eBay notification subscription change with idempotency_key', payload: '{ preview_token, confirmed: true, idempotency_key }', audit: 'sync_audit (webhook_subscription_updated)' }
});
