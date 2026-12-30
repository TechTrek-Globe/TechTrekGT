# Landing Hub - State Management and Caching Architecture

## 1. Overview of State Architecture

Landing Hub operates under a strictly bifurcated state architecture. The public frontend is completely stateless, requiring no local storage, IndexedDB, or client-side session state. In contrast, the Central API Gateway maintains transient edge cache state, stateless Single Sign-On (SSO) authentication verification, and targeted persistent OAuth storage.

## 2. Stateless Authentication and Session Verification

The gateway implements stateless authentication verification in [landing/src/gateway/guard.js](file:///e:/TechTrekGT/landing/src/gateway/guard.js) and [landing/src/gateway/auth.js](file:///e:/TechTrekGT/landing/src/gateway/auth.js):

- Shared SSO Token Extraction: Incoming requests carry the auth_token cookie issued by the platform auth endpoints. The helper getTokenFromRequest and getAllTokensFromRequest inspect both Cookie headers and Authorization: Bearer fallback headers.
- Cryptographic Verification: Tokens are verified using WebCrypto HMAC-SHA256 against JWT_SECRET configured in the Worker environment.
- Zero Database Overhead: Authentication validation in the gateway does not query the D1 database on standard requests. It relies entirely on the cryptographically signed JWT payload containing opaque identity claims (`{ userId, exp, tv }`; zero PII, with `requireGatewayAuth` validating `payload.userId`).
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
  - Columns: id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes, ebay_user_id, ebay_username, connected_at, last_refreshed_at.
  - Encryption at Rest: Sensitive tokens are encrypted using AES-GCM via [landing/src/gateway/tokenCrypto.js](file:///e:/TechTrekGT/landing/src/gateway/tokenCrypto.js) before storage, strictly requiring `TOKEN_ENCRYPTION_KEY` (no `JWT_SECRET` fallback; missing binding fails closed).
  - Lifecycle Updates: Tokens are upserted upon successful OAuth callback execution and deleted upon user-initiated disconnect or RFC 7009 revocation.

## 5. Edge Static Asset Caching

Static frontend assets (HTML, CSS, images, SVGs, web manifest) are managed by Cloudflare Workers Assets:

- Content Delivery: The ASSETS binding in [landing/wrangler.jsonc](file:///e:/TechTrekGT/landing/wrangler.jsonc) serves static files directly from the edge cache nearest to the requesting user (`directory: "./"`).
- Static Asset Exclusion (`.assetsignore`, 2026-12-29): Deployed `techtrek-landing` Version ID `66a2ec79-2dd3-46dc-a003-35edb3d29f2c`. [.assetsignore](file:///e:/TechTrekGT/landing/.assetsignore) excludes internal directories and config (`src/`, `tests/`, `docs/`, `scripts/`, `node_modules/`, `.wrangler/`, `.git/`, `.clinerules/`, `.agents/`, `package.json`, `package-lock.json`, `wrangler.jsonc`, `wrangler.toml`, `jsconfig.json`, `README.md`, `.dev.vars*`, `.env*`, `.gitignore`, `.assetsignore`) so only public web assets (`index.html`, `style.css`, `favicon.svg`, `manifest.webmanifest`, `public/`) are published.
- Cache Invalidation: Cloudflare automatically computes asset manifest hashes during deployment (wrangler deploy), guaranteeing that updated stylesheets and markup are immediately propagated while preserving long-term edge caching for unchanged assets.
- Clean Separation: Because run_worker_first is enabled, the worker intercepts /api/* requests before static asset evaluation, ensuring zero interference between dynamic API responses and cached static assets.

## 6. eBay OAuth Scope Expansion (Trading API Phase 2B)

- `landing/src/gateway/ebayOAuth.js` `EBAY_ACG_SCOPES` (lines 18-27) now requests `https://api.ebay.com/oauth/api_scope/sell.inventory` in place of `https://api.ebay.com/oauth/api_scope/sell.inventory.readonly`. The write scope is a superset of the readonly scope, so the consent URL avoids requesting both variants (which eBay can reject with `invalid_scope`).
- Unchanged scopes: `api_scope`, `sell.finances`, `sell.fulfillment.readonly`, `sell.marketing.readonly`, `sell.analytics.readonly`, `sell.account.readonly`. No `sell.marketing` or `sell.account` write scopes were added.
- The start handler still uses `scope: env.EBAY_SCOPES || EBAY_ACG_SCOPES` with `prompt: 'consent'`. No `EBAY_SCOPES` var is declared in `landing/wrangler.jsonc` and no `EBAY_SCOPES` entry exists in `.dev.vars.example`; the owner should run `wrangler secret list` in `landing/` to confirm no stale `EBAY_SCOPES` secret shadows the code constant in production.
- PKCE/state handling, callback token encryption/storage, disconnect revocation, and `prompt: 'consent'` are unchanged. Existing tokens keep their original scopes until the owner reconnects; Outpost `GET /api/ebay/oauth-status` gates listing writes on the new `has_sell_inventory_write` flag.
- Binding alignment: `landing/wrangler.jsonc` now binds `DB` to `outpost-db` instead of `personal-budget-db`. Without this, `/api/ebay/oauth/callback` stored the re-consented token (with `sell.inventory`) in `personal-budget-db` while Outpost `GET /api/ebay/oauth-status` kept reading the stale 7-scope row in `outpost-db`, and `DELETE /api/ebay/oauth/disconnect` deleted only the landing copy. Enforced by `outpost/tests/ebay-phase2b-scope-guard.test.js` ("Landing gateway D1 binding alignment").

## 7. eBay Identity Scope and `ebay_user_id` Population

- `landing/src/gateway/ebayOAuth.js` `EBAY_ACG_SCOPES` (lines 18-27) now requests an 8th scope, `https://api.ebay.com/oauth/api_scope/commerce.identity.readonly`, alongside the existing seven (`api_scope`, `sell.finances`, `sell.fulfillment.readonly`, `sell.inventory`, `sell.marketing.readonly`, `sell.analytics.readonly`, `sell.account.readonly`). The existing seven scopes, PKCE/state handling, token encryption, `prompt: 'consent'`, and the `outpost-db` DB binding are unchanged.
- Callback identity population: `GET https://apiz.ebay.com/commerce/identity/v1/user/` is called with the fresh access token right after the code exchange. `ebay_user_id` is written as `idData.userId || null` (immutable eBay userId, never concatenated with the handle) and `ebay_username` is written as `idData.username || null` (readable seller handle). Before the identity scope was requested, the identity call returned HTTP 403 and both columns stored NULL. The lookup stays non-fatal: a failure never blocks the token upsert, and `ebayUserId ?? null` plus `ebayUsername ?? null` are bound as the 8th and 9th positional parameters of the existing `INSERT ... ON CONFLICT(user_id) DO UPDATE`, which now updates `ebay_user_id = excluded.ebay_user_id` and `ebay_username = excluded.ebay_username`.
- Column state: `ebay_username TEXT` comes from additive migration `outpost/migrations/0021_ebay_oauth_username.sql` (mirrored in `outpost/auction-schema.sql`, confirmed applied remotely on `outpost-db` per `outpost/docs/04_state.md`).
- GDPR `MARKETPLACE_ACCOUNT_DELETION` alignment: `landing/src/gateway/ebayWebhook.js` collects `userId`, `UserId`, `user.userId`, `notification.data.userId`, `username`, `Username`, `user.username`, and `notification.data.username`, trims and deduplicates them, then deletes matching `ebay_oauth_tokens` rows with one positional `WHERE ebay_user_id IN (?, ...) OR ebay_username IN (?, ...)` statement (the identifier list bound twice). The deletion match therefore covers both stored identity columns.
- Outpost side: `outpost/functions/api/ebay/oauth-status.js` selects `ebay_user_id, ebay_username` and returns `ebay_username: row.ebay_username || null` beside the unchanged `ebay_user_id`. `outpost/src/components/EbayConnectBanner.jsx` renders `ebay_username` as the primary `eBay Account` value with `ebay_user_id` as muted slate-400 subtext, falls back to whichever value is present, and finally to `Connected` when both are null; the cell and InfoCell wrapper use `min-w-0 break-words` so long handles wrap rather than overflow the card. `outpost/functions/api/ebay/webhook.js` still matches `userId` only and remains a reported follow-up rather than an edit in this turn.
- Regression guard: `outpost/tests/ebay-phase2b-scope-guard.test.js` ("Landing gateway eBay identity scope alignment" and "Outpost eBay username display alignment") asserts the 8-scope list contains `commerce.identity.readonly`, that `ebay_username` is extracted and persisted beside `ebay_user_id`, that the deletion branch matches both columns with positional binds, and that `GET /api/ebay/oauth-status` returns `ebay_username` alongside `ebay_user_id`.
- Existing tokens keep NULL `ebay_user_id` and `ebay_username` until the owner runs one reconnect. Post-deploy verification is a single reconnect followed by a read-only `ebay_oauth_tokens` check confirming both columns are non-null.

## 8. Tranche 1: Marketplace Insights Shutdown and OAuth Gateway Hardening (2026-12-29)

- Decision recorded in [ADR-0001](file:///e:/TechTrekGT/landing/docs/adr/0001-ebay-insights-shutdown-and-oauth-scope-expansion.md); plan retired and deleted after Tranche 2 completion.
- `/api/ebay/comps` retired fail-closed: `GET` and `POST` enforce `requireGatewayAuth` (401 unauthenticated) then return HTTP `410 Gone` (`code: "COMPS_ENDPOINT_RETIRED"`, `marketplace_insights: "blocked_unapproved_prod"`, `scraping: "disabled"`) with zero outbound fetch calls, zero KV/D1 reads, and one structured warning log. `insightsUrl`, `relaxQuery()`, `fetchEbaySoldHtmlScrape()`, and `fetchEbaySoldComps()` are deleted from `src/gateway/ebay.js`.
- `getEbayEndpoints(env)` now exports `apizBase` and `identityUrl` (`https://apiz.sandbox.ebay.com` in Sandbox, `https://apiz.ebay.com` in Production). `src/gateway/ebayOAuth.js` routes identity lookups through `getEbayEndpoints(env).identityUrl` and enforces `AbortSignal.timeout(15000)` on refresh, exchange, identity, and revoke fetches; `fetchFreshEbayToken()` also enforces `AbortSignal.timeout(15000)`.
- `GATEWAY_KV` CSRF state hardening: `onRequestGetStart` fails closed with HTTP `500` if `GATEWAY_KV` is unbound and stores `oauth_state_*` with 600s TTL; `onRequestGetCallback` deletes unused `oauth_state_*` keys on `?error=` responses with zero D1 writes/deletes.
- Missing or non-string `tokenData.scope` originally stored `""` in Tranche 1, which caused a scope-wipe regression on the 2026-12-29 grant (`last_refreshed_at: 2026-12-29 17:38:06`, `scopes: ""`). Superseded by Section 10 below.
- `EBAY_ACG_SCOPES` expanded in Tranche 2 (below). `wrangler secret list` confirmed no `EBAY_SCOPES` secret exists in `techtrek-landing`.
- Unit and static guard tests added in `tests/ebay-insights-shutdown.test.js` and wired to `npm test` (`node --test tests/*.test.js`).

## 9. Tranche 2: eBay OAuth 18-Scope Expansion (2026-12-29)

- Deployed `techtrek-landing` Version ID: `02036480-e8d3-4490-b2f5-3cd08b934d27` (prior Tranche 2 deploy `da949c8a-d876-4b95-9d62-f54be609771a`; `.assetsignore` deploy `66a2ec79-2dd3-46dc-a003-35edb3d29f2c`).
- Fulfillment write swap: replaced `sell.fulfillment.readonly` with `sell.fulfillment` so Phase 2 tracking upload (`createShippingFulfillment`) works without a second re-consent.
- `src/gateway/ebayOAuth.js` `EBAY_ACG_SCOPES` now requests exactly 18 unique portal-verified Production URIs (no `EBAY_SCOPES` secret override):
  - `https://api.ebay.com/oauth/api_scope`
  - `https://api.ebay.com/oauth/api_scope/sell.finances`
  - `https://api.ebay.com/oauth/api_scope/sell.fulfillment`
  - `https://api.ebay.com/oauth/api_scope/sell.inventory`
  - `https://api.ebay.com/oauth/api_scope/sell.account.readonly`
  - `https://api.ebay.com/oauth/api_scope/commerce.identity.readonly`
  - `https://api.ebay.com/oauth/api_scope/sell.analytics.readonly`
  - `https://api.ebay.com/oauth/api_scope/sell.marketing`
  - `https://api.ebay.com/oauth/api_scope/sell.offer`
  - `https://api.ebay.com/oauth/api_scope/commerce.shipping`
  - `https://api.ebay.com/oauth/api_scope/commerce.notification.subscription`
  - `https://api.ebay.com/oauth/api_scope/sell.listing`
  - `https://api.ebay.com/oauth/api_scope/sell.return`
  - `https://api.ebay.com/oauth/api_scope/sell.cancellation`
  - `https://api.ebay.com/oauth/api_scope/sell.inquiry`
  - `https://api.ebay.com/oauth/api_scope/sell.payment.dispute`
  - `https://api.ebay.com/oauth/api_scope/commerce.catalog.readonly`
  - `https://api.ebay.com/oauth/api_scope/sell.inventory.mapping`
- Excluded variants: `sell.fulfillment.readonly`, `sell.dispute`, `sell.marketing.readonly`, `buy.marketplace.insights`, `sell.marketplace.insights.readonly`, and `sell.marketplace.insights`.
- `tests/ebay-insights-shutdown.test.js` updated to assert exact 18 unique URIs including `sell.fulfillment`, `sell.marketing`, and `sell.payment.dispute` while excluding `sell.fulfillment.readonly`, `sell.dispute`, `sell.marketing.readonly`, and Marketplace Insights variants.
- Plan file `docs/_plans/landing-ebay-insights-block-and-oauth-scopes.md` deleted after migrating decisions to [ADR-0001](file:///e:/TechTrekGT/landing/docs/adr/0001-ebay-insights-shutdown-and-oauth-scope-expansion.md) and [03_features.md](file:///e:/TechTrekGT/landing/docs/03_features.md).
- Outpost follow-up: `outpost/tests/ebay-phase2b-scope-guard.test.js` must be updated from 8 scopes to these 18 verified scopes (including `sell.fulfillment`) before flipping `EBAY_RECONSENT_READY=true` in Outpost.

## 10. OAuth Callback Scope-Wipe Regression Fix (2026-12-29)

- Deployed `techtrek-landing` Version ID: `2047f850-80bb-4cd5-b879-ea06db3e51a5` (prior Tranche 2 fulfillment swap `02036480-e8d3-4490-b2f5-3cd08b934d27`).
- Root cause confirmed read-only against remote `outpost-db.ebay_oauth_tokens` (metadata columns only): `user_id: usr-1785511589441-3fvgv`, `ebay_user_id: VsciTLHxRwm`, `ebay_username: tt_globetrotter`, `last_refreshed_at: 2026-12-29 17:38:06`, `scopes: ""`. Tranche 1 changed missing `tokenData.scope` to store `""`, and eBay omits `scope` from Authorization Code Grant `oauth2/token` responses (RFC 6749 section 5.1).
- `onRequestGetStart` now computes `requestedScopes = (env.EBAY_SCOPES || EBAY_ACG_SCOPES).trim() || EBAY_ACG_SCOPES`, stores `JSON.stringify({ userId, requestedScopes })` in `GATEWAY_KV` (`expirationTtl: 600`), and passes `requestedScopes` in the authorize URL.
- `onRequestGetCallback` persists non-empty `tokenData.scope.trim()` (`ebay_response`), else non-empty `stateData.requestedScopes.trim()` (`kv_state_requested`), else `(env.EBAY_SCOPES || EBAY_ACG_SCOPES).trim()` (`default_acg_scopes`), logging structured JSON with `scope_source` and `scope_count` (never logging tokens, auth code, cookies, state, or secrets).
- `getEbayUserToken` refresh UPDATE touches only `access_token`, `access_token_exp`, and `last_refreshed_at`, so populated `scopes` values are never overwritten.
- Recorded in [agent-failures.md](file:///e:/TechTrekGT/landing/docs/agent-failures.md) and amended in [ADR-0001](file:///e:/TechTrekGT/landing/docs/adr/0001-ebay-insights-shutdown-and-oauth-scope-expansion.md).
- Pending owner action after deploy: one re-consent pass (Approve only, since Cancel already passed) restores all 18 scopes cleanly in `outpost-db.ebay_oauth_tokens`.

## 11. RFC 9116 `/.well-known/security.txt` (2026-12-30)

- Deployed `techtrek-landing` Version ID: `c33d2858-aa23-4b53-9db7-9fbc2ef4047c` (prior deploy `2047f850-80bb-4cd5-b879-ea06db3e51a5`).
- Stateless Worker route in [landing/src/worker.js](file:///e:/TechTrekGT/landing/src/worker.js) serves `GET` and `HEAD /.well-known/security.txt` before `env.ASSETS.fetch(request)` with HTTP `200`, `Content-Type: text/plain; charset=utf-8`, `Cache-Control: public, max-age=86400`, and `X-Content-Type-Options: nosniff`.
- Body matches Finance OS RFC 9116 fields (`Contact: mailto:security@techtrekgt.com`, `Expires: 2027-12-31T23:59:59.000Z`, `Preferred-Languages: en`, `Canonical: https://techtrekgt.com/.well-known/security.txt`). Zero D1, KV, or API Gateway route changes.
- Unit tests added in [landing/tests/security-txt.test.js](file:///e:/TechTrekGT/landing/tests/security-txt.test.js) and verified passing (`17/17` total tests in `npm test`).
- Live verification: `Invoke-WebRequest -Uri "https://techtrekgt.com/.well-known/security.txt" -UseBasicParsing` returned HTTP `200` with `text/plain; charset=utf-8` and the exact RFC 9116 body.
