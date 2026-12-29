# ADR-0007: Offers Live Adapters, Migration 0034 Rebuild, Negotiation Read Boundary, and Fail-Closed GraphQL Gating

- **Date**: 2026-12-29
- **Status**: Accepted (Tranche 2.1B implemented and deployed; `EBAY_OFFERS_ACTIONS_ENABLED`, `EBAY_OFFERS_LIVE_GRAPHQL_ENABLED`, and `EBAY_WATCHER_OFFER_SEND_ENABLED` remain `"false"`)
- **App**: TechTrekGT - Outpost Tracker (`e:/TechTrekGT/outpost`)

## Context

Tranche 2.1A (`docs/adr/0003-offers-api-boundaries-and-floor-guardrails.md`) shipped preview-before-apply guardrails and plain-English UI inside **Sales Log > Offers** with zero D1 migrations. Production probing confirmed two key boundaries under the 18-scope token:
1. `GET /sell/negotiation/v1/find_eligible_items` operates under the 18-scope token with zero `sell.negotiation` or `sell.negotiation.readonly` scope required.
2. Production `https://graphqlapi.ebay.com/graphql` returned HTTP `400` on schema introspection queries, preventing runtime schema discovery for `sell.offer` buyer Best Offers.

## Decisions

1. **Migration 0034 Table-Copy Rebuild (`migrations/0034_ebay_offers_live_adapters.sql`)**:
   - Rebuild `ebay_offers` using Cloudflare D1's atomic `--file` pattern (no explicit `BEGIN`/`COMMIT`) while keeping `outpost-db` at `43` tables and preserving `0033` for `auction_sales` (`listing_price_at_sale`, `sale_price_source`).
   - Expand `source CHECK` to include `'ebay_offer_api'`, add `direction` (`'incoming' | 'outbound'`, backfilled from `source`), `counter_price`, `thread_id`, `shipping_est_snapshot`, `fees_snapshot`, `ad_fee_snapshot`, `net_proceeds_snapshot`, and `last_synced_at`.
   - Preserve all 19 existing columns, rows, `FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE`, and 3 original indexes; add `idx_ebay_offers_user_dir_status`.
2. **Negotiation REST v1 Read/Write Split (`functions/utils/offerControl.js`)**:
   - Wire read-only `GET /sell/negotiation/v1/find_eligible_items` with `AbortSignal.timeout(15000)`, `X-EBAY-C-MARKETPLACE-ID: EBAY_US`, same-origin `next` pagination with cycle guard, and zero retries on `401`/`403`/`429`/timeout.
   - Do not require `sell.negotiation` for `find_eligible_items`; keep `hasSellNegotiationReadScope` strictly isolated in `functions/utils/ebayScopes.js`.
   - Cache normalized eligible watcher items in `RATE_LIMIT_KV` (`outpost_offer_eligible_watchers:v1:${userId}`, 30-minute TTL) instead of inserting into `ebay_offers`, preventing inflated `open_offers` badges or false `OFFER_EXPIRING_SOON` alerts.
   - Keep `send_watcher_offer` writes fail-closed (`400`/`503`) behind `EBAY_WATCHER_OFFER_SEND_ENABLED="false"` and `EBAY_OFFERS_ACTIONS_ENABLED="false"`.
3. **Fail-Closed GraphQL Offer API Adapter (`functions/utils/offerGraphqlAdapter.js`)**:
   - Keep zero schema introspection calls and zero guessed query/mutation field signatures in code.
   - Gate every live call to `https://graphqlapi.ebay.com/graphql` behind `OFFER_GRAPHQL_SCHEMA_VERIFIED === true`, `isOffersLiveGraphqlEnabled(env)` (`EBAY_OFFERS_LIVE_GRAPHQL_ENABLED === 'true'`), and `hasSellOfferScope(scopes)`.
   - Default `EBAY_OFFERS_LIVE_GRAPHQL_ENABLED="false"` in `wrangler.jsonc`; emit `0` outbound GraphQL fetches while gated.
4. **Attention & Summary Direction Filtering**:
   - Filter `OFFER_EXPIRING_SOON` (`functions/utils/attentionEngine.js`) and `getOperationsSummary` `open_offers`/`expiring_offers` (`functions/utils/ebayOperations.js`) to skip `direction === 'outbound'`.
5. **Zero-New-Tab UX & Strict Redaction**:
   - Preserve `OPS_TABS` at `5` inside `SalesLogView.jsx`; add a collapsible **Eligible for watcher offer** sub-section inside `OffersWatchlistTab.jsx` with plain-English copy (zero raw scopes, API names, HTTP codes, raw snake_case statuses, or em dashes).
   - Keep `evaluateOfferCapabilities` backward-compatible with its 3-key shape; expose `watcher_offers_read` and `graphql_enabled` via `evaluateOfferAdapterCapabilities`.
   - Extend `SAFE_LOG_KEYS` strictly with non-PII `adapter`, `eligible_count`, and `graphql_gated`.

## Rejected Alternatives

- Overloading `source = 'negotiation_api'` for GraphQL buyer Best Offers to avoid Migration `0034`.
- Calling schema introspection at Worker runtime against Production `graphqlapi.ebay.com/graphql`.
- Guessing `sell.offer` GraphQL mutation signatures before official documentation verification.
- Enabling `send_offer_to_interested_buyers` solely because `find_eligible_items` succeeded under the 18-scope token.
- Inserting unsent eligible watcher listings into `ebay_offers` with `status = 'open'`.
- Using legacy Trading XML (`GetBestOffers` / `RespondToBestOffer`) or Production Marketplace Insights.
- Adding a new top-level or Sales Log tab for watcher offers.

## Consequences

- `outpost-db` stays at `43` tables; remote Migration `0034` applied (`cnt_before: 0`, `cnt_after: 0`, `PRAGMA foreign_key_check: []`).
- Time Travel bookmarks: pre-`0034` `0000094a-00000050-00005150-e07fe5c06ab96e81297418dbef4d0a22`, post-`0034` `0000094a-00000056-00005150-6e34d9e131b544fa9e6eb5b838f2ca09`.
- Deployed `techtrek-outpost` Version ID `83d5f3b9-265f-4630-aa6e-feddb45d3fdb` (rollback target: `be1b95b0-f01b-4c52-819b-e4514e9147cb`).
- `EBAY_OFFERS_ACTIONS_ENABLED`, `EBAY_OFFERS_LIVE_GRAPHQL_ENABLED`, and `EBAY_WATCHER_OFFER_SEND_ENABLED` remain `"false"` in `wrangler.jsonc`.
- `docs/_plans/phase21b-offers-live-adapters.md` is retired once recorded in `docs/03_features.md` and `docs/04_state.md`.
