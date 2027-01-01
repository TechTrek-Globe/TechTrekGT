# Phase 2.1 Design Plan: Offers Management (Merged into Sales Log > Offers)

- **Date**: 2026-12-29
- **Status**: Plan-first draft (waiting for owner review; zero source edits, zero D1 writes, zero deploys)
- **App**: TechTrekGT - Outpost Tracker (`e:/TechTrekGT/outpost`)
- **Surface**: Existing **Sales Log > Offers** tab (`src/components/operations/OffersWatchlistTab.jsx`)
- **Net Tab Change**: `0` (`OPS_TABS` in `src/components/SalesLogView.jsx` remains at `5`)
- **Target ADR (on approval)**: `docs/adr/0003-offers-api-boundaries-and-floor-guardrails.md`

---

## 0. Scope & Guardrails

- **In scope**: Plan-first architecture covering audit, scope gating, preview-before-apply + net-profit floor guardrails, plain-English UX inside `OffersWatchlistTab.jsx`, D1 persistence assessment, structured observability, ADR-0003, tests/gates, rollback/kill-switch plan, and open owner decisions.
- **Out of scope for this document**: Any edit to `src/`, `functions/`, `tests/`, `wrangler.jsonc`, `docs/03_features.md`, `docs/04_state.md`, D1 schema/data, `landing/`, or live eBay offers/listings.
- **Hard invariants**:
  - Pure JS (ESM/JSX, zero TypeScript), React 19, Vite 6, Tailwind 3.4, Workers `nodejs_compat` (`compatibility_date: "2026-08-01"`).
  - Zero em dashes (U+2014) anywhere in plans, copy, or docs (hyphens or colons only).
  - Zero Trading XML (`GetBestOffers` / `RespondToBestOffer`), honoring `functions/utils/ebayOperations.js:9` and `tests/ebay-phase2d-zero-trading.test.js`.
  - Production Marketplace Insights remains structurally blocked (`0` outbound fetch calls; `functions/utils/ebayInsightsGuard.js` untouched).
  - Cookie-only SSO (`HttpOnly`, `Secure`, `SameSite=Strict`); never log, print, or expose tokens, cookies, API keys, `JWT_SECRET`, or `.dev.vars`.
  - D1 positional `.bind()` only; outbound `fetch` uses `AbortSignal.timeout(15000)`.
  - Zero live eBay writes during read-only loads or preview requests.

---

## 1. Existing Offers, Scope, Schema, and Fee Helper Audit

### 1.1 File Map (Exact Paths and Lines Verified Read-Only)

