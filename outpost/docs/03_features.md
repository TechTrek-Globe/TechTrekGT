# Outpost Features Documentation

Current-state feature reference for Outpost Tracker (`/outpost/`). Superseded 2026-12 tranches, hotfixes, Trading XML migration notes, deleted components (`ListingCopyModal`, `ListingCopySections`), and old 7-tab/5-tab iteration logs are archived verbatim in `docs/archive/features-2026-12.md`. For active deploy/open-issue state, see `docs/04_state.md`.

## Core eBay Sell APIs Reference & Protocol Matrix

Outpost integrates with the Core 6 eBay Sell API families (zero Trading XML; all writes use Sell Inventory / Fulfillment / Account / Marketing REST).

| API Area | Primary Function | Key Endpoints & Required Scopes |
| :--- | :--- | :--- |
| Inventory API | Listings, stock, aspects, condition, images, offers, minimal price/qty updates | `/sell/inventory/v1/inventory_item`, `/sell/inventory/v1/offer`, `/sell/inventory/v1/bulk_update_price_quantity` (`sell.inventory`, `sell.inventory.readonly`) |
| Fulfillment API | Orders, buyer shipping addresses, tracking uploads, sold-item reconciliation | `/sell/fulfillment/v1/order`, `/sell/fulfillment/v1/order/{id}/shipping_fulfillment` (`sell.fulfillment`, `sell.fulfillment.readonly`) |
| Finances API | Final Value Fees, promoted ad fees, shipping labels, voided-label netting, payouts | `/sell/finances/v1/transaction`, `/sell/finances/v1/payout` (`sell.finances`, `sell.finances.readonly`) |
| Analytics API | Listing traffic (impressions, views, CTR, conversion), seller standards | `/sell/analytics/v1/traffic_report`, `/sell/analytics/v1/customer_service_metric` (`sell.analytics.readonly`) |
| Account API | Fulfillment, return, and payment policies | `/sell/account/v1/fulfillment_policy`, `/sell/account/v1/return_policy`, `/sell/account/v1/payment_policy` (`sell.account`, `sell.account.readonly`) |
| Marketing API | Promoted Listings Standard ad rates and campaigns | `/sell/marketing/v1/ad_campaign`, `/sell/marketing/v1/ad_campaign/{id}/ad` (`sell.marketing`, `sell.marketing.readonly`) |

### Analytics Query Constraints & Quota
- `date_range` must be nested inside `filter`: `filter=marketplace_ids:{EBAY_US},listing_ids:{ID},date_range:[YYYYMMDD..YYYYMMDD]`.
- Query boundaries use Pacific Time (`America/Los_Angeles`) with a 1-day reporting lag (ending T-1); current/future dates trigger eBay error `50018`.
- Daily quota is 100 calls per rolling 24h (resets midnight Pacific). `ingestListingTraffic` batches up to 200 listing IDs per store sync call and tracks usage in `outpost_sync_history` (`sync_type = 'ebay_analytics'`), exposed via `GET /api/ebay/analytics?quota_only=1` and `payload.quota`.
- Range coverage verifies `rows.length >= rangeDays && oldestRowDate <= startYMD` across 30/60/90d windows; total impressions prioritize `TOTAL_IMPRESSION_TOTAL` and views use `Math.max(directViews, sourceSum)`.

### OAuth & Resilience Protocol
- Confirm required scope exists in `ebay_oauth_tokens` before calling Sell APIs; keep refresh tokens intact on HTTP `429` or transient timeouts; purge dead rows on `refreshExp < now` or HTTP `400`/`401` refresh failure.
- All outbound fetches enforce strict timeouts (`fetchWithTimeout`, 15s default, structured `504 TimeoutError`).
- `last_ebay_sync_at` advances only on `status = 'success'`; partial/failed runs preserve the prior timestamp and log item-level breakdowns in `outpost_sync_history`.
- Webhook ingestion (`POST /api/ebay/webhook`) deduplicates via `ebw_${notificationId}` with `INSERT OR IGNORE`, rejects malformed payloads with HTTP `400`, and supports `/api/v1/*` versioned endpoints.

## Navigation, Design System & Inventory Grid

