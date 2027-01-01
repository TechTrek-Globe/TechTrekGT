# TechTrekGT Platform State and Shared Data Governance

## 1. Shared Cloudflare D1 SQLite Schema Rules and Namespace Governance

The TechTrekGT platform utilizes Cloudflare D1 SQLite databases: the shared `personal-budget-db` (ID: `10f220d4-1c10-49e9-b63e-5d4cb08d599f`), the dedicated Finance OS database `finance-os-db` (ID: `1746a2c8-2653-4136-8301-d217748621fa`), the dedicated Outpost Tracker database `outpost-db` (ID: `c41ad6c7-26f1-4ca8-9af8-82990ccb4566`), and the dedicated Wayfinder Guide database `wayfinder-db` (ID: `f95ad16e-8b63-419e-b828-d749b6fdd8f1`). All applications requiring relational persistence bind their database instance as `env.DB`.

### 1.1 Canonical Shared Users Schema

The users table is the single source of truth for identity, authentication credentials, and session state across the ecosystem:

```sql
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  iterations INTEGER NOT NULL DEFAULT 100000,
  token_version INTEGER NOT NULL DEFAULT 1,
  is_admin INTEGER NOT NULL DEFAULT 0,
  api_key_enabled INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'Active' CHECK(status IN ('Active', 'Suspended')),
  email_verified INTEGER NOT NULL DEFAULT 0,
  email_verified_at TEXT,
  pending_email TEXT,
  sign_in_count INTEGER NOT NULL DEFAULT 0,
  created_app TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE INDEX IF NOT EXISTS idx_users_status ON users(status);
```

### 1.1.1 First-Time Sign-In Exemption & Subsequent Verification Policy
- First-time access: Upon initial registration (`POST /api/auth/register`), the user is issued active session cookies immediately without upfront email verification (`sign_in_count = 1`). For accounts created without an active session (`sign_in_count = 0`), the first login succeeds and increments `sign_in_count = 1`.
- Subsequent sign-in gating: Any subsequent login attempt (`POST /api/auth/login`) by an unverified account (`email_verified !== 1 && !email_verified_at` with `sign_in_count >= 1`) is rejected with HTTP 403 `EMAIL_VERIFICATION_REQUIRED` (`requiresVerification: true`).
- UI verification flow: The sign-in interface switches dynamically to `mode === 'verify'`, prompting for the 8-digit OTP code or offering code resend with a 60-second cooldown timer. Unauthenticated verification via `POST /api/auth/verify-email` marks `email_verified = 1`, issues session cookies, and transitions the user directly into the dashboard.

### 1.2 Shared Account Lifecycle Tables & Email Routing Infrastructure

- email_verifications: Manages one-time verification tokens for registrations and email change requests. Tokens are stored as SHA-256 HMAC digests with a 24-hour expiration window.
- password_resets: Stores single-use tokens and hashed security answers for multi-step password recovery workflows.
- Workers Email Routing (SEND_EMAIL): Both Wayfinder and Finance OS bind native Cloudflare Workers Email Routing (`send_email: [{ name: "SEND_EMAIL" }]`) with sender `noreply@techtrekgt.com` using `cloudflare:email` `EmailMessage` MIME dispatches, ensuring reliable delivery of verification OTPs, password reset codes, and ledger collaboration invites without external API dependencies.

### 1.3 Domain Schema Ownership and Migration Separation

To prevent cross-app schema collisions and maintain developer velocity, each application maintains full ownership of its domain-specific tables through isolated schema files:

- Finance OS (`finance/finance-schema.sql` and `finance/schema.sql` on dedicated `finance-os-db`, ID: `1746a2c8-2653-4136-8301-d217748621fa`): Manages 24 structured personal accounting and cash-flow tables (`users`, `password_resets`, `email_verifications`, `finance_ledgers`, `ledger_invites`, `ledger_shares`, `finance_ledger_settings`, `finance_accounts`, `finance_people`, `finance_bills`, `finance_transactions`, `finance_line_items`, `finance_funding_goals`, `finance_loans`, `finance_daily_matrix`, `finance_account_statement_rows`, `finance_bill_splits`, `finance_person_allocations`, `finance_account_splits`, `finance_dashboard_widgets`, `finance_categories`, `finance_api_audit`, `user_backups`, `user_backup_versions`).
- Outpost Tracker (`outpost/auction-schema.sql` on dedicated `outpost-db`, ID: `c41ad6c7-26f1-4ca8-9af8-82990ccb4566`): Manages 43 commercial resale tables (27 core + Migration 0022 `sync_audit` / `sync_reconcile_runs` / `sync_reconcile_items` + Migration 0023 `ebay_sync_snapshots` + Migration 0024 `attention_items` / `detection_runs` + Migration 0025 `ebay_orders` / `ebay_order_fulfillments` / `ebay_post_order_cases` / `ebay_payouts` / `ebay_funds_snapshots` / `ebay_offers` + Migration 0026 `item_comp_snapshots` + Migration 0027 `item_photo_verifications` + Migration 0028 `channel_listings` + Migration 0029 `webhook_events`; Migration 0030 adds 8 freshness columns to `outpost_sync_settings`).
- Wayfinder (`wayfinder/schema-wayfinder.sql` on dedicated `wayfinder-db`, ID: `f95ad16e-8b63-419e-b828-d749b6fdd8f1`): Manages 22 normalized identity and travel coordination tables (`users`, `email_verifications`, `password_resets`, `wayfinder_journeys`, `wayfinder_destinations`, `wayfinder_itinerary_items`, `wayfinder_documents`, `wayfinder_extraction_jobs`, `wayfinder_extracted_fields`, `wayfinder_expenses`, `wayfinder_expense_splits`, `wayfinder_expense_settlements`, `wayfinder_audit_events`, `wayfinder_email_inboxes`, `wayfinder_gmail_connections`, `wayfinder_packing_items`, `wayfinder_calendar_tokens`, `wayfinder_agenda_invites`, `wayfinder_agenda_shares`, `wayfinder_document_blobs`, `wayfinder_bookmarks`, `wayfinder_timeline_orders`).
- Bourbon Sommelier: Maintains zero tables in D1. Bourbon ingests catalog data via an external Google Sheet CSV feed with edge caching in Cloudflare Cache API (300-second TTL) and static JSON fallbacks.

### 1.4 Namespace Isolation and Indexing Conventions