| Area | File & Lines | Current State / Findings |
| :--- | :--- | :--- |
| Sales Log tab host | `src/components/SalesLogView.jsx:25-31`, `562-565` | `OPS_TABS` holds 5 tabs: `ledger`, `shipping`, `returns`, `fees`, `offers`. Tab badge reads `opsSummary?.counts?.open_offers`. |
| Offers tab UI | `src/components/operations/OffersWatchlistTab.jsx:1-314` | Manual-only watchlist form and single flat list. **UX gaps**: line 123 exposes raw scope/API jargon (`"eBay Best Offer API limitation..."`, `sell.negotiation.readonly`, `"REST API"`, `"Phase 3B"`); lines 253-259 render raw `o.status` (`open`, `accepted`, `declined`, `countered`, `expired`, `withdrawn`) with CSS `uppercase`; line 182 uses `buyer_user` placeholder; zero separation of incoming buyer offers, pending counters, and watch/history rows; zero preview/confirm modal. |
| Client API helpers | `src/utils/auctionApi.js:903-922` | Exposes `getOperationsOffers`, `createOperationsOffer`, `updateOperationsOffer` targeting `/api/ebay/operations/offers`. No sync/preview/apply helpers yet. |
| Worker routes | `src/worker.js:460-462` | Registers 3 session-authed offer routes (`GET /api/ebay/operations/offers`, `POST /api/ebay/operations/offers`, `PUT /api/ebay/operations/offers/:id`) out of `154` total routes. |
| Route handlers | `functions/api/ebay/operations.js:224-269` | `onRequestOffersList`, `onRequestOffersCreate`, `onRequestOffersUpdate` delegate to `ebayOperations.js`. Zero scope check, zero live eBay call, zero preview/apply routes. |
| Operations engine | `functions/utils/ebayOperations.js:84`, `1196-1197`, `1350`, `1406-1436`, `2235-2444` | Hardcodes `buyer_best_offers: 'manual_or_seller_hub_only'` and `negotiation_api: 'deferred_phase_3b_requires_scope'` (lines 1196-1197, 1419-1420) instead of reading `evaluateEbayConnectionCapabilities(scopes)`. Implements `evaluateOfferFloor` (lines 2235-2258), `listOffers` (2260-2313), `createOffer` (2315-2392), `updateOffer` (2394-2444). Local-only `sync_audit` entries use `SYNC_OPERATIONS.OFFER_LOGGED` and `SYNC_OPERATIONS.OFFER_UPDATED`. |
| Scope evaluator | `functions/utils/ebayScopes.js:21-49`, `109-120`, `155-184` | Verified 18-scope Production contract includes `EBAY_SCOPE_SELL_OFFER` (`sell.offer`, line 27) and `EBAY_SCOPE_SELL_INVENTORY` (`sell.inventory`, line 11). Defines legacy constants `EBAY_SCOPE_SELL_NEGOTIATION` / `EBAY_SCOPE_SELL_NEGOTIATION_READONLY` (lines 21-22) and `hasSellNegotiationReadScope` (109-112), which are **not** in the 18-scope Production contract. `evaluateEbayConnectionCapabilities` (155-184) sets `capability_flags.offers = hasSellOfferScope(scopes)` and adds plain missing label `'Buyer offers: view and respond to offers'`. |
| D1 `ebay_offers` table | `auction-schema.sql:1284-1317` (from `migrations/0025_operations_orders_cases_payouts_offers.sql:162-195`) | Columns: `id`, `user_id`, `source` (`CHECK IN ('manual_best_offer', 'negotiation_api')`), `external_offer_id`, `item_id`, `ebay_listing_id`, `sku`, `title_snapshot`, `buyer_handle`, `offer_price`, `list_price_snapshot`, `floor_price_snapshot`, `estimated_net_profit`, `quantity`, `status` (`CHECK IN ('open', 'accepted', 'declined', 'countered', 'expired', 'withdrawn')`), `expires_at`, `notes`, `created_at`, `updated_at`. Indexes: `idx_ebay_offers_user_status_exp`, partial `idx_ebay_offers_user_item`, partial unique `idx_ebay_offers_user_source_ext`. |
| D1 `sync_audit` table | `auction-schema.sql:910-954` | Append-only immutable table with `trg_sync_audit_no_update` and `trg_sync_audit_no_delete`. Already includes `ebay_offer_id`, `ebay_listing_id`, `preview_token`, `idempotency_key`, `payload_hash`, `changes_json`, `direction`, `operation`, `actor`, `phase`, `result`, and unique index `idx_sync_audit_idempotency`. |
| Audit op constants | `functions/utils/syncModel.js:24-25`, `73-74` | Defines `OFFER_LOGGED` (`offer_logged`) and `OFFER_UPDATED` (`offer_updated`). No live offer action ops yet. |
| Attention engine | `functions/utils/attentionEngine.js:88`, `148`, `210`, `1859-1884`, `2659`, `2708` | Loads `ebay_offers` with 0 subrequests and emits `OFFER_EXPIRING_SOON` (`offer_expiring_soon`) for rows where `status = 'open'` and `expires_at <= now + 12h`, linking to `tab: 'offers'`. |
| Fee breakdown engine | `src/utils/feeEngine.js:89-160` | `computeFeeBreakdown` computes `grossRevenue = sellPrice + shippingCharged`, `finalValueFee = grossRevenue * platformFeePct`, `promotedFee = sellPrice * promotedDecimal`, `paymentFee`, `totalFees`, `netProceeds = grossRevenue - totalFees - shippingCost`, `netProfit = netProceeds - cogs`, `roiPct`, `marginPct`, `shippingNet`, and calls `computePricingFloors` with `buyer_shipping_cost: shippingCharged`. |
| Canonical floor helper | `functions/utils/auction.js:302-352` | `computePricingFloors(item)`: **Audit discrepancy found** - docstring on lines 303-312 states *"buyer-paid shipping does NOT offset the floor (T-10 item 1)"*, but line 345 actually computes `costBasis = (item.true_total_cost || 0) + (item.est_shipping_cost || 0) + (item.platform_flat_fee || 0) - (buyerShipping * (1 - feePct))`. `src/utils/pricingMetrics.js:12` repeats the stale docstring while passing `buyer_shipping_cost: buyerShipping` at line 156. |
| Floor precedence helper | `src/utils/pricingMetrics.js:163-174` and `functions/utils/ebayOperations.js:2245-2248` | Both prioritize manual `item.floor_price > 0`, then `item.min_sell_price > 0`, then `computedBreakEven` / `breakdown.breakEvenFloor`. |
| Phase 2.5 preview/idempotency reference | `functions/utils/webhookControl.js:8-11`, `192-298` and `functions/api/ebay/webhook-subscriptions.js:1-665` | Uses 5-min user-bound HMAC-SHA256 `preview_token` (signed with `env.JWT_SECRET`), 10-min `RATE_LIMIT_KV` `idempotency_key`, `confirmed: true`, optional env kill switch (`EBAY_WEBHOOK_SUBSCRIPTIONS_ENABLED`), `AbortSignal.timeout(15000)`, `sync_audit` logging, and structured JSON logs with `correlation_id`. |
| Env & bindings | `wrangler.jsonc:1-78` | `DB` (`outpost-db`), `RATE_LIMIT_KV`, `RATE_LIMIT_DO`. `vars` currently has `ADMIN_EMAIL` and `EBAY_RECONSENT_READY: "true"`. `EBAY_OFFERS_ACTIONS_ENABLED` is not set yet. |

### 1.2 Verified Production 18-Scope vs eBay Endpoint Audit

The Production 18-scope contract (`docs/adr/0001-ebay-oauth-reconsent-and-marketplace-insights-guardrail.md:11`, `functions/utils/ebayScopes.js:25-49`) contains `sell.offer` and `sell.inventory`, and does **not** contain `sell.negotiation` or `sell.negotiation.readonly`.