- **Global Command Palette (`Cmd+K` / `Ctrl+K`)**: `CommandPaletteProvider` + `AppLayout` provide fuzzy search across views, quick actions, and debounced (250ms) remote SKU lookup (`GET /api/items/enriched?q=...&limit=8`) with `AbortController`, memory cache, keyboard navigation, and `aria-modal="true"`.
- **Design System (`src/index.css`, `tailwind.config.js`)**: `:root` RGB channel variables (`--color-brand-50` through `--color-brand-900`) consumed via Tailwind `<alpha-value>` modifiers for brand utilities, glass cards, and focus/glow styles.
- **Inventory vs Sales Log Separation**: Active inventory views (`InventoryDataGrid`, `InventoryHubView`, `InventoryCommandBar`, `GET /api/items/enriched`) exclude `'Sold'` rows by default (`include_sold=true` for historical queries). Completed transactions live in `SalesLogView`.
- **Status Quick Tabs & Priority Sort**: `STATUS_TABS` (`All`, `Listed`, `Available`, `Kept for Self`) stay two-way synced with `#inventory-status-filter` and backed by `serverStatusCounts`. Default All-status sort clusters by `STATUS_PRIORITY_RANK` (`listed` -> `available` -> `kept for self` -> `draft` -> `unsold` -> `returned`), then `created_at DESC`, matching server-side `STATUS_CASE_SQL`.
- **Sticky Thumbnail & Actions Geometry**: `actions` (`minWidth: 195px`, left `0`), `image` (`44px`, shared `PREVIEW_CACHE`), and `item_name` use synchronized sticky offsets. Left-side `CircleDollarSign` triggers `InventoryPricingTooltip` (right-anchored when `rect.left < 400`); right-side price cells remain clean for inline editing.
- **Inline Grid Editing (`InlineEditableCell.jsx`, `SalesLogView.jsx`)**: Double-click/`Enter` edits inline, `Tab` commits and advances, `Escape` cancels, optimistic deltas recalculate via `computeSaleMetrics` with rollback on failed `PUT /api/sales/:id`, mobile (`<640px`) delegates to the edit modal.
- **Error Isolation (`ErrorBoundary`, `apiFetch`)**: `DashboardView` renders explicit error/retry states on load failure; `apiFetch` throws on `data.success === false` even at HTTP `200`, uses `cache: 'no-store'`, hydrates errors from `results[]`, and replaces browser `alert()` with non-blocking UI alerts.

## Consolidated Item Edit Modal (5 Tabs + Conditional Vine)

Driven by `src/utils/itemModalTabs.js` (`EditItemModal.jsx`, `EditTabNav.jsx`, `EditModalSummaryBar.jsx`, `EditModalFooter.jsx`).

- **Tabs**: `details` (Details), `pricing` (Pricing & Profit), `readiness` (Readiness, badge hidden on Sold), `listing` (Listing, renamed `Sale` with `Receipt` icon on Sold), `activity` (Activity: Performance stacked above History/Audit), and conditional `vine` (`form.is_vinescout === true`). Legacy aliases (`financial`, `listing_pricing`, `comps`, `performance`, `history`, `vinescout`, `sale`) resolve cleanly via `resolveItemModalTab`.
- **Summary Chrome & Single Push CTA**: `EditModalSummaryBar` renders Status, Ready pill, Completeness score (`NN/100`), and KPI pills (collapsible `More` toggle on mobile). `EditModalFooter` holds the sole primary Push/Publish CTA (`getEbayPublishAction`, hidden on Sold).
- **Conditional Render-Only Settings**: `syncSettings.track_shipping_package === 0` hides Package Dimensions; `track_storage_location === 0` hides Bin / Storage without clearing stored values. Details hosts the non-destructive `Vine Item` switch (locked ON for Amazon-invoice items).
- **Realized Sale Ledger (Sold Items)**: `EditTabFinancials` switches KPIs and accounting waterfall to realized `auction_sales` + `ebay_fee_reconciliations` figures (line-item price, buyer shipping, FVF, ad fee, shipping label, net payout, COGS, net profit) and hides pre-sale floor/price/comp apply triggers (`isSold` guard).
- **Pricing Engine (`src/utils/pricingMetrics.js`)**: `getItemFloorMetrics` computes net profit, margin %, ROI %, break-even floor (`(landedCost + platformFlatFee + estShippingCost) / (1 - platformFeePct - adFeePct)`), and target-margin floor with `round2` precision.

