# Outpost State Management Documentation

## Current Snapshot (Quick Read: Stop Here for Routine Tasks)

- **As of**: 2026-12-31 (cert-resolution hardening deployed; zero D1 schema change, zero migrations, zero new routes, zero new dependencies, zero secrets)
- **Active Worker Version ID**: `827b3b5e-60e4-4fd5-ac98-53a6afac973e` (commit `32a796b3`, rollback target `585ccef8-6354-4f03-b7af-9c2ca88bedf6`, the MUSE HOLD closure version)
- **Deploy identity check**: `GET https://techtrekgt.com/outpost/api/version` -> `200` (`api_version: "1"`, `current_prefix: "/outpost/api/v1"`, `status: "ok"`); SPA shell byte length is informational only
- **Base path**: `/outpost/` (never redirect subpath to root `/`)
- **Database**: `outpost-db` D1 binding (`env.DB`); multi-step writes use `env.DB.batch()` or compensating rollbacks
- **Sync timestamp rule**: `last_ebay_sync_at` stamps only on 100 percent successful sync completion (`status = 'success'`)

### Live Attention & Open Issues
- **MUSE Review Correlation ID**: `7d345988-d71a-4b08-a300-ae7f38e6c40e` (against `6cd6541f-36bd-44b0-90c4-681ceee3e72f`)
- **Live counts**: `critical = 1`, `actionable = 11`, `open = 12` (`warning = 0`; `info` rules `missing_package_weight_dims` and `missing_storage_location` stay outside `open_total`)
- **Open critical note**: sole open critical is Rison return (eBay Post-Order return `11-15547-57816`, `$63.20`, status `ITEM_DELIVERED`, due `2027-01-06T07:59:59Z`)
- **MUSE HOLD status**: closure implemented (commit `6ab5e98f`) and deployed as Version ID `585ccef8-6354-4f03-b7af-9c2ca88bedf6`; the superseded rollback target is `f56e33ea-ca0d-4e6b-8fb1-dce706f6b482`, the version the HOLD was raised against. See the MUSE HOLD Closure entry under `Canonical Sync Diff State`

### Auth, Security & Redaction Notes
- **MUSE auth**: `X-Muse-Api-Key` / Bearer plus SSO cookie; single-credential rule returns HTTP `400` on dual credentials
- **Admin routes**: `session_admin` routes are cookie-only
- **Hardening**: timing-safe key comparison, rate limiting with no exemption, `token_version` checked on every authed request
- **Edge vs Worker**: unauthenticated protected API routes may hit Cloudflare edge/WAF `403` ahead of Worker `requireAuth` `401`; independent read-only check saw `GET /outpost/api/v1/items` -> `401` and `GET /outpost/api/version` -> `200`; edge-`403` on write routes remains unverified live
- **Redaction**: zero secrets, cookies, tokens, JWTs, or `.dev.vars` values in docs or commits

### Where to Read More
- **Default `Read first:` policy**: Start with this `Current Snapshot` block plus only the single doc matching task scope (never read full `01_identity.md`-`04_state.md` by default):
  - Identity/scope/domain: `docs/01_identity.md`
  - Architecture/routes/D1 layout: `docs/02_arch.md`
  - Features/API/eBay Sell reference: `docs/03_features.md`
  - State/deploy/open issues: `docs/04_state.md` (this snapshot first; expand below only as needed)
- **Doc-sync rule**: After changes, update only the affected doc(s) and keep this snapshot current; do not re-expand archived history into active docs.
- **Archived history (on demand only)**:
  - `docs/archive/state-2026-12.md`: verbatim superseded 2026-12 deploy chain, Phase 8 through DUP-GUARD-001 state sections, and full MUSE Review Findings block
  - `docs/archive/features-2026-12.md`: verbatim superseded 2026-12 feature, hotfix, Trading XML, deleted-component, and per-tranche history from `docs/03_features.md`