| eBay Surface | Action / Purpose | Protocol & Host | Documented Scope(s) | In 18-Scope Prod Contract? | Phase 2.1 Support Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Inventory API Offers** (`/sell/inventory/v1/offer`) | Create/update/publish SKU listing offers (NOT buyer Best Offers) | REST `api.ebay.com` | `sell.inventory` | **YES** (`sell.inventory`) | Already used by Outpost listing push/sync. Not buyer negotiation. |
| **Offer API (GraphQL)** (`https://graphqlapi.ebay.com/graphql`) | Buyer Best Offers: negotiation history query (`sellerNegotiationHistory`), `acceptOffer`, `counterOffer`, `declineOffer` | GraphQL `graphqlapi.ebay.com` | `sell.offer` | **YES** (`sell.offer` in 18-scope list; **keyset endpoint access must be read-only smoke-tested**) | **Primary target - gated on live read-only probe & schema confirmation.** Do not hardcode unverified GraphQL query/mutation field shapes until confirmed against eBay's active GraphQL schema for this Production keyset. |
| **Negotiation API (REST)** (`/sell/negotiation/v1/find_eligible_items`, `/sell/negotiation/v1/send_offer_to_interested_buyers`) | Seller-initiated offers to watchers / interested buyers | REST `api.ebay.com` | eBay documentation and community references diverge between `sell.negotiation` / `sell.negotiation.readonly` and `sell.inventory`. | **NO** for `sell.negotiation*`; **unverified** whether `sell.inventory` alone authorizes Production `/sell/negotiation/v1/*` | **Do not enable by guessing.** Keep seller-initiated watcher offers behind a separate verified capability flag (`watcher_offers_verified`), disabled until a single read-only check confirms whether this keyset receives HTTP 200 or scope rejection on `/sell/negotiation/v1/find_eligible_items`. Never request `sell.negotiation` blindly. |
| **Trading API (XML)** (`GetBestOffers`, `RespondToBestOffer`) | Legacy Auth'n'Auth XML Best Offers | XML `api.ebay.com/ws/api.dll` | Legacy XML tokens | Out of contract | **Explicitly forbidden** (Outpost zero-Trading-XML invariant). |

**Audit takeaway for Owner**:
1. `sell.offer` is **not** the same as `sell.negotiation`. Outpost must keep `hasSellOfferScope(scopes)` and `hasSellNegotiationReadScope(scopes)` completely distinct (`functions/utils/ebayScopes.js:109-116`).
2. Before writing any live GraphQL mutation code, Phase 2.1 requires a **single read-only schema/access verification gate** confirming:
   - Exact GraphQL query/mutation signature and seller-side auth acceptance for `sell.offer` on TechTrekGT's Production keyset (without submitting any live offer mutation).
   - Whether `GET /sell/negotiation/v1/find_eligible_items?limit=1` returns success or scope error under the current 18-scope token (read-only).
3. Until live buyer-offer mutation endpoints are confirmed working against this keyset, Outpost keeps a clean fallback: local D1 offer tracking + floor checker + direct Seller Hub links, with zero speculative calls.

### 1.3 Stale Floor Docstring Flag

During the audit, `functions/utils/auction.js:303-312` and `src/utils/pricingMetrics.js:12` were found to say *"buyer-paid shipping does NOT offset the floor"*, while the executable line `functions/utils/auction.js:345` subtracts `buyerShipping * (1 - feePct)`. Phase 2.1 will **not** silently alter global floor math; instead, every preview response returns both:
- `projected_net_profit` and `projected_net_proceeds` strictly from `computeFeeBreakdown` (which matches real payout math: buyer pays `offer_price + buyer_shipping`, FVF applies to total, ad fee applies to `offer_price`, seller pays `est_shipping_cost` and `cogs`).
- `break_even_floor` from the existing canonical floor precedence (`item.floor_price` -> `item.min_sell_price` -> `computeFeeBreakdown.breakEvenFloor`) alongside `below_floor: true | false` and `floor_delta`, so the owner sees the exact math before confirming. Reconciling the stale docstring/rule is tracked in Section 6 (Open Decisions).

---

## 2. Capability Gating & Graceful Degradation

### 2.1 Token-Exact Server-Side Gate

Create one cohesive helper (e.g. `functions/utils/offerControl.js`) or place scope gating directly in the new offer route handlers so every live offer path checks the stored user token row in `ebay_oauth_tokens`:

- **Primary buyer-offers capability**: `capability_flags.offers === true` (via `hasSellOfferScope(scopes)` from `functions/utils/ebayScopes.js:114-116`, token-exact matching).
- **Seller-initiated watcher-offers capability (strictly separate)**: `false` by default until verified on the Production keyset; never inferred from `sell.offer` alone and never calls ungranted `sell.negotiation`.
- **Legacy status fix**: Update `getOperationsSummary` (`functions/utils/ebayOperations.js:1196-1197`, `1419-1420`) to compute honest capability strings from `evaluateEbayConnectionCapabilities(scopes)` instead of hardcoded strings.

### 2.2 Exact Ungranted Behavior (0 Outbound eBay Calls)

| Endpoint | When `capability_flags.offers` is `false` | Outbound eBay Calls |
| :--- | :--- | :--- |
| `GET /api/ebay/operations/offers` | HTTP `200` returning all existing local D1 `ebay_offers` rows read-only, plus `capabilities: { offers: false, watcher_offers: false, actions_enabled: false }`, `degraded: true`, `degraded_message: "Available after updating eBay permissions"`. | `0` |
| `POST /api/ebay/operations/offers/sync` | HTTP `200` returning `{ synced: false, available: false, reason: "missing_permission", message: "Available after updating eBay permissions", offers: <local rows> }`. | `0` |
| `POST /api/ebay/operations/offers/preview` | HTTP `403` with plain message `"Available after updating eBay permissions"` and machine code `OFFERS_SCOPE_REQUIRED` (UI displays plain message only, zero codes). | `0` |
| `POST /api/ebay/operations/offers/apply` | HTTP `403` with plain message `"Available after updating eBay permissions"` and machine code `OFFERS_SCOPE_REQUIRED`. | `0` |
| `POST /api/ebay/operations/offers` & `PUT /api/ebay/operations/offers/:id` | Continue working for local manual floor checks and local status tracking regardless of eBay scope. | `0` |