## Canonical Sync Field Model, Honest Badges & Diff Parity [SYNC-020 / DIFF-001]

Single canonical field model (`src/utils/canonicalFieldModel.js`) drives Inventory badges, `buildPullPreview`, and `buildPushPreview` (`functions/utils/syncPreview.js`).

- **Explicit source labels**: `CANONICAL_FIELDS` tags fields as `stored` (`Stored in Outpost`), `generated` (`Generated by Outpost`), or `live` (`Live from eBay`). Synthesized aspects (`Autograph Format`, `MPN`, `Professional Grader`, `Type`) are emitted with `describeSynthesizedAspects` so they are never treated as silent eBay-only diffs.
- **Honest `Already in sync` vs `Not compared`**: `buildCanonicalComparison` emits `compared_fields`, `in_sync_fields`, `differs_fields`, `not_compared_fields`, and `counts`. `SyncDiffModal` gates the green panel on `changedFields.length === 0 && counts.differs === 0`, renders `Already in sync on N compared field(s)`, and lists uncompared/API-omitted fields (`description`, `subtitle`, `category_id`, `best_offer_enabled`, policies, `ebay_promoted_rate`) in `sync-diff-not-compared`.
- **Single `condition_description` treatment**: `CONDITION_DESCRIPTION_TREATMENT` marks known eBay non-persistence, excludes it from diff/badge counts and `BLANK_OVERWRITE` warnings on both pull and push, and emits `info` notice `CONDITION_DESCRIPTION_KNOWN_NON_PERSISTENCE` on push (while still suppressing default-selected blank values).
- **Badge derivation**: `resolveSectionSyncStatus` (`src/utils/listingSections.js`) includes `not_compared: 0` and never seeds `winner` with `in_sync`; `SyncDiffModal` section headers read `canonical.field_status` first.
- **Description source honesty**: when Sell Inventory omits `listingDescription`, Outpost records `description_source: 'omitted_by_ebay_api'`, labels it `Not returned by eBay API` (never `eBay blank`), suppresses false `BLANK_OVERWRITE`, and falls back to Browse API (`get_item_by_legacy_id`) deterministically.
- **Cover Mismatch fix**: `PhotoVerificationPanel` renders `photo-cover-mismatch` with Outpost/eBay cover identities and orders plus `Fix: make the eBay cover photo the Outpost cover` wired to `EditTabDetails.handlePromotePrimaryImage`.
- **Identity conflict separation**: Simpsons fixture (`tests/fixtures/simpsons-op-261116-pg6l.json`) keeps `CU30123` (Outpost) vs `CU30128` (live eBay) as a separate `cert_mismatch` conflict (`default_selected: false`); push never sends `cert_number`; preview builders perform zero D1 writes.
- **Pull/Push in-place toggle**: `SyncDiffModal` toggles Pull <-> Push in place via monotonic `handleSwitchDirection`; `isBlankSyncFieldValue('description', ...)` treats empty HTML tags as blank for Pull warnings.

## MUSE HOLD Closure: Non-Mutating Cert Flag, Synthesized Aspect Labels & Cover Mismatch Resolution [SYNC-021 / DIFF-002]

Closes MUSE HOLD correlation `7d345988-d71a-4b08-a300-ae7f38e6c40e` on Version ID `f56e33ea-ca0d-4e6b-8fb1-dce706f6b482`. Shipped in commit `6ab5e98f`, deployed as Worker Version ID `585ccef8-6354-4f03-b7af-9c2ca88bedf6` (rollback target `f56e33ea-ca0d-4e6b-8fb1-dce706f6b482`); live shell serves `assets/index-BkgZS9sU.js`. Zero D1 schema changes, zero new routes, zero new dependencies, zero secrets.