- Domain Prefixes: Application-specific tables must use explicit domain prefixes (e.g. auction_*, vine_*, wf_*) to avoid naming collisions within the shared SQLite catalog.
- Foreign Key Indexing: All domain tables referencing users(id) must maintain an explicit index on user_id (e.g. idx_auction_items_user_id, idx_vine_items_user_id) to ensure optimal query performance and prevent full-table scans.
- Database-Level Uniqueness Constraints: Critical entity states (such as auction_sales(item_id) and auction_items(sku)) enforce SQLite UNIQUE constraints to eliminate race conditions, duplicate SKU assignment, and collisions between concurrent sync and manual creation operations. Expression indexing on json_extract(auction_items.attributes, '$.order_id') provides fast, deterministic order-level deduplication for multi-order ingestion.

### 1.5 D1 Single-Writer Concurrency Governance

Because Cloudflare D1 operates a single-primary SQLite engine, all write transactions across all applications are serialized on a single coordinator lock. The following rules govern database access:

- Short Write Transactions: Keep write statements bounded and fast. Never execute network fetches, external API calls, or long iterations while holding a transaction.
- Debounced Persistence: High-frequency client mutations must be debounced before writing to D1 (e.g. Finance OS debounces cloud vault backups to 5,000ms).
- Atomic Batch Statements: Use env.DB.batch([...]) for multi-row operations to ensure atomic execution within a single database round-trip.
- Zero Interactive Multi-Statement Transactions: D1 does not support interactive transactions across asynchronous I/O. Use compensating rollback logic in catch blocks for complex multi-step state mutations.

## 2. Shared JWT Claims Architecture

Session authentication across the platform relies on compact JSON Web Tokens (JWT) signed via HMAC-SHA256 (HS256) using WebCrypto:

### 2.1 Claims Payload Schema

The JWT payload is intentionally minimalist and opaque:

```json
{
  "userId": "usr_9f82c1a4e0",
  "exp": 1791196800,
  "tv": 3
}
```

- userId: String matching the user primary key in users(id).
- exp: Numeric UNIX timestamp in seconds defining token expiration.
- tv: Integer representing the token version at time of issuance, matched against users.token_version.

### 2.2 Privacy Preservation Policy

No personal identifiable information (PII) such as email addresses, display names, or role arrays is permitted within the JWT payload. This guarantees that token inspection reveals no private user information. Full user profile details are resolved dynamically at runtime by querying D1 via GET /api/auth/me.

### 2.3 Shared Cryptographic Signing

All Workers verify incoming tokens using the shared secret JWT_SECRET provisioned via Cloudflare secrets. A token issued by Outpost or Finance is cryptographically valid when presented to Landing Gateway or Wayfinder.

## 3. Cookie Transport Policies and Path Scoping

Sessions are transported exclusively via browser cookies configured with defense-in-depth flags:

### 3.1 Standard Cookie Attributes

- auth_token: Holds the primary JWT session token. Attributes: HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=2592000 (30 days).
- csrf_token: Holds the double-submit CSRF defense token. Attributes: Secure; SameSite=Strict; Path=/; Max-Age=2592000 (accessible to client JavaScript for inclusion in X-CSRF-Token request headers).
- reset_session: Temporary single-use cookie issued upon verifying password reset credentials. Attributes: HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=900 (15 minutes).

### 3.2 Cookie Path Scoping and Multi-Cookie Resolution

In a multi-application environment hosted on the same origin (techtrekgt.com), cookies can be scoped globally (Path=/) or restricted to subpaths (such as Path=/finance and Path=/api):

- Path Collisions: When different applications set cookies with overlapping paths, browsers transmit multiple Cookie: auth_token=... values in request headers, ordered by path specificity.
- Resilient Multi-Cookie Resolution: All Workers employ the shared getAllTokensFromRequest utility to extract all candidate auth_token values. The Worker iterates through candidate tokens sequentially until it finds a cryptographically valid token whose tv claim matches users.token_version in D1. This prevents spurious 401 errors caused by stale cookies on alternate paths.

### 3.3 Session Transport Requirements

- Browser SPA Clients: All client-side fetch requests must include credentials: 'include'. Direct storage of authentication tokens in localStorage or sessionStorage is strictly prohibited.
- Non-Browser Clients: Automated test runners, CLI tools, and background daemons may authenticate by passing `Authorization: Bearer <token>`.
- Single-Credential Invariant: Requests presenting both an auth_token cookie and an Authorization header are rejected with HTTP 400 to prevent ambiguous authentication states.

## 4. Token Revocation and Invalidation Mechanisms

The platform enforces instantaneous, global session invalidation through database-backed token versioning:

### 4.1 Token Version Invariant (users.token_version)

Every authenticated request verified by requireAuth or withAuth validates that the token claim tv exactly equals users.token_version in D1:

```javascript
// Validation invariant
if (decodedPayload.tv !== userRecord.token_version) {
  return fail('SESSION_EXPIRED', 401, 'Session has expired or been revoked');
}
```

### 4.2 Invalidation Triggers

A single atomic increment of users.token_version instantly revokes all outstanding JWT tokens across all devices and browsers for that user:

- Password Reset: Completing a password recovery increments token_version.
- Password Update: Modifying an account password in profile settings increments token_version.
- Email Change Confirmation: Verifying a new email address increments token_version.
- Account Suspension: Setting status = 'Suspended' increments token_version and blocks future logins.
- Global Logout: Calling POST /api/auth/logout with { all: true } increments token_version.

### 4.3 Stale Credential Purging

Whenever an API handler rejects an incoming request due to token expiration, signature failure, or token version mismatch (HTTP 401), the Worker response must include:

```http
Set-Cookie: auth_token=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict
```

This clears dead credentials from the user browser immediately, preventing continuous unauthorized background polling.

## 5. Architectural Documentation Governance and Purge State

### 5.1 Legacy Architecture Purge Record

All legacy ARCHITECTURE.md files across the monorepo root and all sub-application directories have been permanently deleted. Generation, search, or reliance on ARCHITECTURE.md is strictly forbidden across the codebase.

### 5.2 Historical Artifact Quarantine

- Incident Archive (docs/archive/incidents/): Contains all resolved historical incident analyses and diagnostic reports with [RESOLVED] headers.
- Document Archive (docs/archive/): Contains legacy implementation plans, compliance audits, and reference guides with [ARCHIVED] headers.

### 5.3 Authoritative Distributed Documentation Standard

The distributed 01-04 documentation suite is the sole architectural and state source of truth across the platform:

- docs/01_identity.md: Application scope, tech stack, and role boundaries.
- docs/02_arch.md: Architecture, folder structure, routing, and data flow.
- docs/03_features.md: Implemented features, API endpoints, and user capabilities.
- docs/04_state.md: Database schema, runtime parameters, auth sessions, and state management.