### 2.3 Kill Switch (`EBAY_OFFERS_ACTIONS_ENABLED`)

- Mirror Phase 2.5's env kill switch (`EBAY_WEBHOOK_SUBSCRIPTIONS_ENABLED`):
  - Check `String(env?.EBAY_OFFERS_ACTIONS_ENABLED || '').trim().toLowerCase() === 'false'` on `POST /api/ebay/operations/offers/apply`.
  - When disabled, return HTTP `503` with plain owner copy `"Responding to offers from Outpost is temporarily turned off. Nothing was sent to eBay."` (code `OFFERS_ACTIONS_DISABLED` for logs/tests only).
  - Read-only `GET`, local manual offer logging, and preview calculation remain available unless explicitly turned off.
  - Also recommend adding a per-user default: actions stay **disabled** until the owner enables or removes the `'false'` override after the read-only GraphQL probe passes (see Section 9).

### 2.4 Existing Attention Engine Continuity

- `OFFER_EXPIRING_SOON` (`functions/utils/attentionEngine.js:1859-1884`) continues reading `ebay_offers` with `0` subrequests.
- It only evaluates rows where `status = 'open'` (incoming buyer offers awaiting a decision), so seller-sent pending counters or history rows do not trigger false "expiring buyer offer" warnings if separated cleanly (see Section 5.1).

---

## 3. Preview-Before-Apply, Net-Profit Floor Guardrails & Idempotency

Reuse the Phase 2.5 contract from `functions/utils/webhookControl.js` and `functions/api/ebay/webhook-subscriptions.js` so there is one consistent safety model across Outpost.

### 3.1 Proposed Routes (`+3` routes: `154 -> 157`, all `auth: 'session'`)

Register in both `src/worker.js` and `functions/utils/v1RouteCatalog.js` (and regenerate `docs/v1-api-reference.md` via `npm run docs:api` on implementation):

1. `POST /api/ebay/operations/offers/sync` - Explicit on-demand read-only pull from eBay into `ebay_offers` (never auto-fired on page mount; `AbortSignal.timeout(15000)`).
2. `POST /api/ebay/operations/offers/preview` - Read-only financial preview + signed token issuance (`0` live writes).
3. `POST /api/ebay/operations/offers/apply` - Executes one confirmed live offer action on eBay.

Existing routes preserved unchanged for backward compatibility:
- `GET /api/ebay/operations/offers` (local D1 read-only + capability/degraded envelope, `0` outbound eBay calls)
- `POST /api/ebay/operations/offers` (local manual offer log)
- `PUT /api/ebay/operations/offers/:id` (local manual offer update)

### 3.2 Supported Actions

- Allowed actions for **buyer Best Offers** (when GraphQL `sell.offer` contract is verified): `accept`, `counter`, `decline`.
- Allowed action for **seller-initiated watcher offers** (ONLY if read-only probe confirms Production scope support): `send_watcher_offer`. Otherwise rejected at preview time with plain message `"Sending offers to watchers is not available yet."` and `0` outbound calls.

### 3.3 Preview Request & Response Contract (`POST /api/ebay/operations/offers/preview`)

**Request**:
```json
{
  "offer_id": "ofr_...",
  "action": "accept | counter | decline | send_watcher_offer",
  "counter_price": 45.00,
  "quantity": 1,
  "message": "Optional plain note to buyer"
}
```
- Validation: `offer_id` must belong to `auth.userId` (or `item_id` for `send_watcher_offer`); `counter_price` required and `> 0` for `counter` / `send_watcher_offer`; `counter_price` must be strictly below `list_price` for watcher offers; `message` sanitized, max 250 chars, zero internal SKU/lot/invoice leakage.

**Response (HTTP `200`, zero live writes)**:
```json
{
  "preview_token": "<base64url-payload>.<base64url-hmac-sha256>",
  "expires_at": "2026-12-29T17:05:00.000Z",
  "action": "accept",
  "offer_id": "ofr_...",
  "ebay_offer_id": "external-id-or-null",
  "ebay_listing_id": "336816297681",
  "item_id": "item-...",
  "effective_price": 42.00,
  "quantity": 1,
  "financials": {
    "gross_item_price": 42.00,
    "buyer_shipping_paid": 6.95,
    "gross_sale_total": 48.95,
    "ebay_selling_fee": 6.49,
    "platform_flat_fee": 0.40,
    "promoted_ad_fee": 1.26,
    "shipping_label_estimate": 6.50,
    "total_fees": 8.15,
    "cogs_landed_cost": 1.00,
    "net_proceeds": 34.30,
    "net_profit": 33.30,
    "margin_pct": 0.6803,
    "roi_pct": 33.30,
    "break_even_floor": 11.42,
    "floor_delta": 30.58,
    "below_floor": false
  },
  "action_fee_usd": 0.00,
  "warning_badge": null,
  "impact_summary": "Accept this offer for $42.00. Estimated net profit is $33.30 after eBay fees, ad fee, shipping estimate, and item cost.",
  "requires_confirmation": true
}
```
- All dollar fields anchored strictly to `computeFeeBreakdown` (`src/utils/feeEngine.js:89-160`) plus canonical floor precedence (`item.floor_price` -> `item.min_sell_price` -> `breakdown.breakEvenFloor`).
- When `below_floor === true`:
  - `warning_badge: "Below your break-even floor"`
  - `impact_summary` states the exact negative/loss dollar amount (e.g., `"This price is $4.20 below your break-even floor. Accepting would result in an estimated loss of $3.65."`).
  - Owner is **not** hard-blocked from overriding if they knowingly want to liquidate, but must explicitly confirm inside the modal with the red warning banner visible (no single-click bypass).