- **Canonical 4-doc set**: `docs/01_identity.md`, `docs/02_arch.md`, `docs/03_features.md`, `docs/04_state.md` (plus root `docs/` counterparts)

## Repo Hygiene: Unused-Files Cleanup Batch 1 (2026-12-31)

- **Deleted (zero importers, zero references in `src/`, `functions/`, `tests/`, `scripts/`, `package.json`, `wrangler.jsonc`)**: `scripts/enrich-item-descriptions.js` (one-off AI description backfill runner), `functions/api/sync/item.js` (410 Gone stub; `POST /api/sync/item` stays served by `amazonImportHandler` in `functions/api/import/amazon.js`), `functions/utils/normalizedItemStore.js` (Migration 0011 relational item store helper, never imported).
- **Docs synced**: `docs/02_arch.md` section 5 no longer describes a normalized item store service; the working plan `docs/_plans/outpost-unused-files-cleanup.md` was deleted after execution and all 7 prior `docs/_plans/*.md` files remain intact.
- **Migration backup**: the 18 `migrations/*.sql` files that existed only locally because the parent repo `.gitignore` contains `*.sql` (`0010`-`0018`, `0020`, `0026`, `0029`-`0035`) were force-staged with `git add -f migrations/*.sql`. Zero D1 execution, zero schema change.
- **Invariants**: zero runtime route, D1 schema, or Wrangler config changes; `.dev.vars` and all other ignored local files remain unstaged; zero secrets, cookies, or tokens recorded.
- **Gates**: `npm run lint` PASS (`314 files syntax-checked, 324 files em-dash scanned, 0 errors`), `npm test` PASS (`1724` tests / `1724` pass / `0` fail / `0` skipped, `duration_ms 30106.2423`), `npm run build` PASS (`built in 6.13s`).

## Repo Hygiene: Unused-Files Cleanup Batch 2 (2026-12-31)

- **Deleted (0 app importers re-verified before deletion)**: `src/components/ImportView.jsx` (dead wrapper, no route or component import; `SpreadsheetImporterModal.jsx` keeps its own `ImportView` export alias), `src/utils/listingFormConfig.js` (superseded after `ListingCopyModal`/`ListingDetailsForm` removal; only two test files imported it), `src/utils/compsQuery.js` (0 app importers; only `tests/ai-008-tranche-3-medium.test.js` imported it), and `src/assets/outpost-logo.webp` (duplicate; `public/outpost-logo.webp` is kept and is the copy referenced by `public/manifest.webmanifest`).
- **Docs deleted**: `docs/_plans/muse-api-parity-relist-sync-all.md` (superseded/shipped). The other 6 files in `docs/_plans/` are untouched.
- **Logo dedupe**: `src/components/AppLayout.jsx` loads `const outpostLogo = \`${import.meta.env.BASE_URL}outpost-logo.webp\`;` (resolves to `/outpost/outpost-logo.webp` under `base: '/outpost/'`). `npm run build` emits `dist/client/outpost-logo.webp`.
- **Tests updated**: `tests/listing-form-config-category.test.js` deleted (it only covered `listingFormConfig.js`); `tests/high-001-spreadsheet-worker.test.js` drops the dead `ImportView.jsx` existence/text assertions while keeping all `SpreadsheetImporterModal` assertions; `tests/ai-008-tranche-3-medium.test.js` drops the `compsQuery` import and the F18a comps case and narrows F22a to the test file, leaving all other Tranche 3 guardrails intact; `tests/phase2-listing-creator.test.js` drops the `listingFormConfig` import, the `ITEM_TYPES` import, and the dynamic `listingFormConfig` case, leaving all other Phase 2/4 assertions intact.
- **Invariants**: zero runtime route, D1 schema, or Wrangler config changes; no deploy and no D1 commands; `.dev.vars` and other ignored files remain unstaged; zero secrets, cookies, tokens, or em dashes recorded.
- **Gates**: `npm run lint` PASS (`313 files syntax-checked, 320 files em-dash scanned, 0 errors`), `npm test` PASS (`1716` tests / `1716` pass / `0` fail / `0` skipped, `duration_ms 26292.9779`), `npm run build` PASS (`built in 7.08s`), `dist/client/outpost-logo.webp` present (`963650` bytes).

