# Outpost Tracker - Technical Architecture & Infrastructure

## 1. Frontend Technology Stack

Outpost Tracker is constructed as a high-performance single-page web application executing pure JavaScript without TypeScript compilation overhead:

- Core Framework: React 19 (^19.0.0) with react-dom (^19.0.0). Built entirely using modern function components, React Context, and standard hooks. Error boundaries are encapsulated in resilient class components.
- Build Toolchain: Vite 6 (^6.0.7) configured via [outpost/vite.config.js](file:///e:/TechTrekGT/outpost/vite.config.js). Uses @vitejs/plugin-react (^4.3.4) and @cloudflare/vite-plugin (^1.50.0). Base path is strictly scoped to /outpost/.
- Code Splitting & Manual Chunking:
  - vendor-icons: lucide-react (^0.469.0)
  - vendor-react: react, react-dom, and scheduler
  - xlsx: SheetJS spreadsheet parsing engine (^0.18.5)
  - pdfjs: PDF.js document processing engine (pdfjs-dist ^6.2.108)
- Styling Framework: Tailwind CSS 3.4 (^3.4.17) with PostCSS (^8.4.49) and Autoprefixer (^10.4.20). Integrates root-level RGB custom property tokens supporting arbitrary alpha modifiers.
- Resilient Module Loading: Implements lazyWithRetry wrapper with session-debounced automatic reloading to recover gracefully from network chunk load errors or Vite preload failures.

## 2. Client-Side Routing & Navigation Model

Outpost Tracker operates using a custom client-side history router in [outpost/src/App.jsx](file:///e:/TechTrekGT/outpost/src/App.jsx), avoiding external routing dependencies:

- Custom History Router: Synchronizes browser location with window.history.pushState and popstate event listeners.
- Route Alias Normalization: Transparently maps both /outpost/* and legacy /auction/* subpaths to uniform internal views.
- View Hierarchy & Lazy Loading:
  - dashboard: High-level financial KPIs, sales trends, and inventory summary (DashboardView.jsx)
  - inventory: Consolidated inventory registry, SKU management, and pricing controls (InventoryHubView.jsx)
  - sales: Transaction logs, net profit calculations, and inline editable grid (SalesLogView.jsx)
  - settings: Integration credentials, sync toggles, and user preferences (SettingsView.jsx)
  - admin: Administrative platform metrics and user access controls (AdminView.jsx)
  - reset-password: Password recovery form handler
  - verify-email: Automated token validation endpoint for account verification
- Error Handling & Recovery: Protected by an ErrorBoundary component that logs errors and enables user-initiated cache resets to clear stale local storage data.

## 3. Cloudflare Worker Entry Point (src/worker.js)

The serverless backend executes as an ESM Worker in the Cloudflare edge runtime, defined in [outpost/src/worker.js](file:///e:/TechTrekGT/outpost/src/worker.js) and configured by [outpost/wrangler.jsonc](file:///e:/TechTrekGT/outpost/wrangler.jsonc):

- Worker Configuration:
  - Compatibility Date: 2026-08-01 with nodejs_compat flag enabled.
  - Observability: Cloudflare edge observability logging enabled.
  - Environment Variables: ADMIN_EMAIL configured for administrator authorization checks.
- Static Asset Pipeline:
  - Binding: ASSETS mapped to ./dist/client.
  - Asset Handling: run_worker_first: true ensures API endpoints, CORS validations, and authentication checks execute before falling back to static client bundles.
  - Caching Rules: Content-hashed assets receive long-term immutable cache headers, while HTML files enforce no-cache, no-store headers.
- Route Compilation & Collision Prevention:
  - compileRoute: Decomposes routes into static segments and dynamic parameters (:param).
  - sortRoutes: Sorts static segments before dynamic segments to guarantee deterministic priority.
  - assertNoShadowedRoutes: Validates the compiled route table at module startup, halting deployment if route shadowing or parameter collisions occur.
- Security Headers & Content Security Policy (CSP):
  - Injects per-request cryptographic nonces into script elements and HTML head meta tags via Cloudflare HTMLRewriter.
  - Configures Strict-Transport-Security (HSTS), X-Content-Type-Options: nosniff, X-Frame-Options: DENY, and strict Referrer-Policy.
  - Explicitly allowlists external image domains required for product previews: *.ebayimg.com, i.ebayimg.com, *.ebaystatic.com, *.media-amazon.com, and images-na.ssl-images-amazon.com.
- CORS Origin Gating:
  - Production Origins: https://techtrekgt.com, https://techtrek-outpost.pages.dev.
  - Development Origins: http://localhost:3001, http://127.0.0.1:3001.

## 4. Serverless API Routing & Function Architecture

Outpost manages 150 serverless endpoints organized into modular handler files inside [outpost/functions/api/](file:///e:/TechTrekGT/outpost/functions/api/):

### 4.1 Authentication & Profile Handlers
- POST /api/auth/register: User account creation with password hashing.
- POST /api/auth/login: User credential validation and JWT session issuance.
- POST /api/auth/forgot-password: Initiates email-based password recovery.
- POST /api/auth/reset-password: Completes password resets and revokes stale token versions.
- POST /api/auth/security-question: Security challenge verification.
- POST /api/auth/update-profile: Updates user profile and credentials.
- GET /api/auth/me: Validates active session and returns user profile.
- GET /api/auth/verify-email: Renders or inspects email verification status.
- POST /api/auth/verify-email: Consumes OTP verification tokens.
- POST /api/auth/logout: Revokes session credentials.

### 4.2 Invoices & Procurement Handlers
- GET /api/invoices: Paginated list of vendor invoices and procurement batches.
- POST /api/invoices: Creates invoice headers and associated item manifests.
- GET /api/invoices/:id: Retrieves invoice details and attached items.
- PUT /api/invoices/:id: Updates invoice metadata.
- DELETE /api/invoices/:id: Purges invoices with atomic cascading item cleanup.

### 4.3 Items & Inventory Handlers
- GET /api/items: Paginated list of inventory items with filtering and search.
- GET /api/items/:id: Retrieves full item record and historical audit log.
- PUT /api/items/:id: Updates item status, pricing, condition, or SKU.
- DELETE /api/items/:id: Removes item record and clears platform associations.
- GET /api/items/enriched: Fast fuzzy search endpoint powering the Global Command Palette and Inventory grid; validates `?channel=` against `VALID_CHANNEL_FILTERS` (`all, ebay, ebay_only, facebook, fb_only, fb_active, fb_needs_delist, cross_listed, not_listed, unlisted`), returning HTTP `400` on unknown values.
- POST /api/items/auto-sku: Generates collision-free internal SKUs.
- GET /api/items/image-preview: Read-only external product image preview (never writes D1).
- POST /api/items/image-preview: Pulls and persists selected item image URL with `sync_audit` logging (`pull_item_image`).
- GET /api/items/:id/history: Returns append-only `sync_audit` history for an item (supports `actor`, `direction`, `operation` filters).

### 4.4 Sales & Performance Handlers
- GET /api/sales: Sales log entries with net proceeds and profit calculations.
- POST /api/sales: Records item sales, fee structures, and updates item status.
- GET /api/sales/:id: Retrieves specific sale breakdown.
- PUT /api/sales/:id: Updates sale metrics via inline table editing.
- DELETE /api/sales/:id: Removes sale record and reverts item status via compensating rollback.

### 4.5 Platforms & Comps Handlers
- GET /api/platforms: Registered selling channels and commission schedules.
- POST /api/platforms: Adds new marketplace configurations.
- PUT /api/platforms/:id: Updates fee rates and platform attributes.
- DELETE /api/platforms/:id: Removes unused platform presets.
- GET /api/comps: Internal pricing comp registry.
- POST /api/comps: Adds comp benchmarks.
- GET /api/comps/market: Queries external market pricing benchmarks.
- POST /api/comps/market: Stores market price evaluations.
- PUT /api/comps/market/:id: Updates comp observations.
- DELETE /api/comps/market/:id: Removes stale market benchmarks.

### 4.6 Import, Batch & Sync Handlers
- POST /api/import/batch: Batch spreadsheet ingestion with transactional staging.
- POST /api/import/amazon: Ingests Amazon order data via Bearer token or secret.
- POST /api/import/amazon-url: Parses single Amazon product or order URLs.
- GET /api/import/amazon-token: Retrieves active Amazon session tokens.
- POST /api/import/amazon-token: Updates stored Amazon session tokens.
- GET /api/sync/finance: Exports resale cash flow metrics to Finance OS.
- POST /api/sync/finance: Pushes reconciled revenue figures to Finance OS.
- GET /api/reports/tax: Generates Schedule C profit and loss reports.
- GET /api/market-alerts: Retrieves automated pricing and margin alerts.
- POST /api/market-alerts/refresh-all: Re-evaluates active inventory against comp thresholds.
- PUT /api/market-alerts/:id: Updates alert acknowledgment or threshold settings.

### 4.7 eBay Operations & Analytics Handlers
- GET /api/ebay/oauth-status: Validates eBay token expiration and scopes.
- GET /api/ebay/find-listings: Searches eBay active listings.
- GET /api/ebay/active-listings: Pulls active store listings from eBay Inventory API.
- GET /api/ebay/item-snapshot: Pulls live or ended eBay listing snapshot metadata (Browse API primary with Sell Inventory API fallback on 404).
- GET /api/ebay/taxonomy/suggest: Queries eBay Commerce Taxonomy category suggestions with RATE_LIMIT_KV caching.
- GET /api/ebay/taxonomy/aspects: Queries required and recommended eBay Item Specifics for a leaf category with RATE_LIMIT_KV caching.
- GET /api/ebay/category-conditions: Queries eBay Sell Metadata get_item_condition_policies for a category with the application api_scope token, dual-layer caches.default plus RATE_LIMIT_KV caching (force=1 bypass), and returns normalized condition options including requires_descriptors.
- GET /api/ebay/account-policies: Fetches seller fulfillment, return, and payment Business Policies via Account API.
- POST /api/ebay/sync-preview: Unified read-only diff preview (`Pull from eBay` or `Push to eBay`) returning Field Ownership decisions, risk flags, and 15-minute HMAC `preview_token`.
- POST /api/ebay/sync-apply: Applies selected fields from a verified `preview_token` (409 on stale drift, idempotency key replay returns 200 `no_changes`, mismatch returns 409).
- POST /api/ebay/sync-undo: Guarded undo preview and apply for reversible `sync_audit` operations (409 conflict diff if drifted; irreversible operations rejected with reason).
- POST /api/ebay/reconcile-inventory: Three-way read-only compare across all listed items vs live eBay against `ebay_sync_snapshots` via single-pass `fetchCanonicalInventorySnapshots` (~30 subrequests for 28 items, no duplicate `fetchLiveEbayState` calls); records `_fetch_meta` (`fetch_source`, `fetched_at`) per run item; groups missing/invalidated baselines as `baseline_missing`; returns `listed_counts` (`listed_total`, `listed_with_ebay_id`, `listed_without_ebay_id`, `excluded_items`, `push_sku_eligible`, `data_warnings`).
- POST /api/ebay/reconcile-baseline: Explicit baseline establishment via single-pass `fetchCanonicalInventorySnapshots` (strict, zero silent fallback); seeds `attributes.ebay_title` from live eBay title when empty without changing internal `item_name` or eBay; stores `_meta` inside `ebay_snapshot_json`; audited as `baseline_established`.
- GET /api/ebay/reconcile-runs/latest: Retrieves latest persisted Reconcile review queue for reload survival without starting a scan; returns ISO 8601 `Z` timestamps, `run_age_seconds`, `stale`, and `last_applied_at`.
- POST /api/ebay/reconcile-runs/item-status: Updates per-item queue progress/status (`applied`, `no_changes`, `conflict`, `failed`, `skipped`, `dismissed`) and recalculates run group counts.
- POST /api/ebay/migrate-listings: Batch legacy listing migration job (`143` legacy route).
- POST /api/items/:id/ebay/migrate: Single-listing, preview-first migration to eBay Sell Inventory API (`bulk_migrate_listing`, 100% REST, `144` total routes) with 15-minute HMAC `preview_token`, `sync_audit` intent/outcome logging, and `d1_only` Attention refresh.
- GET /api/sync/audit: Global append-only `sync_audit` recent activity feed (survives item deletion; actor/direction/operation filters).
- POST /api/ebay/create-listing: Publish to eBay ONLY (new listing when no `ebay_listing_id` exists; returns 409 `LISTING_ALREADY_EXISTS` if linked; `force_new` requires `confirm_duplicate_listing_id`).
- POST /api/ebay/revise-item: Push to eBay for live listings (title, description, aspects); requires `preview_token` from `dry_run: true` (400 if missing, 409 if stale/mismatched); idempotency replay runs before token check.
- POST /api/ebay/sync-item: Deprecated pull alias (`Pull from eBay`, eBay -> Outpost; eBay-authoritative fields only by default, never overwrites Outpost-only or unselected shared fields, never auto-creates/deletes sales).
- POST /api/ebay/sync-all: Deprecated batch pull alias (`Pull from eBay`, eBay-authoritative fields only; auto-records sales strictly for exact-match, `PAID`, non-canceled eBay orders with positive `lineItemCost` and sufficient sold quantity, capped at `MAX_AUTO_SALE_RECORDS_PER_PULL = 5`; parks fuzzy, unpaid, canceled, partial multi-quantity, duplicate, and `Unsold`-without-order conflicts as `PENDING_SALE_MATCH`).
- GET /api/ebay/match-sold-vinescout: Discovers recent sold eBay orders and suggests Vine Scout matches.
- POST /api/ebay/match-sold-vinescout: Records confirmed match using real `sale_price` (> 0) and `sale_date` (YYYY-MM-DD); never invents price or date.
- POST /api/ebay/push-sku: Push to eBay custom label SKU (two-phase intent/outcome `sync_audit`).
- GET /api/ebay/analytics: Pull eBay analytics traffic reports (`pull_ebay_analytics` audited when upstream fetch occurs).
- POST /api/ebay/analytics/ingest-traffic: Pulls traffic metrics into local analytics tables.
- POST /api/ebay/reconcile: Deprecated legacy alias for `Pull eBay fees` (Finances API fee pull; read-only compare lives at `POST /api/ebay/reconcile-inventory`).
- GET /api/ebay/webhook: Verifies eBay webhook notification subscriptions.
- POST /api/ebay/webhook: Ingests real-time marketplace event notifications.

### 4.8 API Integrations, Export & Attention Handlers
- GET /api/integrations: Lists active external API integration credentials.
- POST /api/integrations: Issues new scoped integration API keys.
- POST /api/integrations/:id/revoke: Revokes API access credentials with immediate invalidation.
- DELETE /api/integrations/:id: Removes revoked integration keys.
- GET /api/export/vinescout-sales: Exports sales data for external analytics (Vine-gated for P&L; the gate reads `attributes`, `notes`, `invoice_ref`, and the promoted `auction_items` columns `asin`, `order_id`, `is_vinescout`; `salePrice` and `saleDate` fail closed to `null`, never an invented today date).
- GET /api/export/vinescout-inventory: Exports inventory catalogs (`data` for `Listed`/`Available` plus the additive `sold` array for `Sold`/`Returned` with a `LEFT JOIN auction_sales`, `LIMIT 500` positional bind, ordered by `COALESCE(i.date_sold, s.sale_date) DESC`, empty-SKU rows omitted, fail-closed `salePrice`/`saleDate`); both export routes emit correlation-ID structured logs.
- GET /api/sync/vinescout-catalog: Pulls catalog items for synchronization.
- POST /api/sync/vinescout-catalog: Pushes catalog updates.
- GET /api/sync/settings: Retrieves synchronization intervals and flags.
- PUT /api/sync/settings: Updates synchronization configuration.
- GET /api/attention: Unified Attention Queue reader (auto-wakes expired snoozes atomically with `attention_reopened` `sync_audit` entries).
- POST /api/attention/run: Executes Attention detection (`full` or `d1_only`), reusing single-pass `fetchCanonicalInventorySnapshots`.
- POST /api/attention/:id/dismiss: Dismisses an item with required reason (both UI and `muse_api`), capturing `dismiss_snapshot` for `price_below_floor`.
- POST /api/attention/:id/snooze: Snoozes an item for 7/30 days (reason required for `muse_api`).
- POST /api/attention/:id/reopen: Reopens a snoozed or dismissed item back to `open`.

### 4.9 eBay Operations Handlers (Recommendation #3, Phase 3A - 12 routes)
- GET /api/ebay/operations/summary: Read-only D1 operational counts (needs to ship, overdue, open cases, fee drift, offers), latest funds snapshot, and API capabilities.
- POST /api/ebay/operations/pull: Bounded REST pull (Fulfillment 90d orders, max 6 uncached tracking lookups, Finances 90d transactions, payouts, funds summary, and Post-Order API v2 `Authorization: IAF` probe). Stages Finances data and idempotently replaces `ebay_reconciliation_fee_lines` without overwriting `auction_sales` or `outpost_sync_settings.last_ebay_sync_at`.
- GET /api/ebay/operations/orders: Filterable order fulfillment queue joined with `ebay_order_fulfillments` and Seller Hub deep links.
- GET /api/ebay/operations/cases: Returns, cancellations, refunds, and disputes across Fulfillment, Finances, and Post-Order API v2.
- GET /api/ebay/operations/payouts: Bank payouts, `seller_funds_summary`, and fee/label variance list.
- POST /api/ebay/operations/fee-reconcile-preview: Read-only before/after fee and shipping label diff with 15-minute HMAC `preview_token`.
- POST /api/ebay/operations/fee-reconcile-apply: Verified preview-token apply updating `auction_sales` atomically via `computeSaleMetrics` + `env.DB.batch()` + `sync_audit`.
- POST /api/ebay/operations/return-reconcile-preview: Read-only local return settlement preview (zero eBay refund calls) with HMAC `preview_token`.
- POST /api/ebay/operations/return-reconcile-apply: Verified preview-token local settlement updating item status/COGS and stamping `local_reconciled_at` atomically.
- GET /api/ebay/operations/offers: Lists tracked buyer offers with dynamic floor check via `computeFeeBreakdown`.
- POST /api/ebay/operations/offers: Logs a manual or Muse API buyer Best Offer locally (audited).
- PUT /api/ebay/operations/offers/:id: Updates local offer status, price, expiration, or notes (audited).

### 4.10 Pricing Comps & Listing Completeness Handlers (Recommendation #4 - 5 routes, 134 total)
- GET /api/comps/capabilities: Read-only capability check (`browse` vs `marketplace_insights`), KV-cached 24h (`?force=1` re-probes, max 3 subrequests). Fails loudly on `invalid_scope` / 403.
- POST /api/comps/refresh: Native eBay Browse API (`item_summary/search`) active comp snapshot refresh (10m item cooldown unless `force: true`, max 4 subrequests). Supports ephemeral item-less mode when `query` is supplied without `item_id` (zero D1 writes). Retention keeps latest 5 snapshots per item and preserves manual/Muse comps (`snapshot_id IS NULL`). Audited as `pull_ebay_comps`.
- POST /api/comps/refresh-batch: Bounded sequential batch refresh (max 10 items, `mode: 'stalest'` or explicit `item_ids`, 5m user cooldown, max 25 subrequests, reports `skipped_budget`). Also backs `POST /api/market-alerts/refresh-all`.
- GET /api/comps/snapshots: Pure D1 read (0 subrequests) returning latest snapshots, entries, valid sold comps (90d), floor-safe guidance, completeness breakdown, and eBay Sold + Terapeak deep links.
- GET /api/items/completeness: Pure D1 read (0 subrequests) using correlated `LIMIT 1` subqueries (zero row fan-out) to return deterministic 0-100 scores, grades, market positions, and portfolio summary (plus optional Rec #5 cached photo verification metadata).

### 4.11 Photo Verification Handlers (Recommendation #5 - 4 routes, 138 total)
- GET /api/photos/summary: Pure D1 read (0 subrequests). Optional `?item_id=` returns single-item verification, Outpost photos, reconstructed eBay snapshot display photos, and live parity; otherwise returns portfolio counts, cross-SKU duplicate primary photo groups, and `by_item_id` lookup map.
- POST /api/items/:id/photo-verify: Bounded single-item URL health & parity check (max 12 URLs, hard 16-subrequest ceiling). Enforces strict HTTPS + CSP `img-src` host allowlist (zero SSRF), manual redirect validation (max 3 hops), `HEAD` with `405`/`501` `Range` `GET` fallback, `AbortSignal.timeout(15000)`, and `res.body.cancel()`. Strict column-isolated upsert updates health/parity columns only (never touches visual review columns or `auction_items`). Audited as `photo_health_checked`.
- PUT /api/items/:id/photo-review: Human-in-the-loop memorabilia/hologram visual checklist and status transition (`unverified`, `verified`, `mismatch_flagged`, `not_applicable`; notes required on mismatch). Strict column-isolated upsert updates visual review columns only (never touches health/parity columns or `auction_items.cert_number` / `cert_verified`). Audited as `photo_review_updated`.
- POST /api/photos/verify-batch: Bounded sequential sweep (defaults to `primary_only: true`, max 10 items, hard 25-subrequest ceiling, 5m per-user cooldown unless `force: true`). Audited as `photo_health_batch_checked`.

### 4.12 Facebook Marketplace Channel Handlers (Recommendation #6 - 5 routes, 143 total)
- GET /api/channels/facebook/summary: Pure D1 portfolio summary (0 subrequests) returning status counts (`draft`, `active`, `pending_pickup`, `needs_delist`, `sold`, `ended`), `cross_listed_ebay_fb`, `stale_renew_14d`, `double_sell_risk`, and `by_item_id` map.
- GET /api/items/:id/channels/facebook: Single-item Facebook Marketplace channel state, bidirectional double-sell flags, 0% local vs 5% shipped economics breakdown, and 14-day renewal stale status.
- PUT /api/items/:id/channels/facebook: Atomic `env.DB.batch()` dual-write to `channel_listings`, legacy `auction_item_platform_listings` (`Facebook`), and `sync_audit` (`facebook_channel_updated`), with compensating rollback on mirror sync failure. Never mutates `ebay_listing_id` or `listing_status`.
- POST /api/items/:id/channels/facebook/renew: Marks an active Facebook listing renewed today (`last_renewed_at = datetime('now')`), audited as `facebook_channel_renewed`.
- DELETE /api/items/:id/channels/facebook: Atomic batch delete from `channel_listings` and legacy `auction_item_platform_listings` (`Facebook`), audited as `facebook_channel_removed`.

### 4.13 API Versioning & Webhooks Hardening (Recommendation #7 & Parity - 150 total routes)
- Added in Migration 0030 parity (+4 routes: `POST /api/items`, `POST /api/items/:id/duplicate`, `POST /api/items/:id/ebay/relist`, `POST /api/sync/all`; canonical listing in `outpost/docs/v1-api-reference.md`).
- `normalizeApiPath(pathname)` in `src/worker.js` maps `/api/v1/*`, `/outpost/api/v1/*`, and `/auction/api/v1/*` to the single canonical route table while preserving `/api/*` and `/outpost/api/*` as backward-compatible aliases (`X-Outpost-Api-Version: 1`, `X-Outpost-Api-Alias: legacy` on unversioned paths, and merged `Access-Control-Expose-Headers`). Unsupported versions (`/api/v2/*`) return HTTP `404` `UNSUPPORTED_API_VERSION`.
- GET /api/version (and /api/v1/version, `auth: 'public'`): Returns service, version, prefix, and supported versions with zero D1 queries or external subrequests.
- GET /api/webhooks/status (and /api/v1/webhooks/status, `auth: 'session'`): Pure D1 read returning redacted configuration booleans, 7-day counts, and recent deliveries from `webhook_events` (with `no such table` fallback to `ebay_webhook_events`).

Worker Cron Triggers (`outpost/wrangler.jsonc`): `triggers.crons = ["0 10 * * *", "0 11 * * *", "*/30 * * * *"]` invoke `scheduled()` in `src/worker.js`, dispatched strictly by `controller.cron` so each job has its own independent subrequest budget. `"0 10 * * *"` and `"0 11 * * *"` run nightly Attention detection strictly at 6:00 AM `America/New_York` (DST-safe). `"*/30 * * * *"` runs server-side Scheduled Pull (`runScheduledPullCron` -> `executeEbayPull` in `functions/api/ebay/sync-all.js`) for at most 1 due user per invocation (`ebay_auto_sync = 1`, oldest `last_ebay_sync_at` first, SQLite UTC timestamp normalization, 2-minute early-fire grace buffer, `actor: 'system_job'`).

## 5. Database Infrastructure & Persistence Bindings

Outpost Tracker operates on its own dedicated Cloudflare D1 SQLite database (`outpost-db`) to isolate database usage and track quota metrics independently:

- D1 Database Binding: DB mapped to `outpost-db` (ID: `c41ad6c7-26f1-4ca8-9af8-82990ccb4566`).
- Durable Object: Bound to `RATE_LIMIT_DO` (class `RateLimitCounter`) with migration tag `v1-rate-limit-do` for distributed rate limiting.
- Cloudflare KV: Bound to `RATE_LIMIT_KV` (ID: `12a9495ec88b45cdb492f1a63786066c`).
- Structured Schema & Deep Relational Normalization (`outpost/auction-schema.sql`, Migrations 0011, 0022, 0023, 0024, 0025, 0026, 0027, 0028, 0029, and 0030): Manages 43 structured tables (including append-only `sync_audit` with SQLite immutability triggers, `sync_reconcile_runs`, `sync_reconcile_items` from Migration 0022, `ebay_sync_snapshots` from Migration 0023, `attention_items` and `detection_runs` from Migration 0024, Recommendation #3 operational tables `ebay_orders`, `ebay_order_fulfillments`, `ebay_post_order_cases`, `ebay_payouts`, `ebay_funds_snapshots`, and `ebay_offers` from Migration 0025, Recommendation #4 `item_comp_snapshots` plus nullable `market_comps.snapshot_id` from Migration 0026, Recommendation #5 `item_photo_verifications` from Migration 0027, Recommendation #6 `channel_listings` from Migration 0028, Recommendation #7 `webhook_events` from Migration 0029, and Migration 0030 freshness columns on `outpost_sync_settings`, all applied locally and remotely):
  - Identity & Auth: `users`, `email_verifications`, `password_resets`
  - Inventory & Invoicing: `auction_invoices`, `auction_items`, `auction_sales`, `auction_comps`, `auction_platforms`, `auction_supplies`, `market_comps`, `auction_market_alerts`
  - Normalized Item Attributes (Migration 0011): `auction_item_images` (replaces `images` JSON array), `auction_item_specs` (replaces `specs` / `features` JSON blobs), `auction_item_platform_listings` (replaces `platform_listings` JSON blob)
  - Normalized Fee Reconciliations (Migration 0011): `ebay_reconciliation_fee_lines` (replaces `fees_json` array in `ebay_fee_reconciliations`)
  - Normalized eBay Listings: `ebay_active_listings` (replaces `ebay_listings_cache.listings_json`)
  - Integration, Telemetry & OAuth: `ebay_oauth_tokens`, `ebay_webhook_events`, `ebay_fee_reconciliations`, `auction_item_analytics`, `listing_traffic`, `outpost_sync_settings`, `outpost_sync_history`, `api_integrations`, `ebay_listings_cache`
  - Normalized Item Store: the Migration 0011 tables above are read and written directly by handlers using strict positional parameter bindings (`FIN-AUDIT-001`); no separate normalized item store service exists.
- Schema Migrations: Database structure defined in `auction-schema.sql`, executed via `wrangler d1 execute outpost-db --file=./auction-schema.sql`.

## 6. Build & Deployment Lifecycle

- Build Command: npm run build executes vite build to compile static assets into dist/client.
- Deploy Command: npm run deploy executes npm run build followed by wrangler deploy.
- Integration Testing: Validates API endpoints, token hashing, and route compilation via node --test tests/*.test.js.