- Unlinked offers (no `item_id` / missing cost basis): still show `gross_item_price`, `action_fee_usd: 0.00`, and an explicit amber warning `"Cost and fee estimate incomplete because this offer is not linked to an inventory item."`
- Note on cost transparency: `action_fee_usd` is `$0.00` to view, counter, or decline; for `accept` (or a watcher offer that may be accepted), the exact estimated selling fee (`ebay_selling_fee + platform_flat_fee + promoted_ad_fee`) is shown prominently right before Confirm.

### 3.4 Signed `preview_token` & KV Idempotency

- **Preview token** (mirrors `functions/utils/webhookControl.js:192-267`):
  - HMAC-SHA256 signed with `env.JWT_SECRET`, constant-time signature comparison.
  - Payload claims: `{ v: 1, kind: 'ebay_offer_preview', user_id, offer_id, external_offer_id, ebay_listing_id, action, effective_price, quantity, below_floor, message_hash, iat, exp }`.
  - TTL: **5 minutes** (`300000` ms).
  - Bound to `auth.userId`, exact `offer_id`, exact `action`, exact `effective_price`, and `message_hash`, so a tampered counter price or cross-account token is rejected (`400` / `409` expired).
- **Idempotency key** (mirrors `functions/utils/webhookControl.js:269-298`):
  - Key stored in `env.RATE_LIMIT_KV` under `outpost_offer_idem:v1:${userId}:${idempotencyKey}`.
  - TTL: **10 minutes** (`600` seconds).
  - Also double-guard via `sync_audit` unique index `idx_sync_audit_idempotency` (`auction-schema.sql:954-960`) so an in-flight retry never calls eBay twice even across isolates.
  - On idempotent replay: return the cached result with `idempotent_replay: true` and **`0` outbound eBay calls**.
- **Pre-apply state guard**: Re-read the local `ebay_offers` row before calling eBay; if status is already `accepted`, `declined`, `expired`, or `withdrawn` (or `item.status === 'Sold'`), abort with HTTP `409` and plain message `"This offer is no longer open. Refresh to see the latest status."` (`0` outbound calls).

### 3.5 Apply Flow (`POST /api/ebay/operations/offers/apply`)

1. `requireAuth(request, env)` (cookie SSO).
2. Kill switch check (`EBAY_OFFERS_ACTIONS_ENABLED === 'false'` -> `503`).
3. Token-exact `capability_flags.offers` check (`403` `"Available after updating eBay permissions"`, `0` outbound calls).
4. Require `body.confirmed === true` (`400`).
5. Require non-empty `body.idempotency_key` (`<= 128` chars) (`400`).
6. Verify HMAC `preview_token` (signature, `kind === 'ebay_offer_preview'`, TTL 5 min, `user_id === auth.userId`).
7. Check KV idempotency cache; if hit, return cached payload with `idempotent_replay: true`.
8. Check local offer row is still actionable and belongs to `auth.userId`.
9. Write `sync_audit` **intent** row (`phase: 'intent'`, `direction: 'outpost_to_ebay'`, `ebay_offer_id`, `preview_token`, `idempotency_key`, `result: 'pending'`).
10. Execute single outbound eBay request with `AbortSignal.timeout(15000)`.
    - On timeout/network failure: write `sync_audit` outcome (`result: 'failed'`), do **not** mutate local `ebay_offers` status optimistically, return `504` plain copy `"eBay took too long to respond. Refresh offers before trying again."`
    - On upstream non-2xx: write `sync_audit` outcome (`result: 'failed'`), return `502` plain copy `"eBay could not complete this action right now. Nothing was changed."`
11. On verified eBay success:
    - Atomically update `ebay_offers` status/snapshots and insert `sync_audit` **outcome** row via `env.DB.batch(...)`.
    - For `accept`: do **not** prematurely mark `auction_items` as `'Sold'` (eBay Best Offer acceptance awaits buyer payment / Fulfillment order confirmation or webhook, keeping accounting exact). Show note: `"Offer accepted. Outpost will record the sale once the buyer pays."`
    - Cache result in KV idempotency key (10-min TTL).
    - Emit structured JSON log (Section 5.2).

---

## 4. Owner-Facing UX Inside Existing Sales Log > Offers

**Location**: `src/components/operations/OffersWatchlistTab.jsx` (inside `src/components/SalesLogView.jsx`, `OPS_TABS` unchanged at `5`, net tab change: `0`).

### 4.1 One-Line Plain-English Header

Replace the legacy warning box (`OffersWatchlistTab.jsx:120-134`) with a single concise header block answering what it is, what happens if clicked, and what it costs:

> **Buyer Offers** - Review offers from buyers, check your profit before responding, and send your reply to eBay. Viewing, countering, or declining costs **$0.00**; exact selling fees are previewed before you accept.

Controls in header:
- Primary on-demand button: **"Check eBay offers"** (triggers `POST /api/ebay/operations/offers/sync`; never auto-calls eBay on mount). Disabled with plain tooltip/note when permissions need updating.
- Secondary link: **"Open Seller Hub"** (external fallback).
- When `capability_flags.offers` is `false`, show calm info banner: **"Available after updating eBay permissions."** with a link to **Settings > Integrations & API** (zero raw scopes, zero API names).

### 4.2 Clear Section Separation (3 Distinct Groups)

Split the flat list into 3 clear sections (using existing dark slate/amber Outpost styling, mobile-friendly at 375px):

