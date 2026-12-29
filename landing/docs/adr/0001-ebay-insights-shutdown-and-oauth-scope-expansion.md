# ADR-0001: Retire Gateway Marketplace Insights & HTML Scraping and Expand Production eBay OAuth Scopes

- **Date**: 2026-12-29
- **Status**: Accepted (Tranche 1, Tranche 2, and callback scope-wipe fix implemented and deployed 2026-12-29; `techtrek-landing` @ `2047f850-80bb-4cd5-b879-ea06db3e51a5`)
- **App**: TechTrekGT Landing Hub (`e:/TechTrekGT/landing`, Worker `techtrek-landing`)
- **Related Plan**: Retired and deleted after capture in this ADR and [03_features.md](file:///e:/TechTrekGT/landing/docs/03_features.md) (`docs/_plans/landing-ebay-insights-block-and-oauth-scopes.md`)
- **Related Outpost ADR**: [0001-ebay-oauth-reconsent-and-marketplace-insights-guardrail.md](file:///e:/techtrekgt/outpost/docs/adr/0001-ebay-oauth-reconsent-and-marketplace-insights-guardrail.md)

## Context

1. On 2026-12-28, eBay's limited-access notice confirmed TechTrekGT Production is **not approved** for Marketplace Insights. Calling Marketplace Insights endpoints in Production risks developer account suspension.
2. `landing/src/gateway/ebay.js` previously exposed `GET` and `POST /api/ebay/comps` backed by `insightsUrl` and an HTML scraping fallback (`fetchEbaySoldHtmlScrape`) hitting `www.ebay.com/sch/i.html`. Read-only audit confirmed zero active callers across Landing static pages, Outpost (`fetchLiveComps` already moved to native `POST /outpost/api/comps/refresh`), and sibling apps.
3. `landing/src/gateway/ebayOAuth.js` hardcoded `https://apiz.ebay.com/commerce/identity/v1/user/` even in Sandbox mode, lacked `AbortSignal.timeout(15000)` on outbound fetches, skipped KV state storage silently when `GATEWAY_KV` was missing, and left cancelled `oauth_state_*` keys in KV until TTL expiry. (Tranche 1 briefly changed missing `tokenData.scope` to persist `""`, which wiped `ebay_oauth_tokens.scopes` on the 2026-12-29 grant because eBay omits `scope` on Authorization Code Grant `oauth2/token` responses per RFC 6749 section 5.1; amended below.)
4. TechTrekGT Production added new eBay scopes on 2026-12-28, but exact full Developer Portal URIs (especially `sell.dispute` vs `sell.payment.dispute` and `sell.marketing` vs `sell.marketing.readonly`) are not yet owner-confirmed.

## Decision

### Tranche 1 (Implemented 2026-12-29)

1. **Retire `/api/ebay/comps` fail-closed**: Keep `GET` and `POST /api/ebay/comps` matched in `src/worker.js` and enforce `requireGatewayAuth` first, then return HTTP `410 Gone` (`code: "COMPS_ENDPOINT_RETIRED"`, `marketplace_insights: "blocked_unapproved_prod"`, `scraping: "disabled"`) with zero outbound `fetch()` calls, zero KV/D1 reads, and one structured JSON warning log (no query text, PII, or tokens).
2. **Structurally delete prohibited code**: Remove `insightsUrl`, `relaxQuery()`, `fetchEbaySoldHtmlScrape()`, and `fetchEbaySoldComps()` from `src/gateway/ebay.js`. Preserve shared exports (`isEbaySandbox`, `getEbayEndpoints`, `getCachedEbayToken`), keeping `EBAY_SCOPE` strictly `https://api.ebay.com/oauth/api_scope`.
3. **Environment-aware identity host & timeouts**: Add `apizBase` and `identityUrl` to `getEbayEndpoints(env)` (`https://apiz.sandbox.ebay.com` in Sandbox, `https://apiz.ebay.com` in Production). Route the identity lookup in `src/gateway/ebayOAuth.js` through `getEbayEndpoints(env).identityUrl`. Add `signal: AbortSignal.timeout(15000)` to `fetchFreshEbayToken()` and all 4 OAuth fetches (refresh, exchange, identity, revoke).
4. **OAuth start/callback safety**: Fail closed with HTTP `500` in `onRequestGetStart` when `GATEWAY_KV` is unbound; delete unused `oauth_state_*` KV keys on `?error=` callbacks with zero D1 writes/deletes. **Scope-storage amendment (2026-12-29)**: Tranche 1 originally stored `""` when `tokenData.scope` was absent/non-string; read-only D1 confirmed the 2026-12-29 grant (`last_refreshed_at: 2026-12-29 17:38:06`) stored `scopes: ""` because eBay omits `scope` from ACG token responses (RFC 6749 section 5.1). `onRequestGetStart` now stores `{ userId, requestedScopes }` in `GATEWAY_KV` (`expirationTtl: 600`) and passes that exact `requestedScopes` in the authorize URL; `onRequestGetCallback` prefers non-empty `tokenData.scope.trim()`, falls back to non-empty `stateData.requestedScopes.trim()`, and finally falls back to `(env.EBAY_SCOPES || EBAY_ACG_SCOPES).trim()`, logging structured JSON with `scope_source` (`ebay_response` | `kv_state_requested` | `default_acg_scopes`) and `scope_count` (zero tokens/secrets/state/code logged). `getEbayUserToken` refresh updates only `access_token`, `access_token_exp`, and `last_refreshed_at`, never clearing `scopes`.
5. **Keep `EBAY_ACG_SCOPES` unchanged at 8 scopes**: Do not alter requested scopes until Tranche 2 portal URI verification is complete. Note `wrangler secret list` confirmed no stale `EBAY_SCOPES` secret exists in `techtrek-landing`.

### Tranche 2 (Implemented and Deployed 2026-12-29, Version `da949c8a-d876-4b95-9d62-f54be609771a`)

1. **Expand `EBAY_ACG_SCOPES` to exact 18 portal-verified Production URIs** in `src/gateway/ebayOAuth.js`:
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
2. **Dispute URI fix**: Portal verification confirmed `sell.payment.dispute` (not `sell.dispute`) is the valid Production dispute scope URI.
3. **`sell.marketing` decision**: Replaced `sell.marketing.readonly` with its superset `sell.marketing` to avoid requesting both readonly and write variants together (matching Phase 2B `sell.inventory` precedent).
4. **Fulfillment write swap (2026-12-29, Version `02036480-e8d3-4490-b2f5-3cd08b934d27`)**: Replaced `sell.fulfillment.readonly` with `sell.fulfillment` so Phase 2 tracking upload (`createShippingFulfillment`) has fulfillment write permission without a second re-consent. Still 18 unique URIs; do not request both variants together.
5. **Excluded variants**: `sell.fulfillment.readonly`, `sell.dispute`, `sell.marketing.readonly`, `buy.marketplace.insights`, `sell.marketplace.insights.readonly`, and `sell.marketplace.insights` are strictly excluded from `EBAY_ACG_SCOPES` and enforced by unit tests and static scans.
6. **Plan retirement**: `docs/_plans/landing-ebay-insights-block-and-oauth-scopes.md` deleted after recording these decisions in ADR-0001 and `docs/03_features.md`.
7. **Follow-ups**: Update `outpost/tests/ebay-phase2b-scope-guard.test.js` (previously asserted `scopes.length === 8`) in Outpost, then flip `EBAY_RECONSENT_READY=true` in Outpost after read-only live checks pass.

## Rejected Alternatives

- **Hiding `/api/ebay/comps` only in UI**: rejected because the Worker endpoint remained callable and could trigger prohibited Production calls or HTML scraping.
- **Returning Browse-only active comps on `/api/ebay/comps`**: rejected because Outpost already calls native `/outpost/api/comps/refresh` and no other caller exists.
- **Expanding `EBAY_ACG_SCOPES` before portal URI confirmation**: rejected to prevent `invalid_scope` consent regressions in Production.
- **Rolling back to a pre-Tranche-1 Worker version after shutdown**: rejected for Production compliance; any future Tranche 2 scope issue must roll forward by reverting only `EBAY_ACG_SCOPES`.

## Consequences

- Zero Production Marketplace Insights or eBay search HTML scraping calls are possible from `techtrek-landing`.
- Zero D1 schema changes; existing `outpost-db.ebay_oauth_tokens` rows remain untouched.
- `landing/package.json` now runs `node --test tests/*.test.js` for automated verification.
- Cross-project test `outpost/tests/ebay-phase2b-scope-guard.test.js` must be updated in an Outpost follow-up turn to expect the 18 verified scopes (including `sell.payment.dispute` and `sell.marketing`) instead of 8.
- Deployed Worker `techtrek-landing` Version ID: `2047f850-80bb-4cd5-b879-ea06db3e51a5` (callback scope-wipe fix; prior fulfillment swap `02036480-e8d3-4490-b2f5-3cd08b934d27`; no `EBAY_SCOPES` secret override exists).
