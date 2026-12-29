# ADR-0006: Promoted Listings Scope Boundaries, Ad-Spend Guardrails, and Migration 0034 Preservation

- **Date**: 2026-12-29
- **Status**: Accepted (Tranche 2.4A + 2.4B implemented; zero D1 migrations; live REST v1 adapter wired with `live_adapter_ready: true`; `EBAY_PROMOTIONS_ACTIONS_ENABLED` remains `"false"` until canary approval)
- **App**: TechTrekGT - Outpost Tracker (`e:/TechTrekGT/outpost`)

## Context

Outpost's item edit modal (`EditTabListing.jsx`) exposed a single editable `Promoted Ad Rate (%)` input with no live permission banner, no preview-before-apply cost/profit confirmation, and no bulk ad-rate guardrail. A read-only audit found two existing Marketing API call sites with gaps:
1. `functions/api/ebay/create-listing.js` performed best-effort enrollment of newly published listings into the first `RUNNING` `COST_PER_SALE` campaign at a default 2% ad rate without checking `sell.marketing`, a kill switch, or user opt-in, using a 5s timeout.
2. `functions/api/ebay/tokenHelper.js` (`discoverPromotedRateViaMarketing`) lacked an internal `sell.marketing` scope check, used an 8s timeout, and fell back to `Object.values(adsByListing)[0]` when no specific ad matched, risking misattributing a sibling listing's ad rate to an unpromoted item.

Under TechTrekGT's Production 18-scope contract (`docs/adr/0001-ebay-oauth-reconsent-and-marketplace-insights-guardrail.md`), Promoted Listings uses full `sell.marketing` only. `sell.marketing.readonly` is not assumed.

## Decisions

1. **Token-Exact `sell.marketing` Scope Boundary**:
   - Gate live Promoted Listings reads and writes on `hasSellMarketingWriteScope(scopes)` (`sell.marketing`) only. Zero `sell.marketing.readonly` assumptions, zero Production Marketplace Insights outbound calls.
   - Return plain `"Available after updating eBay permissions"` with `0` outbound eBay calls when ungranted while keeping local ad-rate and profit estimates readable.
2. **Existing Call-Site Remediation**:
   - Gate `create-listing.js` Marketing enrollment strictly on explicit `body.enroll_promoted === true`, `isPromotionsActionsEnabled(env)`, AND `hasSellMarketingWriteScope(scopes)` with `AbortSignal.timeout(15000)`. Zero silent 2% enrollment.
   - Gate `discoverPromotedRateViaMarketing` on `sell.marketing` when `scopes` or `userId` are provided, raise all 3 timeouts to `15000` ms, and remove the `Object.values(adsByListing)[0]` sibling-rate fallback.
3. **Zero-Migration Tranche 2.4A & Guardrails (`functions/utils/promotionControl.js`)**:
   - Keep `outpost-db` at `43` tables (zero D1 migrations) and preserve Migration `0034` for the deferred `ebay_offers` rebuild (`migrations/0033_sales_listing_price_and_source.sql`).
   - Add `3` session-authenticated routes (`163 -> 166`): `POST /api/ebay/operations/promotions/sync`, `POST /api/ebay/operations/promotions/preview`, and `POST /api/ebay/operations/promotions/apply` (auto-normalized under `/api/v1/...`).
   - Enforce default kill switch `EBAY_PROMOTIONS_ACTIONS_ENABLED="false"` (`503`), token-exact write scope (`403`), `confirmed: true` (`400`), `idempotency_key` (`400`), 5-min user-bound HMAC-SHA256 `preview_token`, 10-min `RATE_LIMIT_KV` idempotency replay (`outpost_promo_idem:v1:${userId}:${idempotencyKey}`), rate bounds (`0` for remove; `15%` soft warning; `20%` hard cap), max `25` items per batch, Sold/Returned/state-drift guards (`409`), `sync_audit` intent/outcome rows (`PROMOTION_CAMPAIGN_SYNCED`, `PROMOTION_RATE_UPDATED`, `PROMOTION_LISTING_ENROLLED`, `PROMOTION_LISTING_REMOVED`), and fail-closed `503` while `live_adapter_ready` is `false`.
4. **Margin Waterfall & Accounting Integrity**:
   - Anchor preview math strictly to `computeFeeBreakdown` (`src/utils/feeEngine.js`) and canonical floor precedence (`item.floor_price -> item.min_sell_price -> breakEvenFloor`). Warn explicitly when net profit drops below the break-even floor.
   - Never mutate `auction_sales.promoted_listing_fee` when changing pre-sale ad rates on active listings.
5. **Zero-New-Tab Plain-English UI & Redacted Logging**:
   - Merge strictly into existing **EditItemModal > Listing** (`EditTabListing.jsx`), **Inventory > BulkActionBar** (`BulkActionBar.jsx`), and **Sales Log > Fees & Payouts** (`FeesPayoutsTab.jsx`). Net tab change: `0`.
   - Emit single-line allowlisted JSON logs (`scope: 'ebay_promotions'`) excluding tokens, cookies, `preview_token`, `idempotency_key`, and buyer PII.

