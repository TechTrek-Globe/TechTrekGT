# TechTrekGT - Outpost Tracker: Deep Review Audit & Phased Elevation Roadmap

**Audit Scope**: Read-only architectural, schema, form, lifecycle, and UX audit of `e:/TechTrekGT/outpost/` (`techtrekgt.com/outpost/*`).  
**Audit Date**: 2026-12-15  
**Target State**: Elevate Outpost Tracker into a schema-driven, full-lifecycle resale and memorabilia operations platform while preserving 100% of TechTrekGT platform invariants.

---

## 0. Stack Invariants & Database Binding Verification

All recommendations in this roadmap strictly preserve the verified Outpost stack and operational contracts:

- **Frontend Stack**: Pure JavaScript ESM / JSX only (zero TypeScript `.ts`/`.tsx`). React `^19.0.0`, Vite `^6.0.7` (with `base: '/outpost/'` in [vite.config.js](file:///e:/TechTrekGT/outpost/vite.config.js) and [package.json](file:///e:/TechTrekGT/outpost/package.json)), Tailwind CSS `^3.4.17` (dark-mode first using `--color-brand-50..900` RGB channel tokens in [index.css](file:///e:/TechTrekGT/outpost/src/index.css)), `lucide-react` `^0.469.0`, `pdfjs-dist` `^6.2.108`, `xlsx` `^0.18.5`, Wrangler `^4.118.0`.
- **Routing & State**: Custom `window.history.pushState` / `popstate` SPA router in [App.jsx](file:///e:/TechTrekGT/outpost/src/App.jsx) (no `react-router-dom`) and React Context + standard hooks (`AuthContext`, `InventoryContext`, `CommandPaletteContext`; no Zustand or Redux).
- **Backend Runtime**: Cloudflare Workers ESM (`nodejs_compat`, `compatibility_date: "2026-08-01"`, `ADMIN_EMAIL` configured as `<REDACTED_ADMIN_EMAIL>`) with compiled, collision-checked 85-route dispatch in [worker.js](file:///e:/TechTrekGT/outpost/src/worker.js).
- **Active D1 Database Binding**: Dedicated Cloudflare D1 database **`outpost-db`** (ID: `c41ad6c7-26f1-4ca8-9af8-82990ccb4566`) bound as `env.DB` in [wrangler.jsonc](file:///e:/TechTrekGT/outpost/wrangler.jsonc#L47-L53) and documented in [02_arch.md](file:///e:/TechTrekGT/outpost/docs/02_arch.md#L150-L152) and [04_state.md](file:///e:/TechTrekGT/outpost/docs/04_state.md#L245-L248). *(Note: `.agents/rules/techtrekgt-rules.md` Section 2 still mentions the legacy pre-split `personal-budget-db`; Outpost migrated to `outpost-db` under `DB-002 / INFRA-001`.)*
- **Mandatory Invariants (`AUDIT-001` through `AUDIT-009`)**:
  - Positional `?` SQL bindings exclusively (never string interpolation).
  - `env.DB.batch()` / `chunkedBatch()` (`CHUNK_SIZE = 50` / `80`) with explicit compensating `catch` rollbacks.
  - `json_object(...)` join packing in item queries to stay strictly under Cloudflare D1's hard 100-column result-set cap.
  - `AbortSignal.timeout(15000)` on all external eBay, Amazon, Gemini, and Resend HTTP calls; `last_ebay_sync_at` stamped ONLY upon 100% sync success.
  - Monotonic `fetchRequestIdRef` stale-response guards; `<InventoryProvider key={user?.id}>` cache isolation; `apiFetch` throwing on `{ success: false }` and emitting `outpost:unauthorized` on HTTP 401/403; accessible UI alert banners and `<ConfirmModal>` (zero `alert()` or `window.confirm()`); `Cmd+K` Command Palette with `AbortController`; inline grid editing (`savingCellMap` + optimistic rollback, `<640px` mobile fallback).

---

## 1. Audit of Current Inventory Data, Schema & Item Types

### 1.1 D1 Schema & Table Inventory (27 Tables)

Defined in [auction-schema.sql](file:///e:/TechTrekGT/outpost/auction-schema.sql) and migrations `0009` through `0014`:

| Domain | Tables | Operational Status |
|---|---|---|
| **Identity & Auth** | `users`, `email_verifications`, `password_resets` | Active (shared SSO JWT + `token_version`) |
| **Core Resale** | `auction_invoices`, `auction_items` (63 columns), `auction_sales`, `auction_platforms`, `auction_supplies` | Active except `auction_supplies` (0 rows, zero UI/API) |
| **Comps & Alerts** | `auction_comps`, `market_comps`, `auction_market_alerts` | `auction_comps` active; `market_comps` dormant (0 rows) |
| **Normalized Relations** | `auction_item_images`, `auction_item_specs`, `auction_item_platform_listings`, `ebay_reconciliation_fee_lines` | `ebay_reconciliation_fee_lines` wired; item relation tables dormant (`0` rows locally) |
| **eBay & Sync** | `ebay_oauth_tokens`, `ebay_webhook_events`, `ebay_fee_reconciliations`, `ebay_listings_cache`, `ebay_active_listings`, `auction_item_analytics`, `listing_traffic`, `outpost_sync_settings`, `outpost_sync_history`, `api_integrations` | Active (AES-256-GCM encrypted OAuth + T-1 traffic) |
| **Import Archival** | `import_batches`, `import_batch_file_chunks` | Active (Migration 0013 chunked <=10 MB file store) |

#### `auction_items` Column Groups (63 Columns) + `CLIENT_SETTABLE_ATTR_KEYS` (48 Keys)
1. **Identity & Subject**: `id`, `user_id`, `invoice_id`, `sku`, `item_name`, `category`, `item_subtype`, `sport_genre`, `athlete_person`, `quantity`, `notes`, `best_listing_window`.
2. **Authentication & Verification**: `authenticator`, `auth_type`, `cert_number`, `cert_verification_url`, `cert_verified`, `cert_verified_at`.
3. **Cost & Proration**: `unit_price`, `item_base_total`, `proration_weight`, `prorated_discount`, `prorated_shipping`, `prorated_tax`, `true_total_cost`.
4. **Pricing, Platform & Repricing**: `status`, `platform`, `platform_fee_pct`, `platform_flat_fee`, `est_shipping_cost`, `buyer_shipping_cost`, `boost_pct`, `min_sell_price`, `suggested_list_price`, `current_list_price`, `actual_sell_price`, `floor_price`, `buy_it_now_price`, `target_margin_pct`, `original_list_price`, `last_repriced_at`, `reprice_locked`, `reprice_tier`.
5. **Lifecycle, Listings & Analytics**: `ebay_listing_id`, `ebay_promoted_rate`, `other_platform_listing_ids`, `listing_format`, `listing_status`, `date_acquired`, `purchase_date`, `date_listed`, `date_sold`, `days_on_market`, `analytics_fetched_at`, `total_impressions_30d`, `total_page_views_30d`, `avg_ctr_30d`, `avg_conversion_30d`, `import_batch_id`, `created_at`, `updated_at`.
6. **Detail, Prep & Fast-Path Columns**: `asin`, `image_url`, `order_id`, `is_vinescout`, `etv`, `tax_cost`, `item_condition`, `condition_notes`, `prep_status`, `framing_status`, `source_vendor`, `storage_location`, plus `attributes` JSON (`48` allowlisted keys in [`functions/api/items/[id].js`](file:///e:/TechTrekGT/outpost/functions/api/items/%5Bid%5D.js#L22-L70): `brand`, `team_or_band`, `inscription`, `size`, `is_wearable`, `is_custom_jersey`, `is_pickguard_guitar`, `target_net`, `condition_header`, `condition_subheader`, `features`, `specs`, `model`, `included_in_sale`, `ai_middle_section`, `color`, `ink_color`, `signed_surface`, `signature_location`, `dimensions`, `frame_dimensions`, `source_lot_ref`, `jersey_style`, `colorway`, `jersey_number`, `equipment_model`, `case_included`, `guitar_type`, `instrument_finish`, `media_format`, `album_title`, `media_included`, `photo_finish`, `card_year`, `card_set`, `card_number`, `parallel_serial`, `card_grade`, `auto_grade`, plus Vine/cert fast-path mirrors).

### 1.2 Live Local D1 (`outpost-db`) Telemetry & Null-Rate Audit

Read-only queries executed against local `outpost-db` (`53` items, `28` invoices, `13` sales, `10` fee reconciliations, `24` legacy `auction_comps` rows) reveal the real inventory composition and data gaps:

| Category | Status | Vine (`is_vinescout`) | Count | Notes from Local Data |
|---|---|---:|---:|---|
| `Jersey` | `Listed` | 0 | 12 | Core autographed sports jerseys |
| `Jersey` | `Available` | 0 | 5 | Unlisted jersey intake |
| `Jersey` | `Sold` | 0 | 3 | Completed sales |
| `Jersey` | `Kept for Self` | 0 | 1 | Personal collection |
| `Bat` | `Listed` | 0 | 4 | Signed bats |
| `Photo` | `Sold` | 0 | 2 | Signed 8x10 photos |
| `Photo` | `Listed` | 0 | 1 | Signed 8x10 photo |
| `Photo` | `Kept for Self` | 0 | 1 | Personal collection |
| `Baseball` | `Listed` | 0 | 2 | Signed baseballs |
| `Card` | `Kept for Self` | 0 | 2 | Signed Hoops RC + Topps Heritage hanger box |
| `Electronics` | `Sold` | 0 | 2 | Non-Vine electronics resale |
| `Football` | `Listed` | 0 | 2 | Signed footballs |
| `Puck` | `Listed` | 0 | 2 | Signed hockey pucks |
| `Memorabilia` | `Available` / `Listed` | 0 | 2 | Legacy non-canonical category (Signed Venum Trunks, Signed Louisville Slugger) |
| `Drum Stick` | `Listed` | 0 | 1 | Music memorabilia (Signed 16" Drum Stick) |
| `Mask` | `Listed` | 0 | 1 | Entertainment memorabilia (Ari Lehman Signed Jason Mask) |
| `Other` | `Sold` / `Listed` / `Available` | 1 | 6 | Amazon Vine items (carry cases, soap dispenser, whisky smoker, bottle accessory) |
| `Electronics` | `Sold` | 1 | 3 | Amazon Vine electronics |
| `Sports` | `Sold` | 1 | 1 | 2026 Topps MLB Super Box |

**Authenticator & Sport/Genre Distributions**:
- **Authenticators**: `Beckett` (18), `JSA` (13), `NULL` (9), `""` (5), `ACOA` (2), `Fanatics` (2), `PSA` (2), `Schwartz` (1), `Unlabeled` (1).
- **Sport / Genre**: `Baseball` (12), `NULL` (10), `Football` (8), `Basketball` (8), `""` (6), `Movie` (4), `TV` (1), `Music` (1), `MLB` (1 - unnormalized duplicate of `Baseball`), `Hockey` (1), `Boxing` (1).

**5 Critical Data-Completeness & Dormant-Table Findings**:
1. **100% Null Rate (`53/53`) on Migration 0014 Columns**: `item_subtype`, `item_condition`, `storage_location`, `source_vendor`, `framing_status`, and `auth_type` are `NULL` on every existing row because no backfill accompanied Migration 0014 and intake paths omit or ignore several of them.
2. **58.5% Null Rate (`31/53`) on `cert_number`**: 39 items carry a COA provider (`Beckett`, `JSA`, `ACOA`, `PSA`, `Fanatics`, `Schwartz`), yet 17+ authenticated items have blank `cert_number` (including items where `AddInvoiceModal` lacked a cert input).
3. **73.6% Zero Shipping Estimate (`39/53` with `est_shipping_cost <= 0`)**: Understates `min_sell_price` break-even floors across nearly three-quarters of inventory (exacerbated by `AmazonItemModal.jsx` hardcoding `est_shipping_cost: 0`).
4. **26.4% Missing Top-Level `image_url` (`14/53`)**: While 39 items hold `ebay_image_url` inside `attributes` JSON, `image_url` is null on 14 rows and `auction_item_images` has `0` rows locally.
5. **Dormant Normalized & Overhead Tables (`0` rows locally)**: `auction_item_images` (0), `auction_item_specs` (0), `auction_item_platform_listings` (0), `market_comps` (0), and `auction_supplies` (0 - completely orphaned with zero API handlers or UI despite Schedule C Line 22 integration in `TaxReportModal.jsx`).

### 1.3 Taxonomy & Enum Drift Across 6 Modules

- [itemCategories.js](file:///e:/TechTrekGT/outpost/src/utils/itemCategories.js): Defines 21 `MEMORABILIA_CATEGORIES` + 14 `GENERAL_CATEGORIES` = 35 canonical categories.
- [userSettings.js](file:///e:/TechTrekGT/outpost/src/utils/userSettings.js#L33-L36): `DEFAULT_CATEGORIES` uses `[...MEMORABILIA_CATEGORIES, 'Other']`, omitting all 13 named `GENERAL_CATEGORIES` (`Electronics`, `Tools`, `Home & Kitchen`, etc.) from default dropdown ordering.
- [AmazonItemModal.jsx](file:///e:/TechTrekGT/outpost/src/components/AmazonItemModal.jsx#L14-L18): Hardcodes a separate 16-item `CATEGORIES` array instead of importing `ALL_ITEM_CATEGORIES`.
- [spreadsheetParser.js](file:///e:/TechTrekGT/outpost/src/utils/spreadsheetParser.js#L231-L246) & [batch.js](file:///e:/TechTrekGT/outpost/functions/api/import/batch.js#L365): Parser falls back to non-canonical `'Memorabilia'` (instead of `'Other Memorabilia'`) and does not detect `Guitar`, `Pickguard`, `Basketball`, `Mini Helmet`, `CD / Vinyl`, `Album Flat`, `Drumhead`, or `Framed Photo`.
- [InventoryGridRow.jsx](file:///e:/TechTrekGT/outpost/src/components/inventory/InventoryGridRow.jsx#L541): Hardcodes 10 authenticators inline (`['Beckett', 'JSA', 'PSA', ...]`), omitting `SWAU`, `B.A.M.`, `MLB Authenticated`, `NFL Authenticated`, `NBA Authenticated`, `SGC`, and `CGC` from [certLookup.js](file:///e:/TechTrekGT/outpost/src/utils/certLookup.js#L6-L24).
- [AddInvoiceModal.jsx](file:///e:/TechTrekGT/outpost/src/components/AddInvoiceModal.jsx#L18): Appends `'Unlabeled'` to `AUTHENTICATORS`, while `EditTabDetails` uses `""` (`-- Unauthenticated / Raw --`).

---

## 2. Audit of Forms & Dynamic Item-Type Schema Design

### 2.1 Audit of All 5 Entry & Editing Surfaces

| Surface | Strengths | Critical Gaps & Friction |
|---|---|---|
| **[AddInvoiceModal.jsx](file:///e:/TechTrekGT/outpost/src/components/AddInvoiceModal.jsx)** + [`POST /api/invoices`](file:///e:/TechTrekGT/outpost/functions/api/invoices/index.js) | Live proration preview, `CatalogSearchDropdown` auto-fill, `source_vendor`, `item_condition`, `prep_status`. | **Bug**: `emptyItem()` initializes `cert_number: ''` and `handleSubmit` submits it, but **Step 2 JSX has no `cert_number` input**. Hardcodes `category: 'Jersey'`, `authenticator: 'JSA'`, `est_shipping_cost: 6.5` even for retail electronics. Missing `buyers_premium` on Step 1, `storage_location`, `auth_type`, `framing_status`, `inscription`, `size`. Backend `POST /api/invoices` drops `attributes`, `asin`, `order_id`, `image_url`, `is_vinescout`, `etv`, `tax_cost`, and all 24 category-specific attributes. |
| **[AmazonItemModal.jsx](file:///e:/TechTrekGT/outpost/src/components/AmazonItemModal.jsx)** | Auto-parses ASIN and `111-...` Order ID, client-side Smart Paste bypasses Amazon bot checks. | Calls `POST /api/invoices` with plain-text `notes` (`Order ID: ... \| ASIN: ... \| Image: ...`), leaving structured D1 columns (`asin`, `order_id`, `image_url`, `is_vinescout`, `etv`, `tax_cost`) as `NULL`. Hardcodes `est_shipping_cost: 0` (line 216), skewing pricing floors. No `Vine ($0 / ETV / Tax Cost)` toggle, `item_condition`, `brand`/`model`, or `storage_location`. |
| **[EditItemModal.jsx](file:///e:/TechTrekGT/outpost/src/components/EditItemModal.jsx)** + **[EditTabDetails.jsx](file:///e:/TechTrekGT/outpost/src/components/edit/EditTabDetails.jsx)** | Conditional 7-group rendering via `resolveCategoryGroup()`, deduplicated COA card, gallery primary promotion, `pendingAutoSaveRef` unmount flush. | Missing shipping logistics (`weight_oz`, `pkg_length_in`, `pkg_width_in`, `pkg_height_in`) for calculated shipping/Whatnot tiers, missing `upc`, missing post-acquisition add-on costs (framing/auth/grading), and no manual photo URL add/remove UI. Editing `unit_price` (lines 1363-1365) overwrites `true_total_cost = parsed + proratedNet`, erasing post-purchase framing/auth add-ons. |
| **[SpreadsheetImporterModal.jsx](file:///e:/TechTrekGT/outpost/src/components/SpreadsheetImporterModal.jsx)** + [spreadsheetParser.js](file:///e:/TechTrekGT/outpost/src/utils/spreadsheetParser.js) + [`POST /api/import/batch`](file:///e:/TechTrekGT/outpost/functions/api/import/batch.js) | Background Web Worker parsing, Pristine PDF signed negative adjustment & Hamilton cent proration, chunked source file archival. | Uses raw `fetch()` instead of `apiFetch` (line 136). Review screen has no batch defaults (`source_vendor`, `storage_location`, `prep_status`) or inline category/COA edits. `batch.js` line 365 omits `attributes`, `asin`, `order_id`, `image_url`, `is_vinescout`, `etv`, `tax_cost`. Title parser misses quoted inscriptions, framing tags, dimensions, and music/modern memorabilia categories. |
| **[InventoryDataGrid.jsx](file:///e:/TechTrekGT/outpost/src/components/inventory/InventoryDataGrid.jsx)** + **[InventoryGridRow.jsx](file:///e:/TechTrekGT/outpost/src/components/inventory/InventoryGridRow.jsx)** | Sticky action/thumb/title columns on `lg:`, inline numeric & select cells, live pricing breakdown icon. | **Persistence Bug**: Reprice lock toggle (lines 348-355) updates local state only without calling `updateItem()` API (lost on reload). Inline title edit (`commitInlineTitle`, line 89) swallows server errors without rollback or UI banner. Hardcoded 10-authenticator dropdown; dead `'suggested'` tooltip trigger; duplicated `DEFAULT_COLUMNS` config. |

### 2.2 Schema-Driven Dynamic Item-Type System Design

Create a single pure-ESM schema registry at `functions/utils/itemTypeSchema.js` (zero `env`, DOM, or Node built-ins so both Cloudflare Workers and Vite client components import it directly, matching `functions/utils/constants.js`), re-exported by [itemCategories.js](file:///e:/TechTrekGT/outpost/src/utils/itemCategories.js), and a shared `<DynamicItemFields mode="intake|full|batch_defaults" />` component at `src/components/forms/DynamicItemFields.jsx`.

#### Proposed 8-Profile Item Type Taxonomy

| Profile ID (`item_type`) | Mapped Categories | Dynamically Rendered Field Groups | Hidden Irrelevant Fields | Smart Defaults (`est_shipping_cost`, `weight_oz`, Guardrails) |
|---|---|---|---|---|
| `autographed_apparel` | `Jersey`, `Hat / Cap` (when signed), signed apparel | Subject (`athlete_person`, `team_or_band`, `sport_genre`, `inscription`), Apparel (`jersey_style`, `size`, `colorway`, `jersey_number`, `brand`), COA (`authenticator`, `auth_type`, `cert_number`, `cert_verified`), Framing (`framing_status`, `frame_dimensions` if framed), Prep & Storage | Guitar/media/card/ASIN/ETV | `$7.50` shipped (`18 oz`), `is_wearable = true`, `is_custom_jersey` synced from `jersey_style === 'Custom Stitched'`, `authenticator` default `'JSA'` |
| `autographed_sports_equipment` | `Baseball`, `Football`, `Basketball`, `Helmet`, `Mini Helmet`, `Bat`, `Puck`, `Glove`, `Mask` | Subject + Inscription, Gear (`equipment_model`, `brand`, `signature_location`, `ink_color`, `case_included`), COA, Display (`framing_status`), Prep & Storage | Wearable `size`, `jersey_style`, card/music/ASIN/ETV | Smart shipping by category: `$6.50` (`14 oz`) Ball/Puck/Mini Helmet; `$14.50` (`48 oz`) Full Helmet/Bat; `is_wearable = false` |
| `autographed_music_instrument` | `Guitar`, `Pickguard`, `Drumhead`, `Drum Stick` | Subject (`athlete_person` as Artist/Band, `team_or_band`, `sport_genre`, `inscription`), Instrument (`guitar_type`, `signed_surface`, `instrument_finish`, `ink_color`, `brand`), COA, Prep & Storage | Wearable `size`, `jersey_number`, card/ASIN/ETV | `$45.00` (`144 oz`) for full/display Guitars; `$6.50` (`12 oz`) for Pickguard/Drum Stick/Drumhead; auto-syncs `is_pickguard_guitar` |
| `autographed_music_media` | `CD / Vinyl`, `Album Flat` | Subject + Inscription, Media (`media_format`, `album_title`, `signed_surface`, `ink_color`, `media_included`), COA, Display/Frame, Prep & Storage | Wearable `size`, guitar/card/ASIN/ETV | `$6.50` (`12 oz` CD) / `$8.50` (`24 oz` Vinyl); `media_included = true` |
| `autographed_photo_print` | `Photo`, `Framed Photo`, `Poster`, `Other Memorabilia` | Subject + Inscription, Photo (`dimensions`, `photo_finish`, `ink_color`), COA, Framing (`framing_status`, `frame_dimensions` when framed), Prep & Storage | Wearable `size`, guitar/card/ASIN/ETV | `$6.50` (`10 oz`) unframed; `$18.00` (`64 oz`) when `Framed Photo` or `framing_status` is Framed |
| `trading_card_slab` | `Card` | Subject (`athlete_person`, `team_or_band`, `sport_genre`), Card (`card_year`, `card_set`, `card_number`, `parallel_serial`, `card_grade`, `auto_grade`), Grading/Auth (`authenticator` filtered to PSA/Beckett/SGC/CGC/JSA, `cert_number`), Display (`Slab / Top Loader`) | Wearable `size`, framing dimensions, music/guitar | `$5.00` (`4 oz` single/slab); `framing_status` default `'Slab / Top Loader'` |
| `amazon_vine_retail` | Overlay on any category when `is_vinescout = 1` or Amazon intake | Vine/Amazon (`asin`, `order_id`, `etv`, `tax_cost`), Retail (`brand`, `model`, `upc`, `dimensions`, `color`, `item_condition`), Shipping (`weight_oz`, `est_shipping_cost`), Storage & Prep | Memorabilia Subject & COA collapsed behind `"Signed / Memorabilia?"` toggle | `is_vinescout = true`, `source_vendor = 'Amazon Vine'`, `authenticator = ''`, shipping default `$6.50` (never `$0.00` unless local pickup) |
| `general_resale_merchandise` | `Electronics`, `Tools`, `Home & Kitchen`, `Toys & Games`, `Clothing`, `Books`, `Automotive`, `Office`, `Health`, `Beauty`, `Pet Supplies`, `Sports`, `Other` | Retail (`brand`, `model`, `upc`, `color`, `dimensions`, `size` if `Clothing`), Condition & Prep (`item_condition`, `condition_notes`, `prep_status`, `storage_location`), Package Weight/Dims | All memorabilia Subject, Inscription, COA, and Framing sections collapsed behind opt-in toggle | `authenticator = ''`, `est_shipping_cost` default `$8.50` (`24 oz`) or `$12.00` (`48 oz`) for Tools/Automotive/Electronics |

#### Dynamic Form Behavior Rules
- **Non-Destructive Switching**: Changing `category` updates `item_type` and swaps visible field groups immediately, preserving shared fields (`item_name`, `brand`, `color`, `notes`, `storage_location`) and retaining any previously entered attributes in `form` state until saved.
- **Stale Default Guard**: If `category` changes from a memorabilia item to a general retail item and the user has not entered `athlete_person` or `cert_number`, auto-clear the `'JSA'` intake default to `''`.
- **Smart Shipping Touch Guard**: Track `shippingTouched` in form state; changing `category` or `framing_status` auto-updates `est_shipping_cost` only while `shippingTouched === false`.

### 2.3 Zero-Downtime D1 Storage Strategy (Hybrid Relational + Validated JSON)

- **Why NOT 25+ New Sparse SQL Columns**: `auction_items` already has **63 columns**, and Cloudflare D1 enforces a **hard 100-column result-set cap** on `SELECT` queries. [`functions/api/items/enriched.js`](file:///e:/TechTrekGT/outpost/functions/api/items/enriched.js#L178-L183) already packs joined invoice/comp/sale/reconciliation fields into `json_object(...)` to remain under 100 result columns. Adding 25 sparse product columns would bloat row width and risk hitting D1's column limit.
- **Recommended Hybrid Strategy**:
  1. **Validated JSON Attributes (`auction_items.attributes`)**: Store long-tail category-specific and shipping-spec attributes (`upc`, `weight_oz`, `pkg_length_in`, `pkg_width_in`, `pkg_height_in`, `addon_auth_cost`, `addon_framing_cost`, `addon_case_cost`, `addon_notes`, plus all 24 existing memorabilia/card/music keys) inside `auction_items.attributes`, validated server-side by `sanitizeItemAttributes(raw)` in `functions/utils/itemTypeSchema.js` (allowlist, primitive coercion, non-negative numbers, string length caps).
  2. **Additive High-Signal SQL Columns (Migration `0015_item_lifecycle_and_cost_addons.sql`)**: Add only **3 indexed/aggregatable columns** (via individual `ALTER TABLE` statements, never `DROP`/`RENAME`):
     - `ALTER TABLE auction_items ADD COLUMN item_type TEXT;`
     - `ALTER TABLE auction_items ADD COLUMN addon_cost REAL NOT NULL DEFAULT 0.0;`
     - `ALTER TABLE auction_invoices ADD COLUMN buyers_premium REAL NOT NULL DEFAULT 0.0;`
     - `CREATE INDEX IF NOT EXISTS idx_auction_items_user_type ON auction_items(user_id, item_type) WHERE item_type IS NOT NULL;`
  3. **Idempotent Zero-Downtime Backfill SQL**:
     - Backfill `item_type` from existing `category` and `is_vinescout` via `CASE` expression (`WHERE item_type IS NULL`).
     - Backfill `image_url` from `json_extract(attributes, '$.ebay_image_url')` (`WHERE (image_url IS NULL OR image_url = '') AND json_valid(attributes)`).
     - Backfill `source_vendor` (`Pristine Auction` for numeric/Pristine refs, `Amazon Vine` for `is_vinescout = 1`) where `source_vendor IS NULL`.
     - Normalize legacy `category = 'Memorabilia'` -> `'Other Memorabilia'` and `sport_genre = 'MLB'` -> `'Baseball'`.

---

## 3. Full-Lifecycle Listing & Sales Tracking Gaps

### 3.1 Acquisition & Cost Basis Accuracy
- **Buyer's Premium Separation**: Pristine Auction and Heritage invoices charge a Buyer's Premium (often 15-17%) separately from sales tax. Currently `pdfInvoiceParser.js` rolls `buyersPremium` into `invoice.tax`. Separating `auction_invoices.buyers_premium` gives transparent invoice audits and accurate tax deduction reporting.
- **Post-Acquisition Add-On Costs**: Resellers frequently buy an unframed or raw jersey/photo and later spend `$25-$45` on JSA/Beckett authentication or `$120+` on custom framing. Currently there is no structured field for post-purchase value-add costs, and editing `unit_price` in `EditTabDetails.jsx` overwrites `true_total_cost = parsed + proratedNet`. Introducing `addon_cost` (`addon_auth_cost + addon_framing_cost + addon_case_cost`) enforces:
  `true_total_cost = round2(Math.max(0, prorated_invoice_landed_cost + addon_cost))`.
- **Orphaned `auction_supplies` Table**: `TaxReportModal.jsx` queries `auction_supplies` for IRS Schedule C Line 22 (`Supplies`), and [auction-schema.sql](file:///e:/TechTrekGT/outpost/auction-schema.sql#L208-L220) defines the table, yet **zero API endpoints or UI exist** to record boxes, padded mailers, ball cubes, or jersey polybags (local D1 count = `0`).

### 3.2 Listing Workflow & Cross-Platform Readiness
- **No Pre-Listing Readiness Gate**: Nothing flags incomplete active/draft inventory before listing (e.g., missing primary photo, missing `cert_number` on an authenticated item, `$0.00` `est_shipping_cost`, missing `item_condition`, or `current_list_price < min_sell_price`).
- **No Photo Gallery Management UI**: `EditTabDetails.jsx` displays `attributes.image_urls` if imported from Amazon, but users cannot paste, add, reorder, or delete photo URLs manually, nor backfill `auction_item_images` (`0` rows locally).
- **Dormant Cross-Platform Mapping (`auction_item_platform_listings`)**: Outpost's `ListingCopyModal` generates tailored copy and rules for 5 platforms (`ebay`, `facebook`, `mercari`, `whatnot`, `reverb`), yet `auction_item_platform_listings` has `0` rows and no API/UI. Cross-listed items have no automated delist reminder when sold on one channel.
- **Coarse eBay `CategoryID` Mapping**: `create-listing.js` / `tokenHelper.js` currently resolves `CategoryID` to only 4 buckets (`213` cards, `267` books, `9355` electronics, `212` default), missing dedicated eBay leaf IDs for Autographed Jerseys, Baseballs, Bats, Helmets, Photos, Entertainment Memorabilia, and Guitars.

### 3.3 Active Inventory Operations
- **Hidden Prep & Health Workflows**: `EditTabDetails` and `GET /api/items/enriched` support `prep_status` (`Needs Auth`, `At Authenticator`, `Needs Framing`, `At Framer`, `Needs Case/Clean`), but `InventoryCommandBar.jsx` exposes **zero** filter controls for `prep_status`, `source_vendor`, `is_vinescout` (Paid vs Vine), `authenticator`, or data-health alerts.
- **No Bulk Operations**: Updating `storage_location` (Bin), `prep_status`, `source_vendor`, `category`, or `reprice_locked` across 10-50 newly arrived items requires opening each row or modal individually.
- **No Saved Filter Views**: Power users repeatedly filter for the same operational queues (`Ready to List`, `In Prep / Framing`, `Stagnant 60d+`, `Missing COA / Photo`) on every session.

### 3.4 Sales, Returns & Financial Intelligence
- **Missing Attribution & Sell-Through Metrics**: `DashboardView.jsx` shows category capital tied up and authenticator piece counts, but does not calculate **Realized Net Profit, Blended ROI %, Avg Days-to-Sell, or Sell-Through Rate (`sold / (sold + active)`)** by Category, Authenticator, or Source Vendor.
- **Sales Log Filtering & Export Gaps**: `SalesLogView.jsx` only filters by free-text `search` and `platform`, lacking date range presets (`30d`, `90d`, `YTD`, `Tax Year`), category filtering, Vine-exclusion toggle, `fee_reconciled_at` status filtering, and filtered CSV export.
- **Blunt Return / Cancel Workflow**: Reverting an item out of `Sold` deletes the `auction_sales` row completely; there is no structured **Buyer Return / Refund** action that logs unrecovered outbound/return label postage losses while restoring the item to `Available` or `Returned`.

---

## 4. UX, Visual Polish & Responsiveness Audit

1. **Mobile Header Button Miswiring ([AppLayout.jsx](file:///e:/TechTrekGT/outpost/src/components/AppLayout.jsx#L336-L343))**: The mobile header renders a green `Sync` button with `title="Sync eBay Transactions"`, but `onClick` calls `setFinanceSyncOpen(true)` (opening the unavailable Finance OS bridge modal instead of eBay Store Sync).
2. **Command Palette Missing Creation & Direct Edit Actions ([CommandPalette.jsx](file:///e:/TechTrekGT/outpost/src/components/ui/CommandPalette.jsx))**: Pressing `Cmd+K` supports navigation and SKU search (which only sets the search filter string), but lacks quick triggers to `+ New Invoice`, `+ Add Amazon Item`, `Import PDF/Workbook`, `+ Log Sale`, or `Open Reprice Engine`, and cannot open `EditItemModal` directly for a matched SKU.
3. **Dashboard Redundancy & Unused Payload ([DashboardView.jsx](file:///e:/TechTrekGT/outpost/src/components/DashboardView.jsx), [dashboard.js](file:///e:/TechTrekGT/outpost/functions/api/dashboard.js#L150-L168))**: `GET /api/dashboard` queries `recent_acquisitions` on every load, yet `DashboardView.jsx` ignores it and renders static shortcut buttons in the bottom-right feed card.
4. **Column Discovery & Inline Error Handling ([InventoryDataGrid.jsx](file:///e:/TechTrekGT/outpost/src/components/inventory/InventoryDataGrid.jsx), [InventoryGridRow.jsx](file:///e:/TechTrekGT/outpost/src/components/inventory/InventoryGridRow.jsx))**:
   - 15 of 21 columns default to hidden in `userSettings.js`, and toggling them requires leaving Inventory for `Settings -> View & Categories`.
   - `DEFAULT_COLUMNS` is duplicated between `userSettings.js` and `InventoryDataGrid.jsx`.
   - Hovering `Suggested List` calls `onShowTooltip('suggested', item, e)`, which `InventoryDataGrid.jsx` never renders (dead tooltip handler).
   - `reprice_locked` toggle fails to call `updateItem()` API; inline title save failures are swallowed silently.
5. **Typography Contrast & Micro-Text**: Sub-10px labels such as `text-[7.5px]` in [SalesLogView.jsx](file:///e:/TechTrekGT/outpost/src/components/SalesLogView.jsx#L540) and `text-[8px]`/`text-[9px]` muted `text-slate-500`/`text-slate-600` badges degrade readability on high-DPI dark displays.
6. **Mobile (`<640px`) Parity ([SalesLogView.jsx](file:///e:/TechTrekGT/outpost/src/components/SalesLogView.jsx), [PricingCard.jsx](file:///e:/TechTrekGT/outpost/src/components/inventory/PricingCard.jsx))**:
   - `InventoryHubView` switches to cards below `640px`, but `SalesLogView` remains a wide 12-column horizontal-scroll table on phones.
   - `PricingCard.jsx` renders all 6 comp inputs expanded on every card and omits direct `Log Sale` and `Sync` buttons.

---

## 5. Prioritized 4-Phase Implementation Roadmap

### Phase 1: High-Impact UX, Data Integrity & Workflow Quick Wins (Zero Schema Risk)
**Goal**: Eliminate silent persistence bugs, missing intake fields, taxonomy drift, dead tooltips, and mobile/command-bar friction using existing D1 columns only (zero migrations required).

#### Target Files & Exact Changes

1. **Fix Persistence Bugs, Authenticator List & Readiness Badge (`InventoryGridRow.jsx`, `InventoryHubView.jsx`, `src/utils/listingReadiness.js` [new])**:
   - Create `src/utils/listingReadiness.js` exporting `computeListingReadiness(item)`:
     - Evaluates 6 deterministic checks (returns `{ score, maxScore, missing: string[], level: 'ready' | 'needs_info' | 'blocked' }`):
       1. Primary photo present (`image_url` / `ebay_image_url` / `image_urls[0]`).
       2. Cost basis set (`true_total_cost > 0` or `is_vinescout === 1`).
       3. Outbound `est_shipping_cost > 0` (when `platform` is not local pickup via `isLocalPickupPlatform`).
       4. `item_condition` populated.
       5. `cert_number` populated whenever `authenticator` is non-empty and not `'Other'`/`'Unlabeled'`.
       6. `current_list_price` or `suggested_list_price` >= `min_sell_price` (when floor > 0).
     - Render a compact color-coded readiness pill in `InventoryGridRow.jsx` (and `EditModalHeader.jsx`) with hover breakdown of missing items.
   - In `InventoryGridRow.jsx`:
     - Replace `onUpdateItem(item.id, { reprice_locked: ... })` on lines 350-355 with a dedicated `onToggleRepriceLock` prop (or `handleFieldSave` from `InventoryContext`) that calls `updateItem(item.id, { reprice_locked: nextLock })`, updates optimistic state, and reverts + surfaces an error banner if the `PUT` fails.
     - Update `commitInlineTitle` (lines 78-94) to revert on failure and surface errors via `onActionError` / `InventoryHubView` `actionError` banner (no silent `console.error`).
     - Replace the hardcoded 10-authenticator array on line 541 with `AUTHENTICATORS.map(a => a.id)` from `src/utils/certLookup.js`.
     - Remove or wire the `onShowTooltip('suggested', ...)` handler so no dead hover trigger remains.

2. **Single-Source Columns, Category Alignment & In-Bar Controls (`userSettings.js`, `InventoryDataGrid.jsx`, `InventoryCommandBar.jsx`)**:
   - In `userSettings.js`: Include `GENERAL_CATEGORIES` in `DEFAULT_CATEGORIES` (`[...MEMORABILIA_CATEGORIES, ...GENERAL_CATEGORIES]`, deduplicated) so non-memorabilia categories stay ordered and visible. Export `COLUMN_PRESETS` (`Compact Pricing`, `Memorabilia & COA`, `Prep & Warehouse`, `All Columns`).
   - In `InventoryDataGrid.jsx`: Import `DEFAULT_COLUMNS` from `src/utils/userSettings.js` instead of maintaining a duplicate array; handle `hoverTooltip.type === 'suggested'` or remove dead tooltip binding.
   - In `InventoryCommandBar.jsx`:
     - Add an in-bar **Columns** popover button allowing 1-click column visibility toggles and preset switching without leaving Inventory.
     - Add compact **Quick Filters** (`Prep Status` dropdown using `PREP_STATUSES`, `Source` filter: `All` / `Paid Auction & Retail` / `Amazon Vine`, and `Data Health` filter: `Missing Photo`, `Missing Cert #`, `Zero Shipping`, `Below Floor`). Pass `prepFilter` to `GET /api/items/enriched?prep_status=...` (already supported by `enriched.js` lines 133-136!) and filter client-side or add query support for `vine_only` / `health`.

3. **Close Intake Modal & Backend Gaps (`AddInvoiceModal.jsx`, `AmazonItemModal.jsx`, `SpreadsheetImporterModal.jsx`, `functions/api/invoices/index.js`, `functions/api/import/batch.js`)**:
   - **`AddInvoiceModal.jsx`**:
     - Add `cert_number` input and `storage_location` (Bin) input to Step 2 line items.
     - Use `resolveCategoryGroup(it.category, it.item_name)` and `isMemorabiliaCategory()` from `itemCategories.js`: when switching to a `GENERAL_CATEGORIES` retail category, clear `'JSA'` default to `''` and collapse `Athlete / Person` + `Sport / Genre` + `Authenticator` + `Cert #` behind a `"Signed / COA?"` inline toggle.
     - Auto-set smart `est_shipping_cost` defaults on category change (when user has not manually edited shipping).
   - **`AmazonItemModal.jsx`**:
     - Replace hardcoded `CATEGORIES` with `ALL_ITEM_CATEGORIES`.
     - Add `isVineItem` toggle (`Amazon Vine / $0 ETV` revealing `etv` and `tax_cost`), `item_condition` select, `brand` / `model` optional inputs, `storage_location`, and realistic default `est_shipping_cost` (`6.50` instead of `0`).
     - Send structured fields (`asin`, `order_id`, `image_url`, `is_vinescout`, `etv`, `tax_cost`, `brand`, `model`, `item_condition`, `storage_location`, `attributes`) in `createInvoice(...)`.
   - **`functions/api/invoices/index.js` (`POST /api/invoices`)**:
     - Accept and validate `asin`, `order_id`, `image_url`, `is_vinescout`, `etv`, `tax_cost`, `brand`, `model`, `storage_location`, and allowlisted `attributes` (filtered against `CLIENT_SETTABLE_ATTR_KEYS` from `items/[id].js`).
     - Write all fast-path columns (`asin`, `order_id`, `image_url`, `is_vinescout`, `etv`, `tax_cost`, `attributes`) onto `auction_items` and dual-write primary `image_url` to `auction_item_images` (`sort_order = 0, is_primary = 1`) in the same `env.DB.batch()` / `chunkedBatch()`.
   - **`functions/api/import/batch.js` (`POST /api/import/batch`)**:
     - Persist `attributes`, `asin`, `order_id`, `image_url`, `is_vinescout`, `etv`, `tax_cost` on `INSERT INTO auction_items` and `ON CONFLICT(id) DO UPDATE`.
     - Normalize default fallback category from `'Memorabilia'` to `'Other Memorabilia'`.
   - **`SpreadsheetImporterModal.jsx`**:
     - Replace raw `fetch(getApiUrl('/api/import/batch'), ...)` (line 136) with `apiFetch('/api/import/batch', { method: 'POST', body: JSON.stringify(...) })` to enforce `AUDIT-004` (`{ success: false }` throwing, `15000ms` timeout, and `outpost:unauthorized` handling).

4. **Navigation, Command Palette, Dashboard & Contrast Fixes (`AppLayout.jsx`, `CommandPalette.jsx`, `DashboardView.jsx`, `SalesLogView.jsx`)**:
   - **`AppLayout.jsx`**: Wire mobile header `Sync` button (lines 336-343) to trigger `handleSyncEbay()` from `useInventory()` with spinning feedback and non-blocking error banner (keeping `Finance Sync` in Command Palette and Settings).
   - **`CommandPalette.jsx`**: Add quick-create actions (`+ New Purchase Invoice`, `+ Add Amazon / Vine Item`, `Import PDF / Workbook`, `+ Log Sale`, `Launch Reprice Engine`) dispatched via CustomEvent (`outpost:open-tool`) or Navigation + Context state; add secondary action on SKU search hits to open `EditItemModal` directly.
   - **`DashboardView.jsx`**: Replace static shortcut card in Section 6 (3rd column) with live `data.recent_acquisitions` feed (already returned by `GET /api/dashboard`) with click-to-filter navigation.
   - **`SalesLogView.jsx`**: Upgrade `text-[7.5px]` KPI card labels (line 540+) to `text-[10px]` / `text-[11px]` with high-contrast `text-slate-300`/`text-slate-400` tokens.

#### Phase 1 Edge Cases & Verification Criteria
- **Edge Cases**: Ensure `POST /api/invoices` rejects negative `etv`/`tax_cost`, enforces `CLIENT_SETTABLE_ATTR_KEYS` allowlist (`400` on disallowed keys), and rolls back `auction_invoices` + `auction_item_images` if any chunk fails (`AUDIT-001`). Ensure `EditItemModal` and `InventoryGridRow` never trigger `window.alert()` or `window.confirm()`.
- **Verification Criteria**:
  - `node --test tests/*.test.js` passes 100% with new unit tests for `listingReadiness.js`, `POST /api/invoices` structured attribute persistence, and `batch.js` fallback normalization.
  - Manual/Playwright check confirms: reprice lock survives page reload; `AddInvoiceModal` hides memorabilia fields for `Electronics` and saves `cert_number` on `Jersey`; `AmazonItemModal` populates `asin`, `order_id`, and `image_url` columns in D1; mobile header `Sync` triggers eBay sync.

---

### Phase 2: Schema-Driven Dynamic Item-Type Forms & Additive D1 Metadata Schema
**Goal**: Unify all intake and edit forms around `functions/utils/itemTypeSchema.js` and `<DynamicItemFields />`, expand parser intelligence, and execute Migration `0015` with non-destructive data backfills.

#### Target Files
- **New**: `functions/utils/itemTypeSchema.js`, `src/components/forms/DynamicItemFields.jsx`, `migrations/0015_item_lifecycle_and_cost_addons.sql`
- **Updated**: `auction-schema.sql`, `src/utils/itemCategories.js`, `src/components/AddInvoiceModal.jsx`, `src/components/AmazonItemModal.jsx`, `src/components/edit/EditTabDetails.jsx`, `src/components/EditItemModal.jsx`, `src/components/SpreadsheetImporterModal.jsx`, `src/utils/spreadsheetParser.js`, `src/utils/pdfInvoiceParser.js`, `functions/api/items/[id].js`, `functions/api/items/enriched.js`, `functions/api/invoices/index.js`, `functions/api/import/batch.js`

#### Proposed Data & API Contracts
- **Migration `0015_item_lifecycle_and_cost_addons.sql`** (individual `ALTER TABLE` statements per D1 DDL rules):
  ```sql
  ALTER TABLE auction_items ADD COLUMN item_type TEXT;
  ALTER TABLE auction_items ADD COLUMN addon_cost REAL NOT NULL DEFAULT 0.0;
  ALTER TABLE auction_invoices ADD COLUMN buyers_premium REAL NOT NULL DEFAULT 0.0;
  CREATE INDEX IF NOT EXISTS idx_auction_items_user_type ON auction_items(user_id, item_type) WHERE item_type IS NOT NULL;
  ```
- **Non-Destructive Idempotent Backfills**:
  - Populate `item_type` from `category` + `is_vinescout` via `CASE` updates (`WHERE item_type IS NULL`).
  - Backfill `image_url` from `json_extract(attributes, '$.ebay_image_url')` where `image_url IS NULL AND json_valid(attributes)`.
  - Normalize legacy `category = 'Memorabilia'` -> `'Other Memorabilia'` and `sport_genre = 'MLB'` -> `'Baseball'`.
- **Shared Schema Contract (`functions/utils/itemTypeSchema.js`)**:
  - Exports `ITEM_TYPE_PROFILES`, `resolveItemType(category, itemName, isVinescout)`, `getSchemaFieldsForType(itemType)`, `getSmartShippingDefault(itemType, category, framingStatus)`, and `sanitizeItemAttributes(rawAttrs)` (expanding `CLIENT_SETTABLE_ATTR_KEYS` with `upc`, `weight_oz`, `pkg_length_in`, `pkg_width_in`, `pkg_height_in`, `addon_auth_cost`, `addon_framing_cost`, `addon_case_cost`, `addon_notes`).
- **Enhanced Parsers & Batch Preview**:
  - Upgrade `extractMetadataFromTitle` in `spreadsheetParser.js` to extract `inscription` (quoted `Inscribed "..."`), `framing_status` (`Framed`, `Custom Framed`), `dimensions` (`8x10`, `11x14`, `16x20`), `item_type`, and missing categories (`Guitar`, `Pickguard`, `Basketball`, `Mini Helmet`, `CD / Vinyl`, `Album Flat`, `Drumhead`).
  - Add batch default controls (`Source Vendor`, `Default Storage Bin`, `Default Prep Status`) and inline category/COA corrections to `SpreadsheetImporterModal.jsx` review step.

#### Phase 2 Edge Cases & Verification Criteria
- **Edge Cases**: Verify `GET /api/items/enriched`, `GET /api/items`, and `GET /api/items/:id` column counts remain strictly below Cloudflare D1's 100-column limit (`json_object(...)` packing verified). Preserve `shippingTouched` in forms so switching category never overwrites user-entered shipping estimates. Verify re-importing an existing invoice does not overwrite manually curated `item_type` or `addon_cost`.
- **Verification Criteria**: Migration `0015` runs cleanly on local `outpost-db` via `wrangler d1 execute --local`; null rates on `item_type` and `image_url` drop to 0% / near-0% for synced items; all 5 entry/edit surfaces render identical dynamic field groups per `item_type`.

---

### Phase 3: Full-Lifecycle Cost Basis, Cross-Platform Listing & Sales Analytics Upgrades
**Goal**: Achieve cent-exact end-to-end financial accounting (buyer's premiums, add-on auth/framing costs, packaging supplies, buyer returns), activate multi-platform listing tracking, and deliver profitability attribution analytics.

#### Target Files
- **New**: `functions/api/supplies/index.js`, `functions/api/supplies/[id].js`, `src/components/SuppliesLedgerModal.jsx`, `functions/api/items/[id]/platform-listings.js`
- **Updated**: `src/worker.js`, `src/utils/auctionApi.js`, `functions/utils/auction.js`, `functions/api/items/[id].js`, `functions/api/invoices/index.js`, `functions/api/dashboard.js`, `functions/api/sales/index.js`, `functions/api/sales/[id].js`, `functions/api/reports/tax.js`, `functions/api/ebay/tokenHelper.js`, `src/utils/pdfInvoiceParser.js`, `src/components/AddInvoiceModal.jsx`, `src/components/ViewInvoiceModal.jsx`, `src/components/edit/EditTabDetails.jsx`, `src/components/edit/EditTabFinancials.jsx`, `src/components/ListingCopyModal.jsx`, `src/components/DashboardView.jsx`, `src/components/SalesLogView.jsx`, `src/components/LogSaleModal.jsx`, `src/components/TaxReportModal.jsx`

#### Proposed Data & API Contracts
- **Cost Basis & `addon_cost` Invariant**:
  - `true_total_cost = round2(Math.max(0, (unit_price - prorated_discount + prorated_shipping + prorated_tax) + addon_cost))`.
  - Editing `unit_price` in `EditTabDetails.jsx` or reprorating an invoice preserves `addon_cost` (`addon_auth_cost + addon_framing_cost + addon_case_cost`).
  - `auction_invoices.buyers_premium` persisted separately from `tax` and included in Hamilton largest-remainder proration (`reprorateBatch`).
- **Supplies Ledger API (`/api/supplies` & `/api/supplies/:id`)**:
  - Full `GET/POST/PUT/DELETE` CRUD on `auction_supplies` (scoped to `user_id`, parameterized `?` bindings, `unit_cost = round2(cost / quantity)`), feeding directly into `TaxReportModal.jsx` Schedule C Line 22.
- **Multi-Platform Listings API (`/api/items/:id/platform-listings`)**:
  - `GET/POST/PUT/DELETE` against `auction_item_platform_listings` supporting `platform_name` (`eBay`, `Facebook`, `Mercari`, `Whatnot`, `Reverb`, `OfferUp`), `external_listing_id`, `listing_url`, `status` (`Listed`, `Ended`, `Needs Delist`), and `synced_at`.
  - When `markItemSold` completes on any platform, any other active `auction_item_platform_listings` rows for that `item_id` automatically transition to `status = 'Needs Delist'` and surface in `DelistPendingAlert.jsx`.
- **Photo Gallery Manager & eBay Leaf Categories**:
  - `EditTabDetails.jsx` adds photo URL paste/add/remove/reorder controls dual-writing to `auction_item_images` and `attributes.image_urls`.
  - Expand `tokenHelper.js` `CategoryID` resolution for memorabilia (`Jersey`, `Baseball`, `Bat`, `Helmet`, `Photo`, `Guitar`, `Pickguard`) rather than falling back to `212`.
- **Dashboard Attribution & Sales Filtering**:
  - `GET /api/dashboard` adds `attribution` arrays (`by_category`, `by_authenticator`, `by_source_vendor`) returning `item_count`, `sold_count`, `sell_through_rate`, `net_profit`, `blended_roi`, and `avg_days_to_sell`.
  - `GET /api/sales` adds query params `from`, `to`, `category`, `exclude_vine=1`, `reconciled_only=1`.
  - `SalesLogView.jsx` adds **Return / Refund** action modal alongside `Delete` (`mode: 'cancel'` reverts item + purges sale; `mode: 'return'` records unrecovered shipping loss and transitions item to `'Returned'` or `'Available'`).

#### Phase 3 Edge Cases & Verification Criteria
- **Edge Cases**: Call `assertNoShadowedRoutes` test coverage for new `/api/supplies` and `/api/items/:id/platform-listings` routes in `src/worker.js`. Ensure `auction_sales` `CHECK` constraint (`ABS(roi_pct - (net_profit / true_total_cost)) < 0.01`) passes whenever `addon_cost` or return expenses update cost basis. Escape all new CSV export fields with `escapeCsvCell`.
- **Verification Criteria**: All worker route tests and financial math tests pass (`node --test tests/*.test.js`); Schedule C Line 22 reflects live supplies added via `SuppliesLedgerModal`; cross-listed sold items generate `Needs Delist` reminders; attribution tables reconcile with `SalesLogView` totals.

---

### Phase 4: Power-User Polish (Bulk Tools, Saved Views, Proactive Alerts & Mobile Excellence)
**Goal**: Deliver high-velocity batch workflows, customizable saved workspaces, proactive inventory health alerts, and first-class `<640px` mobile UX across every primary view.

#### Target Files
- **New**: `functions/api/items/bulk-update.js`, `src/components/inventory/BulkActionBar.jsx`, `src/components/inventory/SavedViewsBar.jsx`
- **Updated**: `src/worker.js`, `src/utils/auctionApi.js`, `src/utils/userSettings.js`, `src/components/inventory/InventoryDataGrid.jsx`, `src/components/inventory/InventoryGridRow.jsx`, `src/components/inventory/InventoryCommandBar.jsx`, `src/components/inventory/PricingCard.jsx`, `src/components/SalesLogView.jsx`, `src/components/dashboard/MarketAlertsPanel.jsx`

#### Proposed Data & API Contracts
- **Bulk Update Endpoint (`POST /api/items/bulk-update`)**:
  - Payload: `{ item_ids: string[] (1..100), patch: { storage_location?, prep_status?, source_vendor?, category?, item_type?, reprice_locked?, status? } }`.
  - Rejects `patch.status === 'Sold'` (`400`, enforcing `markItemSold` single-item accounting integrity) and validates `user_id` ownership across all IDs before executing `chunkedBatch` (`CHUNK_SIZE = 50`).
- **Saved Filter Views (`userSettings.js` + `SavedViewsBar.jsx`)**:
  - User-scoped (`outpost_user_settings_v1:${userId}`) `savedViews` array alongside built-in smart views (`Ready to List`, `In Prep / Framing`, `Missing COA / Photo`, `Stagnant 60d+`, `Paid Memorabilia`).
- **Proactive Health & Cross-Channel Alerts (`MarketAlertsPanel.jsx`)**:
  - Surfaces local non-blocking operational alert cards alongside price alerts (`Items in Needs Delist`, `Authenticated items missing Cert #`, `Active listings with $0 est. shipping`).
- **Mobile `<640px` Excellence (`SalesLogView.jsx`, `PricingCard.jsx`)**:
  - `SalesLogView.jsx`: Render responsive mobile transaction cards under `<640px` (`sm:hidden`) displaying item thumbnail, platform badge, gross/net/profit, ROI pill, reconciliation status, and 1-tap `Edit` / `Return` / `Details` actions, hiding the 12-column table below `640px` (`hidden sm:flex`).
  - `PricingCard.jsx`: Add collapsible comps drawer (default collapsed on `<640px` for fast scanning) and direct `Log Sale` and `Sync` buttons.

#### Phase 4 Edge Cases & Verification Criteria
- **Edge Cases**: Verify `POST /api/items/bulk-update` prevents cross-tenant modification (`WHERE id = ? AND user_id = ?`), caps batch size at 100 items, and preserves `AUDIT-004` `finally {}` loading recovery if partially rejected. Verify `<640px` mobile cards meet `>=40px` touch target minimum and `16px` input font-size rule in `index.css`.
- **Verification Criteria**: Bulk update API tests pass (`node --test tests/*.test.js`); multi-row selection + bulk bin/prep update commits atomically; `<640px` viewport renders zero horizontal page overflow on Dashboard, Inventory, and Sales Log.

---

## 6. Post-Flight Documentation & Repository Hygiene Notes

- **Canonical Docs Sync (Required During Implementation Phases)**: Whenever Phases 1 through 4 are implemented in future turns, `e:/TechTrekGT/outpost/docs/03_features.md` and `e:/TechTrekGT/outpost/docs/04_state.md` (plus root `e:/TechTrekGT/docs/04_state.md` for Migration `0015`) must be updated in the same turn per workspace rules.
- **`.gitignore` Observation**: `docs/_plans/` is currently not listed in [`.gitignore`](file:///e:/TechTrekGT/.gitignore), and `docs/_plans/pristine-invoice-discount-import.md` is tracked in git. If planning documents should remain local scratch artifacts rather than committed repo history, consider adding `docs/_plans/` to `.gitignore` in a future maintenance change.
