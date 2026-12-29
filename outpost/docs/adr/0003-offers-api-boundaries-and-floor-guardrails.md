# ADR-0003: Offers API Scope Boundaries, Preview-Before-Apply Floor Guardrails, and Zero-New-Tab Merge

- **Date**: 2026-12-29
- **Status**: Accepted (Tranche 2.1A implemented; live GraphQL/Negotiation probe deferred to Tranche 2.1B)
- **App**: TechTrekGT - Outpost Tracker (`e:/TechTrekGT/outpost`)

## Context

Outpost's existing **Sales Log > Offers** tab (`src/components/operations/OffersWatchlistTab.jsx`) only supported manual local offer logging and displayed raw scope/API jargon (`sell.negotiation.readonly`, `REST API`, `Phase 3B`) plus raw status strings. With the Production 18-scope contract in place (`docs/adr/0001-ebay-oauth-reconsent-and-marketplace-insights-guardrail.md`), TechTrekGT holds `sell.offer` and `sell.inventory`, while `sell.negotiation` and `sell.negotiation.readonly` are absent from the Production keyset.

## Decisions

1. **Strict Scope & Protocol Separation**:
   - Keep `hasSellOfferScope(scopes)` strictly separate from legacy `hasSellNegotiationReadScope(scopes)` (`functions/utils/ebayScopes.js`).
   - Treat `/sell/inventory/v1/offer` (`sell.inventory`) strictly as SKU listing offers, not buyer Best Offers.
   - Keep seller-initiated watcher offers (`watcher_offers`) gated `false` until a read-only Production check confirms whether the 18-scope keyset can access `/sell/negotiation/v1/find_eligible_items`. Never request or call ungranted `sell.negotiation` blindly.
   - Continue forbidding legacy Trading XML (`GetBestOffers`, `RespondToBestOffer`).
2. **Option A Zero-Migration Tranche 2.1A First**:
   - Defer additive D1 Migration `0032` (`ebay_offers` table rebuild for `source='ebay_offer_api'`, `direction`, `counter_price`, and fee snapshots) and live GraphQL mutation payloads to Tranche 2.1B after owner re-consent and a read-only Production probe.
   - Keep `outpost-db` at `43` tables with zero D1 writes in Tranche 2.1A.
3. **Preview-Before-Apply, Floor Math & Kill Switch (`functions/utils/offerControl.js`)**:
   - Add 3 session-authenticated routes (`154 -> 157`): `POST /api/ebay/operations/offers/sync`, `POST /api/ebay/operations/offers/preview`, and `POST /api/ebay/operations/offers/apply`.
   - Gate ungranted tokens (`!hasSellOfferScope(scopes)`) with plain `"Available after updating eBay permissions"` and `0` outbound eBay calls while still serving local D1 `ebay_offers` rows.
   - Anchor preview financials strictly to `computeFeeBreakdown` (`src/utils/feeEngine.js`) and canonical floor precedence (`item.floor_price -> item.min_sell_price -> breakdown.breakEvenFloor`). Warn explicitly (`"Below your break-even floor"`) when below floor.
   - Reuse the Phase 2.5 safety model: 5-minute user-bound HMAC-SHA256 `preview_token`, explicit `confirmed: true`, 10-minute `RATE_LIMIT_KV` `idempotency_key` (`outpost_offer_idem:v1:${userId}:${idempotencyKey}`), `sync_audit` intent/outcome rows, and `EBAY_OFFERS_ACTIONS_ENABLED="false"` default kill switch in `wrangler.jsonc`.
   - Never mark `auction_items` as `'Sold'` when accepting a buyer offer; wait for buyer payment / Fulfillment confirmation.
4. **Zero-New-Tab Plain-English UI (`src/components/operations/OffersWatchlistTab.jsx`)**:
   - Merge strictly inside **Sales Log > Offers** (`OPS_TABS` remains at `5`, net tab change: `0`).
   - Show one-line plain-English header (`$0.00` to view/counter/decline; exact fee preview before accept), 3 sections (**Incoming buyer offers**, **Pending counters**, **Watch & history**), mapped plain status labels, collapsible manual floor-check form, and an accessible Confirm / Cancel preview modal.
   - Exclude raw scope names, API/protocol jargon, HTTP/error codes, Phase tags, raw snake_case statuses, `buyer_user`, and literal em dashes.
5. **Structured Logging Redaction**:
   - Emit single-line JSON logs (`scope: 'ebay_offers'`, `correlation_id`, `action`, `outcome`, `below_floor`, `duration_ms`) with an explicit allowlist. Never log `buyer_handle`, message text, tokens, cookies, or `preview_token`.

## Rejected Alternatives

- **Using legacy Trading XML (`GetBestOffers` / `RespondToBestOffer`)**: rejected under Outpost's zero-Trading-XML invariant.
- **Guessing unverified GraphQL Offer API mutation fields before a live read-only probe**: rejected; Tranche 2.1A fails closed until Tranche 2.1B verifies exact schemas.
- **Assuming `sell.inventory` grants `/sell/negotiation/v1/*` or calling ungranted `sell.negotiation`**: rejected to avoid scope errors and honor token-exact scope discipline.
- **Auto-marking items `'Sold'` upon Best Offer acceptance**: rejected to avoid recording unpaid revenue if a buyer fails to check out.
- **Adding a new top-level or Sales Log tab for Offers**: rejected under the zero-new-tab merge rule.
- **Single-click Accept/Counter/Decline without preview confirmation**: rejected to protect margin floors and prevent accidental actions.
- **Running D1 Migration `0032` before confirming live Offer API payloads**: rejected in favor of Option A zero-migration Tranche 2.1A.

## Consequences

- Route table expands from `154` to `157` routes (`docs/v1-api-reference.md` regenerated via `npm run docs:api`).
- `EBAY_OFFERS_ACTIONS_ENABLED` defaults to `"false"` in `wrangler.jsonc`; Production Marketplace Insights remains structurally blocked (`0` outbound fetch calls).
- `docs/_plans/phase21-offers-management.md` is retained on disk for Tranche 2.1B.