## Canonical Sync Diff State [ACTION ID: SYNC-020 / DIFF-001]

- **As of**: 2026-12-31 (commit `49d7a161`, zero D1 schema change, zero migrations, zero new routes, zero new dependencies, zero secrets).
- **Deploy state**: `npm run build` green (`5.94s`), `npm test` `1716` tests / `1716` pass / `0` fail, `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID **`f56e33ea-ca0d-4e6b-8fb1-dce706f6b482`** (Total Upload `3571.59 KiB / gzip: 760.42 KiB`, `17` assets uploaded, `3.11 sec`). Rollback target: `npx wrangler rollback 6cd6541f-36bd-44b0-90c4-681ceee3e72f`.
- **Live verification (2026-12-31, real requests)**: `GET /outpost/` -> `200`, SPA asset hash changed from `assets/index-CHHnyxFm.js` (pre-deploy) to `assets/index-Bo4mRoJK.js` (post-deploy); `GET /outpost/assets/index-Bo4mRoJK.js` -> `200`, `397732` bytes, contains `sync-diff-not-compared`, `Already in sync on`, `Not returned by eBay API`, `Not compared`; `GET /outpost/assets/SoldEbayVineMatcherModal-C4hnuXHg.js` -> `200`, `731382` bytes, contains `photo-cover-mismatch`, `Fix: make the eBay cover photo the Outpost cover`, `Buyer shipping`; `GET /outpost/api/version` -> `200` (`status: "ok"`); unauthenticated `POST /outpost/api/ebay/sync-preview` -> `401` (`Unauthorized: missing token`).
- **Not verified live**: authenticated pull/push preview response bodies (`canonical`, `synthesized_aspects`, `condition_description_note`, `field_sync_status.not_compared`) require a session cookie; covered by `canonical-sync-diff-parity.test.js`, `ai-005-coldplay-guardrails.test.js`, and deploy dry-run.
- **Canonical module**: `src/utils/canonicalFieldModel.js` (pure ESM, no React/DOM/Node imports) exports `CANONICAL_FIELDS`, `SOURCE_LABELS` (`stored`/`generated`/`live`), `CONDITION_DESCRIPTION_TREATMENT`, `SYNTHESIZED_ASPECTS`, `describeSynthesizedAspects`, `resolveCanonicalFieldDirection`, `buildCanonicalComparison`, `buildCanonicalInSyncSummary`, and `fieldSourceLabels`.
- **Preview payloads**: `buildPullPreview` and `buildPushPreview` (`functions/utils/syncPreview.js`) return `canonical` (compared/in_sync/differs/not_compared, `field_status`, `counts`), `synthesized_aspects`, and `condition_description_note`. Every canonical `not_compared` field writes `not_compared` to `field_sync_status`.
- **Badge contract**: `resolveSectionSyncStatus` (`src/utils/listingSections.js`) includes `not_compared: 0` and no longer seeds `winner` with `in_sync`, so all-not-compared sections resolve to `Not compared`.
- **condition_description single treatment**: pull skips `BLANK_OVERWRITE`; push emits `info` notice `CONDITION_DESCRIPTION_KNOWN_NON_PERSISTENCE` plus `condDescBlankOutpost` suppression flag (never default-selects blank).
- **Modal / tab state**: `SyncDiffModal` gates green panel on `changedFields.length === 0 && counts.differs === 0`, renders `Already in sync on N compared field(s)` and `sync-diff-not-compared` panel, and reads `canonical.field_status` first. `EditTabListing` renders `Not returned by eBay API` once a live preview exists and shows live buyer shipping or `Buyer shipping: Not returned by eBay API`.
- **Cover Mismatch**: `PhotoVerificationPanel` renders `photo-cover-mismatch` with `Fix: make the eBay cover photo the Outpost cover` wired from `EditTabDetails` as `onMakeCover={handlePromotePrimaryImage}`.
- **Identity facts preserved**: Simpsons fixture (`tests/fixtures/simpsons-op-261116-pg6l.json`) keeps `CU30123` (Outpost) vs `CU30128` (live eBay); pull raises `cert_mismatch` (`default_selected: false`), push never sends `cert_number`, preview builders do zero D1 writes.
- **Tests**: `tests/canonical-sync-diff-parity.test.js` (7 cases). No D1 bytes, secrets, or `.dev.vars` values are referenced.

### MUSE HOLD Closure: Cert Flag, Synthesized Aspect Labels, Cover Mismatch & Item Specifics Direction (2026-12-31)

- **MUSE correlation**: `7d345988-d71a-4b08-a300-ae7f38e6c40e` (HOLD raised against Version ID `f56e33ea-ca0d-4e6b-8fb1-dce706f6b482`). Source-only change: zero D1 schema, zero migrations, zero new routes, zero new dependencies, zero secrets.
- **Local gates (all PASS)**: `npm run lint` PASS (`316 files syntax-checked, 327 files em-dash scanned, 0 errors`), `npm test` PASS (`1719` tests / `1719` pass / `0` fail / `0` skipped, `duration_ms 74700.4`), `npm run build` PASS (`built in 13.38s`, client asset `assets/index-BkgZS9sU.js`), `npx wrangler deploy --dry-run` PASS (`Total Upload: 3574.56 KiB / gzip: 761.04 KiB`, `31` asset files read, `--dry-run: exiting now`).
- **Deploy report (2026-12-31)**: `npm run deploy` succeeded. `Uploaded 16 of 16 assets` (`✨ Success! Uploaded 16 files (13 already uploaded) (3.23 sec)`), `Total Upload: 3574.56 KiB / gzip: 761.04 KiB`, `Uploaded techtrek-outpost (15.89 sec)`, `Deployed techtrek-outpost triggers (1.82 sec)` (triggers `techtrekgt.com/outpost`, `techtrekgt.com/outpost/*` plus `Outpost`/`OUTPOST` case variants, cron schedules `0 10 * * *`, `0 11 * * *`, `*/30 * * * *`), `Current Version ID: 585ccef8-6354-4f03-b7af-9c2ca88bedf6`.
- **Live verification (real requests, unauthenticated)**: `GET https://techtrekgt.com/outpost/api/version` -> `200` (`api_version: "1"`, `current_prefix: "/outpost/api/v1"`, `status: "ok"`); `GET https://techtrekgt.com/outpost/` -> `200` (`2834` bytes) serving `assets/index-BkgZS9sU.js`, the exact asset hash produced by the local build; `GET https://techtrekgt.com/outpost/assets/index-BkgZS9sU.js` -> `200` (`401721` bytes) and the served bundle contains `aspect-synthesized-label`, `aspects-count-context`, `photo-preview-cover-mismatch`, `photo-preview-cover-fix`, `photo-preview-cover-matched`, `Cover Mismatch cleared`, `Auto-fillable on pull`, `Generated on push`, and `extra key`.
- **Not verified live**: authenticated pull/push preview response bodies (`cert_mismatch`, `meta.ebay_only_aspects`) because those routes require a session cookie; payload shape is covered by `tests/canonical-sync-diff-parity.test.js`.
- **Rollback target**: `npx wrangler rollback f56e33ea-ca0d-4e6b-8fb1-dce706f6b482` (the version superseded by `585ccef8-6354-4f03-b7af-9c2ca88bedf6`; this is the version the MUSE HOLD was raised against).
- **cert_mismatch flag (non-mutating)**: `buildPullPreview` and `buildPushPreview` both emit `cert_mismatch: { code, type, field: 'cert_number', severity: 'high', non_mutating: true, default_selected: false, outpost_value, ebay_value, message }` and a `conflicts` row of `type: 'cert_mismatch'` (`non_mutating: true`, `default_selected: false`). Push also adds the notice to `warnings` and `risk_flags`. `cert_number` is never a push field, never in `changed_fields`, never in `selected_fields_default`, and never in `proposed_patch`.
- **Synthesized aspect labels + count context (UI)**: `DiffFieldView` accepts `direction`, `synthesizedAspects`, `onFixCover`, and `coverSelected`; `SyncDiffModal` passes `preview.synthesized_aspects` and `activeDirection` at both render sites. `AspectsDiffView` renders `aspects-count-context` (`Outpost N vs eBay M aspect(s), K compared` plus `eBay holds X extra keys Outpost does not store`) and `aspect-synthesized-label` badges (`Auto-fillable on pull` on pull, `Generated on push` on push) for `Autograph Format`, `MPN`, `Professional Grader`, and `Type`.
- **Item Specifics badge direction**: `meta.ebay_only_aspects` is recorded on the aspects diff row in both preview builders, and `field_sync_status.aspects` is forced to `differs` whenever live eBay holds aspect keys Outpost does not store. `resolveCanonicalFieldDirection` returns `differs` for that case before the changed/conflict ladder, so the badge never reads `Outpost newer` or `In sync` while eBay holds extra keys.
- **Cover Mismatch in previews**: `PhotosDiffView` renders `photo-preview-cover-mismatch` (Outpost cover, eBay cover, both photo orders) with `photo-preview-cover-fix` (`Fix: pull the eBay cover into Outpost` / `Fix: push the Outpost cover to eBay`) wired to `SyncDiffModal.handleFixCover`, which selects `image_urls`. Matching covers render `photo-preview-cover-matched` (`Cover Mismatch cleared.`). `PhotoVerificationPanel` prefers `detail.live_parity.parity_status` / `detail.live_parity.detail` over the stored verification row so a stored `cover_mismatch` clears once the cover fix is saved.
- **Tests**: `tests/canonical-sync-diff-parity.test.js` is now 10 cases (was 7): pull/push `cert_mismatch`, eBay-only aspect key badge direction, and an SSR case for synthesized labels, count context, and Cover Mismatch fix/cleared states. Preview builders still assert `writes === 0`.
- **Cert-resolution hardening (OP-261116-PG6L live re-verification)**: read-only re-read (zero writes) of `sync_reconcile_items` (`rec_12077afe-e3ea-4af5-adcf-d78cfa122dce`) shows `cert_number` three-way `outpost_value: CU30123`, `ebay_value: CU30123`, `outcome: no_changes`, hash-equal on all four slots; both `ebay_sync_snapshots` rows carry `CU30123` at aspect offset `76`, and `CU30128` matches zero rows in `auction_items`. Ebay and Outpost agree, so no user-visible `cert_mismatch` is expected for this listing; the fixture (`CU30128` live) stays as the synthetic regression. `buildEbayComparableState` now resolves the cert aspect through the `ebayAspects.js` alias table (`pickAspectByField` + `CERT_ASPECT_FALLBACK_KEYS`), and `stripCertNumberAspects` locks the live certification aspect on push in both `buildPushPreview` and `executePushWrite`, reported as `meta.cert_aspect_locked`. New suite `tests/cert-mismatch-live-shape.test.js` (5 cases, `writes === 0`).
- **Gates**: `node scripts/lint-outpost.mjs` PASS (`317 files syntax-checked, 327 files em-dash scanned, 0 errors`), `node --test tests/*.test.js` PASS (`1724` tests / `1724` pass / `0` fail), `npm run build` PASS, `npx wrangler deploy --dry-run` PASS. Zero D1 schema change, zero migrations, zero new routes, zero new dependencies, zero secrets.
- **Deploy report (2026-12-31, commit `32a796b3`)**: `npm run deploy` succeeded, `Uploaded techtrek-outpost (13.63 sec)`, `Deployed techtrek-outpost triggers (1.48 sec)`, `No updated asset files to upload` (worker-only change), `Total Upload: 3576.12 KiB / gzip: 761.42 KiB`, `Current Version ID: 827b3b5e-60e4-4fd5-ac98-53a6afac973e`. Rollback target: `npx wrangler rollback 585ccef8-6354-4f03-b7af-9c2ca88bedf6`.
- **Live verification (real requests)**: `GET https://techtrekgt.com/outpost/api/version` -> `200` (`{"service":"techtrek-outpost","api_version":"1","current_prefix":"/outpost/api/v1","status":"ok"}`); `GET https://techtrekgt.com/outpost/` -> `200` (`2834` bytes) serving unchanged asset `assets/index-BkgZS9sU.js` (expected, the change is worker-side only); `GET https://techtrekgt.com/outpost/api/v1/items` -> `401` (auth guard intact).
- **Not verified live**: authenticated pull/push preview response bodies (`cert_mismatch`, `meta.cert_aspect_locked`) because those routes need a session cookie; payload shape and the push write lock are covered by `tests/cert-mismatch-live-shape.test.js` and `tests/canonical-sync-diff-parity.test.js`. No mutation or apply path was executed.
- **Invariants preserved**: zero secrets/cookies/tokens recorded, `outpost-db` binding, positional `?` bindings, `/outpost/` base path, and zero em dashes.