1. **Incoming buyer offers** (`status === 'open'` and buyer-initiated)
   - Action buttons (only when live offers are connected and verified): **Accept**, **Counter**, **Decline**.
   - Local-only rows (manually logged): **Edit**, **Mark handled**, **Open Seller Hub**.
   - Shows profit vs floor chip right on the row (green `"$33.30 profit"` / red `"$3.65 loss - below floor"`).
2. **Pending counters** (seller-sent counteroffers or watcher offers awaiting buyer reply)
   - Read-only pending badge `"Waiting for buyer"`, exact counter price, projected net profit, expiry timestamp (`formatEasternDateTime`).
3. **Watch & history** (local watchlist entries + resolved offers: `Accepted`, `Declined`, `Expired`, `Withdrawn`)
   - Collapsed by default when empty or > 5 rows (with expand toggle) so actionable buyer offers stay above the fold.
   - Retains the existing collapsible **"Log offer for floor check"** form so manual floor checks always work even without live eBay actions.

### 4.3 Plain-English Status Label Map (Zero Raw snake_case)

| Internal DB Status | Plain Owner Label | Badge Tone |
| :--- | :--- | :--- |
| `open` (incoming) | `Needs reply` | Amber |
| `countered` | `Counter sent` | Cyan |
| `accepted` | `Accepted` | Emerald |
| `declined` | `Declined` | Slate |
| `expired` | `Expired` | Slate |
| `withdrawn` | `Withdrawn` | Slate |

### 4.4 Confirm / Cancel Preview Modal (Zero Live Calls Without Preview)

Every mutating offer button (`Accept`, `Counter`, `Decline`, or `Send offer` if supported) opens an accessible in-app modal (`aria-modal="true"`, `role="dialog"`, `Escape` closes):

1. On open, calls `POST /api/ebay/operations/offers/preview` (shows spinner; on failure shows plain error and closes safely).
2. For **Counter**, lets the owner enter/adjust the counter price and click **"Preview counter"** to refresh the signed `preview_token` and exact fee/profit math whenever price changes.
3. Displays clean financial ledger table:
   - Offer / counter price
   - Buyer shipping paid (if any)
   - Gross sale total
   - Minus eBay selling fee (`ebay_selling_fee + platform_flat_fee`)
   - Minus ad fee (`promoted_ad_fee`)
   - Minus shipping label estimate (`shipping_label_estimate`)
   - **Estimated payout (`net_proceeds`)**
   - Minus item cost (`cogs_landed_cost`)
   - **Estimated profit (`net_profit`)** vs **Break-even floor (`break_even_floor`)**
4. Below-floor warning banner (red, high contrast) whenever `below_floor === true`:
   - **"Below your break-even floor"** + exact dollar shortfall.
5. Explicit action cost line:
   - Decline / Counter: `"Cost to send this response: $0.00"`
   - Accept: `"Cost to accept: $0.00 now. Estimated selling fees above apply when the buyer pays."`
6. Footer buttons:
   - **Cancel** (closes modal, discards token, `0` live writes)
   - **Confirm & send to eBay** (generates fresh `crypto.randomUUID()` `idempotency_key`, disables button while in flight, sends `confirmed: true`, `preview_token`, `idempotency_key`).
7. On double-click: button disabled synchronously via `useRef` / state + server KV idempotency guarantees single execution.

### 4.5 Forbidden Copy Checklist (Owner-Facing UI)

Zero occurrences allowed in rendered text inside `OffersWatchlistTab.jsx`:
- Raw scopes: `sell.offer`, `sell.negotiation`, `sell.negotiation.readonly`, `sell.inventory`
- API/protocol terms: `REST API`, `GraphQL`, `Trading API`, `XML`, `Negotiation API`, `Offer API`, `Best Offer API`
- HTTP / internal error codes: `400`, `401`, `403`, `409`, `502`, `503`, `504`, `OFFERS_SCOPE_REQUIRED`, `PREVIEW_TOKEN_*`
- Internal planning tags: `Phase 2.1`, `Phase 3B`
- Raw snake_case statuses or placeholders: `manual_best_offer`, `negotiation_api`, `buyer_user`, `ebay_offers`, `open`, `countered` (always use mapped plain labels).
- Literal em dashes (U+2014).

---

## 5. Persistence, Observability, ADR, Tests & Rollback Plan

### 5.1 D1 Migration Necessity Check (`ebay_offers`)

Current `ebay_offers` (`auction-schema.sql:1284-1317`):
- **Can cover zero-migration local/MVP?** Almost, **except** for two real structural gaps if live Offer API sync is enabled:
  1. `source CHECK(source IN ('manual_best_offer', 'negotiation_api'))` does **not** permit `'ebay_offer_api'` (storing GraphQL buyer Best Offers under `'negotiation_api'` would mislabel the data source).
  2. There are no columns to distinguish **direction** (`incoming` vs `outbound`), store **counter_price** separately from the buyer's original `offer_price`, persist `last_synced_at`, or snapshot exact `shipping_est_snapshot` / `fees_snapshot` / `ad_fee_snapshot` / `net_proceeds_snapshot` returned by eBay/preview.
- **Note on `sync_audit`**: **Zero migration needed.** `sync_audit` already supports `ebay_offer_id`, `preview_token`, `idempotency_key`, `payload_hash`, `changes_json`, and `result`.

