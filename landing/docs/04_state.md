# Landing Hub - State Management and Caching Architecture

## 1. Overview of State Architecture

Landing Hub operates under a strictly bifurcated state architecture. The public frontend is completely stateless, requiring no local storage, IndexedDB, or client-side session state. In contrast, the Central API Gateway maintains transient edge cache state, stateless Single Sign-On (SSO) authentication verification, and targeted persistent OAuth storage.

## 2. Stateless Authentication and Session Verification

The gateway implements stateless authentication verification in [landing/src/gateway/guard.js](file:///e:/TechTrekGT/landing/src/gateway/guard.js) and [landing/src/gateway/auth.js](file:///e:/TechTrekGT/landing/src/gateway/auth.js):

- Shared SSO Token Extraction: Incoming requests carry the auth_token cookie issued by the platform auth endpoints. The helper getTokenFromRequest and getAllTokensFromRequest inspect both Cookie headers and Authorization: Bearer fallback headers.
- Cryptographic Verification: Tokens are verified using WebCrypto HMAC-SHA256 against JWT_SECRET configured in the Worker environment.
- Zero Database Overhead: Authentication validation in the gateway does not query the D1 database on standard requests. It relies entirely on the cryptographically signed JWT payload containing userId, email, and user name.
- Protected Endpoints: All gateway integration routes (eBay comps, catalog, item, finances, listings, Amazon fetch) execute behind requireGatewayAuth, immediately returning HTTP 401 for missing or expired sessions.

## 3. Transient Caching Architecture (GATEWAY_KV)

The gateway leverages Cloudflare Workers KV via the GATEWAY_KV namespace binding declared in [landing/wrangler.jsonc](file:///e:/TechTrekGT/landing/wrangler.jsonc) for high-performance transient caching:

- eBay Client Credentials Token Cache:
  - Cache Key: ebay_access_token
  - TTL Duration: 6600 seconds (110 minutes), providing a safety buffer before eBay's standard 7200-second token expiration.
  - Access Engine: The getCachedEbayToken function in [landing/src/gateway/ebay.js](file:///e:/TechTrekGT/landing/src/gateway/ebay.js) inspects GATEWAY_KV before initiating upstream token requests.
  - Invalidation and Refresh: If the cached token is missing, expired, or corrupted, the worker requests a fresh token via fetchFreshEbayToken and updates GATEWAY_KV with explicit expirationTtl.
- Resilient In-Memory Fallback: If GATEWAY_KV is temporarily unavailable or running in a local development environment without KV provisioning, the gateway falls back gracefully to direct token fetches without throwing fatal runtime errors.

## 4. Persistent Database Storage (Cloudflare D1)

While the gateway is predominantly stateless, persistent eBay OAuth credentials require encrypted relational storage in the dedicated Outpost D1 database (`outpost-db`, ID `c41ad6c7-26f1-4ca8-9af8-82990ccb4566`) via the `DB` binding in `landing/wrangler.jsonc`. Outpost reads the same `ebay_oauth_tokens` row from its own `DB` binding, so OAuth start, callback upsert, status, refresh, disconnect, and webhook dispatch all converge on one database. Before Phase 2B the landing `DB` binding still pointed at `personal-budget-db`, which caused reconnects to write widened scopes to a different database than the one Outpost reads (disconnect appeared to do nothing and the reconnect notice never cleared).

- Table ebay_oauth_tokens:
  - Columns: user_id, ebay_user_id, access_token, refresh_token, token_expires_at, refresh_token_expires_at, created_at, updated_at.
  - Encryption at Rest: Sensitive tokens are encrypted using AES-GCM via [landing/src/gateway/tokenCrypto.js](file:///e:/TechTrekGT/landing/src/gateway/tokenCrypto.js) before storage, utilizing TOKEN_ENCRYPTION_KEY (with a fallback to JWT_SECRET and diagnostic warnings if the dedicated key is missing).
  - Lifecycle Updates: Tokens are upserted upon successful OAuth callback execution and deleted upon user-initiated disconnect or RFC 7009 revocation.

## 5. Edge Static Asset Caching

Static frontend assets (HTML, CSS, images, SVGs, web manifest) are managed by Cloudflare Workers Assets:

- Content Delivery: The ASSETS binding in [landing/wrangler.jsonc](file:///e:/TechTrekGT/landing/wrangler.jsonc) serves static files directly from the edge cache nearest to the requesting user.
- Cache Invalidation: Cloudflare automatically computes asset manifest hashes during deployment (wrangler deploy), guaranteeing that updated stylesheets and markup are immediately propagated while preserving long-term edge caching for unchanged assets.
- Clean Separation: Because run_worker_first is enabled, the worker intercepts /api/* requests before static asset evaluation, ensuring zero interference between dynamic API responses and cached static assets.

## 6. eBay OAuth Scope Expansion (Trading API Phase 2B)

- `landing/src/gateway/ebayOAuth.js` `EBAY_ACG_SCOPES` (lines 18-26) now requests `https://api.ebay.com/oauth/api_scope/sell.inventory` in place of `https://api.ebay.com/oauth/api_scope/sell.inventory.readonly`. The write scope is a superset of the readonly scope, so the consent URL avoids requesting both variants (which eBay can reject with `invalid_scope`).
- Unchanged scopes: `api_scope`, `sell.finances`, `sell.fulfillment.readonly`, `sell.marketing.readonly`, `sell.analytics.readonly`, `sell.account.readonly`. No `sell.marketing` or `sell.account` write scopes were added.
- The start handler still uses `scope: env.EBAY_SCOPES || EBAY_ACG_SCOPES` with `prompt: 'consent'`. No `EBAY_SCOPES` var is declared in `landing/wrangler.jsonc` and no `EBAY_SCOPES` entry exists in `.dev.vars.example`; the owner should run `wrangler secret list` in `landing/` to confirm no stale `EBAY_SCOPES` secret shadows the code constant in production.
- PKCE/state handling, callback token encryption/storage, disconnect revocation, and `prompt: 'consent'` are unchanged. Existing tokens keep their original scopes until the owner reconnects; Outpost `GET /api/ebay/oauth-status` gates listing writes on the new `has_sell_inventory_write` flag.
- Binding alignment: `landing/wrangler.jsonc` now binds `DB` to `outpost-db` instead of `personal-budget-db`. Without this, `/api/ebay/oauth/callback` stored the re-consented token (with `sell.inventory`) in `personal-budget-db` while Outpost `GET /api/ebay/oauth-status` kept reading the stale 7-scope row in `outpost-db`, and `DELETE /api/ebay/oauth/disconnect` deleted only the landing copy. Enforced by `outpost/tests/ebay-phase2b-scope-guard.test.js` ("Landing gateway D1 binding alignment").