- **Non-mutating `cert_mismatch` on pull and push**: both `buildPullPreview` and `buildPushPreview` emit a top-level `cert_mismatch` descriptor (`code`, `field: 'cert_number'`, `non_mutating: true`, `default_selected: false`, `outpost_value`, `ebay_value`, message naming both cert numbers) plus a `conflicts` entry of `type: 'cert_mismatch'`. Push also adds it to `warnings` and `risk_flags`. `cert_number` is never a push field, never in `changed_fields`, never in `selected_fields_default`, and never in `proposed_patch`; both identity facts stay exactly as stored (`CU30123` Outpost, `CU30128` live eBay in the Simpsons fixture).
- **Explicit synthesized aspect labels with count context**: `DiffFieldView` accepts `direction` and `synthesizedAspects` (from `preview.synthesized_aspects`). `AspectsDiffView` renders `aspects-count-context` (`Outpost N vs eBay M aspect(s), K compared` plus `eBay holds X extra keys Outpost does not store`) and labels `Autograph Format`, `MPN`, `Professional Grader`, and `Type` as `Auto-fillable on pull` or `Generated on push` (`aspect-synthesized-label`).
- **Item Specifics badge direction**: `buildPullPreview` and `buildPushPreview` record `meta.ebay_only_aspects` on the aspects row and force `field_sync_status.aspects = 'differs'` when live eBay holds aspect keys Outpost does not store; `resolveCanonicalFieldDirection` returns `differs` for that case, so the Item Specifics badge never reads `Outpost newer` or `In sync` while eBay holds extra keys (a push merges into live aspects and never deletes live-only keys).
- **Cover Mismatch resolution in previews**: `PhotosDiffView` renders `photo-preview-cover-mismatch` with the Outpost cover identity, the eBay cover identity, both photo orders, and a `photo-preview-cover-fix` action (`Fix: pull the eBay cover into Outpost` or `Fix: push the Outpost cover to eBay`) that selects `image_urls` via `SyncDiffModal.handleFixCover`. Once the covers agree the block is replaced by `photo-preview-cover-matched` (`Cover Mismatch cleared.`). `PhotoVerificationPanel` now prefers `detail.live_parity.parity_status` and `detail.live_parity.detail` over the stored verification row, so a stored `cover_mismatch` clears as soon as the cover fix is saved.
- **Tests**: `tests/canonical-sync-diff-parity.test.js` adds pull/push `cert_mismatch` coverage, eBay-only aspect key badge coverage, and an SSR render covering synthesized labels, aspect count context, and the Cover Mismatch fix and cleared states. Preview builders still perform zero D1 writes (`writes === 0`).

## Pricing Writes, Preview Tokens & Best Offer Coordination

- **Minimal offer price updates**: `bulkUpdateEbayPriceQuantity` (`POST /sell/inventory/v1/bulk_update_price_quantity`) handles price/quantity pushes without triggering `25016` (`DESCRIPTION` required) or `25019`.
- **Preview-first `reprice-apply` (`POST /api/items/reprice-apply`)**: `dry_run: true` issues signed per-item `preview_token` (zero D1/eBay writes); apply requires valid tokens and fresh `idempotency_key` per attempt (`AgingMarkdownModal`, `ReviewPriceChangeModal`). Post-write read-back verifies cent-exact live price (`EBAY_PRICE_NOT_PERSISTED` on mismatch). Item price update, `sync_audit` outcome, and snapshot baseline advance commit atomically in one `env.DB.batch()`.
- **4-part structured errors**: `apiFetch` and `formatStructuredModalError` render `Code`, `Plain reason`, `Unchanged`, `Next step` cards with retry token refresh (`Retry failed`).
- **Best Offer Auto Accept coordination (`25002`)**: when a BIN update collides with `autoAcceptPrice`, `updateEbayListingPrice` replays the full live offer (read-only fields stripped, `listingDescription` preserved) lowering `autoAcceptPrice` to `round2(newBIN - 0.01)` (and `autoDeclinePrice` only if colliding). If `listingDescription` is omitted on a `partial_detached` offer, coordination is refused and exact `EBAY_25002` surfaces with Best Offer guidance (never Custom Label). Dry runs emit `best_offer_auto_accept` (`status: enabled | disabled | unavailable`, old/new rows, `blocked_reason`/`unavailable_reason`).
- **Floor basis transparency**: `reprice-apply` keeps the enforced gross/target-margin floor clamp and emits `floor_basis` distinguishing `enforced_label` (`Enforced gross/target-margin floor (no buyer shipping offset)`) from `net_estimate_label` (`Net-of-buyer-shipping estimate`); `ReviewPriceChangeModal` renders `reprice-floor-basis-explanation` whenever `has_basis_shift` is true.