Every agent MUST inspect root docs/04_state.md and the target app's docs/04_state.md before editing code, and MUST update docs/03_features.md and docs/04_state.md upon task completion.

## 6. Shared D1 Database Extensions (personal-budget-db)

The shared Cloudflare D1 database `personal-budget-db` has been extended with the following tables supporting Wayfinder trip utilities:

- `wayfinder_calendar_tokens`: stores 32-character crypto-random subscription tokens for personalized, secure RFC 5545 iCalendar feed delivery (`GET /api/wayfinder/calendar/feed/:token.ics`), with `poll_count` telemetry and instant user-driven revocation.
- `wayfinder_packing_items`: stores user-curated winter expedition gear and packing checklists, with category groupings, checked states, luggage type flags (`carry-on`, `checked`, `personal`), and weight telemetry in grams.
- `wayfinder_expense_splits`: stores fractional group cost allocations and participant liabilities tied to `wayfinder_expenses`.
- `wayfinder_expense_settlements`: logs settle-up debt reimbursement payments between group members across multiple currencies.



## 7. Wayfinder Shared Agenda Tables & Tenant Isolation (personal-budget-db)

New shared-D1 tables owned by Wayfinder: `wayfinder_agenda_invites` (SHA-256 `token_hash` only) and `wayfinder_agenda_shares`. The default journey `poland-christmas-2026` is relationally owned by `usr-1785511589441-3fvgv`. Unaffiliated accounts resolve to `role: 'none'`, preventing cross-tenant document and expense leaks. Wayfinder writes and validates registration verification codes in `email_verifications`. Admin Dashboard provides complete trip membership governance, platform vs. trip role differentiation, and atomic account deletion cascades (`deleteUserAccount`). Details in wayfinder/docs/04_state.md sections 16.10, 16.11, 16.12, 16.13, and 16.14.

## 8. Finance OS Shared Ledger Tables & Tenant Isolation (personal-budget-db)

Shared-D1 tables owned by Finance OS: `finance_ledgers`, `ledger_invites`, and `ledger_shares`. For backwards compatibility, existing personal ledgers map directly to `user.id = ledger_id`. The `resolveLedgerAccess` middleware resolves caller permissions to `owner`, `admin`, `editor`, `viewer`, or `none`, preventing cross-tenant leaks. Details in finance/docs/04_state.md section 10.

## 9. Cross-App Account Isolation & Cascading Deletion

The shared `users` table serves all TechTrekGT applications. Strict app-level isolation via `GET /api/admin/stats` guarantees zero cross-app visibility:
- Finance accounts: strictly accounts with rows in `user_backups`, `user_backup_versions`, `finance_ledgers`, or `ledger_shares`, or `users.created_app = 'finance'`. Other platform accounts (Wayfinder, Outpost) are completely omitted from Finance Admin and API responses.
- Collaborator Governance: `POST /api/admin/ledger-membership/remove` enables administrators to manage or disconnect collaborator memberships on Finance household ledgers.
- Universal Deletion: `deleteUserAccount` (`POST /api/admin/user-delete` and `DELETE /api/admin/user`) performs atomic cascading cleanups across all domain tables (`ledger_shares`, `ledger_invites`, `user_backups`, `user_backup_versions`, `finance_ledgers`, `email_verifications`, `password_resets`, optional `wayfinder_*` and `auction_*` tables, and `users`).

## 10. Shared D1 Write-Volume Governance & Idempotency State (personal-budget-db)

- Isolate-Scoped DDL Initialization: Runtime schema guards (such as `ensureSyncHistoryTable` in Outpost and `ensureTables` in Finance) cache initialization state in memory (`WeakSet` / module flag) and never execute `ALTER TABLE` statements on request hot paths.
- Differential Upserts Over Destructive Replace: Tables with multiple secondary indexes (`listing_traffic`, `auction_items`) prohibit unconditional `INSERT OR REPLACE` with random UUIDs on recurring sync paths, using deterministic keys and `ON CONFLICT DO UPDATE ... WHERE` diff guards to prevent index write amplification.
- Webhook & Multi-Tab Sync Idempotency: `ebay_webhook_events` deduplicates retries via `ebw_${notificationId}` with `INSERT OR IGNORE`, and `POST /api/ebay/sync-all` enforces a 3-minute cooldown for background auto-polls (`manual: false`).
- Finance OS Cloud Vault Idempotency & Read-Only GET Enforcement (FIX-30): `POST /api/sync/backup` short-circuits with zero D1 writes when `data_byte_length` and `data` match the stored `user_backups` row on automated syncs (`manual !== true`). Client-side `LedgerDataContext` gates initial IndexedDB hydration (`isSeedHydratedRef`), skips auto-pushes when the FNV-1a payload fingerprint (`lastSyncedPayloadHashRef`) is unchanged, and clears `cf_pending_sync:${ledgerId}` on HTTP 409/4xx responses. `GET /api/admin/stats`, `GET /api/finance/ledgers`, and `resolveLedgerAccess` synthesize default personal ledger metadata in memory without executing `ensureLedgerTables` or `INSERT OR IGNORE INTO finance_ledgers` on GET requests.
- Wayfinder Guide D1 Write Remediation & Read-Only GET Enforcement: `expenses.js`, `packing.js`, `calendar.js`, and `agendaAccess.js` guard DDL creation with isolate-scoped singleton promises, eliminate hot-path `ALTER TABLE` statements, and bypass DDL on `GET` requests unless `no such table` is encountered. `GET /api/wayfinder/import-jobs/:doc_id` returns virtual preview objects without inserting into `wayfinder_extraction_jobs` or `wayfinder_extracted_fields`, and `GET /api/wayfinder/calendar/feed/:token.ics` throttles `poll_count` updates to once per 6 hours. `packing.js` deduplicates `apply_preset` items by `(category, name)`, `expenses.js` diffs splits on `PUT` before rewriting `wayfinder_expense_splits`, `email-worker.js` deduplicates inbound emails by confirmation number or `(title, local_date)`, `PackingManager.jsx` debounces item `PUT` requests by 400ms, and `mutationQueue.js` caps offline retry attempts at 5.

## 11. Dedicated Database & Relational Normalization State (`finance-os-db`, `outpost-db`, and `wayfinder-db`)