## State Architecture

Outpost uses React Context and standard React hooks (`useState`, `useReducer`, `useMemo`, `useCallback`, `useRef`) persisted via root-level providers in `src/App.jsx`.

### Core Context Providers
- **`AuthProvider` (`src/context/AuthContext.jsx`)**: manages `user`, `isAuthenticated`, `isLoading`; HTTP-only cookies (`credentials: 'include'`); `isMounted` guards; gates `isAuthenticated` on `!data.verificationPending`; exposes `login`, `register`, `logout`.
- **`CommandPaletteProvider` (`src/context/CommandPaletteContext.jsx`)**: manages `isOpen`, `openPalette`, `closePalette`, `togglePalette`; consumed by `AppLayout` for `Cmd+K` / `Ctrl+K`.
- **`InventoryProvider` (`src/context/InventoryContext.jsx`)**: mounted keyed by `key={user?.id}` in `src/App.jsx` so logout/switch purges cached state; manages active items, filters, pagination, `serverStatusCounts`, `syncSettings`, `handleSyncEbay`, `fetchItems`, and monotonic `fetchRequestIdRef` race-condition latching.

### Styling, Inline Editing & UI State
- **Design tokens (`src/index.css`, `tailwind.config.js`)**: `:root` RGB channel variables (`--color-brand-50` through `--color-brand-900`) consumed with `<alpha-value>` opacity modifiers.
- **Inline editing (`InlineEditableCell.jsx`, `SalesLogView.jsx`)**: local edit buffering, `savingCellMap`, optimistic delta reconciliation via `computeSaleMetrics`, and snapshot rollback on failed `PUT /api/sales/:id`.
- **Frontend consistency (`src/utils/auctionApi.js`)**: `apiFetch` throws on `data.success === false` even with HTTP `200`, uses `cache: 'no-store'`, hydrates errors from `results[]`, resets spinners in `finally {}`, and replaces browser `alert()` with non-blocking contextual error states. `DashboardView` shows explicit error/retry state on load failure.
- **Item Edit Modal (`src/utils/itemModalTabs.js`, `EditItemModal.jsx`)**: 5 core tabs (`details`, `pricing`, `readiness`, `listing`, `activity`) plus conditional `vine` tab (`form.is_vinescout`). `syncSettings.track_shipping_package === 0` and `track_storage_location === 0` hide sections render-only without clearing D1 values. `EditModalFooter` holds the sole primary Push CTA (hidden on Sold).