**Two explicit options**:
- **Option A (Zero-Migration Phase 2.1a - Recommended if shipping read-only / preview first before GraphQL schema probe completes)**: Keep `ebay_offers` untouched at `43` tables; store transient sync metadata in `RATE_LIMIT_KV`. Only manual entries and verified existing statuses persist in D1.
- **Option B (Additive Migration `0032_ebay_offers_phase21.sql` - Recommended once live `sell.offer` GraphQL sync is approved)**:
  - Because SQLite `CHECK` constraints cannot be altered in place, rebuild `ebay_offers` inside a migration transaction using standard D1 table-copy pattern (`ebay_offers_new` -> copy rows -> drop old -> rename -> recreate 3 indexes):
    - Expand `source CHECK(source IN ('manual_best_offer', 'negotiation_api', 'ebay_offer_api'))`.
    - Add nullable/defaulted additive columns: `direction TEXT NOT NULL DEFAULT 'incoming' CHECK(direction IN ('incoming', 'outbound'))`, `counter_price REAL`, `thread_id TEXT`, `shipping_est_snapshot REAL`, `fees_snapshot REAL`, `ad_fee_snapshot REAL`, `net_proceeds_snapshot REAL`, `last_synced_at TEXT`.
  - **Mandatory D1 remote safety sequence** (per workspace rules):
    1. Record Cloudflare D1 Time Travel bookmark before applying.
    2. Apply `migrations/0032_ebay_offers_phase21.sql` locally first and run full test suite.
    3. Require explicit owner approval before remote execute on `outpost-db`.
    4. Run `PRAGMA foreign_key_check;` and verify row counts match pre-migration snapshot.
    5. `git add -f migrations/0032_ebay_offers_phase21.sql` and update `auction-schema.sql`.
  - **Migration rollback**: Restore from Time Travel bookmark (or run reverse rebuild dropping added columns if zero `'ebay_offer_api'` rows exist).

**Audit operation constants to add in `functions/utils/syncModel.js`** (no migration required):
- `OFFER_SYNCED: 'offer_synced'` (`"Offers refreshed from eBay"`)
- `OFFER_ACCEPTED: 'offer_accepted'` (`"Buyer offer accepted"`)
- `OFFER_COUNTERED: 'offer_countered'` (`"Counteroffer sent"`)
- `OFFER_DECLINED: 'offer_declined'` (`"Buyer offer declined"`)
- `OFFER_SENT_WATCHERS: 'offer_sent_watchers'` (`"Offer sent to watchers"`)

### 5.2 Structured JSON Observability Contract

Emit single-line JSON logs via `console.log` / `console.warn` matching Phase 2.3 and 2.5 conventions:

```json
{
  "event": "ebay_offer_action",
  "scope": "ebay_offers",
  "correlation_id": "uuid",
  "action": "sync | preview | accept | counter | decline | send_watcher_offer",
  "outcome": "ok | ungranted | disabled | previewed | applied | idempotent_replay | conflict | error | timeout",
  "below_floor": false,
  "ebay_http_status": 200,
  "duration_ms": 412,
  "offer_count": 3
}
```
- **Strictly excluded from logs**: `buyer_handle`, buyer message body, OAuth tokens, cookies, `JWT_SECRET`, `preview_token`, `idempotency_key` raw secret values, API keys, or raw upstream eBay payloads.
- Always propagate `request.correlationId || request.headers.get('x-correlation-id') || crypto.randomUUID()` into API responses and `sync_audit` notes where appropriate.

### 5.3 ADR-0003 (To Create on Approval)

- **Path**: `docs/adr/0003-offers-api-boundaries-and-floor-guardrails.md`
- **Proposed title**: `ADR-0003: Offers API Scope Boundaries, Preview-Before-Apply Floor Guardrails, and Zero-New-Tab Merge`
- **Decisions to record**:
  1. Strict separation of `sell.offer` (GraphQL buyer Best Offers), `sell.inventory` (SKU listing offers), and `sell.negotiation` (absent from 18-scope Production contract); zero Trading XML.
  2. Read-only Production probe required before enabling live GraphQL mutations or watcher offers.
  3. On-demand sync (zero auto-fetch on tab load), token-exact gating (`capability_flags.offers`), `"Available after updating eBay permissions"` with `0` outbound calls.
  4. Preview-before-apply with 5-min user-bound HMAC `preview_token`, `computeFeeBreakdown` payout math, explicit below-floor warning, 10-min KV `idempotency_key`, `EBAY_OFFERS_ACTIONS_ENABLED` kill switch, and `sync_audit` intent/outcome rows.
  5. Do not auto-mark `auction_items` as `'Sold'` on Best Offer accept (wait for payment/Fulfillment confirmation).
  6. Merge strictly inside existing **Sales Log > Offers** (`OffersWatchlistTab.jsx`, net tab change `0`).
- **Rejected alternatives to record**:
  - Using legacy Trading XML (`GetBestOffers` / `RespondToBestOffer`): violates Outpost zero-Trading-XML invariant.
  - Assuming `sell.inventory` grants `/sell/negotiation/v1/*` or requesting `sell.negotiation` blindly: risks `invalid_scope` errors and violates token-exact scope discipline.
  - Hard-blocking below-floor offers without override: prevents intentional liquidation of stale inventory; explicit warning + confirmation preserves owner control.
  - Auto-fetching live eBay offers on Sales Log mount: wastes API quota and slows tab switches.
  - Auto-marking an item `'Sold'` immediately on `acceptOffer`: risks false revenue if buyer fails to pay.
  - Adding a new top-level or Sales Log tab for Offers: violates the zero-new-tab merge rule.
  - Single-click Accept/Counter/Decline without preview modal: unacceptable risk of accidental money-affecting actions.

### 5.4 Implementation Test & Gate Plan