- **Finance OS Dedicated Database (`finance-os-db`, ID: `1746a2c8-2653-4136-8301-d217748621fa`)**:
  - Bound via `env.DB` in `finance/wrangler.jsonc`.
  - Schema: 24 tables defined in `finance/finance-schema.sql`, `finance/migrations/0012_deep_relational_normalization.sql`, and `finance/migrations/0014_finance_muse_api.sql`.
  - Decomposes statement rows (`finance_account_statement_rows`), bill splits (`finance_bill_splits`), earner allocations (`finance_person_allocations`), account splits (`finance_account_splits`), dashboard widgets (`finance_dashboard_widgets`), and categories (`finance_categories`).
  - Promotes typed scalar columns onto `finance_accounts`, `finance_bills`, `finance_transactions`, and `finance_funding_goals`.
  - Preserves exact client fields using present-keys (`_p`) tracking in `functions/utils/structuredBudgetStore.js`.
- **Outpost Tracker Dedicated Database (`outpost-db`, ID: `c41ad6c7-26f1-4ca8-9af8-82990ccb4566`)**:
  - Bound via `env.DB` in `outpost/wrangler.jsonc`.
  - Schema: 43 tables defined in `outpost/auction-schema.sql`, through `outpost/migrations/0030_sync_pipeline_freshness.sql`.
  - Extended via `outpost/migrations/0012_repricing_channel_routing.sql` with automated repricing and channel routing columns (`original_list_price`, `last_repriced_at`, `reprice_locked`, `reprice_tier`) and index `idx_auction_items_reprice`, via `outpost/migrations/0013_import_batches_and_files.sql` with `import_batches`, `import_batch_file_chunks`, batch-link indexes, and legacy batch backfill, and via `outpost/migrations/0014_item_detail_fields.sql` with 8 product-specific detail/prep/condition/auth columns (`item_subtype`, `item_condition`, `condition_notes`, `auth_type`, `prep_status`, `framing_status`, `source_vendor`, `storage_location`) and partial index `idx_auction_items_prep_status` (all applied locally and remotely).
  - Decomposes item galleries (`auction_item_images`), specifications and features (`auction_item_specs`), platform listing links (`auction_item_platform_listings`), fee reconciliation lines (`ebay_reconciliation_fee_lines`), active eBay listings (`ebay_active_listings`), and chunked import file archives (`import_batches`, `import_batch_file_chunks`).
  - Migration 0011 tables are read and written directly by handlers with strict positional parameter bindings (`FIN-AUDIT-001`); no separate normalized item store service exists.
- **Wayfinder Guide Dedicated Database (`wayfinder-db`, ID: `f95ad16e-8b63-419e-b828-d749b6fdd8f1`)**:
  - Bound via `env.DB` in `wayfinder/wrangler.jsonc`.
  - Schema: 22 tables defined in `wayfinder/schema-wayfinder.sql` (including `wayfinder_document_blobs` and `wayfinder_bookmarks` defined in `wayfinder/migrations/001_fix_fks_and_document_blobs.sql`, and `wayfinder_timeline_orders` defined in `wayfinder/migrations/002_timeline_orders.sql`; isolate-scoped write-path helpers `ensureDocumentBlobsTable`, `ensureBookmarksTable`, and `ensureTimelineOrdersTable` prevent runtime failures without adding `GET` hot-path DDL).
  - Promotes 16 structured booking metadata columns (`supplier`, `confirmation_number`, `booking_reference`, `origin`, `destination`, `room_type`, `seat`, `guests`, `tickets`, `language`, `duration`, `pickup_window`, `bag_restriction`, `mobile_ticket_url`, `activity_details_url`, `import_source`) onto `wayfinder_itinerary_items` and structured audit columns (`target_user_id`, `target_email`, `previous_value`, `new_value`, `metadata_summary`) onto `wayfinder_audit_events`.
  - Edge endpoints include `/api/wayfinder/bookmarks`, `PUT /api/wayfinder/itinerary/:id`, `/api/wayfinder/exchange-rate` (NBP Table A primary proxy), and `weather.js` (bounded L1 memory cache, Cloudflare `caches.default` L2 cache with 5m fallback TTL, and ISO date validation); static PDF assets (`dist/client/Poland-2026/docs`) are completely removed in favor of authenticated `wayfinder_document_blobs` chunk storage.
  - Asset & Edge Performance State: `src/worker.js` serves `/assets/*` (non-HTML) with `Cache-Control: public, max-age=31536000, immutable` and `/Poland-2026/images/*` + static icons with `public, max-age=86400, stale-while-revalidate=604800` (omitting `Vary: Origin` on `public` static assets), `public/` POI imagery and opaque market/map PNGs are optimized into JPEGs (`21.66 MB` total across `163` files), `vite.config.js` splits React runtime cleanly into `vendor`, `Layout.jsx` / `PrivateHub.jsx` lazy-load modals and sub-tabs, `WeatherWidget.jsx` deduplicates concurrent requests and defers offscreen fetches via `IntersectionObserver`, and `main.jsx` loads Inter fonts asynchronously without blocking initial paint.
## Progress Log