### Backend D1, Auth & Sync State
- **D1 binding & transactional integrity**: `outpost-db` (`env.DB`); positional `?` bindings only; atomic `env.DB.batch()` for multi-row/cascading deletes (`DELETE /api/sales/:id`, `DELETE /api/items/:id`, `DELETE /api/invoices/:id`, platform defaults, and `reprice-apply` item + `sync_audit` + baseline commit); compensating rollbacks for async multi-step flows (sale creation, invoice/Amazon imports, batch replacement).
- **Auth & credential lifecycle**: `requireAuth` checks `users.token_version` (`tv` claim) on every authed request; password reset/change and logout-all bump `token_version`; HTTP `401` emits `Set-Cookie: auth_token=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`; cookie plus `Authorization` header returns `400`; `resolveIntegrationUserId` checks `revoked_at IS NULL`; expired/invalid eBay OAuth refresh tokens (400/401) purge from `ebay_oauth_tokens`.
- **Sync telemetry & cooldowns**: `outpost_sync_history` and `outpost_sync_settings` record sync runs; `last_ebay_sync_at` advances only on `status = 'success'`; partial/failed runs preserve the prior timestamp and surface diagnostics in `SettingsView`. Auto-polls enforce server cooldown and `document.visibilityState !== 'hidden'`.
- **D1 write hygiene**: isolate-scoped `WeakSet` DDL guard (`syncLogger.js`); differential `listing_traffic` upserts with deterministic keys (`lt-${listingId}-${ymd}`); webhook dedupe (`ebw_${notificationId}` with `INSERT OR IGNORE`); `reprice-apply` requires signed `preview_token`, verifies post-write read-back (`EBAY_PRICE_NOT_PERSISTED` on mismatch), and advances baseline atomically.
- **Uniqueness invariants**: partial unique indexes on non-empty `sku` (`idx_auction_items_sku_unique`) and non-null `ebay_listing_id` (`idx_items_ebay_listing`); order-level ingestion index `idx_auction_items_user_order_id` prevents collapsing distinct orders for the same ASIN.

