# ADR-0004: Buyer Requests Inbox Protocol Boundaries, Preview Guardrails, and Ledger Safety

- **Date**: 2026-12-29
- **Status**: Accepted (Tranche 2.6A implemented; live Post-Order v2 / Payment Dispute adapters and 4-call Production probe deferred to Tranche 2.6B)
- **App**: TechTrekGT - Outpost Tracker (`e:/TechTrekGT/outpost`)

## Context

Outpost's existing **Sales Log > Returns & Cancels** tab (`src/components/operations/ReturnsCasesTab.jsx`) displayed raw capability jargon (`Post-Order Return Search unavailable`, `Missing Scope or App Approval`), API family names (`eBay Fulfillment`, `eBay Finances`, `eBay Post-Order`), and a flat case list without deadline sorting, independent per-family permission checks, or preview-before-apply response guardrails. `SalesLogView.jsx:153-154` also interpolated raw snake_case capability strings into `opsBanner`, and `attentionEngine.js:1812` embedded `buyer_handle` in `evidence_json`.

With TechTrekGT's Production 18-scope contract (`docs/adr/0001-ebay-oauth-reconsent-and-marketplace-insights-guardrail.md`), all four buyer-request scopes are granted independently: `sell.return`, `sell.cancellation`, `sell.inquiry`, and `sell.payment.dispute` (never an unverified shortened dispute scope alias).

## Decisions

1. **Strict Protocol & Auth Header Separation (Deferred Live Wiring to Tranche 2.6B)**:
   - eBay Post-Order API v2 (`sell.return`, `sell.cancellation`, `sell.inquiry`) requires `Authorization: IAF <user_token>` (not `Bearer`) with `X-EBAY-C-MARKETPLACE-ID: EBAY_US`.
   - eBay Sell Fulfillment Payment Dispute API (`/sell/fulfillment/v1/payment_dispute*`, gated strictly on `sell.payment.dispute`) requires `Authorization: Bearer <user_token>`.
   - Legacy Trading XML remains explicitly forbidden. Production Marketplace Insights remains structurally blocked (`0` outbound fetch calls).
   - Live mutating adapters and the 4-call read-only Production probe are deferred to Tranche 2.6B after owner re-consent.
2. **Option A Zero-Migration Tranche 2.6A**:
   - Keep `outpost-db` at `43` tables with zero D1 schema migrations in Tranche 2.6A.
   - Defer additive/rebuild Migration `0032` (extending `ebay_post_order_cases` CHECK constraints for `'inquiry'`, `'post_order_cancel'`, `'post_order_inquiry'`, `'fulfillment_payment_dispute'`) to Tranche 2.6B, coordinating numbering with deferred Phase 2.1B `ebay_offers` migration.
3. **Independent 4-Family Capability Gating & Preview-Before-Apply (`functions/utils/buyerRequestControl.js`)**:
   - Evaluate `returns`, `cancellations`, `inquiries`, and `payment_disputes` independently using token-exact helpers in `functions/utils/ebayScopes.js` so partial grants work cleanly. Ungranted families return plain `"Available after updating eBay permissions"` with `0` outbound eBay calls while local D1 rows remain readable.
   - Add `3` session-authenticated routes (`157 -> 160`): `POST /api/ebay/operations/buyer-requests/sync`, `POST /api/ebay/operations/buyer-requests/preview`, and `POST /api/ebay/operations/buyer-requests/apply` (all normalized under `/api/v1/...` automatically by `src/worker.js`).
   - Preview anchors financial impact (`refund_amount`, `estimated_fee_credit`, `unrecovered_shipping_loss`, `original_net_profit`, `projected_net_profit`, `net_profit_impact`, `estimate_complete`) to existing sale/recon/fee helpers, includes deadline urgency warnings, sets `action_fee_usd: 0.00` and `requires_confirmation: true`, and issues a 5-min user-bound HMAC-SHA256 `preview_token`.
   - Apply enforces default kill switch `EBAY_BUYER_REQUESTS_ACTIONS_ENABLED="false"` (`503`), token-exact family scope (`403`), `confirmed: true` (`400`), 10-min `RATE_LIMIT_KV` `idempotency_key` replay (`0` outbound calls), closed-case/state-change checks (`409`), `sync_audit` intent/outcome rows (`BUYER_REQUEST_RESPONDED`), and fails closed (`503`) while the Tranche 2.6B adapter is pending.