Add `tests/phase21-offers-management.test.js` covering:
1. Scope gating: ungranted token (`sell.inventory` without `sell.offer`, and `sell.offer.readonly` if ever tested) returns `"Available after updating eBay permissions"` with **`0` outbound fetch calls** across `GET /offers`, `POST /offers/sync`, `POST /offers/preview`, `POST /offers/apply`, while still returning existing local D1 rows.
2. Token-exact isolation: `sell.offer` does not satisfy `hasSellNegotiationReadScope`; `watcher_offers` stays gated off unless verified.
3. Preview math accuracy: verifies `gross_sale_total`, `ebay_selling_fee`, `platform_flat_fee`, `promoted_ad_fee`, `shipping_label_estimate`, `net_proceeds`, `net_profit`, `break_even_floor`, `floor_delta`, and `below_floor` match `computeFeeBreakdown` down to `$0.01`, including buyer-paid shipping and zero-COGS Vine items.
4. Preview token enforcement: rejects missing, tampered, cross-user, wrong-price, wrong-action, and expired (`>5m`) `preview_token` with `0` outbound eBay calls.
5. Confirmation & idempotency: rejects `confirmed !== true`; double submit with identical `idempotency_key` executes eBay fetch **exactly once** and returns `idempotent_replay: true` on the second call.
6. Kill switch: `EBAY_OFFERS_ACTIONS_ENABLED='false'` blocks `apply` (`503`) with `0` outbound calls while keeping `GET` and `preview` working.
7. State & audit safety: rejects `apply` when local offer is already closed or item is `Sold`; verifies `sync_audit` writes both `intent` and `outcome` rows; verifies `accept` does **not** mark `auction_items` as `'Sold'`.
8. Zero-Trading-XML & Insights guardrails: asserts zero Trading XML calls and zero Marketplace Insights calls/imports.
9. Plain-English UI static scan: asserts `OffersWatchlistTab.jsx` renders zero raw scope names, API names, HTTP status codes, raw snake_case statuses, internal error codes, or literal em dashes, and `SalesLogView.jsx` keeps `OPS_TABS.length === 5`.
10. Logging redaction test: asserts structured JSON logs contain `correlation_id` and `outcome` with zero `buyer_handle`, message text, tokens, or `preview_token`.

Implementation verification gates (run inside `e:/TechTrekGT/outpost`):
- `npm run docs:api` (verify `154 -> 157` routes in `docs/v1-api-reference.md`)
- `npm run lint` (0 syntax, em-dash, secret, D1 SQL, or Insights-guard errors)
- `npm test` (full suite + `tests/phase21-offers-management.test.js` passing, exact counts reported)
- `npm run build`
- `npx wrangler deploy --dry-run`
- Deploy only after explicit review + passing gates (and D1 Time Travel backup + owner approval if Option B migration `0032` is selected).

### 5.5 Rollback & Kill-Switch Plan

1. **Instant kill switch (no redeploy required if changed in Worker vars / dashboard, or 1-line `wrangler.jsonc` deploy)**: Set `EBAY_OFFERS_ACTIONS_ENABLED="false"` to halt all live `POST /api/ebay/operations/offers/apply` calls immediately while keeping local tracking and previews functional.
2. **Code rollback**: Revert to previous known-good Worker version (`d3efdffe-5a67-41cb-b613-a382d238160e` or latest pre-Phase-2.1 deploy) via `npx wrangler rollback`.
3. **Database rollback**:
   - Under Option A (zero migration): nothing to roll back in D1.
   - Under Option B (`0032_ebay_offers_phase21.sql`): restore `outpost-db` from the pre-migration Time Travel bookmark (or revert via downward migration if no `'ebay_offer_api'` rows exist).
4. **Live eBay safety**: Because Phase 2.1 never auto-accepts, auto-counters, or auto-declines offers and enforces `confirmed: true`, rollback leaves zero background automation running.

---

## 6. Open Decisions for Owner Review Before Implementation

1. **Live Production `sell.offer` & `/sell/negotiation/v1` Read-Only Probe**: Approve running a one-time read-only check against Production eBay (zero mutations) to confirm (a) exact GraphQL Offer API schema/access under `sell.offer`, and (b) whether `GET /sell/negotiation/v1/find_eligible_items?limit=1` succeeds under the 18-scope token or returns a scope error.
2. **D1 Migration Choice**: Start with **Option A (zero migration)** until the read-only probe confirms live payload fields, or approve **Option B (additive Migration `0032_ebay_offers_phase21.sql` with table rebuild + Time Travel bookmark)** up front so `direction`, `counter_price`, `source='ebay_offer_api'`, and fee snapshots are persisted cleanly?
3. **Stale Floor Docstring vs Formula (`functions/utils/auction.js:303-345` & `src/utils/pricingMetrics.js:12`)**: Should Phase 2.1 keep the current executable formula (where buyer-paid shipping offsets `costBasis` by `buyerShipping * (1 - feePct)`) and update the stale comments in a separate micro-fix, or change the business rule so buyer-paid shipping never offsets the floor? (Important: changing the formula affects floors app-wide.)
4. **Initial Kill-Switch Default**: Ship Phase 2.1 with `EBAY_OFFERS_ACTIONS_ENABLED="false"` in `wrangler.jsonc` until the first read-only sync and preview pass visually in Production, then flip to `"true"`? (Recommended: yes.)
5. **Counteroffer Message Templates**: Keep the optional buyer message field blank by default (plain 250-char text input), or include 2-3 short preset phrases (e.g., `"Thanks for your offer! Here is the best price I can do."`)?

---

Plan created. Waiting for user review.