## Rejected Alternatives

- Keeping silent best-effort 2% enrollment in `create-listing.js` without opt-in, scope check, or kill switch.
- Assuming `sell.marketing.readonly` is granted on Production tokens.
- One-click ad-rate edits without profit-vs-floor preview confirmation.
- Adding a new top-level, EditItemModal, Sales Log, or Settings tab.
- Adding a D1 campaigns table before verifying live Production Marketing API campaign structures (preserves `0034` for `ebay_offers`).
- Reusing `syncModel.js` 15-min preview token TTL instead of the 5-min money-action TTL.
- Mutating `auction_sales.promoted_listing_fee` on pre-sale ad-rate edits.
- Falling back to another listing's `bidPercentage` in `tokenHelper.js`.

## Consequences

- Route table expands from `163` to `166` routes (`docs/v1-api-reference.md` regenerated via `npm run docs:api`).
- `EBAY_PROMOTIONS_ACTIONS_ENABLED` remains `"false"` in `wrangler.jsonc`; `POST /api/ebay/operations/promotions/apply` fails closed with `503`.
- `outpost-db` remains at `43` tables with Migration `0034` still reserved for deferred `ebay_offers` rebuild.
- `docs/_plans/phase24-promoted-listings.md` is retired (deleted) once recorded in `docs/03_features.md`, `docs/04_state.md`, and this ADR.

## Tranche 2.4B Update: Dec 29 Production Probe & REST v1 Live Adapter Contract

- **Read-only Production Probe Findings (2026-12-29)**:
  - Owner token (`ebay_oauth_tokens` metadata) carries `18` scopes with `sell.marketing` present, `sell.marketing.readonly` absent, and zero `marketplace.insights` scopes.
  - `GET /sell/marketing/v1/ad_campaign?limit=25` -> HTTP `200`, `total=1`: campaign `166661597016`, `campaignStatus: "RUNNING"`, `marketplaceId: "EBAY_US"`, `fundingStrategy: { fundingModel: "COST_PER_SALE", adRateStrategy: "FIXED", bidPercentage: "9.0" }`.
  - `GET /sell/marketing/v1/ad_campaign/166661597016/ad?limit=5` -> HTTP `200`, `total=22`, `next` pagination present. Sampled ad objects are `listingId`-keyed (`inventoryReferenceId: null`, `inventoryReferenceType: null`) with string `bidPercentage: "2.0"` (distinct from campaign default `"9.0"`) and no `adStatus` key.
- **Implemented REST v1 Adapter Contract (`functions/utils/promotionControl.js`, `functions/api/ebay/operations.js`, `functions/api/ebay/tokenHelper.js`)**:
  - Added `formatEbayBidPercentage` (`.toFixed(1)` string), `parseEbayBidPercentage`, `normalizeMarketingAd` (tolerates absent `adStatus` and null inventory references), `isPromotionsLiveAdapterReady(env)` (default `true`; override via `EBAY_PROMOTIONS_LIVE_ADAPTER_READY="false"`), `fetchActiveCostPerSaleCampaigns`, `fetchAllCampaignAds`, and `executeEbayPromotionWriteAdapter`.
  - Same-origin `next` pagination with cycle guard (`seenUrls`) and `AbortSignal.timeout(15000)` prevents silent truncation past 200 ads in both `fetchAllCampaignAds` and `discoverPromotedRateViaMarketing`.
  - Strict campaign-vs-ad rate separation: `discoverPromotedRateViaMarketing` caches `fullAdsLoaded` and `campaignDefaultRate` separately and never returns the campaign default (`"9.0"`) or a sibling listing's ad rate as a listing's `rate`.
  - `onRequestPromotionsApply` dispatches `set_rate` / `enroll` (existing ad: `POST .../ad/{adId}/update_bid` with `{ bidPercentage }`; new ad: `POST .../ad` with `{ listingId, bidPercentage }`) and `remove` (`DELETE .../ad/{adId}`, idempotent no-op if unenrolled) behind `EBAY_PROMOTIONS_ACTIONS_ENABLED="false"`, `sell.marketing`, `confirmed: true`, `idempotency_key`, 5-min HMAC `preview_token`, 10-min KV replay, Sold/state-drift `409`, `sync_audit` intent/outcome rows, and zero `auction_sales.promoted_listing_fee` mutation.
- **Deploy & Preservation**:
  - Deployed `techtrek-outpost` Version ID **`be1b95b0-f01b-4c52-819b-e4514e9147cb`** (superseding `c71161b4-5acf-4dda-adc2-43e126b11fc5`).
  - `wrangler.jsonc` keeps `EBAY_PROMOTIONS_ACTIONS_ENABLED="false"` pending explicit single-listing canary approval.
  - Migration `0034` remains reserved for the deferred `ebay_offers` rebuild (`outpost-db` stays at `43` tables).