## MUSE Review Findings Summary (2026-12-31)

- **Correlation ID**: `7d345988-d71a-4b08-a300-ae7f38e6c40e` (recorded against `6cd6541f-36bd-44b0-90c4-681ceee3e72f`; active live Version ID is `f56e33ea-ca0d-4e6b-8fb1-dce706f6b482`).
- **Live counts**: `critical = 1`, `actionable = 11`, `open = 12` (`warning = 0`; passive `info` store reports stay outside `open_total`).
- **Rison return**: eBay Post-Order return `11-15547-57816` (`$63.20`, status `ITEM_DELIVERED`, due `2027-01-06T07:59:59Z`) is the sole open critical row.
- **Deploy check & edge `403` note**: SPA shell byte length (`2436` vs `2834`) is informational only; deploy identity stays on `GET /outpost/api/version`. Edge/WAF `403` on unauthenticated write routes remains unverified live; read-only checks returned `GET /outpost/api/v1/items` -> `401` and `GET /outpost/api/version` -> `200`. Full verbatim text preserved in `docs/archive/state-2026-12.md`.

## Archived State Sections Index

Superseded 2026-12 deploy entries and detailed tranche histories live verbatim in `docs/archive/state-2026-12.md`:
1. **2026-12 deploy chain (Tranche 1 archive)**: `a087dbc1` -> `8573d377` -> `9e4e22b2` -> `5fe3414b` -> `b8064f08` (8 verbatim sections including Coldplay HOLD closure and Aging Markdown preview token deploy).
2. **Tranche 4 archive (from `docs/04_state.md` lines 142-1998)**: Phase 8 SKU decoupling, `MUSE_API_KEY`, eBay Trading API Phases 2A-2D, category condition/descriptor states, Migrations 0020-0034, Attention/Rec #3-#7, MUSE Audit Tranches 1-3, AI-004/005/008, UI Redesign T1-T4, One Listing Surface, Phase 2.0-2.7, ErrorBoundary, and DUP-GUARD-001.
3. **Verbatim MUSE Review Findings**: full original 2026-12-31 entry.