- 2026-12-20: Outpost (e:\techtrekgt\outpost) secrets synchronized from .dev.vars: MUSE_API_KEY and MUSE_OWNER_USER_ID uploaded via wrangler secret put; npm run build succeeded and npm run deploy deployed worker techtrek-outpost (version 0779a216-4f5d-47bc-bac2-268bca2a963b).
- 2026-12-20: Outpost local dev .dev.vars completed with the shared platform keys JWT_SECRET, TOKEN_ENCRYPTION_KEY, EBAY_CLIENT_ID, and EBAY_CLIENT_SECRET copied from landing/.dev.vars (values never logged, file gitignored). Fixes the local login 500 "Server misconfiguration: missing JWT_SECRET" raised by outpost/functions/api/auth/login.js. Verified on a throwaway dev instance: POST /api/auth/login returns 401 Invalid email or password instead of 500. Existing dev servers must be restarted to reload .dev.vars.
- 2026-12-20: Outpost eBay Trading API Phase 2A shipped: branch outpost/ebay-phase2a-inventory-reads committed (327ec985) and merged to main (merge commit 810698f7); 822 tests passed, build succeeded, and npm run deploy published worker techtrek-outpost with Sell Inventory first reads and env.EBAY_TRADING_READ_FALLBACK set to true (Version ID 35a816e3-403b-40f2-ba2a-a3115d461563).
- 2026-12-20: Outpost eBay Trading API Phase 2B shipped: branch outpost/ebay-phase2b-oauth-inventory-scope adds sell.inventory to landing EBAY_ACG_SCOPES, token-exact scope parsing with has_sell_inventory_write, preflight 403 EBAY_WRITE_SCOPE_REQUIRED guards on create-listing, push-sku, and the reprice-apply eBay sync path, an Outpost reconnect notice, and the landing DB binding switch to outpost-db that fixes the split-database disconnect/reconnect failure; 838 tests passed, worker techtrek-outpost deployed (Version ID 3704d1e4-a450-4191-92bd-6c753ba5c9b3) and worker techtrek-landing deployed with env.DB (outpost-db) (Version ID 4cf2a280-d5a1-4ba5-920c-6121fa37b14d).
- 2026-12-20: Outpost eBay Trading API Phase 2D (final cleanup) on branch outpost/ebay-phase2d-remove-trading-xml: removed EBAY_TRADING_READ_FALLBACK from outpost/wrangler.jsonc, deleted all remaining Trading XML (ws/api.dll) helpers and fallback branches in outpost/functions/api/ebay/tokenHelper.js so listing reads, snapshots, create, revise, price, and SKU run 100 percent on Sell Inventory / Browse / Marketing / Account / Taxonomy REST, cleaned outpost/functions/api/ebay/migrate-listings.js (no Trading SKU backfill or 25002 retry, Seller Hub Custom Label guidance for 25002, post-timeout offer recovery counted as migrated with the message Migrated (verified via post-timeout offer lookup)), refreshed UI source labels in EbayIntelligenceDrawer.jsx and ListingCopyModal.jsx, and added tests/ebay-phase2d-zero-trading.test.js as the permanent zero-Trading guard; 864 tests passed and npm run build succeeded. No deploy and no wrangler d1 execute were run.
- 2026-12-21: Agent rule files synced. Global ClineRules.md patched (TechTrekGT SPA/subpath guards, gated PowerShell 5.1 build/deploy, VineScout/VHelper invariants, fixed UI de-duplication RegEx, relaxed NEXT ACTION scope). .clinerules/clinerules.md and .agents/rules/techtrekgt-rules.md: removed un-gated auto-deploy and the duplicate ARCHITECTURE.md ban, aligned D1 bindings with this file (finance-os-db, outpost-db, wayfinder-db, personal-budget-db), added subpath-to-root and no-root-package.json guards. Rules and docs only; no source code, manifest, or wrangler config touched. Plan: docs/_plans/cline-rules-audit.md.
- 2026-12-21: Phase A legacy VineScout cleanup (e:/TechTrekGT): removed vinescout/ (34 tracked files plus ignored local artifacts), patched finance/tests/crit-002-httponly-cookies.test.js to drop vinescout imports and cases while keeping finance, outpost, wayfinder, bigworm, and landing coverage, removed the dead localhost:5175 dev CORS origin from landing/src/worker.js and bourbon/src/worker.js, and updated root and landing docs, with zero em dashes. Cloudflare worker techtrek-vinescout, its routes, and the personal-budget-db vine_* tables are untouched (Phase B pending explicit approval). Plan: docs/_plans/techtrekgt-vinescout-cleanup.md.
- 2026-12-21: Outpost Migration 0023 (`0023_ebay_sync_snapshots.sql`) applied remotely to `outpost-db` (31 tables; pre-0023 bookmark `00000143-0000000c-00005149-5b3b5e10a60ab25d0dd9199fc7b9e39c`, post-0023 bookmark `00000143-00000011-00005149-a752b7e83923b87f13c19270d89be679`; SHA-256 hash matched across all 27 `sync_audit` rows, FK check empty, UPDATE/DELETE triggers verified aborting). Outpost Worker deployed (version `ee81a931-05a3-4789-a24b-9cdbf836ef20`, 112 routes, 1057/1057 tests green). `ebay_auto_sync` paused at `0` pending authenticated single-item baseline smoke test.
- 2026-12-21: Outpost baseline stability & push detection fix deployed (version `c89e74f6-f6d3-49a6-a1f3-71b4c031ce89`, 1058/1058 tests green, zero D1 migration): diagnosed 50-subrequest silent fallback causing 17 fallback-only + 2 offer-only baselines and 4-item drift; replaced duplicate reads with single-pass `fetchCanonicalInventorySnapshots` (~30 subrequests); added authenticator/aspect/status aliases, `ebay_title` separation from `item_name`, scheduled-pull baseline advancing, count breakdown warnings (`OP-261107-S3G9` visible, untouched), portaled sticky/Escape/focus-return modals, and expandable unchanged aspects. `ebay_auto_sync` remains `1` (`30m`).
- 2026-12-22: Outpost Recommendation #2 Unified Attention Queue & Attribute-Edit Audit Fix deployed (version `bc6269ce-a63f-484d-a19f-1f0b97f17712`, `117` routes, cron triggers `0 10 * * *` / `0 11 * * *` for 6:00 AM Eastern nightly detection): applied additive Migration `0024` (`attention_items`, `detection_runs`; `33` tables; pre-0024 bookmark `00000150-00000000-00005149-c5976167c7120f149db1cba3c78b94f9`, post-0024 bookmark `00000151-00000008-00005149-0e42b5431dd3dda6d0cfcf82d6dd9512`), fixed `PUT /api/items/:id` audit coverage for all `CLIENT_SETTABLE_ATTR_KEYS`, verified live baseline (`det_26f66953-c4a1-4ec1-8083-65761a6275df`, `31` subrequests, `open_total: 46`), `James Spence (JSA)` alias, `d1_only` guard, 375px screenshots (`docScrollWidth: 375`, `0` console errors), and Reconcile `28 no_changes`. `ebay_auto_sync` remains `1` (`30m`).
- 2026-12-22: Outpost Recommendation #3 (Phase 3A: Offers, Shipping, Returns, Fees & Payouts) deployed (version `42e8c4b0-f19a-4b50-88fc-b3f05eba8bd9`, `129` routes, `1099/1099` tests passing): applied additive Migration `0025` (`39` tables; pre-0025 bookmark `0000015c-00000000-00005149-1cc42dd223ba442443b49b6a341e2bbd`, post-0025 bookmark `0000015c-00000006-00005149-f477754b416504857736c0967f59578b`, `PRAGMA foreign_key_check` empty), zero-Trading-XML clean, zero changes to `landing/src/gateway/ebayOAuth.js` (Phase 3B deferred). Live read-only checks verified `POST /api/ebay/operations/pull` (`12` subrequests, `13` orders, `25` payouts `$2,094.23`, `12` fulfillments, `37` idempotent fee lines across repeat pulls), Post-Order API v2 (`Authorization: IAF`) HTTP `200` (`2` returns matching `$104.34` hold), `available_funds: $82.87`, `fee-reconcile-preview` dry-run (`11` drifted sales, `-$36.19`), `GET /api/sales` zero fan-out (`23` rows), Attention `d1_only` (`0` subrequests), 375px checks (`overflow: false`, `0` console errors), and all guardrails untouched (`last_ebay_sync_at = 2026-12-22 15:49:36`, `ebay_auto_sync = 1`, `OP-261107-S3G9` untouched).
- 2026-12-22: Outpost Recommendation #4 (Pricing Comps & Listing Completeness Scoring) deployed (version `f7e66b2f-91ac-441c-98a2-7909051b6a7e`, `134` routes, `42` Attention rules, `1116/1116` tests passing): applied additive Migration `0026` (`40` tables; pre-0026 bookmark `00000161-00000000-00005149-90a56423ae672ce935fdeb2d2b55ef6c`, post-0026 bookmark `00000162-00000006-00005149-aea59b02415365972403758070f056e9`, `PRAGMA foreign_key_check` empty), zero-Trading-XML clean, zero HTML scraping, `landing/` and `reprice-apply.js` untouched. Live read-only checks verified Marketplace Insights capability probe HTTP `400` (`invalid_scope`, `sold_source: unavailable`, `1` subrequest), Ari Lehman mask (`336679216292`) Browse refresh (`41` valid of `50`, median `$38.97`, `competitive`, `floor_limited: true`, `2` subrequests, price stayed `$39`), completeness summary (`28` items, avg `57/100`), Attention `d1_only` (`35` rules evaluated, `0` subrequests), and all guardrails intact (`items: 64`, `sales: 23`, `ebay_auto_sync = 1`, `30m`).
- 2026-12-22: Outpost Recommendation #5 (Photo Verification) deployed (version `e66f5d72-2db9-40d1-b2ca-f971a8c6e83d`, `138` routes, `46` Attention rules, `1,141/1,141` tests passing across `216` suites): applied additive Migration `0027` (`41` tables; pre-0027 bookmark `00000167-00000000-00005149-573accd611424440c94036bdf668e9c6`, post-0027 bookmark `00000167-00000006-00005149-159dca617a79bb06b50848634822c62a`, `PRAGMA foreign_key_check` empty; note `git add -f outpost/migrations/0027_photo_verification.sql`). Enforced SSRF/HTTPS CSP `img-src` allowlist, `res.body.cancel()`, strict column-isolated upserts, static `?` bindings (`crit-001`), zero Trading XML, zero score drift in `listingCompleteness.js`, and confirmed decisions D1-D5. Live read-only checks on Ari Lehman (`OP-260624-SR2B`, `336679216292`) verified `photo-verify` (`health=ok`, `1/16` subrequests, `parity=outpost_primary_only`), `GET /api/photos/summary` (`active=42`, `checked=1`, `0` subrequests), Attention `d1_only` (`39` rules, `0` subrequests, `0` errors), 375px CDP check (`docScrollWidth: 375`, `overflow: false`, `0` console errors), and all guardrails intact (`items: 64`, `sales: 23`, `ebay_auto_sync = 1`, `30m`, `ari_price = 39`, `tucker_cert = WB833066`).
- 2026-12-22: Outpost Recommendation #6 (Facebook Marketplace Channel Support) deployed (version `293f0da3-61cf-4d58-92b5-d44b4362c3dd`, `143` routes, `50` Attention rules, `1,153/1,153` tests passing across `217` suites): applied additive Migration `0028` (`channel_listings`, `42` tables; pre-0028 bookmark `0000016e-0000000c-00005149-c360691c5e2d80afcc752edd6e68c7a0`, post-0028 bookmark `0000016e-0000004c-00005149-f4c643fea655a0937c7f79aa10ca9de5`, `PRAGMA foreign_key_check` empty; note `git add -f outpost/migrations/0028_facebook_channel_listings.sql`). Implemented confirmed decisions D1-D5 with atomic `env.DB.batch()` dual-write to `auction_item_platform_listings` + `sync_audit`, 3-column eBay vs. FB Local (`0%`) vs. FB Shipped (`5%`) calculator, bidirectional double-sell Critical alerts with strict no-overlap vs. `sold_outpost_active_ebay`, `no such table` guards, Inventory channel filter/dots, Dashboard overview strip, Sales Ledger channel group chips, and zero Trading XML / zero em dashes. Production data untouched (`items: 64`, `sales: 23`, `plat_rows: 7`, `ebay_auto_sync = 1`, `30m`).
- 2026-12-23: Muse programmatic read/write API access shipped for Finance OS (`techtrek-budget`, version `b1b291ca-4fd0-4e90-85e0-207559e944b9`) and Wayfinder Guide (`techtrek-wayfinder`, version `ae853eb0-9d7c-4489-b73a-c253c38fe71a`): mirrored Outpost's WeakMap bridge (`setMuseAuthPayload`), constant-time `MUSE_API_KEY` comparison, `MUSE_OWNER_USER_ID` (`usr-1785511589441-3fvgv`) D1 resolution with case-insensitive `users.status` checks, single-credential `400` cookie+key guard, 3-segment Bearer JWT fall-through, and strict cookie-only exclusion for `/api/admin/*`, `/api/wayfinder/admin/*`, `/api/auth/*`, and Wayfinder inbound `email()`. Provisioned separate 32-byte URL-safe base64 keys to gitignored `.dev.vars` and Cloudflare Worker secrets. Verified Finance OS (`545/545` `npm test` + `10/10` `tests/muse-api-key.test.js`), Wayfinder (`14/14` unit tests), and live production `curl.exe` smoke tests (`200`, `401`, `400`, admin `401`) on both workers; zero D1 migrations and zero changes to Outpost or Landing.
- 2026-12-23: Finance OS P0 and P0.1 shipped (`techtrek-budget`, P0 version `f9ebe472-1bf0-4d8b-9223-ea08ab98ac9b`, P0.1 version `2dba6e61-5813-4b75-bfa9-22ebc741bcfd`): verify-first `VerifyEmailGate` (disabled email field, 60s resend countdown with `pending_email` support, Change Email with current password, explicit Sign Out), unverified background sync gating, reactive `isSeedHydrated` and `isAutoPushPending` first-backup auto-push (including first matrix edit `scheduleFirstCloudBackup`), truthful sync/save labels, and Local Database Error recovery actions. Verified with `573/573` Finance OS tests passing across `118` suites, clean build, and live health checks (`GET /finance/api/health` -> `200`, `GET /finance/` -> `200`); zero D1 migrations.
- 2026-12-23: Finance OS P0.1 Defect B follow-up deployed (`techtrek-budget`, version `e20fa31a-eb72-437c-b3ad-8af2a3d8a361`): fixed `fetchLedgerAccess` unstable `metadata` dependency loop that canceled the 5s in-session auto-push debounce, stabilized the auto-backup timer with `pushCloudBackupRef` and reactive `isReconciling`, cleared `isAutoPushPending`/`autoPushPendingRef`/`cf_pending_sync` across all sync/restore/reconcile/flush success paths, reset hydration baselines on logout/re-login, and added reactive queue badge/panel refreshes. Verified with `574/574` `npm test`, `103/103` `npm run test:unit`, clean `npm run build`, and live health checks (`GET /finance/api/health` -> `200`, `GET /finance/` -> `200`); zero D1 migrations.
- 2026-12-23: Finance OS P1 (Trust, Safety, and Hygiene) deployed (`techtrek-budget`, version `099a88b4-19d0-47e4-a50e-e076a71641ef`): fixed fresh-profile post-verification Local Database Error (`needsCloudInit`/`loadedForUserId` lifecycle + logout reset + unconditional `404` unblock), unified reload sync chip status via epoch-ms validated `tt_budget_last_synced_at:${uid}` and `hydrateLastSyncedAt`, cleared `techtrek_saved_email` on logout and defaulted Remember me unchecked with full autofill/accessibility attributes, shipped Decision 4 Option A privacy-safe `409` copy with inline Sign in / Reset password actions, guarded Ledger search against month/year mutation, eliminated `[object Object]` labels (`InlineEdit` `aria-label` + `formatSafeLabel`/`formatErrorMessage`), replaced all `window.confirm`/`window.alert` and unconfirmed deletes with dark-mode `ConfirmDialog`, and gated the Debugging tab strictly to admins. Verified with `591/591` `npm test`, `103/103` `npm run test:unit`, clean `npm run build`, 1920px/390px browser preview checks, and live health checks (`GET /finance/api/health` -> `200`, `GET /finance/` -> `200`); zero D1 migrations.
- 2026-12-23: Finance OS P1 follow-up (P1-6 Ledger search restore + P1-8 `BillsSplitsPanel` `ConfirmDialog`) deployed (`techtrek-budget`, version `193aaf0e-9e3c-49c6-9348-74fe2909c036`): added pre-filter anchor capture and synchronous `useLayoutEffect` scroll restore in `LedgerView.jsx` before `IntersectionObserver` re-observes on `isFiltered: true -> false`, and wired `BillsSplitsPanel.jsx` delete confirmation to shared `ConfirmDialog.jsx` (`role="alertdialog"`, `Escape` close, focus return). Verified with `592/592` `npm test`, `103/103` `npm run test:unit`, clean `npm run build`, and live health checks (`GET /finance/api/health` -> `200`, `GET /finance/` -> `200`); zero D1 migrations.
- 2026-12-24: Finance OS P2 (Math Conventions, Spillover Behavior, and Remaining P2 Backlog) deployed (`techtrek-budget`, version `ae3471e1-bb3a-4ae4-b93e-73608f395e84`): delivered Decision 2 Option A baseline helpers (`paydayUtils.js`, `DashboardView.jsx` with annualized `getMonthlyNetIncome` `(avg)` label/tooltip, `AccountTransferSummary.jsx` including `monthly` `/ 2` bug fix, `MainBudgetView.jsx` with baseline tooltip and zero em dashes), Decision 3 Option A shared `applyBucketRoutingAndSpillover` helper and `Other $` / spillover tooltips (`ledgerEngine.js`, `LedgerView.jsx`), P2-A ESLint zero-error fixes (`budgetMigrations.js`, `worker.js`), P2-B shared `buildAccountStartingBalancePatch` (`ledgerEngine.js`, `LedgerView.jsx`, `AccountsPeoplePanel.jsx`), P2-C `TurnstileWidget.jsx` load/error/timeout cleanup + `InviteClaim.jsx` Turnstile wiring, and P2-D duplicate doc cleanup (`03_features_4.md`, `04_state_4.md`). Verified with `npm run lint` (`0` errors, `227` warnings), `610/610` `npm test`, `103/103` `npm run test:unit`, clean `npm run build`, 1920px/390px preview checks, and live health checks (`GET /finance/api/health` -> `200`, `GET /finance/` -> `200`); zero D1 migrations.
- 2026-12-24: Finance OS MUSE API v1 Phase 1 shipped (`techtrek-budget`, version `0ca602b3-34f6-474f-b468-1ebd203f1b39`): applied additive Migration `0014` (`0014_finance_muse_api.sql`) remotely to `finance-os-db` (`24` tables; pre-0014 bookmark `00000047-00000000-0000514b-a4f0ba6f0fd48f98e0673b96232acfbc`, post-0014 bookmark `00000047-00000006-0000514b-96e91e1c1355597eb892b39079c4b0ac`, `PRAGMA foreign_key_check` empty, `finance_transactions.updated_at_ms` added, `finance_api_audit` + 3 indexes verified). Shipped canonical WeakMap auth parity (`toPublicUser`, case-insensitive status checks), `readExistingTransactionVersions` fix, two-step CAS write guardrail (`409 SYNC_CONFLICT` on stale, clean insert on `version === 0`), full idempotency replay across all 5 write handlers, monotonic `rowid` audit pagination, locked-row `403` guard on `POST /accounts/:id/ledger/entries`, single-pass `ledgerRows.js` with additive `spillover_to_reg_cents`/`spillover_to_extra_cents`, and doc consolidation (`docs/_plans/finance-muse-api-v1.md` canonical). Verified with `npm run lint` (`0` errors, `227` warnings), `610/610` `npm test`, `103/103` `npm run test:unit`, `40/40` MUSE tests, clean `npm run build`, and live smoke checks (`GET /finance/api/health` -> `200` `V11`, `GET /finance/` -> `200`, unauth `GET /finance/api/accounts` -> `401`).
- 2026-12-24: Finance OS 3-item hygiene pass deployed (`techtrek-budget`, version `96e5b86b-8477-4f21-921d-523157b5bb43`): added all 4 `tests/muse-api-*.test.js` files to default `npm test` (`650/650` across `130` suites), confirmed zero leftover `"spilled to"` strings in `finance/src` and symmetric `LedgerView.jsx` spillover hover wording, and raised `AuthPage.jsx` footer wrapper to `text-slate-400` (**7.87:1** WCAG contrast at `1920x1080` and `390x844`). Verified with `npm run lint` (`0` errors, `227` warnings), `650/650` `npm test`, `103/103` `npm run test:unit`, clean `npm run build`, and live checks (`GET /finance/api/health` -> `200` `V11`, `GET /finance/` -> `200`); zero D1 migrations.
- 2026-12-24: Wayfinder Guide booking import, Castle Tickets classification, and Expense Ledger sync deployed on branch `fix/wayfinder-email-import-expense-sync` (`techtrek-wayfinder`, version `425b4375-3bb4-407c-bc08-302cadaaebc5`, superseding `07757a31-8a3c-477c-8a6c-0318bb45667d`, zero D1 migrations): added shared `expenseSync.js` with settled/partial-settlement preservation, Unicode `/u` boundary classifier `classifyBookingCategory` and Polish price labels (`120 zł`, `wartość`, `Koleje Śląskie`), default Gemini model `'gemini-2.5-flash'`, hardened MIME/header parsing and redacted `recent_events` diagnostics, and fixed the Issue 1 Malbork Castle Tickets runtime error (`D1_ERROR: LIKE or GLOB pattern too complex: SQLITE_ERROR`) by replacing `notes LIKE ?` in `email-worker.js` `Message-ID` dedupe with `instr(COALESCE(notes, ''), ?) > 0`. Verified with `npm test` (`30/30`), `verify-import-parser.mjs` (`32/32`), clean `npm run build`, browser preview checks (`1920x1080`/`390x844`, `0` console errors), and live HTTP `200` checks (`/wayfinder/` and `/wayfinder/api/wayfinder/exchange-rate`).
- 2026-12-24: Outpost Tracker Non-Inventory Seller Hub Browse Fallback, Preview-First Migration, and Enriched `?channel=` Hardening deployed (`techtrek-outpost`, version `d046cf03-9bf4-4b98-81eb-ae9e96a038c0`, `144` routes, `42` tables, zero D1 migrations): added bounded read-only Browse API legacy fallback (`MAX_BROWSE_LEGACY_FALLBACK_PER_PULL = 5`, subrequest ceiling `42`, `res.body?.cancel?.()`, `resolveEbayPublicReadToken` first) in `fetchCanonicalInventorySnapshots()`, downgraded `listed_without_ebay_id` to `info` (`migrate_eligible: true`) when `ebay_listing_id` is present and only `ebay_offer_id` is missing, shipped preview-first `POST /api/items/:id/ebay/migrate` (`bulk_migrate_listing`, 100% REST, HMAC `preview_token`, `sync_audit` intent/outcome, `d1_only` Attention refresh) with `EditTabFinancials.jsx` and `AttentionView.jsx` UI, and hardened `GET /api/items/enriched?channel=` to return HTTP `400` on unknown values. Verified with `npm test` (`1,169/1,169` across `219` suites), clean `npm run build`, and live smoke checks (unauth `401`, authed `?channel=nonexistent_xyz` `400`, `?channel=all&limit=1` `200`).
- 2026-12-24: Outpost Tracker Recommendation #7 (API Versioning `/api/v1/*` and Webhooks Hardening / Event Ingestion) deployed (`techtrek-outpost`, version `c3539e79-995a-4b76-8aba-12b0ee2818c5`, `146` routes, `43` tables): applied additive Migration `0029` (`webhook_events`) remotely to `outpost-db` (pre-0029 bookmark `000001e8-00000000-0000514b-e94c77398ce2a1593bc2ab411da07aba`, post-0029 bookmark `000001e8-00000006-0000514b-c87b6d213792369af47fb97d399aaa4d`, `PRAGMA foreign_key_check` empty, `ebay_auto_sync = 1`, `30m`). Verified with `npm test` (`1,186/1,186` across `223` suites), clean `npm run build`, and live smoke checks (`/v1/version` `200`, `/version` `200` `legacy`, `/v2/items` `404` `UNSUPPORTED_API_VERSION`, unauth `/v1/webhooks/status` `401`, unsigned `POST /v1/ebay/webhook` `500` because `EBAY_WEBHOOK_SECRET` / `EBAY_NOTIFICATION_SECRET` is not yet set in production Worker secrets).
- 2026-12-24: Outpost Tracker Muse API parity, eBay Inventory API relist, Sync All + 30-minute cron pipeline, Attention rule fixes, orders/cases pagination, and route-table-generated `v1-api-reference.md` (`150` routes) deployed (`techtrek-outpost`, version `a89eb265-446c-4bf6-b5ff-253e9abc9638`): applied additive Migration `0030_sync_pipeline_freshness.sql` remotely to `outpost-db` (pre-0030 bookmark `00000252-00000008-0000514c-99b735cba777a107cb27bc3754d97a8c`, post-0030 bookmark `00000252-0000000e-0000514c-0574355bcb3569b091970714f9f06bdf`, `8` queries, `num_tables: 43`, `PRAGMA foreign_key_check` empty). Verified with `npm test` (`1,203/1,203` across `227` suites), clean `npm run build`, and live read-only `curl.exe -i` checks (`/outpost/api/v1/version` -> `200` `X-Outpost-Api-Version: 1`, `/outpost/api/version` -> `200` `X-Outpost-Api-Version: 1` + `X-Outpost-Api-Alias: legacy`). No live data mutations run.
- 2026-12-25: Outpost Tracker `SYNC-015` (Reconcile -> Push -> Convergence) deployed (`techtrek-outpost`, version `bc301590-78b3-4372-b9bf-a84ac130d80e`, superseding `73d78aec-aecf-4ef9-9bc3-7d9d96689742`, `1,248/1,248` tests across `234` suites, zero D1 migrations). Aligned `antigravity-agent-prompt-coach` skill (`C:/Users/jonke/.agents/skills/antigravity-agent-prompt-coach/SKILL.md`) and stale cross-project doc pointers across root, landing, finance, outpost, and wayfinder docs (zero source edits, zero D1 migrations, zero em dashes).
- 2026-12-25: Cross-project 4-doc parity pass completed (Wayfinder `22`-table alignment in `03_features.md`/`04_state.md`, Finance `02_arch.md` synced with `wrangler.jsonc`/`/api/sync/delta`/MUSE API v1/admin endpoints, root `02_arch.md` `2026-08-01` compatibility date and `03_features.md` Wayfinder `22`-table count, VineScout `v2.3.38` uncommitted working tree noted in `04_state.md`, VineHelper `v4.7.4` parity in gitignored `04_state.md`), plus `@antigravity-agent-prompt-coach` `SKILL.md` update and `Antigravity_IDE_Prompt_Coach.zip` rebuild (zero source edits, zero D1 migrations, zero em dashes).
