# ADR-0001: Cross-Worker eBay OAuth Scope Re-Consent, Production Marketplace Insights Hard Block, and Sandbox-Only Proof Flag

- **Date**: 2026-12-29
- **Status**: Accepted (Outpost side implemented; `landing` handoff tracked separately)
- **App**: TechTrekGT - Outpost Tracker (`e:/TechTrekGT/outpost`)

## Context

1. On 2026-12-28, the TechTrekGT Production eBay keyset added verified scopes (`sell.offer`, `commerce.shipping`, `sell.marketing`, `sell.analytics.readonly`, `commerce.notification.subscription`, `sell.listing`, `sell.return`, `sell.cancellation`, `sell.inquiry`, `sell.dispute`, `commerce.catalog.readonly`, `sell.inventory.mapping`). Exact portal URIs must be verified before enabling them in OAuth consent (in particular `sell.dispute` vs existing `sell.payment.dispute`).
2. On 2026-12-28, eBay's limited-access notice confirmed TechTrekGT Production is **NOT approved** for Marketplace Insights. Calling `buy.marketplace.insights` or `/buy/marketplace_insights/v1_beta/item_sales/search` in Production risks developer account suspension. Audit showed `outpost/functions/api/ebay/tokenHelper.js` (`probeMarketplaceInsightsCapability`) and `outpost/functions/api/comps/pricing.js` (`GET /api/comps/capabilities`) previously probed Production Marketplace Insights (returning HTTP 400 `invalid_scope`).
3. A separate TechTrekGT **Sandbox** keyset (created 2026-12-28) holds `buy.marketplace.insights` (client credentials) and `sell.marketplace.insights.readonly` (auth code) for isolated testing.
4. Read-only boundary audit confirmed `e:/TechTrekGT/landing` (`techtrek-landing`) owns `GET /api/ebay/oauth/start`, `GET /api/ebay/oauth/callback`, `DELETE /api/ebay/oauth/disconnect`, writes `ebay_oauth_tokens` in shared `outpost-db`, currently requests only 8 scopes in `EBAY_ACG_SCOPES`, and still contains a legacy `/api/ebay/comps` route referencing `buy.marketplace.insights` and HTML scraping.

## Decision

1. **Keep OAuth callback in `landing` for Phase 2.0**: Do not move `/api/ebay/oauth/*` into `techtrek-outpost` during Phase 2.0. Gate the Outpost "Update Permissions" CTA behind `isEbayReconsentReady` (server `env.EBAY_RECONSENT_READY`, default `false`) until the separate `landing` handoff deploys.
2. **Structural Multi-Layer Production Block on Marketplace Insights**:
   - Isolate all Marketplace Insights URLs and scopes inside `functions/utils/ebayInsightsGuard.js` (zero external imports).
   - Require positive allow-list in `evaluateSandboxInsightsGate(env)`: `EBAY_ENV === 'sandbox'`, `EBAY_MARKETPLACE_INSIGHTS_SANDBOX_ENABLED === 'true'`, dedicated `EBAY_SANDBOX_CLIENT_ID` matching `/-SBX-/i` and `EBAY_SANDBOX_CLIENT_SECRET`, and hardcoded `https://api.sandbox.ebay.com` pre-fetch hostname check.
   - Enforce `scripts/lint-outpost.mjs` rule forbidding Marketplace Insights URLs/scopes outside `functions/utils/ebayInsightsGuard.js`.
   - `GET /api/comps/capabilities` in Production returns 0 outbound fetch calls, never caches available Insights status, and reports honest asking-prices + own-sold-history availability.
3. **Sandbox-Only Proof Helper (No Production Route)**: Implement the Sandbox proof as a guarded helper (`searchSandboxMarketplaceInsights`) plus local dev script (`scripts/prove-sandbox-insights.mjs`), caching under isolated KV key `ebay_app_token:v1:sbx_insights` and never writing to `outpost-db.ebay_oauth_tokens`, `market_comps`, or `item_comp_snapshots`.
4. **Token-Exact Scope Plumbing & Plain-English Re-Consent UI**:
   - Expand `functions/utils/ebayScopes.js` with token-exact constants/helpers and `evaluateEbayConnectionCapabilities`.
   - Keep `GET /api/ebay/oauth-status` backward-compatible for machine callers (`scope_flags`, raw `scopes`) while adding `capability_flags`, `reconsent_needed`, `missing_feature_labels`, and `reconsent_ready`.
   - Route `functions/utils/ebayAuth.js` token refresh through `getEbayOAuthUrl(env)` from `tokenHelper.js`.
   - Render plain-English copy in `EbayConnectBanner.jsx`, `MarketPositionCard.jsx`, and `EditTabComps.jsx` (one-line what/happens/costs, zero raw scopes, API names, HTTP statuses, or error codes).
