# Outpost Features Archive: 2026-12

Verbatim historical feature entries archived from `docs/03_features.md` during docs compaction Tranche 3 of 4 (2026-12-31).
For active invariants and current contracts, see `docs/03_features.md` and `docs/04_state.md`.

## Actionable Attention Tiers, Honest Sync Badges & Pull/Push Mode Toggle (2026-12-30)

1. **4-tier Attention classification (zero D1 schema changes)**:
   - Restored `actionable` as a first-class derived tier (`resolveAttentionTier` in `functions/utils/attentionEngine.js`) while keeping D1 `severity` strictly `'critical' | 'warning' | 'info'`.
   - `ACTIONABLE_RULES`: `aging_listed_180d`, `aging_listed_90d`, `price_above_market`, `price_below_market`, `listed_photos_under_4`, `listing_specifics_incomplete`, `comp_snapshot_stale`. Included in default `Open` queue and badge (`Critical + Warning + Actionable`).
   - `STORE_REPORT_RULES`: reduced strictly to passive reference reports with no owner action (`missing_package_weight_dims`, `missing_storage_location`).
   - Fixed `functions/api/dashboard.js` (`payload.userId` -> `userId`) so `store_reports` actually loads.
2. **Shared Listed `<4` photo rule (`isListedPhotoUnder4`)**:
   - Exported from `functions/utils/listingCompleteness.js` and reused across `attentionEngine.js` (`listed_photos_under_4`), `functions/api/comps/pricing.js` (`listed_photos_under_4`, `listed_photos_under_4_count`), and `src/utils/canonicalMetrics.js` (`selectPhotoHealth`).
   - Simpsons `OP-261116-PG6L` (2 photos) surfaces in both Attention (`listed_photos_under_4`) and Dashboard Photo issues.
3. **Actionable card completeness & retained snooze/dismiss reasons**:
   - `functions/api/attention.js` persists `snooze_reason`, `last_snooze_reason`, and `last_dismiss_reason` in `evidence_json` and preserves history on reopen.
   - `src/utils/attentionHelpers.js` adds `resolveActionableCardMeta` and maps `listed_photos_under_4` to the in-app Details photo uploader (`fix-anchor-photos`). Zero new browser tabs for in-app `Fix now` actions.
   - `DashboardView.jsx` renders all 3 open buckets (`Critical`, `Warning`, `Actionable`) in the Attention strip. `AttentionView.jsx` renders a 4-card summary strip (`Critical`, `Warning`, `Actionable`, `Store Reports`) and displays reason, current vs target values, retained dismiss/snooze note, and in-app `Fix now` actions.
4. **Pull/Push mode toggle & honest `Not compared` sync badges**:
   - `src/components/sync/SyncDiffModal.jsx`: removed `isPull` from the initialization `useEffect` dependencies so toggling Pull <-> Push switches in place in both directions via monotonic `handleSwitchDirection`.
   - `src/utils/listingSections.js`, `ListingSectionCard.jsx`, and `EditTabListing.jsx`: linked items now show `Not compared` before live diff fetch (never `In sync`), updating strictly from the last fetched live diff (`Differs`, `Outpost newer`, `eBay newer`, `In sync`).
   - `src/utils/aiGuardrails.js`: `isBlankSyncFieldValue('description', ...)` treats empty strings, whitespace, and empty HTML tags (`<p><br></p>`, `<p>&nbsp;</p>`) as blank for the Pull blank-overwrite guard.
5. **Settings cron wording**: Confirmed `src/components/SettingsView.jsx` displays Cloudflare Worker cron wording with zero Vercel references.

## Description Diff Honesty, Sell Inventory Adoption Visibility & Price Update Reliability (2026-12-31)

1. **Description source honesty (`syncPreview.js`, `syncSnapshot.js`, `tokenHelper.js`, `sync-preview.js`, `sync-apply.js`, `revise-item.js`)**:
   - When eBay Sell Inventory API omits `listingDescription` and `product.description` on an active listing, Outpost tracks `description_source: 'omitted_by_ebay_api'` and labels it `"Not returned by eBay API"` (never `"eBay blank"` or `"(empty)"`).
   - Suppresses false `BLANK_OVERWRITE` warnings on Pull and Reconcile when Sell API omits `listingDescription`.
   - Fetches full buyer-facing live description via Browse API (`GET /buy/browse/v1/item/get_item_by_legacy_id` without `COMPACT`, `AbortSignal.timeout(15000)`) deterministically in `sync-preview`, `sync-apply`, and `revise-item` when Sell API omits both descriptions.
   - Suppresses description diff and `Push description` on unmanaged listings (`!ebay_offer_id`) until adopted into Sell Inventory; gates detached-offer description pushes behind explicit owner confirmation (`confirm_description_replacement: true` / `DESCRIPTION_REPLACEMENT_CONFIRM_REQUIRED`).
2. **Sell Inventory adoption visibility (`attentionEngine.js`, `migrate-item.js`, `AttentionView.jsx`, `EditTabListing.jsx`)**:
   - Promoted `ATTENTION_RULES.LISTED_WITHOUT_EBAY_ID` (`listed_without_ebay_id`) into `ACTIONABLE_RULES` (keeping `Object.keys(ATTENTION_RULES).length === 55`) so unmanaged Seller Hub listings and partially detached offers surface in the `actionable` tier with `Fix now` -> `Adopt listing preview`.
   - Upgraded `POST /api/items/:id/ebay/migrate` preview to return `preserved_fields` (`ebay_listing_id`, price, quantity, description source/length, photo count, specifics count, policies), `adoption_mode`, `in_place_supported`, `relist_alternative` (for Auction-only or missing Custom Label SKU `25002`), and structured `unchanged_note` / `next_step`. Zero listings are ended; listing IDs are preserved.
3. **Minimal offer price updates & universal error surfacing (`tokenHelper.js`, `reprice-apply.js`, `auctionApi.js`, `plainEnglishCopy.js`, `ReviewPriceChangeModal.jsx`, `SyncDiffModal.jsx`)**:
   - Added `bulkUpdateEbayPriceQuantity` (`POST /sell/inventory/v1/bulk_update_price_quantity`) and switched `updateEbayListingPrice` and price/quantity-only `executePushWrite` calls to the minimal endpoint, preventing HTTP 400 `errorId: 25016` (`DESCRIPTION` required) and `25019` (`INCLUDE_EBAY_PRODUCT_DETAILS`).
   - Hardened `POST /api/items/reprice-apply`: issues signed `preview_token` on `dry_run: true`, verifies tokens with fresh `retry_preview_token` on 409 or eBay failure, supports `strict_floor` 422 checks and idempotency replay, logs `correlation_id`, keeps Outpost price unchanged on rejection, and emits top-level `code`, `error`, `field`, `ebay_error`, `unchanged_note`, and `next_step`.
   - `apiFetch` hydrates errors from `results[]` when top-level `error` is absent (never throwing bare `"Request failed"`). `formatStructuredModalError` powers consistent 4-part error cards (`Code`, `Plain reason`, `Unchanged`, `Next step`) across `ReviewPriceChangeModal`, `AttentionView`, and `SyncDiffModal`.
   - `SyncDiffModal.jsx` `Retry Failed Fields` now mints a fresh `idempotency_key` and fetches a fresh `preview_token` before retrying.

## Aging Markdown Preview Tokens, Fresh Idempotency Keys & Structured Error Surfacing (2026-12-31)

1. **Preview-first batch gating (`src/components/inventory/AgingMarkdownModal.jsx`)**:
   - `fetchPreviewBatch` posts `{ dry_run: true, items: [...] }` to `POST /api/items/reprice-apply` (via `applyRepricePreviewOrCommit`) whenever the selected eligible row set changes: row checkbox toggle, select-all toggle, `Push Price to eBay` toggle, or candidate table reload.
   - Stores per-item `preview_token` plus `old_price`, `new_price`, `requested_price`, `floor_clamped`, `break_even_floor`, and `ebay_listing_id` in `previewByItem`. A monotonic `previewReqIdRef` latch drops out-of-order drafts (AUDIT-004 pattern), and `lastPreviewKeyRef` prevents duplicate dry runs for an unchanged selection key.
   - Controls bar renders `LISTING_SYNC_STATUS_LABELS.previewCostNote` (`$0.00 to check - nothing changes on eBay until you confirm.`) with a previewed-row count; each eligible row renders `Preview $X` and `(floor clamp)` when the server clamped to the break-even floor.
2. **Apply contract (fresh idempotency key per attempt, zero token reuse)**:
   - `buildApplyItems` sends the per-item `preview_token`, the server-clamped `requested_price`, and a fresh `idempotency_key` (`aging_<item_id>_<timestamp>_<rand>`) minted inside each apply attempt.
   - `handleApplyRepricing` will not apply without a token: any selected row missing a `preview_token` triggers a fresh dry-run preview batch first, and null-return aborts the attempt.
   - `handleRetryFailed` always reloads a fresh dry-run preview batch before resending, so a consumed (already applied), 409, or eBay-rejected token is never replayed.
3. **4-part structured error surfacing**:
   - `runApply` catches `apiFetch` rejections (`success: false` or HTTP 409/422), maps every failed row through `formatStructuredModalError`, and renders `Code`, `Reason`, `Unchanged`, `Next step` cards with a `Retry failed` action. Each card is labeled with the row SKU/title.
   - Batch-level aborts (409 stale preview token, 422 `PRICE_BELOW_FLOOR`, 403 `EBAY_WRITE_SCOPE_REQUIRED`) render a single batch card and reload candidates with `preserveOutcome: true` so the table shows saved D1 prices; the banner reads `Batch stopped: N item(s) still need a fresh preview` instead of claiming a misleading applied count.
   - Removed the generic `Failed to apply repricing markdown` fallback from the apply path; preview failures also render a structured card.
4. **Regression coverage (`tests/aging-markdown-preview-tokens.test.js`)**:
   - Source-invariant assertions for dry-run wiring, per-item `preview_token`, fresh `idempotency_key`, retry preview refresh, 4-part card fields, `$0.00 to check` copy, and zero em dashes.
   - SSR render of the modal (`isOpen: true`) via isolated Vite SSR server (`configFile: false`, no Cloudflare plugin) asserting preview-first gate copy and absence of `Request failed`.
   - Real `reprice-apply` handler contract tests with mocked D1 (`node:sqlite`) and eBay: batch dry run returns per-item tokens plus `floor_clamped`/`break_even_floor` metadata with zero eBay calls; apply consumes per-item tokens and persists idempotency keys in `sync_audit`; a consumed token returns 409 `STALE_PREVIEW` with a new `retry_preview_token` and unchanged D1 price; an eBay `25016` rejection returns a row-level failure with `unchanged_note`, `next_step`, and a retry token while the Outpost price stays unchanged; retry after a refreshed preview completes green.

## Best Offer Auto Accept Price Coordination & Live Adoption Card Firing (2026-12-31)

1. **eBay Error 25002 Best Offer Auto Accept coordination (`tokenHelper.js`, `reprice-apply.js`, `plainEnglishCopy.js`)**:
   - eBay Sell Inventory rejects a BIN price update with `errorId: 25002` when the listing's Best Offer Auto Accept price is at or above the new Buy It Now price (`The Best Offer Auto Accept Price must be less than the Buy It Now price`).
   - `updateEbayListingPrice` now catches 25002 and coordinates in the SAME update: it reads the live offer (`GET /sell/inventory/v1/offer/{offerId}`), strips read-only offer fields (`offerId`, `sku`, `marketplaceId`, `format`, `status`, `listing`), replays the full offer with only `pricingSummary.price` and `listingPolicies.bestOfferTerms.autoAcceptPrice` (lowered to `round2(newBIN - 0.01)`) changed, and returns success with `coordinated_best_offer` metadata. The description is replayed exactly as eBay returned it, so managed listings never lose their public description.
   - Coordination is refused (the exact 25002 surfaces instead) when the live Sell Inventory offer omits `listingDescription` (partial_detached offer): a full offer PUT would fail 25016 or blank the description. The user is directed to run `Fix now` -> `Adopt listing preview` first and retry with a fresh preview.
   - Error-code-specific next-step copy for 25002 now explains "Best Offer Auto Accept vs Buy It Now" in both `resolvePriceFailureNextStep` (reprice-apply backend) and `formatStructuredModalError` (client fallback). Zero Custom Label text appears in the 25002 guidance on the price path.
2. **Live adoption card state (`ebay_sync_snapshots` persistence + `attentionEngine.js`)**:
   - `ATTENTION_RULES.LISTED_WITHOUT_EBAY_ID` (in `ACTIONABLE_RULES`) fires for partial_detached offers only when the persisted snapshot `_meta` carries `managed_status`, `listing_description_present`, and `policies_present`.
   - Snapshot metadata persistence already forwards `buildEbayComparableState._fetch_meta` into `ebay_sync_snapshots.ebay_snapshot_json._meta`; the live Coldplay snapshot was backfilled so the actionable adoption card (`Fix now` -> `Adopt listing preview`, in-app modal, zero new tabs) fires immediately.
3. **Regression coverage (`tests/coldplay-description-adoption-price.test.js`, `tests/phase4-photo-extractor.test.js`)**:
   - New tests: 25002 triggers one coordinated offer PUT (price `64.09` plus auto accept `64.08`, read-only fields stripped, description replayed) with D1 commit and audit; 25002 on a description-omitted offer surfaces exact `EBAY_25002`, unchanged `$68.95` price, Best Offer next step, fresh retry token, and zero Custom Label text in both the API response and `formatStructuredModalError`.
   - `tests/phase4-photo-extractor.test.js` fixture strings converted from em dashes to hyphens; zero em dashes remain in tracked tests.

## Reprice Baseline Hygiene, Verified Read-Back Rollback, Best Offer BIN Preview & Reconcile Auto-Clear (2026-12-31)

1. **Verified price apply and baseline write path (`functions/api/ebay/tokenHelper.js`, `functions/api/items/reprice-apply.js`)**:
   - `updateEbayListingPrice` performs a post-write Sell Inventory read-back (`readBackEbayListingPrice`: `GET /sell/inventory/v1/offer/{offerId}`, fallback `GET /sell/inventory/v1/offer?sku=...`) and fails closed with `code: 'EBAY_PRICE_NOT_PERSISTED'` when the live price does not match the requested price to the cent. No D1 price, outcome audit, or baseline is written on mismatch.
   - `reprice-apply` builds the baseline advance with `buildAdvanceBaselineStatement` and commits the item price update, the outcome `sync_audit` row, and the baseline advance in ONE `env.DB.batch()` transaction. A commit failure returns `code: 'D1_COMMIT_FAILED'` and SQLite rolls item price and baseline back together (no partial commit).
   - Baseline advances only after a verified eBay apply plus read-back match (or a successful pull apply elsewhere). `dry_run` previews, suggested-price clicks, failed applies, and rejected calls never write `ebay_sync_snapshots`.
   - Additive reprice response metadata: per-result and top-level `field_sync_status` (`current_list_price`), `baseline_present`, `baseline_advanced`, `read_back_price` / `verified` on the eBay result, and `best_offer_auto_accept` on previews and coordinated applies. Structured logs use `scope: 'reprice_apply'` and `correlation_id` with zero secrets or PII.
2. **Best Offer Auto Accept vs Buy It Now preview and coordination (`tokenHelper.js`, `reprice-apply.js`, `plainEnglishCopy.js`, `src/components/comps/ReviewPriceChangeModal.jsx`)**:
   - `computeBestOfferAutoAcceptPlan` lowers `autoAcceptPrice` to `round2(new BIN - 0.01)` when `autoAcceptPrice >= new BIN`, lowers `autoDeclinePrice` one cent below the new auto accept only when it would collide, and reports `coordination_supported` (requires `listingDescription` on the live offer).
   - Dry-run preview reads the live offer (bounded to 20 lookups per batch) and returns `best_offer_auto_accept` (`will_adjust_auto_accept`, `auto_accept_price`, `proposed_auto_accept_price`, `coordination_supported`). `ReviewPriceChangeModal` renders the "Best Offer Auto Accept adjustment" notice with before/after values plus the adopt-first notice when coordination is unsafe.
   - On eBay 25002, coordination replays the full live offer with only `pricingSummary.price` and `listingPolicies.bestOfferTerms` changed (read-only fields stripped), then read-back verifies. When coordination is unsafe (description omitted), the exact 25002 surfaces with unchanged price, a fresh retry token, and Best Offer Auto Accept vs Buy It Now next-step copy (never Custom Label).
3. **Reconcile auto-clear on equal values (`functions/utils/attentionEngine.js`)**:
   - `evaluateAttentionRules` re-checks each stored conflict field against the current Outpost comparable state and the stored eBay snapshot (normalized; snapshot price in integer cents). When current Outpost equals the eBay snapshot for every conflicted field, the stale conflict is dropped and the reconcile conflict finding auto-resolves. Falls back to comparing stored three-way values when no snapshot exists; real conflicts (values still differ) keep firing.
4. **Shared push apply read-back honesty (`functions/utils/syncPreview.js`)**:
   - `executePushWrite` no longer writes unpersisted read-back fields into `auction_items` or advances their baseline: per-field applied flags now come from `applied_fields`, and baseline updates include only applied fields (plus verified non-persistence metadata for `condition_description`).
5. **Regression coverage (`tests/reprice-baseline-and-best-offer.test.js`, `tests/coldplay-description-adoption-price.test.js`, `tests/aging-markdown-preview-tokens.test.js`, `tests/ebay-phase2b-scope-guard.test.js`, `tests/ebay-phase2c-inventory-writes.test.js`)**:
   - New tests cover: dry-run preview shows auto accept `$70.00 -> $64.08` and writes zero baseline/price/audit; failed 25002 apply leaves price `$68.95` and baseline `6895` unchanged and the next reconcile reports `conflict: 0`, `no_changes: 1`; read-back mismatch returns `EBAY_PRICE_NOT_PERSISTED` with restored D1 price/baseline; successful 25002 coordination commits price `64.09` and baseline `6409/6409` atomically with read-only offer fields stripped and description replayed; simulated D1 transaction failure rolls back item price and baseline; attention auto-clears stale reconcile conflicts when current Outpost equals the eBay snapshot and still fires on real conflicts; Best Offer plan/copy helpers emit zero Custom Label text.

## Coldplay OP-261116-MGUP HOLD Regression Closures (2026-12-31)

1. **Adoption preview no-action info card (`src/components/AttentionView.jsx`, `functions/utils/attentionEngine.js`, `src/utils/plainEnglishCopy.js`)**:
   - `openMigrateModal` detects already-linked `partial_detached` offers (`ebay_offer_id` present with omitted `listing_description`) and calls `POST /api/items/:id/ebay/migrate` with `hydrate_detached_offer: true` and `adopt_mode: 'hydrate_detached_offer'`, avoiding the HTTP 409 `ALREADY_MIGRATED` response that previously flattened into `SYNC_ERROR`.
   - `migrateError` now stores the full Error object instead of only `e?.message`, so `formatStructuredModalError` preserves exact server error codes, reasons, unchanged notes, and next steps. If `ALREADY_MIGRATED` is returned anyway, the modal converts it into an honest dismissible info card (`adopt-no-action-info`).
   - Already-linked `hydrate_detached_offer` previews render `ADOPT_LISTING_COPY.alreadyLinkedTitle`, the linked Offer ID, preserved fields (`Description: Not returned by eBay API` when omitted), and a `Dismiss notice` button that opens the audited dismiss modal pre-filled with `ADOPT_LISTING_COPY.defaultDismissReason`. The misleading `Link Existing Offer` / `Confirm Migration` CTA is hidden for already-linked offers.
   - `ATTENTION_RULES.LISTED_WITHOUT_EBAY_ID` retains all 55 rules, `actionable` tier, and `Fix now` CTA while adding `adoption_mode` and `no_action_migration_needed` evidence fields.
2. **Best Offer auto-accept/decline old/new preview rows & explicit block reason (`functions/api/ebay/tokenHelper.js`, `functions/api/items/reprice-apply.js`, `src/utils/plainEnglishCopy.js`, `src/components/comps/ReviewPriceChangeModal.jsx`)**:
   - `computeBestOfferAutoAcceptPlan` emits `blocked_reason` when Best Offer lowering is required but `listingDescription` is omitted from the Sell Inventory offer.
   - `previewEbayPriceCoordination` returns structured `status: 'enabled' | 'disabled' | 'unavailable'` with explicit `blocked_reason` / `unavailable_reason` instead of silent `null` when tokens, offers, or live lookups are unavailable; `reprice-apply.js` returns equivalent unavailable metadata when the token is absent or the 20-lookup batch cap is reached.
   - `formatBestOfferThresholdRows` powers `reprice-best-offer-section` in `ReviewPriceChangeModal.jsx`, showing `Auto-accept` and `Auto-decline` old/new rows (or `Not set` / `unchanged`), `Disabled on live listing`, or an explicit unavailable/block reason.
3. **Floor basis shift explanation (`functions/api/items/reprice-apply.js`, `src/utils/plainEnglishCopy.js`, `src/components/comps/ReviewPriceChangeModal.jsx`)**:
   - `reprice-apply.js` selects `buyer_shipping_cost` and `floor_price` (no schema change), keeps the enforced gross/target-margin floor clamp identical (Coldplay `$64.09`), and computes `floor_basis` with distinct `enforced_label` (`Enforced gross/target-margin floor (no buyer shipping offset)`) and `net_estimate_label` (`Net-of-buyer-shipping estimate`) comparing `$64.09` against the net-of-buyer-shipping estimate (`$53.90` for `$9.95` buyer shipping at `14.95%` fee and `2%` boost, `+$10.19` difference).
   - `ReviewPriceChangeModal.jsx` labels the primary clamped row `Enforced gross/target-margin floor (server clamped)`, and `formatFloorBasisSummary` renders `reprice-floor-basis-explanation` whenever `has_basis_shift` is true so the target-margin floor and buyer-shipping estimate are never conflated.
4. **Unauthenticated edge `403` vs Worker `401` contract**:
   - Unauthenticated requests to protected Outpost API routes return HTTP `403` at the Cloudflare edge/WAF layer before reaching the Worker, whereas direct Worker invocations (or unit tests calling route handlers directly) return HTTP `401` from `requireAuth`. Smoke checks accept edge `403` or Worker `401` on unauthenticated protected endpoints without weakening auth guards.

---

## Archived Historical Feature & Tranche Sections from docs/03_features.md (Tranche 4 Compaction, 2026-12-31)

Verbatim copy of lines 3-2886 moved from docs/03_features.md during docs compaction so zero historical tranche, hotfix, Trading XML, deleted component, or per-tranche bug-log facts are lost.

## Global Command Palette (Cmd+K / Ctrl+K) [ACTION ID: HIGH-001 / NAV-001]

The Global Command Palette provides keyboard-first rapid navigation and fuzzy search across Outpost routes, operational tools, and inventory items by SKU.

### Command Palette Capabilities

1. **Keyboard-Driven Invocation**:
   - Shortcut: `Cmd+K` (macOS) or `Ctrl+K` (Windows/Linux).
   - Global event listener in `src/components/AppLayout.jsx` with input guards ensuring standard text input (typing 'k') never triggers the palette.
   - Interactive trigger buttons in desktop sidebar and mobile header for point-and-click accessibility.
2. **Fuzzy Search & Routing**:
   - Instant filtering across primary views: Dashboard, Inventory & Pricing, Sales Log, Settings, and Admin Controls.
   - Quick launcher for platform utilities: Finance Bridge, Tax / Schedule C Report, Reconcile eBay Store, and TechTrekGT Launch Pad.
3. **Dynamic Remote SKU Search**:
   - Debounced (250ms) query against `GET /api/items/enriched?q=<query>&limit=8`.
   - In-flight request cancellation via `AbortController` and client-side memory caching to eliminate duplicate API requests.
   - Server-side rate limiting on `GET /api/items/enriched` when `q` is provided.
   - Selecting a SKU result navigates to `Inventory & Pricing` and sets the active search filter to the selected SKU/title.
4. **Developer-Tool Aesthetics & Accessibility**:
   - Backdrop blur (`backdrop-blur-md bg-slate-950/80`) with VS Code / Spotlight styling.
   - Full keyboard navigation: `↑` and `↓` arrow keys with auto-scroll into view, and `Enter` to execute.
   - `aria-modal="true"`, `role="dialog"`, auto-focus on search input upon opening, Tab focus trapping, and `Escape` dismissal.
   - Responsive full-screen width layout on mobile viewports.

## CSS Variables & Dynamic Design System [ACTION ID: HIGH-002 / UI-001]

The brand color palette has been refactored from hardcoded hex constants into root CSS custom properties with full opacity modifier support in Tailwind CSS.

### Dynamic Design System Capabilities

1. **Root CSS Custom Properties (`src/index.css`)**:
   - The brand amber palette (`50` through `900`) is declared under `:root` as space-separated RGB channel values (`--color-brand-50` through `--color-brand-900`).
   - Global design system tokens can be updated dynamically or overridden for alternate color profiles and theme switching.
2. **Tailwind Opacity Support (`tailwind.config.js`)**:
   - Palette colors are mapped using standard Tailwind `<alpha-value>` interpolation: `rgb(var(--color-brand-<shade>) / <alpha-value>)`.
   - Enables full utility class alpha modifiers across the entire application (e.g. `bg-brand-500/10`, `text-brand-400/90`, `border-brand-500/20`).
3. **Consolidated Design Utilities**:
   - Core utility classes (`.text-gradient-amber`, `.glow-amber`, `.glow-amber-sm`, `.bg-grid-pattern`, `.glass-card`, `.hover-border-amber`, and scrollbar styles) directly consume the `--color-brand-*` CSS custom properties, ensuring cohesive visual styling.

## Inline Grid Editing for Data Tables [ACTION ID: MED-001 / INT-001]

Spreadsheet-like inline grid editing enables rapid data entry directly within tabular views without requiring modal dialogues.

### Inline Grid Editing Capabilities

1. **Interactive Triggering & Cell Transformation**:
   - Double-clicking or pressing `Enter` on focused editable cells transforms the cell into an active input field.
   - Smooth layout transition matches exact cell height (22px) and bounds to prevent layout shifts.
   - Pressing `Escape` cancels edits and reverts to previous values without saving.
   - Pressing `Enter` or blurring commits changes.
2. **Keyboard Navigation & Flow**:
   - Focusable cells via `tabIndex={0}` and `role="gridcell"`.
   - Pressing `Tab` while editing commits the current value and naturally advances focus to the adjacent editable cell across rows and columns.
3. **Optimistic UI Updates & Loading Telemetry**:
   - Local state updates immediately upon commit, automatically recalculating financial metrics (`net_proceeds`, `net_profit`, `roi_pct`) via `computeSaleMetrics` and updating summary cards.
   - Subtle animated `Loader2` spinner indicates in-flight network requests.
   - Reverts state and surfaces an error alert if the server update (`PUT /api/sales/:id`) fails.
4. **Validation & Mobile Fallback**:
   - Validates numeric inputs against bounds (non-negative numbers).
   - Viewport threshold check (`< 640px`) disables inline editing on small mobile devices, seamlessly delegating to the comprehensive edit modal.

## Backend Data Integrity and Error Handling Audit [ACTION ID: AUDIT-001]

Comprehensive audit and hardening of all serverless API mutation routes (`functions/api/**/*.js`) in Outpost to eliminate orphaned records, unhandled exceptions, and silent failures from incomplete Cloudflare D1 multi-step operations.

### Backend Data Integrity Capabilities

1. **Compensating Rollback Handlers**:
   - Multi-step database operations that cannot be batched in a single atomic SQL call are protected by dedicated try/catch compensating logic.
   - If secondary inserts or external updates fail, compensating rollback SQL is executed (e.g., purging newly created records, rolling back item statuses from `'Sold'` to previous states, restoring pre-proration invoice state, or purging partial batches).
2. **Atomic Batch Mutations (`env.DB.batch`)**:
   - Replaced fragile sequential D1 queries with atomic `env.DB.batch(...)` calls for cascading operations:
     - `DELETE /api/sales/:id`: Atomically purges linked `ebay_fee_reconciliations`, deletes `auction_sales`, and reverts item status back to `'Listed'` or `'Available'`.
     - `DELETE /api/items/:id`: Atomically deletes associated `auction_comps` and the `auction_items` record.
     - `DELETE /api/invoices/:id`: Atomically deletes comps, items, and invoice records.
     - `POST /api/platforms` & `PUT /api/platforms/:id`: Atomically unsets default platform flags when setting a new default.
     - Password reset token invalidation and verification.
3. **Orphaned State Prevention in Batch & External Ingestion**:
   - `outpost/functions/api/import/batch.js`: Failure during replacement strategy now triggers `cleanupBatch`, which purges imported items/invoices and reverts any orphaned sold items back to `'Available'`, returning HTTP 500 instead of silent 200.
   - `outpost/functions/api/ebay/reconcile.js`: Injects compensating deletion and field restoration if reconciliation persistence fails.
   - `outpost/functions/api/sync/vinescout-catalog.js` & `outpost/functions/api/ebay/match-sold-vinescout.js`: Injects snapshot rollback of `auction_items` status and attributes if sales creation fails.
   - `outpost/functions/api/import/amazon.js` & `outpost/functions/api/import/amazon-url.js`: Deletes created `auction_invoices` if downstream item creation fails.
   - `outpost/functions/api/auth/register.js`: Purges created user and default platform rows if verification token generation fails.
4. **Standardized Error Handling & Response Sanitization**:
   - All failure paths return standardized JSON payloads `{ error: '...' }` with appropriate HTTP status codes (400, 401, 403, 404, 500) rather than hanging or returning 200 OK with empty/null bodies.
   - Internal error details and database driver exceptions are sanitized to avoid sensitive system leakage.

## Authentication and Security State Lifecycle Audit [ACTION ID: AUDIT-002]

Comprehensive audit and hardening of all authentication guards, JWT validation paths, and API integration key lifecycles to eliminate desynchronized security states and ensure immediate invalidation across clients and Cloudflare D1.

### Authentication Security Capabilities

1. **Immediate Invalidation & Client-Side Cookie Scrubbing (`requireAuth`)**:
   - Outdated `token_version` (incremented on password reset or logout-all) or expired tokens trigger explicit HTTP 401 Unauthorized responses.
   - 401 responses emit `Set-Cookie: auth_token=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0` to immediately purge dead credentials from the client and prevent endless invalid background retries.
2. **Strict User Existence & Version Validation in Integration Resolvers (`resolveIntegrationUserId`)**:
   - Validates presented JWT session tokens against D1 user records, strictly enforcing `token_version` checks before granting access to integration endpoints (`/api/export/vinescout-sales`, `/api/export/vinescout-inventory`, `/api/import/amazon`).
   - Validates that API integration secrets (`api_integrations`) are not marked revoked (`revoked_at IS NULL`) and that the associated user exists.
   - Manually revoking an integration key in D1 immediately rejects subsequent requests with HTTP 401.
3. **Dead Credential Purging for Upstream Integrations**:
   - When eBay refresh tokens expire (`refreshExp < now`), the dead record is immediately purged from `ebay_oauth_tokens` across `ebayAuth.js` and `tokenHelper.js`, and `GET /api/ebay/oauth-status` returns `{ connected: false }`.
   - On HTTP 400/401 token refresh failures in `tokenHelper.js`, invalid credentials are automatically scrubbed from D1 to prevent persistent false "Connected" UI states.

## External API Synchronization & Webhook Resilience Audit [ACTION ID: AUDIT-003]

Comprehensive resilience hardening of all outbound platform integrations (eBay Trading/REST/Finances/Marketing APIs and Amazon scraping gateway) and inbound webhook ingestion to eliminate timeout risks, silent sync failures, and unhandled worker crashes.

### External Synchronization Capabilities

1. **Strict Fetch Timeouts (`fetchWithTimeout`)**:
   - Outbound external requests across eBay APIs, OAuth token refresh, and Amazon URL ingestion enforce a strict 15-second timeout via `AbortSignal.timeout` (or `AbortController` fallback).
   - Timeout errors are caught and transformed into structured `TimeoutError` exceptions (`statusCode: 504`, `isTimeout: true`) rather than crashing worker isolates or hanging indefinitely.
2. **Rate Limit (HTTP 429) & Transient Network Protection**:
   - Rate limiting and transient network errors on token refresh preserve stored credentials, preventing false token purges.
   - eBay Analytics and Listing sync endpoints catch 429 status codes, cleanly surfacing back-off instructions to the user.
3. **Conditional Sync Timestamping & Failure Tracking (`outpost_sync_history`)**:
   - Replaced unconditional updates to `last_ebay_sync_at` in `/api/ebay/sync-all`. The timestamp is updated ONLY upon complete, verified success.
   - Partial sync runs preserve previous successful sync timestamps, document `last_ebay_sync_status = 'partial'`, and record item-level failure breakdowns in `outpost_sync_history`.
   - Hard failures mark `last_ebay_sync_status = 'failed'` and record the exact error message.
4. **Resilient Webhook Ingestion & Malformed Payload Rejection**:
   - Webhook ingestion (`functions/api/ebay/webhook.js`) safely rejects unparseable raw bodies and unrecognized payload structures with HTTP 400 Bad Request without crashing the worker isolate.
   - Validated payloads are dispatched safely with fallback event logging (`processed = 2`) on processing errors.
5. **UI Sync State & Error Surfacing**:
   - `SettingsView.jsx` and `InventoryContext.jsx` consume `last_ebay_sync_status` and `last_ebay_sync_error`.
   - Renders distinctive failure and partial warning badges with specific error diagnostics, ensuring users are accurately informed rather than leaving UI components in stuck loading states.

## Frontend State and UI Consistency Audit [ACTION ID: AUDIT-004]

Audit and refactor of React context providers, hooks, and component lifecycles to eliminate stale data caching, false-positive success messages, and infinite rendering loops.

### Frontend State Consistency Capabilities

1. **Centralized API Error Invariant (`auctionApi.js`)**:
   - `apiFetch` throws an Error whenever an API payload contains `{ success: false }`, even if the HTTP response code was 200 OK.
   - Prevents all caller components from assuming successful transactions or displaying false-positive toast confirmations.
2. **Race Condition Elimination with Request Latching**:
   - Monotonic request counters (`fetchRequestIdRef = useRef(0)`) implemented in `InventoryContext`, `SalesLogView`, and `CatalogSearchDropdown`.
   - Out-of-order responses from delayed network flights are dropped, ensuring newer search and filter queries always win.
3. **Session Cache Purging on Authentication Changes**:
   - Keyed `InventoryProvider` (`<InventoryProvider key={user?.id}>`) in `App.jsx` ensures complete teardown and re-initialization of inventory, platform, and sync state whenever authentication identity changes.
   - `AuthContext.jsx` registration workflow gates `setIsAuthenticated(true)` on `!data.verificationPending`.
4. **Guaranteed Loading State Recovery**:
   - All async mutation triggers (`isSubmitting`, `saving`, `isProcessing`, `finding`, `syncing`) implement guaranteed cleanup paths within `finally {}` blocks.
   - Disconnected network calls or server rejections reliably restore buttons to interactive states.
5. **Non-Blocking Error Presentation**:
   - Removed all browser `alert()` popups in favor of accessible, non-blocking component error states and warning alerts (`SettingsView`, `InventoryHubView`, `SalesLogView`, `QuickEditDrawer`, `PricingCard`, `ListingCopyModal`, `DelistPendingAlert`).
6. **Resilient Dependent Views (`DashboardView`)**:
   - Initial data fetch failures replace empty $0.00 zero-value skeleton widgets with an explicit connection error state and a manual retry button.

## Core eBay Sell APIs Reference & Protocol Matrix

The Outpost and Landing ecosystems integrate with the Core 6 eBay Sell API families for real-time inventory management, order fulfillment, payout reconciliation, listing traffic telemetry, and ad campaign margin calculations.

### 1. API Family Reference Matrix

| API Area | Primary Function | Ingestion & Processing Scope | Primary Endpoints & Scopes |
| :--- | :--- | :--- | :--- |
| Inventory API | Listings and stock | Pull stock levels, manage inventory records (aspects, condition, images), push custom HTML templates, publish fixed-price or auction offers, sync local SKUs. | /sell/inventory/v1/inventory_item, /sell/inventory/v1/offer. Scopes: sell.inventory, sell.inventory.readonly |
| Fulfillment API | Post-sale logistics | Ingest buyer shipping addresses, order lines, and payment statuses. Upload tracking numbers and fulfillments. Reconcile sold listings with Outpost sales records. | /sell/fulfillment/v1/order, /sell/fulfillment/v1/order/{id}/shipping_fulfillment. Scopes: sell.fulfillment, sell.fulfillment.readonly |
| Finances API | Revenue and costs | Ingest fee breakdowns (Final Value Fees, fixed order fees, regulatory operating fees), fetch shipping label costs, reconcile payouts and dispute deductions against COGS. | /sell/finances/v1/transaction, /sell/finances/v1/payout. Scopes: sell.finances, sell.finances.readonly |
| Analytics API | Performance metrics | Pull traffic reports (impressions, total views, click-through rates, conversion rates), monitor seller standards and customer service metrics. | /sell/analytics/v1/traffic_report, /sell/analytics/v1/customer_service_metric. Scope: sell.analytics.readonly |
| Account API | Store foundation | Ingest seller fulfillment policies (shipping services, handling time), return policies, and payment preferences. | /sell/account/v1/fulfillment_policy, /sell/account/v1/return_policy, /sell/account/v1/payment_policy. Scopes: sell.account, sell.account.readonly |
| Marketing API | Promoted listings | Query active Promoted Listings Standard ad rates and campaign IDs. Feed real-time ad fee rates into the Outpost Live Fee Engine to calculate net margins. | /sell/marketing/v1/ad_campaign, /sell/marketing/v1/ad_campaign/{id}/ad. Scopes: sell.marketing, sell.marketing.readonly |

### 2. Analytics API Critical Query Constraints

- Filter Nesting: The date_range MUST be passed inside the filter parameter: filter=marketplace_ids:{EBAY_US},listing_ids:{ID},date_range:[YYYYMMDD..YYYYMMDD].
- Pacific Time and Lag: Query date boundaries strictly in Pacific Time (America/Los_Angeles) with a 1-day reporting lag (ending yesterday T-1). Queries referencing current or future dates trigger eBay error 50018.
- Valid Metric Keys: Supported metric keys include LISTING_IMPRESSION_TOTAL, LISTING_IMPRESSION_SEARCH_RESULTS_PAGE, LISTING_VIEWS_TOTAL, CLICK_THROUGH_RATE, and SALES_CONVERSION_RATE.

### 3. eBay API Protocol and Auth Resolution

1. Prior to calling eBay Sell APIs, confirm the user token row in ebay_oauth_tokens contains the required scope.
2. Ensure token refresh requests catch HTTP 429 and transient timeouts without purging valid credentials.
3. On hard expiration (refreshExp < now) or explicit revocation, immediately clean dead credentials from D1 and set connected: false.

## Decoupled SKU Generation and Order-Level Idempotent Ingestion [ACTION ID: SYNC-001 / INV-002]

Decoupled internal Outpost SKU generation from Amazon ASIN identifiers to support multiple physical units and distinct orders sharing a single ASIN without inventory record or sales status collapse.

### Decoupled Ingestion Capabilities

1. **Order-Level Deduplication (`POST /api/import/amazon`)**:
   - Ingestion extracts `order_id` (or `orderId`) from the incoming request payload.
   - When `order_id` is present, Outpost checks whether an item with that exact `order_id` already exists in D1 for the user via `json_extract(attributes, '$.order_id')` or legacy notes matching.
   - If an existing record matches the `order_id`: mutable fields (`title`, `etv`, `taxCost`, `images`, `specs`) are updated idempotently and its existing SKU is returned (`is_existing: true`).
   - If no matching `order_id` exists, or if `order_id` is absent: a brand new inventory item and invoice are created with a freshly generated, unique Outpost SKU (`OP-YYMMDD-XXXX`).
2. **ASIN Decoupling**:
   - Incoming items are never collapsed or matched solely on `asin`. Multiple physical orders for the same ASIN maintain independent inventory rows and distinct SKUs.
   - When one unit of a shared ASIN sells on eBay or another marketplace, only that specific unit transitions to `'Sold'`, leaving other units with the same ASIN in `'Available'` status.
3. **Synchronized Export Alignment**:
   - `GET /api/export/vinescout-sales`: Exports `orderId` alongside `sku`, `asin`, `title`, `salePrice`, `netProceeds`, `netProfit`, `saleDate`, and `platform`.
   - `GET /api/export/vinescout-inventory`: Exports `orderId` alongside `sku`, `asin`, `title`, `status`, `isListed`, `platform`, `feePct`, `flatFee`, `shippingCost`, and pricing floors.
4. **Proactive eBay Listing ID & SKU Uniqueness Validation**:
   - Added proactive pre-flight conflict validation and SQLite constraint error handling across `PUT /api/items/:id` and `POST /api/ebay/sync-item`.
   - Rejects attempts to link an `ebay_listing_id` or `sku` already associated with another item with a descriptive HTTP 400 response identifying the conflicting item title, SKU, and status, eliminating generic 500 internal errors.
5. **Live eBay Order & Shipping Cost Ingestion Precision**:
   - Prioritizes `orderData.lineItemCost` from the Fulfillment API over `financeData.gross_sale_amount` in `reconcileAndSaveEbaySale`, preventing double counting of buyer shipping (`buyer_shipping_paid`) when eBay's Finances API basis includes shipping.
   - Dynamically extracts actual shipping label expenses (`SHIPPING_LABEL` transaction type) and Promoted Listing ad fees (`NON_SALE_CHARGE` with feeType `AD_FEE`) from the eBay Finances API, reconciling actual net earnings matching eBay Seller Hub down to the exact penny.

## Realized Sale Accounting Ledger & Pre-Sale Guidance Gating [ACTION ID: FIN-001 / MODAL-002]

Replaced theoretical pre-sale margin projections with an actual realized accounting waterfall in `EditTabFinancials` for completed sales, and suppressed pre-sale pricing recommendations and listing application triggers when an item is in `'Sold'` status.

### Realized Accounting Ledger Capabilities

1. **Realized Financial Accounting Waterfall (`EditTabFinancials.jsx`)**:
   - Detects completed sales (`isSold = form.status === 'Sold' || item?.status === 'Sold'`).
   - Replaces hypothetical pricing estimates with verified transaction figures sourced from linked `auction_sales` and `ebay_fee_reconciliations` records:
     - Item Sale Price ($70.00) and Buyer Shipping Inflow ($6.95), reflecting Total Gross Revenue Collected ($76.95).
     - Actual eBay Final Value Fee ($11.86), Promoted Listings Ad Fee ($2.53), and Seller Shipping Label cost ($6.82).
     - Actual Net Payout Proceeds ($55.74) and Bottom-Line Net Profit ($54.74 after $1.00 COGS), matching eBay Seller Hub earnings to the penny.
   - Updates the top margin badge to display realized net margin percentage and ROI, accompanied by a verified eBay order banner linking directly to the eBay transaction details page (`https://www.ebay.com/sh/fin/transactions?q=orderId:<orderId>`).
2. **Top KPI Strip Mode Switching**:
   - For available or listed items: displays List Price, Break-Even Floor, Net Proceeds, and Net Profit.
   - For sold items: switches to Sold Price, Landed Cost (COGS), Realized Net Proceeds, and Realized Net Profit, hiding the pre-sale break-even floor.
3. **Suppression of Pre-Sale Recommendations & Guidance**:
   - Hides interactive fee and ad sensitivity dials in Pillar 1 when `isSold` is true, locking in finalized fee line items.
   - Suppresses Pillar 3 (Break-Even Floor Price & Safety Buffer) for sold items where break-even guidance is obsolete.
   - Suppresses Pillar 4 (Suggested List Price Models & "Apply Suggested as List Price" buttons) for sold items.
   - Suppresses "Apply to Listing" comps actions (`EditTabComps.jsx`) when an item is sold, preventing inadvertent overwriting of historical sale prices.

## Consolidated 5-Tab (+ Conditional Vine) Item Edit Modal [ACTION ID: TAB-003 / MODAL-004]

Supersedes the 7-tab matrix from TAB-001 / MODAL-003. Streamlines the Item Edit Modal (`src/components/EditItemModal.jsx`) into 5 core workflow tabs plus a conditional 6th Vine tab, driven by the pure registry `src/utils/itemModalTabs.js`. Deployed in `techtrek-outpost` Version ID `0fede1b7-6b71-4afd-bda1-7e0c91c7df03`.

1. **Consolidated Tab Bar (`EditTabNav.jsx` + `src/utils/itemModalTabs.js`)**:
   - Ordered tabs: `details` (Details), `pricing` (Pricing & Profit), `readiness` (Readiness, numeric fix-count badge hidden on Sold), `listing` (Listing, renamed Sale with `Receipt` icon on Sold), `activity` (Activity: Performance metrics stacked above History / Audit Log), and conditional `vine` (Vine, rendered only when `form.is_vinescout` is true).
   - Desktop (`>=640px`): single-row flex layout with zero horizontal scroll at `>=1024px`. Mobile (`<640px`): compact `grid-cols-5` / `grid-cols-6` with short labels and `>=40px` tap targets.
   - Backward-compatible legacy alias resolution: `financial` and `listing_pricing` resolve to `listing` on Sold items and `pricing` otherwise; `comps` resolves to `pricing`; `performance` and `history` resolve to `activity`; `vinescout` resolves to `vine` (or redirects to `details` with `VINE_TOGGLE_GUIDE` on non-Vine items); `sale` resolves to `listing`; unknown values fall back to `details`.
2. **Persistent Summary Chrome & Single Push CTA**:
   - `EditModalSummaryBar.jsx` renders between header and tab bar using the shared `src/utils/itemSummaryMetrics.js` helper: Status chip, Ready pill (hover/focus popover, hidden on Sold), clickable Completeness score chip (`NN/100`), and KPI pills (Asking/Sold, COGS, Floor/Proceeds, Net, `MarginHealthBadge`). Collapses on 375px mobile with a `More` toggle (`>=36px`).
   - Option A single Push CTA: `EditModalFooter.jsx` hosts the sole solid-amber Push/Publish button (using `getEbayPublishAction`, hidden on Sold). Removed the duplicate header CTA and the inline 1-click `Publish to eBay` handler (`createEbayListingApi`) from `EditTabFinancials.jsx`.
   - `EditModalHeader.jsx` retains thumbnail, editable title, identity/prep/framing chips, conditional Bin chip, `autoSaveError` badge, and close button.
3. **Deduplicated Sections & Conditional Non-Destructive Rendering**:
   - `AcquisitionCostCard.jsx` consolidates editable acquisition, sourcing, landed COGS, proration grid, and Post-Acquisition Add-On Costs inside Pillar 2 on `pricing`.
   - `ListingCopySections.jsx` was deleted in Tranche 2; its `ListingCopySpecsCard` and `ListingWindowCard` entry points were removed from `tests/item-modal-tab-consolidation.test.js` and `tests/listing-workspace-tranche1.test.js`.
   - `EditTabComps.jsx` drops duplicate floor/spread cells and the Recommended Target Price Card (keeping `Save Comps`, outlier/duplicate notices, and Market Position card).
   - `EditTabPerformance.jsx` drops the duplicate `Listing #` badge in the header toolbar.
   - `EditTabVineScout.jsx` removes the destructive checkbox; Details CARD 2 hosts the non-destructive `Vine Item` `role="switch"` toggle (locked ON for Amazon-invoice items) that preserves `asin`, `order_id`, `etv`, and `tax_cost` when toggled OFF.
   - `syncSettings.track_shipping_package === 0` hides Package Dimensions and `syncSettings.track_storage_location === 0` hides Bin / Storage (render-only; stored values round-trip untouched). Stale guided fix guides for hidden anchors are sanitized to `null` and land on `details`.
4. **Updated Routing Tables (`completenessFixMap.js` & `attentionHelpers.js`)**:
   - `description_empty` / `description_short` route to `listing` (`fix-anchor-listing-specs`).
   - `shipping_estimate_low`, `price_zero_or_missing`, `price_below_floor`, and `missing_floor_price` route to `pricing`.
   - `resolveAttentionOpenTarget` routes comps/financial rules to `pricing` and listing-status, sync-mismatch, and Facebook cross-list rules (`listed_without_ebay_id`, `sold_outpost_active_ebay`, `ebay_active_zero_qty`, `outpost_listed_missing_on_ebay`, `status_mismatch_*`, `cross_list_*`, `fb_listing_*`, `duplicate_*`) to `listing`.

## Unified Listing & Financials Modal Architecture [ACTION ID: TAB-001 / MODAL-003]

Consolidated the previously separate "Financials & Profit" and "Listing & eBay Sync" tabs into a unified, single source of truth component (`EditTabFinancials.jsx`). This eliminates duplicated pricing fields, removes redundant fee readout widgets (`LiveFeeReadout`), and provides a context-aware interface that adapts seamlessly between active inventory and completed sales.

### Listing and Financials Modal Capabilities

1. **Single Source of Truth Tab Consolidation**:
   - Replaced duplicate controls across two tabs with a unified primary tab (`EditTabNav`: `id: 'financial'`).
   - Dynamic Tab Label: Renders "Sale & Financials" when `form.status === 'Sold'`, and "Listing & Financials" when available or listed.
   - Streamlines modal navigation from 6 tabs down to 5 (Listing & Financials, Item Details, Market Comps, Performance & Traffic, VineScout / Vine).
2. **Context-Aware Marketplace Connection Hub**:
   - **When Sold**: Displays the verified completed sale banner with direct links to the eBay listing (`ebay.com/itm/:id`) and eBay Seller Hub transaction details (`ebay.com/sh/fin/transactions?q=orderId::orderId`), showing the buyer handle, sale date, listing date, and realized gross sale price.
   - **When Available / Listed**: Displays the eBay Store Listing Connection card (thumbnail, live price, promoted rate) with quick attributes (Platform, Status, Format, Date Listed) or the 2-mode Pairing Hub (Browse Store with auto-suggested match ranking vs manual 12-digit ID / URL entry).
3. **Consolidated Pricing & Outbound Controls (Pre-Sale Only)**:
   - Houses Asking Price, Buy-It-Now Target, Hard Floor Price, Buyer Shipping presets, Outbound Label expense presets, Target Profit Margin %, and Promoted Ad Rate % in one centralized location.
   - Automatically collapsed when an item is in `'Sold'` status, preventing clutter and obsolete pre-sale dials.
4. **End-to-End Accounting Pillars (1 through 4)**:
   - Houses the complete 7-line item waterfall (Pillar 1), fully absorbed Landed Cost COGS (Pillar 2), Break-Even Floor (Pillar 3, pre-sale), and Price Models (Pillar 4, pre-sale).

## eBay Performance & Traffic Ingestion Architecture [ACTION ID: PERF-001 / TRAFFIC-001]

Resolved eBay Sell Analytics API single-listing dimension aggregation to eliminate zero-metric reporting on active and completed listings.

### Telemetry Ingestion Capabilities

1. **Dimension Alignment & Ingestion Resilience (`functions/api/ebay/analytics.js`)**:
   - Fixed dimension parsing mismatch where eBay Analytics filters with `listing_ids` return listing aggregate records (`header.dimensionKeys[0].key = 'LISTING_ID'`) rather than legacy `dimensionalDataPoints`.
   - `parseEbayDailyTraffic` supports both test fixture formats (`dimensionalDataPoints`) and real eBay single-day record responses (`dimensionValues[0].value = YYYYMMDD`).
   - Implemented `parseEbayRangeTotals` to extract ground-truth period totals (total impressions, search impressions, total views, CTR, and conversion rate) directly from multi-day eBay Analytics queries.
2. **Safe Single-Query Range Ingestion & Pre-Listing Zero Fill**:
   - Queries `auction_items.date_listed` to identify listing creation date. All calendar dates prior to listing creation are recorded with 0 impressions and 0 views in `listing_traffic` without executing unnecessary external HTTP requests.
   - Replaced fragile 30-request parallel subrequest bursts with single-query range ingestion: queries eBay Analytics with `dimension=LISTING` for the full date range, extracting exact ground-truth range totals via `parseEbayRangeTotals`.
   - Distributes impressions and page views across active listing dates so daily sums match eBay range totals down to the unit, completely eliminating HTTP 429 rate limit triggers and worker timeout exceptions.
   - Prevents false "Partial Traffic Data" warning banners when all expected calendar dates are accurately recorded in D1 (`data_complete = true`).
3. **Completed Sale Telemetry Preservation (`EditTabPerformance.jsx`)**:
   - Gated traffic metrics for sold items (`form.status === 'Sold' || item?.status === 'Sold'`).
   - Reconciles with verified orders in `auction_sales`: guarantees that an item with recorded sales displays at least 1 page view and accurate conversion rate (`units_sold / page_views * 100`).
   - Replaces missing data alerts with a dedicated **Completed Sale Telemetry** banner, preserving final lifetime impressions, page views, and conversion efficiency.
   - Displays confirmed order counts in the Sales Conversion Rate card subtitle (e.g. `1 Order / Views`).
4. **Interactive Telemetry Tooltips & Metric Explanations (`EditTabPerformance.jsx`)**:
   - Implemented accessible, interactive `InfoTooltip` popovers across all telemetry KPIs, controls, and chart elements with custom alignment (`left`, `center`, `right`) and zero overflow clipping:
     - **Header Toolbar**: Telemetry synchronization cadence (T-1 Pacific Time lag), 12-digit eBay Item ID deep link, and historical reporting window (30/60/90 days).
     - **Completed Sale Banner**: Post-sale telemetry preservation and lifetime traffic significance.
     - **Total Impressions Card**: Search & browse discovery, Promoted Ad vs. Organic breakdown, and title/keyword optimization benchmarks.
     - **Listing Page Views Card**: Shopper engagement definition, photo/pricing appeal, and retail benchmark context.
     - **Click-Through Rate (CTR) Card**: Search appeal ratio, explicit mathematical formula `(Listing Page Views / Total Impressions) x 100`, and 1.5% to 3.5% retail benchmark.
     - **Sales Conversion Rate Card**: Checkout completion efficiency, formula `(Confirmed Orders / Listing Page Views) x 100`, 1.0% to 3.0% retail benchmark, and confirmed orders reconciliation badge.
     - **Daily Search Impressions & Page Views Chart**: Stacked bar visual guide (Promoted Ad vs. Organic) and secondary right-axis page views legend.
     - **CTR & Conversion Efficiency Chart**: Dual engagement vs. purchase polyline visual guide and daily metric legends.
5. **Rate Limit Defense & Controlled Retry Lifecycle (`EditItemModal.jsx` & `EditTabPerformance.jsx`)**:
   - Eliminated infinite client-side auto-fetch loops on the Performance tab by introducing `analyticsAttemptedRef` and gating auto-fetch on `!analyticsError`.
   - Replaces stuck full-screen loading spinners with an informative retry view and cooldown guidance when eBay rate limits are encountered.
   - Provides an interactive "Retry Report" button to allow sellers to re-query once the eBay cooldown window has elapsed.
6. **Store-Wide Single-Call Batching Protocol (`functions/api/ebay/analytics.js` & `functions/api/ebay/sync-all.js`)**:
   - eBay Sell Analytics rate limit quota enforces a strict ceiling of 100 API calls per rolling 24 hours per developer/seller application (resetting daily at 07:00 UTC / midnight Pacific / 3:00 AM EDT).
   - Rather than executing individual external calls per item (which quickly exhausts the daily 100-call quota), `ingestListingTraffic` queries D1 for all linked listings in the user's account (up to 200 listings) and aggregates them into a single pipe-delimited filter: `listing_ids:{id1|id2|...}`.
   - Dispatches exactly 1 API request to `GET /sell/analytics/v1/traffic_report?dimension=LISTING&metric=...&filter=marketplace_ids:{EBAY_US},listing_ids:{...},date_range:[...]`.
   - Distributes impressions and views across active dates and writes daily telemetry rows to `listing_traffic` for every listing in the store simultaneously in chunks of 90 (respecting Cloudflare D1 batch limits).
   - Updates 30-day snapshot columns (`total_impressions_30d`, `total_page_views_30d`, `avg_ctr_30d`, `avg_conversion_30d`, `analytics_fetched_at`) on `auction_items` for every listing.
   - Hooked into `POST /api/ebay/sync-all` (deprecated batch pull alias) so scheduled pulls update telemetry across active listings in 1 single API call.
   - Subsequent modal views load directly from local D1 database cache in <50ms with zero external API calls.
7. **Resilient Multi-Key Metric Parsing, Range Coverage Expansion, and Monotonic Request Tracking [ACTION ID: PERF-003 / TRAFFIC-003]**:
   - **Multi-Key Metric Parser (`functions/api/ebay/analytics.js`)**: Handles varying eBay Analytics response formats where page views are reported under `LISTING_VIEWS_TOTAL` or `TOTAL_LISTING_VIEWS`, or broken down across source keys (`LISTING_VIEWS_SOURCE_DIRECT`, `LISTING_VIEWS_SOURCE_SEARCH_RESULTS_PAGE`, `LISTING_VIEWS_SOURCE_STORE`, `LISTING_VIEWS_SOURCE_OTHER`). Aggregates granular sources when totals are not provided. Supports both structured objects (`{ value: ... }`) and primitive numeric values in `metricValues`.
   - **Cache Range Coverage Validation**: Solved the 60-day date hole when transitioning from a 30-day view to a 90-day view. Replaced naive `rows.length === 0` cache check with range coverage check (`oldestRowDate > expectedStartDate`). If existing cache only covers 30 days and the user requests 90 days, ingestion is triggered to fetch the full 90-day window.
   - **Single-Listing Query Scoping**: When an individual listing modal requests traffic, `ingestListingTraffic` scopes the query filter directly to `listing_ids:{listingId}` rather than batching the entire store catalog, preventing unnecessary processing while store-wide batching remains available during store sync (`sync-all.js`).
   - **Listing Scope vs Account Scope UI Clarification (`EditTabPerformance.jsx`)**: Updated UI header badge and informational tooltips to clarify that reported metrics reflect the single listing ID, differentiating them from store-wide aggregate metrics displayed in eBay Seller Hub.
   - **Monotonic Request Tracking (`EditItemModal.jsx`) [AUDIT-004]**: Tracks in-flight analytics requests via `analyticsFetchRequestIdRef` to discard stale out-of-order network responses when toggling between 30d, 60d, and 90d date ranges.

## Inventory Table Pricing Tooltip & Left-Side Action Ergonomics [ACTION ID: UI-005 / GRID-002]

Refactored the pricing and cost breakdown telemetry hover experience within the inventory data grid to prevent interference with inline cell editing and table scanning.

### Inventory Pricing Ergonomics Capabilities

1. **Right-Side Price Hover Decoupling (`InventoryGridRow.jsx`)**:
   - Removed the intrusive `InventoryPricingTooltip` hover popover triggers (`onMouseEnter` / `onMouseLeave`) from the `Current List Price` and `Landed & Floor` table cells on the right side.
   - Eliminates layout obstruction and prevents popovers from obscuring the `Click to edit` inline editor or neighbouring status tags while navigating numbers.
2. **Dedicated Left-Side Action Icon (`InventoryGridRow.jsx`)**:
   - Added a dedicated amber `CircleDollarSign` button to the sticky left `ACTIONS` toolbar, placed at the end of the action button cluster immediately adjacent to the item description boundary.
   - Styled with subtle amber accent borders (`border-amber-500/25 bg-amber-500/20 text-amber-400 hover:text-amber-300`) and `cursor-help`.
   - Displays the complete pricing breakdown on hover (`onMouseEnter={() => onShowTooltip('pricing_details', item, e)}`), and opens the item's financial dials modal on click (`onClick={() => onOpenEditModal(item)}`).
3. **Adaptive Tooltip Viewport Positioning (`InventoryPricingTooltip.jsx`)**:
   - Updated coordinate placement to distinguish left-side triggers from right-side triggers: when triggered from the left side (`rect.left < 400`), anchors the popover cleanly to the right of the icon (`rect.right + 10`) rather than overflowing left offscreen or covering the actions column.
   - Automatically maintains `translateY(-100%)` flip when approaching the bottom of the browser viewport.
4. **Unified Pricing Engine & Mathematical Formulas (`src/utils/pricingMetrics.js` & `InventoryPricingTooltip.jsx`)**:
   - Centralized pricing breakdown and floor cost calculations into pure JavaScript module `pricingMetrics.js` (`getItemFloorMetrics`).
   - True Net Profit: `listPrice - platformFees - adFees - landedCost`.
   - Margin %: `(True Net Profit / listPrice) * 100`.
   - ROI %: `(True Net Profit / landedCost) * 100`.
   - Break-even Floor Price (0% profit): `(landedCost + platformFlatFee + (buyerShipping * platformFeePct)) / (1 - platformFeePct - adFeePct)`.
   - Min Target Margin Floor: `(landedCost + platformFlatFee + (buyerShipping * platformFeePct)) / (1 - platformFeePct - adFeePct - targetMarginPct)`.
   - Fully accounts for buyer-paid shipping platform fee burden (`buyerShipping * platformFeePct`) in floor numerators and enforces `round2` monetary precision across all figures.
5. **Synchronized Sticky Column Geometry (`InventoryDataGrid.jsx` & `userSettings.js`)**:
   - Expanded default and minimum width for the sticky `actions` column from 140px to 195px (`Math.max(195, columnWidths.actions || 195)`).
   - Enforces identical sticky offsets between the table header and body rows, guaranteeing that all 7 operational action buttons remain visible and aligned without horizontal clipping or scroll drift.

## Telemetry Tooltip Clipping Resolution & eBay Sell Analytics Quota Tracking [ACTION ID: PERF-004 / QUOTA-001]

Resolved tooltip clipping in modal KPI cards and introduced real-time quota tracking for the eBay Sell Analytics API (100 calls per 24 hours).

### Tooltip Ergonomics & Quota Tracking Capabilities

1. **Interactive Tooltip Clipping Resolution (`EditTabPerformance.jsx`)**:
   - Solved the layout issue where the top portion of `InfoTooltip` popovers inside KPI metric cards was clipped by the scrollable modal container boundary (`overflow-y-auto`).
   - Defaulted `position = 'bottom'` (`top-full mt-2`) for all 7 KPI cards tooltips (Total Impressions, Search & Ads, Listing Page Views, 30d Total, Click-Through Rate, Sales Conversion Rate, Confirmed Orders Basis), allowing popovers to expand downward cleanly over the chart area.
   - Added constrained maximum dimensions (`max-w-[calc(100vw-2rem)]`, `max-h-[85vh]`, `overflow-y-auto`) and elevated z-index (`z-50 shadow-2xl`) to ensure lengthy benchmark explanations remain readable without clipping on all screen sizes.
2. **Real-Time eBay Sell Analytics Quota Engine (`functions/api/ebay/analytics.js` & `auctionApi.js`)**:
   - eBay Sell Analytics rate limits developer applications to 100 API calls per rolling 24 hours per developer application, resetting daily at midnight Pacific Time (07:00 UTC / 3:00 AM EDT).
   - Ingestion logs every live external HTTP request into `outpost_sync_history` via `recordSyncRun` with `sync_type = 'ebay_analytics'` and status (`success`, `quota_limited`, or `failed`).
   - Added `getPacificDayStartIso(now)` and `getNextPacificResetIso(now)` to dynamically determine exact midnight Pacific Time in UTC ISO format, handling daylight saving (PST/PDT) transitions.
   - Implemented `getEbayAnalyticsQuota(env, userId)` which queries `outpost_sync_history` for `sync_type = 'ebay_analytics'` and `started_at >= pacificStartIso`, calculating `daily_limit` (100), `used`, `remaining` (max 0, 100 - used), `resets_at`, and `resets_in_hours`.
   - Endpoint `GET /api/ebay/analytics` supports `?quota_only=1` (or `/api/ebay/analytics/quota`), returning the live quota object without triggering external eBay API requests. The quota object is also attached to all standard analytics payloads.
3. **Modal Toolbar & Footer Quota Telemetry (`EditTabPerformance.jsx`)**:
   - Added an **eBay API Quota Pill Badge** in the header toolbar next to the eBay Listing ID badge: `⚡ eBay API: X/100 Used (Y Left)`.
   - Dynamic threshold styling: Emerald for >30 calls remaining, Amber for <=30 calls, and Rose/pulse for <=10 calls.
   - Interactive `InfoTooltip` on the quota badge explaining daily call limits, midnight Pacific reset time, and cache benefits.
   - Added a quota summary readout in the footer bar: `Daily Quota: X/100 used (Y remaining • resets in Zh)`.
4. **Settings View eBay Quota Management (`SettingsView.jsx`)**:
   - Added a dedicated **eBay Sell Analytics Daily Quota (100 Calls / Day)** card under `eBay Scheduled Pull` in the Integrations tab.
   - Features a visual progress bar, used count, remaining count, hours until reset, and an interactive "Refresh Quota" button calling `fetchEbayAnalyticsQuota()`.

## 30, 60, and 90-Day Analytics Window Isolation & Ingestion Decoupling [ACTION ID: PERF-005 / RANGE-001]

Resolved identical metric reporting across 30, 60, and 90-day time ranges caused by date_listed cache clamping and artificial zero-out logic.

### Window Isolation & Telemetry Ingestion Capabilities

1. **Root Cause Analysis of Range Identicality**:
   - During store-wide sync (`POST /api/ebay/sync-all`), Outpost initializes telemetry with a rolling 30-day window (`rangeDays = 30`), populating exactly 30 daily rows in `listing_traffic`.
   - When users switched to 60 or 90 days in `EditTabPerformance`, `onRequestGet` checked `coversDateRange`:
     `const expectedStartDate = dateListedYmd && dateListedYmd > startYMD ? dateListedYmd : startYMD;`
     `if (oldestRowDate <= expectedStartDate) { needsIngestion = false; }`
     Because `item.date_listed` was frequently recent (e.g. within the last 30 days), `expectedStartDate` was clamped to `dateListedYmd`. Because `rows[0].traffic_date` was already <= `dateListedYmd`, the condition evaluated to true, falsely indicating that the 30 rows in DB covered the entire 60 or 90-day range.
   - Additionally, `ingestListingTraffic` artificially zeroed out all dates prior to `date_listed` and concentrated all eBay report activity into dates on or after `date_listed`, causing 30, 60, and 90-day aggregations to calculate identical totals.
2. **Multi-Range Coverage Verification (`functions/api/ebay/analytics.js`)**:
   - Removed artificial `dateListedYmd` clamping and zero-out logic. eBay Analytics reports real historical traffic for the listing ID across the requested window, irrespective of Outpost's local listing date field.
   - Updated `coversDateRange` to verify both row count and date boundary: `rows.length >= rangeDays && oldestRowDate <= startYMD`. If fewer than `rangeDays` rows exist in D1 (e.g. only 30 rows exist when requesting 60 or 90 days), ingestion triggers immediately to retrieve the full 60 or 90-day report from eBay.
3. **Anti-Caching & Payload Freshness (`auctionApi.js` & `worker.js`)**:
   - Added `cache: 'no-store'` to all client `apiFetch` calls to prevent browser HTTP heuristic caching of JSON responses when changing query parameters.
   - Enhanced Cloudflare Worker `addSecurityHeaders` to apply `Cache-Control: no-cache, no-store, must-revalidate` to all `application/json` payloads.

## eBay Seller Hub Telemetry Reconciliation, Granular Off-eBay Views, and Total Impressions Priority [ACTION ID: PERF-007 / TRAFFIC-004]

Reconciled Outpost's telemetry engine with native eBay Seller Hub metrics (eliminating the discrepancy where 1,677 Seller Hub impressions and 3 page views were reported as 57 impressions and 0 views in Outpost).

### Seller Hub Reconciliation & Multi-Source Metrics Capabilities

1. **TOTAL_IMPRESSION_TOTAL Resolution (`functions/api/ebay/analytics.js`)**:
   - In eBay Sell Analytics API, `LISTING_IMPRESSION_TOTAL` accounts only for search result slots and store impressions (e.g. 57 search impressions for listing `336679216292`).
   - In contrast, `TOTAL_IMPRESSION_TOTAL` aggregates search, browse, category pages, item recommendations, and offsite / Promoted placements (e.g. 1,677 impressions matching Seller Hub).
   - Reordered candidate resolution in `extractTotalImpressions` to prioritize `TOTAL_IMPRESSION_TOTAL` before `LISTING_IMPRESSION_TOTAL`, guaranteeing exact alignment with eBay Seller Hub top-line impressions.
2. **Granular Multi-Source View Ingestion (`functions/api/ebay/analytics.js`)**:
   - eBay Seller Hub splits listing visits into `eBay views` (internal search, store, recommendations) and `External views` (search engines, offsite ads, direct links).
   - Expanded `metricsParam` in `ingestListingTraffic` to explicitly query `LISTING_VIEWS_TOTAL`, `LISTING_VIEWS_SOURCE_SEARCH_RESULTS_PAGE`, `LISTING_VIEWS_SOURCE_OTHER_EBAY`, `LISTING_VIEWS_SOURCE_OFF_EBAY`, `LISTING_VIEWS_SOURCE_STORE`, and `LISTING_VIEWS_SOURCE_DIRECT`.
   - Refactored `extractTotalViews` to compute `Math.max(directViews, sourceSum)`: prevents dropping external views (`LISTING_VIEWS_SOURCE_OFF_EBAY`) or non-search internal views (`LISTING_VIEWS_SOURCE_OTHER_EBAY`).
   - Added `extractOffEbayViews` and `extractOnEbayViews` helpers to verify external vs internal traffic distribution.
3. **Search vs. Non-Search / Browse UI Labeling (`EditTabPerformance.jsx`)**:
   - Updated Total Impressions card subtitle and breakdown pill: replaced ambiguous `Ad / Org` with `Browse/Ad` (`promoted_impressions` = total - search) and `Search` (`organic_impressions` = search slot impressions), directly mirroring Seller Hub's `Search slot impressions` and `Non-search impressions` categories.
   - Updated tooltip explanations to provide clear benchmark definitions for both channels.
4. **Click-Through Rate (CTR) Concordance**:
   - Because impressions accurately reflect the full 1,677 count and total views capture all visits (1 eBay view + 2 external views = 3 views), CTR calculates as `(views / impressions) * 100` (~0.12% to 0.18%), matching Seller Hub's rounded `0.1%` rate.

## Sticky Inventory Item Thumbnail & Photo Column [ACTION ID: UI-006 / THUMB-001]

Added a dedicated sticky product thumbnail column positioned directly between `ACTIONS` and `ITEM / DESCRIPTION` in the inventory data grid, rendering a compact visual preview of every item.

### Sticky Thumbnail & Photo Capabilities

1. **Synchronized Multi-Column Sticky Geometry**:
   - `ACTIONS`: Sticky left offset at `0px` (`actionsWidth = Math.max(195, columnWidths.actions || 195)`).
   - `IMAGE`: Sticky left offset at `${actionsWidth}px` (`imageWidth = columnWidths.image || 44`).
   - `ITEM / DESCRIPTION`: Sticky left offset at `${actionsWidth + (isImageVisible ? imageWidth : 0)}px` (`columnWidths.item_name || 220`).
   - In both `<thead>` and `<tbody>`, horizontal scrolling pins all three columns to the left edge in lockstep without visual collision, overlap, or clipping.
2. **Compact Visual Presentation & Graceful Fallback**:
   - 32x32px (`w-8 h-8`) rounded image container (`border border-slate-700/60 bg-slate-900/90`) styled with subtle amber hover ring (`hover:border-amber-500/60 hover:ring-1 hover:ring-amber-500/40`) and hover scale animation.
   - Synchronously extracts image URLs from `item.image_url`, `item.ebay_image_url`, `attributes.ebay_image_url`, `attributes.image_url`, `attributes.image_urls[0]`, and `notes` regex matching eBay/Amazon media URLs via `resolveItemImage`.
   - Reads global in-memory cache `PREVIEW_CACHE` to share resolved image previews across components without duplicate queries.
   - Falls back gracefully to `<Package className="w-3.5 h-3.5 text-slate-600" />` if no photo is available or if the image fails to load.
3. **Interactive Zoom & Edit Integration**:
   - Clicking the thumbnail opens the full item editor modal (`onOpenEditModal`).
   - Hovering over the thumbnail triggers `ItemImageHoverTooltip` (`onShowTooltip('item_image', item, e)`), displaying the high-resolution product photo preview portal.
4. **Thumbnail-Exclusive Image Hover Trigger (`InventoryGridRow.jsx`)**:
   - Decoupled floating image preview tooltip triggers (`onMouseEnter` / `onMouseLeave`) from the item title / description cell.
   - Image preview modal portal strictly triggers only when hovering directly over the item thumbnail element (`ItemThumbnailCell`).
   - Preserved browser tooltip (`title="Click to view & edit full item details"`) and click-to-edit action on the item title cell.

## Inventory and Sales Log Separation [ACTION ID: INV-004 / SALES-002]

Decoupled completed sales from the active inventory grid, establishing the dedicated Sales Log (`SalesLogView.jsx`) as the exclusive single source of truth for sold transactions.

### Inventory and Sales Log Capabilities

1. **Active Inventory Table Focus (`InventoryDataGrid.jsx`)**:
   - Removed the secondary "SOLD ITEMS" divider, accordion, and completed transaction rows from the bottom of `InventoryDataGrid.jsx`.
   - Grid body strictly iterates over `activeItems`, displaying active, listed, and draft items without appending completed sales.
   - Preserved empty state handling: renders informative filter message when no active items match the current query.
2. **Server-Side Non-Sold Filtering (`functions/api/items/enriched.js`)**:
   - `GET /api/items/enriched`: Injects default SQL filter `i.status != 'Sold'` when no specific status filter is provided.
   - Prevents completed sales records from being transferred in active inventory payloads or counted against `pagination.total`.
   - Supports explicit `status` querying and `include_sold=true` query parameters when historical item data is specifically requested.
3. **Inventory Command Bar Status Filter Alignment (`InventoryCommandBar.jsx`)**:
   - Filtered out `'Sold'` from the status selection dropdown (`ALL_STATUSES.filter(s => s !== 'Sold')`).
   - "All Status" counter reflects strictly active and available stock counts.
   - Header summary badges (COGS, Portfolio Value, and Potential Profit) accurately aggregate active and available inventory.
4. **Sales Log Single Source of Truth (`SalesLogView.jsx`)**:
   - Maintained `SalesLogView.jsx` as the standalone interface for all sold transactions, fee reconciliations, and historical profitability reporting.
   - Verified fallback resolution (`GET /api/items/:id`) for viewing and editing item attributes directly from sales records.

## Segmented Inventory Status Quick Tabs [ACTION ID: UI-007 / TAB-002]

Introduced segmented status quick tabs to the Inventory Command Bar (`InventoryCommandBar.jsx`), allowing instant one-click toggling across the core operational stock statuses: "All", "Listed", "Available", and "Kept for self".

### Segmented Status Tab Capabilities

1. **Quick-Switch Operational Tabs**:
   - Dedicated tab buttons for "All" (`''`), "Listed" (`'Listed'`), "Available" (`'Available'`), and "Kept for self" (`'Kept for Self'`).
   - Positioned immediately adjacent to the inventory search box within the unified command bar.
   - Employs horizontal scroll container (`overflow-x-auto`) for seamless responsiveness across mobile, laptop, and ultra-wide displays without layout shifting.
2. **Dynamic Live Count Badges**:
   - Each tab features a monospace pill badge displaying exact real-time item counts (e.g., `Listed (28)`, `Available (10)`, `Kept for self (2)`, `All (40)`).
   - Ingests server-calculated aggregation from `status_counts` via `GET /api/items/enriched` so counts remain constant and accurate across status switching and pagination.
3. **Tactical Amber Design Tokens**:
   - Active Tab: Highlights with amber background tint (`bg-amber-500/20`), amber text (`text-amber-300`), amber border (`border border-amber-500/40`), and subtle ambient glow (`shadow-sm shadow-amber-500/10`).
   - Inactive Tabs: Subtle tactical muted text (`text-slate-400 hover:text-slate-200 hover:bg-slate-800/40`).
   - Inner Badge: Contrasting font-mono pill badge (`bg-amber-500/30 text-amber-200 border-amber-500/50` on active; `bg-slate-800/80 text-slate-400 border-slate-700/50` on inactive).
4. **Bidirectional Two-Way Filter Synchronization**:
   - Clicking any segmented tab instantly sets `statusFilter` in `InventoryContext`, updating the URL query parameters and re-querying active inventory on page 1.
   - The secondary status dropdown (`#inventory-status-filter`) stays in lockstep: selecting a status via tab updates the dropdown, and choosing secondary statuses (e.g. `Draft`, `Unsold`, `Returned`) gracefully clears tab highlights while reflecting active state.

## Automated Listed Transition on eBay Item Connection [ACTION ID: SYNC-005 / EBAY-008]

Automated the lifecycle transition from "Available" to "Listed" status whenever an item is connected to an active eBay listing, automatically moving the item to the "Listed" tab.

### eBay Connection Lifecycle Capabilities

1. **Automatic Status & Platform Transition**:
   - When connecting an eBay listing ID to an "Available" or "Draft" item (via `EbayListingIdModal`, `EditTabFinancials`, `ListingMatchReviewModal`, or `QuickEditDrawer`), Outpost automatically updates the item status to `'Listed'`, assigns platform to `'eBay'`, and records `date_listed`.
   - `functions/api/ebay/sync-item.js`: Guarantees that syncing or connecting an active eBay listing transitions non-sold items to `'Listed'`.
   - `functions/api/items/[id].js`: Intercepts `PUT /api/items/:id` containing `ebay_listing_id` on Available/Draft items, auto-applying canonical `'Listed'` status and date.
2. **Immediate UI Tab Navigation**:
   - Upon completing an eBay connection, `InventoryHubView` automatically triggers `setStatusFilter('Listed')`.
   - The UI switches focus directly to the "Listed" status tab, presenting the newly linked item without requiring manual filter adjustments or tab clicking.

## Status Priority Hierarchy Sorting in Inventory View [ACTION ID: INV-005 / SORT-001]

Enforced automatic primary status sorting across active inventory when viewing all statuses without an active status filter, grouping inventory into a deterministic operational hierarchy.

### Status Priority Sorting Capabilities

1. **Canonical Status Priority Ranking (`src/utils/constants.js`)**:
   - Defines `STATUS_PRIORITY_RANK` and `getStatusRank(status)` mapping operational lifecycle states to deterministic ranks:
     - Rank 1: "Listed"
     - Rank 2: "Available"
     - Rank 3: "Kept for Self"
     - Deterministic remaining ranks: Draft (4), Unsold (5), Returned (6), and unrecognized statuses (99).
   - Case-insensitive trimming ensures consistent ranking regardless of input format.
2. **Default "All" View Hierarchy (`src/context/InventoryContext.jsx`)**:
   - When viewing all statuses (`!statusFilter || statusFilter === 'All'`) under default sorting (`sortPreset === 'default'` or `sortConfig.key === 'created_at' && sortConfig.direction === 'desc'`), items are automatically ordered by Status priority rank.
   - Preserves secondary tie-breaking within identical status ranks: newest acquisition/creation date first (`created_at` descending), followed by deterministic SKU/ID alphanumeric ordering.
3. **Explicit User Sort & Filter Preservation**:
   - Toggling an explicit column sort (e.g. List Price, Margin, Format) or selecting an explicit sort preset bypasses status rank clustering to respect direct user column ordering across all items.
   - When sorting explicitly by the Status column (`sortConfig.key === 'status'`), respects user direction (`asc` or `desc`) based on the canonical status hierarchy rather than arbitrary alphabetical string ordering.
   - Selecting an individual status filter tab (e.g. "Listed" or "Available") displays only items for that status, respecting user column sorting.
4. **Backend D1 Pagination Concordance (`functions/api/items/enriched.js` & `functions/api/items/index.js`)**:
   - Implemented `STATUS_CASE_SQL` in serverless item endpoints: when querying all statuses under default sort, D1 SQLite executes `ORDER BY CASE LOWER(TRIM(i.status)) WHEN 'listed' THEN 1 WHEN 'available' THEN 2 WHEN 'kept for self' THEN 3 WHEN 'draft' THEN 4 WHEN 'unsold' THEN 5 WHEN 'returned' THEN 6 ELSE 7 END ASC, i.created_at DESC`.
   - Ensures multi-page database pagination (`LIMIT / OFFSET`) partitions active items strictly according to the status hierarchy.

## Advanced Dark-Theme eBay Listing Template Generator [ACTION ID: LST-001 / EBAY-009]

Introduced a modular, dark-theme eBay HTML listing generator (`src/utils/ebayTemplate.js`) and integrated it into the Outpost listing copy generator suite (`src/utils/listingCopyGenerator.js`).

### Template Generator Capabilities

1. **Modular Dark-Theme Card Layout (`src/utils/ebayTemplate.js`)**:
   - Implements `generateEbayListingHtml(item)` producing a 900px centered responsive card container (`max-width:900px; margin:0 auto; font-family: Arial, Helvetica, sans-serif; color:#ffffff; line-height:1.5;`).
   - Cards utilize tactical dark charcoal backgrounds (`background-color:rgb(17,17,17)`) and subtle structural borders (`border:1px solid rgb(51,51,51); border-radius:6px; padding:18px; margin-bottom:15px;`).
   - Accents use Outpost tactical gold and amber typography (`color:rgb(241,193,91)` and `border:1px solid rgb(214,181,109)`).
2. **Dynamic Outpost Schema & Inventory API Mapping**:
   - Safely parses stringified JSON `attributes` from Outpost inventory records.
   - Maps Outpost inventory fields dynamically:
     - Title: `item.title || item.item_name || attrs.title || 'Authentic Collectible'`
     - Description: `item.description || item.notes || item.additional_description || attrs.description || ''`
     - Condition Details: `item.conditionDetails || item.condition_details || item.condition || attrs.conditionDetails || 'Please review all photos carefully for the exact condition, quality, and details.'`
     - Key Details: Maps array or newline-separated string `features` to `<li>` elements, with graceful fallback to `Brand: ${brand || 'N/A'}` and `Model: ${model || 'N/A'}`.
     - What's Included: Maps `includedItems`, `included_items`, or `includedInSale` to bulleted list, with fallback to `${title}` and exact item photos.
3. **Intelligent Conditional Authentication Card**:
   - Evaluates whether an item is certified or autographed.
   - If explicit `authentication` object (`{ provider, certNumber, type }`) or Outpost fields (`authenticator`, `cert_number`, `athlete_person`) indicate a certified/autographed piece, the Authentication card renders.
   - If the item is raw, uncertified, or non-autographed (`authenticator` in `'Raw'`, `'Uncertified'`, `'None'`, `'Other'`, `'N/A'`, or empty), the entire Authentication card block is completely omitted (`''`), maintaining a clean, relevant listing.
4. **Copy Generator & Modal Integration (`src/utils/listingCopyGenerator.js`)**:
   - Re-exports `generateEbayListingHtml`.
   - `generateEbayCopy` builds `insertHtml` and full `htmlBody` using `generateEbayListingHtml`, providing immediate dark-theme HTML code and live preview in `ListingCopyModal`.

## Pricing Floor Reconciliation & Tooltip Deconfliction [ACTION ID: CALC-002 / TOOLTIP-001]

Reconciled the Break-Even Floor Price calculation across the table and pricing hover cards, and removed intrusive native browser tooltip popups from overlapping the UI.

### Pricing Reconciliation Capabilities

1. **Floor Price Concordance (`src/utils/pricingMetrics.js`)**:
   - Aligned `getItemFloorMetrics(item)` with the canonical formula in `functions/utils/auction.js` (T-10 Item 1).
   - Removed divergent buyer-paid shipping fee burden from the break-even numerator (`costBasis = landedCost + platformFlatFee + estShippingCost`).
   - Prioritizes authoritative item database fields `item.floor_price || item.min_sell_price`, ensuring the Break-even Floor Price in `InventoryPricingTooltip` and the `Landed & Floor` table column in `InventoryGridRow` display identical values.
2. **Native Tooltip Deconfliction (`src/components/inventory/InventoryGridRow.jsx`)**:
   - Replaced `title="Pricing & cost breakdown (hover for details, click to edit)"` on the pricing action button with `aria-label="Pricing & cost breakdown"`.
   - Prevents the native browser tooltip box from obscuring table values and overlapping the custom glassmorphic pricing breakdown popover.

## Gemini AI Context-Aware eBay Listing Details Generator [ACTION ID: AI-001 / EBAY-010]

Integrated Google Gemini API (`gemini-3.5-flash-lite` primary with `gemini-3.8-flash` and `gemini-2.5-flash` fallbacks) into the Outpost eBay listing generation pipeline to dynamically produce context-aware, HTML-formatted Condition and Key Details cards based on actual item metadata, specs, and seller notes.

### AI Listing Generator Capabilities

1. **Serverless AI Generation Endpoint (`functions/api/ai/generate-ebay-details.js`)**:
   - Route: `POST /api/ai/generate-ebay-details` registered in `src/worker.js` with session authentication (`requireAuth` verifying HttpOnly `auth_token` and `users.token_version`).
   - Ingests item metadata payload (`title`, `brand`, `productType`, `condition`, `conditionHeader`, `conditionSubheader`, `notes`, `specs`, `features`).
   - Queries Google Gemini API using `fetchWithTimeout` targeting `gemini-3.5-flash-lite` via `generateContent`, with transient `429`/`503` exponential backoff retry and automatic fallback to `gemini-3.8-flash` and `gemini-2.5-flash` within a 14-second total budget.
   - Status-Specific Error Surfacing: Distinguishes upstream `503` overload and `429` rate limits from `401`/`403` authentication failures (which return `502` to avoid clearing user sessions while accurately reporting `GEMINI_API_KEY` issues).
   - Strict Output Sanitization & Privacy Protection: Strips markdown code fences (` ```html `), enforces the platform zero em-dash rule, and filters out internal tracking notes (e.g., `Inventory tracked: Lot #...`, `Lot #... · Item #...`, order IDs, ASINs) so warehouse and invoice metadata is never leaked to buyers.
2. **Dynamic Template Injection & Fallback Architecture (`src/utils/ebayTemplate.js`, `src/utils/listingCopyGenerator.js`)**:
   - `generateEbayListingHtml(item)` accepts optional `aiGeneratedMiddleSection`.
   - When provided, seamlessly injects the AI-generated HTML cards directly between the Header Banner and the What's Included / Authentication cards.
   - When absent, empty, or on generation failure, falls back cleanly to the static Condition and Key Details card layout with zero visual regressions.
   - Modernized Outer Template Wrapper: Integrated updated banner (`https://i.ebayimg.com/images/g/fe4AAeSwSO1q8G1~/s-l1600.webp`, 950x100) with subtle bottom border, clean content container delimiters (`ADD LISTING INFO HERE` / `END LISTING INFO HERE`), and a responsive compact dark footer strip with direct store link to "Browse All Listings".
   - Internal Tracking Privacy Filter: `stripInternalTrackingNotes(text)` scrubs internal auction lot numbers (`Lot #...`), item tracking (`Item #...`), and invoice metadata from the Header Banner, Condition description, and middle section.
   - Dual-Copy Actions: `ListingCopyModal.jsx` provides both primary "Copy Full HTML" (`htmlBody`) and dedicated "Copy Insert Only" (`insertHtml`) buttons.
3. **Frontend UI State & Dual-Trigger Ergonomics (`src/components/ListingCopyModal.jsx`)**:
   - Added an amber **"Auto-Generate AI Description"** button with `Sparkles` icon and animated `Loader2` spinner to the eBay tab toolbar and the Collapsible Details Form.
   - Sanitizes item notes on modal load and before submitting to AI so internal lot tracking (`Lot #12862710 · Item #8183938`) is never populated into public description fields or prompts.
   - Follows AUDIT-004 resilience guidelines: gates loading flags in `finally {}` blocks to guarantee button recovery, catches `{ success: false }` payloads, and presents non-blocking accessible error alerts without browser `alert()` dialogs.
   - Displays real-time status pill badges: "AI Active" (emerald) when AI cards are rendered versus "Standard Template" (slate).
   - Provides an on-demand **"Reset to Static"** button allowing sellers to revert instantly to the static template at any time.

## D1 Runaway Write Remediation & Differential Sync Architecture [ACTION ID: PERF-004 / DB-001]

Eliminated high-frequency redundant Cloudflare D1 row and index writes across eBay analytics ingestion, background inventory synchronization, webhook handling, and client auto-polling.

### Write Remediation Capabilities

1. **Differential Traffic Upserts & Store-Wide TTL Gating (`functions/api/ebay/analytics.js`, `functions/api/ebay/sync-all.js`)**:
   - Replaced destructive `INSERT OR REPLACE INTO listing_traffic` (which generated new UUID primary keys and rewrote 4 secondary indexes across all 30 days on every sync) with deterministic row keys (`lt-${listingId}-${ymd}`) and pre-fetched in-memory change detection (`shouldUpsertTrafficRow`) paired with `INSERT ... ON CONFLICT(ebay_listing_id, traffic_date) DO UPDATE ... WHERE`. Unchanged historical days and existing 0-baseline rows execute zero SQLite writes.
   - Gated store-wide `ingestListingTraffic` inside `POST /api/ebay/sync-all` on `ANALYTICS_CACHE_TTL_HOURS` (12h) across active non-sold listings, preventing routine 30-minute price/order syncs from re-ingesting 30-day traffic reports when telemetry is already fresh.
   - Removed unconditional `DELETE FROM auction_item_analytics` and cached-read `UPDATE auction_items SET analytics_fetched_at = ...` from `GET /api/ebay/analytics`.
   - Enhanced HTTP 429 quota fallback in `GET /api/ebay/analytics` to backfill only missing dates (`INSERT OR IGNORE`) when expanding from 30d to 60d/90d, preventing repeated upstream ingestion attempts and sync history writes during quota lockouts.
2. **Active Item Dirty-Checking & Isolate DDL Caching (`functions/api/ebay/sync-all.js`, `functions/utils/syncLogger.js`)**:
   - Implemented in-memory field dirty-checking in `sync-all.js` comparing incoming price, status, platform fees, promoted rate, shipping cost, pricing floors, and serialized attributes against the existing `auction_items` row before executing `UPDATE auction_items`.
   - Removed redundant `UPDATE ebay_oauth_tokens SET last_refreshed_at = datetime('now')` from `sync-all.js` and `find-listings.js` (`tokenHelper.js` updates token timestamps strictly upon actual OAuth refresh).
   - Added a `WeakSet` isolate-level initialization guard (`initializedDbs`) to `ensureSyncHistoryTable` in `syncLogger.js` and removed 4 hot-path `ALTER TABLE` statements, eliminating 6 redundant DDL queries per `/api/sync/settings` and analytics quota call.
3. **Multi-Tab Cooldown, Webhook Idempotency & Durable Object Rate Limiting (`sync-all.js`, `webhook.js`, `InventoryContext.jsx`)**:
   - Added a 3-minute server-side cooldown in `POST /api/ebay/sync-all` for automated background polling (`manual: false`), deduplicating concurrent `setInterval` timers across multiple open browser tabs while allowing manual user syncs (`manual: true`) to run immediately.
   - Gated client-side `setInterval` auto-polling in `InventoryContext.jsx` on `document.visibilityState !== 'hidden'`, and gated `fetchActiveListings()` in `EditItemModal.jsx` to skip sold/returned items.
   - Added deterministic notification ID deduplication (`ebw_${notificationId}` with `INSERT OR IGNORE`) in `POST /api/ebay/webhook`, and connected `env?.RATE_LIMIT_DO` to `vinescout-sales.js` and `vinescout-inventory.js`.

## Dedicated Cloudflare D1 Database Isolation (`outpost-db`) [ACTION ID: DB-002 / INFRA-001]

Decoupled Outpost Tracker from the shared `personal-budget-db` instance by provisioning and migrating to a dedicated Cloudflare D1 SQLite database (`outpost-db`, ID: `c41ad6c7-26f1-4ca8-9af8-82990ccb4566`).

### Dedicated Database Capabilities

1. **Independent Quota & Single-Writer Lock Isolation**:
   - Outpost binds `outpost-db` (`c41ad6c7-26f1-4ca8-9af8-82990ccb4566`) in `outpost/wrangler.jsonc` under the constant Worker binding name `DB` (`env.DB`), isolating Outpost read/write telemetry and SQLite coordinator locks from Finance OS and Wayfinder.
   - Zero application query logic modifications were required as all Worker handlers continue to reference `env.DB`.
2. **Self-Contained Schema Initialization (`auction-schema.sql`)**:
   - Consolidated `CREATE TABLE IF NOT EXISTS users` (and associated indexes) directly into `outpost/auction-schema.sql` alongside all 19 Outpost domain, OAuth, analytics, and sync tables.
   - Local and remote instances are initialized and migrated via `npm run db:migrate:local` (`wrangler d1 execute outpost-db --local --file=./auction-schema.sql`) and `npm run db:migrate` (`wrangler d1 execute outpost-db --remote --file=./auction-schema.sql`).
3. **Synchronized CLI Tooling & UI Status Telemetry**:
   - Updated all administrative CLI scripts (`scripts/check-legacy-hashes.js`, `scripts/manage-integrations.js`, `scripts/migrate-amazon-tokens.js`, `scripts/migrate-ebay-tokens.js`) and `SettingsView.jsx` database status badge to reference `outpost-db`.

## Relational Normalization & Fast-Path Column Engine [ACTION ID: DB-003]

Normalized legacy monolithic JSON document blobs across active eBay listings and inventory item records into first-class relational tables and indexed columns within `outpost-db`.

### Normalization Capabilities

1. **Normalized Active eBay Listings (`ebay_active_listings`)**:
   - Deconstructed the monolithic `ebay_listings_cache.listings_json` blob into discrete relational rows stored in `ebay_active_listings` with columns: `ebay_listing_id` (PRIMARY KEY), `user_id`, `sku`, `title`, `price`, `quantity`, `quantity_sold`, `buyer_shipping_cost`, `is_free_shipping`, `condition`, `status`, `image_url`, `listing_url`, `synced_at`.
   - B-Tree Indexes: Created `idx_ebay_active_user_sku` on `(user_id, sku)` and `idx_ebay_active_user_synced` on `(user_id, synced_at)` for high-speed SKU matching and inventory reconciliation.
   - Dual-Write Compatibility: `functions/api/ebay/listingsCache.js` dual-writes active listings to both `ebay_active_listings` and `ebay_listings_cache` during eBay synchronization, and prunes ended listings relationally.
   - Fast-Path Reads: `getCachedEbayListings` queries `ebay_active_listings` with fallback to `listings_json` if relational rows are missing.
2. **Promoted Fast-Path Item Columns (`auction_items`)**:
   - Promoted frequently accessed JSON attributes onto dedicated first-class columns on `auction_items`: `asin`, `image_url`, `order_id`, `is_vinescout`, `etv`, `tax_cost`, `cert_verified`, `cert_verified_at`.
   - Secondary Indexes: Created `idx_auction_items_asin` on `asin`, `idx_auction_items_order_id` on `order_id`, and `idx_auction_items_vinescout` on `(user_id, is_vinescout)`.
   - Eliminated JSON Parsing Overhead: Updated `functions/api/items/enriched.js`, `functions/api/items/image-preview.js`, `functions/api/import/amazon.js`, and `functions/api/sync/vinescout-catalog.js` to read and write directly to dedicated columns, slashing repetitive in-memory `JSON.parse(row.attributes)` overhead.
3. **Zero-Downtime Data Backfill**:
   - Executed migration `migrations/0010_relational_normalization.sql` across local and remote `outpost-db` instances.
   - Backfilled 33 discrete active eBay listings from existing cache blobs using SQLite `json_each()`, and backfilled 53 inventory records with extracted ASINs, order IDs, image URLs, and VineScout markers.

## Deep Relational Normalization & Normalized Item Store [ACTION ID: DB-004]

Eliminated remaining high-volume JSON text blobs across Outpost inventory items and fee reconciliations by decomposing images, specifications, bullet-point features, platform listing links, and fee breakdowns into discrete relational SQLite tables in `outpost-db`.

### Deep Normalization Capabilities

1. **Normalized Image Gallery (`auction_item_images`)**:
   - Stores multiple product images relationally with columns: `id`, `item_id`, `image_url`, `display_order`, `is_primary`, `caption`, `created_at`.
   - Primary and gallery images are queryable by `(item_id, display_order)` via `idx_item_images_order` and by `(item_id, is_primary)` via `idx_item_images_primary`.
   - Eliminates serialized `images` JSON arrays in item attributes and invoice attachments.
2. **Normalized Specifications & Bullet Features (`auction_item_specs`)**:
   - Stores key-value specifications and product bullet points relationally with columns: `id`, `item_id`, `spec_key`, `spec_value`, `spec_type` (`'spec'` or `'feature'`), `display_order`, `created_at`.
   - Eliminates opaque `specs` and `features` JSON blobs in `auction_items.attributes`.
3. **Normalized Platform Listing Cross-References (`auction_item_platform_listings`)**:
   - Maps multi-platform listing IDs and status relationally with columns: `id`, `item_id`, `platform_id`, `external_listing_id`, `external_url`, `status`, `price`, `synced_at`, `created_at`.
   - Replaces embedded `platform_listings` JSON arrays with compound uniqueness on `(item_id, platform_id)` via `idx_item_platform_listings_unique`.
4. **Normalized Fee Reconciliations (`ebay_reconciliation_fee_lines`)**:
   - Decomposes line-item fee breakdowns into discrete relational records with columns: `id`, `reconciliation_id`, `fee_type`, `amount`, `currency`, `created_at`.
   - Foreign-keyed to `ebay_fee_reconciliations(id)` with cascade deletion and indexed via `idx_fee_lines_recon`.
5. **Normalized Item Store Service (`functions/utils/normalizedItemStore.js`)**:
   - Centralizes relational decomposition on item write paths (`saveNormalizedItemImages`, `saveNormalizedItemSpecs`, `saveNormalizedPlatformListings`) and reconstruction on item read paths (`attachNormalizedItemRelations`).
   - Uses strictly positional `?` parameter bindings (`FIN-AUDIT-001`) with all-or-nothing cascading transactions.
6. **Zero-Downtime Migration (Migration 0011)**:
   - Executed `outpost/migrations/0011_deep_normalization.sql` across both local and remote `outpost-db` instances, expanding the schema to 24 fully normalized relational tables.

## Architecture Hardening & Read/Write Optimization Engine [ACTION ID: PERF-005 / AUDIT-004]

Comprehensive architectural hardening addressing write amplification, constraint mismatches, cross-database bridge honesty, query round trips, and polling timer churn across Outpost Tracker.

### Hardening & Optimization Capabilities

1. **Batch Import Upsert Alignment (`POST /api/import/batch`)**:
   - Corrected conflict targets in `functions/api/import/batch.js` from `ON CONFLICT(id)` to `ON CONFLICT(item_id)` for `auction_sales` and `auction_comps` inserts, matching the tables' unique constraints.
   - Expanded `DO UPDATE SET` clauses to fully synchronize all imported columns (`gross_sale_price`, `buyer_shipping_paid`, `actual_shipping_cost`, `platform_fees_amt`, `net_proceeds`, `net_profit`, `roi_pct`, `days_to_sell`, `comp_1`, `comp_2`, `comp_3`, `manual_avg`, `recommended_list_price`).
   - Eliminates batch rollbacks triggered by `UNIQUE constraint failed: auction_sales.item_id` when re-importing items.
2. **Honest Finance Bridge Contract (`/api/sync/finance` & `FinanceSyncModal`)**:
   - Removed orphaned cross-database queries against non-existent `households` and `accounts` tables in `outpost-db`.
   - `onRequestGet` returns live Outpost realized profit and capital metrics alongside `bridge_status: 'unavailable'` and honest status notice.
   - `onRequestPost` returns `bridge_unavailable: true` without attempting dummy writes.
   - `FinanceSyncModal.jsx` displays an amber informational banner and explains the Worker service binding requirement rather than displaying a false green success toast.
3. **D1 Read Query Round-Trip Reduction**:
   - `functions/api/items/enriched.js`: Batches `statusCountsSql` and `rowsSql` in a single `db.batch()` call, deriving active item counts in memory and eliminating the separate `countSql` round trip for non-sold views.
   - `functions/api/sales/index.js`: Batches summary statistics aggregation (`aggSql`) and paginated row fetching (`rowsSql`) in a single `db.batch()` network round trip.
4. **IRS Schedule C In-Engine SQL Aggregation (`functions/api/reports/tax.js`)**:
   - Replaced the unindexed `SELECT * FROM auction_items` heap load and JavaScript date-loop with direct SQL conditional aggregations (`SUM(CASE WHEN ... THEN true_total_cost ELSE 0 END)`) executed inside SQLite, eliminating Worker memory overhead on tax reports.
5. **Chunked D1 Batch Ingestion (`listingsCache.js` & `sync-all.js`)**:
   - Enforced `CHUNK_SIZE = 50` statement batching in `functions/api/ebay/listingsCache.js` to prevent D1 limit breaches.
   - In `functions/api/ebay/sync-all.js`, decoupled dirty item updates from the concurrency loop into a `dirtyItemUpdates` array flushed in 50-item batches, slashing 30+ separate D1 batch transactions into single flushes.
6. **Polling Timer Churn Stabilization (`src/context/InventoryContext.jsx`)**:
   - Wrapped sync handlers (`handleSyncEbay`, `handleSyncVScout`) with stable `useRef` callbacks.
   - Decoupled the 30-minute and 60-minute background auto-polling `useEffect` from search keystrokes and filter state, preventing timer reset churn on every keystroke.
7. **Database Index Optimization (`outpost-db`)**:
   - Added composite covering index `idx_auction_items_user_status_created` on `auction_items(user_id, status, created_at DESC)` to eliminate sort passes on inventory loads.
   - Added composite index `idx_market_alerts_user_unread` on `auction_market_alerts(user_id, is_read, created_at DESC)`.
   - Dropped redundant duplicate index `idx_auction_sales_item` while retaining canonical `idx_auction_sales_item_unique`.

## Phase 1 Security, Multi-Tenant Isolation & Invariant Hardening [ACTION ID: SEC-001 / AUDIT-005]

Comprehensive edge router hardening, fail-closed authentication lifecycle governance, multi-tenant database isolation, rate-limiter resilience, and formula injection protection across Outpost Tracker.

### Security & Invariant Hardening Capabilities

1. **Central Dispatch Middleware & Route Normalization (`src/worker.js`)**:
   - Dynamic `Vary: Origin`: Emits `Vary: Origin` header whenever `Access-Control-Allow-Origin` dynamically reflects request origin.
   - API Normalization Priority: Normalizes `/outpost/api/*` and legacy `/auction/api/*` prefixes to canonical `/api/*` ahead of the HTML redirect block, preventing API requests from triggering redirects.
   - HTTP 308 Non-API Redirects: Upgraded non-API HTML redirect responses from HTTP 301 to HTTP 308, preserving HTTP request methods (e.g. POST, PUT, DELETE) and payloads.
   - Centralized Route Authentication: Enforces `routeMatch.route.auth` contracts (`'session'`, `'session_admin'`, `'bearer_or_secret'`, `'webhook'`) directly inside the Worker dispatch middleware before invoking underlying endpoint handlers.
2. **Fail-Closed Auth & Session Invalidation (`functions/utils/guard.js`, `apiIntegrations.js`, `auth/*.js`)**:
   - Cookie Scrubbing: Emits `Set-Cookie: auth_token=; Max-Age=0; HttpOnly; Secure; SameSite=Strict; Path=/` on all HTTP 401 and 403 responses.
   - User Status Invariants: Rejects `'Suspended'` accounts with HTTP 403 across `requireAuth`, `resolveIntegrationUserId`, and `auth/login.js`.
   - Token Version Enforcement: Invalidate stale sessions when `tokenTv < user.token_version` and increment `token_version` on email changes.
   - Database Fail-Closed Protection: Catches D1 query errors during authentication and returns HTTP 503 rather than failing open.
   - Pre-fetch Token Protection: `GET /api/auth/verify-email` handles HTML pre-fetch requests safely by redirecting to `/outpost?verified=true` without consuming tokens or mutating user records.
   - Legacy Shared Secret Removed (R2): the `OUTPOST_SECRET_KEY` fallback, the `DISABLE_OUTPOST_SECRET_KEY` gate, and the `checkOutpostSecretKey` helper are gone. `bearer_or_secret` routes authenticate only via signed JWT, active `api_integrations` rows (SHA-256 hash), or `users.amazon_api_token_hash`.
   - Registration Invariants: Sets `created_app = 'outpost'` on user registration and provisions default platforms atomically via `env.DB.batch()`.
3. **Multi-Tenant Uniqueness Scoping & Anti-Takeover Guards**:
   - User-Scoped Uniqueness: Scoped `ebay_listing_id` and `sku` uniqueness checks strictly to `user_id = ?` in `functions/api/items/[id].js`, `functions/api/ebay/sync-item.js`, and `functions/api/import/batch.js`, stripping foreign tenant row metadata from collision responses.
   - Listing Takeover Prevention: `functions/api/ebay/listingsCache.js` enforces `WHERE ebay_active_listings.user_id = excluded.user_id` on conflict updates to prevent cross-tenant record overwriting.
   - Batched Cascade Deletion: Batches item cascade deletions across analytics, traffic, comps, and inventory records via `env.DB.batch()`.
4. **Chunked D1 Batch Execution Utility (`functions/utils/d1Batch.js`)**:
   - Standalone utility `chunkedBatch(db, statements, chunkSize = 80)` guarantees batch executions stay within Cloudflare D1 statement ceilings.
   - Applied across `auto-sku.js`, `listingsCache.js`, and `ebay/analytics.js`, eliminating unhandled write rejections and silent `.catch(() => {})` suppression.
5. **Rate Limiter TTL & Parameterization**:
   - `functions/api/items/enriched.js`: Corrected rate-limiter argument alignment by passing `env.RATE_LIMIT_KV`, `failClosed: true`, and `env.RATE_LIMIT_DO`.
   - `functions/utils/RateLimitCounter.js`: Dynamically computes Durable Object alarm TTL from the active rate-limit window with a 60-second floor instead of hardcoded 15-minute timers.
6. **CSV Formula Injection Sanitization (`src/utils/csvExport.js`)**:
   - Utility `escapeCsvCell(value)` neutralizes spreadsheet formula execution triggers (leading `=`, `+`, `-`, `@`, `\t`, `\r`) by prepending a single quote (`'`) and escaping double quotes.
   - Applied across export workflows in `TaxReportModal.jsx` (sales and supplies ledgers) and `SettingsView.jsx` (inventory items and sales logs).

## Phase 2 Financial Math, Inventory Lifecycle & Ingestion Hardening [ACTION ID: FIN-002 / AUDIT-006]

Unification of pricing and margin calculation engines, exact integer-cent largest-remainder proration, non-destructive transactional rollbacks, lifecycle state guardrails, and hardened invoice and marketplace ingestion pipelines.

### Financial Math & Lifecycle Capabilities

1. **Unified Pricing Engine & Tooltip Concordance (`src/utils/pricingMetrics.js`, `src/utils/feeEngine.js`)**:
   - Engine Delegation: `getItemFloorMetrics` delegates fee breakdown and target price calculations directly to `computeFeeBreakdown` and `computeTargetPriceFromMargin` from `feeEngine.js`.
   - Synchronized Metric Contracts: Returns both percentage and decimal representation (`marginPct`, `marginDecimal`, `roiPct`, `roiDecimal`) alongside full `breakdown` metadata, resolving conflicting profit and target floor numbers between `InventoryPricingTooltip`, `FeeBreakdownPanel`, and `EditItemModal`.
   - Canonical Floor Guarantee: Honors canonical `min_sell_price` from `computePricingFloors` and explicit floor overrides with zero drift between tooltip display and database storage.
2. **Epsilon-Corrected Currency Rounding & Integer-Cent Proration (`functions/utils/auction.js`)**:
   - IEEE-754 Half-Cent Correction: Enhanced `round2` with sign-aware epsilon (`Math.round((n + Math.sign(n) * 1e-9) * 100) / 100`) to eliminate floating-point half-cent truncation (e.g. `1.005` correctly rounding to `1.01`).
   - Hamilton Largest-Remainder Distribution (`distributeCents`): Upgraded `reprorateBatch` to distribute invoice discount, shipping, and tax dollars into exact integer cents weighted by item base costs, guaranteeing that item landed costs sum strictly to the invoice total down to $0.01 without penny loss.
3. **Lifecycle State Guardrails & Non-Destructive Rollbacks**:
   - Exact-Match Gating (`sync-all.js`): Prevents items from prematurely transitioning to `'Sold'` status when eBay order matches are low-confidence or deferred to `PENDING_SALE_MATCH` alerts, keeping items in active `'Listed'` status.
   - Non-Destructive Rollback (`sales/index.js`, `tokenHelper.js`): Pre-checks for existing sale records prior to upsert mutations; if downstream item updates fail, only newly created sales are purged while pre-existing sales remain intact.
   - Sold Field Population (`match-sold-vinescout.js`): Automatically sets `actual_sell_price`, `date_sold`, and `days_on_market` (via `daysBetween`) on `auction_items` when marked sold via VineScout matching.
   - Multi-Line Order Handling: Keys matched lines by `order_id:line_item_id` in `match-sold-vinescout.js` to prevent sibling line items within a multi-item order from being hidden.
   - Unlinked Listing Protection (`sync-item.js`): Preserves item `status` and `platform` when target listing ID and live listing are null, preventing accidental overwriting.
   - Status Normalization (`sync-all.js`, `analytics.js`): Excludes canonical `'Returned'` status alongside `'Sold'` from automated sync and traffic ingestion queries.
4. **Fee Reconciliation Isolation & Platform Input Validation**:
   - Independent Fee Variance (`reconcile.js`): Separates actual platform fees (`finalValueFee + promotedListingFee + paymentProcessingFee + regulatoryFee`) from `shippingLabelCost`, ensuring `feeDelta` compares platform fees apples-to-apples against `estimatedFees` without label cost distortion.
   - Percentage Range Guard (`platforms/[id].js`): Enforces `validatePercentage` (`0 <= fee_pct < 1`) on platform updates to prevent multi-hundred percent rate inputs.
5. **Tax Valuation & Ingestion Parser Hardening**:
   - Asset Valuation Compliance (`reports/tax.js`): Applies `round2` across all revenue and cost aggregations, and excludes non-sellable inventory statuses (`'Kept for Self'`, `'Returned'`) from beginning and ending Schedule C / Form 1125-A inventory calculations.
   - Buyer's Premium Recovery (`pdfInvoiceParser.js`): Captures `adjustments.buyersPremium` from auction invoice text and incorporates it into invoice tax and item landed cost basis, rounding all prorated lines with `round2`.
   - Spreadsheet Parser Hardening (`spreadsheetParser.js`): Imports default fees and shipping costs from `constants.js`, applies `round2` on prorations, and computes pricing floors via `computePricingFloors` even for $0 acquisition items.
   - Amazon / VineScout Ingestion Hardening (`import/amazon.js`, `export/vinescout-inventory.js`): Wraps Amazon import in `withAuth`, queries indexed `order_id`, prevents overwriting already sold items, preserves `taxCostAmt`, and cleans non-canonical statuses from export endpoints.
   - Batch Import Guardrails (`import/batch.js`): Uses `Number.isFinite` to preserve valid 0% fees, rounds manual comp averages with `round2`, and auto-computes pricing floors for unpriced imports.

## Phase 3 Listing Security, Timeouts & Image Sync [ACTION ID: LIST-001 / AUDIT-007]

HTML XSS sanitization across the eBay listing pipeline, Gemini API key hardening, AbortSignal timeout coverage on all external Worker fetches, AES-GCM crypto consolidation, Trading API XML injection protection, settings endpoint hardening, and dual-write image sync to `auction_item_images`.

### Listing Security & Image Sync Capabilities

1. **HTML XSS Sanitization in Listing Templates (`src/utils/ebayTemplate.js`, `src/utils/listingCopyGenerator.js`)**:
   - `escapeHtml(val)` export: HTML entity-encodes `&`, `<`, `>`, `"`, `'` on all untrusted string interpolations in `generateEbayListingHtml`.
   - `sanitizeListingHtml(raw)` export: Strips `<script>`, `<iframe>`, `on*` event handlers, `javascript:` href schemes, and `expression()` CSS values from AI-generated and user-supplied HTML bodies.
   - All interpolated template fields in `generateEbayListingHtml` now pass through `escapeHtml()`: `title`, `description`, `conditionDetails`, `brand`, `model`, `features`, `authentication.*`, and `includedItems`.
   - AI-generated middle section is double-sanitized: `stripInternalTrackingNotes` removes internal lot/item references, then `sanitizeListingHtml` strips residual XSS vectors.
   - `src/utils/listingCopyGenerator.js` re-exports `escapeHtml` and `sanitizeListingHtml`; applies `escapeHtml` on `r.label`, `r.value` in `tableRowsHtml` and on `storeBanner`, `storeName`, `storeUrl` in the HTML footer strip.
   - Word-boundary title truncation fixed in `generateEbayCopy`: replaces `substring(0, 80).trim()` with a `lastSpace`-aware cut (finds last space above 40 chars, falls back to hard cut only when no space exists).
   - `src/components/ListingCopyModal.jsx`: `dangerouslySetInnerHTML` preview now sanitizes via `sanitizeListingHtml(curEbay.htmlBody)` before render.
2. **Gemini API Key Header-Only Security (`functions/api/ai/generate-ebay-details.js`)**:
   - Gemini API key removed from `?key=` URL query parameter; transmitted exclusively via `x-goog-api-key` request header, eliminating key exposure in Worker and proxy access logs.
   - `stripInternalTrackingNotes` deduplication: local copy removed; function now imported from `../../../src/utils/ebayTemplate.js` alongside `sanitizeListingHtml`.
3. **AbortSignal Timeout Coverage on All External Fetches**:
   - `functions/api/items/image-preview.js`: `signal: AbortSignal.timeout(15000)` added to Amazon gateway fetch.
   - `functions/api/market-alerts.js`: `signal: AbortSignal.timeout(15000)` added to gateway comps fetch.
   - `functions/utils/auth.js`: `signal: AbortSignal.timeout(15000)` added to Resend transactional email API fetch.
   - `src/utils/auctionApi.js`: `getTimeoutSignal(optionsSignal, timeoutMs)` helper using `globalThis.AbortSignal.timeout` with `AbortController` fallback applied to `apiFetch()` and all 4 external gateway wrappers: `fetchLiveComps`, `fetchEbayCatalog`, `fetchEbayItemDetail`, `fetchAmazonProduct`.
4. **AES-GCM Crypto Deduplication & Trading API XML Injection Protection (`functions/api/ebay/tokenHelper.js`)**:
   - Deduplication: Removed inline `OLD_SALT`, `NEW_SALT`, `PBKDF2_*`, `deriveKey`, `decryptToken`, `encryptToken`, `bufToBase64`, `base64ToBuf` from `tokenHelper.js`; replaced with `import ... from '../../utils/tokenCrypto.js'` + named re-exports for backward compatibility with existing test imports.
   - XML Injection Protection: `xmlEscape()` helper added to `tokenHelper.js`; `makeXml(callName)` in `updateEbayListingSku` now XML-escapes `accessToken`, `cleanId`, and `cleanSku` before embedding in Trading API SOAP XML payloads.
5. **Settings Endpoint Write-Hardening (`functions/api/sync/settings.js`)**:
   - PUT handler restricted to 4 user-editable fields only: `ebay_auto_sync`, `ebay_sync_interval_m`, `vscout_auto_sync`, `vscout_sync_interval_m`.
   - Server-managed sync timestamps (`last_*_at`, `last_*_status`, `last_*_error`) are always sourced from the existing DB row - never accepted from client body.
6. **Dual-Write Image Sync to `auction_item_images`**:
   - `functions/api/items/image-preview.js`: On successful eBay or Amazon image resolution, now dual-writes to both `auction_items.image_url` (via `COALESCE`) and `auction_item_images` (sort_order=0, is_primary=1, `ON CONFLICT(item_id, sort_order) DO UPDATE`) atomically via `DB.batch()`.
   - `functions/api/ebay/sync-item.js`: Live eBay gallery image now also writes to `auction_item_images` with `ON CONFLICT DO UPDATE` upsert, and sets `auction_items.image_url = COALESCE(image_url, ?)`.
   - `functions/api/items/[id].js` PUT handler: After successful item update writes primary image URL (from `nextAttrs.image_url`, `nextAttrs.ebay_image_url`, or `body.image_url`) to `auction_item_images` relationally.
   - `functions/api/items/[id].js` DELETE handler: Cascade `DB.batch()` now includes `DELETE FROM auction_item_images`, `DELETE FROM auction_item_specs`, and `DELETE FROM auction_item_platform_listings` to prevent orphaned relational rows.
   - `src/components/edit/EditTabDetails.jsx`: Multi-image gallery strip renders clickable thumbnails from `attributes.image_urls`; clicking any thumbnail calls `updateField('image_url', imgUrl)` to promote it as primary without a full save.

## Phase 4 UI/UX Consolidation, Frontend State & Ergonomics [ACTION ID: UI-007 / AUDIT-008]

Pruning of dead editing components and modal mounts, accessible confirm dialog architecture replacing browser `window.confirm()`, centralized 401/403 unauthorized event dispatch, SPA navigation sync, role-based admin gating, monotonic request sequencing, server-side portfolio KPI aggregation, and zero-dependency in-memory platform caching.

### UI/UX & State Hygiene Capabilities

1. **Dead Code Pruning & Clean Single-Path Editing**:
   - Pruned 5 orphaned components totalling ~2,800+ lines: `EditTabListingPricing.jsx`, `LiveFeeReadout.jsx`, `QuickEditDrawer.jsx`, `EbayListingIdModal.jsx`, and `StatusFilterBar.jsx`.
   - Cleaned `src/components/InventoryHubView.jsx`: Removed unused modal imports and unmounted dead `<LogSaleModal>` and `<EbayListingIdModal>` JSX trees, unifying item inspection and eBay listing association into `EditItemModal.jsx`.
2. **Accessible `<ConfirmModal>` Component (`src/components/ui/ConfirmModal.jsx`)**:
   - Replaced all 11 blocking native `window.confirm()` calls across Outpost Tracker with dark-mode first, keyboard-accessible (`Escape` to cancel, backdrop blur) `<ConfirmModal>` and `<ConfirmBannerModal>`.
   - Migrated confirmation flows in `EbayConnectBanner.jsx` (OAuth disconnect), `EditItemModal.jsx` (unsaved changes discard), `InventoryHubView.jsx` (permanent item deletion), `SalesLogView.jsx` (sale record deletion), and `SettingsView.jsx` (auto-assign SKUs, push SKUs to eBay, remove category, delete platform, reset default platform schedules, regenerate API token, revoke API integration).
3. **Session Invalidation & SPA Navigation Synchronization (`auctionApi.js`, `AuthContext.jsx`)**:
   - `src/utils/auctionApi.js` exports `apiFetch` and dispatches `outpost:unauthorized` CustomEvent on both HTTP 401 and HTTP 403 responses (excluding eBay routes).
   - `src/context/AuthContext.jsx` subscribes to `outpost:unauthorized` to clear session state, remove storage keys, and redirect cleanly without full page reloads.
   - Fixed `AuthContext.jsx` logout and legacy reset pushState to dispatch `PopStateEvent('popstate')` so `App.jsx` updates active view reactively.
4. **Role-Based Admin Gating (`App.jsx`, `AppLayout.jsx`, `AdminView.jsx`, `CommandPalette.jsx`)**:
   - Replaced hardcoded email checks with dynamic role evaluation: `user?.role === 'admin' || Boolean(user?.is_admin) || (adminEmail && user?.email?.toLowerCase() === adminEmail.toLowerCase())`.
5. **Raw `fetch()` Migration to `apiFetch`**:
   - Migrated raw browser `fetch()` calls in `App.jsx` (email verification), `AdminView.jsx` (admin stats), `SalesLogView.jsx` (item detail lookup via `getItem`), `MarketAlertsPanel.jsx` (alerts query, mark read, and refresh all), and `InventoryContext.jsx` (platforms fetch via `getPlatforms`) to authenticated, timeout-guarded `apiFetch`.
6. **Monotonic Request Sequencing (`fetchRequestIdRef`)**:
   - Added monotonic `fetchRequestIdRef` sequence guards across `DashboardView.jsx`, `MarketAlertsPanel.jsx`, `AdminView.jsx`, `ViewInvoiceModal.jsx`, and `EditItemModal.jsx` (for `getItem` and `getComps`) to eliminate out-of-order race conditions from asynchronous responses.
7. **Server-Side Portfolio KPI Aggregation & Multi-Column Sorting (`functions/api/items/enriched.js`)**:
   - `/api/items/enriched` queries active portfolio totals (`active_count`, `total_landed_cost`, `total_list_value`) directly via SQLite aggregations and returns them in the `kpis` payload.
   - `src/context/InventoryContext.jsx` exposes `portfolioKpis` to `InventoryHubView.jsx`, ensuring header metrics reflect the entire active portfolio rather than a 50-item paginated page slice.
   - Added server-side sorting support for `net_profit`, `margin`, and `days_in_inventory` in `enriched.js`.
8. **Ergonomics & Zero-Dependency Caching**:
   - Added global keyboard shortcut `/` in `AppLayout.jsx` to focus the search input in the active view when not typing inside input/textarea fields.
   - Added a 60-second in-memory cache for `getPlatforms()` in `src/utils/auctionApi.js` with automatic invalidation on mutations (`createPlatform`, `updatePlatform`, `deletePlatform`, `resetPlatforms`).

## Automated Repricing & Aging-Inventory Decay Engine [ACTION ID: REPRICE-001 / AUDIT-009]

The Automated Repricing & Aging-Inventory Decay Engine introduces algorithmic price adjustments for stagnant inventory, protecting operating capital while enforcing a strict mathematical break-even floor to prevent negative-margin sales.

### Repricing Engine Capabilities

1. **Aging Decay Buckets & Markdown Schedules**:
   - Pure calculation engine implemented in `functions/utils/auction.js` (`computeAgingDecaySuggestion`) and mirrored in `src/utils/feeEngine.js`:
     - `0-30d` (`Hold`): 0% discount, preserves initial asking price.
     - `31-60d` (`Markdown 10`): Suggests a 10% discount off current list price.
     - `61-90d` (`Markdown 20`): Suggests a 20% discount off current list price.
     - `90d+` (`Liquidation`): Suggests an aggressive markdown (30% discount or down to break-even floor) to release tied-up capital.
2. **Floor-Clamped Mathematical Invariant**:
   - Every markdown suggestion is strictly evaluated against the canonical break-even floor price derived from `computePricingFloors` (`target_margin_pct: 0`):
     - `min_sell_price = (true_total_cost + est_shipping_cost + platform_flat_fee) / (1 - platform_fee_pct - boost_pct)`.
     - The suggestion can NEVER fall below `min_sell_price`.
     - If an item's current list price is already at or below the floor, it is marked `at_floor_blocked: true`, locking the price from further downward decay and setting `dollar_drop: 0`.
3. **Database Migration & Schema Extensions (`migrations/0012_repricing_channel_routing.sql`)**:
   - Added `original_list_price` (REAL), `last_repriced_at` (TEXT), `reprice_locked` (INTEGER DEFAULT 0), and `reprice_tier` (TEXT) to `auction_items`.
   - Created composite index `idx_auction_items_reprice ON auction_items(user_id, status, reprice_locked, date_listed)`.
4. **Serverless REST Endpoints**:
   - `GET /api/items/reprice-candidates`: Scans actively listed inventory (`status = 'Listed'` exclusively) for the authenticated user, applies aging calculations from `date_listed` (or creation dates), excludes unlisted inventory (`Available`, `Draft`, `Sold`), and returns categorized candidates with summary statistics (`total_candidates`, `potential_price_drop`, `tier_counts`, `locked_count`, `at_floor_count`).
   - `POST /api/items/reprice-apply`: Accepts batch revisions, re-evaluates the break-even floor on the server to prevent client-side bypass, rejects unlisted items (`status !== 'Listed'`), executes atomic batch updates via `chunkedBatch()`, and optionally pushes price revisions directly to active eBay listings via the eBay Trading API (`updateEbayListingPrice`).
5. **UI Surfacing & Ergonomics**:
   - `InventoryGridRow.jsx`: Displays color-coded age badges (`30d`, `60d`, `90d+`) in the status column and provides an inline lock toggle (`Lock` / `Unlock`) strictly on actively `Listed` items.
   - `InventoryCommandBar.jsx`: Adds a dedicated "Reprice Engine" action button to launch the review workflow.
   - `AgingMarkdownModal.jsx`: Interactive batch modal displaying eligible items by tier, current price vs. suggested price, floor cushion, lock toggle, and one-click execution.

## Sold-Comp Velocity & Channel-Routing Intelligence [ACTION ID: CHANNEL-001 / AUDIT-010]

The Channel-Routing Intelligence system evaluates the real economics of selling an item on national shipped marketplaces (eBay) versus fee-free local pickup channels (Facebook Marketplace, Craigslist, OfferUp).

### Channel-Routing Capabilities

1. **Pure Comparative Economics (`compareChannelEconomics`)**:
   - Evaluates net profit differences side-by-side:
     - `eBay (Shipped)`: Factors in Final Value Fee (FVF), payment processing, promoted listing ad rate, platform flat fee, and seller outbound shipping label cost.
     - `Facebook Marketplace / Local Pickup`: Factors in zero platform commissions (0%), zero shipping cost ($0.00), and optional local buyer cash discounts (e.g. 5% to 10%).
   - Calculates `net_advantage`: The exact dollar difference between local net profit and eBay net profit.
   - Generates automated channel recommendations with human-readable rationale (e.g., "Local pickup yields +$18.50 higher net profit by eliminating shipping expenses and marketplace commissions").
2. **Dual-Template Copy Generation (`generateFacebookCopy`)**:
   - Generates localized copy formatted for Facebook Marketplace, Craigslist, and OfferUp alongside the existing eBay template in `src/utils/listingCopyGenerator.js`:
     - Clean, human-readable title without spammy keyword stuffing (under 100 characters).
     - Formatted local cash asking price.
     - Item condition, athlete/signer, and authenticator certificate verification.
     - Bulleted key features and highlights.
     - Local pickup instructions (safe public meeting location, cash/Venmo/Zelle terms, first-come first-served policy).
     - Internal tracking notes and lot numbers stripped via `stripInternalTrackingNotes`.
3. **UI Integration**:
   - `EditTabFinancials.jsx`: Renders a side-by-side Channel Routing & Profit Comparison card comparing eBay Shipped vs. Facebook Local Pickup with profit margin percentages, fee breakdowns, and advantage callouts.
   - `ListingCopyModal.jsx`: Adds a dedicated "Facebook / Local" tab to the multi-channel listing creator with one-click copy buttons for title, cash price, and full description.

## Resale Operations Command Center & Action Dashboard [ACTION ID: DASH-001 / AUDIT-011]

The Dashboard interface has been upgraded from a passive reporting screen into an operational resale command center focused on high-priority daily workflows:

1. **Top Command & Quick Actions Hub**:
   - Direct action triggers mounted in the dashboard header: "Reprice Engine" (with real-time amber badge of aging listings needing markdowns), "Unlisted Stock" (with count of items in intake awaiting listing), "Sync eBay" (with interactive spinning state), "Sales Log", and "Refresh".
   - Mounted `<AgingMarkdownModal>` allows sellers to review and execute batch price markdowns directly from the dashboard without navigating away.
2. **Executive Financial & Velocity KPIs**:
   - 6 high-density cards displaying Active Capital Deployed (split into listed capital vs. idle available intake), Expected Potential Gross Realization, Realized Net Gain, Blended ROI & Average Turnaround (days to sell), Active Listing Coverage %, and Stagnant Listings Radar.
3. **Operational Action Center**:
   - **Aging Inventory & Repricing Radar**: Shows visual 4-tier distribution bar (0-30d Fresh, 31-60d -10%, 61-90d -20%, 90d+ Liquidation) alongside an interactive list of the 5 oldest stagnant listings with direct "Reprice" buttons.
   - **Unlisted Intake Queue**: Summarizes idle capital tied up in unlisted stock, displaying the top 5 highest-cost items with status "Available" and one-click "List" buttons that navigate directly to Inventory filtered to that item.
4. **Backend D1 Batch Ingestion (`functions/api/dashboard.js`)**:
   - Single atomic `env.DB.batch()` round-trip bundles 12 queries, adding `available_capital`, `listed_capital`, `unrealized_profit`, `aging_summary` (fresh, decay_10, decay_20, liquidation, and locked counts), `stagnant_listings`, and `unlisted_queue`.

## 1-Click eBay Listing Creation & Gemini AI Publishing Engine [ACTION ID: LIST-002 / AUDIT-012]

The 1-Click eBay Listing Creation Engine enables sellers to publish full fixed-price listings directly to eBay from Outpost with a single click, combining Google Gemini AI for context-aware description generation with the eBay Trading API (`AddFixedPriceItem`).

### 1-Click Listing Creation Capabilities

1. **Automated End-to-End Publishing Pipeline**:
   - Single-click action creates the live fixed-price listing on eBay, populating Title (SEO-optimized, max 80 chars), dark-theme HTML description with AI Condition and Key Details cards, Category ID (with eBay catalog category mapping allowed), Condition ID, Item Specifics (Brand, MPN/SKU, Type, Player/Athlete, Grader, Cert Number), and default shipping and return policies.
   - Pictures: Automatically sends existing primary image URL from `auction_items.image_url` or attributes; if no photo is yet uploaded in Outpost, attaches an eBay EPS-hosted placeholder so the listing is successfully created on eBay, allowing the seller to drag-and-drop live photos directly on eBay.
2. **Gemini AI Description & Card Generation (`functions/api/ai/generate-ebay-details.js`)**:
   - Exports `generateAiListingDetails(env, itemData)`: Invokes Google Gemini API (`gemini-3.5-flash-lite` with transient backoff retry and automatic fallback to `gemini-3.8-flash` and `gemini-2.5-flash`).
   - Automatically sanitizes XSS vectors, strips internal tracking notes and warehouse lot codes via `stripInternalTrackingNotes`, and injects cards directly into Outpost's dark-theme HTML template.
3. **eBay Trading API Integration (`createEbayListing` in `functions/api/ebay/tokenHelper.js`)**:
   - Constructs SOAP XML for `AddFixedPriceItem` and `ReviseFixedPriceItem` with XML escaping, CDATA-wrapped HTML description, ConditionID mapping (`1000` New, `2750` Like New, `3000` Used, `1500` Open Box), leaf category resolution, automatic `Object Type` item-specific inference (`resolveEbayObjectType`), and `21919303` fallback preserving live eBay specifics during revisions.
   - Extracts resulting 12-digit eBay `ItemID` and listing URL (`https://www.ebay.com/itm/${itemId}`).
4. **Serverless REST Endpoint (`POST /api/ebay/create-listing`)**:
   - Requires authenticated user session via `requireAuth`.
   - Resolves user's OAuth access token from `ebay_oauth_tokens`.
   - Generates AI description cards on the fly if not pre-supplied.
   - Atomically updates Cloudflare D1 across 3 tables via `env.DB.batch()`:
     - `auction_items`: Updates `ebay_listing_id`, sets `status = 'Listed'`, `platform = 'eBay'`, `current_list_price`, and `date_listed = date('now')`.
     - `ebay_active_listings`: Inserts or updates live cache record.
     - `auction_item_platform_listings`: Inserts or updates platform listing record.
5. **UI Ergonomics & 1-Click Triggers**:
   - `ListingCopyModal.jsx`: Prominently features a "1-Click eBay Listing Creator" card on the eBay tab with real-time status, "Create Listing on eBay" button with spinner, and direct success banner with external link to the live eBay listing.
   - `EditTabFinancials.jsx`: Mounts a "1-Click Create on eBay" trigger directly in the pairing hub header for unlisted items, allowing immediate publishing without leaving the edit modal.
   - `InventoryHubView.jsx`: Integrated with `ListingCopyModal` callback to refresh inventory automatically when a new listing is created.

## Mobile (iPhone 18 Pro) & Tablet (iPad) Responsiveness Engine [ACTION ID: RESP-001 / AUDIT-013]

Comprehensive mobile and tablet responsiveness optimization across all views, modal surfaces, and data tables for iPhone 18 Pro (~402x874 CSS px) and iPad (768px-1366px portrait/landscape):

1. **Root Viewport & iOS Safari Safe Area Insets**:
   - `index.html`: Configured `<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />` enabling hardware notch and Dynamic Island safe-area edge alignment.
   - `src/index.css`: Injected utility classes `.pt-safe`, `.pb-safe`, `.pl-safe`, `.pr-safe`, and `.px-safe` utilizing `env(safe-area-inset-*)`.
   - Global Base Font Zoom Guard: Declared iOS Safari input auto-zoom prevention rule in `src/index.css` (@layer base) enforcing `font-size: 16px !important` on `<input>`, `<select>`, and `<textarea>` elements on viewports `<640px` while maintaining desktop/tablet typography.
2. **App Shell & Navigation Ergonomics**:
   - `AppLayout.jsx`: Converted root shell to dynamic viewport height `h-[100dvh] max-h-[100dvh]`, eliminating bottom navigation and pagination clipping behind dynamic iOS Safari address/toolbar bars.
   - Mounted `Tax / Schedule C` trigger button in `<1024px` mobile/tablet header.
   - Upgraded all touch interactive targets in header and horizontal navigation bar to minimum 40px-44px heights with safe area clearance.
3. **Data Grid & Touch Inline Editing**:
   - `InventoryDataGrid.jsx` & `InventoryGridRow.jsx`: Restricted 3 sticky-left columns (`actions`, `image`, `item_name`) to `lg:sticky` (>=1024px) so iPhone 18 Pro and iPad Portrait viewports scroll the table smoothly without columns occluding scrolled data.
   - Touch Pencils: Upgraded hover-only inline edit pencils (`InventoryGridRow.jsx`, `InlineEditCell.jsx`, `InlineSelectCell.jsx`, `MarketAlertsPanel.jsx`) from `opacity-0 group-hover:opacity-100` to `opacity-70 lg:opacity-0 lg:group-hover:opacity-100` for touch screen accessibility.
   - `InlineEditableCell.jsx`: Added coarse pointer detection (`pointer: coarse`) activating single-tap editing on touchscreen tablets.
   - `InventoryHubView.jsx`: Initialized default view mode to responsive pricing cards on mobile viewports (<640px).
4. **Modal & Dialog Viewport Containment**:
   - Standardized all modal overlays across `EditItemModal.jsx`, `AddInvoiceModal.jsx`, `ViewInvoiceModal.jsx`, `ListingMatchReviewModal.jsx`, `SoldEbayVineMatcherModal.jsx`, `AgingMarkdownModal.jsx`, `TaxReportModal.jsx`, `ListingCopyModal.jsx`, `LogSaleModal.jsx`, and `FinanceSyncModal.jsx` to `max-h-[90dvh]` to `max-h-[94dvh]` with flex-column internal scrolling and bottom safe-area padding.
   - `AddInvoiceModal.jsx`: Converted multi-column grids (Step 1 and Step 2 line items) to responsive `col-span-12 sm:col-span-4/6/8` grids.
   - `EditTabFinancials.jsx`: Restructured the 12-column Accounting Waterfall into responsive columns (`col-span-7 sm:col-span-6` for Line Item, `hidden sm:block sm:col-span-3` for Basis, and `col-span-5 sm:col-span-3` for Amount) with mobile summary subtitles.
   - `CommandPalette.jsx`: Upgraded full-screen mobile dialog to `h-[100dvh]` with `pt-safe` and `pb-safe`.

## Import History Archive & Non-Vine Invoice Standing [ACTION ID: IMP-002 / PNL-001]

The Import History Archive and Non-Vine Standing system provides durable source-document traceability for PDF/XLSX/XLS/CSV imports alongside a clear reconciliation of paid invoice acquisition spend against net sales proceeds with Amazon VineScout items excluded.

### Import History & Source Document Archival Capabilities

1. **Chunked D1 Source File Persistence (`migrations/0013_import_batches_and_files.sql`, `functions/utils/importBatches.js`)**:
   - Captures batch metadata (`id`, `source_type`, `file_name`, `mime_type`, `file_size`, `file_sha256`, `strategy`, `invoice_count`, `item_count`, `sale_count`, `comp_count`, `total_cost_basis`, `has_file_blob`, `created_at`) in `import_batches` and stores encoded file bytes in 512 KB base64 chunks (`BASE64_CHUNK_CHARS = 524288`) inside `import_batch_file_chunks` up to `MAX_IMPORT_FILE_BYTES` (10 MB decoded).
   - `POST /api/import/batch`: Links created `auction_invoices` and `auction_items` to `import_batch_id`, accepts optional `file` payloads (`content_base64`, `sha256`, metadata), returns `import_batch_id` and `has_file_blob`, and rolls back `import_batches` + `import_batch_file_chunks` in `cleanupBatch` on batch failure.
2. **Historical Batch Browsing & Streaming Endpoints**:
   - `GET /api/import/batches`: Lists paginated import history scoped to `user_id` with aggregated `invoice_refs`, counts, total cost basis, and blob availability (`ensureImportBatchTables` WeakSet fallback on missing tables).
   - `GET /api/import/batches/:id`: Returns batch metadata alongside linked `auction_invoices` and `auction_items` (normalizing legacy VineScout flags).
   - `GET /api/import/batches/:id/file`: Reassembles base64 chunks into raw bytes and streams original PDFs (`inline` by default, `attachment` with `?download=1`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN` in `src/worker.js`) or spreadsheet exports with tenant ownership enforcement.
   - `GET /api/invoices` and `GET /api/invoices/:id`: Expose `import_batch_id` and `invoice.import_batch` metadata.
3. **Import History UI Surfaces**:
   - `SpreadsheetImporterModal.jsx`: Computes SHA-256 and encodes raw uploaded PDF/XLSX/XLS/CSV files (<= 10 MB) on import, and adds `Import` / `History` tabs embedding `ImportHistoryPanel`.
   - `ImportHistoryModal.jsx`: Provides `ImportHistoryPanel`, `ImportHistoryModal`, and `SourceFilePreviewModal` (blob-URL `<iframe src={blobUrl} />` inline PDF viewer and download trigger).
   - `ViewInvoiceModal.jsx`: Displays `View Source PDF` and `Source File` download triggers in the invoice header whenever the linked batch has an archived blob.

### Non-Vine Invoice Spend vs. Sold Net Standing Capabilities

1. **Canonical Non-Vine Exclusion Engine (`functions/utils/nonVinePnl.js`)**:
   - Filters out VineScout items via `NON_VINE_ITEM_SQL`, excluding both `is_vinescout = 1` and legacy JSON attributes (`source = 'amazon_vinescout'`, `is_vinescout`, `vine_program`) guarded by `json_valid(i.attributes)`.
   - Tracks `total_non_vine_spend` (excluding `'Returned'` items), `sold_non_vine_cogs`, `active_non_vine_capital`, `kept_non_vine_cost`, `returned_non_vine_cost`, realized `net_payouts`, `net_cash_standing` (`net_payouts - total_non_vine_spend`), `cost_recovery_pct`, and `excluded_vine_items` / `excluded_vine_sold_net_payouts` via parameterized static SQL statements (`buildNonVinePnlStatements`).
   - Repaired `functions/api/items/[id].js` PUT handler so non-Vine paid items with an `asin` no longer get coerced to `is_vinescout = 1`.
2. **Reporting Endpoints & Dashboard Integration**:
   - `GET /api/reports/non-vine-pnl`: Supports date range presets (`all`, `ytd`, `90d`, `30d`) via `?range=`.
   - `GET /api/dashboard`: Embeds all-time `non_vine_pnl` summary inside the single atomic `env.DB.batch()` query.
   - `src/components/dashboard/NonVinePnlCard.jsx` mounted in `src/components/DashboardView.jsx`: Displays interactive timeframe selector (`All Time`, `YTD`, `90D`, `30D`), Total Non-Vine Spend, Non-Vine Net Payouts, Net Cash Standing, recovery bar, cost breakdown (`Sold COGS`, `Active Stock`, `Kept`, `Returned`), and excluded VineScout context pill.

## Multi-Platform Listing Optimization & Validation Engine [ACTION ID: LIST-003]

Dynamic 5-platform listing rules registry, generator, AI optimizer, and pre-publish validation gate spanning `ebay`, `facebook`, `mercari`, `whatnot`, and `reverb`:

1. **Shared Rules Registry (`src/utils/platformListingRules.js`)**:
   - Enforces the `<= 80` UTF-16 code-unit title budget, independent conditional wearable `Size` token (injected strictly on wearables/jerseys, omitted on guitars, pickguards, balls, helmets, CDs, drumheads, and photos), single trailing category emoji outside the hard blocklist, banned hype-word removal, zero em/en dashes, and internal tracking/ASIN stripping.
   - Enforces approved COA verification (`JSA`, `PSA/DNA`, `Beckett/BAS`, `Fanatics`, `B.A.M.`, `UDA`, `Steiner`, `SWAU`, `Schwartz`, MLB/NFL/NBA Authenticated) with direct lookup URL routing (`src/utils/certLookup.js`), including updated Beckett verification endpoint (`https://www.beckett-authentication.com/get-data/${certNumber}`), and rejects banned COA issuers (`Coach's Corner`, `USA Authentics`, `Operation Bullpen`, etc.).
   - Enforces anti-spoofing brand guardrails preserving multi-word signer names (such as `Taylor Swift`) while blocking leaked OEM/league tokens: Facebook (`brand: null` on custom jerseys and unbranded display guitars), Mercari (`brand: "No Brand"` on custom jerseys), Reverb/eBay (`brand: "Unbranded"`, model `"Custom Display Acoustic Guitar"` on unbranded display guitars).
   - Computes exact fee-adjusted pricing guidance per platform: Reverb (`ceil((net + 0.49) / 0.9181 * 1.12)`), Whatnot (`ceil((net + 0.30) / 0.891 * 1.12)`), Mercari (`ceil(net * 1.18)`), Facebook (`ceil(net * 1.15)`), eBay (`ceil((net + 0.40) / 0.864 * 1.12)`).
   - Resolves platform logistics: Facebook Tier 1 High-Value (`Local Police Precinct lot or QuikTrip (QT) Safe Place lot`) vs Tier 2 Lower-Risk (`Mason Mill Park`) meetups with `["Cash", "Apple Pay"]` only and `relist_title` (`<= 80` UTF-16); Mercari plain text `<= 1000` chars with zero URLs and `8-12` hashtags; Whatnot packed weight tiers and live-show scannable bullet notes; Reverb `3-day` handling, `< 48"` box disclosure, and double title + Block 1 pickguard disclosure; eBay restores full modular dark-card layout (`background-color:rgb(17,17,17); border:1px solid rgb(51,51,51);` with gold headings `rgb(241,193,91)`), store banner image (`fe4AAeSwSO1q8G1~`), delimiters (`ADD LISTING INFO HERE` / `END LISTING INFO HERE`), compact dark footer strip with `Browse All Listings` link, and dual `htmlBody` / `insertHtml` output for modal display and clipboard copy.
2. **AI JSON Mode & Worker Wiring (`functions/api/ai/generate-ebay-details.js`, `src/worker.js`, `src/utils/auctionApi.js`)**:
   - Uses `gemini-3.5-flash-lite` (8s, 1 transient retry) + `gemini-3.8-flash` (10s) + `gemini-2.5-flash` (10s) fallback within a 14s budget via `x-goog-api-key`, surfaces status-specific 503/429/401-403 errors, enforces `"Smoke-Free Collection"` across all generated platform listings (`ebay`, `facebook`, `mercari`, `whatnot`, `reverb`), and routes `mode: 'platform_listing'` (`POST /api/ai/generate-ebay-details`) via `generateAiPlatformListing(env, itemData)`.
   - Re-exports `PLATFORM_RULES_REGISTRY`, `getPlatformRules`, `buildPlatformPayload`, and `validatePlatformPayload` from `src/worker.js` while keeping the 85-route manifest intact.
   - Exposes `generateAiPlatformListingApi(payload)` in `src/utils/auctionApi.js` and `generateReverbCopy` / `generatePlatformListing` in `src/utils/listingCopyGenerator.js`.
3. **Amber Tactical Listing Studio UI (`src/components/ListingCopyModal.jsx`)**:
   - Replaces static tabs with the 5-platform selector (`eBay`, `Facebook`, `Mercari`, `Whatnot`, `Reverb`) displaying live UTF-16 `XX/80` counters and validation dots, memorabilia/wearable size/variant guard controls, `AI Optimize` + `Copy JSON` actions (`finally {}` loading reset, non-blocking error banner), 4-photo upload sequence, pricing breakdown (`tabular-nums`), and live Pre-Publish Validation Gate checks.

## Product-Specific Item Detail, Prep, Framing & Auth Tier Engine [ACTION ID: INV-006 / ITEM-001]

Restructured Outpost's Item Detail schema, intake/edit modals, grid/card displays, and downstream listing/comps pipelines into a lean, category-aware architecture tailored to sports and music memorabilia alongside retail goods:

1. **Promoted D1 Operational & Valuation Columns (`migrations/0014_item_detail_fields.sql`, `auction-schema.sql`)**:
   - Added 8 high-signal columns to `auction_items`: `item_subtype`, `item_condition`, `condition_notes` (buyer-facing disclosure separate from private `notes`), `auth_type` (`Witnessed`, `Basic Cert`, `Full LOA`, `Graded Slab`, `Team / League Holo`, `Uncertified`), `prep_status` (`Ready`, `Needs Auth`, `At Authenticator`, `Needs Framing`, `At Framer`, `Needs Case/Clean`), `framing_status`, `source_vendor`, and `storage_location`, plus partial index `idx_auction_items_prep_status`.
   - Fixed `PUT /api/items/:id` fast-path persistence so `cert_verified` and `cert_verified_at` D1 columns stay synchronized with `attributes` JSON.
   - Expanded `CLIENT_SETTABLE_ATTR_KEYS` in `functions/api/items/[id].js` with allowlisted category-specific keys while strictly preserving `MED-6` mass-assignment exclusions.
2. **Canonical Category Registry & Conditional UI (`src/utils/itemCategories.js`, `src/components/edit/EditTabDetails.jsx`, `EditItemModal.jsx`)**:
   - Eliminated duplicate Athlete/Sport, Authenticator/Cert, and 135-line VineScout cards from `EditTabDetails.jsx` (replacing VineScout duplication with a compact tab-switch pill).
   - Dynamically renders only the 2-6 relevant fields per resolved category group (`jersey_apparel`, `sports_gear`, `music_instrument`, `music_media`, `photo_print`, `trading_card`, `general`), auto-syncing `is_wearable`, `is_custom_jersey`, and `is_pickguard_guitar` guardrails and collapsing memorabilia/auth fields on general retail items.
   - Aligned `src/utils/certLookup.js` with approved COA issuers (`SWAU`, `B.A.M.`, `Schwartz`, `MLB/NFL/NBA Authenticated`) and unified `AddInvoiceModal.jsx` with optional `Source Vendor`, `Condition`, and `Prep Status` intake controls.
3. **Header, Grid, Card, Comps & eBay Publishing Integration**:
   - `EditModalHeader.jsx`, `PricingCard.jsx`, `InventoryDataGrid.jsx`, and `InventoryGridRow.jsx` surface `prep_status`, `framing_status`, `item_condition`, `color`, `auth_type`, `storage_location`, and `source_vendor` (optional default-hidden inline-editable table columns).
   - Wired `color`, `item_condition`, `condition_notes`, `auth_type`, `framing_status`, `ink_color`, `signature_location`, `dimensions`, and trading card fields into `ebayTemplate.js`, `platformListingRules.js`, `ebaySearch.js`, `ListingCopyModal.jsx`, `functions/api/ai/generate-ebay-details.js`, `functions/api/ebay/create-listing.js`, and `functions/api/ebay/tokenHelper.js` (eBay `ConditionID` and `ItemSpecifics` XML including `Color`).

## Cookie Session Continuity & Auto-Save Flush Hardening

- **SSO Cookie Session Continuity (`src/context/AuthContext.jsx`)**:
  - Defaults `isRememberMe` to `true` unless `sessionStorage.outpost_remember_me === 'false'`, preventing premature 15-minute idle logouts when arriving via a 30-day SSO cookie from Landing Hub or Finance OS.
  - Adds proactive `/api/auth/me` session refresh every 90 minutes and on `visibilitychange` (`visible`), and stores `outpost_current_user_id` in `sessionStorage` for user-scoped UI settings.
- **EditItemModal Auto-Save Flush & User-Scoped Settings (`EditItemModal.jsx`, `userSettings.js`)**:
  - `EditItemModal.jsx` tracks `pendingAutoSaveRef` and flushes debounced `est_shipping_cost` and `target_margin_pct` updates on modal unmount, `visibilitychange` (`hidden`), and `beforeunload`.
  - `src/utils/userSettings.js` scopes `outpost_user_settings_v1` by `outpost_current_user_id` with fallback to the legacy un-scoped key.

## Pristine Auction Invoice Discount Adjustments & Idempotent Batch Proration [ACTION ID: IMP-003]

Fixed end-to-end parsing, proration, persistence, and preview display for Pristine Auction invoices containing negative promo/referral adjustments and `Adjustment Total` lines (e.g., Invoice `#4824988`: Final Price `$18.46`, Shipping & Processing `$4.11`, Tax `$1.80`, `"Armyatc22 Fan" -$20.00`, `Adjustment Total -$20.00`, `Grand Total $4.37`):

1. **Signed Currency & Adjustment Table Parsing (`src/utils/pdfInvoiceParser.js`)**:
   - Exported `extractSignedCurrency(line)` to parse `-$20.00`, `$-20.00`, `($20.00)`, `(20.00)`, `-20.00`, and `$20.00` without losing negative signs.
   - Guarded section header transitions so lines containing currency amounts (e.g. `Adjustments Total -$20.00`) are never skipped.
   - Captures named negative adjustment rows inside `ADJUSTMENTS` (such as `"Armyatc22 Fan" -$20.00`) alongside `Adjustment Total`, reconciling row totals against `Adjustment Total` without double-counting and distinguishing `Grand Total` from `Auctions Won Total` / `Adjustment Total`.
   - Applies Hamilton largest-remainder cent distribution via `reprorateBatch` (re-exported from `src/utils/formulaPreview.js`), clamping item `true_total_cost` at `>= $0.00` for fully promo-covered invoices.
2. **Batch Import Proration Persistence & Re-Import Guard (`functions/api/import/batch.js`)**:
   - Replaced hardcoded `1, 0, 0, 0` proration column writes on `INSERT INTO auction_items` with actual `proration_weight`, `prorated_discount`, `prorated_shipping`, and `prorated_tax` values, with server-side `reprorateBatch` reconciliation when an invoice has adjustments and incoming items omit proration.
   - Preserves `$0.00` `true_total_cost` instead of falling back to `item_base_total`.
   - Deduplicates non-generic `invoice_ref` append re-imports in place (updating invoice totals and matched item cost basis/proration while preserving existing `sku`, `status`, `current_list_price`, and `ebay_listing_id`), with pre-update row snapshots restored by `cleanupBatch` on mid-batch failure (AUDIT-001).
3. **Spreadsheet Normalization & Import UI Preview (`spreadsheetParser.js`, `SpreadsheetImporterModal.jsx`, `ViewInvoiceModal.jsx`)**:
   - Normalizes negative spreadsheet discount/adjustment values via `Math.abs(...)` and preserves `$0.00` landed costs via nullish coalescing (`??`).
   - Adds a dark-mode responsive Invoice Financial Breakdown strip (Base Total, Adjustments / Disc, Shipping, Tax & Fees, Net Landed) to the `SpreadsheetImporterModal` review step and clamps `ViewInvoiceModal` net landed total at `$0.00`.
4. **Universal Item Title & Field Editing (`EditModalHeader.jsx`, `InventoryGridRow.jsx`, `functions/api/items/[id].js`, `EditTabDetails.jsx`)**:
   - Made the item Title directly editable in `EditModalHeader.jsx` (accessible from every modal tab, including `Listing & Financials`) and added inline Title editing via the pencil trigger in `InventoryGridRow.jsx`.
   - Fixed `PUT /api/items/:id` field merging to check `!== undefined` instead of `??` / `!= null`, allowing users to update or clear any nullable item field (`category`, `sport_genre`, `athlete_person`, `authenticator`, `cert_number`, `notes`, `best_listing_window`, `current_list_price`, `actual_sell_price`, `ebay_promoted_rate`, `date_listed`, `date_sold`).
   - Fixed `EditTabDetails.jsx` Net Proration sign formatting for negative net proration (discount > shipping + tax).
5. **Dynamic Platform-Aware Sale Fee & Shipping Defaults (`src/utils/platformSaleDefaults.js`, `LogSaleModal.jsx`, `EditItemModal.jsx`)**:
   - Added `resolvePlatformSaleDefaults` and `isLocalPickupPlatform` resolving exact `fee_pct`, `flat_fee`, and local vs shipped defaults across all user-configured platforms and `DEFAULT_PLATFORMS` (`eBay`, `eBay (Promoted 2%/5%)`, `Facebook Marketplace (Local)`, `Facebook Marketplace (Shipped)`, `OfferUp`, `Mercari`, `Whatnot (Live)`, `COMC`, `PWCC`, `Craigslist`, `Other`).
   - Switching Selling Platform in `LogSaleModal.jsx` immediately updates `platformFeePct`, `platformFlatFee`, `buyerShippingPaid`, `actualShippingCost`, `paymentProcessingAmt`, `promotedListingFee`, and auto-recalculates `netEarnings` (zeroing shipping and all fees for local pickup channels like `Facebook Marketplace (Local)` and `Craigslist`, and restoring item shipping for shipped channels). Displays a live fee/shipping summary pill on the breakdown toggle, locks shipping inputs at `$0.00` for local pickup platforms, preserves `0%` fee rates when editing existing sales, and prevents async eBay auto-fill (`handleAutoFillFromEbay`) from re-triggering on `Gross Sale` edits or overwriting local pickup `$0.00` shipping/fees.
   - Aligned `EditItemModal.jsx` `handlePlatformChange` with `resolvePlatformSaleDefaults` so switching to a local platform also zeros shipping and ad boost rates.
6. **Instant Inline Platform Selection & Sold Item Detail Editing (`InlineSelectCell.jsx`, `InventoryGridRow.jsx`, `SalesLogView.jsx`, `functions/api/items/[id].js`, `functions/api/sales/[id].js`)**:
   - `InlineSelectCell.jsx` applies optimistic state (`optimisticValue`) and fires `onUpdated` immediately on selection, preventing selected platforms/categories/statuses from reverting when moving to the next cell before the `PUT` completes. `InventoryGridRow.jsx` passes `resolvePlatformSaleDefaults` via `buildPatch` when changing `platform` inline.
   - `SalesLogView.jsx` makes the `Platform` badge in the Sales Log table directly editable inline via `handleInlinePlatformChange`, recalculating fees, shipping, net proceeds, and summary KPIs immediately.
   - `PUT /api/items/:id` preserves existing `auction_sales` payouts, shipping, fees, and `ebay_order_id` when editing metadata on an already-`Sold` item, while `PUT /api/sales/:id` syncs `platform` changes back onto `auction_items`.




## Phase 1 High-Impact Workflow & UX Quick Wins [ACTION ID: UX-001 / INV-007]

Implemented schema-neutral UX, data quality, intake fidelity, and navigation upgrades across Outpost:

1. **Deterministic Listing Readiness Score & Grid Persistence (`src/utils/listingReadiness.js`, `InventoryGridRow.jsx`, `InventoryDataGrid.jsx`, `EditModalHeader.jsx`)**:
   - Added `computeListingReadiness(item)` scoring 6 deterministic pre-listing gates (`photo`, `cost`, `shipping`, `condition`, `cert`, `floor`, including Amazon Vine `$0` ETV cost exemptions and local-pickup shipping exemptions) and `matchesDataHealthFilter(item, healthFilter)`.
   - Added color-coded Readiness pills (`Ready 6/6`, `Prep X/6`, `Block X/6`) with hover/focus check-breakdown tooltips in `InventoryGridRow.jsx` and `EditModalHeader.jsx`.
   - Wired grid row `reprice_locked` toggle (`handleToggleRepriceLock`) directly to `PUT /api/items/:id` with optimistic rollback and non-blocking error banner escalation on failure; upgraded `commitInlineTitle` to revert optimistic titles cleanly on error.
   - Unified inline COA authenticator options around `AUTHENTICATORS` from `src/utils/certLookup.js` and connected the grid `suggested` pricing tooltip to `InventoryPricingTooltip`.
2. **Single-Source Columns, Unified Categories & Command Bar Controls (`userSettings.js`, `InventoryDataGrid.jsx`, `InventoryCommandBar.jsx`, `InventoryContext.jsx`, `InventoryHubView.jsx`, `functions/api/items/enriched.js`)**:
   - Consolidated duplicate column arrays to export single-source `DEFAULT_COLUMNS` and `COLUMN_PRESETS` (`compact_pricing`, `memorabilia_coa`, `prep_warehouse`, `all_columns`) alongside deduplicated `DEFAULT_CATEGORIES` in `src/utils/userSettings.js`.
   - Mounted an in-bar `Columns` popover (1-click presets and individual column toggles) plus `Prep Status` (`prep_status`), `Source` (`Paid` / `Amazon Vine` via parameterized `source_type` SQL filtering in `GET /api/items/enriched`), and `Data Health` (`ready`, `missing_photo`, `missing_cert`, `zero_shipping`, `below_floor`) filters + `Reset` action in `InventoryCommandBar.jsx`.
3. **Intake Modal & Backend Fidelity (`AddInvoiceModal.jsx`, `AmazonItemModal.jsx`, `functions/api/invoices/index.js`, `functions/api/import/batch.js`, `SpreadsheetImporterModal.jsx`)**:
   - Added `cert_number`, `storage_location`, optional `image_url`, smart `Signed / COA?` category toggling (clearing default `'JSA'` when switching to non-memorabilia retail categories), and automatic category shipping defaults via `getCategoryShippingDefault(category, framingStatus)` (preserving manual edits) to `AddInvoiceModal.jsx`.
   - Switched `AmazonItemModal.jsx` to `ALL_ITEM_CATEGORIES` and added Amazon Vine (`isVineItem`, `$0 / ETV / Tax Cost`, `"Use as Cost"` helper), `item_condition`, `brand`, `model`, `storage_location`, and smart shipping defaults passed to `createInvoice()`.
   - Updated `POST /api/invoices` to validate `etv`, `tax_cost`, and `attributes` against `CLIENT_SETTABLE_ATTR_KEYS` (rejecting negative money or disallowed attribute keys with HTTP `400`), persist `asin`, `order_id`, `image_url`, `is_vinescout`, `etv`, `tax_cost`, `storage_location`, and `attributes`, dual-write primary photos into `auction_item_images` (`sort_order = 0`, `is_primary = 1`) when `image_url` is provided, and roll back `auction_item_images`, `auction_items`, and `auction_invoices` atomically in the `catch` block (`AUDIT-001`) using strictly parameterized `?` bindings.
   - Updated `POST /api/import/batch` to enforce `etv`/`tax_cost`/`attributes` allowlist checks, normalize missing or `'Memorabilia'` fallback categories to `'Other Memorabilia'`, and persist `asin`, `order_id`, `image_url`, `is_vinescout`, `etv`, `tax_cost`, and `attributes` on insert and upsert. Replaced raw `fetch()` in `SpreadsheetImporterModal.jsx` with `apiFetch()`.
4. **Navigation, Command Palette, Dashboard Intake Feed & Contrast Fixes (`AppLayout.jsx`, `CommandPalette.jsx`, `DashboardView.jsx`, `SalesLogView.jsx`)**:
   - Wired the mobile header `Sync` button in `AppLayout.jsx` to `handleSyncEbay({ manual: true })` with spinner state and dismissible alert banners.
   - Added 5 Quick Create / action shortcuts (`+ New Purchase Invoice`, `+ Add Amazon / Vine Item`, `Import PDF / Workbook`, `+ Log Sale`, `Launch Reprice Engine`) and direct `EditItemModal` routing on SKU search hits in `CommandPalette.jsx` via `pendingCommandAction` in `InventoryContext`.
   - Replaced Section 6 static shortcuts in `DashboardView.jsx` with the live `Latest Inventory Intake` feed (`data.recent_acquisitions`) showing status, category/invoice ref, cost basis, break-even floor, and click-to-open navigation.
   - Upgraded `SalesLogView.jsx` KPI card labels from `text-[7.5px]` / `text-slate-400` to accessible `text-[10px] sm:text-[11px] text-slate-300`.

## Pristine Auction Default Condition & Authentic Used Handling [ACTION ID: COND-001]

1. **Condition helpers (`src/utils/itemCategories.js`)**: `ITEM_CONDITIONS` now includes `Like New` and `Authentic Used / Game-Used`. New exports `isAuthenticUsedMemorabilia`, `isPristineAuctionItem`, and `resolveDefaultItemCondition`. Pristine Auction signed items default to `Like New` unless game-used, stage-played, or worn signals exist (negations such as "never used" or "non-stage-played" are ignored). Explicit user conditions are never overwritten. Amazon and Vine items are excluded.
2. **Intake**: `pdfInvoiceParser.js` and `spreadsheetParser.js` set `source_vendor` and `item_condition`. `POST /api/invoices` and `POST /api/import/batch` fill missing values server-side. `AddInvoiceModal.jsx` auto-fills untouched rows for Pristine invoices and offers an "Authentic Used" checkbox. `EditTabDetails.jsx` and `ListingCopyModal.jsx` offer the same override.
3. **Listing output**: `resolvePlatformCondition` maps `Like New` and `Authentic Used` correctly for Reverb, Whatnot, Mercari, and Facebook. `ebayTemplate.js` writes tailored condition copy. `create-listing.js` no longer injects a "brand new in unopened box" banner for non-new items. `resolveEbayConditionId` returns `3000` for Authentic Used and `2750` for Like New.
4. **Backfill**: `migrations/0015_pristine_default_condition_backfill.sql` is a data-only update (no schema change) applied to local and remote `outpost-db`.

## Phase 2 Schema-Driven Dynamic Item-Type Forms & Additive D1 Metadata [ACTION ID: UX-002 / DB-005]

1. **Pure-ESM Item Type Schema Registry (`functions/utils/itemTypeSchema.js`, re-exported by `src/utils/itemCategories.js`)**:
   - Defines 8 item-type profiles (`autographed_apparel`, `autographed_sports_equipment`, `autographed_music_instrument`, `autographed_music_media`, `autographed_photo_print`, `trading_card_slab`, `amazon_vine_retail`, `general_resale_merchandise`), `resolveItemType()`, `getSchemaFieldsForType()`, `getSmartShippingDefault()`, `computeAddonCost()`, and `sanitizeItemAttributes()`.
   - Expands `CLIENT_SETTABLE_ATTR_KEYS` in `functions/api/items/[id].js` with `upc`, `weight_oz`, `pkg_length_in`, `pkg_width_in`, `pkg_height_in`, `addon_auth_cost`, `addon_framing_cost`, `addon_case_cost`, and `addon_notes`.
2. **Additive Migration `0016_item_lifecycle_and_cost_addons.sql` & Backfills**:
   - Adds `auction_items.item_type` (`TEXT`), `auction_items.addon_cost` (`REAL NOT NULL DEFAULT 0.0`), `auction_invoices.buyers_premium` (`REAL NOT NULL DEFAULT 0.0`), and partial index `idx_auction_items_user_type`.
   - Idempotently normalizes `Memorabilia` to `Other Memorabilia`, `MLB` to `Baseball`, backfills missing `image_url` from `attributes.ebay_image_url`, and backfills `item_type` from `category` and `is_vinescout`.
3. **Shared `<DynamicItemFields />` & Cost-Addon Preservation (`src/components/forms/DynamicItemFields.jsx`, `AddInvoiceModal.jsx`, `AmazonItemModal.jsx`, `EditTabDetails.jsx`, `EditItemModal.jsx`, `SpreadsheetImporterModal.jsx`)**:
   - Mounted `<DynamicItemFields mode="intake" />` in `AddInvoiceModal.jsx` (plus Step 1 `buyers_premium`) and `AmazonItemModal.jsx`, `<DynamicItemFields mode="full" />` in `EditTabDetails.jsx`, and `<DynamicItemFields mode="batch_defaults" />` + inline Category/COA edits in `SpreadsheetImporterModal.jsx`.
   - Fixed `EditTabDetails.jsx` and `PUT /api/items/:id` so editing `unit_price` preserves `addon_cost` inside `true_total_cost`.
4. **Upgraded Title Metadata Extraction (`src/utils/spreadsheetParser.js`)**:
   - `extractMetadataFromTitle()` now extracts quoted `inscription`, `framing_status`, `dimensions`, `item_type`, and expanded categories (`Guitar`, `Pickguard`, `Basketball`, `Mini Helmet`, `CD / Vinyl`, `Album Flat`, `Drumhead`, `Framed Photo`).
  - **Default Outbound Shipping Baseline**: Updated `DEFAULT_EST_SHIPPING_COST`, `getCategoryShippingDefault()`, `getSmartShippingDefault()`, `AddInvoiceModal.jsx`, and `AmazonItemModal.jsx` to default outbound shipping to `$6.95` for standard items, preserving higher defaults only for large items (`Framed` / `Framed Photo` `$18.00`, `Guitar` `$45.00`, `Helmet` / `Basketball` `$14.50`) and `Bat` (`$14.50`).
  - **Gemini Backup Key Failover (`functions/api/ai/generate-ebay-details.js`)**: Added `resolveGeminiApiKeys()` and `callGeminiWithKeyFailover()` to automatically fail over from `GEMINI_API_KEY` to `GEMINI_API_KEY_BACKUP` on upstream quota, billing, auth, or availability errors.
  - **Near-Fullscreen Item Editor (`src/components/EditItemModal.jsx`)**: Expanded `EditItemModal` from `max-w-3xl` (`768px`) to `max-w-[96vw] xl:max-w-[1440px]` and `h-[94dvh] max-h-[94dvh]` so all editor tabs and multi-column detail/financial cards display cleanly without tab overflow.
  - **Non-Destructive Item Bundling (`migrations/0017_item_bundles.sql`, `BundleTieCard.jsx`, `EditTabFinancials.jsx`, `InventoryGridRow.jsx`, `LogSaleModal.jsx`, `InventoryHubView.jsx`, `items/[id].js`, `enriched.js`, `reprice-candidates.js`, `reprice-apply.js`, `sales/index.js`, `sales/[id].js`, `tokenHelper.js`, `auction.js`)**: Added `auction_items.bundle_parent_id` so multiple inventory items (such as a bat + ball or trunks + glove) can be tied to a single lead eBay listing while keeping their original invoice records and supporting 1-click splitting anytime. Combined bundle landed cost and break-even floor surface in `InventoryGridRow`, `BundleTieCard`, and `LogSaleModal`, tying/splitting refreshes the sibling grid row, the Reprice Engine excludes tied children and enforces combined bundle floor protection, and selling (manual, inline `PUT`, or eBay auto-sync) or reverting the lead item automatically synchronizes bundled children and combines COGS on the sale record.
  - **Phase 3 Cost Basis, Supplies Ledger, Cross-Platform Listings & Attribution (`functions/api/supplies/*`, `functions/api/items/[id]/platform-listings.js`, `SuppliesLedgerModal.jsx`, `PlatformListingsCard.jsx`, `TaxReportModal.jsx`, `EditTabDetails.jsx`, `DashboardView.jsx`, `SalesLogView.jsx`, `functions/api/dashboard.js`, `functions/api/sales/*`, `functions/api/ebay/tokenHelper.js`, `functions/utils/auction.js`)**:
    1. **Cost Basis & Proration (`functions/utils/auction.js`)**: `computeItemProration()` and `reprorateBatch()` distribute `buyers_premium` via Hamilton largest-remainder cents and preserve `addon_cost` in `true_total_cost`.
    2. **Supplies Ledger (`GET/POST /api/supplies`, `PUT/DELETE /api/supplies/:id`, `SuppliesLedgerModal.jsx`, `TaxReportModal.jsx`)**: Full CRUD on `auction_supplies` feeding directly into Schedule C Line 22 with live refresh from `TaxReportModal`.
    3. **Cross-Platform Listings & Delist Alerts (`GET/POST/PUT/DELETE /api/items/:id/platform-listings`, `PlatformListingsCard.jsx`, `markItemSold`)**: Tracks external listings across Facebook, Mercari, Whatnot, Reverb, OfferUp, COMC, MySlabs, Poshmark, Depop, and eBay; `markItemSold()` automatically flags other active channels as `Needs Delist`.
    4. **Photo Gallery Manager & eBay Leaf Categories (`EditTabDetails.jsx`, `EditItemModal.jsx`, `items/[id].js`, `tokenHelper.js`)**: Multi-photo URL add/remove/primary controls dual-writing to `attributes.image_urls` and `auction_item_images`, plus leaf eBay `CategoryID` mapping for `Jersey` (`27276`), `Baseball` (`27260`), `Bat` (`27261`), `Helmet` (`27272`), `Photo` (`27279`), and `Guitar`/`Pickguard` (`104999`).
    5. **Dashboard Attribution, Sales Filters & Buyer Returns (`dashboard.js`, `DashboardView.jsx`, `sales/index.js`, `sales/[id].js`, `SalesLogView.jsx`)**: `GET /api/dashboard` returns `attribution` (`by_category`, `by_authenticator`, `by_source_vendor`); `GET /api/sales` supports `from`, `to`, `category`, `exclude_vine=1`, and `reconciled_only=1`; `DELETE /api/sales/:id?mode=return` records unrecovered shipping loss into `addon_cost` / `true_total_cost` and transitions items to `Returned` or `Available`.
  - **Phase 4 Power-User Polish (`functions/api/items/bulk-update.js`, `BulkActionBar.jsx`, `SavedViewsBar.jsx`, `userSettings.js`, `InventoryDataGrid.jsx`, `InventoryGridRow.jsx`, `InventoryHubView.jsx`, `MarketAlertsPanel.jsx`, `SalesLogView.jsx`, `PricingCard.jsx`)**:
    1. **Bulk Update Engine (`POST /api/items/bulk-update`, `BulkActionBar.jsx`, `InventoryDataGrid.jsx`, `InventoryGridRow.jsx`)**: Multi-row selection checkboxes in the inventory grid drive batch updates (1..100 items via `chunkedBatch`) for `storage_location`, `prep_status`, `source_vendor`, `category` (auto-syncing `item_type`), `reprice_locked`, and `status`, while blocking `status: 'Sold'` (`400`) to preserve single-item sale accounting.
    2. **Saved Filter Views (`SavedViewsBar.jsx`, `userSettings.js`)**: Ships 7 built-in smart views (`Ready to List`, `Not 6/6 Ready`, `Missing Cert #`, `Missing Photo`, `Stagnant 60d+`, `Paid Inventory`, `No eBay Link`) alongside an `All` reset pill and user-created custom views persisted in scoped `localStorage`.
    3. **Proactive Operational Health Alerts (`MarketAlertsPanel.jsx`)**: Surfaces local `Needs Delist`, missing `Cert #`, and `$0` estimated shipping alerts alongside live market comp alerts.
    4. **Mobile `<640px` Excellence (`SalesLogView.jsx`, `PricingCard.jsx`)**: Renders touch-friendly mobile transaction cards below `640px` (`sm:hidden`) in `SalesLogView` and collapsible comps drawers on `<640px` in `PricingCard`.
    5. **Enriched Listing Creator & AI Context (`ListingCopyModal.jsx`, `generate-ebay-details.js`, `create-listing.js`)**: Automatically seeds `specs` and `includedInSale` from Item Details and `bundle_children`, and passes all structured item attributes (signer, COA/cert #, inscription, framing/dimensions, jersey/equipment/card/music specs, UPC/EAN, and bundled items) into Gemini AI (`GEMINI_API_KEY` + `GEMINI_API_KEY_BACKUP` failover) and `create-listing.js` (including `auction_item_images` gallery URLs).

## Multi-Channel Listing Creator Entry Points, Modal Stacking & Bidirectional Draft Handoff (Phase 1) [ACTION ID: LIST-004]

Resolved modal stacking occlusion, added high-visibility launch triggers, and enabled safe bidirectional draft synchronization between `EditItemModal` and `ListingCopyModal`:

1. **Modal Stacking & Return Flow (`InventoryHubView.jsx`, `ListingCopyModal.jsx`)**:
   - Mounted `<ListingCopyModal />` after `<EditItemModal />` in the DOM and elevated `ListingCopyModal` from `z-50` to `z-[60]` so launching from Item Details renders cleanly on top.
   - Tracked `copyModalFromEdit` (`launchedFromEdit`) in `InventoryHubView.jsx` and added header/footer `Back to Item Details` controls (plus `Escape` dismissal with `suppressEscape` on `EditItemModal`), returning to `EditItemModal` on the exact tab the user left.
2. **Synchronized Header & Footer Launchers (`EditModalHeader.jsx`, `EditModalFooter.jsx`)**:
   - Added a compact high-contrast amber pill `Create Listing` button in `EditModalHeader.jsx` (short `List` label with icon on `< 640px` mobile) and synchronized `EditModalFooter.jsx` with the same handler and `< 640px` wrapping ergonomics.
3. **Bidirectional Live Draft Handoff & Safe `Save Item` Merge (`EditItemModal.jsx`, `ListingCopyModal.jsx`)**:
   - `EditItemModal.jsx` passes a normalized merged draft (`{ ...item, ...cleanPayload, attributes: mergedAttributes }`) and `isDirty` flag into `onOpenCopyModal`, and refreshes `form`/`initialForm` via `externalSyncVersion` when `ListingCopyModal` saves.
   - When launched with unsaved edits (`hasUnsavedDraft`), `ListingCopyModal.jsx` displays a non-blocking banner (`Loaded with unsaved edits from Item Detail - click Save Item to persist changes`).
   - `ListingCopyModal.jsx` `handleSaveItem` shallow-merges `DRAFT_PRESERVE_KEYS` and allowlisted `attributes` into the `PUT /api/items/:id` payload so saving inside the Listing Creator persists and preserves fields edited on other `EditItemModal` tabs (such as Financials or Shipping).

## Multi-Channel Listing Creator Templates, Title Builder & Decomposition (Phase 2) [ACTION ID: LIST-005]

Decomposed the monolithic listing creator into focused sub-components, introduced an interactive 80-character eBay SEO Title Builder, hardened mobile-first eBay HTML templates, and upgraded the Facebook Marketplace pricing and copy engine:

1. **Modular Creator Decomposition (`src/components/listing/*`, `ListingCopyModal.jsx`)**:
   - Extracted `ListingPricingBar.jsx`, `EbayTitleBuilder.jsx`, `ListingPreviewPane.jsx`, `FacebookListingPanel.jsx`, `PlatformQuickCopyPanels.jsx`, and `ListingDetailsForm.jsx`, reducing `ListingCopyModal.jsx` to a clean orchestrator.
   - Added a `Unit Economics & Margin Baseline` strip (`ListingPricingBar.jsx`) powered by `pricingMetrics.js`, surfacing Landed Cost, Break-Even Floor, eBay List Target, Est. eBay Net Profit, and an `"Add Cost Basis"` warning when cost basis is unset.
2. **Interactive 80-Character eBay SEO Title Builder (`src/utils/ebayTitleBuilder.js`, `EbayTitleBuilder.jsx`)**:
   - Provides live UTF-16 character budgeting (`XX / 80`), 3 keyword-order presets (`Balanced SEO`, `Collector / COA` or `Spec / Condition`, and `Short Mobile <= 62`), clickable keyword token chips, and real-time compliance linting against `platformListingRules.js` blocklists.
3. **Mobile-First eBay HTML Template v2 (`src/utils/ebayTemplate.js`, `ListingPreviewPane.jsx`)**:
   - Upgraded `wrapEbayFullTemplate` with a dark/gold fallback store header bar (preserving `alt=""` on the banner `<img>` and `ADD/END LISTING INFO HERE` delimiters) and replaced the rigid 2-column `nowrap` footer `<table>` with responsive wrapping blocks for `< 375px` mobile webviews.
   - Added a `Condition Highlights` callout in `generateEbayListingHtml`, enforced `sanitizeListingHtml` on both inner and wrapped outputs, and ensured `safeHeaderBrand` never leaks protected brands onto custom jerseys or unbranded display guitars.
   - Added a `Desktop` / `375px Mobile` preview width toggle inside `ListingPreviewPane.jsx`.
4. **Upgraded Facebook Marketplace Engine & Safe Local Pricing (`src/utils/facebookPricing.js`, `listingCopyGenerator.js`, `userSettings.js`, `FacebookListingPanel.jsx`)**:
   - `computeFacebookLocalPricing` computes eBay Net Proceeds vs. Suggested FB Local Cash Price, Buyer Savings, and Extra Seller Profit, guarding missing or `$0` `landed_cost` by falling back to `eBay List - 10%` with a non-blocking cost-basis prompt (zero `NaN` or negative savings).
   - `generateFacebookCopy` (`enforcePlatformRules: true` or `usePhase2Format: true`) generates an above-the-fold hook, scannable specs, `Local Pickup` / `Shipping Available` / `Local + Shipping` framing, user-scoped pickup area persistence (`getFbPickupArea` / `setFbPickupArea`), searchable tags, and 1-click copy buttons (`Copy Title`, `Copy Price`, `Copy Description`, `Copy Tags`, `Copy All`) with a non-blocking confirmation banner.
5. **Item-Type Dynamic Details Form (`src/utils/listingFormConfig.js`, `ListingDetailsForm.jsx`, `ListingCopyModal.jsx`)**:
   - Drives `ListingDetailsForm` visibility and placeholders from `itemTypeSchema.js` (`ITEM_TYPE_PROFILES` + `resolveItemType`, expanded to 26 specialized Memorabilia & Collectibles and Retail/Consumer/Amazon categories grouped via `<optgroup>` in `ListingDetailsForm.jsx`) via an explicit `Item Type` selector persisted on `Save Item` (`item_type`).
   - Suppresses `Vehicle Compatibility`, `Wearable Size`, `Wearable Apparel`, `Custom Stitched Jersey`, `Signed Pickguard Display Guitar`, and `Amazon Product Lookup` controls whenever they do not apply to the active item type (such as `autographed_sports_equipment` for a signed NFL Mini Helmet), omits the paid `Subtitle / Model Sub-headline` field from `ListingDetailsForm`, expands `Item Specifications` full width when compatibility is hidden, and restricts `extractAsinFromItem` to real Amazon ASINs (`B0...` or digit-containing `ASIN:` tokens).

## Multi-Channel Listing Creator eBay Intelligence, Taxonomy & Live Comps (Phase 3) [ACTION ID: LIST-006]

Integrated live eBay listing snapshots, Commerce Taxonomy category/aspect intelligence, seller Business Policies, and live market comps directly inside the Multi-Channel Listing Creator:

1. **Application OAuth & Browse-to-Trading Fallback (`functions/api/ebay/tokenHelper.js`, `item-snapshot.js`)**:
   - Added `getEbayApplicationToken` (Client Credentials `api_scope` with fail-open `RATE_LIMIT_KV` token caching under `ebay_app_token:v1:*`) and `resolveEbayPublicReadToken`, allowing Browse and Taxonomy lookups without requiring a seller OAuth connection.
   - Added `GET /api/ebay/item-snapshot?listing_id=...` (`fetchEbayItemSnapshot`) querying Browse API with `fetchWithTimeout(..., 15000)` and falling back automatically to Trading `GetItem` (`fetchSingleEbayListing` enhanced with `ConditionDisplayName`, `ConditionDescription`, and `localized_aspects`) whenever Browse returns HTTP `404` for ended or draft listings. Does not mutate `last_ebay_sync_at`.
2. **Commerce Taxonomy & Seller Account Policies (`functions/api/ebay/taxonomy/suggest.js`, `aspects.js`, `account-policies.js`)**:
   - Added `GET /api/ebay/taxonomy/suggest?q=...` (24h fail-open `RATE_LIMIT_KV` cache under `ebay_tax_suggest:v1:<normalized_query>`) and `GET /api/ebay/taxonomy/aspects?category_id=...` (7-day fail-open `RATE_LIMIT_KV` cache under `ebay_tax_aspects:v1:<categoryId>`) separating required (`aspectConstraint.aspectRequired`) vs. recommended specifics.
   - Added `GET /api/ebay/account-policies` querying seller fulfillment, return, and payment policies via `sell.account.readonly`, normalizing policy summaries and gracefully handling non-opted-in accounts (`opted_in: false`).
   - Expanded `src/worker.js` route manifest from `94` to `98` verified routes and allowlisted `category_id`, `category_path`, `shipping_policy`, and `return_policy` in `functions/api/items/[id].js`.
3. **Selective Live Pull, Aspect Mapping & Live Comps UI (`src/utils/ebayEnrichment.js`, `auctionApi.js`, `EbayIntelligenceDrawer.jsx`, `LiveCompsMarginDrawer.jsx`, `ListingCopyModal.jsx`)**:
   - Routed all new frontend calls through subpath-safe `apiFetch` helpers in `src/utils/auctionApi.js` with monotonic `useRef` request race guards (`conditionReqIdRef`, `amazonReqIdRef`, `snapshotReqIdRef`, `suggestReqIdRef`, `aspectsReqIdRef`, `policiesReqIdRef`, `compsReqIdRef`) and `finally {}` state cleanup.
   - Updated live eBay pull to prioritize `item.ebay_listing_id` via `resolveLiveEbayListingId`, render a selective checkbox diff preview (`Apply Selected Fields` for `title`, `price`, `condition`, `categoryId`, `aspects`, and `images`), auto-map Outpost fields onto Taxonomy specifics (`mapOutpostItemToTaxonomyAspects`), apply seller Business Policies, and surface live Gateway `fetchLiveComps` pricing/margin checks inside `LiveCompsMarginDrawer.jsx`.

## Multi-Channel Listing Creator Cross-Channel Sync & Mobile Polish (Phase 4) [ACTION ID: LIST-007]

Completed cross-channel status synchronization into D1's `auction_item_platform_listings` table alongside responsive `< 640px` UI polish across the Multi-Channel Listing Creator:

1. **Cross-Channel Sync API & Metadata (`functions/api/items/[id]/platform-listings.js`, `functions/api/items/[id].js`)**:
   - Expanded `ALLOWED_STATUSES` to include `'Draft'` (`Draft`, `Listed`, `Ended`, `Needs Delist`, `Sold`) and made `external_listing_id` optional when logging manual cross-posts (defaulting to deterministic `manual-<platform>-<id>`), while still synchronizing `other_platform_listing_ids` onto `auction_items`.
   - Allowlisted `channel_meta` in `CLIENT_SETTABLE_ATTR_KEYS` to retain per-channel asking prices and update timestamps inside `attributes` JSON with zero D1 schema changes.
2. **In-Modal Cross-Channel Sync Bar & Tab Status Pills (`src/components/listing/CrossChannelSyncBar.jsx`, `ListingCopyModal.jsx`)**:
   - Added `CrossChannelSyncBar.jsx` allowing sellers to mark any active tab (`eBay`, `Facebook`, `Mercari`, `Whatnot`, `Reverb`) as `Listed`, `Draft`, `Ended`, or removed directly from the creator with optional URL/ID entry, monotonic request tracking (`channelReqIdRef`), and `finally {}` resets.
   - Displays `LIVE` / `DRAFT` / `DELIST` status pills directly on the 5 platform tabs and tightens `< 640px` mobile header/footer wrapping ergonomics.
3. **Photo Drop-In Multimodal AI Interpreter (`functions/api/ai/generate-ebay-details.js`, `src/utils/imageResize.js`, `src/components/listing/PhotoDropExtractor.jsx`, `ListingDetailsForm.jsx`, `ListingCopyModal.jsx`, `EditTabDetails.jsx`, `EditItemModal.jsx`)**:
   - Added `mode: 'extract_from_photos'` (`extractItemDetailsFromPhotos`) on `POST /api/ai/generate-ebay-details` accepting 1 to 3 photos (`JPEG`, `PNG`, `WEBP`, `GIF`) via Gemini `inlineData` with key failover, JSON schema extraction across all 26 `ITEM_TYPES`, zero em-dash sanitization, and category-aware wearable/compatibility guardrails.
   - Added browser canvas photo compression (`preparePhotoForVision`, max `1280px` edge JPEG) and `PhotoDropExtractor.jsx` supporting drag-and-drop, mobile/desktop file picker, clipboard `Ctrl+V` paste, monotonic `visionReqIdRef` race guard, and non-destructive `Fill Missing Fields` vs. `Overwrite & Apply All` triggers across both `ListingDetailsForm.jsx` (Listing Creator) and `EditTabDetails.jsx` / `EditItemModal.jsx` (Item Details). Allowlisted `compatibility` in `functions/api/items/[id].js`.
4. **Pristine Auction URL & Smart Paste Extractor (`src/utils/pristineParser.js`, `PhotoDropExtractor.jsx`, `EditTabDetails.jsx`, `ListingCopyModal.jsx`, `src/worker.js`)**:
   - Added pure client-side `pristineParser.js` (`isPristineAuctionUrl`, `parsePristineAuctionUrl`, `parsePristineAuctionHtmlOrText`) mounted directly inside `PhotoDropExtractor.jsx` (right below Product Media in **Item Details** and inside **Item Details & Specifications** in **Multi-Channel Listing Creator**).
   - Dropping, pasting, or entering a `pristineauction.com/a<lotId>-...` link immediately extracts clean title, `source_vendor` (`Pristine Auction`), `source_lot_ref`, dual/single signers, team/sport (with ambiguous mascot disambiguation), equipment brand/model, COA authenticator, `Like New` condition, and `item_type` without bypassing Cloudflare bot challenges.
   - Added collapsible **Smart Paste Page** inside `PhotoDropExtractor.jsx` (plus `Open on Pristine` quick link) for copied Pristine page text/HTML (rejecting challenge screens safely while pulling Cert #, signature location, inscription, framing, description, and `image_url`/`image_urls` thumbnails with `img-src` CSP support in `src/worker.js`).


## Dynamic Category-Aware Item Details & Smart Photo / Pristine Auto-Fill Revamp [ACTION ID: ITEM-008]

Unified Outpost's item taxonomy, backend allowlists, Photo Vision + Pristine Auction extraction pipeline, and Item Details UI into a single schema-driven architecture across all 26 `ITEM_TYPE_PROFILES`:

1. **Single Taxonomy & Schema Source (`functions/utils/itemTypeSchema.js`, `src/utils/itemCategories.js`, `functions/utils/constants.js`)**:
   - Consolidated all domain preset arrays (`ALL_ITEM_CATEGORIES`, `ITEM_CONDITIONS`, `AUTH_TYPES`, `AUTHENTICATORS`, `PREP_STATUSES`, `FRAMING_STATUSES`, `INK_COLORS`, `ITEM_COLOR_PRESETS`, `JERSEY_STYLES`, `WEARABLE_SIZE_PRESETS`, `PHOTO_DIMENSIONS`, `PHOTO_FINISHES`, `GUITAR_TYPES`, `MEDIA_FORMATS`, `SIGNATURE_LOCATIONS`), `FIELD_DEFS` UI metadata, `CLIENT_SETTABLE_ATTR_KEYS` / `CLIENT_SETTABLE_ATTR_SET`, `normalizeConditionLabel()`, and `getExtractionPresetLists()` inside pure-ESM `functions/utils/itemTypeSchema.js` (re-exported by `src/utils/itemCategories.js`).
   - Reconciled `color` as the single canonical color key across memorabilia and retail (reserving `colorway` for jersey uniform variant and `instrument_finish` for guitar finish).
   - Fixed profile mappings (`Trunks / Shorts` -> `autographed_apparel`, `Clothing` -> `retail_clothing_footwear`, `retail_automotive` -> `compatibility`), centralized canonical platform lists in `functions/utils/constants.js`, and aligned `functions/api/items/[id].js`, `amazon-url.js`, `amazon.js`, `enriched.js` (`item_type` filter + `brand`/`model` search), and `spreadsheetParser.js`.
2. **Schema-Driven Photo Vision + Pristine URL Combined Auto-Fill (`functions/utils/extractionNormalizer.js`, `src/utils/extractionMerge.js`, `functions/api/ai/generate-ebay-details.js`, `src/utils/pristineParser.js`)**:
   - Injected `getExtractionPresetLists()` into `extractItemDetailsFromPhotos` (`rules_version: '2026.2'`) and normalized both Gemini Vision and `pristineParser.js` outputs through `normalizeExtractedItemPayload()` (enum snapping, `item_color` -> `color`, auto-derived `cert_verification_url`, signed-item preservation on non-memorabilia profiles, and strict `isAllowedPristineUrl()` host allowlist).
   - Added `mergeExtractionSources(pristine, vision)` so Pristine lot metadata (`source_lot_ref`, `authenticator`, `auth_type`, `cert_number`, `image_urls`) and dropped-photo Vision findings (`ink_color`, `signature_location`, `color`, `jersey_style`, `framing_status`, `item_condition`) enrich each other without clobbering higher-confidence fields.
3. **6-Card Progressive-Disclosure Item Details UI & Form Mapper (`src/utils/itemFormMapper.js`, `src/components/forms/DynamicItemFields.jsx`, `src/components/edit/EditTabDetails.jsx`, `src/components/listing/PhotoDropExtractor.jsx`, `src/components/EditItemModal.jsx`, `src/components/ListingCopyModal.jsx`)**:
   - Extracted `EMPTY_FORM`, `buildFormFromItem()`, `buildItemPayloadFromForm()` (explicit `null` clearing for `specs`/`features`/`compatibility`), `isItemFormDirty()` (`null`/`undefined`/`''` normalized shallow comparison replacing `JSON.stringify`), and `applyExtractionToForm()` (full field parity, auto `cert_verification_url`, zero private `notes` pollution).
   - Redesigned `EditTabDetails.jsx` into 6 mobile-responsive (`< 640px`) progressive-disclosure cards backed by `<DynamicItemFields mode="profile" />`, collapsible `PhotoDropExtractor` with categorized `New` / `Differs` diff preview and amber auto-fill highlights, and live `ListingCopyModal.jsx` sync.
   - Aligned `AddInvoiceModal.jsx`, `AmazonItemModal.jsx`, `functions/api/invoices/index.js`, and `functions/api/import/batch.js` with optional grouped `Item Profile (Schema)` (`item_type`) override selectors, normalized condition mapping, and shared `CLIENT_SETTABLE_ATTR_KEYS` imports from `itemTypeSchema.js`.
   - Fixed VineScout unlinking and attribute round-tripping: removed stale `existingAttrs` forwarding from `EditItemModal.jsx` (preventing `Disallowed attribute key(s): source` HTTP 400 errors), cleared `source: 'amazon_vinescout'` / `vine_program` in `PUT /api/items/:id` and Vine fields in `EditTabVineScout.jsx` when unchecking `Assign as VScout Item`, and replaced broad `LIKE '%asin%'` / `LIKE '%vinescout%'` / `LIKE '%B0%'` filters in `vinescout-catalog.js`, `match-sold-vinescout.js`, and `enriched.js` with structured `json_valid(attributes)` and Amazon-context predicates.
   - Strengthened visual memorabilia extraction (`ink_color`, `color`, `signature_location`, `inscription`) across `generate-ebay-details.js`, `extractionNormalizer.js` (alias + `specs` lifting), and `pristineParser.js` (multi-quote inscriptions, Pristine ink/color/placement phrases, `srcset` / CSS `background-image` / Next.js image URL unwrapping), added `Ctrl+A`/`Ctrl+C` clipboard `text/html` photo capture plus automatic remote `imageUrls` Gemini Vision analysis and fail-closed `fetch_pristine_meta` support (`img-src` CSP extended with `https://*.amazonaws.com` and `https://*.imgix.net`), fixed `body.image_url`/`body.image_urls` persistence in `PUT /api/items/:id`, and added `getSmartListingWindow()` in `itemTypeSchema.js` for automatic and on-demand `best_listing_window` seasonality population.
   - **Global $6.95 Minimum Outbound Shipping Enforcement (`migrations/0018_min_shipping_695.sql`, `functions/utils/constants.js`)**:
     - Added `MIN_EST_SHIPPING_COST` (`6.95`) and `enforceMinShippingCost(value, fallback)` in `functions/utils/constants.js` and updated `auction-schema.sql` column default (`DEFAULT 6.95`).
     - Enforced `>= $6.95` across all API write/sync/import and read hydration paths (`functions/api/ebay/sync-all.js` removing `is_free_shipping === false -> 0` and `4.50`, `ebay/sync-item.js`, `import/amazon.js`, `import/amazon-url.js`, `import/batch.js`, `invoices/index.js`, `invoices/[id].js`, `items/[id].js`, `items/enriched.js`, `items/index.js`, and `ebay/create-listing.js`).
     - Enforced `>= $6.95` across frontend forms, presets, and parsers (`itemFormMapper.js`, `EditTabFinancials.jsx` replacing `$0.00`/`$4.50` presets with `$6.95`/`$9.95`/`$14.50`/`$18.00`, `EditItemModal.jsx`, `InventoryGridRow.jsx`, `AddInvoiceModal.jsx`, `AmazonItemModal.jsx`, `spreadsheetParser.js`, `listingReadiness.js`, and `MarketAlertsPanel.jsx`).
     - Applied migration `0018_min_shipping_695.sql` locally and remotely on `outpost-db` to backfill all legacy rows below `$6.95` (retaining higher smart category defaults `$14.50`/`$18.00`/`$45.00` on missing items) and recalculate active non-Sold break-even and suggested list prices.

## MUSE_API_KEY Authentication [ACTION ID: MUSE-001 / AUTH-001]

Outpost Tracker supports a dedicated MUSE_API_KEY Cloudflare Worker secret granting programmatic read/write access to `/outpost/api/*` session routes without a username/password login.

### Header Contract

- Primary header: `X-Muse-Api-Key: <MUSE_API_KEY>`
- Fallback: `Authorization: Bearer <MUSE_API_KEY>` (when no session cookie is present)
- Accepted on both `session` and `bearer_or_secret` auth routes
- Single-credential invariant: if an `auth_token` cookie and a Muse API key header are both present, the request is rejected with HTTP 400
- Missing or invalid key: HTTP 401 with clean JSON error body, no `Set-Cookie` purge headers
- Constant-time key comparison via `timingSafeEqualString`; fails closed if `MUSE_API_KEY` or `MUSE_OWNER_USER_ID` is unset or empty

### Route Authorization

- Full read/write access on all `session` auth routes (items, invoices, sales, eBay operations, imports, sync, integrations, etc.)
- `session_admin` routes (e.g., `/api/admin/stats`) remain strictly cookie-only and are NOT accessible via MUSE_API_KEY
- VineScout `api_integrations` keys remain strictly sandboxed to `bearer_or_secret` routes and gain no session-route access
- The MUSE_API_KEY resolves to `MUSE_OWNER_USER_ID`; the owning user record is validated in D1 (exists, not suspended) before granting access
- Handler context is populated with `context.payload = { userId, email, name }` matching `requireAuth()` output

### Required Cloudflare Worker Secrets

- `MUSE_API_KEY` - set via `wrangler secret put MUSE_API_KEY` (production) or `.dev.vars` (local dev)
- `MUSE_OWNER_USER_ID` - set via `wrangler secret put MUSE_OWNER_USER_ID` (production) or `.dev.vars` (local dev)

## Sell Fulfillment API Order-Sync Migration [ACTION ID: EBAY-012 / MIG-001]

Replaced the two remaining legacy Trading XML order lookups in Outpost with the eBay Sell Fulfillment API order endpoint, using the already granted `sell.fulfillment.readonly` scope.

### Order-Sync Capabilities

1. **Paginated Sell Fulfillment Order Scan (`functions/api/ebay/tokenHelper.js`)**:
   - Added `scanFulfillmentOrders(env, accessToken, { limit, maxPages, sinceDays })`, which calls `GET /sell/fulfillment/v1/order` with `limit` (max 200), `offset` pagination, `X-EBAY-C-MARKETPLACE-ID: EBAY_US`, `AbortSignal.timeout(15000)` via `fetchWithTimeout`, and `lastmodifieddate` filtering over a 30-day window.
   - Handles HTTP 429 and 503 with bounded exponential backoff and `Retry-After`, retries once without the date filter when eBay rejects the filter with HTTP 400, and maps REST error payloads into structured errors carrying `statusCode` and `ebayErrors`.
   - `fetchEbayOrderForListing` now uses only the Fulfillment REST API: recent page first (limit 100), then the paginated scan. The external response contract (`orderId`, `legacyOrderId`, `creationDate`, `saleDate`, `buyerHandle`, `orderStatus`, `salePrice`, `lineItemCost`, `deliveryCost`, `matchedLine`, `rawOrder`, `isExactMatch`, `source`) is preserved for `sync-item.js`, `sync-all.js`, and Muse API consumers.
   - The legacy Trading XML order builders and parsers for these two calls were deleted from `tokenHelper.js`. Adjacent Trading listing calls remain for a later migration phase.
2. **Dual-Format Order ID Matching (`functions/utils` helpers exported from `tokenHelper.js`, `match-sold-vinescout.js`, `reconcile.js`)**:
   - Added `normalizeEbayOrderId`, `getEbayOrderIdAliases`, and `ebayOrderIdsEquivalent` so canonical Fulfillment `orderId` values match legacy, synthetic (`${listingId}-sale`), and `OrderLineItemID` values stored in existing rows.
   - `match-sold-vinescout.js` indexes `auction_sales` by exact and alias keys and no longer duplicates sales when the stored ID format differs from the Fulfillment order ID.
   - `reconcile.js` retries Finances reconciliation against the stored sale order ID when the requested ID format differs, and returns the resolved order ID.
3. **Additive D1 Migration (`migrations/0019_ebay_order_id_dual_format.sql`)**:
   - Adds nullable `ebay_order_id_legacy` and `ebay_order_id_source` to `auction_sales`, `ebay_order_id_legacy` to `ebay_fee_reconciliations` and `ebay_reconciliation_fee_lines`, and a partial index `idx_auction_sales_ebay_order_legacy`.
   - No existing `ebay_order_id` values or unique indexes were rewritten. Metadata writes are best-effort so databases without the columns yet continue working.
   - Applied and verified on local and remote `outpost-db` (remote confirmation recorded in 04_state.md).


## eBay Trading API Phase 2A: Inventory-First Read Migration [ACTION ID: EBAY-013 / MIG-002]

Moves the active listing reads, single listing reads, and item snapshot fallbacks to the eBay Sell Inventory API (plus Browse API, Marketing API, Account API, and Commerce Taxonomy REST) first, using only the already granted read-only OAuth scopes. The remaining Trading XML reads stay behind a temporary environment flag for unmigrated legacy listings.

### Phase 2A Read Capabilities

1. **Sell Inventory First Active Listing Read (`functions/api/ebay/tokenHelper.js`)**:
   - `fetchEbayActiveSellerListings` now calls `GET /sell/inventory/v1/inventory_item?limit=100&offset=...` first, paged through a bounded page cap (5 pages, 400 inventory item ceiling) with `fetchWithTimeout(..., 15000)`.
   - Each returned inventory item SKU gets one `GET /sell/inventory/v1/offer?sku={sku}` lookup using bounded concurrency (4 workers) plus a subrequest budget guard. `getOffers` is always called with `sku` and never with `listing_id`.
   - The legacy `GetMyeBaySelling` XML read stays behind `EBAY_TRADING_READ_FALLBACK` (enabled when unset or not `'false'`) and only merges legacy listings that are not present in the Inventory results. Inventory rows win over legacy rows for the same listing id or SKU.
   - Return shape is unchanged (`sku`, `listing_id`, `title`, `price`, `quantity`, `quantity_sold`, `buyer_shipping_cost`, `is_free_shipping`, `condition`, `status`, `image_url`, `listing_url`), so `active-listings.js`, `find-listings.js`, and `sync-all.js` need no caller changes.
2. **Inventory First Single Listing Read (`fetchSingleEbayListing`)**:
   - Resolves the local SKU from `auction_items` (then the `ebay_active_listings` cache), calls `GET /sell/inventory/v1/offer?sku={sku}`, matches `listingId`, and reads `GET /sell/inventory/v1/inventory_item/{sku}`.
   - Enriches with Browse API details (shipping, condition display, category path), the Marketing API promoted rate (shared `campaignCache`, extracted into `discoverPromotedRateViaMarketing`), Sell Account fulfillment policies when shipping is missing, and a `RATE_LIMIT_KV` cached Taxonomy category tree lookup (7-day TTL, fail-open) for category name and path.
   - The legacy `GetItem` XML branch stays behind `EBAY_TRADING_READ_FALLBACK`. When the flag is disabled, Browse API details plus the Inventory-first active listings collection are used instead. The full return object shape consumed by `sync-all.js`, `sync-item.js`, and `image-preview.js` is preserved.
3. **Item Snapshot Fallback Order (`fetchEbayItemSnapshot`)**:
   - Browse API stays primary and existing 429/504 passthroughs are unchanged.
   - On Browse 404/400/403 the snapshot now resolves the local SKU and attempts the Sell Inventory offer plus inventory item lookup with the seller token, returning `source: 'inventory'` before any Trading fallback. `GetItem` runs only while `EBAY_TRADING_READ_FALLBACK` is enabled and Inventory did not resolve.
   - `EbayIntelligenceDrawer.jsx` and `ListingCopyModal.jsx` render the `inventory` source label next to `Browse API` and the legacy `Trading GetItem` label.
4. **Configuration and Coverage**:
   - `outpost/wrangler.jsonc` declares `EBAY_TRADING_READ_FALLBACK` in `vars` so the temporary fallback can be turned off with a config change for observability and rollback.
   - No OAuth scope changes, no D1 migrations, and no landing changes are part of Phase A. Trading write paths (`create-listing.js`, `push-sku.js`, `reprice-apply.js`) and the XML helpers remain untouched for Phases C and D.
   - Test coverage: `tests/ebay-phase2a-inventory-reads.test.js` covers Inventory-first paginated reads, bounded `getOffers?sku=` concurrency, flag on and off behavior, Inventory single listing reads, and `source: 'inventory'` snapshot responses.

## eBay Trading API Phase 2B OAuth Scope Expansion & Write Preflight [ACTION ID: EBAY-014 / MIG-003]

Expanded the eBay OAuth consent scope list to request Sell Inventory write access and added preflight scope guards so listing writes fail fast until the owner reconnects.

### Phase 2B Capabilities

1. **Landing OAuth Scope Expansion (`landing/src/gateway/ebayOAuth.js`)**:
   - `EBAY_ACG_SCOPES` replaces `https://api.ebay.com/oauth/api_scope/sell.inventory.readonly` with `https://api.ebay.com/oauth/api_scope/sell.inventory`. The write scope is a superset of the readonly scope, so requesting both in one consent URL can trigger eBay `invalid_scope` errors.
   - `api_scope`, `sell.finances`, `sell.fulfillment.readonly`, `sell.marketing.readonly`, `sell.analytics.readonly`, and `sell.account.readonly` are unchanged. No `sell.marketing` or `sell.account` write scopes were added.
   - PKCE/state handling, callback token encryption and storage, disconnect revocation, and `prompt: 'consent'` are untouched.
   - `landing/wrangler.jsonc` binds `DB` to `outpost-db` so the OAuth callback, status, refresh, and disconnect handlers operate on the same `ebay_oauth_tokens` row Outpost reads. This fixes the split-database bug where a reconnect wrote widened scopes to `personal-budget-db` while Outpost kept showing the stale 7-scope row from `outpost-db` and Disconnect appeared to have no effect.

2. **Token-Exact Scope Parsing (`outpost/functions/utils/ebayScopes.js`)**:
   - `parseEbayScopes(scopes)` splits the stored scope string on whitespace and drops empty tokens; `hasEbayScope` compares exact scope tokens (full URI or bare scope name) and never performs substring matching on `sell.inventory`.
   - `hasSellInventoryReadScope` returns true for `sell.inventory.readonly` or `sell.inventory`; `hasSellInventoryWriteScope` returns true only for `sell.inventory`.
   - `getStoredEbayScopes` / `hasStoredEbayWriteScope` read `ebay_oauth_tokens.scopes` with a parameterized `?` bind for handler preflight checks.

3. **oauth-status Scope Flags (`outpost/functions/api/ebay/oauth-status.js`)**:
   - `has_sell_inventory` stays true when the token includes either `sell.inventory.readonly` or `sell.inventory` so existing UI gating does not regress before re-consent.
   - New `has_sell_inventory_write` is true only when the exact `https://api.ebay.com/oauth/api_scope/sell.inventory` token is present.

4. **Write Endpoint Preflight 403 Guards**:
   - `POST /api/ebay/create-listing`, `POST /api/ebay/push-sku`, and the eBay sync path of `POST /api/items/reprice-apply` check the stored write scope before any eBay write call.
   - Missing scope returns HTTP 403 with `{ success: false, error: 'eBay write permission required. Please reconnect eBay in Settings > Integrations.', code: 'EBAY_WRITE_SCOPE_REQUIRED' }`.
   - `reprice-apply` guards only the eBay sync path: local-only D1 price updates (for example `sync_ebay: false` or unlinked items) continue to succeed without the write scope.
   - Read syncs, order syncs, and analytics remain unblocked because they use the existing readonly scopes.

5. **Outpost UI Reconnect Notice**:
   - `EbayConnectBanner.jsx` renders a dark-mode amber reconnect notice with a "Reconnect eBay" button (routes through `/api/ebay/oauth/start`) when `connected === true` and `scope_flags.has_sell_inventory_write === false`.
   - `SettingsView.jsx` eBay Integration header copy notes that creating and revising listings requires an eBay reconnect with Inventory write permission.

6. **Coverage**:
   - `tests/ebay-phase2b-scope-guard.test.js` covers token-exact parsing, oauth-status flags for readonly and write scopes (full URI and bare token forms), 403 `EBAY_WRITE_SCOPE_REQUIRED` responses on `create-listing`, `push-sku`, and `reprice-apply`, normal passthrough when the write scope is present, and local-only reprice updates without the write scope.
   - No D1 migrations, no Trading write body rewrites (Phase C), and no Phase A read changes are included.

## eBay Trading API Phase 2C: Sell Inventory Writes & Legacy Listing Migration [ACTION ID: EBAY-015 / MIG-004]

1. **Additive D1 Migration 0020 (`outpost/migrations/0020_ebay_inventory_offer_state.sql`)**:
   - Adds nullable `ebay_offer_id`, `ebay_inventory_sku`, and `ebay_offer_synced_at` columns to `auction_items` plus partial indexes `idx_auction_items_ebay_offer` and `idx_auction_items_ebay_inventory_sku`.
   - Mirrored into `auction-schema.sql`; no `outpost_sync_settings` location column (the merchant location key is the constant `outpost-default`).
   - Applied and verified on local and remote `outpost-db` (owner-confirmed).

2. **Sell Inventory REST Write Helpers (`outpost/functions/api/ebay/tokenHelper.js`)**:
   - `ensureInventoryLocation` checks `GET /sell/inventory/v1/location/outpost-default`, then creates the location with the existing Decatur, GA 30033 defaults and calls `/enable` when missing.
   - `createOrReplaceInventoryItem`, `createOffer`, `updateOffer`, `publishOffer`, and `bulkMigrateListings` all route through `fetchWithTimeout(..., 15000)` with `sleepMs` / `parseRetryAfterMs` 429/503 backoff and `buildEbayRestError` error mapping.
   - `bulkMigrateListings` posts `{ requests: [{ listingId }] }` to `POST /sell/inventory/v1/bulk_migrate_listing` in chunks of at most 5 listing IDs and returns one normalized entry per listing (`listingId`, `status`, `message`, `sku`, `offerId`).
   - Offer resolution always uses `GET /sell/inventory/v1/offer?sku={sku}` with `listingId` matching; `listing_id` filters and unparameterized offer listings are never used. SKU resolution order: caller hint, `auction_items.ebay_inventory_sku`, `auction_items.sku`, `ebay_active_listings.sku`.
   - `resolveInventoryConditionEnum` maps the legacy numeric ConditionID / condition text onto Sell Inventory condition enums.

3. **Listing Create (`createEbayListing` + `POST /api/ebay/create-listing`)**:
   - Rejects items with zero real image URLs with HTTP 400 (`EBAY_IMAGES_REQUIRED`); the hardcoded EPS placeholder image fallback is removed.
   - Generates and persists a SKU via `generateUniqueSku` when the item has none.
   - Pre-checks `getInventoryItemBySku` / `getOffers` and returns HTTP 409 `EBAY_SKU_CONFLICT` when another listing already owns the SKU.
   - Fails fast with `EBAY_BUSINESS_POLICIES_REQUIRED` and actionable Seller Hub guidance when `resolveSellerBusinessProfiles` returns null.
   - Resolves the leaf category from an explicit id, else the Taxonomy `get_category_suggestions` REST call, else the local heuristics; then runs inventory item PUT, offer POST, and publish POST.
   - Persists `ebay_offer_id`, `ebay_inventory_sku`, and `ebay_offer_synced_at` inside the existing `env.DB.batch()` update while keeping the live-listing-with-D1-warning rollback and the `{ success, action, listing_id, ebay_url, price, title, ack: 'Success' }` response contract.

4. **Revise, Price, and SKU Writes**:
   - `reviseEbayListing` updates the merged inventory item (title, description, images, aspects, condition, quantity) and the offer (price, description, quantity, category). Optional-aspects retry: a rejected aspects payload is retried once without `product.aspects`. Return shape keeps `action: 'revised'`.
   - `updateEbayListingPrice` resolves the offer and updates `pricingSummary.price` through `updateOffer`; `POST /api/items/reprice-apply` passes the item SKU as a hint and keeps `{ success, message, ack: 'Success', price }`.
   - `updateEbayListingSku` ensures an offer exists (single-listing migration when missing), blocks collisions with another listing or inventory item (`EBAY_SKU_CONFLICT`, HTTP 409), copies the inventory item to the new SKU, reassigns the offer `sku`, and deletes the copied item if the offer reassignment fails. `POST /api/ebay/push-sku` persists `ebay_inventory_sku` with a guarded UPDATE that never overwrites another listing and never rewrites `auction_items.sku`.
   - Unmigrated or ineligible listings (auction, variation) fall back to the Trading revise paths only while `EBAY_TRADING_READ_FALLBACK` is enabled; otherwise the functions throw `EBAY_LISTING_NOT_MIGRATED` (HTTP 409) with an actionable message.

5. **Legacy Listing Migration Job (`POST /api/ebay/migrate-listings`)**:
   - New handler `outpost/functions/api/ebay/migrate-listings.js`, registered in `src/worker.js` `ROUTE_MANIFEST` (99 routes, `assertNoShadowedRoutes` passes).
   - Enforces SSO auth plus the `hasStoredEbayWriteScope` preflight (HTTP 403 `EBAY_WRITE_SCOPE_REQUIRED`).
   - Body `{ dry_run?, item_ids? }`. Candidates: `status = 'Listed'`, non-empty `ebay_listing_id`, no recorded `ebay_offer_id`, and no `bundle_parent_id` so only the bundle parent listing is migrated.
   - `dry_run: true` classifies candidates as `already_migrated` or `migratable` using read-only `getOffers` lookups and never mutates eBay or D1 offer state.
   - Live mode calls `bulkMigrateListings` in batches of max 5, resolves missing offer IDs through `getOffers` by returned SKU, and persists `ebay_offer_id`, `ebay_inventory_sku`, `ebay_offer_synced_at` through a nullable-guarded UPDATE (`AND (ebay_offer_id IS NULL OR ebay_offer_id = '')`) executed via `env.DB.batch()`.
   - Idempotent re-run: rejected listings that already have an offer are counted as `already_migrated`.
   - Logs a per-run summary to `outpost_sync_history` with `sync_type = 'ebay_migration'` (status `success`, `partial`, or `failed`); `last_ebay_sync_at` is never touched.

6. **Coverage**:
   - `tests/ebay-create-listing.test.js` rewritten to Sell Inventory REST stubs (create sequence, aspects, condition enums, image 400 gate, Business Policies fail-fast, revise, ended-listing republish).
   - `tests/ebay-phase2c-inventory-writes.test.js` covers location create/enable, 5-item migration chunking, price/SKU/revise flows, SKU conflict 409, Trading fallback flag gating, `migrate-listings` dry_run, 7-item batch migration, partial failure logging, scope preflight 403, and D1 0020 column checks.
   - `tests/item-detail-fields.test.js` adds a 0020 column budget check; `tests/t05-route-table-shadowing.test.js` asserts 99 routes. Full suite: 860 tests, 184 suites, 860 pass.

7. **Completion State**:
   - Remote D1 migration 0020 is applied on `outpost-db` (owner-confirmed). Phase D XML dead-code removal is complete (see the Phase 2D section below). Manual owner follow-up only: `npx wrangler secret delete OUTPOST_SECRET_KEY`.

## eBay Trading API Phase 2D: Trading XML Removal & Zero-Trading Guard [ACTION ID: EBAY-016 / MIG-005]

1. **Fallback Flag Removed**:
   - `outpost/wrangler.jsonc` dropped `EBAY_TRADING_READ_FALLBACK`; `isEbayTradingReadFallbackEnabled` was deleted from `functions/api/ebay/tokenHelper.js`.

2. **Trading XML Helpers Deleted (`outpost/functions/api/ebay/tokenHelper.js`)**:
   - Removed `mergeLegacyTradingActiveListings` (GetMyeBaySelling), the GetItem XML branch in `fetchSingleEbayListing`, `updateEbayListingSkuViaTrading`, `updateEbayListingPriceViaTrading`, `reviseEbayListingViaTrading`, `createEbayListingViaTrading`, `discoverTradingFlatShippingService` (GeteBayDetails), the GetSuggestedCategories fallback in `suggestEbayLeafCategory`, `buildEbayItemSpecificsXml`, `extractTradingApiError`, `extractXmlTag`, and `xmlEscape`; renamed `normalizeTradingTitle` to `normalizeEbayListingTitle`.
   - Active listing reads, single listing reads, item snapshots, create, revise, price, and SKU now run 100 percent on Sell Inventory / Browse / Marketing / Account / Taxonomy REST with the 409 `EBAY_LISTING_NOT_MIGRATED`, 404, 429, and 504 behaviors preserved.
   - `buildActiveInventoryListing` derives `Sold` / `Unsold` from offer `listing.listingStatus` (`COMPLETED` / `ENDED` / `OUT_OF_STOCK`) plus `listing.soldQuantity`.

3. **Migration Job Cleanup (`POST /api/ebay/migrate-listings`)**:
   - Removed the Trading SKU backfill, the `findLocalListingOwningSku` collision guard, and the 25002 stamp-and-retry branch; `missing_ebay_sku` reporting in `dry_run` remains.
   - A 25002 rejection now returns guidance to add a Custom Label SKU in eBay Seller Hub before migrating.
   - Post-timeout and transient-error recovery counts a verified offer as `migrated` with status `MIGRATED` and message `Migrated (verified via post-timeout offer lookup)` instead of `already_migrated` with the raw timeout string.
   - The route stays registered in `src/worker.js` (99 routes) as the REST-only idempotent adoption endpoint for future one-off legacy listings.

4. **UI and Comment Cleanup**:
   - `EbayIntelligenceDrawer.jsx` and `ListingCopyModal.jsx` keep `inventory` and `browse` labels only; dead `source === 'trading'` branches were removed. REST-only doc comments refreshed in `item-snapshot.js`, `active-listings.js`, `find-listings.js`, `listingsCache.js`, `create-listing.js`, and `items/reprice-apply.js`.

5. **Coverage**:
   - New guard `tests/ebay-phase2d-zero-trading.test.js` scans `outpost/functions` and `outpost/src` for Trading XML identifiers, checks the wrangler var, verifies the `?sku=` getOffers contract, the migrate-listings route registration, the 25002 guidance message, and the post-timeout message.
   - Phase 2A/2B/2C, med-12, med-14, med-15, med-2, med-1, med-5, high-8, low-3, ebay-ended-unsold-listing, and phase3-ebay-enrichment suites were updated to REST stubs and the new 2D migration outcomes. Full suite: 864 tests, 864 pass; `npm run build` succeeded.

## Readable eBay Account Identity in the Connection Banner [ACTION ID: EBAY-017]

The Outpost Settings eBay Integration banner now shows the readable eBay seller username alongside the internal eBay userId, and the OAuth status endpoint returns both values.

### Readable Identity Capabilities

1. **Dual Identity Fields (`ebay_oauth_tokens`)**:
   - `ebay_user_id` keeps the immutable eBay `userId` used for GDPR `MARKETPLACE_ACCOUNT_DELETION` matching.
   - Additive migration `migrations/0021_ebay_oauth_username.sql` adds nullable `ebay_username TEXT`, populated by the Landing OAuth callback from the identity API `username` field.
2. **Status API (`GET /api/ebay/oauth-status`)**:
   - Selects `ebay_user_id, ebay_username` from `ebay_oauth_tokens` with a positional `?` bind and returns `ebay_username: row.ebay_username || null` beside the unchanged `ebay_user_id`, `scopes`, and `scope_flags`.
3. **Banner Rendering (`EbayConnectBanner.jsx`)**:
   - The `eBay Account` cell shows `ebay_username` as the primary value with `ebay_user_id` as muted subtext, falls back to whichever value is present, and finally to `Connected` when both are null.
   - `InfoCell` accepts an optional `subtext` prop and applies `min-w-0 break-words` so long handles wrap inside the card on narrow viewports.
4. **GDPR Consistency**:
   - Landing `MARKETPLACE_ACCOUNT_DELETION` deletes on `WHERE ebay_user_id IN (?, ...) OR ebay_username IN (?, ...)`, so a row is purged whether it matches either stored identity column.


## eBay Category Condition Policies & Publish Condition Integrity [ACTION ID: EBAY-018 / COND-002]

Integrated the eBay Sell Metadata API get_item_condition_policies endpoint so Outpost condition mapping is category-aware and publish can never send a stale or disallowed condition. Zero OAuth scope changes: calls reuse the existing api_scope application token from resolveEbayPublicReadToken.

### Category Condition Policy Capabilities

1. **Shared Pure Utility (functions/utils/ebayConditionPolicy.js)**:
   - INVENTORY_CONDITION_BY_ID covers 1000, 1500, 1750, 2000, 2010, 2020, 2030, 2500, 2750, 3000, 4000, 5000, 6000, and 7000; existing ids keep their enum values.
   - resolveInventoryConditionEnum and resolveEbayConditionId check an exact Outpost label table first: Excellent maps to USED_EXCELLENT, Flawed / As-Is maps to FOR_PARTS_OR_NOT_WORKING, Mint and Near Mint map to LIKE_NEW, Authentic Used / Game-Used maps to USED_GOOD, New / Unopened maps to NEW, Very Good maps to USED_VERY_GOOD, and Good maps to USED_GOOD. Numeric id lookup and the existing text heuristics run after the table.
   - normalizeConditionPolicy(raw) maps itemConditionPolicies[0] into { category_id, item_condition_required, condition_options, allowed_inventory_conditions, requires_descriptors, fallback } and tolerates camelCase and snake_case keys. isInventoryConditionAllowed and pickAllowedConditionEnum fail open on missing or fallback policies. tokenHelper.js re-exports both mapping helpers so existing imports stay valid.
2. **Metadata Helper and Publish Fixes (tokenHelper.js, create-listing.js)**:
   - fetchEbayItemConditionPolicies(env, accessToken, categoryId, timeoutMs = 15000) validates numeric category ids, encodes filter=categoryIds:{<id>}, propagates 429 and 503 as errors, and treats 204, 404, and error 46003 as an empty fallback policy.
   - buildInventoryItemPayload and updateInventoryItemForRevise write conditionDescription (trimmed, 1000 character cap) when supplied. createEbayListing and reviseEbayListing reject a resolved enum outside conditionPolicyEnums with HTTP 400 EBAY_CONDITION_NOT_ALLOWED naming the enum and the category id.
   - POST /api/ebay/create-listing accepts optional condition, condition_id (numeric string only), condition_enum, condition_description, and condition_policy_allowed so unsaved modal condition edits and descriptions are never stale on publish.
3. **Cached Route GET /api/ebay/category-conditions (100 routes)**:
   - New functions/api/ebay/category-conditions.js is registered in src/worker.js immediately after GET /api/ebay/taxonomy/aspects as route #100; assertNoShadowedRoutes passes at module load.
   - Dual-layer cache: caches.default synthetic GET key https://outpost.internal/api/ebay/category-conditions?category_id=<id> with Cache-Control public, max-age=604800 (300 for empty fallbacks), plus a fail-open RATE_LIMIT_KV mirror under ebay_cat_conditions:v1:<categoryId>. force=1 clears both layers before refetching.
   - Returns 400 on invalid category_id, 504 on timeout, 429 on rate limit, and HTTP 200 with fallback: true on 204, 404, 46003, or empty policies.
4. **Modal and Form Wiring (auctionApi.js, ListingCopyModal.jsx, ListingDetailsForm.jsx)**:
   - fetchEbayCategoryConditions(categoryId) wraps the route through apiFetch.
   - ListingCopyModal owns the fetch with a 300ms debounce, a monotonic request id latch (conditionPolicyReqIdRef), reset on modal item switch, and graceful fallback to null on error. It resolves the current Inventory enum, matches the numeric condition_id option when available, preserves the user condition, shows an amber warning with allowed options and a one-click Use {label} action, shows a non-blocking descriptor note when requires_descriptors is true, blocks publish before the network call when the condition is disallowed, and sends condition, condition_id, condition_enum, condition_description, and condition_policy_allowed in the publish payload.
   - ListingDetailsForm renders dynamic options mapped to Outpost labels when the policy has options (preserving an out-of-list current value) and falls back to ITEM_CONDITIONS otherwise, with dark-mode badges using min-w-0 break-words for narrow viewports.
5. **Phase 3b Graded (2750) and Ungraded (4000) Descriptor Inputs**:
   - normalizeConditionPolicy adds condition_descriptors per option: { condition_descriptor_id, condition_descriptor_name, required, mode, cardinality, help_text, max_length, values: [{ id, content, help_text }] }. mode, cardinality, usage, and maxLength are read from the nested conditionDescriptorConstraint object first, then from top-level camelCase or snake_case keys. help_text comes from conditionDescriptorHelpText, value labels come from conditionDescriptorValueName, conditionDescriptorValueContent, valueName, name, or content, and value help comes from conditionDescriptorValueHelpText. required is true for explicit REQUIRED or true, false for OPTIONAL, RECOMMENDED, or false, and otherwise defaults to true for SELECTION_ONLY descriptors on option ids 2750 and 4000. Descriptors without an id are dropped and no descriptor or value ids are hardcoded. buildConditionPolicyOptions forwards condition_descriptors, and matchDescriptorValueId (exact content, then id, then leading token prefix) powers auto-prefill.
   - Category conditions cache bumped to schema v2: KV prefix ebay_cat_conditions:v2:<categoryId>, edge key https://outpost.internal/api/ebay/category-conditions?category_id=<id>&schema=v2, responseBody carries schema_version: 2, and both cache-hit guards require schema_version 2. TTLs (604800 full, 300 transient fallback) and force=1 behavior are unchanged. Old v1 entries are unreachable and expire on their own TTL.
   - CLIENT_SETTABLE_ATTR_KEYS in functions/utils/itemTypeSchema.js adds condition_descriptors so selections persist inside auction_items.attributes with zero D1 schema change. Stored shape: { condition_id, values: { <descriptorId>: valueId or valueId[] }, additional_info: { <descriptorId>: text } }.
   - ListingCopyModal owns conditionDescriptorValues, conditionDescriptorInfo, cardGrade, descriptorTouchedRef, and lastDescriptorConditionIdRef. Maps hydrate from attributes.condition_descriptors and seed lastDescriptorConditionIdRef; the matchedConditionDescriptorId effect clears maps only when the previous id is non-empty and differs, so switching Graded to Ungraded never leaks stale selections. Graded auto-prefill maps authenticator or the leading cardGrade token to a grader descriptor, the stripped cardGrade to a grade descriptor, and certNumber to a FREE_TEXT cert descriptor, and never overwrites populated or user-touched fields. Ungraded Card Condition is never prefilled. handleSaveItem writes the pruned payload (null when the policy has options but the matched option has none). handlePublishToEbay blocks with a banner and zero API calls when required descriptors are missing, then sends condition_descriptors and condition_descriptor_required_ids. All new hooks sit above if (!isOpen || !item) return null; (line 1300), preserving the React #310 guard.
   - ListingDetailsForm renders a compact dark sub-form (bg-slate-950/70 border-slate-800) after the policy badges when conditionDescriptorDefs is non-empty: SELECTION_ONLY SINGLE and MULTI selects, FREE_TEXT input with maxLength (max_length or 64), required asterisks, min-w-0 break-words truncation safety, amber missing-required warning, and emerald ready confirmation. The legacy Seller Hub reminder now shows only when requires_descriptors is true with empty descriptor definitions.
   - tokenHelper.js adds the pure buildInventoryConditionDescriptors helper (sorted by numeric descriptor id ascending): SELECTION_ONLY emits { name, values }, FREE_TEXT emits { name, additionalInfo } with values omitted and text capped at 100 characters. buildInventoryItemPayload omits conditionDescriptors when empty; createEbayListing and reviseEbayListing forward the payload; updateInventoryItemForRevise applies the tri-state (array sets, empty array or explicit null deletes stale descriptors, undefined leaves the existing item field untouched) before the aspects retry clone.
   - POST /api/ebay/create-listing validates condition_descriptors (object or explicit null, numeric descriptor id keys, non-empty values up to 200 characters, arrays up to 5, at most 12 descriptors) and condition_descriptor_required_ids (400 EBAY_CONDITION_DESCRIPTORS_REQUIRED when any required id is missing). Malformed payloads fail with 400 before any eBay call; omitting both fields keeps the previous behavior and falls back to persisted attributes.condition_descriptors. Zero D1 schema changes and zero OAuth scope changes.

### Category Condition Policy Coverage

- New tests/ebay-category-conditions.test.js (13 tests): 401 auth, 400 validation, Metadata URL encoding and application token, normalization including 2750 requires_descriptors, snake_case fixtures, 204/404/46003 fallbacks with 300 second TTL, 504 timeout, 429 pass-through, caches.default and KV hits, force=1 bypass, fail-open KV errors, and zero Trading tokens.
- New tests/ebay-condition-policy-ui.test.js (14 tests): pure condition policy helper assertions, tokenHelper re-exports, source-level modal/form/worker assertions, and em dash scan.
- Updated tests/ebay-create-listing.test.js, tests/ebay-phase2c-inventory-writes.test.js, and tests/t05-route-table-shadowing.test.js (route count 99 to 100 plus category-conditions resolution). Full suite: 905 tests, 905 pass; npm run build succeeded. tests/ebay-phase2d-zero-trading.test.js runs unchanged.
- Phase 3b test coverage: tests/ebay-category-conditions.test.js (18 tests, adding nested descriptor normalization, snake_case defaults, stale v1 cache rejection, and schema_version 2 cache guards), tests/ebay-condition-policy-ui.test.js (29 tests, adding nested conditionDescriptorConstraint coverage, buildConditionPolicyOptions forwarding, matchDescriptorValueId, CLIENT_SETTABLE_ATTR_KEYS allowlist, modal and form source assertions, descriptor memo hook ordering, and em dash scan), tests/ebay-create-listing.test.js (22 tests, adding Graded and Ungraded serialization, omission when empty, required-descriptor 400 guard, malformed payloads, and persisted attribute fallback), tests/ebay-phase2c-inventory-writes.test.js (35 tests, adding buildInventoryConditionDescriptors sorting, revise set with aspects retry preservation, explicit null clear, and omitted field untouched). Full suite: 934 tests, 934 pass; npm run build succeeded. tests/ebay-phase2d-zero-trading.test.js runs unchanged.
### Condition Policy UI Wiring Fix and Leaf Category 261328 Fallback

- Condition options now render with eBay's own conditionDescription labels (Graded, Ungraded, New other) through buildConditionPolicyOptions in functions/utils/ebayConditionPolicy.js, so distinct eBay conditions no longer collapse into one generic Outpost label and the Condition select swaps to the category's allowed eBay conditions for leaf categories such as 261328, 27261, and 27269.
- matchConditionOption (label first, then Inventory enum) drives both the ListingDetailsForm badge and the ListingCopyModal publish guard, and pickAllowedConditionLabel feeds the one-click Use {label} button with an allowed eBay condition so clicking it always clears the amber warning (the previous NEW_OTHER to Like New label collision could re-trigger the warning).
- normalizeConditionPolicy now reads the live conditionHelpText field (mapped to help_text), accepts array or object conditionDescriptors, accepts itemConditions as an array or map, and resolveEbayConditionId recognizes live trading-card descriptions Graded (2750), Ungraded (4000), and Poor (6000).
- ListingCopyModal re-runs the policy fetch when item?.id changes, the item-switch reset no longer bumps conditionPolicyReqIdRef (in-flight responses are no longer dropped), and a cached empty fallback response triggers one forced retry (force: true) so stale 300s fallback cache entries self-heal. Descriptor info notes now also surface from the policy-level requires_descriptors flag.
- tokenHelper createEbayListing trading-card fallback now uses leaf category 261328 instead of non-leaf 213, avoiding the eBay Taxonomy aspects HTTP 400.
- Tests: tests/ebay-condition-policy-ui.test.js gained six regression tests (Graded/Ungraded/Poor mapping, live conditionHelpText and descriptors, distinct eBay labels, NEW_OTHER label collision, Mint to Graded option matching, and the 261328 fallback guard); tests/ebay-category-conditions.test.js asserts conditionHelpText normalization; tests/ebay-create-listing.test.js fixtures moved from 213 to 261328. Full suite: 911 tests, 911 pass; npm run build succeeded.
### Policy Not Required vs Transient Fallback [ACTION ID: EBAY-018 / COND-003]

- emptyConditionPolicy(categoryId, policyNotRequired) now carries policy_not_required; fetchEbayItemConditionPolicies marks 204 responses as policy_not_required: true, and normalizeConditionPolicy marks a 200 with an explicit empty itemConditions list and itemConditionRequired false (for example 27261 Bats and 27269 Jerseys) as policy_not_required: true while keeping fallback: true.
- GET /api/ebay/category-conditions returns policy_not_required in the JSON body. Response TTL is 604800 seconds for policy_not_required responses in both caches.default and RATE_LIMIT_KV; the 300 second TTL now applies only to unexpected transient fallbacks (404, 46003, upstream errors).
- ListingCopyModal retries with { force: true } only when data.fallback is true and data.policy_not_required is not true, and stores policy_not_required responses so ListingDetailsForm can render feedback.
- ListingDetailsForm keeps the standard 9 ITEM_CONDITIONS when condition_options is empty and renders a subtle slate info note with min-w-0 break-words when ebayCategoryId is set and policy_not_required is true: eBay category #<id> has no condition restrictions. Using standard condition options.
- Tests: tests/ebay-category-conditions.test.js asserts policy_not_required on 204 and explicit empty 200 responses, 604800 TTL for those, and 300 TTL plus policy_not_required false for 404, 46003, and 500 fallbacks; tests/ebay-condition-policy-ui.test.js asserts policy_not_required normalization, the guarded force retry source condition, and the new form note. Full suite: 915 tests, 915 pass; npm run build succeeded.
### Listing Copy Modal React #310 Hook Order Fix [ACTION ID: LST-002 / UI-008]

- Root cause: the condition-policy const policyOptions = useMemo(...) was added below the component early return if (!isOpen || !item) return null; in ListingCopyModal.jsx (previously lines 1180-1183 after line 1136). Closed modals rendered fewer hooks than the opened modal, so opening it threw Minified React error #310 (rendered more hooks than during the previous render).
- Fix: the policyOptions useMemo now sits with the other memos above every early return (lines 1127-1130, before the early return at line 1143). Hook order is identical for isOpen false and true, and the derived condition-policy values (hasPolicyOptions, matchedConditionOption, allowedPolicyLabels, suggestedPolicyLabel) stay below the early return because they are plain constants, not hooks.
- Behavior preserved: 27261 and 27269 (policy_not_required: true) keep the 9 ITEM_CONDITIONS and the slate no-restrictions note; 261328 (populated condition_options) renders the allowed options, the emerald allows note, the descriptor note, and the amber warning with Use {label}.
- Regression guard: tests/ebay-condition-policy-ui.test.js now asserts no useState/useEffect/useMemo/useCallback/useRef call appears after an early return null in ListingCopyModal.jsx, ListingDetailsForm.jsx, and EbayIntelligenceDrawer.jsx, plus an explicit policyOptions-before-early-return ordering assertion. Full suite: 916 tests, 916 pass; npm run build succeeded.
### Strict Label Matching for Descriptor Condition Options [ACTION ID: COND-004 / LST-003]

- matchConditionOption now excludes descriptor-based and specialized options (requires_descriptors true, or labels Graded and Ungraded) from the Inventory enum fallback. Generic Outpost labels such as Mint, Near Mint, Like New, and Very Good no longer silently match Graded (2750) on descriptor categories like 261328; they return null and trigger the amber disallowed-condition warning with the one-click Use button. Exact label matches (Graded matches Graded, Ungraded matches Ungraded) and generic enum matches (Good matches Used) still work.
- pickAllowedConditionLabel now prefers the Ungraded option when suggesting a replacement for raw-grade labels (Mint, Near Mint, Like New, Very Good) and the policy has an Ungraded option, since Graded requires grader and grade descriptors a raw card cannot satisfy. Clicking Use Ungraded sets condition to Ungraded, clears the amber warning, and shows the green confirmation note.
- Tests: tests/ebay-condition-policy-ui.test.js updates the Mint plus 261328 case (matchConditionOption returns null against Graded, Used, Ungraded; pickAllowedConditionLabel returns Ungraded; Graded and Ungraded exact matches preserved; Good maps to Used; the suggestion resolves to an allowed option so the warning clears). The React #310 hook-order guard test still passes. Full suite: 916 tests, 916 pass; npm run build succeeded.

## Owner-Scoped In-Place eBay Revision Endpoint [ACTION ID: EBAY-020 / REV-001]

### Revision Capabilities

1. **Route `POST /api/ebay/revise-item` (101 routes)**:
   - New functions/api/ebay/revise-item.js is registered in src/worker.js immediately after `POST /api/ebay/create-listing` as route #101; `assertNoShadowedRoutes` passes at module load.
   - Session auth only; the auction_items row is looked up by `id` AND `user_id`, so cross-user revisions resolve to 404.
   - Request body accepts `item_id` (required), optional `title`, `description`, `description_replace` (`[{ find, replace }]` literal pairs), `aspects` (`{ name: string | string[] }`), and `dry_run`. Nothing else is mutated.
   - Preconditions: 409 `ITEM_NOT_LISTED` when `auction_items.status` is not `Listed`, 409 `EBAY_LINK_FIELDS_MISSING` when `ebay_listing_id`, `ebay_inventory_sku`, or `ebay_offer_id` is empty, 403 `EBAY_WRITE_SCOPE_REQUIRED` when the stored eBay token lacks write scope, 409 `EBAY_INVENTORY_ITEM_NOT_FOUND` / `EBAY_OFFER_NOT_FOUND`, 409 `EBAY_LISTING_ID_MISMATCH` when the live offer does not point at the stored listing.
2. **Write path**:
   - Live reads (inventory item, offers by SKU, offer detail) feed a diff of title, description, and aspects; `dry_run` and no-change calls return early with zero eBay writes and zero D1 writes.
   - Inventory payload is rebuilt from the live item (condition, availability, imageUrls, aspects, description, title) with `sku` stripped; only title, description, and aspects differ from live.
   - Inventory payload guards: a target description over 4000 chars (the eBay inventory item cap) is left out of `product.description` while the offer PUT still carries the full `listingDescription`, a live `packageWeightAndSize.weight` whose value is not greater than 0 is omitted from the inventory PUT, and a target description that resolves to 0 chars returns 400 before any write. `diff.description.inventory_description_skipped` and `diff.inventory_weight_dropped` report both omissions.
   - `description_replace` applies literal replacements to the live description (`liveOffer.listingDescription` or `liveInventory.product.description`) and reports per-pair match counts plus `DESCRIPTION_REPLACE_NO_MATCH` warnings.
   - Aspects merge onto live aspects: existing values preserved, supplied names added or updated, duplicates normalized; canonical equality suppresses no-op writes.
   - `createOrReplaceInventoryItem` (PUT) runs first; `updateOffer` (PUT) runs only when the description changed and carries a stripped offer payload (no offerId, sku, marketplaceId, format, status, listing). `publishOffer` is never called.
   - After the writes the handler reads back the inventory item and offer, attaches a Browse snapshot (`snapshot_error` on failure without failing the revision), and syncs D1: `listing_status = Active`, `ebay_offer_synced_at`, `updated_at`, optional `ebay_active_listings.title`, and optional `attributes.ebay_aspects`. Failures surface as `ATTRIBUTES_NOT_JSON` or `D1_SYNC_FAILED` warnings with `d1_updated: false`.

## Removal of the Legacy Shared OUTPOST_SECRET_KEY Auth Fallback [ACTION ID: HIGH-2 / R2]

- functions/utils/apiIntegrations.js no longer contains the OUTPOST_SECRET_KEY fallback, the DISABLE_OUTPOST_SECRET_KEY gate, the deprecation warning, or checkOutpostSecretKey. Exports are hashSecret, generateIntegrationSecret, and resolveIntegrationUserId.
- All bearer_or_secret endpoints (POST /api/import/amazon, GET /api/export/vinescout-inventory, GET /api/export/vinescout-sales) accept only signed JWTs, active api_integrations secrets (op_sec_ prefix, SHA-256 hashed), or legacy hashed users.amazon_api_token values. A bound OUTPOST_SECRET_KEY is ignored and returns 401.
- VineScout already stores a per-user Secret Key pasted from Outpost Settings > API Integrations (op_sec_ prefix); no VineScout change was needed.
- Regression coverage: tests/low-1-outpost-secret-key-deprecation.test.js (rejection with and without the binding, static source guard) and tests/high-2-api-integrations.test.js (401 on legacy secret for resolveIntegrationUserId plus import and export endpoints).


## Category-Driven eBay Listing Form (Phase 3c) [ACTION ID: EBAY-021 / CAT-001]

The Multi-Channel Listing Creator (`ListingCopyModal`) and its details form (`ListingDetailsForm`) are driven by the selected eBay leaf category: the category conditions policy, the condition descriptors, and the required/recommended Item Specifics all come from that category.

### Capabilities

1. **Category Picker**:
   - `EbayCategoryPicker` renders the active category path and id, a "Suggest from title" action backed by `GET /api/ebay/taxonomy/suggest`, and a manual numeric id fallback. The drawer step 2 category selector still works and drives the same state.
2. **Taxonomy Aspect Inputs**:
   - On category change `ListingCopyModal` fetches `GET /api/ebay/taxonomy/aspects?category_id=...` (monotonic request id guard) and renders `EbayAspectFields`: required aspects first, recommended aspects in a collapsible list, `SELECTION_ONLY` aspects as taxonomy-value selects, `MULTI` cardinality as multi-selects.
   - Required aspects block publish (`Missing required eBay item specifics`) and are enforced server side with HTTP 400 `EBAY_ASPECTS_REQUIRED` plus a `missing` name list before any eBay call.
3. **Category-Driven Visibility with Data Preservation**:
   - `resolveListingFormConfig` accepts `categoryId`, `categoryPath`, and `fieldValues`. `deriveCategoryVisibility(categoryPath)` sets trading card / memorabilia / retail hints, and every `show*` flag is ORed with "the field already has data", so a populated field (for example Size XL on a non-wearable profile) always stays a visible input.
   - Category switches never touch price, quantity, shipping policies, or photos.
4. **No-Migration Persistence**:
   - `attributes.ebay_aspects`, `attributes.ebay_aspects_schema_v`, and `attributes.ebay_aspects_required` persist inside `auction_items.attributes` (allowlisted in `CLIENT_SETTABLE_ATTR_KEYS`). `attributes.condition_descriptor_required_ids` persists the 261328 descriptor gate. Zero D1 schema change.
   - Aspect inputs read existing `Name: Value` lines from the user `specs` text as a read-only prefill source. Saving and publishing never rewrite `specs` or the description: aspects persist only in `attributes.ebay_aspects` and travel to eBay through the Inventory API `aspects` object.
5. **Bidirectional Aspect Mapping**:
   - `ASPECT_TO_ITEM_FIELD` (mirrored in `src/utils/ebayAspectsForm.js` and `functions/utils/ebayAspects.js`) maps Player/Athlete, Team, Professional Grader, Certification Number, Size, Color, Brand, Jersey Number, Card Set, Season, Card Number, Parallel/Variety, and Inscription to Outpost fields. It powers category-load prefill, user-touched write-back on save, and the live-pull snapshot specifics in `tokenHelper.js`.
   - `aspectTouchedRef` is a session-scoped Set: category loads and switches never overwrite user-typed aspect values.
   - `mergeAspectPrefill` runs on taxonomy defs load and again when the guardrail snapshot hydrates, and `matchAspectAllowedValue` maps Outpost shorthand onto SELECTION_ONLY allowed values (exact case-insensitive, curated authenticator aliases, single unambiguous token or suffix match) so prefilled selects show the matched value instead of the "Select ..." placeholder. Sport maps to `sport_genre`.
6. **Aspect-Aware Publish**:
   - `create-listing.js` builds `listingPayload.aspects` (body over persisted, per name), and `buildInventoryAspects` merges explicit aspects over heuristic-derived specifics (explicit wins) for both create and revise.
   - `revise-item.js` already accepts body `aspects`; no route change was needed.
7. **Verbatim eBay Errors**:
   - `guard.js` `err(message, status, extra)` forwards only whitelisted keys (`code`, `missing`, `missing_descriptor_ids`, `details`). `create-listing.js` maps `ebayErr.ebayErrors` to at most 5 entries with `errorId`, message, and `aspectName` from the eBay error `parameters`. `apiFetch` attaches `code`, `details`, `missing`, `missing_descriptor_ids`. `formatEbayPublishError` renders multi-line errors in the rose alert banner.
8. **Condition Descriptor Path Unification**:
   - There is exactly one descriptor UI (the modal). The 1-Click button in `EditTabFinancials` now sets `listing_status = 'Active'` on success, formats eBay errors with the shared formatter, and on `EBAY_CONDITION_DESCRIPTORS_REQUIRED` / `EBAY_ASPECTS_REQUIRED` offers "Open Multi-Channel Listing Creator" (reusing `onOpenCopyModal`).
9. **Live Listing Status Hydration**:
   - `resolveDisplayedListingStatus(item)` treats an eBay listing id or `status = 'Listed'` as live evidence, so rows stored at `Draft` display and filter as Active. `enriched.js` applies `EFFECTIVE_LISTING_STATUS_SQL` to both `listing_status` filters and projects `effective_listing_status`. `create-listing.js` writes `listing_status = 'Active'` on publish, and `PUT /api/items/:id` coerces a stale `Draft` when live evidence exists.
10. **Manual Leaf Id Breadcrumb, Warning Gating and Modal Polish**:
   - `resolveCategoryPathForId` (`src/utils/ebayEnrichment.js`) hydrates `category_path` for a manually entered leaf id from a suggestion match, a category-conditions field, or a taxonomy aspects field, and clears a stale path from a previous leaf id; the path persists in `attributes.category_path`.
   - `GET /api/ebay/taxonomy/aspects` (for `treeId === '0'`) best-effort resolves `category_path` via the exported `resolveEbayCategoryNameAndPath` helper in `tokenHelper.js` (isolate memory cache + in-flight dedup + 7-day `RATE_LIMIT_KV` cache under `ebay_taxonomy_tree:v2:0` + `fetchWithTimeout(..., 15000)`, deriving parent links from `node.category.categoryId` recursion and `parentCategoryTreeNodeHref` fallback rather than nonexistent `categoryTreeNodeId` / `parentCategoryTreeNodeId` fields, and skipping the Root node id `0`). Both fresh upstream fetches and cached entries missing `category_path` or holding a pre-v2 leaf-only path (no ` > ` and `category_path_v !== 2`) are backfilled in KV. `ListingCopyModal` upgrades any stale leaf-only `ebayCategoryPath` when a multi-segment path arrives.
   - The legacy "add in eBay Seller Hub" descriptor warning renders only while the selected condition is allowed, so a disallowed condition (for example Like New on 261328) shows the amber disallowed warning and the Use button, and real descriptor inputs appear once Graded or Ungraded is chosen.
   - `roundTargetNet` and `formatTargetNetInput` (`src/utils/ebayEnrichment.js`) round Target Net to 2 decimals across `ListingCopyModal`, `itemFormMapper.js`, and both `ListingDetailsForm` and `EditTabDetails` input value props (preserving in-progress user entries). Both Target Net inputs use `type="text" inputMode="decimal"` with decimal-only `onChange` sanitization so Chromium's accessibility tree (`AXNodeData::kValueForRange` float32 on `type="number"` spinbuttons) never exposes `38.68000030517578` or `27.309999465942383` instead of `"38.68"` / `"27.31"`. Helper text in `EbayCategoryPicker` and `EbayAspectFields` uses readable dark-theme contrast (`text-slate-400` / `text-slate-300`).
11. **FREE_TEXT Aspect Suggestions and Active Pro-Team Aliases**:
   - `EbayAspectFields.jsx` renders a strict `<select>` only for `SELECTION_ONLY` aspects with values; `FREE_TEXT` aspects with suggested `values[]` (such as Player on category 27269) render `<input type="text">` paired with a `<datalist>` so custom values like "Marcus Smart" are never dropped or hidden.
   - `matchAspectAllowedValue` runs `SELECTION_ONLY` dropping only when `mode === 'SELECTION_ONLY'`; for `FREE_TEXT` it normalizes confident matches while preserving custom text.
   - `TEAM_SHORTHAND_ALIASES` resolves common active pro-team shorthands (such as "Lakers" to "Los Angeles Lakers" even when "Minneapolis Lakers" or "South Bay Lakers" exist) while keeping cross-sport ambiguous nicknames (such as Giants, Jets, Cardinals, Kings, Rangers, Panthers) unmapped to preserve the ambiguity guard.

## Unified Sync Model, Preview/Diff, Append-Only Audit & Guarded Undo [ACTION ID: SYNC-010 / AUDIT-010]

Replaces ambiguous bare "Sync" operations across UI, API, and logs with four explicit named operations, a field ownership matrix, diff preview with stale-preview guard, append-only audit log with immutability triggers, guarded undo, status/sale safeguards, and reload-persistent reconcile review queue.

### Four Named Operations
- **Pull from eBay** (`pull_from_ebay`, `eBay -> Outpost`): eBay is the source; Outpost updates. Deprecated alias: `POST /api/ebay/sync-item` and `POST /api/ebay/sync-all`.
- **Push to eBay** (`push_to_ebay`, `Outpost -> eBay`): Outpost is the source; live eBay listing updates via `POST /api/ebay/revise-item` or `POST /api/ebay/sync-apply`.
- **Publish to eBay** (`publish_to_ebay`, `Outpost -> eBay`): Creates a NEW listing only via `POST /api/ebay/create-listing`. Existing `ebay_listing_id` returns 409 `LISTING_ALREADY_EXISTS`; `force_new: true` requires `confirm_duplicate_listing_id` matching the existing listing ID.
- **Reconcile** (`reconcile`, `Read-only compare`): Compares Outpost vs live eBay and populates `sync_reconcile_runs` + `sync_reconcile_items` without writing to items, sales, or eBay. Legacy route `POST /api/ebay/reconcile` is relabeled **Pull eBay fees** (kept as deprecated alias).

### Field Ownership Matrix
- **Outpost-only** (never overwritten by Pull from eBay): `unit_price`, `true_total_cost`, `min_sell_price`, `suggested_list_price`, `floor_price`, `target_margin_pct`, `target_net`, `est_shipping_cost`, `platform_fee_pct`, `platform_flat_fee`, `storage_location`, `notes`, `condition_notes`, `cert_verified`, package dimensions/weight.
- **eBay-authoritative on pull** (shown in diff, selected by default except status conflicts): `listing_status`, `quantity`, `quantity_sold` (conflict only), `ebay_offer_id`, `ebay_listing_id`, `ebay_inventory_sku`, `ebay_promoted_rate`, `boost_pct`.
- **Shared** (explicit per-field selection required, never silent last-write-wins): `title`, `description`, `aspects`, `category_id`, `condition`, `cert_number`, `authenticator`, `athlete_person`, `sport_genre`, `size`, `current_list_price`, `buyer_shipping_cost`, `image_urls`.
- **Push-protected** (unchecked by default; left byte-identical on title/aspect pushes): `current_list_price`, `quantity`, `fulfillment_policy_id`, `buyer_shipping_cost`, `return_policy_id`, `image_urls`.

### Diff Preview, Stale-Preview Guard & Idempotency
- `POST /api/ebay/sync-preview` computes side-by-side Outpost vs eBay diffs with risk flags (`price_below_floor`, `cert_mismatch`, `title_over_limit`, `status_conflict`, `quantity_change`, `photo_set_change`, `category_change`, `condition_change`), safe defaults, plain-language confirmation summary, and a 15-minute HMAC `preview_token` bound to user, actor, item, operation, payload hash, and both side hashes.
- Every apply (`sync-apply`, strict live `revise-item`, `sync-item` when token passed) re-fetches both sides and verifies `preview_token`. Missing token on live `revise-item` returns 400 `PREVIEW_TOKEN_MISSING`. Stale/expired/mismatched tokens return 409 with a fresh diff.
- Idempotency scope `(user_id, operation, idempotency_key, phase)` with `payload_hash`: repeating the same apply returns 200 `no_changes: true, idempotent_replay: true`; reusing a key with a different payload returns 409 `IDEMPOTENCY_KEY_CONFLICT`.
- Actor (`jon_ui`, `muse_api`, `system_job`, `ebay_webhook`) is resolved strictly from auth, never accepted from the request body.

### Append-Only Audit Log & Guarded Undo (Migration 0022)
- Table `sync_audit`: append-only (SQLite `BEFORE UPDATE` and `BEFORE DELETE` triggers abort mutations), survives item deletion (no cascade FK; stores `sku_snapshot` and `title_snapshot`), two-phase `intent` + `outcome` rows linked by `operation_id` for external eBay writes, atomic D1 `batch` with local/pull writes.
- Covers local edits (`PUT /api/items/:id`), `bulk-update`, `reprice-apply` (rollback/no local write when eBay fails, verbatim eBay error audited), sales create/update/delete (irreversible), `platform-listings`, `POST /api/items/image-preview` (`GET` is strictly read-only), `push-sku`, `analytics`, `active-listings`, `find-listings`, `webhook`, `vinescout-catalog`, and `match-sold-vinescout`.
- `POST /api/ebay/sync-undo`: requires preview (`dry_run: true`) + `preview_token`. Blocks with 409 `UNDO_CONFLICT` if Outpost or eBay drifted after the original operation. Irreversible operations carry explicit `irreversible_reason`.
- UI components: `SyncDiffModal.jsx`, `EditTabHistory.jsx` (per-item History tab with actor/direction filters & undo), `ReconcileQueueModal.jsx` (reload-persistent 5-group review queue replacing blind sync-all), `GlobalActivityPanel.jsx` (global audit feed in Settings > Integrations). All readable at 375px width.

### Status & Sale Safeguards (TUBR Lesson)
- Pull, Reconcile, webhook (`ORDER_PAYMENT_STATUS`), `vinescout-catalog`, and `match-sold-vinescout` never invent sale prices (`current_list_price`/`$0`) or dates (`today`). Missing real sale data parks `PENDING_SALE_MATCH` or returns 400/409 `REAL_SALE_DATA_REQUIRED`.
- Pull/Reconcile never auto-marks Listed items Sold/Unsold and never silently deletes an existing sale record.
- `PUT /api/items/:id` supports `dry_run: true` returning `sale_effect` preview before setting or leaving `Sold` (confirmed in `EditItemModal`).
- Duplicate cert, listing ID, or SKU blocks pull and push with 409 `DUPLICATE_RECORD_BLOCKED`.

### Route Direction Reference Table (Post-Step-0)
| Route | Direction | Notes |
| :--- | :--- | :--- |
| `POST /api/ebay/sync-preview` | Read-only compare | Unified pull/push diff + HMAC `preview_token` |
| `POST /api/ebay/sync-apply` | `eBay -> Outpost` or `Outpost -> eBay` | Verified apply + `sync_audit` |
| `POST /api/ebay/sync-undo` | Inverse of original | Guarded preview/apply undo |
| `POST /api/ebay/reconcile-inventory` | Read-only compare | Populates reload-persistent review queue |
| `GET /api/ebay/reconcile-runs/latest` | Read-only | Fetches latest review queue |
| `POST /api/ebay/reconcile-runs/item-status` | Local queue state | Tracks subset apply progress |
| `GET /api/sync/audit` | Read-only | Global immutable audit feed |
| `GET /api/items/:id/history` | Read-only | Per-item immutable audit feed |
| `POST /api/ebay/revise-item` | `Outpost -> eBay` | Push to eBay (strict `preview_token`) |
| `POST /api/ebay/create-listing` | `Outpost -> eBay` | Publish to eBay (new listing only) |
| `POST /api/ebay/push-sku` | `Outpost -> eBay` | Push SKU custom label |
| `POST /api/ebay/sync-item` | `eBay -> Outpost` | Deprecated pull alias |
| `POST /api/ebay/sync-all` | `eBay -> Outpost` | Deprecated batch pull alias |
| `POST /api/ebay/reconcile` | `eBay -> Outpost` | Deprecated `Pull eBay fees` alias |
| `GET /api/items/image-preview` | Read-only | Never writes `image_url` |
| `POST /api/items/image-preview` | `eBay -> Outpost` | Pull & persist image URL (audited) |

## Last-Synced Snapshot Baseline, Three-Way Reconcile & UI Polish [ACTION ID: SYNC-011 / UI-011]

### Snapshot Baseline & Three-Way Compare (`Migration 0023`, `ebay_sync_snapshots`)
- Tracks shared fields only: `title`, `description`, `aspects`, `category_id`, `condition`, `current_list_price` (integer cents), `quantity`, `image_urls` (identity ignoring size/`set_id`; cover change separate from non-cover reorder), `listing_status`, `cert_number`, `authenticator`. Outpost-only fields (`floor_price`, `min_sell_price`, `unit_price`, `true_total_cost`, `addon_cost`, `target_net`, `notes`, `storage_location`) never participate in snapshot compare or create `push_available`.
- Normalized hashing (`functions/utils/syncSnapshot.js`): whitespace/HTML entity normalization for `description`, sorted case-insensitive keys/values for `aspects`, image identity extraction for `image_urls`, trimmed collapsed `title` (keeping emoji/punctuation).
- Per-field three-way compare (`O`, `OB`, `E`, `EB`): `no_changes`, `pull_available`, `push_available` (pushable fields only), `conflict` (both moved differently, never auto-resolved), and `baseline_missing` (no baseline row or invalidated by listing ID/SKU change). Item outcome takes highest severity while `field_summary_json` preserves both pull and push directions.
- Explicit baseline lifecycle: `POST /api/ebay/reconcile-baseline` (`operation = 'baseline_established'`) establishes baseline for one item or all listed items without modifying item fields or eBay; first Reconcile never silently seeds baselines.
- Per-field advancing: successful pull/push/undo advances only applied fields via `advanceBaselineSafe`. `POST /api/ebay/reconcile-runs/dismiss` (`operation = 'reconcile_dismissed'`) dismisses permanent representation differences by advancing both sides to current values (audited).
- Queue behavior (`ReconcileQueueModal.jsx`): opens `GET /api/ebay/reconcile-runs/latest` without starting a scan, shows run time in Eastern + age + group counts including `Missing Baseline`, stale run banner vs last applied change, separate `Run Reconcile again`, per-field direction badges, and subset pull apply.

### UI Fixes & Readability
- Publish label split (`getEbayPublishAction`): unlisted -> `Publish to eBay`, listed -> `Push to eBay`, ended with ID -> `Republish to eBay` (with `ConfirmModal` naming old listing ID). Removed `Create Listing` and `Re-Publish` visible labels.
- Removed user-visible `sync`/`synchron` copy: renamed analytics counters to `eBay Analytics API Calls Today` / `Remaining` (real metric: `outpost_sync_history` `ebay_analytics` count), rewrote Finance Bridge copy, updated pull/telemetry labels.
- Collapsed History & Recent Activity (`src/utils/auditDisplay.js`, `EditTabHistory.jsx`, `GlobalActivityPanel.jsx`): one row per `operation_id` with outcome badge, expandable intent/outcome Eastern times and per-field before/after, and `Needs attention: stuck operation` warning for pending intents older than 60s.
- Human-readable diff rendering (`src/components/sync/DiffFieldView.jsx`, `SyncDiffModal.jsx`): sandboxed iframe description preview + plain summary + Raw HTML toggle, photo thumbnail grids with counts and Added/Removed/Cover changed/Reordered badges, aspects name/value table with changed rows highlighted, `ExpandableText` for long values, defensive `(f.ownership || 'shared')` guard.
- Settings eBay card (`EbayConnectBanner.jsx`): mutually exclusive `CONNECTED`, `NOT CONNECTED`, or `STATUS UNKNOWN` (on fetch error with Retry), showing account, granted scopes highlighting `sell.inventory` write, refresh token expiry in Eastern, separate `Scheduled Pull` line, and `View latest Reconcile run`.
- Timezone standardization (`src/utils/dateFormat.js`): UTC stored, API returns ISO 8601 `Z`, UI formats `America/New_York` with timezone named (e.g. `Dec 21, 2026, 9:33 PM EST`) across History, Recent Activity, Reconcile runs, Settings, Sales, Dashboard, and Tax Report.
- WCAG AA contrast: upgraded muted dark-theme metadata text from `text-slate-500` (`#64748b`, ~3.7:1 on `#0f172a`) and `text-slate-600` (`#475569`) to `text-slate-300` (`#cbd5e1`, ~10.3:1) / `text-slate-200` (`#e2e8f0`) / `text-slate-400` (`#94a3b8`, ~5.7:1).
- 375px mobile polish: prevented mid-word wrap of `listing #...` in `EditTabHistory.jsx` and added `min-w-0 break-all` on run ID in `ReconcileQueueModal.jsx`.
- Additional routes (110 -> **112 routes**): `POST /api/ebay/reconcile-baseline`, `POST /api/ebay/reconcile-runs/dismiss`.

## Baseline Stability, Canonical Fetch, `ebay_title` & UI Count Integrity [ACTION ID: SYNC-012 / UI-012]

### Root Cause Fix (Subrequest Cliff & Silent Fallback)
- Previous Reconcile and Baseline runs executed ~30 subrequests inside `mergeInventoryActiveListings` (discarding full `inventory_item` + `offer` payloads) and then ~56 duplicate subrequests inside `fetchLiveEbayState` (~86 total), crossing Cloudflare Workers' 50-subrequest limit while `fetchLiveEbayState` swallowed non-429/504 errors.
- Added `fetchCanonicalInventorySnapshots(env, accessToken, { strict })` in `functions/api/ebay/tokenHelper.js`: fetches `/sell/inventory/v1/inventory_item` once and `/sell/inventory/v1/offer?sku=...` once per SKU (~30 subrequests total), retaining full payloads for `activeListings`, `rawBySku`, and `rawByListingId`.
- `reconcile-inventory.js` (`onRequestPost` and `onRequestEstablishBaseline`) and `sync-all.js` share `fetchCanonicalInventorySnapshots`; `fetchLiveEbayState` now ignores only HTTP 404 and propagates all transient/limit errors loudly.
- Records `_meta` (`fetch_source`, `fetched_at`, `has_inventory`, `has_offer`) in `ebay_sync_snapshots.ebay_snapshot_json` and `sync_reconcile_items.diff_json._fetch_meta` with zero D1 schema change.
- Scheduled pull (`sync-all.js`) and `sync-item.js` advance the snapshot baseline (`advanceBaselineSafe`) strictly after commit for applied fields so Reconcile does not re-flag its own pulls.

### Normalization Aliases (`functions/utils/syncSnapshot.js`)
- `normalizeAuthenticatorForSnapshot`: maps JSA (`James Spence Authentication (JSA)`), Beckett (`Beckett Authentication Services (BAS)`), PSA/DNA (`PSA/DNA Authentication Services`), Fanatics, Steiner, Schwartz, Leaf, TriStar, and COJO.
- `normalizeAspectKeyAlias`: maps `player`/`athlete` -> `player/athlete`, `certificate number`/`cert number`/`cert #` -> `certification number`, `authentication`/`authenticator` -> `autograph authentication` (normalizing `autograph authentication` values).
- `normalizeListingStatusForSnapshot`: maps `listed`/`published`/`active` -> `active`, `ended`/`completed`/`unsold` -> `ended`, `out_of_stock`/`out of stock` -> `out_of_stock`, `unpublished`/`draft` -> `draft`.

### Separate `ebay_title` vs Internal `item_name`
- Added `ebay_title` and `ebay_description` to `CLIENT_SETTABLE_ATTR_KEYS` (`functions/utils/itemTypeSchema.js`) and direct `PUT /api/items/:id` persistence.
- `buildOutpostComparableState` compares linked items strictly against `attributes.ebay_title` (never internal `item_name`), seeded from live eBay title during `POST /api/ebay/reconcile-baseline` when blank (`item_name` untouched).
- Exposed `eBay Title` input with live `X/80` counter in `EditTabDetails.jsx` (relabeling `item_name` as `Internal Item Name`), mapped in `src/utils/itemFormMapper.js`, and hydrated/persisted `customEbayTitle` in `ListingCopyModal.jsx`.

### Count Integrity & Modal/Diff UI Fixes
- Added `getListedCountsBreakdown(db, userId)` returning `listed_total`, `listed_with_ebay_id`, `listed_without_ebay_id`, `excluded_items`, `zero_price_listed`, `push_sku_eligible`, `push_sku_ineligible`, and `data_warnings` across `reconcile-inventory`, `reconcile-runs/latest`, `GET /api/sync/settings`, and `GET /api/items/enriched`.
- Surfaced excluded/unlinked warning badges in `InventoryCommandBar.jsx` (`1 unlinked` tooltip naming `OP-261107-S3G9`), `ReconcileQueueModal.jsx` (`28 compared, 1 excluded: Listed without eBay listing ID` + warning banner), and `SettingsView.jsx` (`Push All SKUs to eBay` live eligible pill + breakdown).
- Portaled `ReconcileQueueModal.jsx` and `SyncDiffModal.jsx` to `document.body` with sticky headers, `scrollTop = 0` on open, `Escape` closing (topmost dialog only), and focus restoration to opener.
- Made unchanged `aspects` (plus `description` and `image_urls`) inside `SyncDiffModal.jsx`'s `Unchanged Fields` expandable to the full `DiffFieldView` table.

## Unified Attention Queue & Attribute-Edit Audit Fix [ACTION ID: ATT-001 / AUDIT-011]

### Prerequisite Attribute-Edit Audit Fix (`PUT /api/items/:id`)
- Extended `diffSnapshotsForAudit` and `buildLocalDiff` in `functions/api/items/[id].js` to include all `CLIENT_SETTABLE_ATTR_KEYS` (`ebay_title`, `ebay_description`, `ebay_aspects`, `weight_oz`, `pkg_*`, etc.) alongside the 44 top-level `auditedFields` without duplicating mirrored columns.
- Attribute-only edits now return a non-null `operation_id`, write a `local_edit` `sync_audit` row with exact before/after values, and appear in `dry_run: true` `changed` / `fields` output.

### Additive Storage (`Migration 0024`, `attention_items` + `detection_runs`)
- `attention_items`: unique `(user_id, fingerprint)`, severity (`critical`, `warning`, `info`), status (`open`, `snoozed`, `dismissed`, `resolved`), `occurrence_count`, `snoozed_until`, `dismissed_reason`, `dismissed_by`, `resolved_at`, `resolution_evidence`.
- `detection_runs`: `run_id`, `user_id`, `trigger` (`nightly`, `manual`, `post_pull`), `rules_evaluated`, `items_opened`, `items_updated`, `items_auto_resolved`, `errors_json`, `subrequest_count`.

### Detection Engine (`functions/utils/attentionEngine.js`)
- Evaluates 30 rules across Critical (pipeline overdue, reconcile conflicts/errors/stale, Sold+Active live, active qty 0, orphan/missing listings, exact duplicates, failed detection run), Warning (listed without eBay IDs, Sold+Active stale local, Listed ended/draft, Available with listing ID, below floor with `dismiss_snapshot` preservation & auto-reopen on price cut/floor raise, zero price, cert unverified >14d, cert/auth mismatch, fuzzy duplicate candidates labeled candidate-only, token expiry, analytics quota >80%, last pull error), and Info (grouped missing weight/dims, grouped missing storage, >90d and >180d aging, mode-switching missing cert on signed and missing `ebay_title`, empty Outpost description vs eBay).
- Reuses single-pass `fetchCanonicalInventorySnapshots(..., { strict: true })` (31 subrequests for full run; 0 extra subrequests in `post_pull` mode reusing `sync-all`'s snapshot). Never degrades to fallback data or auto-fixes data.
- `wakeExpiredSnoozes` atomically wakes expired snoozes via `env.DB.batch()` with `attention_reopened` `sync_audit` rows on both read (`GET /api/attention`) and run.
- Shrinking grouped rules log `attention_member_cleared` with exact cleared members and counts; cleared per-item rules, zeroed groups, and mode-switching rules (`per_item` <-> `grouped`) set `status = 'resolved'` with `resolution_evidence` and `attention_auto_resolved` audit rows.
- `d1_only` runs never auto-resolve canonical-dependent rules (`cert_or_auth_reconcile_mismatch`) when live eBay fetch is skipped.
- Added `'james spence (jsa)'` alias to `normalizeAuthenticatorForSnapshot` in `functions/utils/syncSnapshot.js`.
- Future notification hook stub: `onAttentionRunCompleted` (no-op in v1; in-app queue only).

### API, Cron & UI Integration (`112 -> 117` routes)
- Routes (`functions/api/attention.js`, `auth: 'session'` supporting cookie SSO and `X-Muse-Api-Key`): `GET /api/attention`, `POST /api/attention/run`, `POST /api/attention/:id/dismiss` (mandatory reason >=3 chars for all actors), `POST /api/attention/:id/snooze` (mandatory reason for `muse_api`), `POST /api/attention/:id/reopen`.
- Nightly Worker Cron Trigger (`0 10 * * *`, `0 11 * * *`) runs strictly at 6:00 AM `America/New_York` (`scheduled()` in `src/worker.js`). Scheduled Pull (`ebay_auto_sync`) remains browser-driven in v1.
- UI (`src/components/AttentionView.jsx`, `DashboardView.jsx`, `AppLayout.jsx`, `InventoryCommandBar.jsx`, `InventoryGridRow.jsx`, `SettingsView.jsx`, `EbayConnectBanner.jsx`): top Dashboard summary with plain calm zero state, `/outpost/attention` view with status/severity/rule filters, expandable grouped rows with Bulk Edit deep link, side-by-side fuzzy candidate cards, portaled Dismiss modal (Escape close + focus return), Eastern timestamps with timezone named, live nav badge from shared `InventoryContext.attentionSummary`, and deep links from Inventory/Settings warnings.

## eBay Operations: Offers, Shipping, Returns, Fees & Payouts (Rec #3, Phase 3A) [ACTION ID: OPS-001 / AUDIT-012]

### Scope & Honest API Capabilities
- Implemented **Phase 3A** using the existing 8 granted OAuth scopes (zero reconnect required; `landing/src/gateway/ebayOAuth.js` untouched). **Phase 3B** (`sell.negotiation.readonly`, `sell.payment.dispute`, `sell.fulfillment` write) remains deferred.
- **Buyer Best Offers limitation**: eBay exposes no modern REST API for buyer Best Offers, and Outpost stays zero-Trading-XML (`scripts/lint-outpost.mjs` rule 8 `[zero-trading]` forbidden-token scan across `functions/` and `src/`, promoted from the deleted `tests/ebay-phase2d-zero-trading.test.js` in Tranche 4). Phase 3A provides a local Offer Watchlist (`ebay_offers`) with instant net-profit and floor checks via `computeFeeBreakdown` and Seller Hub deep links.
- **Post-Order API v2 (`Authorization: IAF`)**: Verified **HTTP 200 live** in production, discovering open returns alongside Fulfillment cancellations/refunds and Finances disputes. Fails loudly on 401/403 with honest capability badges.
- **Zero automated eBay writes**: Outpost never accepts/counters/declines offers, buys shipping labels, or issues eBay refunds.

### Backend Architecture & Safeguards
- **Token-exact scopes**: Upgraded `functions/utils/ebayScopes.js` and `functions/api/ebay/oauth-status.js` to exact token matching across all scope flags (`has_sell_fulfillment_read`, `has_sell_fulfillment_write`, `has_sell_finances`, `has_sell_negotiation_read`, `has_sell_payment_dispute`).
- **Additive Migration `0025`**: Added `ebay_orders`, `ebay_order_fulfillments`, `ebay_post_order_cases`, `ebay_payouts`, `ebay_funds_snapshots`, and `ebay_offers` (with partial unique index `idx_ebay_offers_user_source_ext`).
- **Operations engine (`functions/utils/ebayOperations.js`, `functions/api/ebay/operations.js`, `117 -> 129` routes)**:
  - Bounded `POST /api/ebay/operations/pull` (max 6 uncached tracking lookups per pull, 16-subrequest hard cap, observed **12 subrequests** live). Records status/timestamps strictly on `ebay_funds_snapshots` (never touches `outpost_sync_settings.last_ebay_sync_at`).
  - Stages Finances 90d data into `ebay_fee_reconciliations` and idempotently replaces `ebay_reconciliation_fee_lines` inside `env.DB.batch()` without silently overwriting `auction_sales`.
  - Fixed `fee_delta` in `tokenHelper.js` (`reconcileAndSaveEbaySale`) to exclude `shipping_label_cost` (matching `reconcile.js`).
  - Preview-first `fee-reconcile-preview`/`-apply` and `return-reconcile-preview`/`-apply` enforce 15-minute HMAC `preview_token` (400 missing, 409 stale/mismatch), `idempotency_key` replay/conflict handling (`findIdempotentAudit`), `computeSaleMetrics` ROI fraction checks, compensating rollbacks, and `sync_audit` entries.
- **Zero fan-out `GET /api/sales` & `FeeReconciliationPanel.jsx` fix**: Correlated `LIMIT 1` subqueries project the latest tracking/carrier from `ebay_order_fulfillments` (preventing multi-shipment row duplication) alongside full `fr.*` fee breakdown columns so `FeeReconciliationPanel.jsx` hydrates FVF, ad fee, shipping label, processing, and regulatory lines accurately after reload.
- **Attention Queue integration (`30 -> 38` rules)**: Added `order_ship_by_overdue`, `order_ship_by_soon`, `order_shipped_missing_tracking`, `open_return_or_cancel_action`, `refund_not_reflected_in_outpost`, `offer_expiring_soon`, `sale_fee_discrepancy`, and `unmatched_ebay_order` in `attentionEngine.js`. Evaluates purely from D1 (`0` extra subrequests in `d1_only`/`post_pull`; bounded `maxTrackingFetches: 0` refresh in `full`/`nightly`). Guards against false auto-resolve when ops tables are absent or refresh fails.

### UI Components (`/outpost/sales?tab=ledger|shipping|returns|fees|offers`)
- Segmented sub-tab bar in `SalesLogView.jsx` with explicit **`Pull eBay Operations`** action button (zero bare "Sync" labels), Eastern timestamps, subrequest readout, and status banner.
- Modular components in `src/components/operations/`: `ShippingQueueTab.jsx`, `ReturnsCasesTab.jsx`, `FeesPayoutsTab.jsx`, `OffersWatchlistTab.jsx`, `FeeReconcilePreviewModal.jsx`, and `ReturnReconcilePreviewModal.jsx`.
- Compact **Operations Strip** in `DashboardView.jsx` and Rec #3 tab deep links in `AttentionView.jsx`.
- Mobile responsive cards verified at `375px` (`scrollWidth: 375`, `overflow: false`, `0` console errors).

## Pricing Comps & Listing Completeness Scoring (Rec #4) [ACTION ID: REC4-001 / AUDIT-013]

### Confirmed Decisions (D1-D7) & Zero-Scraping Contract
- **D1 (Option A)**: All 4 Outpost `fetchLiveComps` callers (`EditItemModal.jsx`, `EditTabComps.jsx`, `PricingCard.jsx`, `LiveCompsMarginDrawer.jsx`) repointed to native `POST /api/comps/refresh` via response adapter. `landing/` left untouched. Zero HTML scraping (`www.ebay.com/sch` never fetched server-side) and zero Trading XML.
- **D2 (Option A)**: `POST /api/market-alerts/refresh-all` rewired from unbounded gateway loop to bounded native Browse batch (`mode: 'stalest'`, max 10 items, max 25 subrequests).
- **D3-D7**: Thresholds `+25%` and `$5` above market, `-20%` and `$5` below market, `30` days stale, `$25` min price for stale rule, completeness Poor `< 60`; all 4 new Attention rules use severity `info`; latest `5` snapshots retained per item (manual/Muse `market_comps` with `snapshot_id IS NULL` never pruned); reuses `reprice-apply.js` (`dry_run: true` then `dry_run: false`) unchanged; includes both eBay Sold Search and Terapeak Sold Research deep links.

### Pure Modules, Storage & API (`129 -> 134` routes, `39 -> 40` tables)
- **`functions/utils/listingCompleteness.js`**: Deterministic 0-100 rubric across 8 categories (eBay Title 15, Description 10, Category & Specifics 20, Condition 10, Photos 15, Authentication 10 [N/A full credit for uncertified], Shipping Package 10, Pricing 10). Handles `ebay_sync_snapshots.ebay_snapshot_json.image_urls` as both `{ cover, set, ordered }` object and plain array. `storage_location` stays unscored in `ops_checklist`.
- **`functions/utils/pricingComps.js`**: Parses Browse `item_summary/search` payloads, excludes `own_listing`, `for_parts` (`7000`), `invalid_price`, `excluded_keyword` (`reprint`, `facsimile`, `copy`, `replica`, `rp`, `lot of`), `low_relevance`, and IQR outliers (`n >= 5`). Computes linear-interpolated percentiles, confidence, freshness, floor-safe suggested price (`floor_limited` flag when market median sits below break-even floor), and `computeFeeBreakdown` profit comparisons.
- **Migration `0026_item_comp_snapshots.sql`** (additive only, mirrored in `auction-schema.sql`): Adds `item_comp_snapshots` (2 indexes) and nullable `market_comps.snapshot_id` (partial index).
- **`functions/api/comps/pricing.js` & `tokenHelper.js`**: Adds `searchEbayActiveComps` and `probeMarketplaceInsightsCapability` (`AbortSignal.timeout(15000)` via `fetchWithTimeout`). Ephemeral item-less refresh writes 0 D1 rows when `query` is passed without `item_id`. `GET /api/items/completeness` uses correlated `LIMIT 1` subqueries (zero row fan-out). `POST/PUT /api/comps/market` now log `sync_audit` (`comp_logged`, `comp_updated`).

### Attention Integration (`38 -> 42` rules, all D1-only, `+0` subrequests)
- Added `price_above_market` (mode-switching), `price_below_market` (mode-switching, never fires below floor), `comp_snapshot_stale` (grouped, `$25+` Listed), and `listing_specifics_incomplete` (grouped, non-overlapping with Rec #2; only flags `photos < 4` when a multi-photo source `ebay_snapshot` or `outpost_attributes` exists, never `outpost_primary_only`).

### React UI Components
- Relabeled `comps` tab to **`Pricing & Comps`** with `MarketPositionCard.jsx` (benchmark, range, confidence, floor-limited notice, comp validity toggles, Sold/Terapeak deep links, `Review price change`), `CompletenessBreakdownCard.jsx`, and preview-first `ReviewPriceChangeModal.jsx` (backed by existing `reprice-apply.js`).
- Added completeness score pills in `InventoryGridRow.jsx` and mobile `PricingCard.jsx`, `Completeness < 60` / `60 to 74` filters in `InventoryCommandBar.jsx`, `Listing Quality & Pricing` summary strip in `DashboardView.jsx`, and Attention row actions (`Review price change`, `Refresh market comps`, and `open_item_tab` deep link to `comps`).

## Server-Side Scheduled Pull Cron Trigger [ACTION ID: CRON-001]

- **Dedicated 30-minute Worker Cron Trigger**: Added `"*/30 * * * *"` alongside `"0 10 * * *"` and `"0 11 * * *"` in `outpost/wrangler.jsonc` (`3` of `5` free-tier triggers). Separate expressions guarantee independent Cloudflare Worker subrequest budgets so Scheduled Pull (`~30-33` subrequests) and 6:00 AM Eastern nightly Attention detection (`~31` subrequests) never collide in one invocation.
- **Canonical pull reuse (`executeEbayPull`)**: Extracted the core single-pass pull logic from `POST /api/ebay/sync-all` (`outpost/functions/api/ebay/sync-all.js`) into `executeEbayPull(env, userId, options)` returning `{ httpStatus, body }`. `onRequestPost` remains a thin HTTP wrapper; zero pull logic is duplicated. Preserves `AbortSignal.timeout(15000)`, `sync_audit` logging, `advanceBaselineSafe`, conditional `last_ebay_sync_at` stamping on 100% success only (`recordSyncRun`), and `post_pull` Attention auto-resolution of `scheduled_pull_overdue`.
- **SQLite UTC normalization & interval gating (`outpost/src/worker.js`)**: `parseUtcTimestampMs` normalizes space-separated SQLite UTC strings (`"YYYY-MM-DD HH:MM:SS"`) by replacing the space with `'T'` and appending `'Z'`. `isScheduledPullDue` skips `ebay_auto_sync = 0` users and applies a 2-minute early-fire grace buffer. `runScheduledPullCron` executes at most `1` due user per invocation (oldest `last_ebay_sync_at` first) with `actor: 'system_job'`.
- **Cooldown-safe browser polling (`outpost/src/context/InventoryContext.jsx`)**: Open-tab `setInterval` normalizes `last_ebay_sync_at` to UTC and skips calling `POST /api/ebay/sync-all` when the Worker cron already completed a fresh pull, refreshing `getSyncSettings()` instead.

## Photo Verification (Rec #5) [ACTION ID: REC5-001 / AUDIT-014]

### Confirmed Decisions (D1-D5) & Edge Hardening
- **D1**: `POST /api/photos/verify-batch` defaults to `primary_only: true` (max 10 items, hard 25-subrequest ceiling, 5m per-user cooldown unless `force: true`).
- **D2**: `photo_duplicate_across_items` compares primary photo identity only across non-Sold, non-bundle items.
- **D3**: `photo_ebay_parity_drift` suppresses `outpost_primary_only` and `unknown` states (fires only on `cover_mismatch`, `count_mismatch`, or `set_mismatch` with a valid `ebay_sync_snapshots` baseline).
- **D4**: `visual_status` stays strictly decoupled from `auction_items.cert_verified` and `cert_number` (zero silent cross-column writes).
- **D5**: v1 is 100% deterministic + human-in-the-loop (no automatic Gemini Vision hologram OCR calls).
- **SSRF & HTTPS Allowlist**: `validateAllowedPhotoUrl` enforces strict `https:` and matches hostnames against Worker CSP `img-src` suffixes; blocks loopback/private/IP/credentialed/non-allowlisted URLs and redirect escapes with zero fetches.
- **Connection Cleanup & Column Isolation**: `probePhotoUrl` cancels every `HEAD`/`Range GET` response body (`await res.body?.cancel?.()`). `item_photo_verifications` upserts are strictly column-isolated (`photo-verify` never touches visual review columns; `photo-review` never touches health/parity columns). All D1 queries remain static positional `?` bindings (zero `${...}` interpolation).

### Backend, Attention (`42 -> 46` rules) & Completeness Integration
- **Pure module (`functions/utils/photoVerification.js`)** and **API handler (`functions/api/photos/verification.js`, `134 -> 138` routes)**: Adds `GET /api/photos/summary`, `POST /api/items/:id/photo-verify`, `PUT /api/items/:id/photo-review`, and `POST /api/photos/verify-batch`. Logs `photo_health_checked`, `photo_health_batch_checked`, and `photo_review_updated` in `sync_audit`.
- **Legacy Snapshot URL Reconstruction**: `reconstructEbayDisplayUrl()` reconstructs `https://` URLs for validated scheme-less `i.ebayimg.com/00/s/<base64-like-dim>/z/<id>/$_<digits>.<ext>` snapshot tokens (including `=`-padded base64 dimensions, jpg/jpeg/png/webp/gif case-insensitive) alongside existing `ebayimg:/images/g/<id>` EPS tokens, rejecting `..`, whitespace, query/fragment injection, credentials, and non-`i.ebayimg.com` hosts.
- **Additive Migration `0027_photo_verification.sql`** (mirrored in `auction-schema.sql`, `40 -> 41` tables): Adds `item_photo_verifications` with 3 indexes; dormant `auction_item_images` remains untouched.
- **Attention Queue (`attentionEngine.js`, all D1-only, `+0` nightly subrequests)**: Added `photo_url_broken` (warning, mode-switching), `photo_duplicate_across_items` (warning, per-identity group), `photo_ebay_parity_drift` (info, mode-switching), and `photo_hologram_mismatch` (warning, per-item) with `no such table` schema guard.
- **Completeness (`listingCompleteness.js`)**: All 8 category weights and Rec #4 score baselines unchanged; enriches `categories[photos].meta` and unscored `ops_checklist` when cached `photoVerification` is passed.

### React UI Components
- **`src/components/photos/PhotoVerificationPanel.jsx`** (mounted in `EditTabDetails.jsx`): Side-by-side Outpost vs eBay photo strip, per-URL probe badges, `Check Photo Health` button with Eastern timestamps and subrequest readout, memorabilia/hologram checklist, `Observed Cert #` + required mismatch notes, non-destructive guardrail notice, monotonic `fetchRequestIdRef`, and inline alert banners (zero `alert()`).
- **`DashboardView.jsx`**: Compact Photo Verification summary strip with deep links and `Check Batch (Max 10)` button.
- **`InventoryGridRow.jsx`**: Subtle indicator dot on `ItemThumbnailCell` (rose for broken URL, amber for mismatch flagged).
- **`CompletenessBreakdownCard.jsx`**: Unscored `Photo health` and `Visual review` pills in `Ops checklist` footer.
- **`AttentionView.jsx`**: Deep links to item `Details` tab for all 4 photo rules plus `Check Photo Health (Max 10)` button on broken/parity findings.

## Facebook Marketplace Channel Support (Rec #6) [ACTION ID: REC6-001 / AUDIT-015]

### Confirmed Decisions (D1-D5) & API Reality
- **Meta API Feasibility**: No public consumer REST API exists for personal Facebook Marketplace listings (Commerce/Catalog API requires verified Business Shops/Catalogs). Zero HTML scraping, browser automation, Trading XML, or automatic eBay listing endings are used.
- **D1**: Additive `channel_listings` table via Migration `0028_facebook_channel_listings.sql` (mirrored verbatim in `auction-schema.sql`, `41 -> 42` tables) with atomic `env.DB.batch()` dual-write of the legacy summary row to `auction_item_platform_listings` (`Facebook`).
- **D2**: `5%` seller fee (`$0` flat) for Facebook Marketplace (Shipped) alongside `0%` (`$0` flat) for Facebook Marketplace (Local).
- **D3**: `14`-day renewal stale threshold for `fb_listing_stale_needs_renew`.
- **D4**: Bidirectional double-sell protection surfaced via Critical Attention + in-panel banner only (never auto-ends eBay listings).
- **D5**: `FacebookListingPanel.jsx` inside `ListingCopyModal.jsx` is the primary tracker/builder; `PlatformListingsCard.jsx` renders a compact Facebook summary row and shortcut.

### Backend, Attention (`46 -> 50` rules) & Query Integration
- **Pure helpers (`functions/utils/facebookChannel.js` & `src/utils/facebookPricing.js`)**: `computeFacebookChannelFloor`, `evaluateFacebookListingEconomics`, `evaluateDoubleSellFlags`, `isFacebookRenewalStale`, `validateListingUrl`, `validateFacebookChannelInput`, and 3-column `computeFacebookChannelMatrix` (eBay vs. FB Local 0% vs. FB Shipped 5%).
- **API handler (`functions/api/channels/facebook.js`, `138 -> 143` routes)**: `GET /api/channels/facebook/summary`, `GET /api/items/:id/channels/facebook`, `PUT /api/items/:id/channels/facebook`, `POST /api/items/:id/channels/facebook/renew`, and `DELETE /api/items/:id/channels/facebook`. All mutations use static positional `?` bindings, `env.DB.batch()`, compensating rollback on mirror JSON sync failure, and `sync_audit` logging (`facebook_channel_updated`, `facebook_channel_renewed`, `facebook_channel_removed`).
- **Attention Queue (`attentionEngine.js`, all D1-only, `+0` nightly subrequests)**: Added `cross_list_double_sell_fb_active` (critical), `cross_list_double_sell_ebay_active` (critical, strictly suppressed when `sold_outpost_active_ebay` fires on the same item), `fb_listing_price_below_floor` (warning), and `fb_listing_stale_needs_renew` (info, grouped), all wrapped in a `no such table` try/catch guard.
- **Query extensions**: `enriched.js` adds `?channel=` filter (`ebay_only`, `fb_only`, `cross_listed`, `fb_active`, `fb_needs_delist`, `not_listed`) and safely attaches `fb_*` metadata without row fan-out or modifying `listed_with_ebay_id`. `dashboard.js` adds `channels_summary` and `channel_sales_rollup`. `sales/index.js` adds `?channel_group=ebay|facebook|other`.

### React UI Components
- **`FacebookListingPanel.jsx` & `ListingCopyModal.jsx`**: D1-backed Facebook status tracker (`draft`, `active`, `pending_pickup`, `needs_delist`, `sold`, `ended`), optional post URL, estimated shipping label, Eastern `posted_at`/`last_renewed_at`, `Mark Renewed` button, Critical double-sell alert banners, and 3-column eBay vs. FB Local (0%) vs. FB Shipped (5%) matrix.
- **`PlatformListingsCard.jsx`**: Compact Facebook Marketplace summary strip with `Manage in FB Builder` shortcut.
- **`InventoryCommandBar.jsx` & `InventoryGridRow.jsx`**: Channel filter dropdown and compact status dot indicator on Inventory row copy buttons.
- **`DashboardView.jsx`**: `eBay Active`, `FB Active`, `Cross-Listed`, `FB Due Renew` strip plus grouped `channel_sales_rollup` chips.
- **`SalesLogView.jsx`**: Quick channel group filter chips (`All`, `eBay`, `Facebook`) alongside exact per-sale platform dropdown.
- **`AttentionView.jsx`**: External `Open FB Post` and `Review eBay Listing` deep links on Facebook double-sell rules.

## Auto-Record Exact Paid eBay Orders (Option A) [ACTION ID: SYNC-006 / PULL-001]

- **Scope (`outpost/functions/api/ebay/sync-all.js`, `executeEbayPull`)**: Restores automatic sale recording strictly for unambiguous, exact-match (`ebay_listing_id`, `sku`, or `ebay_inventory_sku`, `isExactMatch !== false`), `PAID`, non-canceled (`cancelState === 'NONE_REQUESTED'`), positive-price (`lineItemCost > 0`), full-quantity (`matchedLine.quantity >= item.quantity`) eBay orders with no existing `auction_sales` row and no duplicate item conflict.
- **Subrequest cap & fallback**: Caps auto-recorded sales at `MAX_AUTO_SALE_RECORDS_PER_PULL = 5` per pull invocation (excess deferred with `auto_record_deferred_budget`). Fetches order Finances via `fetchEbayOrderFinances()` (`AbortSignal.timeout(15000)`); if Finances is unavailable (403/429/timeout), falls back cleanly to Fulfillment gross/shipping with `fee_reconciled = false` for later Rec #3 reconciliation.
- **Post-sale updates & safety**: Calls `reconcileAndSaveEbaySale()`, then runs an atomic `env.DB.batch()` to set `listing_status = 'Sold'`, `quantity = 0`, and `is_read = 1` on unread `PENDING_SALE_MATCH` alerts. Backfills `ebay_orders.sale_id` in an isolated `try/catch` (ignoring `no such table` for legacy schemas without Migration `0025`). Appends a `sync_audit` record (`SYNC_OPERATIONS.SALE_CREATE`). Post-pull Attention detection runs afterward to auto-resolve `"Listed in Outpost, Absent on eBay"` and trigger Rec #6 double-sell alerts if active on Facebook.
- **Parked cases preserved**: Fuzzy matches, unpaid/pending/canceled orders, zero/negative prices, partial multi-quantity orders, duplicate conflicts, and `Unsold`-without-order listings (`ebay_ended_conflict`) remain parked as `PENDING_SALE_MATCH`. Never auto-marks `Listed` items `Unsold`.

## Attention Card Item Identity Enrichment [ACTION ID: ATT-002 / UI-013]


### Backend Detection & Queue Hydration (`functions/utils/attentionEngine.js`)
- Added `normalizeImageUrl`, `resolvePrimaryImageUrl`, `shortItemName`, and `formatItemTitlePrefix` helpers to attach human-readable item identity and HTTPS primary thumbnail URLs without extra D1 queries or subrequests.
- **`sale_fee_discrepancy` (both variants: fee/label drift and unreconciled)**:
  - Enriches `evidence` with `sku`, `item_name`, `ebay_listing_id`, `gross_sale_price`, `platform`, `buyer_handle`, `sale_date`, `ebay_order_id`, `sale_id`, and `image_url`.
  - Unreconciled title leads with SKU and short item name (`<SKU> <Short Name>: eBay sale unreconciled since <sale_date>, estimated fees only`); drift title includes SKU and short item name and never falls back to a raw `sale_id` UUID when `ebay_order_id` is absent.
  - Fingerprint (`sale:sale_fee_discrepancy:<sale_id>`) is unchanged so existing open, snoozed, and dismissed rows update in place without duplicating or losing occurrence counts.
- **`unmatched_ebay_order`**:
  - Enriches `evidence` with `title_snapshot`, `ebay_listing_id`, `order_created_at`, `gross_item_amount`, `buyer_handle`, and linked item `image_url`/`item_name` when present.
  - Title leads with short `title_snapshot` and dollar amount (`<Short Title>: Paid eBay order <oid> ($<amt>) has no linked Outpost sale`). Fingerprint unchanged.
- **`open_return_or_cancel_action`**:
  - Enriches `evidence` with `sku`, `item_name`, `buyer_handle`, and `image_url`, and prefixes the title with SKU and short item name when linked.
- **`getAttentionQueue`**:
  - Extends item metadata select to include `image_url` and `attributes`, attaching top-level `image_url` on every hydrated attention row.

### Attention Card UI (`src/components/AttentionView.jsx`)
- Added `AttentionItemThumbnail` (32x32 rounded thumbnail with `<Package />` fallback on missing/failed images).
- Renders a subtitle line under the card title showing thumbnail, SKU, and item name for every attention item with an `item_id` (regardless of rule).
- Reordered the evidence grid to display human fields first (`title_snapshot`, `item_name`, `sku`, amounts, `buyer_handle`, `platform`, dates), contextual fields in the middle, and raw IDs (`ebay_listing_id`, `ebay_order_id`, `sale_id`, `case_id`, etc.) last; hides `image_url` from the text grid; formats currency keys with `fmtCurrency`; raises visible entries limit from 10 to 14.
- Grouped info rules (`aging_listed_*`, `missing_package_weight_dims`, `missing_storage_location`, `comp_snapshot_stale`, `listing_specifics_incomplete`) now show a compact preview of affected item SKUs/names when collapsed (first 5 plus `+N more`) alongside the full expandable table.

## Non-Inventory Seller Hub Browse Fallback, Preview-First Migration, and Channel Hardening

- **Read-only Browse API legacy active-check (`functions/api/ebay/tokenHelper.js`, `sync-all.js`, `attentionEngine.js`)**: When `fetchCanonicalInventorySnapshots()` does not find a `Listed` item in Sell Inventory API offers, it checks items with a numeric `ebay_listing_id` and NULL/empty `ebay_offer_id` via `GET /buy/browse/v1/item/get_item_by_legacy_id` (`AbortSignal.timeout(15000)`, capped at `MAX_BROWSE_LEGACY_FALLBACK_PER_PULL = 5` per pull and a `42` subrequest ceiling, resolving `resolveEbayPublicReadToken` first and cancelling non-200 response bodies). Confirmed live Seller Hub listings populate `source: 'browse_legacy_fallback'` (`status: 'Active'`) so Pull and Attention do not raise false `outpost_listed_missing_on_ebay` Critical `NOT_FOUND` alerts.
- **`listed_without_ebay_id` severity refinement (`functions/utils/attentionEngine.js`)**: Downgrades `listed_without_ebay_id` to `info` (`migrate_eligible: true`, `browse_verified`) when a numeric `ebay_listing_id` is present and only `ebay_offer_id` is missing, while keeping `warning` for truly unlinked items.
- **Explicit preview-first "Migrate to Inventory API" (`POST /api/items/:id/ebay/migrate`, `EditTabFinancials.jsx`, `AttentionView.jsx`)**: Never auto-called during Scheduled Pull or Attention detection. Preview mode returns live Browse status, warnings, and a 15-minute HMAC `preview_token` with zero mutations. Execute mode calls `bulkMigrateListings` for 1 listing at a time with defensive `offerId`/`sku` extraction and `getInventoryOffersBySku` fallback, commits `ebay_offer_id`, `ebay_inventory_sku`, and `sync_audit` (`intent`/`outcome`) atomically via `env.DB.batch()`, leaves D1 unmutated on eBay failure, and triggers `d1_only` Attention refresh.
- **Enriched `?channel=` validation (`functions/api/items/enriched.js`)**: Normalizes `.trim().toLowerCase()` and returns HTTP `400` listing valid channel values when `?channel=` is unrecognized, while keeping empty/omitted and `all` unfiltered.

## API Versioning (/api/v1/*) & Webhooks Hardening (Rec #7) [ACTION ID: REC7-001]

- **API Versioning (`src/worker.js`, `functions/api/version.js`)**: `normalizeApiPath(pathname)` resolves `/api/v1/*`, `/outpost/api/v1/*`, and `/auction/api/v1/*` against the single 146-route table with zero duplication while preserving `/api/*` and `/outpost/api/*` (SPA, MUSE `X-Muse-Api-Key`, VScout `/api/import/amazon`) as backward-compatible aliases. Emits `X-Outpost-Api-Version: 1`, `X-Outpost-Api-Alias: legacy` on unversioned paths, and merges `Access-Control-Expose-Headers`. Unsupported versions (`/api/v2/*`) return `404 UNSUPPORTED_API_VERSION`. Public `GET /api/version` (`/api/v1/version`) exposes version metadata.
- **Dual-Mode Webhook Signature Verification (`functions/utils/ebayWebhookCrypto.js`, `functions/api/ebay/webhook.js`)**: Supports both eBay Commerce Notification asymmetric signatures (`X-EBAY-SIGNATURE` Base64 JSON `{ alg, kid, signature, digest }` verified via `GET /commerce/notification/v1/public_key/{kid}` with `AbortSignal.timeout(15000)`, non-200 `res.body?.cancel?.()`, L1 Map + L2 `RATE_LIMIT_KV` 24h cache, and ASN.1 DER-to-P1363 normalization) and HMAC-SHA256 fallback (`EBAY_WEBHOOK_SECRET` / `EBAY_NOTIFICATION_SECRET`).
- **Replay Protection, Anti-Poisoning & Option A Guards**: Enforces 15-minute max age / 5-minute future skew on event timestamps (`401 WEBHOOK_REPLAY_REJECTED`), uses synthetic `rej:<uuid>` delivery IDs on rejected receipts so forged requests cannot poison `UNIQUE(provider, delivery_id)`, deduplicates verified deliveries via `notificationId` or `sha256:<payload_sha256>`, enforces Option A guards (`cancelStatus`, ambiguous duplicate listing, partial multi-qty) on `ORDER_PAYMENT_STATUS`, and keeps all other Commerce Notification topics strictly audit-only (`logged_only`).
- **Read-Only Status & UI (`functions/api/ebay/webhook-status.js`, `src/components/WebhookStatusCard.jsx`, `SettingsView.jsx`)**: `GET /api/v1/webhooks/status` returns redacted configuration readiness, 7-day counts, and recent deliveries (with `no such table` fallback to `ebay_webhook_events`), surfaced in `SettingsView` Integrations tab.

## Muse API Parity, eBay Relist, Sync All + 30m Cron & Attention Fixes

- **Full Read/Write Item & Sale Parity (`functions/api/items/index.js`, `functions/api/items/[id].js`, `functions/api/sales/index.js`, `functions/api/sales/[id].js`, `functions/utils/sales.js`)**:
  - `POST /api/v1/items`: Creates standalone or invoice-linked items with supplied SKU or auto-generated `OP-YYMMDD-XXXX` SKU, auto-creating a manual intake `auction_invoices` record when `invoice_id` is omitted, plus `sync_audit` (`item_create`).
  - `POST /api/v1/items/:id/duplicate`: Clones an item for multi-unit inventory with a fresh SKU and cleared eBay/sold state (`sync_audit` `item_duplicate`).
  - `PUT /api/v1/items/:id`: Accepts top-level `source`, `date_acquired`, `asin`, `notes`, and all `CLIENT_SETTABLE_ATTR_KEYS`, writing `sync_audit` rows with non-null `operation_id` and before/after payloads for attribute edits.
  - `POST /api/v1/sales` & `PUT /api/v1/sales/:id`: `POST` merges omitted fields from existing `auction_sales` rows on upsert instead of wiping `buyer_shipping_paid`, `actual_shipping_cost`, or `promoted_listing_fee` to `0`. `PUT` supports all writable sale fields including `ebay_order_id`, `ebay_order_id_legacy`, `ebay_order_id_source`, and `fee_reconciled_at`.
  - **Strict No-Silent-Ignore & Destructive Guards**: Write endpoints (`POST`/`PUT` items & sales, `POST /v1/items/:id/duplicate`, `POST /v1/items/:id/ebay/relist`) validate top-level keys via `assertAllowedKeys()` and return HTTP `400` naming any unknown/disallowed field. `DELETE /v1/items/:id` and `DELETE /v1/sales/:id` support `dry_run: true` preview tokens and require `confirm: true` or a valid `preview_token`.
- **eBay Inventory API Relist (`POST /api/v1/items/:id/ebay/relist`, `EditTabFinancials.jsx`)**:
  - Preview mode inspects both `InventoryItem.availability.shipToLocationAvailability.quantity` and `Offer.availableQuantity`, plans an automatic `0 -> 1` quantity bump if either is `0`, warns and includes `listingPolicies.shippingCostOverrides` in `diff` (`will_strip_shipping_cost_overrides: true`) if overrides are present, and mints a 15-minute HMAC `preview_token`.
  - Execute mode enforces `idempotency_key` before eBay calls, bumps quantity/price and proactively strips `listingPolicies.shippingCostOverrides` via `updateOffer` when present, calls `publishOffer()` (100% REST), preserves SKU and `ebay_offer_id` continuity, retries `publishOffer` once after stripping `shippingCostOverrides` and normalizing missing account policy IDs if eBay returns errorId `25006`, records `listingPolicies.shippingCostOverrides` / `listingPolicies.normalized` / `publish_retry_25006` in `sync_audit`, updates `ebay_listing_id`, advances `ebay_sync_snapshots`, and triggers `d1_only` Attention refresh. If `publishOffer` succeeds but the D1 batch fails, returns `new_ebay_listing_id` in the 500 error payload.
  - `EditTabFinancials.jsx` adds a **Relist on eBay** button and inline preview confirmation card for ended/unsold items.
- **Sync All Pipeline & 30-Minute Cron (`POST /api/v1/sync/all`, `src/worker.js`, `DashboardView.jsx`, `SettingsView.jsx`)**:
  - `executeSyncAllPipeline` orchestrates (1) Listing Pull, (2) Operations Pull, (3) Reconcile, and (4) Full Attention Detection in order while sharing one canonical eBay fetch (`< 50` subrequests).
  - The 30-minute Worker cron (`*/30 * * * *`) runs `executeSyncAllPipeline` server-side for at most 1 due user per tick.
  - Per-pipeline freshness timestamps (`last_listing_pull_at`, `last_operations_pull_at`, `last_reconcile_at`, `last_attention_run_at`, `last_sync_all_at`) are persisted in `outpost_sync_settings` (`Migration 0030`) without Operations Pull ever overwriting `last_ebay_sync_at`, and displayed on `DashboardView.jsx` alongside the **Sync All** button and server-side cron copy.
- **Attention Rule Fixes & Operations Pagination (`attentionEngine.js`, `syncSnapshot.js`, `ebayOperations.js`)**:
  - `sale_fee_discrepancy` clears linked sales that have `ebay_order_id` and `platform_fees_amt > 0` when no mismatch row exists in `ebay_fee_reconciliations` (regardless of `ebay_order_id_source` or lookback age).
  - `normalizeAuthenticatorForSnapshot` normalizes PSA/DNA, JSA, Beckett/BAS, Schwartz, and COJO aliases across both live and `d1_only` checks.
  - Bundle children (`bundle_parent_id IS NOT NULL`) are exempted from `listed_without_ebay_id` and `missing_ebay_title`.
  - `GET /api/v1/ebay/operations/orders` and `GET /api/v1/ebay/operations/cases` support SQL-level `status`, `type`, `q`, `from`, `to`, `page`, `limit`, and `offset` pagination. When `GET /api/v1/ebay/operations/orders` receives a `from` date earlier than the oldest cached order in D1 (or `?refresh=true` / `?backfill=true`), it runs a bounded historical Fulfillment API backfill (`creationdate:[<from>T00:00:00.000Z..<toOrNow>]`, max `6` pages / up to `600` orders per call, `AbortSignal.timeout(15000)`) via shared `buildOrderAndCaseUpserts` without overwriting `last_ebay_sync_at`, returning `backfill_ran` and `backfilled_count` alongside pagination metadata. `POST /api/ebay/operations/pull` also accepts explicit `from`/`to` dates and `since_days` up to `730`.
- **Route-Table-Driven v1 API Reference & Header Verification (`scripts/generate-v1-api-reference.mjs`, `docs/v1-api-reference.md`)**:
  - Generates `outpost/docs/v1-api-reference.md` directly from `ROUTE_MANIFEST` (`150` routes) + `V1_ROUTE_CATALOG`, and `src/worker.js` emits `X-Outpost-Api-Version: 1` (and `X-Outpost-Api-Alias: legacy` on unversioned paths) across all API responses including `OPTIONS` and errors.

## Attention Plain-English Copy & Direct Unmatched eBay Order Fix Workflow [ACTION ID: ATT-003 / UI-014]

Eliminated raw database jargon across Attention Queue cards, hid internal routing metadata (`TAB: shipping`) from the details grid, and added a direct one-click **"Fix: Record / Link Sale"** modal workflow on `unmatched_ebay_order` cards.

### Plain-English Attention Copy & Details Cleanup
- **`unmatched_ebay_order` (`functions/utils/attentionEngine.js`, `src/utils/attentionHelpers.js`, `src/components/AttentionView.jsx`)**:
  - Adds a plain-English `summary` ("eBay shows this order was paid, but no matching sale is recorded in your Outpost Sales Log yet.") rendered directly below the card title.
  - Replaces raw DB `clears_when` text ("Order is linked to an auction_sales record.") with "Clears automatically once this order is linked to a sale in your Sales Log." and suppresses duplicate "Clears when:" prefixes in `AttentionView.jsx`.
  - Includes `buyer_shipping_amount` in `evidence` when non-zero; hides internal routing keys (`tab`, `summary`) from the user-facing Evidence Key-Value Grid via `EVIDENCE_SKIP_KEYS`; applies friendly field labels (`Item`, `Item Price`, `Buyer Shipping`, `Buyer`, `Order Date`, `eBay Listing ID`, `eBay Order ID`).
- **Rule-Wide Jargon Audit (`functions/utils/attentionEngine.js`)**:
  - Humanized raw SQL table/column identifiers (`listing_status`, `ebay_listing_id`, `ebay_offer_id`, `cert_verified`, `cert_number`, `current_list_price`, `weight_oz`, `pkg_length_in`, `storage_location`, `attributes.ebay_title`, `attributes.ebay_description`) across all Attention `clears_when`, `title`, and `safeguard` strings while preserving all structured `evidence` keys and fingerprints.

### Direct "Fix: Record / Link Sale" Modal (`src/components/attention/FixUnmatchedOrderModal.jsx`)
- Adds a primary **"Fix: Record / Link Sale"** button on open `unmatched_ebay_order` cards (keeping **Open Shipping** secondary and also accessible inside the modal).
- Pre-fills order snapshot metadata (`ebay_order_id`, `ebay_listing_id`, `title_snapshot`, `gross_item_amount`, `buyer_shipping_amount`, `buyer_handle`, Eastern `order_created_at`) and auto-selects the smartest default tab via `selectDefaultUnmatchedOrderTab`:
  1. **Record Sale for Existing Item** (default when a non-Sold inventory item matches `ebay_listing_id`, `item_id`, or `sku`): searchable Available/Listed picker calling `POST /outpost/api/v1/sales` with `ebay_order_id_source: "manual"`.
  2. **Create Item + Record Sale** (default when no matching inventory item or unlinked sale exists): pre-fills title and optional `ebay_listing_id` (auto-unchecked if already owned by a sold item on a multi-quantity listing), accepts purchase cost (default `$0.00`), source/vendor, and notes, calls `POST /outpost/api/v1/items` (`createItem`, retry-safe via `createdItemId`) then `POST /outpost/api/v1/sales`.
  3. **Link to Existing Sale** (default when an unlinked sale closely matches price and date): searchable Sales Log picker calling `PUT /outpost/api/v1/sales/:id` with `{ ebay_order_id, ebay_order_id_source: "manual" }`.
- **Backend Order Link Sync (`functions/api/sales/index.js`, `functions/api/sales/[id].js`, `functions/utils/attentionEngine.js`)**:
  - `POST /api/sales` and `PUT /api/sales/:id` sync `ebay_orders.sale_id` and `ebay_orders.item_id` (clearing the prior order link if `ebay_order_id` changes on `PUT`, isolated with `no such table` safety).
  - `evaluateAttentionRules` also cross-checks `salesByEbayOrderId` against `auction_sales`.
  - Saving from any modal tab triggers `POST /outpost/api/v1/attention/run` (`mode: "d1_only"`, 0 external subrequests), reloads the Attention Queue and `InventoryContext`, and displays a non-blocking emerald confirmation banner.

## Reconciled Fee Preservation & Targeted/Historical eBay Finances Reconciliation [ACTION ID: FIN-003 / OPS-002]

- **Reconciled Fee Preservation (`functions/api/sales/[id].js`, `functions/utils/sales.js`)**:
  - `PUT /api/v1/sales/:id` preserves existing reconciled `platform_fees_amt`, `promoted_listing_fee`, `actual_shipping_cost`, and `fee_reconciled_at` when an already-reconciled sale is edited (e.g. updating `gross_sale_price`) without explicitly passing `platform_fees_amt`, `platform_fee_pct`, `platform_flat_fee`, or `fee_reconciled_at: null`.
  - `normalizeSaleInput` derives `net_proceeds`, `net_profit`, and `roi_pct` using explicit `platform_fees_amt` when `net_proceeds` is omitted, rather than silently subtracting the percentage-formula estimate. Explicit `platform_fees_amt` overrides and `fee_reconciled_at: null` clearing continue to work as requested.
- **Targeted `orderId` & Historical Date-Range Finances Reconciliation (`functions/utils/ebayOperations.js`, `functions/api/ebay/operations.js`)**:
  - `POST /api/v1/ebay/operations/pull` accepts optional `sale_ids`, `from`, `to`, and `since_days` (up to `730`). When `sale_ids` is passed without `from`, it runs a targeted fast path querying `GET /sell/finances/v1/transaction?filter=orderId:{ebay_order_id}` (with legacy order ID fallback, `AbortSignal.timeout(15000)`, capped at `MAX_TARGETED_FINANCES_FETCHES = 15`), staging `ebay_fee_reconciliations` and idempotent `ebay_reconciliation_fee_lines` without touching `auction_sales` or `last_ebay_sync_at`.
  - Historical `from`/`to` pulls use `fetchFinancesTransactionsByDateRange` (explicit `transactionDate:[from..to]`, max `4` pages, `AbortSignal.timeout(15000)`) plus bounded fallback `orderId` lookups (`MAX_TARGETED_FINANCES_FALLBACK = 6`, within `OPS_PULL_SUBREQUEST_HARD_CAP = 16`) for older linked unreconciled sales outside the range window.
  - `POST /api/v1/ebay/operations/fee-reconcile-preview` accepts optional `sale_ids`, `refresh_finances`, `from`, and `to`, automatically fetching targeted Finances `orderId` data when requested sales lack staged `ebay_fee_reconciliations` rows (or when `refresh_finances: true` / `from` is provided). Existing preview-token verification, `sync_audit` logging (`pull_ebay_fees`), and `last_ebay_sync_at` isolation remain strictly enforced.






## Item Metadata Persistence, Attention Alignment & Fee Preview/Window Guards [ACTION ID: META-001 / FIN-004]

- **Top-Level eBay Metadata Persistence & Readback (`functions/api/items/[id].js`, `functions/api/items/index.js`)**:
  - `PUT /api/v1/items/:id` and `POST /api/v1/items` persist and validate top-level `category_id`, `category_path`, `ebay_aspects` (plain object or null; HTTP 400 on invalid type), `ebay_aspects_required` (string array or null; HTTP 400 on invalid type), `ebay_aspects_schema_v`, `shipping_policy`, `return_policy`, `channel_meta`, `condition_descriptors`, and `condition_descriptor_required_ids` into canonical `auction_items.attributes` JSON alongside `ebay_title` and `ebay_description`.
  - `GET /api/v1/items/:id` and `GET /api/v1/items` both unpack and return top-level `ebay_title`, `ebay_description`, `ebay_aspects`, `category_id`, `category_path`, `ebay_aspects_required`, and `ebay_aspects_schema_v` (preserving `null` when unset).
- **Attention & Completeness Alignment (`functions/utils/attentionEngine.js`, `functions/utils/listingCompleteness.js`)**:
  - `computeListingCompleteness` reads `attrs.<field> || item?.<field>` for `ebay_title`, `ebay_description`, `category_id`, `ebay_aspects`, and `ebay_aspects_required` so populated metadata clears `listing_specifics_incomplete`.
  - `OUTPOST_DESCRIPTION_EMPTY_EBAY_PRESENT` evaluates in both `mode === 'full'` (live canonical eBay state) and `mode === 'd1_only'` when persisted `ebay_sync_snapshots` rows exist (0 subrequests). When `syncSnapshots` is empty during a `d1_only` run, a safe fallback prune clears only items whose `ebay_description` is now verifiably non-empty (auditing `attention_member_cleared` / `attention_auto_resolved`) without falsely resolving still-empty items.
- **Untargeted Fee Preview Zeroing Guard & Partial-Window Overwrite Guard (`functions/utils/ebayOperations.js`, `functions/api/sync/all.js`)**:
  - `isZeroTransactionOrEmptyRecon(row)` detects staged `ebay_fee_reconciliations` rows with `finances_api_raw.transaction_count === 0` or all-zero staged fee/label columns against already-reconciled or fee-bearing sales.
  - `isSaleFeeDrifted`, `getOperationsSummary`, `getOperationsPayoutsAndFees`, and `loadFeeReconcileCandidatesWithMeta` skip zero-transaction/empty staged rows so untargeted previews never propose `$0` overwrites. `previewFeeReconciliation` returns `skipped_zero_transaction_sales` for observability.
  - Default rolling-window `pullEbayOperations` (never explicit targeted `sale_ids` / `refresh_finances` or explicit historical `from`/`to` pulls) skips overwriting `ebay_fee_reconciliations` for any already-reconciled sale (`fee_reconciled_at` set) when either (a) `sale_date < financesWindowStartYmd`, or (b) the incoming rolling-window transaction sum has `final_value_fee === 0` while recorded `platform_fees_amt > 0` (catches boundary-day `SALE` aging or pagination truncation where a later ad/label fee remains in-window). Skipped orders are counted in `pillar_status.finances_transactions.skipped_partial_window` and detailed in `pillar_status.finances_transactions.skipped_partial_window_orders`. `POST /api/v1/sync/all` surfaces `steps.operations_pull.skipped_partial_window`, `steps.operations_pull.skipped_partial_window_orders`, and `steps.operations_pull.pillar_status` (and audits the count). `outpost_sync_settings.last_ebay_sync_at` is never modified.
- **Listing Specifics Diagnostics & Evidence (`functions/utils/listingCompleteness.js`, `functions/utils/attentionEngine.js`)**:
  - `computeListingCompleteness` avoids emitting `missing_required_aspects` when `category_id` is unset but `ebay_aspects` is non-empty, clarifies `required_aspects_unknown` copy when specifics are populated without a loaded category required list, and attaches `missing_descriptors` to `missing_condition_descriptors` deductions.
  - Added `getNonOverlappingSpecificsDetails(completeness)` (reused by `getNonOverlappingSpecificsIssues`); `listing_specifics_incomplete` Attention `evidence.items[]` now includes `has_category_id`, `filled_aspects`, `required_aspects_total`, `required_aspects_known`, `missing_fields`, `missing_required_aspects`, `missing_condition_descriptors`, and `missing_details` alongside `missing_codes`.

## Compact Attention Queue Cards, Item Thumbnails & eBay SKU Hyperlinks [ACTION ID: ATT-005 / UI-015]

- **Snapshot-Aware Evidence Enrichment (`functions/utils/attentionEngine.js`)**:
  - Exported `resolvePrimaryImageUrl(item, snapshotJson)` with fallback to `ebay_sync_snapshots.ebay_snapshot_json.image_urls` (`cover`, `ordered[0]`, `set[0]`, or array index `0`), reconstructing `ebayimg:/images/g/<ID>` identity tokens via `reconstructEbayDisplayUrl`.
  - Populated `image_url` and nullable `ebay_listing_id` across all grouped `evidence.items[]` rules (`missing_package_weight_dims`, `missing_storage_location`, `aging_listed_180d`, `aging_listed_90d`, `comp_snapshot_stale`, `listing_specifics_incomplete`, `missing_cert_on_signed`, `missing_ebay_title`, `outpost_description_empty_ebay_present`, `price_above_market`, `price_below_market`, `photo_url_broken`, `photo_ebay_parity_drift`, `photo_duplicate_across_items`, `fb_listing_stale_needs_renew`, and exact duplicates), single-item rules, and `duplicate_fuzzy_candidate` pair entries.
  - Added read-only in-memory backfill in `getAttentionQueue` (with `no such table` safety around `ebay_sync_snapshots`) so existing stored alerts render thumbnails and SKU links immediately prior to the next detection run. Zero D1 writes on GET, zero rule ID/fingerprint changes.
- **Helpers & Redundant-Key Filtering (`src/utils/attentionHelpers.js`)**:
  - Added `count` and `threshold_days` to `EVIDENCE_SKIP_KEYS`, and added optional `{ skipHeaderDuplicates: true }` on `formatEvidenceEntries` to omit `sku` and `item_name` when already displayed in single-item card headers (backwards-compatible with single-arg calls).
  - Exported `getEbayItemUrl(ebayListingId)` validating `/^\d{8,15}$/` and returning `https://www.ebay.com/itm/<id>` or `null`.
- **Compact Card Layout (`src/components/AttentionView.jsx`)**:
  - Reduced vertical padding/gaps across the queue list (`space-y-2`), cards (`p-2.5 sm:p-3 rounded-xl space-y-1.5`), action buttons (`px-2 py-1 rounded-md`), and expanded table cells (`py-1.5 px-2.5`).
  - Consolidated severity badge, rule pill, `Seen Nx`, and muted `First` / `Last` timestamps into one meta line; added `min-w-[220px]` on the left header column so narrow mobile viewports (`375px`) wrap action buttons below cleanly without crushing headings.
  - Replaced the tall boxed evidence grid with compact inline key-value chips (omitting empty evidence panels completely).
  - Combined `Clears when` and the `Show/Hide N affected item(s)` toggle into a single-row footer bar.
  - Rendered lazy-loaded thumbnails with `<Package />` fallback (`w-10 h-10` on single-item card headers, `w-8 h-8` next to item titles in expanded affected-item rows and fuzzy pair cards) and `AttentionSkuLink` amber external links (`target="_blank" rel="noopener noreferrer"` with subtle external-link icon, plain amber text when `ebay_listing_id` is absent/invalid). All existing action buttons preserved.

## Attention Market Comps Refresh Feedback & Queue Re-Run [ACTION ID: ATT-006 / REC4-002]

- **Orchestrated Refresh Flow (`src/utils/attentionHelpers.js`, `src/components/AttentionView.jsx`)**:
  - Clicking **Refresh market comps** on the `comp_snapshot_stale` tile runs `runCompRefreshFlow`: calls `POST /api/v1/comps/refresh-batch` (`mode: 'stalest'`), triggers `POST /api/v1/attention/run` (`mode: 'd1_only'`) whenever any items refreshed or returned cached, reloads the Attention Queue via `loadQueue()`, and extracts the updated remaining stale count from the `comp_snapshot_stale` group (`extractStaleCompsCount`).
  - Button switches to disabled `"Refreshing comps..."` with spinner while in flight. Non-blocking feedback renders both inline inside the `comp_snapshot_stale` tile (`compRefreshFeedback`) and in the top banner/error slot (zero `alert()` calls), reporting refreshed, cached, failed, `skipped_budget`, remaining count (or cleared message), and any `d1_only` Attention refresh warning.
- **API v1 Client Paths & Cooldown Guard (`src/utils/auctionApi.js`, `functions/api/comps/pricing.js`)**:
  - Updated `refreshBatchComps` and `runAttentionDetection` to use `/api/v1/comps/refresh-batch` and `/api/v1/attention/run`.
  - Updated `runBoundedCompRefreshBatch` to apply the 5-minute `lastBatchRefreshByUser` cooldown strictly when `refreshed > 0` (preventing token errors or 100%-failed batches from locking out retries), include `success: true` on HTTP 200 payloads, and avoid redundant D1 `ebay_oauth_tokens` lookups inside the batch loop when `ownUsername` is explicitly `null`.

## EditTabFinancials TDZ Initialization Fix [ACTION ID: MODAL-004]

- **Root Cause**: In `src/components/edit/EditTabFinancials.jsx`, `const isRelistEligible = !isSold && ...` was evaluated at line 125 before `const isSold = form.status === 'Sold' || item?.status === 'Sold';` at line 205, throwing a Temporal Dead Zone `ReferenceError: Cannot access 'isSold' before initialization` (minified to `Cannot access 'I' before initialization` in the shared modal chunk) when clicking an item title to open `EditItemModal`.
- **Fix & Guard**: Relocated `isRelistEligible` immediately below `const isSold` and `const isEbaySynced` so all derived listing-state flags initialize in dependency order. Added `tests/edit-item-modal-tdz.test.js` to assert declaration ordering, zero em dashes, and clean React 19 SSR rendering of both `EditItemModal` and `EditTabFinancials` across `Available`, `Listed`, `Unsold`/`Ended`, and `Sold` item states.

## Reconcile Convergence & Push Diff Parity Fix [ACTION ID: SYNC-013 / UI-016]

- **Root Causes**:
  - `compareThreeWay` in `functions/utils/syncSnapshot.js` checked `oHash === eHash` (convergence) only when both sides moved (`oMoved && eMoved`). One-sided metadata backfills into Outpost (e.g. `OP-261116-PG6L`, listing `#336944967567`: `ebay_description`, `category_id`, `ebay_aspects`) matched live eBay byte-for-byte after normalization yet stayed flagged `push_available` (90/90 flagged fields in the latest production run had `outpost_hash === ebay_hash`).
  - `ReconcileQueueModal.jsx` opened `SyncDiffModal` with `direction="push"` and no `pushPatch`; `buildPushPreview` in `functions/utils/syncPreview.js` only computed diffs for explicitly passed `patch` keys, causing `CHANGED FIELDS (0)` and a dead `Push 0 fields to eBay` button even for genuine diffs.
  - `onRequestDismissFields` in `functions/api/ebay/reconcile-inventory.js` returned early without clearing stale `sync_reconcile_items` rows when `targetFields.length === 0`.
- **Fixes**:
  - `functions/utils/syncSnapshot.js`: `compareThreeWay` checks `oHash === eHash` whenever either side moved (`oMoved || eMoved`), resolving converged fields to `no_changes` (`converged: true`).
  - `functions/utils/syncPreview.js`: When `patch` is empty (`isImplicitCompare`), `buildPushPreview` compares non-empty Outpost state against live eBay using `normalizeSnapshotFieldValue` / `getHashPayloadForField` (matching Reconcile normalization for HTML/whitespace, aspect aliases/casing/ordering, `category_id`, price cents, integer quantity, and EPS photo IDs) and returns `proposed_patch` so `SyncDiffModal` pushes the exact hashed payload. Explicit `patch` behavior and push-protected default-unchecked semantics are preserved.
  - `functions/api/ebay/reconcile-inventory.js`: When `onRequestDismissFields` finds 0 remaining changed fields on a supplied `run_id`, it marks the stale row `outcome = 'no_changes'`, `apply_status = 'no_changes'` and calls `recalcRunCounts`.
  - `src/components/sync/SyncDiffModal.jsx` & `src/components/sync/ReconcileQueueModal.jsx`: When `changedFields.length === 0`, replaces the dead `Push 0 fields to eBay` button with an actionable `Already in sync - Mark synced` button (when `reconcileRunId` is present) that clears the stale row and refreshes the queue, or an `Already in sync (0 changes)` badge otherwise. When `changedFields.length > 0`, passes `preview.proposed_patch` (or a patch built from checked fields if the selection changed) to `applyEbaySync`.

## Preview Token Canonicalization & Parity Fix (Description & Aspects Push) [ACTION ID: SYNC-014]

- **Field Alias Canonicalization (`functions/utils/syncModel.js`, `functions/utils/syncSnapshot.js`, `functions/utils/syncPreview.js`)**:
  - Added `SYNC_FIELD_ALIASES`, `canonicalizeSyncFieldName`, and `canonicalizeSelectedFields` mapping `ebay_description` -> `description`, `ebay_aspects` -> `aspects`, `ebay_title` -> `title`, and `price` -> `current_list_price`.
  - Applied consistently across `getFieldOwnership`, `getFieldLabel`, `createPreviewToken`, `verifyPreviewToken`, `normalizeSnapshotFieldValue`, `buildAdvanceBaselineStatement`, `isValidSnapshotField`, `sync-preview.js`, `sync-apply.js`, and `revise-item.js`.
- **Canonical Push Payload Hashing Parity (`functions/utils/syncPreview.js`, `functions/api/ebay/sync-preview.js`, `functions/api/ebay/sync-apply.js`, `functions/api/ebay/revise-item.js`)**:
  - Added shared `extractPushPatchFromBody`, `resolveCanonicalPushPatch`, `normalizeAspectsMapForHash`, and `normalizePatchForHash` helpers.
  - `sync-apply.js` now loads the Outpost item before computing `payloadHash` (still before any external eBay call or idempotency check) and resolves missing patch fields from `outpostState` when pushing item-record fields without an explicit `patch`, matching `buildPushPreview`.
  - Aspect keys and value arrays are sorted deterministically and prices normalized to 2-decimal precision in both `normalizePatchForHash` and `computeSideHashes`, eliminating spurious 409 mismatches from key/value ordering drift while keeping HTML description text exact.
  - `buildPushPreview` binds `tokenSelectedFields` to the canonical requested `selected_fields` so requesting multiple fields when one already matches eBay still applies cleanly.
- **Non-Leaking Mismatch Diagnostics (`functions/utils/syncModel.js`, `sync-apply.js`, `revise-item.js`, `sync-undo.js`)**:
  - `verifyPreviewToken` checks `selected_fields` before `payload_hash`, validates `direction`, and returns a structured `mismatch_component` (`user_id`, `item_id`, `actor`, `operation`, `direction`, `selected_fields`, `proposed_payload`, `outpost_snapshot`, or `ebay_snapshot`) on HTTP 409 responses while keeping `STALE_PREVIEW` for snapshot drift and never echoing or leaking the submitted `preview_token`.

## Reconcile -> Push -> Convergence Fix [ACTION ID: SYNC-015]

- **Root Causes Fixed**:
  1. Applying a push or pull updated `apply_status = 'applied'` on `sync_reconcile_items` without removing applied fields from `field_summary_json`, updating `outcome`, or recalculating `sync_reconcile_runs` counts; direct `sync-apply` calls never superseded the latest queue row.
  2. `executePushWrite` persisted `current_list_price`, `quantity`, and `ebay_aspects` in D1, but omitted `attributes.ebay_title`, `attributes.ebay_description`, and `attributes.image_urls` / `auction_items.image_url` on explicit patches.
  3. Post-push baseline advance ignored `readBackInventory` / `readBackOffer`, derived aspect fields (`authenticator`, `cert_number`), and `no_changes` pushes against stale baselines.
  4. `buildOutpostComparableState` let empty `attributes.image_urls = []` shadow `item.image_url`, creating a phantom `image_urls` diff that implicit push preview could not push.
  5. `buildEbayComparableState` fell back to `fallbackListing.condition` (`'Active'` -> `'NEW'`) even when `liveInventory` was present without a `condition` field, and `normalizeAuthenticatorForSnapshot` lacked `'cojo sport collectables'` / collectibles variants.
- **Changes**:
  - `functions/utils/syncSnapshot.js`: expanded `COJO` aliases in `normalizeAuthenticatorForSnapshot`; added per-side `advanceOutpost` / `advanceEbay` support in `buildAdvanceBaselineStatement`.
  - `functions/utils/syncPreview.js`: fixed empty `attrs.image_urls` shadowing `item.image_url`; fixed `liveInventory`-scoped `condition` fallback; advanced converged `no_changes` push baselines; tracked `readBackInvOk` / `readBackOfferOk`; consolidated D1 attribute writes (`ebay_title`, `ebay_description`, `ebay_aspects`, `image_urls`, `image_url`, preserving `revise-item` compatibility when `ebay_title`/`ebay_description` are absent); advanced post-push baseline from `postOutpostState` and read-back eBay state including derived `authenticator`/`cert_number`.
  - `functions/api/ebay/reconcile-inventory.js`: exported `supersedeReconcileItemAfterApply` using static `?` bindings to clear applied fields from `field_summary_json`, recompute `outcome` / `apply_status`, and recalculate `sync_reconcile_runs` counts; wired `onRequestUpdateItemStatus` to it.
  - `functions/api/ebay/sync-apply.js`: advances converged `no_changes` pull baselines and invokes `supersedeReconcileItemAfterApply` on pull (`no_changes` / `applied`) and push completion.
  - `src/components/sync/ReconcileQueueModal.jsx`: forwards `applied_fields` and surfaces `res.message` banner on apply.

## MUSE Audit Tranche 1 Fixes (#1, #2, #3, #4, #9) [ACTION ID: AUDIT-T1]

### Defect #1: Reconcile Determinism & Condition Synonym Normalization
- Expanded `EXACT_LABEL_BY_TEXT` and `resolveEbayConditionId` in `functions/utils/ebayConditionPolicy.js` to map `New with tags` / `Brand New` / `NWT` / `NIB` / `Factory Sealed` -> `1000` (`NEW`), `New without tags` / `New without box` / `New other (see details)` / `NWOT` / `Open box` -> `1500` (`NEW_OTHER`), `New with defects` -> `1750` (`NEW_WITH_DEFECTS`), `Refurbished` variants -> `2500` (`REFURBISHED`), and `Pre-owned` / `Used` -> `3000` (`USED_GOOD`).
- Exported `normalizeConditionForSnapshot`, `valuesEqualNormalized`, and `PUSH_SUPPORTED_SNAPSHOT_FIELDS` in `functions/utils/syncSnapshot.js` so `buildPullPreview`, `buildPushPreview`, and `sync-apply` match Reconcile normalization identically.
- Added bounded 429/503 retries (up to 2 retries, `AbortSignal.timeout(15000)`) in `ebayRestGetJson` and deterministic SKU + offer sorting in `fetchCanonicalInventorySnapshots` (`functions/api/ebay/tokenHelper.js`).
- In `functions/api/ebay/reconcile-inventory.js`: passed `legacyFallbackCandidates: items, userId`, added `, id ASC` tie-breaker, excluded canceled and already-recorded orders from `orderByListingId`, recorded `orders_fetch_error` in `summary_json`, persisted `_dismissed_fields` hash maps on dismiss (zero schema change), rerouted non-pushable fields out of `push_fields`, and promoted undismissed normalized live diffs (`image_urls` / `current_list_price` / `quantity`) by pushability (`push_available` vs `pull_available`).

### Defect #2: Push/Pull Diff Header Accuracy
- Extended `buildConfirmSummary` and added client-safe `buildDynamicSyncHeaderSummary` in `functions/utils/syncModel.js`.
- Updated `buildPushPreview` (`no_changes: changedFields.length === 0`) and `buildPullPreview` in `functions/utils/syncPreview.js` to expose `changed_count` and `selected_count`.
- Updated `src/components/sync/SyncDiffModal.jsx` to render `buildDynamicSyncHeaderSummary` live on every checkbox toggle (including `Photos`), never displaying "No fields will change" when fields differ or are selected.

### Defect #3: Comp Outlier Rejection & Floor / Negative-Margin Apply Guard
- Exported `filterCompOutliers` (covering `n >= 2`, including `n = 3` leave-one-out rejection of `$8,585.85` alongside `$25` and `$71.99`) and `evaluateApplyPriceGuard` in `functions/utils/pricingComps.js`.
- Wired outlier trimming into `parseBrowseSummaryItems`, `computeManualAvg` (`functions/utils/auction.js`), `computeCompsSummary` (`src/utils/ebayEnrichment.js`), `EditTabComps.jsx`, `EditItemModal.jsx`, and `PricingCard.jsx`.
- Hard-blocked below-floor and negative-margin applies in `POST /api/comps` (HTTP `400` `PRICE_BELOW_FLOOR_OR_NEGATIVE_MARGIN`) and disabled Apply controls with explicit warnings across `EditTabComps.jsx`, `EditItemModal.jsx`, `PricingCard.jsx`, `LiveCompsMarginDrawer.jsx`, `MarketPositionCard.jsx`, and `ReviewPriceChangeModal.jsx`.

### Defect #4: Attention Critical Stale Reconcile Run Link
- Extended `GET /api/ebay/reconcile-runs/latest` to accept optional `?run_id=rec_...` (format validated, HTTP `400`/`404`) returning `is_historical_run`, `latest_run_id`, and `superseded_by` without adding new routes (`150` routes unchanged).
- Added zero-subrequest `d1_only` Attention refresh after `executeReconcileInventory`.
- Hydrated `superseded_info` read-only in `getAttentionQueue` (`functions/utils/attentionEngine.js`) and wired `AttentionView.jsx` + `ReconcileQueueModal.jsx` to open the exact cited run ID with conflict row highlight and a "Switch to Latest Run" banner.

### Defect #9: Finance Bridge, VScout Copy, Poll Interval Bounds & Webhook Flood
- Disabled `Push to Finance Bridge` and switched badge to amber `Bridge Not Configured` in `FinanceSyncModal.jsx` when `bridge_status !== 'connected'`; `POST /api/sync/finance` now returns HTTP `503` `BRIDGE_NOT_CONFIGURED`.
- Removed plaintext VScout unlock password from `SettingsView.jsx` pairing copy.
- Enforced Poll Interval bounds `5-600` (`MIN_SYNC_INTERVAL_M` / `MAX_SYNC_INTERVAL_M`) in `SettingsView.jsx` and `PUT /api/sync/settings` (HTTP `400` on invalid values like `5000`), switched `outpost_sync_settings` writes to differential `ON CONFLICT DO UPDATE` (preserving Migration 0030 freshness columns), and clamped legacy out-of-range intervals on `GET /api/sync/settings`.
- Added structured JSON logging and 15m/60m `MARKETPLACE_ACCOUNT_DELETION` flood detection (`>= 10 / 15m` or `>= 20 / 60m`) in `functions/api/ebay/webhook.js`, `functions/api/ebay/webhook-status.js`, `src/components/WebhookStatusCard.jsx`, and Attention rule #51 (`webhook_account_deletion_flood`, D1-only, `+0` subrequests).

### MUSE Stage 1 HOLD Closure (#1b Condition Parity & #3b Upper-Bound Outlier / Stale-Target Guard)
- **#1b Queue-vs-Diff Condition Parity (`functions/api/ebay/reconcile-inventory.js`, `functions/utils/syncPreview.js`, `functions/utils/syncModel.js`)**:
  - Imported `PULL_ALLOWED_DIRECT_FIELDS` from `functions/utils/syncPreview.js` into `reconcile-inventory.js` and filtered both existing `fieldSummary.pull_fields` and rerouted non-pushable fields through `PULL_ALLOWED_DIRECT_FIELDS.has(f) && previewChangedSet.has(f)` so queue `Pull: <fields>` matches `buildPullPreview` (`valuesEqualNormalized`) strictly. When `pull_fields` becomes empty, `outcome` falls back to `push_available` or `no_changes` (preventing phantom `Pull: condition` when `liveInventory.condition` is null or equal after normalization).
  - Fixed singular grammar in `buildConfirmSummary` and `buildDynamicSyncHeaderSummary` (`"1 field differs"` vs `"N fields differ"`).
- **#3b Anchor-Aware Outlier & Stale-Target Apply Guards + Visible Median (`functions/utils/pricingComps.js`, `functions/api/comps/pricing.js`, `functions/api/comps/index.js`, `src/utils/ebayEnrichment.js`, `EditTabComps.jsx`, `EditItemModal.jsx`, `PricingCard.jsx`, `LiveCompsMarginDrawer.jsx`, `GlobalActivityPanel.jsx`, `EditTabHistory.jsx`)**:
  - Added optional `anchorPrice` upper-bound exclusion (`> 5x anchorPrice`) to `filterCompOutliers` and `parseBrowseSummaryItems` (including `n >= 1` when `anchorPrice` is supplied; anchor-mismatched comps are never restored by the relative-outlier safety fallback). Wired `anchorPrice: item?.current_list_price` into both `parseBrowseSummaryItems` calls in `functions/api/comps/pricing.js`.
  - Extended `evaluateApplyPriceGuard` with `aboveListAnchor` (`> 3x current_list_price`) and `aboveSoldAnchor` (`> 2.5x` filtered `soldAvg`/`median`), returning `outlierBlocked: true` and `code: 'PRICE_OUTLIER_GUARD'` with explicit warning copy.
  - Wired filtered `soldAvg`/`median` into `POST /api/comps` (`apply_to_item: true` returns HTTP `400` with `code: guard.code` without mutating `auction_items`), `EditTabComps.jsx`, `EditItemModal.jsx`, `PricingCard.jsx`, and `LiveCompsMarginDrawer.jsx`.
  - Rendered filtered `Sold Median` alongside `Sold Average` in `EditTabComps.jsx` and `PricingCard.jsx`.
  - Updated `PULL_EBAY_COMPS` `sync_audit` writes in `functions/api/comps/pricing.js` to `result: 'no_changes'` with `irreversible_reason: 'Comps fetched (preview): ...'`, and mapped `pull_ebay_comps` non-failure rows in `GlobalActivityPanel.jsx` and `EditTabHistory.jsx` to badge label `'Comps fetched (preview)'`.

## MUSE Audit Tranche 2 Fixes (#5, #6, #7, #8, #10, #13, #14) [ACTION ID: AUDIT-T2]

### Defect #5: Price, Landed Cost & Floor Field Consistency
- Consolidated canonical pricing metrics (`bundle_landed_cost`, `computedBreakEvenFloor`, `hasManualFloorOverride`, `buyerTotalPrice`) and exported `formatOfferDropdownLabel` in `src/utils/pricingMetrics.js`.
- Fixed `attentionEngine.js` so `Priced at` titles display true list price (`row.price`) instead of `row.item_landed`, and added `buyer_total_price` and `landed_cost` to `baseEvidence` and `src/utils/attentionHelpers.js`.
- Wired `getItemFloorMetrics` consistently across `InventoryGridRow.jsx`, `EditItemModal.jsx` (passing canonical `livePricing` to `EditTabFinancials.jsx`), `MarketPositionCard.jsx` (`Your Landed` and Floor), and `OffersWatchlistTab.jsx` (excluding tied bundle children and separating List Price from Floor Price).

### Defect #6: Performance Pre-Listing Traffic
- Exported `resolveListingStartYMD` in `functions/api/ebay/analytics.js`, selected `created_at`, zero-filled pre-listing dates, and distributed range totals strictly across `activeDates`.
- Added `listing_start_date`, `daily_is_estimated`, `daily_breakdown_source`, and `pre_listing_only` metadata and surfaced explicit estimated/empty-state labels in `EditTabPerformance.jsx`.

### Defect #7: Shipping & Orders State Errors and Raw Enums
- Added pure shared helper `src/utils/orderFormatting.js` for order status presentation (`getOrderStatusPresentation`), human-readable shipping service/fulfillment/cancel/carrier labels, and case type/status/source labels.
- Updated `functions/utils/ebayOperations.js` to suppress `hours_until_ship_by` and `is_overdue` for cancelled, cancel-pending, and fulfilled orders, attach formatted labels, align `evaluateOfferFloor` with `floor_price`/`min_sell_price`, and handle `CANCELLED` spelling in `getOperationsSummary`.
- Updated `ShippingQueueTab.jsx` and `ReturnsCasesTab.jsx` to hide invalid deadlines, show `Shipped:` dates on fulfilled orders, and render human-readable labels.

### Defect #8: Dashboard Alerts and KPIs
- Exported `isActionableMarketAlert` in `functions/api/market-alerts.js` (SQL + JS guard) and added matching defensive `isVisibleMarketAlert` filter in `MarketAlertsPanel.jsx` to suppress `PENDING_SALE_MATCH`, 0% change, and `$0.00` alerts.
- Exported `canonicalizeDashboardAuthenticator`, `aggregateDashboardAuthenticators`, `aggregateDashboardAttributionAuth`, and `normalizeDashboardCategories` in `functions/api/dashboard.js`, expanded `normalizeAuthenticatorForSnapshot` in `functions/utils/syncSnapshot.js` with `coa`/`certified` aliases, and aligned aging summary counts (`locked_aged_count`, `review_count`, `unlocked_review_count`, `total_listed_aged`).
- Updated `DashboardView.jsx` with explicit freshness labels (`Last updated:`, `Last run:`, `Last Sync All:`), aging reconciliation subtitle, blank `$0.00` category filtering, and `Sold ` date prefix on recent sales.

### Defect #10: Tax Ledger Math Presentation
- Added pure shared helper `src/utils/taxLedgerMath.js` for canonical row footing (`Gross + Shipping Collected - COGS - Fees - Ship Cost = Net Gain`) and missing COGS detection.
- Updated `functions/api/reports/tax.js` to attach `total_fees`, `computed_net_gain`, `missing_cogs`, and `missingCogsCount` to `itemizedSummary`.
- Updated `TaxReportModal.jsx` with `Ship Collected` column, `Ship Cost` header, `<tfoot>` totals row, `Missing COGS` badge and warning banner, and CSV `COGS Status` column.

### Defect #13: Float Leakage in Numeric Inputs
- Added `formatCurrencyInput`, `formatDecimalInput`, and `sanitizeNumericInputDisplay` in `src/utils/formulaPreview.js` and updated `src/utils/itemFormMapper.js` to format all currency/rate/dimension fields to clean decimals on load and save.
- Wired rounding/blur formatting across `EditItemModal.jsx`, `EditTabFinancials.jsx`, `EditTabDetails.jsx`, `EditTabComps.jsx`, `EditTabVineScout.jsx`, `DynamicItemFields.jsx`, `PricingCard.jsx`, `functions/api/comps/index.js`, and `functions/api/items/[id].js`.

### Defect #14: Broken Snapshot Photos, Duplicate Comps & Auto-Fetch Preview Median
- Added pure shared helper `src/utils/imageFallback.js` and wired multi-URL fallback with `naturalWidth === 0` detection into `PhotoVerificationPanel.jsx`, `EditTabDetails.jsx`, and `EditTabComps.jsx`.
- Exported `dedupeCompEntries`, `dedupeCompValues`, and `formatAutoFetchCompsBanner` in `functions/utils/pricingComps.js`; kept `dedupe: false` by default in `filterCompOutliers` so distinct listings at identical prices are preserved.
- Deduplicated structured listings by identity (`ebay_item_id` or `normalizedTitle::round2(price)`) in `parseBrowseSummaryItems` and `src/utils/ebayEnrichment.js`, avoided repeated indices via `pickThreeDistinctSlots`, passed `{ dedupe: true }` only for legacy 3-slot manual/saved comp averages (`computeManualAvg` in `functions/utils/auction.js` and legacy `comp_1/2/3` UI slots), and displayed both fetched Avg and fetched Median in the Auto-Fetch banner across `EditItemModal.jsx` and `PricingCard.jsx`.

### MUSE Stage 2 HOLD Closure (#5b, #7b, #14b)
- **#5b Attention "Priced at" Title Read-Time Hydration (`functions/utils/attentionEngine.js`)**: Exported `resolveCanonicalMarketListPrice` and `hydrateMarketPricingTitle`, added `current_list_price` to the `auction_items` read query in `getAttentionQueue`, and hydrated legacy open `price_above_market` / `price_below_market` rows in memory (zero D1 writes on GET) so `"Priced at $..."` always displays canonical List Price instead of stale buyer-total or landed cost. Confirmed all 5 `UPDATE attention_items` paths overwrite `title` and `evidence_json` on conflict and no generation branch interpolates `item_landed`.
- **#7b Returns Compound & Reason Enum Formatting (`src/utils/orderFormatting.js`, `src/components/operations/ReturnsCasesTab.jsx`)**: Extended `orderFormatting.js` with `CASE_STATUS_LABELS`, `CASE_REASON_LABELS`, `CAPABILITY_STATUS_LABELS`, `formatCaseReasonLabel`, `formatCaseBadgeLabel`, `formatCapabilityStatusLabel`, and compound colon-delimited + generic `UPPER_SNAKE_CASE` fallback (preserving plain prose). Removed forced CSS `uppercase` from the `ReturnsCasesTab.jsx` case badge, wired badge/reason/capability labels through the formatters, and rendered formatted `Reason:` when both `item_name` and `reason` exist.
- **#14b Duplicate Comp Transparency (`functions/utils/pricingComps.js`, `src/components/edit/EditTabComps.jsx`, `src/components/inventory/PricingCard.jsx`)**: Exposed `duplicateValues` alongside `duplicateCount` from `filterCompOutliers(..., { dedupe: true })` (keeping `dedupe: false` default) and rendered inline `"Duplicate excluded from avg: ..."` / `"Duplicate excluded from active avg: ..."` notices in both `EditTabComps.jsx` and `PricingCard.jsx`.

## MUSE Audit Tranche 3 Fixes (#11, #12, #15) [ACTION ID: AUDIT-T3]

### Defect #11: Horizontal Overflow on Inventory Toolbar & Sales Ledger
- Updated `src/components/inventory/InventoryCommandBar.jsx` right action group to `flex flex-wrap items-center gap-1.5 min-w-0 max-w-full justify-start sm:justify-end ml-auto` (removing non-wrapping `flex-shrink-0`) so `Reprice Engine`, `+ Invoice`, and `Refresh` wrap cleanly without clipping at `1920x922`, `1280x800`, and `375x812`.
- Tightened `DEFAULT_SALES_COLUMNS` in `src/utils/userSettings.js` from `1180px` default sum to `956px` (`minWidth` sum `856px`), updated matching `<td>` `minWidth` values and toolbar wrapping in `src/components/SalesLogView.jsx`, and constrained the table wrapper with `max-w-full` / `min-w-0` inside `overflow-x-auto`.

### Defect #12: Inventory Search Empty State & Filtered vs All Inventory Totals
- Added `hasActiveFilters` and `handleResetFilters` in `src/components/InventoryHubView.jsx` covering search and all active filters (`statusFilter`, `categoryFilter`, `listingFormatFilter`, `prepStatusFilter`, `sourceTypeFilter`, `dataHealthFilter`, `channelFilter`).
- Added working `"Reset Filters"` buttons to empty states in both `src/components/inventory/InventoryDataGrid.jsx` and `src/components/inventory/PricingCardGrid.jsx`.
- Separated `Filtered` vs `All Inventory` COGS, Value, and ROI calculations in `InventoryHubView.jsx` and labeled totals explicitly in `InventoryCommandBar.jsx` (rendering `$0.00` cleanly when filtered to 0 items, with `All Inventory` tooltip) and `InventoryMetricsStrip.jsx`.

### Defect #15: Copy Spacing, Remaining Raw Enums, Accessibility & Contrast
- Fixed singular/plural spacing across `DashboardView.jsx`, `InventoryMetricsStrip.jsx`, `InventoryDataGrid.jsx`, and `PricingCardGrid.jsx` (`item`/`items`, `category`/`categories`, `entity`/`entities`, `sale`/`sales`).
- Updated `src/components/operations/ReturnReconcilePreviewModal.jsx` line 96 to format `case_type`/`case_status` via `formatCaseBadgeLabel` from `src/utils/orderFormatting.js`.
- Added descriptive `aria-label` (and `title`) attributes to icon-only toolbar and row buttons in `InventoryCommandBar.jsx`, `InventoryHubView.jsx`, `InventoryGridRow.jsx`, `SalesLogView.jsx`, and `DashboardView.jsx`.
- Upgraded dark-mode muted micro-labels from `text-slate-500`/`text-slate-600` and low-opacity tint text (`text-*-500/70`) to readable `text-slate-400`/`text-slate-300` and `text-*-300` across all touched views.

## Static Lint Promotion [ACTION ID: LINT-002]
- Promoted 5 zero-dependency static checks into `scripts/lint-outpost.mjs` (exported helpers verified by `tests/lint-outpost.test.js`):
  1. Repo-wide literal U+2014 scan across all `.js`, `.jsx`, `.mjs`, and `.md` files under `src/`, `functions/`, `scripts/`, and `docs/` (excluding `node_modules/`, `dist/`, `.wrangler/`, `.git/`, allowing escaped `\u2014`).
  2. D1 `INSERT OR REPLACE INTO outpost_sync_settings` guard in `functions/` requiring differential `ON CONFLICT DO UPDATE`.
  3. Plaintext secret/credential copy guard in `src/` catching `password Outpost` and hardcoded `Bearer ` / `MUSE_API_KEY` literals (plus `password Outpost` in `functions/`).
  4. Attention title guard in `functions/utils/attentionEngine.js` failing if `"Priced at"` interpolates `item_landed`.
  5. JSX missing-space copy guard in `src/**/*.jsx` catching `}items` / `}item` without an intervening space.
- Escaped 8 literal U+2014 regex characters to `\u2014` in `src/utils/spreadsheetParser.js` and replaced the prose em dash in `docs/plan-dedicated-outpost-d1.md` line 183 with a hyphen.
- Removed promoted static clauses from `docs/agent-failures.md`, retaining unpromoted runtime/behavioral entries.

## Webhook Account Deletion Flood Calibration [ACTION ID: WHK-FLOOD-001]
- Raised `WEBHOOK_DELETION_FLOOD_THRESHOLD_15M` from `10` to `60` and `WEBHOOK_DELETION_FLOOD_THRESHOLD_60M` from `20` to `200` in `functions/utils/constants.js` to accommodate normal global eBay `MARKETPLACE_ACCOUNT_DELETION` volume (~44 to 113 unique verified events/hour).
- Updated `functions/utils/attentionEngine.js` to interpolate `WEBHOOK_DELETION_FLOOD_THRESHOLD_15M` and `WEBHOOK_DELETION_FLOOD_THRESHOLD_60M` dynamically into the `WEBHOOK_ACCOUNT_DELETION_FLOOD` `clears_when` text (eliminating hardcoded `10` / `20`).
- Added `AND verification_status = 'verified'` to both `webhook_events` flood queries (`functions/utils/attentionEngine.js` and `functions/api/ebay/webhook.js`) so rejected replay/unverified rows cannot inflate verified volume counts.
- Updated `functions/api/ebay/webhook.js` to skip the inline flood warning query when `isDuplicate === true`.
- Expanded `tests/audit-tranche-1-regressions.test.js` to cover the `60`/`200` thresholds, dynamic `clears_when` interpolation, normal global volume quietness (`28/15m`, `113/60m`), `verified`-only filtering, and duplicate skip behavior.

## Optional Shipping Package and Storage Bin Settings [ACTION ID: SET-OPT-001]
- Added two per-user boolean toggles (`INTEGER NOT NULL DEFAULT 1`) to `outpost_sync_settings` via additive Migration `0031_optional_package_storage_settings.sql` (`track_shipping_package`, `track_storage_location`), synced to `auction-schema.sql`.
- Extended `GET/PUT /api/sync/settings` (and `/api/v1/sync/settings`) to read/write both toggles using differential `INSERT ... ON CONFLICT(user_id) DO UPDATE` preserving all existing sync/freshness columns, with graceful fallback on minimal mock schemas lacking Migration `0031`.
- When either toggle changes value on `PUT /api/sync/settings`, triggers a non-fatal `d1_only` Attention detection pass (`trigger: 'manual'`) so open/snoozed grouped alerts auto-resolve immediately when disabled and reopen immediately when re-enabled.
- Extended `computeListingCompleteness` (`functions/utils/listingCompleteness.js`), `GET /api/comps/snapshots`, and `GET /api/items/completeness` (`functions/api/comps/pricing.js`):
  - When `track_shipping_package = 0`, omits the 10-point `shipping_package` category and its deductions (`missing_weight_oz`, `missing_package_dims`, `shipping_estimate_low`), and re-normalizes scores over the remaining 90 active points to 0-100 (`Math.round((rawEarned / rawMax) * 100)`).
  - Adds `max_raw_points`, `settings`, and `ops_checklist.storage_location_enabled` to completeness payloads (all additive, default ON for parity).
- Updated `functions/utils/attentionEngine.js` to keep `MISSING_PACKAGE_WEIGHT_DIMS` and `MISSING_STORAGE_LOCATION` in `evaluatedRules` unconditionally while gating row collection on the toggles, guaranteeing automatic resolution without deleting or mutating underlying item package or storage fields.
- Added the **"Item Readiness & Ops Checks"** card to `src/components/SettingsView.jsx` (`View & Categories` tab), refreshing completeness and Attention summaries on save.
- Updated `src/components/comps/CompletenessBreakdownCard.jsx` to hide `"Ops checklist (unscored): storage missing/set"` when `storage_location_enabled === false` and added a subtle tooltip when scores are normalized from 90 active points.
- Updated `functions/utils/v1RouteCatalog.js` and regenerated `docs/v1-api-reference.md` (150 routes).

## Dedicated Readiness & Fixes Tab, Guided Inline Fixes & Non-Numbered COA (COJO) Scoring [ACTION ID: RDY-001 / AUTH-004]
- **Dedicated `Readiness & Fixes` Tab (`src/components/edit/EditTabReadiness.jsx`, `src/components/edit/EditTabNav.jsx`, `src/components/EditItemModal.jsx`)**:
  - Added `readiness` tab at index 2 (after `Item Details`, before `Pricing & Comps`) with `ClipboardCheck` icon and live numeric deduction count badge (`red` if score < 60, `amber` if >= 60, emerald dot at 0 deductions, hidden on `Sold` items).
  - Moved `CompletenessBreakdownCard` out of `EditTabComps.jsx` into `EditTabReadiness.jsx`, removed the 6-item truncation so all deductions are shown, enabled `Fix ->` buttons on every deduction, and added `"From Attention"` highlight sorting for deep-linked deduction codes.
  - Lifted `getItemCompSnapshots(item.id, 5)` state into `EditItemModal.jsx` so switching between `Readiness & Fixes` and `Pricing & Comps` performs zero duplicate snapshot fetches.
- **Attention Deep-Linking (`src/utils/attentionHelpers.js`, `src/components/AttentionView.jsx`, `src/components/InventoryHubView.jsx`)**:
  - Added `resolveAttentionOpenTarget(rule, rowOrItem)` routing listing/completeness rules (`listing_specifics_incomplete`, `missing_ebay_title`, `outpost_description_empty_ebay_present`, `missing_package_weight_dims`, `missing_storage_location`, `missing_cert_on_signed`, `cert_unverified_aged`) directly to `readiness` with highlighted deductions; photo and auth reconcile rules to `details` with guided fix anchors; pricing comps/aging rules to `comps`; floor/zero-price rules to `financial`.
  - Wired single-item `Open Item`, grouped row `Open`, and fuzzy duplicate pair `Open Item` buttons through `resolveAttentionOpenTarget`. Added off-page item hydration in `InventoryHubView.jsx` via `getItem(item_id)` when the target item is not on the current page.
- **Guided Inline Fixes (`src/utils/completenessFixMap.js`, `src/components/edit/GuidedFixBanner.jsx`, `EditTabDetails.jsx`, `EditTabFinancials.jsx`, `DynamicItemFields.jsx`)**:
  - Created pure ESM `completenessFixMap.js` mapping 100% of completeness deductions and direct-fix Attention rules to `{ tab, anchorId, title, instructions, actionType }`.
  - Clicking `Fix ->` switches to the mapped tab, scrolls smoothly to `[data-fix-anchor="<id>"]`, focuses `[data-fix-focus="true"]` inputs, applies an amber highlight ring, and renders a dismissible `GuidedFixBanner` with instructions, quick actions, and a **Back to Readiness** button.
  - Added compact eBay Category & Required Specifics block in `EditTabDetails.jsx` with 1-click **Load Required Specifics** calling `fetchEbayTaxonomyAspects(categoryId)` and persisting `ebay_aspects_required` via `updateItem`, then refreshing completeness.
- **0-Required-Specifics Edge Case Fix (`functions/utils/listingCompleteness.js`, `src/components/edit/EditTabDetails.jsx`, `tests/readiness-tab-guided-fixes-cojo.test.js`) [ACTION ID: RDY-002]**:
  - Distinguished explicitly loaded empty `ebay_aspects_required: []` from unloaded `null` / `undefined` / missing keys using `parseOptionalJsonArray`: loaded `[]` with `category_id` awards full 10/10 required-specifics credit with zero `required_aspects_unknown` deduction and emits `meta.required_aspects_loaded: true` (reflected in `getNonOverlappingSpecificsDetails.required_aspects_known`). Unloaded `null` / `undefined` still emits `required_aspects_unknown` (`-5` pts).
  - Fixed `EditTabDetails.jsx` `handleLoadRequiredSpecifics` payload to wrap `{ attributes: { ebay_aspects_required: reqNames } }` so `PUT /api/items/:id` persists empty `[]` cleanly into `auction_items.attributes` (previously top-level `ebay_aspects_required` was silently ignored).
  - Added immediate local state update (`localRequiredAspects`), green `"0 required (verified)"` badge state (and `"Reload Required Specifics"` label), and auto-dismissal of the `required_aspects_unknown` `GuidedFixBanner` on reload.
  - Deployed on `techtrek-outpost` Version ID `22c3f5f7-62e5-45b2-a58a-df3f8ca02dba`.
- **Non-Numbered COA / COJO Scoring (`functions/utils/authenticatorPolicy.js`, `functions/utils/listingCompleteness.js`, `functions/utils/attentionEngine.js`, `src/utils/certLookup.js`, `src/utils/listingReadiness.js`, `src/components/dashboard/MarketAlertsPanel.jsx`)**:
  - Added pure ESM `authenticatorPolicy.js` defining non-numbered paper COA providers (`COJO` + all 10 normalized aliases, `In-Person COA`, `Store COA`, `Promoter COA`, `Gallery COA`).
  - Confirmed non-numbered COA items (`cert_verified = 1` or `photoVerification.visual_status = 'verified'`, and not `mismatch_flagged`) score `10/10` on Authentication with zero `missing_cert_number` or `cert_unverified` deductions; unconfirmed items score `5/10` with a single `coa_unconfirmed` deduction (`-5` pts) and additive `meta: { auth_mode: 'non_numbered_coa', authenticator, coa_confirmed }`.
  - Exempted non-numbered authenticators from `missing_cert_on_signed` in Attention, `missing_cert` in Inventory Data Health, and `missingCert` in `MarketAlertsPanel.jsx`, and passed `photoVerification` into `computeListingCompleteness` inside `attentionEngine.js`. Strict `cert_number` + `cert_verified` checks remain enforced for all numbered authenticators (PSA, JSA, Beckett, Fanatics, etc.).
  - Corrected `fix.tab` (`details` for title/photos, `financial` for pricing) and added additive `fix.anchor` to all completeness deductions.

## Off-eBay Policy Description Sanitizer & Template Hardening [ACTION ID: EBAY-POL-001]
- **Root cause**:
  - `src/utils/ebayTemplate.js` (`wrapEbayFullTemplate`, lines 292, 310, 316) emitted an active `<a href="https://www.ebay.com/usr/tt_globetrotter">` footer hyperlink (accepting unvalidated `options.storeUrl`) and `vocab="https://schema.org/"` on the root wrapper `<div>`.
  - `src/utils/listingCopyGenerator.js` (`generateEbayCopy`, lines 132-133) emitted `OFFICIAL CERT VERIFICATION: ${certUrl}` using off-eBay authenticator lookup URLs from `src/utils/certLookup.js` (e.g., `psacard.com`, `beckett-authentication.com`, `spenceloa.com`, `swau.com`, etc.) into `textBody` and `platformPayload.description_plain_text`.
  - `sanitizeListingHtml` only stripped XSS vectors and left `<a href>`, `http(s)://`, `www.`, bare domains, emails, phone numbers, and off-platform contact phrases intact; backend write paths (`functions/utils/syncPreview.js`, `functions/api/ebay/create-listing.js`, `functions/api/ebay/tokenHelper.js`) pushed descriptions without off-eBay policy sanitization.
- **Shared pure ESM sanitizer (`src/utils/ebayTemplate.js`)**:
  - Added `stripOffEbayPolicyTriggers(raw)` and exported `sanitizeEbayDescription(raw)` (also invoked inside `sanitizeListingHtml(raw)`).
  - Strips `vocab="https://..."`, `<a href="...">` tags (keeping safe non-URL visible text, dropping `href` and URL-like labels), `http://`/`https://`/`ftp://`/`mailto:`/`tel:` URLs, `www.` URLs, bare domain names (`.com/.net/.org/.io/.co/.us/.info/.biz/.shop/.store/.app/.dev/.gov/.edu/.tv/.me/.gg`), email addresses, formatted phone numbers, and off-platform contact phrases (`text/call/dm/email/contact/message/reach me/us at/on/via`, `Venmo`, `Zelle`, `Cash App`, `WhatsApp`, `Telegram`, `Signal`, `Instagram`, `Snapchat`).
  - Tokenizes HTML tags so inline styles, headings, bullets, paragraphs, decimal specs (`10.5 in`, `3.5mm`), cert numbers, and listing IDs are preserved untouched, and preserves strictly eBay-hosted `<img src="https://i.ebayimg.com/...">` tags while removing external `<img>` tags.
- **Template & backend enforcement**:
  - `src/utils/ebayTemplate.js` (`wrapEbayFullTemplate`): removed `vocab="https://schema.org/"`, replaced footer `<a>` with a non-link `<span>` badge preserving `Browse All Listings`, and restricted `storeBanner` strictly to `i.ebayimg.com`.
  - `src/utils/listingCopyGenerator.js`: replaced `OFFICIAL CERT VERIFICATION: ${certUrl}` with plain-text database verification guidance and passed `textBody` through `sanitizeEbayDescription`.
  - `functions/utils/syncPreview.js`: applied `sanitizeEbayDescription` in both `buildPushPreview` (emitting `EBAY_DESCRIPTION_SANITIZED` warning when content is modified) and `executePushWrite` (for both `product.description` and `offerPayload.listingDescription`), preserving the 4,000-char `INVENTORY_DESCRIPTION_MAX_CHARS` guard and non-positive weight drop guard.
  - `functions/api/ebay/create-listing.js` and `functions/api/ebay/tokenHelper.js` (`updateInventoryItemForRevise`, `reviseEbayListing`, `createEbayListing`): enforced `sanitizeEbayDescription` on all outbound listing descriptions.
- **Tests & deploy**: Added `tests/ebay-description-sanitizer.test.js` (7 tests) and updated `tests/ai-ebay-template.test.js` and `tests/platform-listing-rules.test.js`. Deployed on `techtrek-outpost` Version ID `d774ce3d-a9ee-4e9b-8527-f9bef080a7cc`.

## Listing Creator Save & Push to eBay Header Action [ACTION ID: UI-017 / EBAY-PUSH-001]
- **Header action (`src/components/ListingCopyModal.jsx`)**:
  - Added a visible `"Save & Push to eBay"` button (mobile short label `"Save & Push"`) directly next to `"Save Item"` in the Multi-Channel Listing Creator modal header.
  - Preserves all existing controls (`Back to Item Details`, `Save Item`, `Hide Details Form`, `Copy Full HTML`, `Copy Insert Only`).
  - Uses pure helper `isSaveAndPushEligible(item, hasPushHandler)` matching existing Push to eBay eligibility: shown only for non-`Sold` items with `getEbayPublishAction(item).mode === 'push'`, hidden on `Sold`, unlinked `Available`, or ended `Unsold` items.
- **Preview-first save-then-push handoff**:
  - Added pure exported helper `executeSaveAndPushHandoff({ saveItem, buildPushPatch, onOpenPushPreview, onSaveError })`.
  - Clicking `"Save & Push to eBay"` disables header save/push buttons, shows a spinner (`Saving...`) to prevent double-clicks, persists the latest form changes plus sanitized `attributes.ebay_description` (via `sanitizeListingHtml`) to Outpost D1 first, and waits for save confirmation.
  - On save success, passes the freshly saved item (`pushDiffItem`) and sanitized push patch (`title`, `description_html`, and optional `aspects`) directly into the existing `SyncDiffModal` (`direction="push"`, rendered via `createPortal` at `z-[70]` above `ListingCopyModal` `z-[60]` and `EditItemModal` `z-50`). Never fires an unpreviewed live eBay write.
  - On save failure, stays inside the Multi-Channel Listing Creator modal with the error banner visible and aborts the Push to eBay transition.
  - Kept `const handleSaveItem = async () => {` signature unchanged via `pendingSaveHtmlRef` so existing static regression checks in `tests/ebay-condition-policy-ui.test.js` remain green.
- **Tests & deploy**: Added `tests/listing-creator-save-and-push.test.js` (2 tests covering z-index/portal stacking, zero em dashes, eligibility matrix, SSR button visibility across Listed/Sold/unlinked/ended items, strict save-then-push order, and abort-on-save-failure). Deployed on `techtrek-outpost` Version ID `8b9f85ae-6f1c-4b5b-9fef-0b358253b9e8`.

## Item Edit Modal React Error #310 Fix [ACTION ID: MODAL-005]
- **Root cause (`src/components/EditItemModal.jsx`)**: `handleToggleVine = useCallback(...)` was declared at line 1063 after the early return `if (!isOpen || !item) return null;` at line 1039. Opening the modal transitioned hook execution count from N (closed) to N+1 (open), triggering React Error #310 ("Rendered more hooks than during the previous render").
- **Fix**:
  - Moved `handleToggleVine` above `if (!isOpen || !item) return null;` so every hook in `EditItemModal` runs unconditionally on every render.
  - Added explicit distinct keys (`key="pricing"` and `key="listing"`) to both `<EditTabFinancials>` mount sites so React never reuses hook state across section modes.
  - Audited `EditTabFinancials.jsx`, `EditTabDetails.jsx`, `EditTabComps.jsx`, `EditModalSummaryBar.jsx`, and `AcquisitionCostCard.jsx`: confirmed zero conditional hooks or hooks after early returns; preserved `isSold` before `isRelistEligible`.
- **Regression tests (`tests/item-modal-tab-consolidation.test.js`)**: Added `React Error #310 hook-order regression guards` using a React 19 dispatcher harness (`__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE.H`) asserting identical hook counts and sequences across `isOpen: false -> true -> false -> true`, tab transitions (`pricing <-> listing <-> details <-> readiness <-> activity <-> vine`), Sold and `bundle_parent` states, explicit `key="pricing"` / `key="listing"` props, and zero hooks after early returns.
- **Failure log & deploy**: Logged entry in `docs/agent-failures.md`. Deployed on `techtrek-outpost` Version ID `d0d96e88-7c7c-4cf6-94d6-e3e9a20675c0`.

## Pull-from-eBay Checkbox Isolation & Structured Aspects Diff Parity [ACTION ID: SYNC-016 / UI-018]
- **Bug 1 root cause (`src/components/EditItemModal.jsx`, `src/components/sync/SyncDiffModal.jsx`)**: `SyncDiffModal` was mounted inside `EditItemModal`'s outer backdrop `<div onClick={handleClose}>`. Even though `SyncDiffModal` renders via `createPortal(modalNode, document.body)`, React 19 bubbles synthetic `onClick` events up the React fiber tree, so clicking any field checkbox inside `SyncDiffModal` bubbled to `EditItemModal`'s backdrop handler and closed/unmounted both modals.
- **Bug 1 fix**:
  - Added `onClick={(e) => e.stopPropagation()}` on `SyncDiffModal`'s portal root dialog container and on the field checkbox `<input type="checkbox">` (preserving default `onChange` toggling and updating `"Pull N field(s) from eBay"` cleanly in place).
  - Lazily initialized `selectedFields` from `initialPreview.selected_fields_default` so SSR and initial mount reflect the selected count immediately.
  - Guarded `EditItemModal`'s backdrop handler with `if (e.target === e.currentTarget) handleClose();` so clicks inside portaled children never dismiss the parent edit modal.
- **Bug 2 root cause (`functions/utils/syncPreview.js`, `functions/utils/ebayAspects.js`, `functions/utils/syncSnapshot.js`)**: `buildOutpostComparableState()` read `outpostState.aspects` strictly from `attrs.ebay_aspects`, ignoring structured Outpost profile fields mapped in `ASPECT_TO_ITEM_FIELD` (such as `attrs.inscription`), causing populated fields like `Inscription: "SC 88, 90"` to appear as `"(empty)"` in the Outpost column of Pull/Reconcile diffs.
- **Bug 2 fix**:
  - Added `CANONICAL_ASPECT_NAME_BY_FIELD`, `getStructuredAspectFieldValue`, and `resolveOutpostComparableAspects` in `functions/utils/ebayAspects.js`, merging structured profile fields (`inscription`, `athlete_person`, `team_or_band`, `sport_genre`, `authenticator`, `cert_number`, `size`, `color`, `brand`, `jersey_number`, `card_set`, `card_year`, `card_number`, `parallel_serial`) under explicit `attrs.ebay_aspects` (explicit keys and aliases always win with zero duplicate aliased keys).
  - Wired `buildOutpostComparableState` in `functions/utils/syncPreview.js` to use `resolveOutpostComparableAspects(item, attrs)`, and updated `previewUndoOperation` (`ebay_to_outpost` / `local_only`) to compare stored `attrs.ebay_aspects ?? null` on `aspects` undo so derived structured fields never trigger false `UNDO_CONFLICT` errors.
  - Extended `ASPECT_KEY_ALIASES` in `functions/utils/syncSnapshot.js` with `autograph inscription`, `sports team`, `signer`, `player name`, `authentication number`, `apparel size`, `colour`, and `card #`.
  - Preserved all existing push-protected photo guards, 4,000-char description guards, and preview-first write safety.
- **Tests & deploy**: Added `tests/pull-ebay-checkbox-and-inscription-diff.test.js` (7 tests covering event isolation, SSR checkbox/footer count rendering, structured aspect merging, alias normalization, Pull preview parity, undo safety, and push guards). Deployed on `techtrek-outpost` Version ID `bac1945b-da36-4848-b40e-83027da35802`.

## Attention Open Deep-Link Hydration & Deduction Highlight Audit [ACTION ID: MODAL-006]
- **Root cause (`src/components/InventoryHubView.jsx`, `src/components/EditItemModal.jsx`)**:
  - When `pendingCommandAction` (`open_item_tab`) targeted an item not in the local Inventory `items` array, `InventoryHubView` immediately called `setEditModalItem({ id: targetId, sku: pendingCommandAction.sku || null })` before `getItem(targetId)` resolved.
  - `EditItemModal` set `lastItemIdRef.current = targetId` and initialized `form` from the stub (`status: 'Available'`, `current_list_price: ''`, `ebay_listing_id: ''`, `item_condition: ''`). When `res.item` arrived with the same `item.id`, the guard `if (item.id !== lastItemIdRef.current)` skipped re-hydration, leaving `form` frozen over hydrated `item` props (`Available / Ready 5/6 / ASKING -- / Publish to eBay` instead of `Listed / Ready 6/6 / ASKING $33.82 / Push to eBay`).
- **Fix**:
  - Added pure helpers `isPartialItemStub(item)` and `unwrapHydratedItemResponse(res)` in `src/utils/attentionHelpers.js` to unwrap `{ item, sale, reconciliation }` or raw item objects, parse stringified `attributes` beneath DB columns, and normalize `image_url`, `item_condition`/`condition`, `cert_verified`, `is_amazon`, and `is_vinescout` to match Inventory rows.
  - Updated `InventoryHubView.jsx` to await `getItem(targetId)`, unwrap via `unwrapHydratedItemResponse(res)`, guard against stale/cancelled fetches with `deepLinkReqIdRef`, and open `EditItemModal` only after full hydration (never on a partial `{ id, sku }` stub). Errors surface via non-blocking `setActionError`.
  - Updated `EditItemModal.jsx` with `lastItemWasStubRef` and `itemIsStub` in the populate `useEffect` deps so even if a partial stub transitions to a hydrated record with the same `id`, `form`, `initialForm`, `compsDraft`, `saleData`, `reconData`, `activeTab`, `activeFixGuide`, and `fetchActiveListings()` re-hydrate cleanly without violating Rules of Hooks.
- **FROM ATTENTION highlight audit (`OP-260727-RPX6`)**:
  - Verified live `outpost-db`: `OP-260727-RPX6` (`item-f9989806-0f74-4871-8c06-5e7ead236e1f`) has `category_id: "27286"`, `ebay_aspects_required: []`, `filled_aspects: 9`, and 3 photos in `ebay_sync_snapshots.ebay_snapshot_json.image_urls` (`photo_source: "ebay_snapshot"`, `photo_count: 3`). `photos_under_4` is a legitimate trigger for `listing_specifics_incomplete` (`missing_codes: ["photos_under_4"]`).
  - Hardened `resolveAttentionOpenTarget` in `src/utils/attentionHelpers.js` to trim and deduplicate `row.missing_codes` (returning `[]` when empty/missing), ensuring `CompletenessBreakdownCard` highlights only actual triggering codes.
- **Tests & deploy**: Added 4 regression tests in `tests/item-modal-tab-consolidation.test.js` (`1347 / 1347` passing across `270` suites). Deployed on `techtrek-outpost` Version ID `433004b8-4305-4ad4-a799-9b7cb111d9b1`.

## Description Push Drift Fix & Sync Visibility [ACTION ID: SYNC-017 / UI-019]
- **Root cause (`src/components/ListingCopyModal.jsx`, `functions/utils/syncPreview.js`, `functions/utils/syncModel.js`)**:
  - `ListingCopyModal.jsx` sent `description_html: sanitizedHtml` in `handleSaveAndPushToEbay`'s `pushPatch`, while `extractPushPatchFromBody()` only parsed `description` and `ebay_description` and silently dropped `description_html`.
  - With `title` and `aspects` still present (`isImplicitCompare = false`), `buildPushPreview()` set `hasDescription = false` and `descriptionChanged = false`, yet still appended `description` with `outpost_value` vs `ebay_value` and `proposed_value = liveDescription`, classifying real diffs (`6,138` vs `10,340` chars on `OP-260727-RPX6`) as `changed: false` under Unchanged Fields with no checkbox.
  - On Reconcile, live D1 trace confirmed run `rec_a172d3c1-dbd3-45fc-9112-8c6fda721ce9` finished at `2026-12-26 15:36:47` (when both sides matched at `9,826` chars), three minutes before `OP-260727-RPX6` was edited to `6,138` chars at `15:39:47`. Both `PUSHABLE_SNAPSHOT_FIELDS` and `PUSH_SUPPORTED_SNAPSHOT_FIELDS` already include `description`, so a fresh Reconcile run classifies Outpost-side description drift as `push_available` (or `conflict` when both sides moved).
- **Fixes**:
  - `src/components/ListingCopyModal.jsx`: Switched `buildPushPatch` from `description_html` to canonical `description`.
  - `functions/utils/syncModel.js`: Added `description_html: 'description'` to `SYNC_FIELD_ALIASES`.
  - `functions/utils/syncPreview.js`: Accepted `description_html` as a validated alias alongside `description` and `ebay_description` in `extractPushPatchFromBody()` (rejecting conflicting values and combinations with `description_replace`), and unified `buildPushPreview()` `descriptionChanged` to use `snapshotValuesDiffer('description', nextDescription, liveDescription)` for both implicit and explicit push previews.
  - `functions/utils/syncSnapshot.js` & `functions/api/comps/pricing.js`: Added read-only `computeDescriptionSyncStatus()` using `valuesEqualNormalized('description', ...)` and returned additive `description_sync` on `GET /api/comps/snapshots` (zero schema migration, zero extra subrequests, `sync-preview` response shape unchanged, completeness scoring untouched). Preserved existing `normalizeDescriptionForSnapshot()` hash semantics (entity decoding and whitespace reflow) so baseline snapshots across existing listed items are not invalidated.
  - `src/components/edit/EditTabDetails.jsx`, `src/components/edit/EditTabReadiness.jsx`, `src/components/comps/CompletenessBreakdownCard.jsx`, `src/components/edit/EditTabFinancials.jsx`, and `src/components/EditItemModal.jsx`: Surfaced `Differs from eBay` / `In sync` indicators in Details, Readiness Description row (score remains `10/10`), and Listing tab marketplace card with a direct `Review push` button opening `SyncDiffModal` (`direction="push"`). Refreshes `loadSnapshotData()` after `SyncDiffModal` `onApplied`.
- **Tests & deploy**: Added `tests/description-push-drift-fix.test.js` (7 tests covering alias validation, `ListingCopyModal` patch key, `6,138` vs `10,340` push preview parity and headline, normalization equivalence and baseline-hash preservation, `compareThreeWay` `push_available`/`conflict`, `computeDescriptionSyncStatus`, and SSR tab indicators). Full suite `1,354 / 1,354` passing across `271` suites; deployed on `techtrek-outpost` Version ID `fda93cf0-957e-4a94-8a94-0530559b5555`.

## Aspects Classification Consistency Fix & Listing Tab Sync Line [ACTION ID: SYNC-018 / UI-020]
- **Root cause (`src/components/ListingCopyModal.jsx`, `functions/utils/syncPreview.js`)**:
  - `ListingCopyModal.jsx` built its push patch `aspects` strictly via `sanitizeAspectValues(aspectDefs, aspectValues)`, which filters to taxonomy `aspectDefs` and drops stored Outpost aspects absent from those defs (notably structured profile fields merged by `resolveOutpostComparableAspects`, such as `Color: ["Black"]` on `OP-260727-RPX6`, verified live in `outpost-db` run `rec_16bf2e39-fb49-4c6d-85f2-262f6a78ce52`).
  - Because the modal patch also carried `title` and `description`, `isImplicitCompare` in `buildPushPreview()` was `false`. Merging only the matching taxonomy keys onto live eBay's 12 keys produced the same 12 keys (no checkbox, `1 field (Description)` headline, `12 key(s)` under Unchanged Fields), while explicit patches also used raw `canonicalAspectsJson` equality instead of `snapshotValuesDiffer('aspects', ...)`, diverging from Reconcile (`compareThreeWay`) and implicit `sync-preview`.
- **Fixes**:
  - `src/utils/ebayAspectsForm.js`: Added pure `buildPushAspectsPatch(storedAspects, formAspects, touchedNames)` starting from canonical stored Outpost aspects (`resolveOutpostComparableAspects`), layering Creator form edits on top, resolving alias collisions via `normalizeAspectKeyAlias`, and honoring clears only for explicitly touched keys.
  - `src/components/ListingCopyModal.jsx`: Wired `resolveCombinedPushAspects` into both `handleSaveAndPushToEbay` (`buildPushPatch: (savedItem) => ...`) and `handlePublishToEbay` (`publishAction.mode === 'push'`).
  - `functions/utils/syncPreview.js` & `functions/api/ebay/sync-preview.js`: Updated `mergeAspects()` to match existing live keys via `normalizeAspectKeyAlias` and normalized comparison (preventing duplicate alias keys and authenticator alias churn). Unified `buildPushPreview()` (and non-undo `executePushWrite()`) to use `snapshotValuesDiffer('aspects', mergedAspects, liveAspects)` for both implicit and explicit push previews. Added `includeStoredAspectsWhenOmitted` (enabled only in `sync-preview.js`, leaving `revise-item.js` explicit-field scoped) and propagated omitted stored aspects into `effectiveExplicitPatch` for exact `preview_token` / `payload_hash` parity with `sync-apply.js`.
  - `src/components/sync/DiffFieldView.jsx`: Updated `AspectsDiffView` to normalize keys and values with `normalizeAspectKeyAlias` and `normalizeAuthenticatorForSnapshot` so table diff badges match backend equality.
  - `functions/utils/syncSnapshot.js`, `functions/api/comps/pricing.js`, `src/components/EditItemModal.jsx`, and `src/components/edit/EditTabFinancials.jsx`: Added read-only `computeAspectsSyncStatus()` using `resolveOutpostComparableAspects` and `normalizeAspectsForSnapshot`, returned additive `aspects_sync` on `GET /api/comps/snapshots` (0 subrequests, zero schema migration), and rendered `Item Specifics: Matches eBay` / `Differs from eBay` / `Not yet compared` alongside `Description:` on the Listing tab.
- **Tests & deploy**: Added `tests/aspects-classification-consistency.test.js` (6 tests covering `buildPushAspectsPatch`, `OP-260727-RPX6` 3-surface parity and 2-to-1 checkbox headline math, normalization edge cases across casing/aliases/value order/multi-value/empty-vs-absent/whitespace/authenticators, 5 sampled D1 items plus 1 in-sync control, source/em-dash guard, and SSR rendering of Listing tab sync status + `SyncDiffModal` + `DiffFieldView`). Updated `buildPushPatch` regex in `tests/description-push-drift-fix.test.js` to accept `(savedItem)`. Full suite `1,360 / 1,360` passing across `272` suites; deployed on `techtrek-outpost` Version ID `2599f42a-a4d3-41d7-a459-717e844682ed`.

## Listing Workspace Entry & Labeling Consolidation (Tranche 1) [ACTION ID: UI-021]
- **Unified name**: Standardized all entry points, modal headers, tooltips, and fix-map copy to `Listing Workspace` (`LISTING_WORKSPACE_NAME`), removing `Multi-Channel Listing Creator`, the `Enhanced` badge, `Generate listing copy`, `Open Listing Builder`, and `Edit in Listing Builder`.
- **Consistent initial state & Back navigation**: Exported `INITIAL_WORKSPACE_STATE` (`{ showEditor: true, platform: 'ebay', format: 'html_preview' }`) in `src/components/ListingCopyModal.jsx` and reset `showEditor`, `platform`, and `format` on every `isNewSession` open. Header and footer `Back to Item Details` buttons now always render regardless of entry point; `InventoryHubView.jsx` wires `onBackToItemDetails` so launching from `EditItemModal` returns to the originating tab while launching from Inventory/PricingCard opens `EditItemModal` on `details`.
- **Honest footer CTA**: `EditModalFooter.jsx` now renders `Open Listing Workspace` (mobile `Workspace`) without importing `getEbayPublishAction` or displaying `Push to eBay` / `Publish to eBay` on a button that only opens the workspace.
- **Zero D1/API/staging changes**: Push/pull/reconcile semantics, `preview_token`, `syncPreview.js`, `syncSnapshot.js`, `syncModel.js`, and field ownership remain untouched for Tranche 1.
- **Tests & deploy**: Added `tests/listing-workspace-tranche1.test.js` (2 tests); updated label assertions in `tests/ebay-condition-policy-ui.test.js` and `tests/item-modal-tab-consolidation.test.js`. Full suite `1,362 / 1,362` passing across `273` suites; deployed on `techtrek-outpost` Version ID `e142e463-acf8-41da-a17d-06cfa004d63d`.
- **Session reset fix (`UI-021b`)**: `ListingCopyModal.jsx` stayed mounted in `InventoryHubView.jsx` when closed, and its `useEffect([item, isOpen])` returned early on `if (!item) return;` before clearing `lastSessionRef.current`, preventing `isNewSession` from firing on reopen of the same item. Exported pure `resolveListingWorkspaceSession(lastSession, isOpen, item)` so closing (whether `item` is cleared to `null` or retained while `isOpen=false`) resets `lastSessionRef.current` to `{ itemId: null, isOpen: false }`, guaranteeing every reopen starts from `INITIAL_WORKSPACE_STATE` while in-session saves keep the user's active view. Added a stateful close/reopen regression test in `tests/listing-workspace-tranche1.test.js`. Full suite `1,363 / 1,363` passing across `273` suites; deployed on `techtrek-outpost` Version ID `df40ca71-1a96-47e9-8728-4ec257cd9aa1`.

## Listing Workspace AI Unification & Scope Isolation (Tranche 2) [ACTION ID: UI-022 / AI-002]
- **Single header AI control**: Added one `Regenerate with AI` toggle button in the `ListingCopyModal.jsx` header (always visible regardless of details form expanded/collapsed or active channel tab) opening `src/components/listing/WorkspaceAiPanel.jsx` directly below the header.
- **Contractual scope registry (`src/utils/aiScopes.js`)**: Shared pure ESM module imported by both `functions/api/ai/generate-ebay-details.js` (server-side enforcement) and the workspace UI. Defines 4 explicit scopes with pre-run plain-language descriptions and untouched-field summaries:
  - `description_only` (`Description only`): `['condition_subheader', 'features', 'description']`
  - `listing_copy` (`Listing copy`): `['condition_subheader', 'features', 'description', 'specs', 'compatibility']`
  - `title_suggestions` (`Title suggestions`): `['channel_titles']` (per-channel picker for eBay, Facebook, Mercari, Whatnot, Reverb; never auto-applied)
  - `full_optimize` (`Full optimize`): `['channel_title', 'description_html', 'insert_html', 'description_plain_text', 'relist_title', 'hashtags', 'product_tags', 'platform_payload']` (active channel only; deterministic pricing guidance preserved)
- **Server-side enforcement (`functions/api/ai/generate-ebay-details.js`)**: Added `generateScopedAiListing()` routed via existing `POST /api/ai/generate-ebay-details` (`mode: 'scoped_regenerate'` / `body.scope`). `enforceAiScopeFields()` omits and reports out-of-scope AI output keys in `ignored_out_of_scope_fields`; `generateAiPlatformListing()` now copies only allowlisted keys (`ALLOWED_PLATFORM_AI_KEYS`) instead of blindly spreading raw AI JSON. Invalid scopes return HTTP `400`.
- **Preview before apply & dirty-state parity**: Generated proposals render a field-level before/after diff (or per-channel title picker for `title_suggestions`) before Apply; Discard leaves workspace state byte-identical. Apply updates only in-scope draft fields, clears stale description overrides (`aiGeneratedMiddleSection` and `aiPlatformPayloads[*].payload.description_*`) on `description_only`/`listing_copy`, marks the header `Unsaved changes` via `buildWorkspaceDirtySnapshot`, never saves to D1, and never pushes to eBay.
- **Scattered controls unified / deleted**: Deleted the duplicate `Gemini AI Listing Enhancer` card from the eBay tab and the silent unprompted `generateAiEbayDetails` call inside `executePublishToEbay`. Converted `AI Condition & Details` in `ListingDetailsForm.jsx` to `AI Description` (`description_only` shortcut), `AI Optimize <Platform> JSON` to `AI Full Optimize` (`full_optimize` shortcut), and added `AI Title Ideas` shortcuts on `EbayTitleBuilder.jsx`, `FacebookListingPanel.jsx`, and `PlatformQuickCopyPanels.jsx` (`title_suggestions` shortcut). No shortcut fires an AI call automatically.
- **Zero D1 migrations / zero new routes**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes. Push/pull/reconcile semantics unchanged.
- **Tests & deploy**: Added `tests/listing-workspace-tranche2-ai.test.js` (`6` tests covering server-side out-of-scope stripping, invalid scope `400`, `OP-260727-RPX6` diff apply/discard + real `buildPushPreview` isolation, non-auto-applied per-channel titles, SSR + stateful shortcut/view-state/dirty/reopen lifecycle). Updated `tests/listing-workspace-tranche1.test.js` Vite SSR React externalization. Full suite `1,369 / 1,369` passing across `274` suites; deployed on `techtrek-outpost` Version ID `57b1139b-9e59-4feb-8d32-15206f2d4733`.

## Brand Placeholder Omission & Condition Description First-Class Sync [ACTION ID: SYNC-019 / UI-023]
- **Brand omission (`cleanBrandValue`)**: Added pure `cleanBrandValue(raw)` in `src/utils/ebayTemplate.js` stripping `null`, empty/whitespace, `Unbranded`, `Unknown`, `N/A`, `NA`, `None`, and `No Brand` (case-insensitive). Wired across `ebayTemplate.js`, `platformListingRules.js`, `listingCopyGenerator.js`, `ebayAspectsForm.js`, `ebayEnrichment.js`, `functions/utils/ebayAspects.js`, and `functions/api/ai/generate-ebay-details.js` (AI prompt + output sanitizer). Real brand values continue to render and push unchanged; custom jerseys and pickguard-signed guitars omit Brand rather than forcing `Unbranded` or `No Brand`.
- **Condition Description sync field (`condition_description`)**:
  - Source: Outpost `condition_notes` (buyer-facing), falling back to `attributes.condition_subheader`; never internal `notes`.
  - Push/Pull/Reconcile: Registered in `syncModel.js` (`SHARED_SET`, label `Condition Description`, alias `ebay_condition_description`), `syncSnapshot.js` (`SNAPSHOT_FIELDS`, `PUSHABLE_SNAPSHOT_FIELDS`, `PUSH_SUPPORTED_SNAPSHOT_FIELDS`, `normalizeConditionDescriptionForSnapshot`, `computeConditionDescriptionSyncStatus`), `syncPreview.js` (`PULL_ALLOWED_DIRECT_FIELDS`, `buildPushPreview` with 1000-char cap warning `CONDITION_DESCRIPTION_TRUNCATED` and `NEW` condition warning `CONDITION_DESCRIPTION_NEW_IGNORED`, `executePushWrite` writing `inventoryPayload.conditionDescription` via `createOrReplaceInventoryItem` and updating `condition_notes` + advancing baseline), and `sync-apply.js` (pull writes `condition_notes` only when selected).
  - Old-baseline tolerance: `compareThreeWay` treats missing `condition_description` keys in existing baseline snapshots as `no_changes` (`baseline_unknown: true`), never spurious drift, until the next baseline advance.
  - Workspace UI: `EditItemModal.jsx` and `EditTabFinancials.jsx` display `Condition Description:` sync state alongside `Description:` and `Item Specifics:`; `ListingDetailsForm.jsx` adds a `0/1000` counter and over-limit warning; `ListingCopyModal.jsx` includes `condition_description` in `buildPushPatch`; `SyncDiffModal.jsx` permits per-field dismissal.
- **eBay Your cost (COGS) stop condition**: Verified against eBay Developer Documentation that Seller Hub's `Your cost` bookkeeping field has no sanctioned write field in the public Sell Inventory API (`createOrReplaceInventoryItem` / offer), Trading API, Finances API, or Fulfillment API. Stopped on `Your cost` per spec with zero Seller Hub scraping or browser automation.
- **Zero D1 schema changes / zero migrations / zero new routes**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes.

## Condition Description Post-Apply Verification & Stored Brand Placeholder Drift [ACTION ID: SYNC-019b]
- **Condition Description root cause (`OP-260727-RPX6` / eBay `336816268836`)**: Both `executePushWrite()` and `buildEbayComparableState()` operate on the same Sell Inventory API `InventoryItem.conditionDescription` resource (`PUT /sell/inventory/v1/inventory_item/{sku}`). Live D1 `ebay_sync_snapshots` shows `ebay_cat = "27286"` with `ebay_cond = null`; eBay returns HTTP `204` but silently drops `conditionDescription` when `condition` is null/missing or a `NEW*` enum (`NEW`, `NEW_OTHER`, `NEW_WITH_TAGS`, `NEW_WITHOUT_TAGS`, `BRAND_NEW`).
- **Post-apply verification (`functions/utils/syncPreview.js`)**: Added `isConditionDescriptionUnsupported` warnings (`CONDITION_DESCRIPTION_CONDITION_MISSING`, `CONDITION_DESCRIPTION_UNSUPPORTED_BY_CONDITION`, preserving `CONDITION_DESCRIPTION_NEW_IGNORED`). Added read-back verification in `executePushWrite` for `condition_description`, `description`, and `aspects`; mismatches emit loud `EBAY_WRITE_NOT_PERSISTED` warnings, return `unpersisted_fields`, and record `sync_audit` `result: 'partial'` with `ebay_error.code === 'EBAY_WRITE_NOT_PERSISTED'`.
- **Stored Brand placeholder drift (`functions/utils/syncSnapshot.js`, `functions/utils/syncPreview.js`)**: Added `BRAND_PLACEHOLDER_SET`, `isPlaceholderBrandValue`, and `stripPlaceholderBrandFromDescription` (byte-for-byte removal of placeholder `Brand` HTML `<li>` and plain-text lines when item brand is null/empty/placeholder; real-brand items untouched). Wired into `buildOutpostComparableState`, `buildPushPreview` (emitting `PLACEHOLDER_BRAND_REMOVED`), and `computeDescriptionSyncStatus` (`placeholder_brand_drift`), surfacing stored-placeholder items as `push_available` description drift in Push Preview and Reconcile without bulk D1 rewrites.
- **Zero D1 schema changes / zero migrations / zero new routes**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes. Live push on `OP-260727-RPX6` awaits owner approval.

## Product Media Upload Copy & Client-Side HEIC/HEIF Conversion [ACTION ID: UI-024 / MEDIA-001]
- **Non-AI-first photo upload UI (`src/components/edit/EditTabDetails.jsx`, `src/components/listing/PhotoDropExtractor.jsx`, `src/utils/completenessFixMap.js`)**:
  - Renamed the toggle button (and matching `missing_photos` fix-map instruction) from `"AI Photo / Pristine Import"` to `"Add Photo / Import via Link"`.
  - Updated the Product Media card helper text to `"Add item photos (JPG, PNG, WebP, HEIC) or paste a Pristine Auction URL to import details."`
  - Updated the dropzone heading/subtext from `"Drop 1-2 Item Photos to Auto-Interpret Details"` to `"Add Item Photos"` / `"Drag & drop, choose files (JPG, PNG, WebP, HEIC), or Ctrl+V paste"`.
  - Added `.heic,.heif` to the file input `accept` attribute (`accept="image/*,.heic,.heif"`) so Windows file pickers display `.HEIC`/`.HEIF` files reliably, and updated `handlePaste` to accept pasted HEIC files even when MIME type is empty.
  - Preserved `"Choose Photos"`, `"Import from Pristine Auction Link or Page Text"`, `"Smart Paste Page"`, and the separate opt-in `"Interpret N Photo(s) with AI"` button (uploading/dropping photos never forces AI interpretation).
- **Client-side HEIC/HEIF conversion (`src/utils/imageResize.js`)**:
  - Added exported `isHeicFile(file)` detecting HEIC/HEIF by MIME type (`image/heic`, `image/heif`, `heic`/`heif` substrings) OR case-insensitive filename extension (`.heic`/`.heif`) to handle Windows browsers that report empty or `application/octet-stream` MIME types.
  - Added lazy dynamic `import('heic-to/csp')` strictly inside the `if (isHeic)` branch so JPG/PNG/WebP/GIF uploads never fetch the decoder chunk and the Cloudflare Worker SSR bundle stays untouched.
  - Dependency rationale: `heic-to` (`1.6.7`, wrapping `libheif 1.23.7`) decodes modern iOS HEIC/HEIF images client-side because native Chrome on Windows lacks patent-encumbered HEVC/HEIF decoding. Using `heic-to/csp` avoids `eval`, `new Function`, and `WebAssembly`, keeping Outpost's existing `src/worker.js` CSP (`child-src ... blob:`) intact with zero CSP relaxation.
  - Converts HEIC/HEIF to JPEG (`File`/`Blob`, `.jpg` extension) via `globalThis.File` before existing `FileReader` -> `<img>` -> `<canvas>` resize logic, displays an inline `"Converting HEIC photo to JPEG..."` status during conversion, and surfaces a non-blocking error banner if conversion fails on a corrupt file.
- **Zero backend / D1 / route changes**: `functions/*`, `outpost-db` (`43` tables), and `src/worker.js` (`150` routes) untouched.
- **Tests & deploy**: Added `tests/heic-and-photo-upload-ui.test.js` (`6` tests covering `isHeicFile`, mocked HEIC-to-JPEG conversion with empty MIME and status transitions, zero loader invocation for JPG/PNG/WebP, corrupt/empty/uninitialized error handling, lazy import/zero em-dash/Rules of Hooks guards, and SSR copy verification). Full suite `1,390 / 1,390` passing across `279` suites; deployed on `techtrek-outpost` Version ID `20deb324-18fa-4314-8fba-b04d968d784e`.

## Sync Preview Auto-Save, Auto-Refresh & Smart Recovery [ACTION ID: SYNC-020 / UI-025]
- **Root causes of `Proposed payload changed since preview (mismatch: proposed_payload)`**:
  1. `SyncDiffModal.jsx` initial push preview called `previewEbaySync` with `patch: pushPatch` and no `selected_fields`, causing `buildPushPreview()` (`functions/utils/syncPreview.js`) to hash all patch keys (and stored aspects when omitted) while `sync-apply.js` hashed only keys matching `selected_fields`.
  2. `SyncDiffModal.jsx` `toggleField()` did not refresh `preview_token` on checkbox change, leaving tokens stale relative to `selected_fields` until apply time.
  3. `EditItemModal.jsx` (`handleOpenPushPreview`, `handleSyncWithEbay`) did not await pending/in-flight debounced auto-saves or save dirty edits before opening preview, and `ListingCopyModal.jsx` (`handlePublishToEbay` push branch) did not flush dirty workspace edits before opening `SyncDiffModal`.
  4. `SyncDiffModal.jsx` `handleApply()` reset `selectedFields` to `selected_fields_default` on 409 without distinguishing identical vs changed outbound values for the user's selected fields.
- **Fixes (zero backend/D1/route changes)**:
  - `src/utils/syncDiffHelpers.js`: Added pure ESM helpers `buildPatchForSelection`, `doesPushPatchDifferFromSelection`, `buildPayloadSnapshotForSelection`, `areProposedPayloadsEqualForSelection`, `isProposedPayloadMismatchError`, `isRecoverablePreviewMismatchError`, and `executeApplyWithAutoRecovery` (max 1 automatic retry).
  - `src/utils/auctionApi.js`: Attached `data.mismatch_component` in `attachApiError`.
  - `src/components/sync/SyncDiffModal.jsx`: Re-aligns initial push `preview_token` to `selected_fields_default` when `pushPatch` carries extra keys; refreshes `preview_token` on every checkbox toggle with monotonic `previewRefreshReqIdRef` race guard and brief disabled `Updating preview...` button state; recovers cleanly on `mismatch: proposed_payload` / stale 409 via `executeApplyWithAutoRecovery` (auto-applies once silently if selected-field outbound payload is identical; updates diff in place preserving valid checked fields with notice `"Item updated while preview was open: review the refreshed changes and click Push again"` if any selected field changed).
  - `src/components/EditItemModal.jsx`: Tracks `autoSaveInFlightRef`, adds `flushPendingAutoSaveAsync`, awaits pending/in-flight auto-save before Pull/Push preview, and saves dirty form edits before opening Push preview (passing `syncDiffItem || item` to `SyncDiffModal`).
  - `src/components/ListingCopyModal.jsx`: Routes dirty/in-flight `publishAction.mode === 'push'` clicks in `handlePublishToEbay` through `handleSaveAndPushToEbay()`.
- **Tests & deploy**: Added `tests/sync-preview-auto-recovery.test.js` (`12` tests covering patch scoping, extra-key detection, normalized payload equality, mismatch error detection, identical-payload auto-retry, changed-payload in-place refresh with no auto-apply, 1-retry cap, non-recoverable error passthrough, modal wiring/Rules of Hooks guards, and SSR render). Full suite `1,402 / 1,402` passing across `281` suites; deployed on `techtrek-outpost` Version ID `31dffef3-85db-418d-92d1-f4c20ddefec8`.

## Canonical eBay Field Limits, Description Push Fix, and Paragraph Deduplication [ACTION ID: SYNC-021 / AI-003]
- **Canonical eBay field character-limit registry (`src/utils/ebayFieldLimits.js`)**:
  - Single shared pure-ESM source of truth imported by both `functions/*` and `src/*` (zero duplicated magic numbers): `title: 80`, `subtitle: 55`, `sku: 50`, `conditionDescription: 1000`, `aspectName: 40`, `aspectValue: 65`, `inventoryDescription: 4000`, `offerListingDescription: 500000`.
  - Exports `EBAY_FIELD_LIMITS`, `getEbayFieldLimit`, `truncateAtWordBoundary`, `clampEbayFieldValue`, `clampEbayAspects`, and `buildEbayFieldLimitsPromptBlock`.
- **AI prompt injection and post-AI clamping (`src/utils/platformListingRules.js`, `src/utils/aiScopes.js`, `functions/api/ai/generate-ebay-details.js`, `src/components/ListingCopyModal.jsx`, `src/components/listing/WorkspaceAiPanel.jsx`, `src/components/listing/ListingDetailsForm.jsx`)**:
  - Injected `buildEbayFieldLimitsPromptBlock()` into `buildPlatformSystemPrompt('ebay')`, `generateAiListingDetails`, `generateScopedAiListing` (`description_only`, `listing_copy`, `title_suggestions`), and `extractItemDetailsFromPhotos`, along with explicit non-duplication rules.
  - Enforced deterministic post-AI clamping and sanitization across `enforceAiScopeFields`, `generateAiPlatformListing` (added `subtitle`, `sku`, and `condition_description` to `ALLOWED_PLATFORM_AI_KEYS`), `generateAiListingDetails`, and `extractItemDetailsFromPhotos`. Returns `clamped_fields` surfaced in `WorkspaceAiPanel.jsx` via `workspace-ai-clamped-notice`.
- **Description push fix (`functions/utils/syncPreview.js`, `functions/api/ebay/revise-item.js`, `src/components/ListingCopyModal.jsx`)**:
  - Root causes: (1) `handleSaveItem()` in `ListingCopyModal.jsx` only persisted `attributes.ebay_description` when `pendingSaveHtmlRef.current` was set by `handleSaveAndPushToEbay()`, leaving plain "Save Item" edits stale in D1; (2) `handlePublishToEbay()` non-dirty push branch still emitted legacy `description_html` and omitted `condition_description`; (3) `executePushWrite()` skipped `stripPlaceholderBrandFromDescription`, used raw inequality instead of `snapshotValuesDiffer`, lacked a missing-offer guard and `500,000`-char offer limit check, and skipped persisting `attributes.ebay_description` on `/api/ebay/revise-item` when absent.
  - Fix: Added `latestEbayHtmlRef` fallback in `handleSaveItem()`, switched `handlePublishToEbay()` to canonical sanitized `description` + `condition_description`, aligned `executePushWrite()` sanitization/comparison/offer-limit guards, kept `product.description` omitted when HTML exceeds `4,000` chars while writing full sanitized HTML to `offer.listingDescription`, and always persisted `attributes.ebay_description` in D1 on push so the listing reports in-sync afterward.
- **Description paragraph deduplication (`src/utils/ebayTemplate.js`)**:
  - Root causes: Block 1 truncated `description > 780` into `schemaDescription` and repeated the entire `description` in `overflowDescription`; Block 2 repeated `conditionHeader - conditionSubheader` in the Condition bullet and rendered AI `<p>` tags duplicating Block 1; Block 4 repeated `conditionDetails` in `Buyer Note`.
  - Fix: Added `normalizeParagraphForDedupe` and `isDuplicateParagraph`. Block 1 pairs concise `autoSeoHook` with full `overflowDescription` (never repeating); Block 2 omits duplicate `Condition Highlights` and strips AI `<p>` duplicates of Block 1; Block 4 uses a concise generic `Buyer Note`.
- **Tests & deploy**: Added `tests/ebay-limits-desc-push-dedupe.test.js` (`9` tests). Full suite `1,411 / 1,411` passing across `285` suites; deployed on `techtrek-outpost` Version ID `82d8dca0-ec79-4e7a-8c9d-7c8b29e38f6f`.



## Outpost AI Correctness Guardrails & Sync Safety [ACTION ID: AI-004 / SYNC-022]
- **Shared pure-ESM guardrails (`src/utils/aiGuardrails.js`)**: Single source of truth imported by Workers and React UI covering:
  - Controlled sport vocabulary (`CONTROLLED_SPORTS`) and entertainment genre/franchise detectors (`classifyItemDomain`, `resolveSemanticAspectTarget`, `validateAspectSemantics`) preventing `Sport=Movie/Music/Alternative` and `Team=Coldplay/Friday the 13th/The Simpsons` pollution (routing entertainment items to `Genre`/`Band`/`Franchise`).
  - Exact matching and OCR near-miss blocking (`editDistance`, `normalizeOcrSkeleton`, `isNearMissOcr`) for `cert_number`, `jersey_number`, `size`, `card_year`, and `inscription` (e.g., `B043036` vs `BQ43036` Q/0 confusion).
  - Verified record precedence (`evaluateExtractionConflicts`) ensuring `cert_number` (when `cert_verified`), OCR near-misses, low-confidence proposals, and uninspected auth stickers are hard-blocked or suggestion-only.
  - Canonical `specs` validation and sanitization (`validateSpecsAgainstCanonical`, `sanitizeSpecsWithCanonical`) preventing divergent cert/team/player/brand/condition between Details, Workspace specs, and save payloads.
  - Photo interpretation coverage and prioritization (`PHOTO_INTERPRETATION_CAP = 12`, `prioritizeGalleryPhotos`, `summarizePhotoCoverage`) ordering auth sticker/COA, size tag, signature close-up, front, back.
  - Title token-drop and conflicting cert transparency (`analyzeTitleTokenChanges`) flagging dropped `Custom Stitched`, cert, authenticator, size, and inscription tokens.
  - Audit helpers (`hashAiOutput`, `buildAiApplyAuditSummary`).
- **Server-side Brand omission & semantic routing (`functions/api/ebay/tokenHelper.js`, `functions/api/ebay/create-listing.js`, `functions/utils/ebayAspects.js`, `src/utils/ebayAspectsForm.js`)**:
  - Removed unconditional `'Unbranded'` fallback from `buildEbayItemSpecificsList` and `create-listing.js`; stripped placeholder Brand from `buildInventoryAspects`, `resolveOutpostComparableAspects`, and `buildPushAspectsPatch` when item brand is null/placeholder.
  - Routed `sport_genre`/`team_or_band` through `resolveSemanticAspectTarget` so entertainment items emit `Genre`/`Band`/`Franchise` instead of `Sport`/`Team`.
- **AI endpoint & extraction hardening (`functions/api/ai/generate-ebay-details.js`, `src/utils/imageResize.js`, `src/utils/extractionMerge.js`, `src/utils/itemFormMapper.js`)**:
  - Raised `MAX_VISION_PHOTOS` / `MAX_VISION_IMAGES` from `3` to `12`, prioritized gallery URLs, reported `N of M photos inspected` + `inspected_photo_types`, enforced `field_confidence`, `photo_evidence`, `cert_fill_blocked` when auth photo uninspected, `cleanBrandValue`, semantic checks, `title_token_diff`, `specs_notices`, and `model_output_hash`.
  - `applyExtractionToForm` now gates non-blank overrides behind explicit `allowedOverrideFields`, hard-blocks verified `cert_number` and OCR near-misses, blocks low-confidence fills, omits placeholder Brand, and sanitizes `specs` against canonical record values.
- **Sync preview, Reconcile safety, specs save block, and audit (`functions/utils/syncPreview.js`, `functions/api/ebay/reconcile-inventory.js`, `functions/api/ebay/sync-apply.js`, `functions/api/items/[id].js`)**:
  - `buildPushPreview` removes placeholder Brand aspects from `mergedAspects` when item brand is null/placeholder and category does not require Brand (`BRAND_REQUIRED_BY_CATEGORY` warning otherwise), runs `validateAspectSemantics` (preventing default-selection on semantic warnings), splits counts into `classification: { safe_additions, placeholder_removals, warnings }`, and retains `EBAY_WRITE_NOT_PERSISTED` read-back verification (`SYNC-019b`).
  - `reconcile-inventory.js` attaches `classification` and moves polluted `pull_available` rows into `conflict` review.
  - `PUT /api/items/:id` rejects divergent `specs` with HTTP `400` (`SPECS_CANONICAL_CONFLICT`) and records optional `ai_apply_audit` in `sync_audit`; `sync-apply.js` / `executePushWrite` log optional `ai_sourced_fields` in push audit notes.
- **UI updates (`PhotoDropExtractor.jsx`, `WorkspaceAiPanel.jsx`, `ListingCopyModal.jsx`, `EditTabDetails.jsx`, `ReconcileQueueModal.jsx`, `SyncDiffModal.jsx`)**:
  - Replaced blind `Overwrite & Apply All` button with default `Fill Blank Fields` and gated `Apply Selected Overrides (K)` per-field checkboxes (locked/unselectable for verified cert and OCR near-misses).
  - Surfaced photo coverage badges, conflict/blocked banners, `title_token_diff` warnings, semantic aspect warnings, canonical specs notices, and Reconcile classification splits (`safe_additions`, `placeholder_removals`, `warnings`); skipped warned rows in bulk pull.
- **Tests & deploy**: Full suite `1,418 / 1,418` passing across `286` suites (`0` failures); deployed on `techtrek-outpost` Version ID `f8fe68a0-71b2-4b44-8afd-ee35d49f9b1c`.

## Brand Placeholder Contract Fix (Acuna OP-260727-ZD24) [ACTION ID: AI-004b / SYNC-022b]
- **Root cause**: `OP-260727-ZD24` (category `27264`, `ebay_aspects_required: null`) stored `attributes.brand = "Majestic"`, `attributes.is_custom_jersey = 1`, explicit `attributes.ebay_aspects.Brand = ["Unbranded"]`, and live eBay snapshot `aspects.brand = ["Unbranded"]` (plus `<li><strong>Brand:</strong> Unbranded</li>` in description copy). `buildPushPreview`, `executePushWrite`, `resolveOutpostComparableAspects`, and `validateAspectSemantics` gated placeholder Brand removal and `BRAND_REQUIRED_BY_CATEGORY` warnings on `!cleanBrandValue(item?.brand ?? attrs?.brand ?? '')` without accounting for `is_custom_jersey` / `is_pickguard_guitar`, bypassing both checks.
- **Shared helpers (`functions/utils/ebayAspects.js`, `src/utils/ebayTemplate.js`, `functions/utils/syncSnapshot.js`, `src/utils/aiGuardrails.js`)**:
  - Added `'does not apply'` and `'not applicable'` to `BRAND_PLACEHOLDER_SET` and description placeholder stripping regexes.
  - Exported `resolveEffectiveItemBrand`, `isBrandRequiredByCategory`, and `stripPlaceholderBrandFromAspects`.
  - Updated `resolveOutpostComparableAspects` and `validateAspectSemantics` to omit placeholder Brand values unconditionally (and suppress manufacturer Brand when `is_custom_jersey` / `is_pickguard_guitar` is set).
- **Sync preview and push enforcement (`functions/utils/syncPreview.js`)**:
  - Updated `resolveCanonicalPushPatch` and `sanitizeImplicitAspectsPatch` to strip placeholder Brand values idempotently so `sync-preview` and `sync-apply` produce matching `payload_hash` values and never propose `"Brand: Unbranded"`.
  - Updated `buildPushPreview` to strip placeholder Brand values from both structured attributes and explicit stored `attributes.ebay_aspects` / `patch.aspects` before merging: optional/unknown categories delete placeholder Brand and record it in `placeholder_removals`; required-Brand categories emit `BRAND_REQUIRED_BY_CATEGORY` (even when Brand is missing/empty) and force `aspects` `default_selected = false`.
  - Updated `executePushWrite` to use `resolveEffectiveItemBrand` for description stripping and strip placeholder Brand unconditionally when `!isBrandRequiredByCategory`.
- **Tests & deploy**: Added `tests/acuna-brand-placeholder-contract.test.js` (`5` tests); full suite `1,423 / 1,423` passing across `287` suites (`0` failures); deployed on `techtrek-outpost` Version ID `1db928aa-9ba6-48a2-b5b1-a61ed33f037c`.

## Reconcile Queue Brand Placeholder Gate Alignment [ACTION ID: AI-004c / SYNC-022c]
- **Root cause**: `functions/api/ebay/reconcile-inventory.js` still gated `classification.placeholder_removals` on `!cleanBrandValue(item?.brand ?? attrsParsed.value?.brand ?? '')`, diverging from `buildPushPreview()` on custom jerseys (`is_custom_jersey`), pickguard guitars (`is_pickguard_guitar`), stored explicit `attributes.ebay_aspects`, and required-Brand categories (`ebay_aspects_required`).
- **Fix (`functions/api/ebay/reconcile-inventory.js`)**: Replaced the legacy `cleanBrandValue` gate with `resolveEffectiveItemBrand`, `isBrandRequiredByCategory`, and `stripPlaceholderBrandFromAspects` from `functions/utils/ebayAspects.js`.
  - Optional/unknown Brand categories with empty effective brand record placeholder Brand aspect keys from live `ebayState.aspects` and stored `attributes.ebay_aspects` in `classification.placeholder_removals` (array of strings matching `ReconcileQueueModal.jsx` rendering).
  - Required-Brand categories suppress `placeholder_removals` and emit `BRAND_REQUIRED_BY_CATEGORY` warning when no real Brand is present on live eBay and either a placeholder exists or effective brand is empty.
  - Preserves existing `SEMANTIC_SPORT_POLLUTION` / `SEMANTIC_TEAM_POLLUTION` handling (Coldplay), placeholder Brand removal (Grayson Allen), and real-brand retention.
- **Tests & deploy**: Added `executeReconcileInventory` regression test in `tests/acuna-brand-placeholder-contract.test.js` (`6/6` passing); full suite `1,424 / 1,424` passing across `287` suites (`0` failures); deployed on `techtrek-outpost` Version ID `4d6db861-8869-45a6-919f-b4eb680bd019`.

## Coldplay Pilot AI Guardrail Gaps [ACTION ID: AI-005 / SYNC-023]
- **Root causes from live Coldplay pilot (`OP-261116-MGUP`, Version ID `4d6db861`)**:
  1. `analyzeTitleTokenChanges` only checked a curated phrase list, warning only about `"framed"` while dropping `"Moon Music"`, `"insert"`, `"display"`, `"COA"`, and silently switching the signed medium from `insert` to `cd`.
  2. Entertainment routing added `Genre`/`Band`/`Franchise` without removing polluted `Sport`/`Team` aspects from live eBay or Reconcile.
  3. Push/pull previews could default-select blank values (e.g., blank `condition_description`) over non-blank counterparts.
  4. Photo extraction conflicts (e.g., `Brand: Parlophone -> Coldplay`, `Genre: Music -> Alternative Rock`) carried no semantic flags.
  5. Fill Blank button count diverged from applied/highlighted counts, accepted vague dimensions (`Custom`, `Custom Display`, `N/A`, `Unknown`), allowed container claims (`Jewel Case`) without photo evidence, and labeled CD inserts as `Album Cover`.
- **Shared guardrail fixes (`src/utils/aiGuardrails.js`)**:
  - Exhaustive `analyzeTitleTokenChanges`: expanded phrases and record token checks, preserved dropped Title-Case phrases (e.g., `"Moon Music"`), flagged remaining dropped tokens, and added `detectSignedMedium` emitting hard warning `TITLE_SIGNED_MEDIUM_CHANGED` (`requires_acknowledgement: true`).
  - `classifySemanticAspectRemovals`: removes polluted `Sport`/`Team` aspects on music/entertainment items when Outpost emits `Genre`/`Band`/`Franchise` (sports items untouched) and returns identical `semantic_removals` arrays for both `buildPushPreview` and `executeReconcileInventory`.
  - `BLANK_OVERWRITE_GUARDED_FIELDS` / `isBlankSyncFieldValue`: prevents default-selecting blank `title`, `description`, `condition_description`, or `aspects` over non-blank values and emits `BLANK_OVERWRITE` warning in both `buildPushPreview` and `buildPullPreview`.
  - Semantic conflict flags in `evaluateExtractionConflicts`: flags `Brand` matching artist/band/franchise as `SEMANTIC_BRAND_IS_ARTIST` and entertainment `sport_genre` changes as `SEMANTIC_GENRE_CHANGE` (current vs proposed), plus `unmeasuredFields` tracking for vague dimensions.
  - Added `isVagueDimensionValue`, `cleanDimensionValue`, `isContainerClaim`, `hasContainerPhotoEvidence`, and `deriveSignatureLocationFromItemType`.
- **Sync, extraction, and UI updates**:
  - `functions/utils/syncPreview.js` & `functions/api/ebay/reconcile-inventory.js`: wired `classifySemanticAspectRemovals` (including `executePushWrite`) and `BLANK_OVERWRITE` guard; exposed `classification.semantic_removals`.
  - `functions/utils/itemTypeSchema.js`, `functions/utils/extractionNormalizer.js`, `src/utils/itemFormMapper.js`, `functions/api/ai/generate-ebay-details.js`: added `'CD Insert'` preset, stripped vague dimensions, gated container claims on photo evidence, derived `CD Insert` signature location from insert context, added `computeFillBlankPlan` single source of truth, and expanded AI title diff context and vision prompt rules.
  - `src/components/listing/WorkspaceAiPanel.jsx`, `src/components/listing/PhotoDropExtractor.jsx`, `src/components/sync/SyncDiffModal.jsx`, `src/components/sync/ReconcileQueueModal.jsx`: added title hard-warning acknowledgement checkbox disabling Apply, Fill Blank count parity via `computeFillBlankPlan`, inline semantic conflict flags and unmeasured dimension notices, and `Semantic removals` pills.
- **Tests & deploy**: Added `tests/ai-005-coldplay-guardrails.test.js` (`6` ATs); updated Coldplay Reconcile assertion in `tests/acuna-brand-placeholder-contract.test.js` to verify `semantic_removals` includes `'Team'`. Full suite `1,430 / 1,430` passing across `288` suites (`0` failures); lint PASS (`277` files syntax-checked, `292` files em-dash scanned, `0` errors); build PASS; deployed on `techtrek-outpost` Version ID `7d04d2d1-f9e9-4f5d-89e7-4594e60cada1`. No live eBay pushes executed.

## D1 Retention Pruning, Diff Compaction, DB Health & Known Non-Persistence [ACTION ID: DB-RET-001 / SYNC-024]
- **Defect 1 root cause (`outpost-db` 500 MB cap)**: `sync_reconcile_items` reached `4,547` rows / `447.17 MB` (~94% of `498.36 MB` DB; avg `100.4 KB/row`) because `diff_json` stored duplicated `fields`, `unchanged_fields`, and full HTML `description` copies inside `three_way_fields` (~144.5 MB/day on 30-min cron). Webhooks were secondary (`webhook_events`: `5,736` rows / `1.09 MB`; `ebay_webhook_events`: `5,732` rows / `2.38 MB`).
- **Compaction at write time (`functions/api/ebay/reconcile-inventory.js`)**: `compactReconcileDiffPayload()` drops duplicated `fields` and `unchanged_fields` arrays and strips raw HTML/object blobs from `three_way_fields` and `changed_fields` (preserving `cert_number`/`authenticator` values read by `attentionEngine.js` `d1_only` checks and storing lengths for large fields).
- **Retention pruning (`functions/utils/dbRetention.js`, `src/worker.js`)**: Bounded static-parameterized `pruneDatabaseRetention()` invoked on both 30-minute and nightly 6 AM ET scheduled crons:
  - `sync_reconcile_runs` + `sync_reconcile_items`: keep latest `10` runs (`5` with compacted `diff_json`, older rows stripped to `diff_json = NULL`); delete runs/items older than `7` days (always keeping latest `10` runs).
  - `webhook_events`: verified processed / `test_notification_ok` `MARKETPLACE_ACCOUNT_DELETION` kept `7` days; all other rows kept `30` days.
  - `ebay_webhook_events`: processed `MARKETPLACE_ACCOUNT_DELETION` (`processed = 1`) kept `7` days; all other rows kept `30` days.
  - `outpost_sync_history` & `detection_runs`: kept `30` days.
  - `attention_items`: `resolved`/`dismissed` kept `90` days; `open` and `snoozed` never pruned.
  - Never pruned: `sync_audit`, `ebay_sync_snapshots`, `auction_items`, `auction_sales`, `auction_invoices`, `auction_comps`, `market_comps`, `listing_traffic`, `ebay_orders`, `ebay_order_fulfillments`, `ebay_payouts`, `ebay_post_order_cases`, `ebay_fee_reconciliations`, `ebay_reconciliation_fee_lines`.
- **Admin DB health visibility (`functions/api/admin/stats.js`, `src/components/AdminView.jsx`)**: Read-only `db_health` payload (`database_size_bytes`, `limit_bytes` = `500_000_000`, `headroom_bytes`, `usage_pct`, `status`: `ok`/`warning`/`critical` at 70%/85%, per-table row counts + payload MB, retention policy). Structured JSON warning logged at `>= 70%`.
- **Defect 2 (`condition_description` known non-persistence)**: Shared `isConditionDescriptionUnsupported()` and `evaluateConditionDescriptionNonPersistence()` in `functions/utils/syncSnapshot.js` classify missing/blank or `NEW*` condition enums (with blank eBay `condition_description`), verified `EBAY_WRITE_NOT_PERSISTED` audit/read-back rows, and user dismissals (`_dismissed_fields` / `_non_persistent_fields` keyed to `outpost_hash`, preserved across `buildEstablishBaselineStatement` until Outpost text changes) as `known_non_persistence` instead of conflict or safe addition. Wired into `syncPreview.js` (read-back persists `_non_persistent_fields`), `reconcile-inventory.js` (loads existing `EBAY_WRITE_NOT_PERSISTED` audit rows), `attentionEngine.js` (`reconcile_conflict_or_error` excludes conflicts limited to `known_non_persistence`), `ReconcileQueueModal.jsx`, and `SyncDiffModal.jsx`.
- **Zero D1 schema migrations / zero new routes / zero new npm dependencies**: `outpost-db` remains at `43` tables, `src/worker.js` remains at `150` routes. No live eBay pushes executed.

## AI-008 Tranche 1: Critical Guardrails (Issues 1-6) [ACTION ID: AI-008-T1]
- **Plan artifact**: [ai-008-tranche-1-critical.md](file:///e:/TechTrekGT/outpost/docs/_plans/ai-008-tranche-1-critical.md) (left untouched per `outpost/.gitignore:1`).
- **Issue 1 (Full Optimizer title token dropping)**: Added `collectVerifiedTitleTokens`, `detectInventedSizeTokens`, and `validateOptimizerTitle` in `src/utils/aiGuardrails.js`; removed generic `${auth} COA` fallback in `formatAuthToken` (`src/utils/platformListingRules.js`). `generateAiPlatformListing` hard-rejects with HTTP `422` (`TITLE_VERIFIED_TOKEN_MISSING`, `TITLE_INVENTED_SIZE`, `TITLE_GENERIC_COA_FORBIDDEN`) returning `quarantined_proposals.title`; `title_suggestions` filters failing candidates into `rejected_candidates` before backfill.
- **Issue 2 (Fill Blank conflict/blocked writes & canonical specs)**: Added `canonicalizeSpecsSingleValue` (`CANONICAL_SPEC_KEYS`, duplicate & non-canonical key quarantine) in `src/utils/aiGuardrails.js`; tightened `computeFillBlankPlan` / `applyExtractionToForm` (`src/utils/itemFormMapper.js`) to emit `quarantinedFields` and never overwrite non-blank targets or `cert_verification_url` when conflicted/blocked; `PUT /api/items/:id` rejects duplicate canonical keys (`400 SPECS_DUPLICATE_KEY`) and Fill Blank calls targeting non-blank fields (`409 FILL_BLANK_NON_BLANK_TARGET`).
- **Issue 3 (Cert/name OCR leakage & false verification)**: Added `stripUnverifiedCertAndTrackingTokens`, `stripVerificationClaims`, and `isCertVerificationEligible` in `src/utils/aiGuardrails.js`. `extractItemDetailsFromPhotos` scans all text fields (title, description, condition headers/notes, features, specs), strips stray cert/tracking tokens and verification claims when ineligible, and flags `AUTH_PHOTO_UNINSPECTED`, `CERT_OCR_MISMATCH`, and `NAME_OCR_MISMATCH` in `quarantined_fields` while withholding `cert_number`, `cert_verification_url`, `auth_type`, and `authenticator`. `PUT /api/items/:id` rejects `cert_verified = true` on empty/placeholder certs (`400 CERT_VERIFIED_REQUIRES_CERT_NUMBER`).
- **Issue 4 (Authenticator/tier immutability & hologram-only non-COA)**: Added `AUTH_IMMUTABLE_FIELDS`, `isHologramOnlyTier`, and `formatChildCertsForIncluded` in `src/utils/aiGuardrails.js`; expanded `snapAuthType` (`functions/utils/extractionNormalizer.js`) to preserve `Hologram Only` and `Sticker Only` tiers and route `child_certs[]` into `included_in_sale`. Fill Blank and optimizer paths quarantine mutations with `AUTH_IMMUTABLE_BY_AI` / `AUTH_TIER_IMMUTABLE`; `PUT /api/items/:id` rejects AI-mode changes to existing `authenticator`/`auth_type` with `409 AUTH_IMMUTABLE_BY_AI`; HTML templates never emit `COA` or `Certificate of Authenticity` for hologram-only tiers.
- **Issue 5 (Sealed/new overclaim gating)**: Added `SEALED_CLAIM_RE`, `isCanonicalNewCondition`, `hasSealedPackagingEvidence`, `containsUnsupportedSealedClaim`, and `stripSealedClaims` in `src/utils/aiGuardrails.js`. Replaced `"sealed inside"` packaging copy with `"packed inside"` in `src/utils/ebayTemplate.js` and `src/utils/platformListingRules.js`; removed `"BRAND NEW SEALED"` default example from the vision prompt (`functions/api/ai/generate-ebay-details.js`); stripped/quarantined unsupported sealed claims across extraction, scoped/platform AI, and flagged `SEALED_CLAIM_UNSUPPORTED` (default unchecked) in `buildPushPreview`.
- **Issue 6 (Description template overclaims & downgrade protection)**: Added `resolveStorePolicyEvidence` (defaulting `smokeFreeVerified` and `climateControlledVerified` to `false` unless explicit store toggle or item flag is true), `detectPlaceholderInCopyWhenCertExists`, and `evaluateDescriptionDowngrade` in `src/utils/aiGuardrails.js`. Updated `generateEbayListingHtml` (`src/utils/ebayTemplate.js`) and `platformListingRules.js` to emit authentication/storage claims only when evidenced. `buildPushPreview` sets `blocked_by_guard: true` (`CERT_PRESENT_PLACEHOLDER_COPY`) and defaults `description` unchecked on `DESCRIPTION_MATERIAL_DOWNGRADE` or `SEALED_CLAIM_UNSUPPORTED`. `POST /api/ebay/sync-apply` independently re-checks both guards and rejects with HTTP `409` (`CERT_PRESENT_PLACEHOLDER_COPY` or `DESCRIPTION_DOWNGRADE_ACK_REQUIRED` unless `acknowledge_description_downgrade: true`).
- **UI surfacing**: Updated `src/components/listing/WorkspaceAiPanel.jsx` (`workspace-ai-quarantine-notice` for quarantined fields and filtered title candidates), `src/components/listing/PhotoDropExtractor.jsx` (`extractor-quarantined-fields`), and `src/components/sync/SyncDiffModal.jsx` (`sync-diff-blocked-guard` banner disabling Push when `blocked_by_guard` and `description` is selected, plus `sync-diff-downgrade-ack` / `sync-diff-downgrade-ack-checkbox` sending `acknowledge_description_downgrade: true` only after explicit confirmation).
- **Zero D1 schema migrations / zero new routes / zero new npm dependencies**: `outpost-db` remains at `43` tables, `src/worker.js` remains at `150` routes. Zero live eBay pushes executed.

## AI-008 Tranche 2: High Guardrails (Issues 7-13) [ACTION ID: AI-008-T2]
- **Plan artifact**: [ai-008-tranche-2-high.md](file:///e:/TechTrekGT/outpost/docs/_plans/ai-008-tranche-2-high.md) (left untouched per `outpost/.gitignore`).
- **Issue 7 (Aspect combobox corruption & Bears helmet `Player` aspect)**: Added `detectAspectValueCorruption`, `resolveCanonicalAspectKey`, and `splitMultiAspectValues` in `src/utils/ebayAspectsForm.js` (checking mangled hyphen spacing like `Black-Raven` vs `Black - Raven` before collapsed CamelCase like `MikeSingletary`, `MoisesBallesteros`, `TumblerHugger`; preserving legitimate multi-word and hyphenated values). Added `ebay_aspects_cleared` tombstone (`functions/utils/itemTypeSchema.js`, `src/components/ListingCopyModal.jsx`, `mergeAspectPrefill`, `resolveOutpostComparableAspects`) so clearing `Genre: Other` persists across reloads. Updated `src/components/listing/EbayAspectFields.jsx` for multi-signer `|` editing and inline corruption errors; `buildPushPreview` flags `ASPECT_VALUE_CORRUPT` (`aspects.default_selected = false`) and `POST /api/ebay/sync-apply` returns HTTP `409` unless acknowledged.
- **Issue 8 (Container/framing/included/quantity overclaims)**: Expanded `src/utils/aiGuardrails.js` with `TYPED_ITEM_CLAIM_PATTERNS`, `DEFAULT_EXCLUDED_PROPS_NOTE`, `detectUnsupportedContainerOrPropClaims` (fixing `isBat` so `"Baseball Bat"` is recognized as a bat while rejecting `bat stand` on non-bat items), and `deriveEvidencedQuantity`. Updated `src/utils/itemFormMapper.js` to scan `media_format` and clear (never partially mangle) unverified container values like `Jewel Case + CD`; updated `src/utils/ebayTemplate.js` to emit the default not-included prop note when props/stands/frames are not explicitly included.
- **Issue 9 (Team/Sport/Genre pollution at write time & server-side Brand omission)**: Separated `CONTROLLED_LEAGUES` (`NFL`, `NBA`, `MLB`, `NHL`, `UFC`, `WWE`, `NASCAR`, `F1`, etc.) from `CONTROLLED_SPORTS` (`MMA` remains a sport) and added `isControlledLeague`, `isPlaceholderGenreValue`, `cleanGenreValue`, and `enforceWriteTimeAspectSemantics` in `src/utils/aiGuardrails.js`. Updated `functions/utils/ebayAspects.js` (`normalizeExplicitAspects`, `resolveOutpostComparableAspects`), `functions/api/ebay/tokenHelper.js` (exported `buildInventoryAspects` and `buildEbayItemSpecificsList` using `resolveEffectiveItemBrand` / `isBrandRequiredByCategory`), `POST /api/items`, `PUT /api/items/:id` (HTTP `400 SEMANTIC_ASPECT_POLLUTION`), `create-listing.js`, `revise-item.js` (with `parseAttributesObject`), and `sync-apply.js` (HTTP `409`).
- **Issue 10 (Signed medium/location drift)**: Added `SIGNATURE_LOCATIONS_BY_CATEGORY` and `getAllowedSignatureLocations` in `functions/utils/itemTypeSchema.js` (strictly restricting `Barrel` to bats), `SIGNED_MEDIUM_LOCKED_FIELDS` and `validateSignatureLocationForCategory` in `src/utils/aiGuardrails.js`, category-aware `snapSignatureLocation` in `functions/utils/extractionNormalizer.js`, locking in `src/utils/itemFormMapper.js`, and HTTP `409 SIGNED_MEDIUM_LOCKED` on AI writes in `PUT /api/items/:id`.
- **Issue 11 (Condition description non-persistence & O5)**: Updated `evaluateConditionDescriptionNonPersistence` (`functions/utils/syncSnapshot.js`) and `functions/utils/syncPreview.js` to attach `non_persistence_reported_once: true` and `requires_owner_decision: 'O5'` metadata without auto-altering condition enums.
- **Issue 12 (Partial apply on push error reporting)**: Split `createOrReplaceInventoryItem` and `updateOffer` in `executePushWrite` (`functions/utils/syncPreview.js`) into separate `try/catch` phases (`offerPayload && inventoryWriteOk` so failed Inventory writes never mutate Offer or retry-spam 429s). Expanded read-back checks across all 7 pushable fields (`title`, `condition_description`, `description`, `aspects`, `current_list_price`, `quantity`, `image_urls`), returning `status: 'partial'`, `applied_fields`, `failed_fields`, `unpersisted_fields`, `per_field_status`, and `retry_guidance`. Wired HTTP `207` partial responses in `sync-apply.js` and `revise-item.js`, error metadata preservation in `src/utils/auctionApi.js`, and per-field partial summary + `Retry Failed Fields` button in `src/components/sync/SyncDiffModal.jsx`.
- **Issue 13 (Reconcile `push_available` 21 split & bulk push block)**: Exported `computePushAvailableBreakdown` in `functions/api/ebay/reconcile-inventory.js` returning mutually exclusive primary buckets summing to `total` (`safe_additions`, `placeholder_removals`, `warnings`, `known_non_persistence_only`) on both POST reconcile and GET latest/historical runs (`summary_json`, zero schema migration). Added split strip and disabled warned checkboxes in `src/components/sync/ReconcileQueueModal.jsx`, and HTTP `409 BULK_PUSH_BLOCKED_BY_WARNING` in `functions/api/ebay/sync-apply.js`.
- **Zero D1 schema migrations / zero new routes / zero new npm dependencies**: `outpost-db` remains at `43` tables, `src/worker.js` remains at `150` routes. Zero live eBay pushes executed.

## AI-008 Tranche 3: Medium Guardrails (Issues 14-22) [ACTION ID: AI-008-T3]
- **Status**: Implemented Issues 14-21 with Issue 22 closed as an eBay API limitation (Outpost-only COGS or manual Seller Hub). Zero D1 schema migrations (`43` tables), zero route changes (`150` routes), zero new npm dependencies, zero live eBay pushes executed.
- **Plan artifact**: [ai-008-tranche-3-medium.md](file:///e:/TechTrekGT/outpost/docs/_plans/ai-008-tranche-3-medium.md) (left untouched per `outpost/.gitignore`).
- **Implementation summary**:
  - **Issue 14 (Vague dimensions)**: Tightened `isVagueDimensionValue` in `src/utils/aiGuardrails.js` to require measured numeric dimensions; AI-mode `PUT /api/items/:id` coerces vague dimensions to `''` with `dimensions_unmeasured: true`.
  - **Issue 15 (Ink brand/color locking)**: Added `INK_LOCKED_FIELDS` and `isInkBrandInferredWithoutEvidence` in `src/utils/aiGuardrails.js`; AI-mode `PUT /api/items/:id` returns HTTP `409 INK_FIELD_LOCKED` on mutation of non-blank `ink_color`/`ink_brand`.
  - **Issue 16 (Category misclassification)**: Added `CATEGORY_FAMILY_RULES` and `checkCategoryFamilyMismatch` (advisory only; never auto-mutates `category_id`).
  - **Issue 17 (Internal/Pristine Lot ref stripping)**: Added `INTERNAL_FIELD_DENYLIST` and `stripInternalRefsForBuyer` in `src/utils/aiGuardrails.js` and extended `stripInternalTrackingNotes` in `src/utils/ebayTemplate.js` to strip Pristine Lot, `Inv #`, `Bin`, and `SKU` refs while preserving verified cert numbers.
  - **Issue 18 (Comps sibling leakage)**: Added pure helper `src/utils/compsQuery.js` (`buildIdentityOnlyCompsQuery`, `isSiblingCompLeakage`).
  - **Issue 19 (Title token normalization)**: Added `TITLE_FILLER_TOKENS`, `normalizeTitleToken`, `normalizeTitleForTokenCompare`, and `shouldRequireCoaToken` in `src/utils/aiGuardrails.js`.
  - **Issue 20 (Pull overwrite risk & BottleBuddies guard)**: Added `PULL_PENDING_REVIEW_SKUS` (`OP-261023-JMXA`) and `isPullPendingReviewRequired`; updated `buildPullPreview` (`functions/utils/syncPreview.js`) to keep photos-only (`image_urls`) default and never default-select pending-review items; updated `functions/api/ebay/sync-apply.js` to reject unacknowledged pulls with HTTP `409 PULL_PENDING_REVIEW_REQUIRED`.
  - **Issue 21 (Count/display integrity)**: Preserved single-source-of-truth count parity across Fill Blank, Reconcile breakdown, and status tabs.
  - **Issue 22 (Your cost / COGS)**: Closed as eBay API limitation; zero eBay API write paths added.
- **Tests & deploy**: Added `tests/ai-008-tranche-3-medium.test.js` (`8` tests covering `F14a`-`F22a`). Full suite `1,475 / 1,475` passing across `292` suites (`0` failures); deployed on `techtrek-outpost` Version ID **`dd3c76cf-2150-4620-8885-62587b3500bb`**.

## AI-008 MUSE HOLD Remediation [ACTION ID: AI-008-MH]
- **High 1 / Issue 3 (Server-side auth-photo inspection gate)**: Added `hasInspectedAuthPhotoType` and hardened `summarizePhotoCoverage` and `isCertVerificationEligible` in `src/utils/aiGuardrails.js` so circular `auth_photo_inspected: true` claims on front-only, partial, empty, or negated `photo_types` are rejected server-side (`auth_photo_claim_rejected: true`, `auth_photo_inspected: false`). Updated `extractItemDetailsFromPhotos` in `functions/api/ai/generate-ebay-details.js` to reject non-visibility `photo_evidence.cert_number` notes, compute `certWithheld` before `verificationEligible`, pass `certWithheld` and `nameMismatch` into `isCertVerificationEligible`, and emit `AUTH_PHOTO_UNINSPECTED` while stripping unverified cert tokens across all fields.
- **High 2 / Issue 6 (Expanded placeholder detectors)**: Expanded `TEMPLATE_PLACEHOLDER_PATTERNS` and `detectPlaceholderInCopyWhenCertExists` in `src/utils/aiGuardrails.js` to catch `"Cert # not recorded"`, `"Certificate number not recorded"`, `"Certification: Not recorded"`, `"No cert number recorded"`, `not on file` / `not provided` / `not available` / `unrecorded`, HTML `<li>` variants, and inline tag splits (e.g. `<strong>Cert #</strong> not recorded`) by scanning both raw HTML and tag-stripped plain text.
- **Issue 7 (BottleBuddies Brand false-positive & Genre: Other push preview flag)**: Added `'bottlebuddies'` to `LEGIT_CAMEL_TOKENS` and exact case-insensitive canonical `recordValue` bypass in `detectAspectValueCorruption` (`src/utils/ebayAspectsForm.js`). Mapped `brand` (and `team`/`band`/`franchise` in `sync-apply.js`) to canonical item/attribute values in `functions/utils/syncPreview.js` and `functions/api/ebay/sync-apply.js`. Added `PLACEHOLDER_GENRE_ASPECT` warning check in `buildPushPreview` (`functions/utils/syncPreview.js`) flagging placeholder `Genre` values (e.g. `Genre: Other`) with `severity: 'warning'`, `aspects.default_selected = false`, and inclusion in `classification.warnings`.
- **Issues 9, 15, 19 guards**: Preserved write-time semantic Genre/Brand stripping and Sport/Team/League blocking (Issue 9). Wired `isInkBrandInferredWithoutEvidence` into `extractItemDetailsFromPhotos` (`INK_BRAND_UNSUPPORTED` quarantine when signature photo evidence is absent) and made `INK_LOCKED_FIELDS` check case-insensitive in `PUT /api/items/:id` (Issue 15). Applied `normalizeTitleForTokenCompare` inside `validateOptimizerTitle` for `&` <-> `and` equivalence (Issue 19).
- **Issue 18 (`POST /api/comps/refresh` `dry_run` note, out of edit scope)**: Verified `functions/api/comps/pricing.js` reads only `item_id`, `query`, and `force` (it does not honor `dry_run: true`). It preserves cooldown cache hits and records `PULL_EBAY_COMPS` audit rows with `result: 'no_changes'` and `irreversible_reason: 'Comps fetched (preview): ...'`, leaving audit history intact.
- **Issue 21 (`listed_counts` labeling note, out of edit scope)**: Documented exact `getListedCountsBreakdown()` semantics in `functions/api/ebay/reconcile-inventory.js`: `listed_total` counts `status = 'Listed'` excluding tied `bundle_parent_id` children; `listed_with_ebay_id` and `listed_without_ebay_id` partition `listed_total`; `push_sku_eligible` counts all `status IN ('Listed', 'Available', 'Draft')` rows with a non-empty `ebay_listing_id`. These counts must remain distinctly labeled.
- **Verification & deploy**: Added `tests/ai-008-muse-hold-remediation.test.js` (`7` tests). Zero D1 migrations, zero route changes, zero new dependencies, zero live eBay pushes executed. Deployed on `techtrek-outpost` Version ID **`c9bea44c-776c-46c2-a172-d76f463317b7`** (superseding `dd3c76cf-2150-4620-8885-62587b3500bb`).

## AI-008 MUSE HOLD 2 Remediation [ACTION ID: AI-008-MH2]
- **High 1 / Issue 3 (2-photo auth-gated extract)**: Updated `extractItemDetailsFromPhotos` in `functions/api/ai/generate-ebay-details.js` so `certFillBlocked = !coverage.auth_photo_inspected`, ensuring `cert_fill_blocked=true` and `cert_withheld=true` whenever an auth photo is not inspected even when `parsed.cert_number` is empty.
- **Issue 15 (Ink brand/color inference & case-only no-op)**: Added `isInkColorInferredWithoutEvidence` and `isInkChangeCaseOnly` to `src/utils/aiGuardrails.js` and wired both into `extractItemDetailsFromPhotos` (`functions/api/ai/generate-ebay-details.js`) so inferred `ink_color` and `ink_brand` without signature photo evidence are suppressed and quarantined (`INK_COLOR_UNSUPPORTED` / `INK_BRAND_UNSUPPORTED`), and case-only ink changes preserve existing record casing as a no-op.
- **Issue 21 (`listed_counts` verification)**: Updated `getListedCountsBreakdown` in `functions/api/ebay/reconcile-inventory.js` to include `Listed` bundle children (removing the `!r.bundle_parent_id` filter) so `listed_total` reconciles with `status_counts.Listed` (e.g., `30` when `29` have eBay IDs and `1` Listed bundle child `OP-261107-S3G9` has no eBay ID), `listed_without_ebay_id` reports `1` with `OP-261107-S3G9` named in `excluded_items`, `data_warnings`, and `push_sku_ineligible`, and `push_sku_eligible` stays `29`.
- **Issue 15 (`PUT /api/items/:id` `dry_run` case-only no-op)**: Imported `isInkChangeCaseOnly` in `functions/api/items/[id].js` and preserved stored `ink_color` casing before audit diffing so case-only `ink_color` inputs (e.g., `"black"` or `"BLACK"` against stored `"Black"`) return `no_changes: true` without listing `ink_color` as changed, while real color changes still diff normally. Zero D1 migrations, zero route changes, zero live eBay pushes executed. Deployed on `techtrek-outpost` Version ID **`b2b156d2-32f0-4122-811e-074eb67ec49c`** (superseding `5e907447-59b2-468a-a32b-6f62df4cdbe8`).

## One Listing Surface (Tranche 1) [ACTION ID: UI-026]
- **Merged single Listing tab (`src/components/edit/EditTabListing.jsx`)**: Consolidated the former Listing tab, deleted `src/components/ListingCopyModal.jsx` (Listing Workspace modal), and editable price controls from `Pricing & Profit` into one Listing tab with three explicit sections:
  1. **Copy (`listing-section-copy`)**: Read-only verified record summary (edit on Details), single `Regenerate with AI` toggle opening `WorkspaceAiPanel` (4 contractual scopes, preview before apply), 5-channel switcher (`eBay`, `Facebook`, `Mercari`, `Whatnot`, `Reverb`), `EbayTitleBuilder`, description/condition details/specs/features/included/listing window/policy copy drawer, `EbayCategoryPicker`, condition descriptors (`data-fix-anchor="fix-anchor-condition"`), `EbayAspectFields`, and `ListingPreviewPane`.
  2. **Price (`listing-section-price`)**: Editable Listing Price with explicit source badge (`Source: ...`), single canonical Suggested Price with plain-language basis (`resolveSingleSuggestedPrice`), Floor with break-even and safety spread, read-only Landed COGS (edited on `Pricing & Profit`), Buy-It-Now Target, shipping/label/margin/ad-rate controls, inline `EditTabComps`, and read-only channel net comparison.
  3. **Channels & Push (`listing-section-channels`)**: Single `Push to eBay` button (with plain-text preview-before-apply explanation), sync status lines (`Description`, `Item Specifics`, `Condition Description`), eBay pairing/relist/migrate/pull controls, `CrossChannelSyncBar`, `PlatformListingsCard`, `BundleTieCard`, and marketplace quick links.
- **Channel listing price fallback & source labeling (`src/utils/listingPrice.js`)**: Pure ESM `resolveListingPriceWithSource()` resolves `platform_listings` -> `buy_it_now_price` -> `original_list_price` -> `current_list_price` -> `suggested_list_price` (treating `''`, `null`, `undefined`, and `<= 0` as absent) so Listed items never show a blank price and always label the resolved source (e.g. McGriff `OP-260727-PBHM` displays `114.99` labeled `Source: Current listing price`).
- **Single Save & single Push buttons**: `EditModalFooter.jsx` hosts the sole `Save to Outpost` button (plainly stating it writes to Outpost only and never changes live eBay listings); `EditTabListing.jsx` hosts the sole `Push to eBay` button (plainly stating nothing changes on eBay until confirmed via `SyncDiffModal`).
- **Removed modal & entry-point routing**: Deleted `src/components/ListingCopyModal.jsx`; removed `copyModalItem` state and `onOpenCopyModal` modal launcher from `InventoryHubView.jsx`, `EditItemModal.jsx`, and `EditModalFooter.jsx`. All former Workspace entry points (`InventoryGridRow.jsx`, `PricingCardGrid.jsx`, `EditTabDetails.jsx`, `EditTabFinancials.jsx` read-only price snapshot, `completenessFixMap.js`, `attentionHelpers.js`) route directly to `tab: 'listing'`.
- **No backend / API / D1 changes**: Zero `functions/*` or `src/worker.js` modifications, zero D1 migrations, zero live eBay pushes executed. Deployed on `techtrek-outpost` Version ID **`4fe26ecf-ccc3-4b5a-9b51-45c6c88416cd`**.

## One Price Story (Tranche 2)

- **Single Suggested Price source of truth (`src/utils/listingPrice.js`)**: `resolveSingleSuggestedPrice` and `extractMarketPriceContext` resolve the single Suggested price and plain-language basis (without duplicating `based on`) across `EditTabListing.jsx`, `EditTabFinancials.jsx` (`financials-suggested-snapshot`), `EditTabComps.jsx` (`comps-suggested-basis`), `MarketPositionCard.jsx` (`market-position-suggested-basis`), `AttentionView.jsx` (`review_price_change`), and `InventoryGridRow.jsx` (row tooltip and display value).
- **Collapsed price story & non-competing labels**: `EditTabListing.jsx` renders the single `Suggested Price` with plain-language basis alongside `Floor ($)`, `Cost-plus target`, `Market median (landed)`, and `Market range`. `MarketPositionCard.jsx` uses `Market range (landed, p25 / p75)` and `At target:` (no `Suggested / Floor` or `At suggested:`). `FacebookListingPanel.jsx` uses `Use Local Target` (no `Use Suggested`). `userSettings.js` labels the stored column `Stored Target List`.
- **Strict basis separation**: `EditTabComps.jsx` labels `Sold Average (landed)`, `Sold Median (landed)`, and `Active Average (price-only)`. `LiveCompsMarginDrawer.jsx` derives `medianBasisKind` (`landed` when `soldCount > 0`, else `price-only`) and uses it identically in both the median readout and `Use Median` button applying `compsSummary.median`.
- **Sold vs active separation**: sold comps and active comps are counted and labeled separately, and zero sold comps is stated plainly (`no sold comps`).
- **Source labels are owner-friendly** (for example `Source: Current listing price`) instead of raw field names.
- **Deleted `src/components/edit/ListingCopySections.jsx`** and removed its stale imports from `tests/item-modal-tab-consolidation.test.js` and `tests/listing-workspace-tranche1.test.js`. Deployed on `techtrek-outpost` Version ID **`d5cf5381-a4bf-425d-8a6f-a808bc2f816f`**.

## Full Optimize Never Hard-Errors (Tranche 3)

- **Single retry with hard constraints (`functions/api/ai/generate-ebay-details.js`)**: When `scope: 'full_optimize'` fails `TITLE_VERIFIED_TOKEN_MISSING`, `generateAiPlatformListing` retries title generation once with the missing verified tokens passed as mandatory hard constraints. If the retry restores all verified tokens, the updated title is returned with `title_retry_succeeded: true`.
- **Graceful title fallback & partial diff**: If the retry still drops a verified token (or if another title guard such as `TITLE_INVENTED_SIZE` or `TITLE_GENERIC_COA_FORBIDDEN` triggers), Full Optimize keeps the baseline title unchanged, returns the rest of the valid AI diff with HTTP 200, and attaches a plain owner-facing note in `guard_notes` (for example `Title kept, AI draft dropped cert/tier/color.`). Direct `mode: 'platform_listing'` callers preserve strict HTTP 422 behavior unless `_gracefulGuardFallback` is set.
- **Structured observability**: Every retry success (`retry_succeeded`), kept-title fallback (`fallback_kept_title`), and partial-diff guard note (`partial_diff_guard_note`) emits a structured JSON log with `correlation_id` and outcome.
- **Plain owner-facing UI copy (`WorkspaceAiPanel.jsx` & `EditTabListing.jsx`)**: Renders `guard_notes` in an amber notice (`workspace-ai-guard-notes`), removes raw `[{qf.reason_code}]` tags from quarantine rows, and strips raw HTTP status codes and internal guard codes from error/note text via `sanitizeOwnerAiCopy` / `sanitizeOwnerAiMessage`. Deployed on `techtrek-outpost` Version ID **`e6c0382f-8e93-47ff-a933-5870a6fef652`**.

## Overlap and Correctness Sweep (Tranche 4A: 4a, 4e, 4f)

### Single Owner Surfaces

- **(4a) One health story per item**: Single owner surface is `functions/utils/listingCompleteness.js` (`computeListingCompleteness`, `deriveReadinessFromCompleteness`, `getAttentionHealthAlerts`, `getCompletenessExcludedFields`).
- **(4e) Dashboard vs Reports vs Attention counts parity**: Single owner surface is `functions/api/ebay/reconcile-inventory.js` (`getListedCountsBreakdown`). Shared UI component is `src/components/ui/ListedCountsBadge.jsx`.
- **(4f) `days_on_market` calculation**: Single owner surface is `functions/utils/auction.js` (`computeDaysOnMarket`).

### Details

- **(4a) Shared health checklist & explicit exclusions**:
  - `computeListingCompleteness()` emits `score_label: 'Listing completeness'`, `excluded_fields`, `excluded_note`, and `health_checks` alongside the 0-100 score and category deductions.
  - `src/utils/listingReadiness.js` (`computeListingReadiness`) delegates directly to `deriveReadinessFromCompleteness(computeListingCompleteness(item, options))`.
  - `functions/utils/attentionEngine.js` caches one `computeListingCompleteness` evaluation per listed item per detection run (`getSharedCompleteness`) and drives `missing_package_weight_dims`, `missing_storage_location`, `missing_cert_on_signed`, `missing_ebay_title`, and `listing_specifics_incomplete` from that single result.
  - When `track_shipping_package` is ON (default), blank weight/dimensions/outbound estimate deduct below 100%; when OFF, the score re-normalizes over 90 active points under the label `Listing completeness` and plainly notes that shipping/package fields (weight, dimensions, outbound estimate) and storage location are excluded. Storage location is always excluded from the 0-100 score and stated plainly in `CompletenessBreakdownCard.jsx` (`data-testid="completeness-excluded-note"`), `EditModalSummaryBar.jsx`, `EditTabNav.jsx`, `InventoryGridRow.jsx`, and `PricingCard.jsx`.
- **(4e) Canonical `listed_counts` parity**:
  - `GET /api/dashboard`, `GET /api/attention`, `GET /api/reports/tax`, and `GET /api/reports/non-vine-pnl` all return `listed_counts` from `getListedCountsBreakdown(db, userId)` (matching `GET /api/items/enriched`, `GET /api/sync/settings`, and Reconcile).
  - On Dashboard, `inventory.listed_items` equals `listed_counts.listed_total` (e.g. `30`), `channels_summary.ebay_active` equals `listed_counts.listed_with_ebay_id` (e.g. `29`), and the Aging Radar subtitle notes when bundle children are excluded.
  - `DashboardView.jsx`, `TaxReportModal.jsx` (Reports), and `AttentionView.jsx` render the shared `ListedCountsBadge` showing total, with eBay ID, without eBay ID, and named bundle children (e.g. `OP-261107-S3G9 (bundle child)`).
- **(4f) Dynamic `days_on_market` computation**:
  - `computeDaysOnMarket(item, referenceDate)` computes UTC calendar-day elapsed duration from `date_listed` for Listed items (never returning stale stored `0`; for Fred McGriff bat `OP-260727-PBHM` listed `2026-11-15`, `43` days on `2026-12-28`).
  - Wired into `GET /api/items/enriched` (including live SQL sorting for `days_on_market` / `days_in_inventory`), `GET /api/items`, `GET /api/items/:id`, `PUT /api/items/:id` (for `Listed` updates), `GET /api/dashboard` (`stagnant_listings`), `computeAgingDecaySuggestion()`, and `InventoryGridRow.jsx`.

## Overlap and Correctness Sweep (Tranche 4B: 4b, 4g)

### Single Owner Surfaces

- **(4b) Details vs Listing canonical fields and aspect key normalization**:
  - Record identity, condition, auth, and private internal notes owner surface: `src/components/edit/EditTabDetails.jsx` (`form.item_name`, `form.item_condition`, `form.condition_notes`, `form.notes`, auth/cert, storage, package specs).
  - Buyer-facing listing copy, title, specs, features, included-in-sale, and eBay item specifics owner surface: `src/components/edit/EditTabListing.jsx` (`form.ebay_title`, `form.specs`, `form.features`, `form.included_in_sale`, `form.ebay_aspects`, `form.condition_header`).
  - Aspect key normalization owner surface: `functions/utils/ebayAspects.js` (`cleanAspectKeyDisplay`, `dedupeAspectMapKeys`), re-exported by `src/utils/ebayAspectsForm.js` and reused across `functions/utils/syncSnapshot.js`, `src/utils/itemFormMapper.js`, `src/components/edit/EditTabListing.jsx`, `functions/api/items/[id].js`, and `functions/api/items/index.js`.
- **(4g) Vine tab and VineScout linking**: Single owner surface is `src/components/edit/EditTabVineScout.jsx`, rendered conditionally via `src/components/edit/EditTabNav.jsx` with a single enable/disable toggle (`form.is_vinescout`) on `src/components/edit/EditTabDetails.jsx`.

### Details

- **(4b) Canonical editable fields and lossless compatibility**:
  - `form.condition_notes` (`Buyer-Facing Condition Notes`) is editable only on `EditTabDetails.jsx`; `EditTabListing.jsx` renders it read-only (`data-testid="listing-condition-notes-readonly"`) with an `Edit on Details` jump.
  - `form.ebay_title` and `form.included_in_sale` are editable only on `EditTabListing.jsx`; `EditTabDetails.jsx` renders both read-only (`data-testid="details-ebay-title-readonly"`, `data-testid="details-included-readonly"`) with `Edit on Listing tab` jumps while keeping `data-fix-anchor="fix-anchor-ebay-title"` intact.
  - `buildFormFromItem` no longer copies `item.condition_notes` into `form.condition_subheader`, and `buildItemPayloadFromForm` preserves both fields on write without silent data loss.
  - `EditTabListing.jsx` removes the `|| form?.notes` fallback from `effectiveDescription` so Private Internal Notes never leak into buyer-facing copy.
- **(4b) Aspect key normalization**:
  - `cleanAspectKeyDisplay` trims/collapses whitespace and strips trailing colons (`"Brand:"` -> `"Brand"`).
  - `dedupeAspectMapKeys` merges case, whitespace, and trailing-colon variants into one canonical key on load (`buildFormFromItem`, `GET /api/items`, `GET /api/items/:id`), edit (`hydrateAspectMap`, `handleChangeAspect`), save (`normalizeAspectsForPayload`, `buildItemPayloadFromForm`, `POST /api/items`, `PUT /api/items/:id`), and sync/push (`buildPushAspectsPatch`, `normalizeExplicitAspects`, `resolveOutpostComparableAspects`, `normalizeAspectKeyAlias`).
- **(4g) Conditional Vine tab with single entry point**:
  - Removed the duplicate `Link VineScout` / `VineScout (ASIN)` button from `EditTabDetails.jsx` Card 1.
  - Removed stray Vine `ASIN` / `Order ID` text from the `EditTabDetails.jsx` toggle retention badge (replaced with generic `Saved Vine details retained while hidden.`).
  - Removed the stray Amazon Vine ETV / tax liability strip from `EditTabFinancials.jsx` Pillar 2.


## Overlap and Correctness Sweep (Tranche 4C: 4c, 4d)

### Single Owner Surfaces (completes 4a-4g ownership map)

- **(4c) One photo manager per item**: Single owner surface is the unified `Item Photo Manager` card (`data-testid="item-photo-manager"`) in `src/components/edit/EditTabDetails.jsx`, wrapping gallery upload (`PhotoDropExtractor`), photo reordering/promotion/deletion (`GalleryThumbTile`), AI photo interpret (`PhotoDropExtractor`), and eBay photo sync state/health/hologram review (`PhotoVerificationPanel`).
- **(4d) One item timeline (Activity + Sync Audit + Price/Comp History)**: Single owner surface is `src/components/edit/EditTabHistory.jsx` (`data-testid="item-timeline-owner"`) rendered inside the `Activity` tab of `src/components/EditItemModal.jsx`, fed by `GET /api/items/:id/history` (`functions/api/items/[id]/history.js`) and the shared pure helper `src/utils/itemTimeline.js` (`classifyAuditTimelineSource`, `buildCompSnapshotTimelineEntry`, `buildUnifiedItemTimeline`).

### Complete 4a-4g Single Owner Map

- **4a (One health story per item)**: `functions/utils/listingCompleteness.js`
- **4b (Details vs Listing canonical fields & aspect key normalization)**: `EditTabDetails.jsx` (identity/condition/auth/internal notes), `EditTabListing.jsx` (title/copy/specs/features/included-in-sale/aspects), `functions/utils/ebayAspects.js` (`cleanAspectKeyDisplay`, `dedupeAspectMapKeys`)
- **4c (One photo manager per item)**: `EditTabDetails.jsx` (`#item-photo-manager`, mounting `PhotoDropExtractor` and `PhotoVerificationPanel`)
- **4d (One item timeline)**: `EditTabHistory.jsx` on the `Activity` tab + `functions/api/items/[id]/history.js` + `src/utils/itemTimeline.js`
- **4e (Dashboard vs Reports vs Attention counts parity)**: `functions/api/ebay/reconcile-inventory.js` (`getListedCountsBreakdown`) + `src/components/ui/ListedCountsBadge.jsx`
- **4f (`days_on_market` calculation)**: `functions/utils/auction.js` (`computeDaysOnMarket`)
- **4g (Vine tab & VineScout linking)**: `EditTabVineScout.jsx` (conditional via `EditTabNav.jsx`, toggled solely via `form.is_vinescout` on `EditTabDetails.jsx`)

### Details

- **(4c) Unified photo manager & read-only secondary previews**:
  - Added `Move Left` / `Move Right` reordering controls (`handleReorderGalleryImage`) and primary-to-front ordering (`handlePromotePrimaryImage`) in `EditTabDetails.jsx` alongside photo upload, delete, AI interpret, and eBay photo sync state (`PhotoVerificationPanel` via `onStatusChange`).
  - Lifted `photoSyncStatus` into `EditItemModal.jsx` so `EditTabListing.jsx` renders a compact read-only preview (`data-testid="listing-photo-preview-readonly"`) showing primary thumbnail, photo count, eBay parity status, and a `Manage Photos` jump link (`data-testid="listing-jump-to-photo-manager"`).
  - Added a read-only `View Photos` jump link (`data-testid="sold-view-jump-to-photos"`) on the Sold view in `EditTabFinancials.jsx`.
  - Zero `PhotoDropExtractor`, `PhotoVerificationPanel`, `interpretListingPhotosApi`, or `verifyItemPhotos` controls exist on any secondary tab.
- **(4d) Unified chronological item timeline**:
  - Extended `GET /api/items/:id/history` additively (preserving legacy `records` and `total`) to read `item_comp_snapshots` with positional `.bind()` parameters and return `comp_snapshots`, `timeline`, `timeline_total`, and `source_counts`.
  - `src/utils/itemTimeline.js` classifies every operation into `Activity`, `Sync Audit`, or `Price/Comp` (including price-field `local_edit` / `bulk_update` rows), deduplicates bare `pull_ebay_comps` audit stubs within 10s of a matching `item_comp_snapshots` row without dropping errors or field changes, and sorts chronologically newest-first.
  - `EditTabHistory.jsx` renders source filter pills (`All`, `Activity`, `Sync Audit`, `Price/Comp`), clear source badges on every entry, rich `Price/Comp` snapshot cards (`Median (landed)`, `Range (p25 / p75)`, `Item Price / Floor`, `Valid Comps`, `Query`), and keeps intent/outcome expansion, stuck-operation detection, and guarded undo intact.
  - `MarketPositionCard.jsx` exposes a read-only `View Price/Comp History` jump button (`data-testid="comps-jump-to-timeline"`) linking directly to the `Activity` tab.

## Phase 2.0: eBay OAuth Scope Re-Consent Plumbing, Production Marketplace Insights Hard Block & Sandbox Proof Flag

- **Architectural Decision**: Recorded in [ADR-0001](adr/0001-ebay-oauth-reconsent-and-marketplace-insights-guardrail.md). Zero D1 migrations and zero new Production routes.
- **Production Marketplace Insights Hard Block (`functions/utils/ebayInsightsGuard.js`)**:
  - `evaluateSandboxInsightsGate(env)` enforces a positive allow-list requiring `EBAY_ENV === 'sandbox'`, `EBAY_MARKETPLACE_INSIGHTS_SANDBOX_ENABLED === 'true'` (default off), dedicated `EBAY_SANDBOX_CLIENT_ID` matching `/-SBX-/i` and `EBAY_SANDBOX_CLIENT_SECRET`, and `assertSandboxInsightsUrl()` restricting fetches strictly to `https://api.sandbox.ebay.com`.
  - `probeMarketplaceInsightsCapability` in `functions/api/ebay/tokenHelper.js` delegates solely to `probeSandboxMarketplaceInsights`. `GET /api/comps/capabilities` (`functions/api/comps/pricing.js`) performs 0 outbound fetch calls in Production and never caches available Insights status.
  - Enforced statically by `checkMarketplaceInsightsRestriction` in `scripts/lint-outpost.mjs`.
- **Sandbox-Only Proof Helper**: `searchSandboxMarketplaceInsights` plus local dev script `scripts/prove-sandbox-insights.mjs` (zero Production route). Uses isolated KV key `ebay_app_token:v1:sbx_insights` and never writes to `outpost-db.ebay_oauth_tokens`, `market_comps`, or `item_comp_snapshots`.
- **Scope Plumbing & Token Refresh Hygiene**:
  - `functions/utils/ebayScopes.js`: Token-exact constants and predicate helpers for the verified 18-scope Production contract (`api_scope`, `sell.finances`, `sell.fulfillment`, `sell.inventory`, `sell.account.readonly`, `commerce.identity.readonly`, `sell.analytics.readonly`, `sell.marketing`, `sell.offer`, `commerce.shipping`, `commerce.notification.subscription`, `sell.listing`, `sell.return`, `sell.cancellation`, `sell.inquiry`, `sell.payment.dispute`, `commerce.catalog.readonly`, `sell.inventory.mapping`). Uses `sell.payment.dispute` (replacing invalid `sell.dispute`) and full `sell.fulfillment` / `sell.marketing` write scopes (replacing `.readonly` variants, with full write scopes satisfying both read and write checks).
  - `functions/api/ebay/oauth-status.js`: Preserves raw `scopes` and existing `scope_flags` for machine callers while adding `capability_flags` (`inbox` gated on `sell.payment.dispute`), `reconsent_needed`, `missing_feature_labels` (plain English), and `reconsent_ready` (from `env.EBAY_RECONSENT_READY`, set to `"true"` in `wrangler.jsonc` once the 18-scope `landing` deploy is live).
  - `functions/utils/ebayAuth.js`: Routes token refresh through exported `getEbayOAuthUrl(env)` from `tokenHelper.js` (removing hardcoded Production URL).
- **Owner-Facing Plain-English UX**:
  - `src/components/EbayConnectBanner.jsx`: Replaces raw scope names, API names, HTTP statuses, and error codes with plain-English store feature readiness and one-line what/happens/costs ($0.00) copy; gates `Update Permissions` behind `isEbayReconsentReady` (default `false` until the `landing` handoff deploys).
  - `functions/utils/pricingComps.js`, `src/components/comps/MarketPositionCard.jsx`, and `src/components/edit/EditTabComps.jsx`: Label active comps honestly as current asking prices (not sold prices) plus own Outpost sold history, removing `"Browse API"`, `"Sold (Marketplace Insights)"`, and raw HTTP status leaks.
- **Phase 2.1-2.7 Zero-New-Tab Merge Map**:
  - `2.1` Offers (`sell.offer`) -> replaces/upgrades **Sales Log > Offers** (`OffersWatchlistTab.jsx`).
  - `2.2` Shipping (`commerce.shipping`, `sell.fulfillment`) -> replaces/upgrades **Sales Log > Shipping** (`ShippingQueueTab.jsx`).
  - `2.3` Traffic (`sell.analytics.readonly`) -> merges into **EditItemModal > Activity** (`EditTabPerformance.jsx`).
  - `2.4` Promoted Listings (`sell.marketing`) -> merges into **EditItemModal > Listing**, Inventory bulk actions, and **Sales Log > Fees & Payouts**.
  - `2.5` Webhooks (`commerce.notification.subscription`) -> replaces/upgrades `WebhookStatusCard.jsx` inside **Settings > Integrations & API**.
  - `2.6` Buyer Requests Inbox (`sell.return`, `sell.cancellation`, `sell.inquiry`, `sell.payment.dispute`) -> replaces/upgrades **Sales Log > Returns & Cancels** (`ReturnsCasesTab.jsx`).
  - `2.7` Category 27261 Taxonomy / Metadata checklist (`sell.listing`, `commerce.catalog.readonly`, `sell.inventory.mapping`) -> merges into **EditItemModal > Readiness** and **EditItemModal > Listing**.

## MUSE Step 4 HOLD Remediation on f3e4af0b (Version 77b38d9c)

- **Aspect key deduplication (#7)**: `GET /api/items/:id` (`functions/api/items/[id].js`) and `GET /api/items` (`functions/api/items/index.js`) now normalize `ebay_aspects` inside the serialized `attributes` JSON payload (not only the top-level `ebay_aspects` property) via `dedupeAspectMapKeys(..., { preserveArrayShape: true })`. `PUT /api/items/:id` now dedupes existing `nextAttrs.ebay_aspects` on every preview/write even when `ebay_aspects` is omitted from the request body, without mutating live D1 on reads or `dry_run` previews.
- **Single Suggested price & live snapshot price grid (#12)**: `EditItemModal.jsx` now passes `snapshotData` into both `EditTabListing` and `EditTabFinancials`. `extractMarketPriceContext` (`src/utils/listingPrice.js`) now prefers live `snapshotData.guidance.suggested_price` over stale `compsDraft.recommended_list_price` and falls back to `latest_successful_snapshot` for `median_landed`, `p25_landed`/`p75_landed`, and `min_landed`/`max_landed`. On OP-260727-PBHM, the Price section now displays strictly one Suggested price (`$222.99`, eliminating the competing `$228.64` active average label), `Market median (landed)` `$235.98`, and `Market range (landed)` `$200.00 - $269.99`.
- **Floor & Cost-plus math verification (#12)**: Confirmed valid fee math with zero dropped fields: with `true_total_cost = $79.82`, `est_shipping_cost = $14.50`, `platform_fee_pct = 0.136`, `platform_flat_fee = $0.40`, `boost_pct = 0.02`, `target_margin_pct = 0.15`, and live `buyer_shipping_cost = $12.99`, `computePricingFloors` yields break-even floor `$98.93` (`netProfit = $0.00`) and `computeTargetPriceFromMargin` yields Cost-plus target `$117.77` (`computePricingFloors.suggested_list_price` is `$113.77` at 15% markup). Earlier mock fixture values (`$112.23` floor / `$129.06` 15% markup) used `buyer_shipping_cost = $0.00`.
- **Pristine dirty-on-open state (#12)**: Added `applyHydrationToBaseline` (`src/utils/itemFormMapper.js`) and wired `onApplyFields(..., { hydrateBaseline: true })` in `EditItemModal.jsx` and `EditTabListing.jsx` for mount-time `category_path`, `ebay_aspects`, and `ebay_aspects_required` hydration. Opening a clean record stays pristine (`isDirty === false`) while keeping real user edits dirty and preserving `condition_subheader` and `condition_notes` on save.
- **Owner-facing plain-English copy (#12)**: Removed raw `"Finances API"`, `"Sell Analytics API"`, `"MARKETPLACE_ACCOUNT_DELETION"`, `"subreq"`, `"UTF-16"`, and `"Persists to D1 cross-platform tracker"` strings from rendered UI components across `SettingsView.jsx`, `EditTabPerformance.jsx`, `EditTabListing.jsx`, `CrossChannelSyncBar.jsx`, `MarketPositionCard.jsx`, `WebhookStatusCard.jsx`, `EbayTitleBuilder.jsx`, `FacebookListingPanel.jsx`, `PlatformQuickCopyPanels.jsx`, `FeeReconciliationPanel.jsx`, `FeeReconcilePreviewModal.jsx`, `ReturnsCasesTab.jsx`, and `SalesLogView.jsx`. Internal identifiers in backend routes, logs, and tests remain preserved.
- **Verification & deploy**: Added live-shape regression suite `tests/muse-hold-f3e4af0b-regression.test.js` (`5/5` passing), appended the failure-log rule to `docs/agent-failures.md`, passed full suite (`1,529/1,529`), and deployed `techtrek-outpost` Version ID **`77b38d9c-1640-4ea1-9b49-7a9e01e562bc`** (superseding `f3e4af0b-e177-49d1-a7ce-f34651b8c5ab`).

## Phase 2.7: Category 27261 (Bats) Taxonomy & Metadata Edit-Time Checklist

- **Zero new tabs / zero D1 migrations / zero new Production routes**: Merged directly into **EditItemModal > Readiness** (`EditTabReadiness.jsx`) and **EditItemModal > Listing** (`EditTabListing.jsx`). `ITEM_MODAL_TABS` remains unchanged at `6` entries (5 core + conditional `vine`).
- **Pure checklist helper (`src/utils/categoryChecklist.js`)**: Evaluates Category `27261` (Bats) items (and degrades sensibly for other categories such as `27269`) using live taxonomy aspects (required vs recommended, `SELECTION_ONLY` vs `FREE_TEXT`), condition policy metadata (including `policy_not_required` allowing standard conditions without showing internal policy IDs), verified record tokens taking precedence over unverified/AI output, and deduped `ebay_aspects` (`Brand` without `Brand:`).
- **Readiness & Listing alignment**:
  - `EditTabReadiness.jsx` renders the Category Specifics Checklist with a single plain-English owner header line (`what it is / what happens / $0.00 cost`), plain-English `policy_not_required` notice confirming standard conditions are allowed, actionable rows (`"Missing autograph type"`, `"Confirm bat length"`, `"Confirm brand"`, `"Missing authenticator details"`), and one-click `Jump` buttons that focus the matching field inside `EditTabListing.jsx` (expanding `<details>` when needed).
  - `EditTabListing.jsx` consumes shared lifted metadata/aspect state from `EditItemModal.jsx` (avoiding duplicate fetches while keeping standalone usage working) and renders an aligned plain-English checklist bar directly above `EbayAspectFields.jsx` with zero duplicate aspect editors or second condition-descriptor UI.
  - Mount-time hydration stays baseline-safe via `handleApplyFieldsWithBaseline(..., { hydrateBaseline: true })` so clean opens stay `isDirty === false`.
- **Scope-gated read-only hooks**: Confirmed zero existing read helpers for `commerce.catalog.readonly`, `sell.inventory.mapping`, or `sell.listing` in `functions/`. Exposed read-only plain-English status rows (`Catalog & SKU matching`, `Extra listing checks`) gated on `capability_flags.catalog_mapping` and `capability_flags.listing_extras` (`"Available after updating eBay permissions"` when false; zero raw scope names, zero unverified eBay endpoints).
- **Cleanup**: Updated stale docblock comment in `functions/utils/ebayConditionPolicy.js:7` to remove `ListingDetailsForm.jsx` (and `ListingCopyModal.jsx`), referencing `EditTabListing.jsx, EditTabReadiness.jsx`.
- **Tests & deploy**: Added `tests/phase27-category-27261-checklist.test.js` (`7/7` passing, live McGriff `OP-260727-PBHM` shape). Full suite `1,537 / 1,537` passing across `307` suites; deployed `techtrek-outpost` Version ID **`b8e78969-8b53-41ea-8942-cdb12eb890f2`** (superseding `44e103f2-a40b-4808-867d-32bb4c6f9046`).

## Phase 2.3: Traffic and Listing Performance Enhancements

- **Zero new tabs / zero D1 migrations / zero new Production routes**: Merged directly into **EditItemModal > Activity** (`src/components/edit/EditTabPerformance.jsx`) and added a compact cached read-only summary strip in **Dashboard** (`src/components/DashboardView.jsx`). `ITEM_MODAL_TABS` remains unchanged at `6` entries (net tab count change: `0`). Existing `EditTabHistory` timeline merge (Tranche 4C) remains untouched.
- **Owner-facing plain-English UI (`src/components/edit/EditTabPerformance.jsx`)**:
  - Added plain-English owner header line covering what it is, what refresh does, and cost (`$0.00`).
  - Added plain-English quota badge and footer text (`Daily checks left: X of Y` or `Daily limit reached, resets soon`), clear reporting delay note (`eBay updates traffic numbers about one day behind.`), and plain last-checked freshness badge (`Fresh` / `Stale` / `Not checked yet`).
  - Replaced raw metric keys, scope names (`sell.analytics.readonly`), API names (`Sell Analytics API`), `T-1`, and `HTTP` codes with plain English (`views`, `search appearances`, `click rate`, `purchase rate`). Added `sanitizeTrafficUiText()`, `getPlainQuotaStatus()`, and `getTrafficFreshnessStatus()` helpers.
  - Replaced hard error blocks with non-blocking banners for missing permissions, quota exhaustion, stale/degraded data, and empty/unavailable states. Watchers pill renders only when watcher data is already present on the record.
- **Compact cached Dashboard summary (`functions/api/dashboard.js` & `src/components/DashboardView.jsx`)**:
  - `GET /api/dashboard` adds read-only `traffic_summary` aggregating existing cached `auction_items` columns (`total_impressions_30d`, `total_page_views_30d`, `analytics_fetched_at`) with positional `.bind()` and `0` outbound eBay calls on load.
  - `DashboardView.jsx` renders `data-testid="dashboard-traffic-summary"` showing saved 30d views, search appearances, last-checked freshness, delay note, and an `Open Listed Items` link.
- **Backend observability & caching hygiene (`functions/api/ebay/analytics.js`)**:
  - Upgraded scope checks from substring matching to token-exact `evaluateEbayConnectionCapabilities()` / `hasSellAnalyticsReadScope()` from `functions/utils/ebayScopes.js`.
  - Added short-circuit quota-exhausted skip before outbound fetch when `remaining <= 0`, preserving `15000` ms outbound timeout and positional `.bind()` D1 queries.
  - Added structured JSON logs (`scope: 'ebay_traffic'`, `correlation_id`, `outcome`, `reason`) across cache-fresh skips, quota-exhausted skips, permission-missing degraded responses, stale-cache fallbacks, and upstream outcomes without logging tokens, cookies, secrets, or raw eBay payloads.
  - Added plain-English degraded fields (`correlation_id`, `capability_flags`, `stale`, `degraded`, `degraded_reason`, `degraded_message`, `reporting_delay_note`, `quota_summary`).
- **Tests & deploy**: Added `tests/phase23-traffic-performance.test.js` (`5/5` passing). Full suite `1,542 / 1,542` passing across `308` suites; lint PASS (`295` syntax-checked, `302` em-dash scanned, `0` errors); deployed `techtrek-outpost` Version ID **`c40e0073-827a-49c2-8b26-c76823c38193`** (superseding `b8e78969-8b53-41ea-8942-cdb12eb890f2`).

## Phase 2.5: Automatic Store Updates Pause Switch, Freshness, and Subscription Management

- **Zero new tabs / zero D1 migrations / zero Production Marketplace Insights calls**: Upgraded existing `src/components/WebhookStatusCard.jsx` inside **Settings > Integrations & API** (`TABS` remains at `5`, net tab change: `0`). Decisions captured in `docs/adr/0002-webhook-pause-persistence-and-subscription-guardrails.md`.
- **Encapsulated KV Pause & Token Control (`functions/utils/webhookControl.js`)**:
  - Stores per-user pause state in existing `RATE_LIMIT_KV` (`outpost_webhook_control:v1:${userId}`), failing open to unpaused with a structured warning on transient KV read errors.
  - Keeps `pull_ebay_listings_cache` and `ebay_auto_sync` separate from the webhook pause switch.
  - Provides allowlisted topic catalog (`MARKETPLACE_ACCOUNT_DELETION` read-only, `ITEM_SOLD`, `ORDER_PAYMENT_STATUS`), 5-minute user-bound HMAC-SHA256 preview tokens, and 10-minute KV idempotency helpers.
- **Paused-Mode Receiver & Observability (`functions/api/ebay/webhook.js`)**:
  - Keeps `GET /api/ebay/webhook` strictly free of per-user pause state; never pauses signature/replay checks or `MARKETPLACE_ACCOUNT_DELETION` compliance cleanup.
  - When the owning item's user is paused, verified non-duplicate `ITEM_SOLD` and `ORDER_PAYMENT_STATUS` events return HTTP `200`, record `webhook_events.processing_outcome = 'skipped_paused'` and legacy `ebay_webhook_events.processed = 1`, skip all `auction_items`, `auction_sales`, and `auction_market_alerts` mutations, and emit structured `webhook_skipped_paused` logs with `correlation_id`.
- **Status API, Verified Flood Filter & Attention Rule (`functions/api/ebay/webhook-status.js`, `functions/utils/attentionEngine.js`)**:
  - Fixed `webhook_events` flood-count SQL to include `AND verification_status = 'verified'`.
  - Added `pause_state`, `capabilities.webhooks` (token-exact `hasCommerceNotificationSubscriptionScope`), and `freshness` (`stale_threshold_minutes = (2 * intervalM) + 15`, `errors_60m`, `skipped_paused_7d`, plain `summary_text`) with `0` outbound eBay calls.
  - Added D1-only (`+0` subrequests) Attention warning rule `WEBHOOK_DELIVERY_ERRORS` (`51 -> 52` rules), firing when not paused and `errors_60m >= 3`.
- **Gated Subscription Routes (`functions/api/ebay/webhook-subscriptions.js`, `src/worker.js`, `functions/utils/v1RouteCatalog.js`)**:
  - Added `4` session routes (`150 -> 154` total): `PUT /api/webhooks/pause`, `GET /api/webhooks/subscriptions`, `POST /api/webhooks/subscriptions/preview`, and `POST /api/webhooks/subscriptions/apply`.
  - Enforces token-exact `commerce.notification.subscription` gating (`0` outbound calls and `"Available after updating eBay permissions"` when ungranted), blocks `MARKETPLACE_ACCOUNT_DELETION` disable, enforces `confirmed: true` + `preview_token` + `idempotency_key` + kill switch (`EBAY_WEBHOOK_SUBSCRIPTIONS_ENABLED !== 'false'`), and uses `AbortSignal.timeout(15000)`.
- **Plain-English UI (`src/components/WebhookStatusCard.jsx`, `src/components/DelistPendingAlert.jsx`)**:
  - Redesigned `WebhookStatusCard.jsx` as `Automatic Store Updates` with one-line what/happens/`$0.00` explainer, `"Pause automatic updates"` switch, plain last-run status and resume catch-up banner, 4 plain health tiles, on-demand `"Check update topics"`, preview-before-apply confirmation panel, plain recent updates list, and `"Update address"` copy row.
  - Removed raw `ITEM_SOLD` copy from `DelistPendingAlert.jsx`.
- **Tests & deploy**: Added `tests/phase25-webhooks-subscriptions.test.js` (`10/10` passing). Full suite `1,556 / 1,556` passing across `309` suites; lint PASS (`298` syntax-checked, `305` em-dash scanned, `0` errors); deployed `techtrek-outpost` Version ID **`d3efdffe-5a67-41cb-b613-a382d238160e`** (superseding `c40e0073-827a-49c2-8b26-c76823c38193`).

## Phase 2.1A: Offers Management Guardrails & Plain-English UI

- **Option A zero-migration / zero new tabs / kill switch default off**: Upgraded existing `src/components/operations/OffersWatchlistTab.jsx` inside **Sales Log > Offers** (`OPS_TABS` remains at `5`, net tab change: `0`). Set `EBAY_OFFERS_ACTIONS_ENABLED="false"` in `wrangler.jsonc`. Decisions captured in `docs/adr/0003-offers-api-boundaries-and-floor-guardrails.md`; `docs/_plans/phase21-offers-management.md` retained for Tranche 2.1B.
- **Capability Gating, Preview Financials & Token Control (`functions/utils/offerControl.js`)**:
  - Uses token-exact `hasSellOfferScope(scopes)` while keeping legacy `hasSellNegotiationReadScope(scopes)` strictly separate (`watcher_offers: false` until Production probe verifies access).
  - Anchors preview financial ledger strictly to `computeFeeBreakdown` (`src/utils/feeEngine.js`) and canonical floor precedence (`item.floor_price -> item.min_sell_price -> breakdown.breakEvenFloor`), emitting exact gross/fee/ad/shipping/proceeds/profit figures and `"Below your break-even floor"` warning when below floor.
  - Provides 5-minute user-bound HMAC-SHA256 `preview_token`, 10-minute `RATE_LIMIT_KV` `idempotency_key` (`outpost_offer_idem:v1:${userId}:${idempotencyKey}`), 250-char message sanitizer + SHA-256 `message_hash`, kill switch (`EBAY_OFFERS_ACTIONS_ENABLED`), and allowlisted structured JSON logging (`scope: 'ebay_offers'`, zero `buyer_handle`/message/token leakage).
- **Routes & Operations Wiring (`functions/api/ebay/operations.js`, `functions/utils/ebayOperations.js`, `functions/utils/syncModel.js`, `src/worker.js`, `functions/utils/v1RouteCatalog.js`)**:
  - Added `3` session routes (`154 -> 157` total): `POST /api/ebay/operations/offers/sync`, `POST /api/ebay/operations/offers/preview`, and `POST /api/ebay/operations/offers/apply`.
  - Updated `GET /api/ebay/operations/offers`, `pullEbayOperations`, and `getOperationsSummary` to compute honest capability flags from `evaluateEbayConnectionCapabilities(scopes)` and return `"Available after updating eBay permissions"` with `0` outbound eBay calls when ungranted while still serving local D1 rows.
  - Apply enforces kill switch (`503`), scope (`403`), `confirmed: true` (`400`), `idempotency_key` (`400`), valid `preview_token` (`400`/`409`), KV idempotency replay (`0` outbound calls), closed-offer/Sold guard (`409`), `sync_audit` intent/outcome rows (`OFFER_SYNCED`, `OFFER_ACCEPTED`, `OFFER_COUNTERED`, `OFFER_DECLINED`, `OFFER_SENT_WATCHERS`), never marks `auction_items` as `'Sold'` on accept, and fails closed (`503`) until Tranche 2.1B enables a verified live adapter.
- **Plain-English UI (`src/components/operations/OffersWatchlistTab.jsx`, `src/utils/auctionApi.js`)**:
  - One-line plain-English header (`$0.00` to view/counter/decline; exact selling fees previewed before accept), on-demand `"Check eBay offers"` button, calm permission banner linking to Settings, 3 sections (**Incoming buyer offers**, **Pending counters**, **Watch & history** collapsible when `> 5` rows), plain status labels (`Needs reply`, `Counter sent`, `Accepted`, `Declined`, `Expired`, `Withdrawn`), collapsible `"Log offer for floor check"` form, and accessible Confirm / Cancel preview modal with counter note presets and synchronous double-click guard.
- **Tests & deploy**: Added `tests/phase21-offers-management.test.js` (`10/10` passing); updated `tests/t05-route-table-shadowing.test.js` (`154 -> 157` routes). Full suite `1,569 / 1,569` passing across `310` suites; lint PASS (`300` syntax-checked, `308` em-dash scanned, `0` errors); deployed `techtrek-outpost` Version ID **`307d7ded-c4f3-4013-ab1f-0e0e04e7c9df`** (superseding `d3efdffe-5a67-41cb-b613-a382d238160e`).

## Phase 2.6A: Buyer Requests Inbox Guardrails & Plain-English UI

- **Option A zero-migration / zero new tabs / kill switch default off**: Upgraded existing `src/components/operations/ReturnsCasesTab.jsx` inside **Sales Log > Returns & Cancels** (`OPS_TABS` remains at `5`, net tab change: `0`). Set `EBAY_BUYER_REQUESTS_ACTIONS_ENABLED="false"` in `wrangler.jsonc`. Decisions captured in `docs/adr/0004-buyer-requests-protocol-boundaries-and-ledger-safety.md`; `docs/_plans/phase26-buyer-requests-inbox.md` retained for Tranche 2.6B.
- **Independent 4-Family Gating, Waterfall Preview & Guardrails (`functions/utils/buyerRequestControl.js`)**:
  - Token-exact checks via `ebayScopes.js` for `returns` (`sell.return`), `cancellations` (`sell.cancellation`), `inquiries` (`sell.inquiry`), and `payment_disputes` (`sell.payment.dispute`); zero references to any shortened dispute scope alias.
  - Financial impact preview waterfall anchored to existing `auction_sales`, `ebay_fee_reconciliations`, `auction_items`, and `computeFeeBreakdown` (`refund_amount`, `estimated_fee_credit`, `unrecovered_shipping_loss`, `original_net_profit`, `projected_net_profit`, `net_profit_impact`, `estimate_complete`), plus deadline urgency warning (`overdue` / `<=24h`), `action_fee_usd: 0.00`, and `requires_confirmation: true`.
  - 5-min user-bound HMAC-SHA256 `preview_token`, 10-min `RATE_LIMIT_KV` `idempotency_key` (`outpost_buyer_req_idem:v1:${userId}:${idempotencyKey}`), kill switch (`EBAY_BUYER_REQUESTS_ACTIONS_ENABLED`), `500`-char message note validator that **blocks** (never silently strips) internal SKU/lot/invoice numbers, emails, phone numbers, and street addresses, and allowlisted structured JSON logs (`scope: 'ebay_buyer_requests'`, zero buyer PII/handles/message body/evidence files/tokens/`preview_token`).
- **Routes & Attention Deadline Rules (`functions/api/ebay/operations.js`, `functions/utils/ebayOperations.js`, `functions/utils/attentionEngine.js`, `functions/utils/syncModel.js`, `src/worker.js`, `functions/utils/v1RouteCatalog.js`)**:
  - Added `3` session routes (`157 -> 160` total, normalized under `/api/v1/...`): `POST /api/ebay/operations/buyer-requests/sync`, `POST /api/ebay/operations/buyer-requests/preview`, and `POST /api/ebay/operations/buyer-requests/apply`.
  - Exposed independent per-family capabilities and `"Available after updating eBay permissions"` on `GET /api/ebay/operations/cases` with `0` outbound eBay calls; sorted Action Needed cases by soonest `response_due_at`.
  - Apply enforces kill switch (`503`), family scope (`403`), `confirmed: true` (`400`), `idempotency_key` (`400`), `preview_token` (`400`/`409`), KV replay (`0` outbound calls), closed-case/state-drift checks (`409`), `sync_audit` intent/outcome rows (`BUYER_REQUEST_SYNCED`, `BUYER_REQUEST_RESPONDED`), zero silent `auction_sales` deletion or `auction_items` status overwrite, and fails closed (`503`) until Tranche 2.6B enables verified live adapters.
  - Added D1-only (`+0` subrequests) Attention rules `BUYER_REQUEST_DEADLINE_OVERDUE` and `BUYER_REQUEST_DEADLINE_SOON` (`52 -> 54` rules), removed `buyer_handle` from `OPEN_RETURN_OR_CANCEL_ACTION` `evidence_json`, and updated `"Sales > Returns"` copy to `"Sales Log > Returns & Cancels"`.
- **Plain-English UI & Leak Cleanup (`src/components/operations/ReturnsCasesTab.jsx`, `src/components/SalesLogView.jsx`, `src/utils/orderFormatting.js`, `src/utils/auctionApi.js`)**:
  - One-line header (`$0.00 to check or reply`), 4 independent family permission pills linking to Settings, on-demand `"Check eBay requests"` button, Seller Hub evidence upload link for payment disputes, 3 inbox sections (**Action needed** sorted by soonest deadline, **Waiting on buyer or eBay**, **Resolved history** collapsible when `> 5` rows), and inline accessible Confirm / Cancel preview modal with `500`-char blocking note validation and double-click guard. Existing `ReturnReconcilePreviewModal.jsx` kept intact.
  - Cleaned raw `poCap` banner string in `SalesLogView.jsx` and raw API/scope labels in `orderFormatting.js`.
- **Tests & deploy**: Added `tests/phase26-buyer-requests-inbox.test.js` (`9/9` passing); updated `tests/t05-route-table-shadowing.test.js` (`157 -> 160`), `tests/photo-verification-rec5.test.js` (`52 -> 54`), `tests/pricing-comps-completeness-rec4.test.js` (`52 -> 54`), `tests/facebook-channel-rec6.test.js` (`52 -> 54`), and `tests/audit-tranche-2-regressions.test.js` (plain labels). Full suite `1,581 / 1,581` passing across `311` suites; lint PASS (`302` syntax-checked, `311` em-dash scanned, `0` errors); deployed `techtrek-outpost` Version ID **`3bc3d4f8-8bd1-4f86-8278-66a63ecc4fb5`** (superseding `307d7ded-c4f3-4013-ab1f-0e0e04e7c9df`).

## eBay OAuth Callback Redirect Banners (Frontend-Only)

- **Zero backend / D1 / route / tab changes**: Frontend-only change across `src/components/SettingsView.jsx` and `src/components/EbayConnectBanner.jsx`. `SettingsView.jsx` `TABS` remains strictly at `5` (net tab change: `0`). Zero files under `functions/` or `wrangler.jsonc` modified.
- **Mount-time parsing & selective query cleanup (`SettingsView.jsx`, `parseEbayOAuthRedirect`, `stripEbayOAuthRedirectParams`)**: Parses `window.location.search` once on mount and removes only OAuth redirect keys (`ebay`, `error`, `reason`, `state`) via `window.history.replaceState`, preserving `tab=integrations`, any unrelated query params, and hash so refreshes never re-show stale banners.
- **Single-banner ownership & standalone support (`EbayConnectBanner.jsx`, `EbayOAuthRedirectBanner`, `resolveEbayRedirectBanner`)**: `SettingsView.jsx` passes `redirectNotice` and `onDismissRedirectNotice` into `EbayConnectBanner.jsx` so exactly one dismissible banner renders per redirect. Controlled mode prevents duplicate parsing/stripping; standalone mounting without props continues to parse/strip and dismiss cleanly.
- **Static plain-English copy (zero raw param/scope/API/HTTP/em-dash leaks)**:
  - `ebay=connected` with `connected === true` and `reconsent_needed === false` (and no missing `capability_flags`): emerald success banner (`"eBay permissions updated. Your store connection is ready."`).
  - `ebay=connected` with `reconsent_needed === true`, `connected === false`, missing `reconsent_needed`, or missing permissions (empty-scope callback edge case): amber warning banner (`"eBay redirected back, but updated permissions were not saved yet. Wait a moment and refresh, or try again later."`). Zero auto-retry of OAuth.
  - `ebay=connected` while `oauth-status` is loading: neutral pending banner (`"Checking your updated eBay connection..."`).
  - `ebay=declined` (with or without `error=access_denied`) or `ebay=error` with `reason=access_denied` / `error=access_denied`: calm slate cancel banner (`"Permission update cancelled. Your existing eBay connection was not changed."`).
  - Any other `ebay=error` or unrecognized error value: calm amber warning banner (`"Could not update eBay permissions right now. Your existing connection was not changed."`).
- **Tests & deploy**: Added `tests/ebay-oauth-redirect-banners.test.js` (`5/5` passing, SSR + unit coverage for all 5 states, single-banner deduplication, selective query cleanup, dismiss action, zero raw leaks, and `TABS` length `5`). Full suite `1,586 / 1,586` passing across `312` suites; lint PASS (`303` syntax-checked, `311` em-dash scanned, `0` errors); deployed `techtrek-outpost` Version ID **`743f25ba-ae8b-4a22-b999-72b6922907ad`** (superseding `3bc3d4f8-8bd1-4f86-8278-66a63ecc4fb5`).

## Phase 2.6B: Migration 0032 & Read-Only Live Buyer Requests Sync Adapters

- **Additive rebuild Migration 0032 (`migrations/0032_buyer_requests_inbox.sql`, `auction-schema.sql`)**:
  - Table-copy rebuild of `ebay_post_order_cases` (D1-safe without explicit `BEGIN`/`COMMIT`), preserving all existing rows, foreign key cascade, and both indexes (`idx_ebay_cases_user_status`, `idx_ebay_cases_user_order`).
  - Expanded `case_type` CHECK to include `'inquiry'`.
  - Expanded `case_source` CHECK to include `'post_order_cancel'`, `'post_order_inquiry'`, and `'fulfillment_payment_dispute'`.
  - Remote apply on `outpost-db`: Time Travel bookmark **`00000925-00000020-00005150-ea687ec7635ae6fde5b9d3e7a7fcd78f`** (post-migration bookmark `00000925-00000026-00005150-21fd8812ba3fd788746f97e3eb247d2c`), row count `8` before and `8` after, `PRAGMA foreign_key_check` clean (`0` violations).
- **Strictly read-only live sync adapters (`functions/utils/buyerRequestControl.js`, `functions/api/ebay/operations.js`)**:
  - Post-Order v2 returns (`GET https://api.ebay.com/post-order/v2/return/search`), cancellations (`GET https://api.ebay.com/post-order/v2/cancellation/search`), and inquiries (`GET https://api.ebay.com/post-order/v2/inquiry/search`) use `Authorization: IAF <token>`, `X-EBAY-C-MARKETPLACE-ID: EBAY_US`, and `AbortSignal.timeout(15000)`.
  - Fulfillment Payment Disputes (`GET https://apiz.ebay.com/sell/fulfillment/v1/payment_dispute_summary`) MUST use **`apiz.ebay.com`** (NOT `api.ebay.com`, which returns 404) with `Authorization: Bearer <token>` and `AbortSignal.timeout(15000)`.
  - Independent token-exact scope gating per family (`sell.return`, `sell.cancellation`, `sell.inquiry`, `sell.payment.dispute`); zero token lookups or outbound calls to ungranted families.
  - Defensive optional-chaining normalizers handle live `members[0]` return shapes and empty/0-row families (cancellations, inquiries, disputes), upserting into `ebay_post_order_cases` via positional `.bind()` statements while preserving existing local records and `local_reconciled_at`.
  - Redacted single-line JSON logs emit `correlation_id`, `request_family`, `outcome`, `fetched_count`, and `duration_ms` with zero buyer handles, names, emails, addresses, message bodies, or tokens.
  - `EBAY_BUYER_REQUESTS_ACTIONS_ENABLED` remains `"false"` in `wrangler.jsonc`; `POST /api/ebay/operations/buyer-requests/apply` stays fail-closed with zero live mutating Post-Order/Dispute action calls wired.
- **ADR & plan retirement**: Updated `docs/adr/0004-buyer-requests-protocol-boundaries-and-ledger-safety.md` (`apiz.ebay.com` host correction + Production probe results + Migration `0032`) and deleted `docs/_plans/phase26-buyer-requests-inbox.md`.
- **Tests & deploy**: Expanded `tests/phase26-buyer-requests-inbox.test.js` (`12/12` passing). Full suite `1,589 / 1,589` passing across `312` suites; lint PASS (`303` syntax-checked, `310` em-dash scanned, `0` errors); deployed `techtrek-outpost` Version ID **`cd412782-8142-4690-8ea0-d5fc902444b1`** (superseding `743f25ba-ae8b-4a22-b999-72b6922907ad`).

## Phase 2.2A: Shipping & Fulfillment Tracking Sync, Preview/Apply Guardrails, and Plain-English UI

- **Zero D1 migration / zero new tabs / default kill switch**: Upgraded existing `src/components/operations/ShippingQueueTab.jsx` inside **Sales Log > Shipping** (`OPS_TABS` remains `5`, net tab change: `0`). `outpost-db` stays at `43` tables. Added `"EBAY_SHIPPING_ACTIONS_ENABLED": "false"` in `wrangler.jsonc`. Decisions captured in `docs/adr/0005-shipping-scope-boundaries-and-tracking-guardrails.md`; `docs/_plans/phase22-shipping-workflow.md` deleted.
- **Capability gating & guardrails (`functions/utils/shippingControl.js`)**:
  - Token-exact checks via `ebayScopes.js` (`fulfillment_read`, `fulfillment_write`, `shipping_labels`, `label_quotes_live: false`, `actions_enabled`). Zero `sell.logistics`, zero Trading XML, zero Production Marketplace Insights outbound calls.
  - 5-min user-bound HMAC-SHA256 `preview_token` (signed with `env.JWT_SECRET`, constant-time compare, binds `tracking_hash` and `state_hash`, never embeds raw tracking), 10-min `RATE_LIMIT_KV` idempotency (`outpost_shipping_idem:v1:${userId}:${idempotencyKey}`), kill switch (`503`), carrier allowlist (`USPS`, `UPS`, `FEDEX`, `DHL`), tracking validator (rejects empty/short/long/SKU/lot/invoice/control chars), and allowlisted structured JSON logging (`scope: 'ebay_shipping'`, zero buyer PII/tokens/full tracking).
- **Routes, audit ops & attention cleanup (`functions/api/ebay/operations.js`, `functions/utils/ebayOperations.js`, `functions/utils/syncModel.js`, `functions/utils/attentionEngine.js`, `src/worker.js`, `functions/utils/v1RouteCatalog.js`)**:
  - Added `3` session routes (`160 -> 163` total, auto-normalized under `/api/v1/...`): `POST /api/ebay/operations/shipping/sync`, `POST /api/ebay/operations/shipping/preview`, and `POST /api/ebay/operations/shipping/apply`.
  - Enriched `GET /api/ebay/operations/orders` and `GET /api/ebay/operations/summary` with `capabilities.shipping`, `shipping_messages`, `degraded`, and `"Available after updating eBay permissions"` (`0` outbound calls when ungranted while local D1 orders stay readable).
  - Added `SHIPPING_TRACKING_SYNCED`, `SHIPPING_TRACKING_UPLOADED`, `SHIPPING_LABEL_QUOTED`, and `SHIPPING_LABEL_PURCHASED` to `SYNC_OPERATIONS` / `OPERATION_LABELS`. Apply enforces kill switch (`503`), write scope (`403`), `confirmed: true` (`400`), `idempotency_key` (`400`), `preview_token` (`400`/`409`), KV replay (`0` outbound calls), cancelled/cancel-pending/duplicate (`409`), `sync_audit` intent/outcome rows, zero silent `auction_sales`/`auction_items` mutations, and fails closed (`503`) while the live tracking-upload adapter is disabled.
  - Removed `buyer_handle` from `ORDER_SHIP_BY_OVERDUE` and `ORDER_SHIP_BY_SOON` `evidence_json`; kept Migration `0031` `track_shipping_package` and `track_storage_location` toggles strictly independent.
- **Plain-English UI (`src/components/operations/ShippingQueueTab.jsx`, `src/utils/auctionApi.js`)**:
  - One-line header (`$0.00` to check or add tracking), two independent capability pills, calm Settings banner linking to `/outpost/settings?tab=integrations`, on-demand `"Refresh tracking"` button, `"Add tracking"` accessible Confirm/Cancel preview modal (`role="dialog"`, `aria-modal="true"`, Escape closes, `useRef` double-click guard, fresh `crypto.randomUUID()` `idempotency_key`), plain status labels, and Seller Hub link.
- **Tests & deploy**: Added `tests/phase22-shipping-workflow.test.js` (`9/9` passing); updated `tests/t05-route-table-shadowing.test.js` (`160 -> 163`). Full suite `1,601 / 1,601` passing across `313` suites; lint PASS (`305` syntax-checked, `313` em-dash scanned, `0` errors); deployed `techtrek-outpost` Version ID **`7e2933d3-9758-4392-beef-7a8fbcc92416`** (superseding `cd412782-8142-4690-8ea0-d5fc902444b1`).

## Migration 0033: Sale Price Basis, Automatic Sold-Item Reconciliation & Attention Discrepancy Updates

- **Migration 0033 (`migrations/0033_sales_listing_price_and_source.sql`, `auction-schema.sql`)**: Added nullable `auction_sales.listing_price_at_sale` (REAL, display-only asking price at sale, never used in profit math) and `auction_sales.sale_price_source` (TEXT CHECK `'ebay_order' | 'manual' | 'legacy'`). Backfilled `listing_price_at_sale` from `auction_items.current_list_price` where known (else NULL) without overwriting `gross_sale_price`. Migration `0033` is now used here; reserve `0034` for deferred `ebay_offers` rebuild.
- **UI/API parity**: Added `listing_price_at_sale` and `sale_price_source` to `functions/utils/sales.js`, `POST /api/sales`, `PUT /api/sales/:id`, and joined item projections (`enriched.js`, `items/index.js`). `SalesLogView.jsx` (stays at `5` `OPS_TABS`) and `EditTabFinancials.jsx` show `Sale Price` (`gross_sale_price`) for profit math and display `Listing Price` basis text only when prices differ by >= $0.01 (zero em dashes).
- **5-step pipeline & automatic sold-item reconciliation (`functions/utils/soldReconciliation.js`, `functions/api/sync/all.js`)**: Ordered Sync All and the 30-minute cron as: (1) listing pull, (2) operations pull, (3) reconcile, (4) sold-item fee/label reconciliation, (5) attention detection. Read-only Orders/Finances pulls only; skips manual sales (no `ebay_order_id`); preserves `listing_price_at_sale`; leaves missing labels pending without error; idempotent re-runs write 0 sale mutations and emit 1 summary `sync_audit` row (`sold_reconcile`: `checked`, `updated`, `pending_label`, `errors`; zero buyer PII).
- **Attention rule update (`functions/utils/attentionEngine.js`)**: `SALE_FEE_DISCREPANCY` fires with plain-English dollar diffs when fee/label drift remains after reconciliation, or at 7+ days post-sale when final fee data or shipping label cost is still missing. Does not alert for pending labels under 7 days.
- **Dec 27 backfill (`outpost-db`)**: Reconciled `10-15615-18337` (TUBR: sale `40.00`, listing `54.99`, date `2026-12-27`, fees `6.10`, label `13.42`, net proceeds `20.48`, net profit `20.48`) and `09-15617-30945` (Simpsons: sale `36.00`, listing `49.99`, fees `6.81`, label `8.40`, net proceeds `27.74`, net profit `11.40`). Both warnings resolved (`resolved` count `109 -> 111`).
- **Tests & deploy**: Added `tests/migration-0033-sold-reconciliation.test.js` (`7/7` passing). Full suite `1,608 / 1,608` passing across `316` suites; lint PASS (`307` syntax-checked, `313` em-dash scanned, `0` errors); deployed `techtrek-outpost` Version ID **`b81417d3-e141-456e-8b83-9ec19fd4f1c3`** (superseding `7e2933d3-9758-4392-beef-7a8fbcc92416`).

## Phase 2.4A: Promoted Listings Guardrails, Call-Site Remediation, and Plain-English UI

- **Zero D1 migration / zero new tabs / default kill switch**: Upgraded existing **EditItemModal > Listing** (`EditTabListing.jsx`), **Inventory > BulkActionBar** (`BulkActionBar.jsx`), and **Sales Log > Fees & Payouts** (`FeesPayoutsTab.jsx`). Net tab change: `0` (`ITEM_MODAL_TABS` stays 5+1 conditional Vine, `OPS_TABS` stays `5`, `SettingsView` `TABS` stays `5`). `outpost-db` stays at `43` tables with Migration `0034` still reserved for deferred `ebay_offers` rebuild. Added `"EBAY_PROMOTIONS_ACTIONS_ENABLED": "false"` in `wrangler.jsonc`. Decisions captured in `docs/adr/0006-promoted-listings-scope-boundaries-and-ad-spend-guardrails.md`; `docs/_plans/phase24-promoted-listings.md` deleted.
- **Capability gating & guardrails (`functions/utils/promotionControl.js`)**:
  - Token-exact `hasSellMarketingWriteScope(scopes)` check only (zero `sell.marketing.readonly` assumptions, zero Production Marketplace Insights outbound calls). `live_adapter_ready: false` until Tranche 2.4B post-probe verification.
  - 5-min user-bound HMAC-SHA256 `preview_token` (signed with `env.JWT_SECRET`, constant-time compare, binds `user_id`, `action`, `campaign_id`, `proposed_rate_pct`, `item_ids_hash`, `projected_ad_spend_usd`, `below_floor`, `state_hash`), 10-min `RATE_LIMIT_KV` idempotency (`outpost_promo_idem:v1:${userId}:${idempotencyKey}`), rate bounds (`0` for remove; `15%` soft warning; `20%` hard cap), max `25` items per batch, floor waterfall anchored to `computeFeeBreakdown`, and allowlisted structured JSON logger (`scope: 'ebay_promotions'`, zero tokens/cookies/`preview_token`/`idempotency_key`/buyer PII).
- **Existing call-site remediation (`functions/api/ebay/create-listing.js`, `functions/api/ebay/tokenHelper.js`)**:
  - `create-listing.js`: Removed silent 2% enrollment; Marketing API enrollment now requires explicit `body.enroll_promoted === true`, `isPromotionsActionsEnabled(env)`, AND `hasSellMarketingWriteScope(scopes)` with `AbortSignal.timeout(15000)`.
  - `tokenHelper.js`: Exported `discoverPromotedRateViaMarketing` with optional `scopes`/`userId` `sell.marketing` gate (`0` outbound calls when ungranted), raised all 3 timeouts from `8000` to `15000` ms, and removed the `Object.values(adsByListing)[0]` sibling-rate fallback.
- **Routes & audit ops (`functions/api/ebay/operations.js`, `functions/utils/syncModel.js`, `src/worker.js`, `functions/utils/v1RouteCatalog.js`, `docs/v1-api-reference.md`)**:
  - Added `3` session routes (`163 -> 166` total, auto-normalized under `/api/v1/...`): `POST /api/ebay/operations/promotions/sync`, `POST /api/ebay/operations/promotions/preview`, and `POST /api/ebay/operations/promotions/apply`.
  - Enriched `GET /api/ebay/operations/summary` and `GET /api/ebay/operations/payouts` with `capabilities.promotions` and `promotion_messages` (`0` outbound calls).
  - Added `PROMOTION_CAMPAIGN_SYNCED`, `PROMOTION_RATE_UPDATED`, `PROMOTION_LISTING_ENROLLED`, and `PROMOTION_LISTING_REMOVED` to `SYNC_OPERATIONS` / `OPERATION_LABELS`.
  - Apply enforces kill switch (`503`), scope (`403`), `confirmed: true` (`400`), `idempotency_key` (`400`), `preview_token` (`400`/`409`), KV replay (`0` outbound calls), Sold/Returned/state-drift (`409`), `sync_audit` intent/outcome rows, zero `auction_sales.promoted_listing_fee` mutation, and fails closed (`503`) while `live_adapter_ready` is `false`.
- **Plain-English UI (`src/components/edit/EditTabListing.jsx`, `src/components/inventory/BulkActionBar.jsx`, `src/components/operations/FeesPayoutsTab.jsx`, `src/utils/auctionApi.js`)**:
  - Added `PromotedListingsPanel` inside **EditItemModal > Listing** with plain status badge, `"Available after updating eBay permissions"` note linking to `/outpost/settings?tab=integrations`, `"Refresh from eBay"`, and accessible Confirm/Cancel preview modal (`role="dialog"`, `aria-modal="true"`, Escape close, `useRef` double-click guard, fresh `crypto.randomUUID()` `idempotency_key`).
  - Added `Promoted Ad Rate` option (max `25` items) to `BulkActionBar` routing strictly through preview/apply modal.
  - Added calm inline Promotions status/permission note inside `FeesPayoutsTab` near `Promoted Ad Fees`.
- **Tests & deploy**: Added `tests/phase24-promoted-listings.test.js` (`10/10` passing); updated `tests/t05-route-table-shadowing.test.js` (`163 -> 166`). Full suite `1,621 / 1,621` passing across `317` suites; lint PASS (`309` syntax-checked, `316` em-dash scanned, `0` errors); deployed `techtrek-outpost` Version ID **`ed7dceaa-d84a-4cbe-b8c7-9ffeb67d2a0a`** (superseding `b81417d3-e141-456e-8b83-9ec19fd4f1c3`).

## Attention Fee/Label Discrepancy Fix Path, Lockstep Variance Counts & Deep Linking

- **Zero D1 migration / zero new routes / zero new tabs**: `outpost-db` remains at `43` tables, `src/worker.js` remains at `166` routes, and `SalesLogView.jsx` `OPS_TABS` remains at `5`. Zero eBay writes; all updates affect local Outpost sale records only (`$0.00` cost).
- **Single-source-of-truth discrepancy classifier (`functions/utils/feeDiscrepancy.js`)**: Shared `classifySaleFeeDiscrepancy()`, `isZeroTransactionOrEmptyRecon()`, `loadSaleAuditDiscrepancyContext()`, `sanitizeAutoCheckReason()`, and `formatAutoCheckExplanation()` align Attention (`sale_fee_discrepancy`), Operations Summary (`fee_drift_sales`), and Fees & Payouts (`fee_variances`) on the exact same logic (including zero-transaction recon suppression, 7+ day missing-label/missing-fee checks, and owner-attested `manual_cost` / `no_label_bought` audit rows in `sync_audit`).
- **Sold-item reconciliation fix (`functions/utils/soldReconciliation.js`)**: Fixed swapped `fetchFinancesFn(accessToken, orderId, env)` call order to match `fetchEbayOrderFinances(env, accessToken, orderId)` so fresh sales auto-reconcile in the 5-step pipeline (`listing_pull -> operations_pull -> reconcile -> sold_reconciliation -> attention`) before Attention detection. Persists sanitized per-sale `reasons` in the `sold_reconcile` `sync_audit` summary row so cards state `"Automatic check could not finish this one because <reason>."` with zero raw HTTP/API/scope/PII leaks.
- **Inline Fix now & audit-logged label resolution (`src/components/attention/FeeDiscrepancyFixPanel.jsx`, `src/components/AttentionView.jsx`, `functions/api/sales/[id].js`, `functions/api/ebay/operations.js`)**:
  - Card titles include item name (plus SKU prefix) and sale date; order ID stays in evidence chips; zero buyer handles in titles.
  - Inline `"Fix now"` runs single-sale `previewFeeReconciliation({ sale_ids: [saleId], refresh_finances: true })` returning structured `sale_statuses`:
    - Actuals found: `"Apply eBay amounts"` via existing `preview_token` + `idempotency_key` path (local sale record only, zero eBay writes, `$0.00` cost copy).
    - Label missing in eBay Finances: plain statement plus inline `"Enter label cost"` and `"No label bought"` controls writing audited `sync_audit` rows with owner reason (never guesses label cost).
    - Actuals unavailable: plain reason, card stays open, Snooze/Dismiss retained.
  - Both `fee-reconcile-apply` and `PUT /api/sales/:id` (label resolution edits) trigger D1-only Attention detection (`mode: 'd1_only'`) so `Resolved` increments and variance counts decrement in lockstep.
- **Deep link, first-paint reload fix & Open Item parity (`src/App.jsx`, `src/utils/attentionHelpers.js`, `src/components/SalesLogView.jsx`, `src/components/operations/FeesPayoutsTab.jsx`)**:
  - Fixed `getViewFromPathname()` to strip `?query` / `#hash` and `navigateTo()` to compare full `pathname + search` so `/outpost/sales?tab=fees&sale_id=<id>` renders Fees on first paint with zero Dashboard flash.
  - `"Open Fees & Payouts"` links to `/outpost/sales?tab=fees&sale_id=<id>` via `buildFeesDeepLink()`; `FeesPayoutsTab` scrolls to and highlights `#fee-variance-row-<id>` (`Focused` badge).
  - `resolveAttentionOpenTarget('sale_fee_discrepancy')` routes `Open Item` to `'listing'` (rendered as the `Sale` tab on Sold items showing realized sale accounting).
- **Tests & deploy**: Added `tests/attention-fee-fix-and-deeplink.test.js` (`4/4` passing, including SSR smoke test via `esbuild`); updated `tests/attention-queue.test.js` and `tests/migration-0033-sold-reconciliation.test.js`. Full suite `1,625 / 1,625` passing across `318` suites (`0` failures); lint PASS (`311` syntax-checked, `317` em-dash scanned, `0` errors); deployed `techtrek-outpost` Version ID **`b6dc5319-412f-45bc-8727-38b8803ca220`** (superseding `ed7dceaa-d84a-4cbe-b8c7-9ffeb67d2a0a`; rollback target `ed7dceaa-d84a-4cbe-b8c7-9ffeb67d2a0a`).
- **Buyer handle suppression in Attention card body (`src/utils/attentionHelpers.js`)**: Added `'buyer_handle'` to `EVIDENCE_SKIP_KEYS` and removed it from `EVIDENCE_HUMAN_ORDER` and `EVIDENCE_LABEL_OVERRIDES` so Attention card evidence chips never render `Buyer: <handle>` while preserving item + date titles and order ID evidence chips. Regression assertion added in `tests/attention-fee-fix-and-deeplink.test.js`. Deployed `techtrek-outpost` Version ID **`c71161b4-5acf-4dda-adc2-43e126b11fc5`** (superseding `b6dc5319-412f-45bc-8727-38b8803ca220`).
- **Uncommitted files to stage explicitly**: `docs/03_features.md`, `docs/04_state.md`, `tests/attention-fee-fix-and-deeplink.test.js`, `tests/migration-0033-sold-reconciliation.test.js` (plus `src/utils/attentionHelpers.js` for this cleanup).

## Phase 2.4B: eBay Marketing REST v1 Live Adapter Contract

- **Dec 29 Production probe findings**: Token metadata confirmed `sell.marketing` present, `sell.marketing.readonly` absent, and zero `marketplace.insights` scopes. `GET /sell/marketing/v1/ad_campaign?limit=25` returned `1` active `COST_PER_SALE` / `FIXED` campaign (`166661597016`, `EBAY_US`, `fundingStrategy.bidPercentage: "9.0"`). `GET /sell/marketing/v1/ad_campaign/166661597016/ad?limit=5` returned `total=22` with `next` pagination; ads are `listingId`-keyed (`inventoryReferenceId`/`Type` null), use string `bidPercentage` (`"2.0"`), and omit `adStatus`.
- **Pagination, string formatting, and rate separation (`functions/utils/promotionControl.js`, `functions/api/ebay/tokenHelper.js`)**:
  - Added `formatEbayBidPercentage` (`.toFixed(1)` string), `parseEbayBidPercentage`, `normalizeMarketingAd` (missing `adStatus` tolerant), `isPromotionsLiveAdapterReady(env)` (default `true`; override with `EBAY_PROMOTIONS_LIVE_ADAPTER_READY="false"`), `fetchActiveCostPerSaleCampaigns`, `fetchAllCampaignAds`, and `executeEbayPromotionWriteAdapter`.
  - Same-origin `next` pagination with cycle guard and `AbortSignal.timeout(15000)` prevents truncation past 200 ads.
  - `discoverPromotedRateViaMarketing` tracks `fullAdsLoaded` and returns `campaignDefaultRate` separately, never substituting campaign default `"9.0"` or sibling ad rates for a listing's `rate`.
- **Live write adapter wiring (`functions/api/ebay/operations.js`)**:
  - `onRequestPromotionsApply` dispatches `set_rate` / `enroll` (`POST .../ad/{adId}/update_bid` or `POST .../ad` with string `bidPercentage`) and `remove` (`DELETE .../ad/{adId}`, idempotent no-op if absent) via `executeEbayPromotionWriteAdapter`, keeping kill switch (`503`), `sell.marketing` (`403`), `confirmed: true`, `idempotency_key`, 5-min HMAC `preview_token`, 10-min KV replay, Sold/state-drift `409`, `sync_audit` intent/outcome rows, and zero `auction_sales.promoted_listing_fee` edits intact.
  - `wrangler.jsonc` keeps `EBAY_PROMOTIONS_ACTIONS_ENABLED="false"` and Migration `0034` stays reserved for deferred `ebay_offers` rebuild.

## Phase 2.1B: Migration 0034, Read-Only Watcher Eligibility Sync & Fail-Closed GraphQL Gating

- **Migration 0034 (`migrations/0034_ebay_offers_live_adapters.sql`, `auction-schema.sql`)**: D1-safe table-copy rebuild of `ebay_offers` (no explicit `BEGIN`/`COMMIT`, `outpost-db` stays at `43` tables, Migration `0033` untouched). Expands `source CHECK` to include `'ebay_offer_api'`, adds `direction`, `counter_price`, `thread_id`, `shipping_est_snapshot`, `fees_snapshot`, `ad_fee_snapshot`, `net_proceeds_snapshot`, and `last_synced_at`, preserves FK cascade and 3 original indexes, and adds `idx_ebay_offers_user_dir_status`. Applied locally and remotely (`cnt_before: 0`, `cnt_after: 0`, `PRAGMA foreign_key_check: []`).
- **Read-only Negotiation eligibility sync (`functions/utils/offerControl.js`, `functions/api/ebay/operations.js`)**: `fetchNegotiationEligibleItems` executes read-only `GET /sell/negotiation/v1/find_eligible_items` with `AbortSignal.timeout(15000)`, `X-EBAY-C-MARKETPLACE-ID: EBAY_US`, same-origin `next` pagination cycle guard, and zero `sell.negotiation` requirement (`hasSellNegotiationReadScope` stays strictly isolated). Normalized `eligible_watcher_items` cache in `RATE_LIMIT_KV` (30-min TTL) without inserting into `ebay_offers` or inflating `open_offers`.
- **Fail-closed GraphQL & watcher write gating (`functions/utils/offerGraphqlAdapter.js`, `wrangler.jsonc`)**: Added `isOffersLiveGraphqlEnabled(env)` (`EBAY_OFFERS_LIVE_GRAPHQL_ENABLED="false"`) and `isWatcherOfferSendEnabled(env)` (`EBAY_WATCHER_OFFER_SEND_ENABLED="false"`) alongside `EBAY_OFFERS_ACTIONS_ENABLED="false"`. GraphQL adapter contains zero introspection queries and zero guessed field signatures, failing closed with `0` outbound calls while `OFFER_GRAPHQL_SCHEMA_VERIFIED = false`.
- **Direction filtering, UI & logging**: `OFFER_EXPIRING_SOON` (`attentionEngine.js`) and `getOperationsSummary` `open_offers` / `expiring_offers` skip `direction === 'outbound'`. `OffersWatchlistTab.jsx` adds a collapsible **Eligible for watcher offer** sub-section inside **Sales Log > Offers** (`OPS_TABS` stays `5`, zero raw scopes/API/HTTP/em dashes). `SAFE_LOG_KEYS` adds only non-PII `adapter`, `eligible_count`, and `graphql_gated`. `evaluateOfferCapabilities` preserves its 3-key shape while `evaluateOfferAdapterCapabilities` adds `watcher_offers_read` and `graphql_enabled`.
- **ADR, tests & deploy**: Created `docs/adr/0007-offers-live-adapters-negotiation-and-graphql-gating.md` and deleted `docs/_plans/phase21b-offers-live-adapters.md`. Added `tests/phase21b-offers-live-adapters.test.js` (`12/12` passing). Full suite `1,642 / 1,642` passing across `319` suites; lint PASS (`313` syntax-checked, `319` em-dash scanned, `0` errors); deployed `techtrek-outpost` Version ID **`83d5f3b9-265f-4630-aa6e-feddb45d3fdb`** (superseding `be1b95b0-f01b-4c52-819b-e4514e9147cb`).
- **Tests & deploy**: Expanded `tests/phase24-promoted-listings.test.js` (`15/15` passing). Full suite `1,630 / 1,630` passing across `318` suites (`0` failures); lint PASS (`311` syntax-checked, `317` em-dash scanned, `0` errors); deployed `techtrek-outpost` Version ID **`be1b95b0-f01b-4c52-819b-e4514e9147cb`** (superseding `c71161b4-5acf-4dda-adc2-43e126b11fc5`).


## Vine Tax Cost Canonical Landing Cost & eBay Finances Voided-Label Netting

Fixed two canonical cost and payout defects traced on item `OP-260902-UNFX` / eBay order `09-15449-38224`:

1. **Canonical Vine Landing Cost (`isVineItem` / `resolveVineLandingCost` in `functions/utils/auction.js`)**:
   - For any Vine item with a valid non-negative `tax_cost`, `tax_cost` IS the base acquisition cost: `unit_price = round2(tax_cost)`, `prorated_tax = 0` (no double-counting during invoice proration), and `true_total_cost = round2(tax_cost + addon_cost)`.
   - Enforced across `POST /api/import/amazon`, `POST /api/import/batch`, `POST /api/invoices`, `POST /api/items`, `PUT /api/items/:id` (automatically syncing linked `auction_sales` `true_total_cost`, `net_profit`, and `roi_pct`), `functions/utils/sales.js`, `POST /api/sales`, `PUT /api/sales/:id`, `reconcileAndSaveEbaySale`, `src/utils/pricingMetrics.js`, `src/components/AmazonItemModal.jsx`, `src/components/edit/EditTabVineScout.jsx`, and `src/components/edit/AcquisitionCostCard.jsx`.
2. **eBay Finances Voided Label Netting, Pass-Through Sales Tax Exclusion & Fee Split (`functions/api/ebay/tokenHelper.js`)**:
   - `fetchEbayOrderFinances` now delegates transaction aggregation directly to `summarizeOrderFinancesTransactions` with structured JSON logging.
   - Honors `bookingEntry` (`CREDIT` reduces expense, `DEBIT` increases expense) across `SHIPPING_LABEL`, `NON_SALE_CHARGE`, and shipping-label `CREDIT`/`REFUND` adjustments. Tracks `shipping_label_debits`, `shipping_label_credits`, `shipping_label_cost`, and `has_shipping_label_txns` so all-voided `$0.00` orders overwrite stale label costs while unposted label orders preserve existing `actual_shipping_cost`.
   - Excludes pass-through eBay-collected sales tax from `seller_gross_amount` / `gross_sale_amount` (derived as `saleCreditAmount + saleTotalFee` for `SALE` transactions; tax tracked separately as `ebay_collected_tax`).
   - `buildFinancesSummary` preserves `bookingEntry` and non-PII `references` inside `finances_api_raw`; `extractFeeLinesFromTransactions` preserves signed debit/credit amounts.
   - `reconcileAndSaveEbaySale` stores `platform_fees_amt = final_value_fee + regulatory_fee` only (never double-packing `promoted_listing_fee` or `payment_processing_amt`).
   - Updated `POST /api/ebay/reconcile`, `functions/utils/ebayOperations.js`, `functions/utils/soldReconciliation.js`, `functions/utils/feeDiscrepancy.js`, `src/utils/itemSummaryMetrics.js`, and `src/components/edit/EditTabFinancials.jsx` (`??` nullish handling for genuine `$0.00` realized fields and `payment_processing_amt` display).
3. **Preview-First Vine Landing Cost Backfill Endpoints**:
   - `POST /api/ebay/operations/vine-cost-reconcile-preview` (read-only dry-run diff + HMAC `preview_token`).
   - `POST /api/ebay/operations/vine-cost-reconcile-apply` (verifies `preview_token` and `idempotency_key`, updates `auction_items` and linked `auction_sales` atomically via chunked `env.DB.batch`, writes `sync_audit` entries, with compensating rollback on error).
   - Registered in `src/worker.js` `ROUTE_MANIFEST`, `functions/utils/v1RouteCatalog.js`, and regenerated `docs/v1-api-reference.md` (168 routes).

## Attention Cleanup, Stale Sold Auto-Repair & Store Reports (Dec 29, 2026)

1. **Auto-repair stale `listing_status` (`functions/utils/soldReconciliation.js`, `functions/api/sync/all.js`, `functions/api/items/[id].js`)**:
   - Added `repairStaleSoldListingStatus` step (`steps.auto_repair`) inside `executeSyncAllPipeline` (shared by `POST /api/sync/all` and the 30-minute cron) after `operations_pull`, `reconcile`, and `sold_reconciliation`, before `attention` detection.
   - Local-only (zero eBay writes, zero buyer PII): sets `listing_status = 'Sold'` only when a recorded sale exists, `status = 'Sold'`, `listing_status = 'Active'`, canonical eBay listings were loaded, `ebay_listing_id` is present, and `live_ebay_active === false`. Writes one `auto_repair_listing_status` `sync_audit` row per repair with SKU, old/new value, and `ebay_order_id`.
   - Skips repair when `live_ebay_active` is `true` or unknown (canonical unavailable or missing `ebay_listing_id`); warning copy notes the listing may still be live and offers `Fix now` to open the item Listing tab.
   - Resolved warnings from auto-repairs stamp `resolution_evidence.cleared_reason = 'auto-repaired'` and `auto_repaired: true`.
   - Fixed `PUT /api/items/:id` so `Draft` -> `Active` promotion never fires on `Sold` items.
2. **Actionable Reconcile conflict criticals (`functions/api/ebay/reconcile-inventory.js`, `functions/utils/attentionEngine.js`, `src/components/AttentionView.jsx`)**:
   - `compactReconcileDiffPayload` now preserves truncated `outpost_value`, `ebay_value`, `winner`, and `reason` on `three_way_fields` entries where `outcome === 'conflict'`.
   - `RECONCILE_CONFLICT_OR_ERROR` builds structured `conflict_details` (SKU, item name, field, local value, eBay value, winner/reason, fallback to live item/snapshot for compacted legacy rows, and sync errors). Card title names the first conflicted SKU and field (never count-only when rows exist), body lists every conflict with `Fix now`, and `conflict_signature` resets `occurrence_count = 1` and `first_seen_at` whenever conflict evidence changes.
3. **Store reports separated from Attention queue (`functions/utils/attentionEngine.js`, `functions/api/dashboard.js`, `src/components/AppLayout.jsx`, `src/components/AttentionView.jsx`, `src/components/DashboardView.jsx`)**:
   - Exported `STORE_REPORT_RULES` (`aging_listed_180d`, `aging_listed_90d`, `listing_specifics_incomplete`, `price_below_market`, `price_above_market`) and `getStoreReports`.
   - Zero data loss: open report rows stay persisted in `attention_items` and are returned in `store_reports` on `GET /api/attention` and `GET /api/dashboard`. Default `GET /api/attention` (`status=open`) returns only `critical` + `warning` items, `counts.open_total` counts `critical + warning` only, and `AppLayout` badge counts `critical + warning` only.
   - Added **Store reports** section to `DashboardView` with plain-English basis, count pill, and deep link (`View items`) into filtered Inventory & Pricing (zero new tabs).

## eBay Condition Push Parity, Preview Accuracy & Snapshot Field Separation [ACTION ID: COND-003 / EBAY-019]

Fixes three eBay condition defects: the push preview omitting condition, revise-item rejecting condition-only payloads, and the item snapshot returning a listing status as the item condition.

1. **Push preview condition field (`functions/utils/syncPreview.js`)**:
   - `buildPushPreview` always lists a `condition` field in `fields`, so every push preview exposes it alongside title, description, condition_description, aspects, price, quantity, shipping, and photos.
   - The field is surfaced as a real diff (`changed=true`, `default_selected=true`, present in `changed_fields`, and `revise_diff.condition.changed=true`) only when the caller explicitly requests condition via `patch.condition` or `selected_fields` containing `condition`.
   - When a condition patch is supplied, `proposed_value` is the requested condition compared against live eBay with `valuesEqualNormalized('condition', ...)` (synonyms such as `New with tags` and `NEW` stay equal). Otherwise the stored Outpost condition is the reference value and `changed` stays `false`.
   - Result: title/description/aspects-only pushes and implicit compares (`patch: {}`) never report a false condition diff and never silently rewrite the live eBay condition, while an explicit condition push reports `from` (live) and `to` (requested) accurately.
2. **revise-item condition support (`functions/api/ebay/revise-item.js`)**:
   - `POST /api/ebay/revise-item` accepts `condition` (or `ebay_condition`) as a first-class revisable field. A `dry_run: true` call with only `condition` returns `200` with `condition` in `changed` and `diff.condition`, replacing the previous `400` "provide at least one of title, description, description_replace, or aspects".
   - `condition` is validated (`condition must be a string`, non-empty, alias-consistent), mapped into the push patch, and applied through the shared `executePushWrite` path (preview token, idempotency, and read-back) exactly like title, description, and aspects.
3. **Item snapshot condition vs listing status (`functions/api/ebay/tokenHelper.js`)**:
   - `fetchEbayItemSnapshot` no longer falls back to the Sell Inventory `raw_status` (listing status, for example `Active`) when the inventory condition is absent. The `inventory` fallback returns the real item condition or `null`.
   - `condition` is now strictly separate from `status` (`Listed`/`Sold`/`Unsold`) and `raw_status` (`Active`/`Ended`/`Completed`), so consumers never read a listing status as an item condition.



## Outpost UI Redesign Tranche 1 (T1): Density, Duplicates, and Plain English

- **Global Compact Density Default & Header Toggle (`AppLayout.jsx`, `InventoryContext.jsx`, `userSettings.js`, `index.css`)**: Sets `compact` as the default density (`data-density="compact"` on `document.documentElement`), exposes CSS custom properties (`--row-py`, `--card-p`, `--section-gap`, `--control-h`) for `compact` and `comfortable`, persists under `outpost_user_settings_v1` with `outpost-settings-updated` event compatibility, and mounts `[data-testid="global-density-toggle"]` in a slim persistent header bar above `<main>`.
- **Dashboard 2-Screen Redesign (`DashboardView.jsx`)**: Compacts the Dashboard into Screen 1 (single primary CTA `Sync All`, inline Auto-Sync freshness popover, unified Attention & Operations bar, 6-card Portfolio KPI row with canonical eBay ID coverage parity merged inline, 2-column Action Focus row, and 1-line `dashboard-traffic-summary`) and Screen 2 (`[data-testid="dashboard-secondary-reports"]` tabbed switcher holding Monthly & Categories, Non-Vine Cash Flow, Store Reports, Channels & Auth, Profitability, and Recent Activity). Removes duplicate `healthAlerts` from `MarketAlertsPanel.jsx`, redundant header buttons, standalone Dashboard `ListedCountsBadge` strip, and duplicate `Active Capital` footer. Partial endpoint failures display a non-blocking dismissible amber banner.
- **Canonical Metrics & Plain English (`src/utils/canonicalMetrics.js`, `src/utils/plainEnglishCopy.js`)**: Centralizes `selectAttentionCounts`, `selectCompletenessCounts`, `selectStatusCounts` (Outpost Drafts separate from Facebook Drafts), `selectPhotoHealth` (link/match checks `Broken / Mismatched Photos` separate from Readiness `<4`/0 `Low / Missing Photos`), `selectPortfolioValue` (explicit `Listed items only` vs `All Active` vs `Filtered (N)` bases), and `selectAgingRepriceCount`. Maps domain jargon to plain English (`Return on Sold Cost`, `Auto-Sync`, `Break-Even Price` at $0 profit distinct from `Target Margin Price`, `Fee Mismatch`, `Photo Mismatch`, `checks used`, `Clearance (90d+)`, `Quality NN`, `Break-Even & Profit`, `Item Cost`).
- **Consolidated Inventory Controls & Rows (`InventoryHubView.jsx`, `InventoryCommandBar.jsx`, `InventoryDataGrid.jsx`, `InventoryGridRow.jsx`)**: Deletes `InventoryMetricsStrip.jsx`, `SavedViewsBar.jsx`, `showMetrics` state, and duplicate `#inventory-status-filter` dropdown. Unifies Search, Status chips, `Filters` popover, Sort, Table/Cards, Columns, `Tools` menu, `+ Invoice`, quick health/saved-view chips, and basis-labeled inline telemetry into `[data-testid="inventory-control-band"]`. Halves row padding via `var(--row-py)`, collapses status metadata to 2 compact lines, shrinks `actions` column to `156px` default (`150px` min), and replaces 7 icon-only buttons with labeled `Edit`, context-aware `Fix now` / `Listing`, and a `More` menu. Inline `Fix now` links route strictly in-app to `EditItemModal` (zero new browser tabs).


## Outpost UI Redesign Tranche 2 (T2): Item Modal Redesign

- **Default Tab Behavior & T1 Deep-Link Handoff (`src/utils/itemModalTabs.js`, `src/components/EditItemModal.jsx`, `src/components/InventoryHubView.jsx`)**:
  - Added `LAST_MODAL_TAB_STORAGE_KEY`, `getLastVisitedModalTab`, `setLastVisitedModalTab`, `FIX_ANCHOR_ALIASES`, `normalizeFixGuide`, and `resolveInitialItemModalNav`.
  - Standard Edit opens (`initialTab = null` from `InventoryHubView.jsx`) open `Details` on a fresh session and remember the last-visited tab in `sessionStorage` thereafter (silent fallback from `vine` to `details` on non-Vine items).
  - Explicit `Fix now` deep links from T1 (`{ anchor: 'item-photo-manager' }`, `{ anchor: 'fix-anchor-list-price' }`, or full `DEDUCTION_FIX_MAP` guides) always override session memory, normalize `anchor` -> `anchorId`, fall back to DOM `#id` lookup, auto-expand ancestor `<details>`, scroll smoothly, and keep zero new browser tabs.
- **Slim Shared Modal Chrome (`EditModalHeader.jsx`, `EditModalSummaryBar.jsx`, `EditTabNav.jsx`, `EditItemModal.jsx`)**:
  - Compacted shared modal header (`px-3 sm:px-4 py-2`, `w-9 h-9` thumbnail), summary bar (`py-1`), and tab bar (`sm:py-2 sm:px-3`) using T1 density tokens (`space-y-[var(--section-gap)]` on `#edit-item-form`).
  - Replaced dual competing readiness pills (`Ready 6/6` + `89/100`) with a single clickable `data-testid="canonical-readiness-pill"` and plain-English KPI labels (`Asking`/`Sold`, `Item Cost`, `Break-Even`/`Proceeds`, `Net`).
- **Details Tab Compacted (`src/components/edit/CollapsibleSection.jsx`, `src/components/edit/EditTabDetails.jsx`, `src/components/forms/DynamicItemFields.jsx`)**:
  - Split Details into 6 `CollapsibleSection` blocks (Photos & Verification `#item-photo-manager`, Identity & Classification, Specifics & Profile, conditional Authentication & Certification, Condition/Prep/Description, Package Specs & Private Notes) targeting `<= 1600px` at `1920x800`.
  - Preserved `#item-photo-manager`, `data-testid="item-photo-manager"`, and all `DEDUCTION_FIX_MAP` `data-fix-anchor` targets; added `0 required (verified)` emerald badge on collapsed Specifics summary; added optional `compact` prop to `DynamicItemFields.jsx`.
- **Pricing Tab Compacted & Plain English (`src/utils/plainEnglishCopy.js`, `src/components/edit/EditTabFinancials.jsx`, `src/components/edit/AcquisitionCostCard.jsx`)**:
  - Extended `PLAIN_ENGLISH_LABELS` and `PLAIN_ENGLISH_TOOLTIPS` with `fvf` (`eBay fee`), `etv` (`Estimated Tax Value`), `pillarProfit` (`Profit Breakdown`), `pillarCost` (`Item Cost & Sourcing`), and `pillarFloors` (`Break-Even & Target Margin`, matching `computePricingFloors`).
  - Removed dead `showFormulas` state / `Show Math` toolbar, unreachable `appliedSuggested` / `suggestedVariance` / `handleApplySuggestedOrTarget`, unused `compsSlot`, bulky 4-tile read-only card, and duplicate `Landed Cost Formula Bar`.
  - Kept `EditTabListing.jsx` untouched as the single editable price home (`id="listing-current-price"`); Pricing renders a slim Listing handoff strip (`pricing-readonly-snapshot`, `financials-suggested-snapshot`), 2-column desktop Profit Breakdown + Break-Even & Target Margin (with `<details>` formula math), and compact `AcquisitionCostCard` (single equation strip, Vine ETV tooltip kept off Pricing body).
- **Unified Readiness Selector (`src/utils/canonicalMetrics.js`, `EditTabReadiness.jsx`, `CompletenessBreakdownCard.jsx`)**:
  - Added pure `selectItemReadiness({ completeness, item, form, syncSettings, isSold })` as the single canonical owner of verdict, score, `passedChecks/totalChecks`, badge count, CTA label (`Fix now`), and `summaryPill`.
  - Resolves OP-261116-PG6L (`89/100`, `Good`, Photos `5/15` with 2 photos, `photos_under_4`) cleanly as `Can Improve`, `7/8 checks`, badge `1`, `Fix now`, `89/100 - 1 fix` (never `Ready 6/6`).
  - Elevated Actionable Fixes above the compact 4-column category grid, restored `(Paper COA)` tag, removed repeated Readiness header card, and made `Category Specifics Checklist` collapsible.
- **Activity Tab Compacted (`src/utils/itemTimeline.js`, `EditTabPerformance.jsx`, `EditTabHistory.jsx`)**:
  - Collapsed daily SVG traffic charts behind a toggle with a 2-chart switcher (`Appearances & Views` / `Click & Purchase Rates`) and tightened KPI cards.
  - Added `classifyTimelineEventType` event-type filter, `Hide routine checks` toggle, 15-row initial pagination (`Show more`), `isTimelineEntryUndoable` strict Undo scoping (removed noisy collapsed per-row Undo footer strip), and explicit `Historical` vs `Current` basis labels on `comp_snapshot` rows and expanded diffs via `formatHistoricalVsCurrentBasis`.
- **Verification & Plan Retirement**:
  - Added `tests/outpost-ui-redesign-t2.test.js` (`8` tests) and updated `tests/item-modal-tab-consolidation.test.js` line 872 to assert `data-testid="canonical-readiness-pill"` instead of legacy `Ready 6/6`.
  - Gates: `npm run lint` PASS (`317 files syntax-checked, 322 files em-dash scanned, 0 errors.`), `npm test` PASS (`1,680 / 1,680` across `332` suites, `0` failures), `npm run build` PASS (`5.29s` SSR, `5.95s` client).
  - Retired `docs/_plans/outpost-ui-redesign-t2.md`. Deployed in `techtrek-outpost` Version ID **`524e91ef-f5e5-41c9-ab61-25c264c2ee34`** (`https://techtrekgt.com/outpost/`; `1920x800` live browser verification pending).


## Outpost UI Redesign Tranche 3 (T3): Per-Section Listing Builder & Unified Reconcile UI [ACTION ID: UI-REDESIGN-T3]

- **Unified 8-section Listing Builder (`src/utils/listingSections.js`, `src/components/listing/ListingSectionCard.jsx`, `src/components/listing/ListingSectionBoard.jsx`, `src/components/edit/EditTabListing.jsx`)**:
  - Consolidated the Listing tab onto 8 ordered per-section cards: `Title`, `Subtitle`, `Description`, `Item Specifics`, `Condition`, `Photos`, `Price & Offers`, and `Shipping & Returns`.
  - Each card renders 3 compact columns (`Outpost copy`, `eBay live copy`, `Final copy (editable)`), a status pill (`In sync`, `Differs`, `Outpost newer`, `eBay newer`, `Outpost draft`), and per-section actions (`Use Outpost`, `Use eBay`, `Pull section`, `Push section`).
  - Collapsed cards keep their body mounted with `hidden` and `aria-hidden={!isOpen}` (0px collapsed height at 1920x800 while preserving all DOM anchors and read-only/checklist `data-testid` targets in SSR and in-app anchor jumps).
  - Non-mutating `livePreviewState` keeps `isDirty` false on clean open when fetching live eBay comparison copy or account policies.
  - Preserved T2 single editable price invariant (`id="listing-current-price"` owned by Listing tab; Pricing tab stays read-only), `eBay Condition Details` descriptor heading, and exact currency text inside `data-testid="single-suggested-price"`.
- **Sticky Listing Footer & Bulk Actions (`src/components/edit/EditModalFooter.jsx`, `src/components/EditItemModal.jsx`)**:
  - Footer on Listing tab renders `Save final to Outpost`, `Preview full diff`, and `Push final to eBay` with `"$0.00 to check. Nothing changes on eBay until you confirm."`.
  - Preserved `handleOpenPushPreview(customPatch = null)` signature via `pendingSyncSectionRef` + `handleOpenPushPreviewForSection` wrapper for `tests/sync-preview-auto-recovery.test.js` parity.
  - Removed duplicate inline Push button from tab body; whole-listing Pull/Push bulk actions live in the compact `listing-workspace-toolbar`.
- **Unified Reconcile & Attention Conflict Resolution (`src/components/sync/SyncDiffModal.jsx`, `src/components/sync/ReconcileQueueModal.jsx`, `src/components/AttentionView.jsx`, `src/utils/attentionHelpers.js`, `src/utils/plainEnglishCopy.js`)**:
  - `SyncDiffModal` reuses the exact same `ListingSectionBoard` / `ListingSectionCard` component (added `initialSection`, `conflictGuidance`, `allowDirectionSwitch`, Pull/Push toggle, `"$0.00 to check"` header, and checkbox `stopPropagation` guard).
  - `ReconcileQueueModal` routes conflict rows to a single `Resolve Conflict` button opening unified `SyncDiffModal` on the conflicted section.
  - `AttentionView` displays plain-English severity badges (`ATTENTION_SEVERITY_COPY`), consequence/recommended-value guidance via `buildConflictGuidance`, and opens unified `SyncDiffModal` in-place via `Fix now` (zero new tabs, `< 3` clicks for Simpsons `OP-261116-PG6L`).
  - `resolveAttentionOpenTarget` routes listing-owned conflict fields (including `condition`) to `tab: 'listing'` while keeping `cert_number` / `authenticator` on `tab: 'details'`.
- **Additive Backend & Sync Contracts (`functions/utils/itemTypeSchema.js`, `functions/utils/syncModel.js`, `functions/utils/syncPreview.js`, `functions/api/ebay/sync-preview.js`, `functions/api/ebay/sync-apply.js`, `functions/api/ebay/revise-item.js`)**:
  - Added `ebay_subtitle` allowlist/form mapping (`itemTypeSchema.js`, `syncModel.js`, `itemFormMapper.js`, `syncDiffHelpers.js`, `auctionApi.js`). Subtitle stays push-protected, unchecked by default, omitted when empty on both sides, and emits `SUBTITLE_UPGRADE_FEE_NOTICE` when non-empty.
  - Fixed `executePushWrite` in `syncPreview.js` to write `auction_items.item_condition` in D1 and advance `ebay_sync_snapshots` read-back baseline when `condition` is pushed.
  - Added additive response metadata (`correlation_id`, `field_sync_status`, `baseline_present`, `ebay_offer_metadata`, `fields[].sync_status`) and structured JSON logs (`scope: 'ebay_sync'`, zero tokens/secrets/PII).
  - `sync-apply.js` triggers best-effort D1-only `runAttentionDetection(..., { mode: 'd1_only', trigger: 'sync_apply' })` after apply.
  - Added `'condition'` to `PUSH_SUPPORTED_SNAPSHOT_FIELDS` (`functions/utils/syncSnapshot.js`) so `reconcile-inventory.js` aligns with direct `condition` push support, and aligned the Coldplay assertions in `tests/audit-tranche-1-regressions.test.js`.
- **Dead Code Deleted**: Removed `src/components/listing/ListingPricingBar.jsx`, `src/components/listing/EbayIntelligenceDrawer.jsx`, `src/components/listing/LiveCompsMarginDrawer.jsx` (zero remaining references), and stale `LiveCompsMarginDrawer` comment in `functions/utils/pricingComps.js`.


## Outpost UI Redesign Tranche 4 (T4): Sales Log & Settings [ACTION ID: UI-REDESIGN-T4]

- **Sales Log Ledger (`src/utils/userSettings.js`, `src/utils/plainEnglishCopy.js`, `src/components/SalesLogView.jsx`)**:
  - Tuned `DEFAULT_SALES_COLUMNS` (`actions` raised to `minWidth: 120, defaultWidth: 128`, `item_name` `120/154`, `platform` `76/88`, `sale_date` `74/78`) for exact `980px` defaultWidth / `880px` minWidth totals so all 12 columns fit `1920x800` (and `1280px`) with compact density (`py-[var(--row-py)]`).
  - Removed duplicate `All Platforms` dropdown and `platformFilter` state; kept channel chips (`All`, `eBay`, `Facebook`) as the single platform filter.
  - Added `SALES_LOG_COPY` in `src/utils/plainEnglishCopy.js` and replaced undefined `All: -` Fees subline with labeled `eBay fee` and `Fees + ship` lines plus plain-English tooltip.
  - Added dashed border, hover highlight, and subtle pencil icon affordances around inline-editable `Gross` and `Shipping` cells (`InlineEditableCell`).
  - Replaced unlabeled icon-only row actions with labeled `Edit` and `More` (`role="menu"` / `role="menuitem"`, Escape-close) buttons matching T1 Inventory; zero `target="_blank"` links for in-app actions.
- **5-Tab Chrome & Calm Permission States (`src/components/SalesLogView.jsx`, `src/components/operations/*`)**:
  - Added `role="tablist"`, `role="tab"`, `aria-selected`, bottom-accent active styling, and a per-tab `data-testid="sales-tab-header"` strip showing tab title, 1-line subtitle, and primary action (`Record sale` on Ledger, `Pull eBay Operations` on Operations tabs). Dropped `subreqs` jargon from the ops sync timestamp.
  - Updated permission notices across `ShippingQueueTab.jsx`, `ReturnsCasesTab.jsx`, and `FeesPayoutsTab.jsx` to calm slate/cyan non-error styling (`Info` icon); left red styling strictly for genuine errors and overdue/blocking badges.
- **Offers Tab (`src/components/operations/OffersWatchlistTab.jsx`)**:
  - Kept `Incoming buyer offers` and `Pending counters` at top; replaced `showAllHistory` slice toggle with a collapsed-by-default `CollapsibleSection` labeled `Expired & Closed (N)` preserving `Watch & history` text and all fail-closed GraphQL/watcher guardrails.
- **Settings (`src/components/sync/GlobalActivityPanel.jsx`, `src/components/SettingsView.jsx`)**:
  - Collapsed `GlobalActivityPanel` by default behind `CollapsibleSection` (`settings-activity-log`) with entry count + latest timestamp summary and `15`-row `Show more` pagination (`activity-log-show-more`).
  - Added sticky top-aligned `settings-fees-save-bar` with dirty indicator and Cancel/Save buttons on the Marketplace Fees tab when editing a platform.
  - Reordered Data & Reports tab into read-only `Exports & Reports (read-only)` plus a separated `Import / Danger Zone` (`settings-import-danger-zone`) gating `Launch Importer` behind `ConfirmModal`.
  - Added `Display Density` control (`settings-density-control`) in View & Categories wired to `useInventory()` (`density`/`setDensity`) and listening to `outpost-settings-updated` so it stays bidirectionally synced with T1's global header density toggle.
- **Chrome Deleted**: Removed duplicate `All Platforms` dropdown, `All: -` Fees subline, unlabeled icon-only Ledger row actions, `showAllHistory` slice toggle in Offers, and `docs/_plans/outpost-ui-redesign-t4.md`.

## Authenticated Render Recovery & Error Isolation [ACTION ID: UI-RECOVERY-001]

- **AppLayout TDZ Fix (`src/components/AppLayout.jsx`)**: Moved `activeViewLabel` computation below `const visibleNavItems = [...NAV_ITEMS]` and the admin nav entry push, resolving the authenticated `ReferenceError: Cannot access 'visibleNavItems' before initialization` blank white screen on `/outpost/dashboard`.
- **Top-Level Error Boundary (`src/components/ui/ErrorBoundary.jsx`, `src/App.jsx`)**:
  - Added `AppErrorBoundary` wrapping `MainContent` inside `App` (above `AppLayout`, `InventoryProvider`, and view routes) and replacing the inline `ErrorBoundary` inside `MainContent`.
  - Emits structured `console.error` logs with `scope: 'outpost_ui_error_boundary'`, `correlation_id`, `error_name`, and sanitized `error_message` (zero secrets, tokens, cookies, or PII).
  - Displays a plain-English recovery card with working `Reload` and `Sign out` buttons and the `correlation_id`, while preserving chunk-load auto-reload behavior.
- **Per-Tile Dashboard Isolation & Null Guards (`src/components/DashboardView.jsx`)**:
  - Added `TileErrorBoundary` wrappers around Attention & Operations bar, Portfolio KPIs, Unlisted Stock to List, Photo & Listing Quality Health, Traffic summary, and Secondary Reports.
  - Added defensive null/missing guards for `inventory`, `sales`, `listed_counts`, `monthly_trend`, `categories`, `authenticators`, `platforms`, `recent_sales`, `recent_acquisitions`, `attribution`, `store_reports`, `freshness`, and `opsSummary` plus optional `initialData` prop for deterministic SSR regression tests.
- **Regression Coverage (`tests/dashboard-auth-render-regression.test.js`)**: Covers signed-in owner-shaped `AppLayout` + `DashboardView` rendering, null/missing dashboard fields, `AppErrorBoundary` recovery card + structured log sanitization, and `TileErrorBoundary` isolation.

## Duplicate Inventory Guard, Merge Cleanup Tool & Phantom Conflict Fix [ACTION ID: DUP-GUARD-001]

- **Shared duplicate matcher (`functions/utils/duplicateGuard.js`)**: `findDuplicateInventoryMatch` matches an incoming Amazon / VineScout payload against existing inventory by ASIN (`auction_items.asin` or `attributes.asin`), Amazon order ID (`order_id`, `attributes.order_id`, notes marker), or normalized title + source (`normalizeTitleKey`, `normalizeSourceKey`, `titlesMatch`). Read-only; no inventory writes.
- **Import guard (`functions/api/import/amazon.js`, `functions/api/import/amazon-url.js`)**:
  - Sold or Listed match returns HTTP 409 `duplicate_blocked` with `existing_item_id`, `existing_sku`, `existing_status`, `attempted_sku`, and `requires_add_another_unit: true`; no new item or invoice is created.
  - Audit row `sync_audit.operation = 'duplicate_blocked'` (direction `local_only`, result `conflict`) names both the existing SKU and the attempted SKU.
  - Available match links the incoming source to the existing row (`is_existing: true`, `linked_item_id`) so a re-import creates 0 new items.
  - `add_another_unit: true` is the explicit escape hatch for true second units on a shared ASIN.
- **Merge cleanup tool (`POST /api/items/merge-duplicate`, route 169 in `src/worker.js`)**:
  - `mode: 'preview'` returns the gap-fill diff (field fills, attribute fills, merged photo union, notes fill), preserved target sales, invoice deletion flag, and an HMAC `preview_token` bound to both row fingerprints and the plan.
  - `mode: 'apply'` requires the token (400 when missing, 409 on stale/mismatched hashes), moves gap-fill fields into the surviving item, deletes the empty duplicate row, deletes the duplicate invoice only when it has no other items, and appends `sync_audit.operation = 'duplicate_merged'` naming both SKUs.
  - Hard safety: a duplicate with any `auction_sales` row (ON DELETE RESTRICT) or an eBay listing link is rejected with 409; target sales are never touched, so the 3Z88 Aug 25 sale is preserved. Zero eBay writes.
- **Known non-persistence excluded from phantom conflicts (`functions/utils/syncPreview.js`, `functions/api/ebay/reconcile-inventory.js`)**: `buildPullPreview` consults `loadCondDescNonPersistenceContext` + `evaluateConditionDescriptionNonPersistence`; known non-persistence `condition_description` rows are marked `known_non_persistence: true`, `changed: false`, `conflict: false`, `winning_side: 'none'`, `default_selected: false`, and are surfaced in `known_non_persistence`. Reconcile review warnings only flip `pull_available` to `conflict` when an actionable (non known non-persistence) pull field remains.
- **Field labels**: `Condition` (`condition`) and `Condition Description` (`condition_description`) stay distinct via `FIELD_LABELS` (`functions/utils/syncModel.js`).
- **Phantom conflict cleanup migration (`migrations/0035_clear_condition_description_phantom_conflicts.sql`)**: appends one `sync_audit` row (`operation = 'phantom_conflict_cleared'`) per stale item, reclassifies `conflict` items whose only conflict field is `condition_description` to `no_changes` (empty `conflict_fields`, `phantom_conflict_cleared: true`), decrements run `conflict_count`, and resolves the open `reconcile_conflict_or_error` attention card that referenced `condition_description`.
- **Dashboard Unlisted Stock rows (`functions/api/dashboard.js`, `src/components/DashboardView.jsx`)**: `unlisted_queue` now returns `status` and `source` (`attributes.source`, then `source_vendor`, then `Unknown`) alongside `sku` and `created_at`; each row renders SKU, status, created date, and source.
- **Regression coverage (`tests/duplicate-guard-and-merge.test.js`)**: ASIN / order ID / normalized title + source blocking, `duplicate_blocked` audit with both SKUs, Available re-import creating 0 new items, `add_another_unit`, merge preview/apply token gating, Aug 25 sale preservation, empty duplicate + invoice deletion, `duplicate_merged` audit, sale-bearing duplicate rejection, and stale token rejection.
