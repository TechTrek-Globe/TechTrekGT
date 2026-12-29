# ADR-0002: Webhook Pause Persistence, Paused-Mode Compliance, and Subscription Guardrails

- **Date**: 2026-12-29
- **Status**: Accepted (deployed in `techtrek-outpost` Version ID `d3efdffe-5a67-41cb-b613-a382d238160e`)
- **App**: TechTrekGT - Outpost Tracker (`e:/TechTrekGT/outpost`)

## Context

Phase 2.5 adds three capabilities to Outpost's existing webhook surface inside `WebhookStatusCard.jsx` (**Settings > Integrations & API**, net tab change: `0`):
1. An automation off switch (**"Pause automatic updates"**) that halts automatic item/sale/alert mutations without breaking eBay endpoint verification or privacy compliance.
2. Plain-English last-run freshness status and D1-only delivery error alerting (`WEBHOOK_DELIVERY_ERRORS`), plus a fix for the unverified flood-count filter in `functions/api/ebay/webhook-status.js`.
3. Gated topic subscription management via eBay's Commerce Notification API (`commerce.notification.subscription`) with preview-before-apply confirmation.

## Decisions

1. **Encapsulated KV Pause State (Option A, Zero D1 Migration)**:
   - Store per-user pause state in existing `env.RATE_LIMIT_KV` under `outpost_webhook_control:v1:${userId}` via `functions/utils/webhookControl.js` (`{ paused, paused_at, paused_by, reason, correlation_id, updated_at }`).
   - Fail open to unpaused with a structured warning log (`webhook_control_kv_read_error`) on transient KV read errors so a KV hiccup cannot silently drop sales.
   - Keep `pull_ebay_listings_cache` (15-min cached modal/manual listing lookups) and `ebay_auto_sync` (Scheduled Pull) separate from the webhook pause switch.
2. **Paused-Mode eBay Health & Compliance Invariant**:
   - `GET /api/ebay/webhook` stays strictly free of per-user paused state (challenge handshake and generic health check only).
   - Cryptographic verification, replay-window checks, and `MARKETPLACE_ACCOUNT_DELETION` compliance processing are never paused.
   - Verified non-duplicate `ITEM_SOLD` and `ORDER_PAYMENT_STATUS` events resolve the owning item's `user_id` first; when paused, they skip all `auction_items`, `auction_sales`, and `auction_market_alerts` mutations, record `webhook_events.processing_outcome = 'skipped_paused'` (`http_status = 200`), mark legacy `ebay_webhook_events.processed = 1` with a plain skip note, return HTTP `200` within eBay's 3-second SLA, and emit `webhook_skipped_paused` with `correlation_id`.
3. **Preview-Before-Apply Subscription Mutation Contract**:
   - All `/api/webhooks/subscriptions*` routes require session auth and token-exact `commerce.notification.subscription` scope checks. Ungranted read requests return HTTP `200` with `"Available after updating eBay permissions"` and `0` outbound eBay calls.
   - `GET /api/webhooks/subscriptions` and `POST /api/webhooks/subscriptions/preview` execute zero live writes.
   - `MARKETPLACE_ACCOUNT_DELETION` is strictly read-only and cannot be disabled or deleted.
   - `POST /api/webhooks/subscriptions/apply` enforces the kill switch (`env.EBAY_WEBHOOK_SUBSCRIPTIONS_ENABLED !== 'false'`), explicit `confirmed: true`, a 5-minute user-bound HMAC-SHA256 `preview_token`, and a 10-minute KV `idempotency_key`, with `AbortSignal.timeout(15000)` on outbound fetches.
4. **Verified-Only Flood Filter & D1-Only Error Alerting**:
   - Fixed `functions/api/ebay/webhook-status.js` flood-count SQL to include `AND verification_status = 'verified'`.
   - Added D1-only (`+0` subrequests) Attention rule `WEBHOOK_DELIVERY_ERRORS` (`51 -> 52` rules), firing when not paused and `errors_60m >= 3`, auto-clearing below `3`.
5. **Zero-New-Tab Plain-English UI**:
   - Merged all controls into existing `src/components/WebhookStatusCard.jsx` inside **Settings > Integrations & API** (`TABS` remains at `5`).
   - Primary UI copy presents one-line what it is / what happens / `$0.00` cost, plain status badges, `"Pause automatic updates"`, `"Available after updating eBay permissions"`, and zero raw topic URIs, `ITEM_SOLD`, `HMAC`, `ECDSA`, `signature_scheme`, `api_version`, raw scope names, API names, or HTTP status codes.
   - Replaced raw `ITEM_SOLD` text in `src/components/DelistPendingAlert.jsx` with plain English.

## Rejected Alternatives

- **Additive D1 Migration `0032` on `outpost_sync_settings` for pause state**: rejected for Phase 2.5 because `RATE_LIMIT_KV` is already bound, keeps the release zero-migration, and `functions/utils/webhookControl.js` isolates storage for a single-file swap if strong SQLite consistency is ever needed later.
- **Fail-closed on transient KV read error**: rejected because a transient KV outage would silently skip real sales.
- **Sharing pause switch with `pull_ebay_listings_cache` or `ebay_auto_sync`**: rejected because `pull_ebay_listings_cache` is an interactive read-only pairing lookup cache, and Scheduled Pull already has its own toggle.
- **Returning HTTP 503 when webhooks are paused**: rejected because eBay treats sustained non-200 responses as endpoint failure and can disable the destination.
- **Replaying skipped events blindly on resume**: rejected to avoid stale overwrites or double-sale races; resume banner guides the owner to run Pull from eBay to catch up safely.
- **Adding a new Settings tab for webhook subscriptions**: rejected under the zero-new-tab merge rule.
- **Auto-fetching live eBay subscriptions on Settings mount**: rejected to keep Settings loads fast and avoid unnecessary outbound API calls (`Check update topics` is explicit on demand).

## Consequences

- Route table expands from `150` to `154` routes (`docs/v1-api-reference.md` regenerated via `npm run docs:api`).
- Attention rules expand from `51` to `52`.
- Zero D1 schema changes (`outpost-db` remains at `43` tables), zero `wrangler.jsonc` edits, and Production Marketplace Insights remains structurally blocked (`0` outbound fetch calls).