## Attention Queue, Readiness & Duplicate Protection

- **4-tier Attention classification (`resolveAttentionTier`)**: D1 `severity` stays `'critical' | 'warning' | 'info'`; derived `actionable` tier holds owner-action rules (`aging_listed_180d`, `aging_listed_90d`, `price_above_market`, `price_below_market`, `listed_photos_under_4`, `listing_specifics_incomplete`, `comp_snapshot_stale`, `listed_without_ebay_id`; 55 total rules). `STORE_REPORT_RULES` holds passive reports only (`missing_package_weight_dims`, `missing_storage_location`). Default badge and `open_total` equal `critical + warning + actionable`.
- **Shared photo & reconcile rules**: `isListedPhotoUnder4` feeds Attention, Dashboard Photo issues, and completeness API consistently. Stored reconcile conflicts auto-clear in `evaluateAttentionRules` once current Outpost state equals the stored eBay snapshot.
- **Adoption preview (`POST /api/items/:id/ebay/migrate`)**: returns `preserved_fields`, `adoption_mode`, and `relist_alternative`. For already-linked `partial_detached` offers, `openMigrateModal` sends `hydrate_detached_offer: true` and `ALREADY_MIGRATED` renders a dismissible `adopt-no-action-info` card with `Dismiss notice` routed to the audited dismiss modal.
- **Snooze/dismiss history**: `evidence_json` preserves `snooze_reason`, `last_snooze_reason`, and `last_dismiss_reason` across reopens; in-app `Fix now` actions route directly to modal tabs/anchors (`completenessFixMap.js`, `attentionHelpers.js`).
- **Order-level SKU decoupling & duplicate guard**: `generateUniqueSku` produces `OP-YYMMDD-XXXX` globally unique SKUs; `POST /api/import/amazon` deduplicates on `order_id` (never collapsing distinct orders sharing an ASIN) and returns HTTP `409 duplicate_blocked` on duplicates. `POST /api/v1/items/merge-duplicate` safely merges empty duplicate rows while preserving linked sales and writing `duplicate_merged` audit rows.

## Security, AI Guardrails & Backend Integrity

- **Auth & multi-tenant isolation**: `requireAuth` validates `token_version` on every request, emits cookie-clear headers on `401`, rejects dual cookie + `Authorization` credentials with `400`, and supports `X-Muse-Api-Key` / Bearer + cookie rules (`session_admin` routes cookie-only). Edge/WAF may return `403` ahead of Worker `401` on unauthenticated protected routes.
- **Transactional D1 safety**: positional `?` bindings, `env.DB.batch()` for multi-row/cascading mutations, compensating rollbacks on async multi-step flows (sales, Amazon/batch imports, reconciliation, registration), and isolate-scoped DDL guards (`WeakSet`).
- **AI listing & media guardrails**: Gemini endpoint (`functions/api/ai/generate-ebay-details.js`) uses `fetchWithTimeout`, strips internal lot/item/invoice tracking notes (`stripInternalTrackingNotes`), enforces zero em dashes, sanitizes off-eBay policy text, and deduplicates paragraphs. Client-side HEIC/HEIF conversion supports media uploads before eBay push.
- **Listing HTML generation**: `src/utils/ebayTemplate.js` generates inline-styled dark-theme modular listing cards with conditional authentication blocks and safe attribute parsing.
- **Verification**: `npm run lint` runs syntax and zero-em-dash checks across tracked files; `npm test` runs the full Node/SSR unit and regression suite (isolated Vite config with `configFile: false`, `server.ws: false`).

## Archived History Reference

All historical tranche notes, superseded deploy logs, Trading XML migration Phases 2A-2D, deleted components (`ListingCopyModal`, `ListingCopySections`), legacy 7-tab/5-tab iterations, and per-tranche bug logs are preserved verbatim in `docs/archive/features-2026-12.md`.