5. **Phase 2.1-2.7 Zero-New-Tab Merge Map**: Every upcoming Phase 2 surface merges into or replaces an existing tab so net tab count change is `0`.

| Phase | Capability | Required Scope(s) | Existing Surface Merged / Replaced (Net Tab Change: 0) |
| :--- | :--- | :--- | :--- |
| 2.0 | OAuth scope re-consent, Prod Insights block, Sandbox flag | Union of current 8 + 2026-12-28 verified scopes | **Settings > Integrations & API** (`EbayConnectBanner.jsx`); **EditItemModal > Pricing & Profit** (`EditTabComps.jsx`, `MarketPositionCard.jsx`). |
| 2.1 | Offers (buyer/seller offer management) | `sell.offer` (+ `sell.inventory`) | Replaces/upgrades **Sales Log > Offers** (`OffersWatchlistTab.jsx`). |
| 2.2 | Shipping (label quotes, purchase, tracking) | `commerce.shipping` (+ `sell.fulfillment.readonly`) | Replaces/upgrades **Sales Log > Shipping** (`ShippingQueueTab.jsx`). Money action requires cost preview + confirmation. |
| 2.3 | Traffic & listing performance | `sell.analytics.readonly` | Merges into **EditItemModal > Activity** (`EditTabPerformance.jsx`) and optional Dashboard card. |
| 2.4 | Promoted Listings (ad rate preview/adjust) | `sell.marketing` | Merges into **EditItemModal > Listing**, Inventory bulk actions, and **Sales Log > Fees & Payouts**. Money action requires cost preview + confirmation + off switch. |
| 2.5 | Webhooks (topic subscriptions & auto-refresh) | `commerce.notification.subscription` | Replaces/upgrades `WebhookStatusCard.jsx` inside **Settings > Integrations & API**. Off switch + plain last-run status. |
| 2.6 | Buyer Requests Inbox (returns, cancels, inquiries, disputes) | `sell.return`, `sell.cancellation`, `sell.inquiry`, `sell.dispute` (verify vs `sell.payment.dispute`) | Replaces/upgrades **Sales Log > Returns & Cancels** (`ReturnsCasesTab.jsx`). Money action requires preview + confirmation. |
| 2.7 | Category 27261 Taxonomy / Metadata edit-time checklist | `sell.listing`, `commerce.catalog.readonly`, `sell.inventory.mapping` | Merges into **EditItemModal > Readiness** and **EditItemModal > Listing**. |

## Rejected Alternatives

- **UI-only hiding of Marketplace Insights in Production**: rejected because `GET /api/comps/capabilities` still probed eBay Production server-side, risking account suspension.
- **Probing Production Marketplace Insights on a 24h cache**: rejected because even a single unapproved Production call violates the 2026-12-28 notice.
- **Reusing Production `EBAY_CLIENT_ID`/`EBAY_CLIENT_SECRET` or `ebay_oauth_tokens` for Sandbox testing**: rejected to prevent overwriting Production seller tokens or leaking Sandbox flags into Production.
- **Moving `/api/ebay/oauth/start` and `/callback` from `landing` into `outpost` during Phase 2.0**: rejected as unnecessary cross-app scope creep requiring RuName redirect updates and risking SSO/cookie regressions.
- **Adding new top-level tabs for Offers, Shipping, Promotions, Webhooks, and Disputes**: rejected under the zero-new-tab-without-merge rule.
- **Exposing raw scope names, API names, or HTTP codes in owner-facing UI**: rejected under Phase 2 UX rules.

## Consequences & Follow-Ups

- Production stays strictly on Browse active comps (labeled honestly as current asking prices, not sold prices) plus own Outpost sold history (`auction_sales`).
- Zero D1 schema migrations and zero new Production routes were added in Phase 2.0.
- Separate `e:/TechTrekGT/landing` handoff is required to update `EBAY_ACG_SCOPES` (after verifying exact scope URIs), block `buy.marketplace.insights` in `landing/src/gateway/ebay.js`, fix hardcoded `apiz.ebay.com` in `landing/src/gateway/ebayOAuth.js:288`, and then flip `EBAY_RECONSENT_READY=true` in Outpost.
