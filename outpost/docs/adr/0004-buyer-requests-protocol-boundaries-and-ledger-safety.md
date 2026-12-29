# ADR-0004: Buyer Requests Inbox Protocol Boundaries, Preview Guardrails, and Ledger Safety

- **Date**: 2026-12-29
- **Status**: Accepted (Tranche 2.6A and Tranche 2.6B implemented; Migration 0032 + strictly read-only live sync adapters active; mutating actions remain behind `EBAY_BUYER_REQUESTS_ACTIONS_ENABLED="false"`)
- **App**: TechTrekGT - Outpost Tracker (`e:/TechTrekGT/outpost`)

## Context

Outpost's existing **Sales Log > Returns & Cancels** tab (`src/components/operations/ReturnsCasesTab.jsx`) displayed raw capability jargon (`Post-Order Return Search unavailable`, `Missing Scope or App Approval`), API family names (`eBay Fulfillment`, `eBay Finances`, `eBay Post-Order`), and a flat case list without deadline sorting, independent per-family permission checks, or preview-before-apply response guardrails. `SalesLogView.jsx:153-154` also interpolated raw snake_case capability strings into `opsBanner`, and `attentionEngine.js:1812` embedded `buyer_handle` in `evidence_json`.

With TechTrekGT's Production 18-scope contract (`docs/adr/0001-ebay-oauth-reconsent-and-marketplace-insights-guardrail.md`), all four buyer-request scopes are granted independently: `sell.return`, `sell.cancellation`, `sell.inquiry`, and `sell.payment.dispute` (never an unverified shortened dispute scope alias).

## Decisions

1. **Strict Protocol & Auth Header Separation (Live Read-Only Sync in Tranche 2.6B)**:
   - eBay Post-Order API v2 (`sell.return`, `sell.cancellation`, `sell.inquiry`) uses `https://api.ebay.com/post-order/v2/{return,cancellation,inquiry}/search` with `Authorization: IAF <user_token>` (not `Bearer`) and `X-EBAY-C-MARKETPLACE-ID: EBAY_US`, bounded by `AbortSignal.timeout(15000)`.
   - eBay Sell Fulfillment Payment Dispute API uses **`https://apiz.ebay.com/sell/fulfillment/v1/payment_dispute_summary`** (NOT `api.ebay.com`, which returns HTTP 404), gated strictly on `sell.payment.dispute`, with `Authorization: Bearer <user_token>` and `AbortSignal.timeout(15000)`.
   - Production probe results confirmed: Post-Order v2 `IAF` returns HTTP `200`, `apiz.ebay.com` Fulfillment Payment Disputes `Bearer` returns HTTP `200`, and Migration `0032_buyer_requests_inbox.sql` expands `ebay_post_order_cases` CHECK constraints to accept `'inquiry'`, `'post_order_cancel'`, `'post_order_inquiry'`, and `'fulfillment_payment_dispute'`.
   - Legacy Trading XML remains explicitly forbidden. Production Marketplace Insights remains structurally blocked (`0` outbound fetch calls).
   - Live mutating Post-Order/Dispute action calls are not wired in Tranche 2.6B; `POST /api/ebay/operations/buyer-requests/apply` remains fail-closed behind `EBAY_BUYER_REQUESTS_ACTIONS_ENABLED="false"`.
2. **Migration 0032 (`migrations/0032_buyer_requests_inbox.sql`)**:
   - Table-copy rebuild of `ebay_post_order_cases` preserving all existing rows, foreign key cascade, and both indexes (`idx_ebay_cases_user_status`, `idx_ebay_cases_user_order`).
   - Expands `case_type` CHECK to include `'inquiry'` and `case_source` CHECK to include `'post_order_cancel'`, `'post_order_inquiry'`, and `'fulfillment_payment_dispute'`.
   - Coordinates migration numbering with deferred Phase 2.1B `ebay_offers` migration (which takes `0033`).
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
- `EBAY_BUYER_REQUESTS_ACTIONS_ENABLED` remains `"false"` in `wrangler.jsonc`; `POST /api/ebay/operations/buyer-requests/apply` remains fail-closed; `outpost-db` remains at `43` tables with Migration `0032` live.
- `docs/_plans/phase26-buyer-requests-inbox.md` is retired (deleted) now that ADR-0004 and `docs/03_features.md` capture all permanent decisions. `docs/_plans/phase21-offers-management.md` is retained for Tranche 2.1B (Migration `0033`).