4. **Zero Silent Ledger Mutation & Seller Hub Chargeback Evidence Deferral**:
   - Live buyer-request actions update only `ebay_post_order_cases` status metadata. They never auto-delete `auction_sales` or overwrite `auction_items.status`; owners reconcile returns/cancellations/refunds explicitly through `ReturnReconcilePreviewModal.jsx`.
   - Chargeback binary evidence uploads stay linked to eBay Seller Hub for v1 to avoid storing sensitive chargeback files in Workers or D1.
5. **500-Char Message Note Blocking & Structured Log Redaction**:
   - Validate optional buyer message notes up to `500` chars and **block** (never silently strip) internal SKU/lot/invoice numbers, emails, phone numbers, and street addresses with a plain-English error.
   - Emit single-line JSON logs (`scope: 'ebay_buyer_requests'`, `correlation_id`, `request_family`, `action`, `outcome`, `duration_ms`) using a strict allowlist; never log `buyer_handle`, buyer name, address, message body, evidence files, tokens, cookies, or `preview_token`.
6. **D1-Only Deadline Attention Rules & Pre-Existing Leak Cleanup**:
   - Add `BUYER_REQUEST_DEADLINE_OVERDUE` and `BUYER_REQUEST_DEADLINE_SOON` (`52 -> 54` rules, `+0` subrequests) targeting `tab: 'returns'`.
   - Remove `buyer_handle` from `OPEN_RETURN_OR_CANCEL_ACTION` `evidence_json`, update `"Sales > Returns"` copy to `"Sales Log > Returns & Cancels"`, clean `SalesLogView.jsx` `opsBanner`, and replace API/scope labels in `orderFormatting.js`.
7. **Zero-New-Tab Plain-English UI**:
   - Merge strictly into existing **Sales Log > Returns & Cancels** (`OPS_TABS` stays at `5`, net tab change: `0`) with one-line what/happens/costs `$0.00` header, 4 independent family pills, on-demand `"Check eBay requests"` button, 3 sections (`Action needed` sorted by soonest deadline, `Waiting on buyer or eBay`, `Resolved history`), and accessible Confirm / Cancel preview modal.

## Rejected Alternatives

- **Using legacy Trading XML for returns/cancellations/inquiries**: rejected under Outpost's zero-Trading-XML invariant.
- **Using `Bearer` auth for Post-Order v2**: rejected because Post-Order v2 requires `IAF` for OAuth tokens and returns HTTP 401 with `Bearer`.
- **Single combined `inbox` gate for all 4 families**: rejected because it prevents partial-permission graceful degradation.
- **Silently stripping PII/SKU from buyer notes instead of blocking**: rejected so the owner explicitly reviews and approves final wording before sending.
- **Auto-deleting `auction_sales` or resetting `auction_items.status` on refund/cancellation apply**: rejected to prevent silent ledger corruption before items return or Finances fees settle.
- **Storing chargeback binary evidence files in Workers/D1 in v1**: rejected in favor of Seller Hub evidence upload links.
- **Adding a new top-level or Sales Log tab**: rejected under the zero-new-tab merge rule.

## Consequences

- Route table expands from `157` to `160` routes (`docs/v1-api-reference.md` regenerated via `npm run docs:api`).
- Attention rules expand from `52` to `54`.
- `EBAY_BUYER_REQUESTS_ACTIONS_ENABLED` defaults to `"false"` in `wrangler.jsonc`; `outpost-db` remains at `43` tables.
- `docs/_plans/phase26-buyer-requests-inbox.md` and `docs/_plans/phase21-offers-management.md` are retained on disk for Tranches 2.6B and 2.1B.
