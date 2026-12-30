# Landing Hub - Platform Features and Gateway Capabilities

## 1. Central API Gateway Integration Services

The Central API Gateway layer within Landing Hub encapsulates critical external third-party integrations, eliminating duplicate credential storage and redundant network fetches across sub-applications.

### 1.1 Retired eBay Comps Endpoint (`/api/ebay/comps`)

The legacy comps engine in [landing/src/gateway/ebay.js](file:///e:/TechTrekGT/landing/src/gateway/ebay.js) has been retired (Tranche 1, 2026-12-29; see [ADR-0001](file:///e:/TechTrekGT/landing/docs/adr/0001-ebay-insights-shutdown-and-oauth-scope-expansion.md)):

- Structural Shutdown: Production Marketplace Insights (`insightsUrl`) and sold HTML scraping (`fetchEbaySoldHtmlScrape`, `fetchEbaySoldComps`, `relaxQuery`) are permanently deleted. Zero outbound calls to Marketplace Insights or eBay search HTML are possible.
- Fail-Closed Response: `GET` and `POST /api/ebay/comps` enforce `requireGatewayAuth` (returning HTTP `401` when unauthenticated), emit one structured JSON warning log (no query text, PII, or tokens), and return HTTP `410 Gone` (`code: "COMPS_ENDPOINT_RETIRED"`, `marketplace_insights: "blocked_unapproved_prod"`, `scraping: "disabled"`) with zero KV/D1 reads.
- Shared Exports Preserved: `isEbaySandbox(env)`, `getEbayEndpoints(env)` (now returning `apizBase` and `identityUrl` for Sandbox/Production routing), and `getCachedEbayToken(env)` (using `api_scope` only and `AbortSignal.timeout(15000)`) remain exported for sibling gateway handlers.
- Active Comps Ownership: Outpost fetches active comps natively via `POST /outpost/api/comps/refresh`.

### 1.2 eBay OAuth Authorization Code Grant (ACG) Lifecycle

The gateway manages the full user OAuth lifecycle in [landing/src/gateway/ebayOAuth.js](file:///e:/TechTrekGT/landing/src/gateway/ebayOAuth.js) for authenticated seller operations:

- Authorization Initiation: The `/api/ebay/oauth/start` endpoint fails closed with HTTP `500` if `GATEWAY_KV` is unbound, stores single-use CSRF state (`oauth_state_*`, 600s TTL) containing `{ userId, requestedScopes }` in `GATEWAY_KV`, and redirects to eBay consent with that same `requestedScopes` string (the 18 portal-verified Production `EBAY_ACG_SCOPES`, Tranche 2 + fulfillment write swap + callback scope-wipe fix, 2026-12-29, `techtrek-landing` Version `2047f850-80bb-4cd5-b879-ea06db3e51a5`; see [ADR-0001](file:///e:/TechTrekGT/landing/docs/adr/0001-ebay-insights-shutdown-and-oauth-scope-expansion.md)):
  - `api_scope`, `sell.finances`, `sell.fulfillment` (replaces `sell.fulfillment.readonly` so `createShippingFulfillment` tracking upload works without a second re-consent), `sell.inventory`, `sell.account.readonly`, `commerce.identity.readonly`, `sell.analytics.readonly`, `sell.marketing` (replaces `sell.marketing.readonly`), `sell.offer`, `commerce.shipping`, `commerce.notification.subscription`, `sell.listing`, `sell.return`, `sell.cancellation`, `sell.inquiry`, `sell.payment.dispute` (replaces unverified `sell.dispute`), `commerce.catalog.readonly`, `sell.inventory.mapping`.
  - Excluded: `sell.fulfillment.readonly`, `sell.dispute`, `sell.marketing.readonly`, `buy.marketplace.insights`, `sell.marketplace.insights.readonly`, and `sell.marketplace.insights`.
- Redirect Handling: The `/api/ebay/oauth/callback` endpoint deletes unused `oauth_state_*` state on `?error=` responses with zero D1 writes/deletes, validates and consumes state on success, exchanges the authorization code, resolves user identity via `getEbayEndpoints(env).identityUrl` (Sandbox-safe `apiz.sandbox.ebay.com` vs Production `apiz.ebay.com`), enforces `AbortSignal.timeout(15000)` on all outbound fetches, resolves persisted `scopes` in order: non-empty `tokenData.scope.trim()` (`scope_source: "ebay_response"`), non-empty `stateData.requestedScopes.trim()` (`scope_source: "kv_state_requested"`, expected for eBay ACG per RFC 6749 section 5.1), or `(env.EBAY_SCOPES || EBAY_ACG_SCOPES).trim()` (`scope_source: "default_acg_scopes"`), emits a structured JSON info/warn log with `scope_source` and `scope_count` (zero tokens/codes/state/secrets), and persists AES-GCM encrypted tokens in `outpost-db.ebay_oauth_tokens`. `getEbayUserToken` refreshes never modify the `scopes` column.
- Status Telemetry: The `/api/ebay/oauth/status` endpoint checks token validity and expiration without revealing secret values to the browser.
- RFC 7009 Token Revocation: The `/api/ebay/oauth/disconnect` endpoint executes token revocation at eBay (`identity/v1/oauth2/token/revoke`, `AbortSignal.timeout(15000)`) before purging credential records from D1, ensuring complete session termination.

### 1.3 eBay Webhook Verification and Notification Engine

The gateway hosts the central webhook receiver in [landing/src/gateway/ebayWebhook.js](file:///e:/TechTrekGT/landing/src/gateway/ebayWebhook.js) for eBay marketplace notifications:

- Challenge Verification: Responds to eBay GET verification handshakes by computing SHA-256 HMAC hashes over the challengeCode, endpoint URL, and verification token.
- Event Ingestion: Receives POST marketplace account deletion, item sold, or policy change events, logging signatures and routing alerts to relevant internal tables.

### 1.4 eBay Finances and Listings API Proxies

The gateway coordinates authenticated seller analytics and financial accounting:

- Finances Proxy: Routes requests to /api/ebay/finances via [landing/src/gateway/ebayFinances.js](file:///e:/TechTrekGT/landing/src/gateway/ebayFinances.js), fetching transaction-level gross earnings, marketplace withholdings, and processing fees.
- Listings Proxy: Routes requests to /api/ebay/listings via [landing/src/gateway/ebayListings.js](file:///e:/TechTrekGT/landing/src/gateway/ebayListings.js), retrieving seller listing summaries and inventory counts.

### 1.5 Amazon Product Detail Scraper Cascade

The Amazon fetch service in [landing/src/gateway/amazon.js](file:///e:/TechTrekGT/landing/src/gateway/amazon.js) extracts structured product metadata from ASINs and URLs:

- Multi-Tier Extraction Cascade: Employs a prioritized waterfall strategy. Tier 1 executes via an external scraping proxy using SCRAPER_API_KEY. If the primary proxy encounters throttling or captcha blocks, Tier 2 executes direct worker fetches with rotated User-Agent headers.
- HTML Normalization: Uses regex-based extractors to extract item titles, primary high-resolution image URLs, list prices, category breadcrumbs, and availability status.
- Client Sanitization: Returns sanitized JSON with fallback placeholders, protecting downstream inventory intake forms from malformed payloads.

## 2. Landing Hub Portal Features

The public interface of Landing Hub serves as the primary navigation cockpit for the entire TechTrekGT domain.

### 2.1 Dynamic Destination Cards

The main cards grid presents all satellite applications in a responsive visual hierarchy:

- TechTrek Finance: Personal budget operating system card with quick badges for Budget Tracking, Dashboards, and Goals.
- TechTrek Outpost: Resale operations tracker card with badges for Inventory Intake, eBay Sync, and Profit Tracking.
- Vine Scout: Amazon Vine catalog and tax intelligence card with badges for ETV Tracking, Tier Progress, and Item Analytics.
- Wayfinder: Winter travel companion card highlighting Christmas markets, dual-verified POIs, and logistics.
- BigWorm: Secure remote desktop portal card emphasizing encrypted terminal and workstation access.
- Sprig Bourbon: Sommelier curation card highlighting unicorn tracking, value scores, and proof discovery.

### 2.2 Aesthetic Visual Architecture

- Hero Header: Implements a panoramic visual header with dark gradient overlays, system brand pill badges, and active operational status badges.
- Glassmorphic Cards: Each destination card incorporates custom border glows tailored to its application brand colors (blue for Finance, amber for Outpost, emerald for VineScout, cyan for BigWorm, and warm brass for Bourbon).
- Performance Optimization: High-priority hero image loading using fetchpriority="high", responsive image scaling, and lazy loading for off-screen logos and icons.

### 2.3 RFC 9116 Security Disclosure (`/.well-known/security.txt`)

- Worker Route: `GET` and `HEAD /.well-known/security.txt` handled directly in [landing/src/worker.js](file:///e:/TechTrekGT/landing/src/worker.js) before the `ASSETS` fallback (deployed `techtrek-landing` Version ID `c33d2858-aa23-4b53-9db7-9fbc2ef4047c`, 2026-12-30).
- Response: HTTP `200`, `Content-Type: text/plain; charset=utf-8`, `Cache-Control: public, max-age=86400`, `X-Content-Type-Options: nosniff`, with exact RFC 9116 fields (`Contact`, `Expires`, `Preferred-Languages`, `Canonical`).
- Tests: Covered by [landing/tests/security-txt.test.js](file:///e:/TechTrekGT/landing/tests/security-txt.test.js) (included in `npm test`).
