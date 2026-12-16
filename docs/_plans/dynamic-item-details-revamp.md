# Outpost Tracker: Dynamic Category-Aware Item Details Revamp Plan

- **Target Application**: TechTrekGT - Outpost Tracker (`e:/TechTrekGT/outpost/`)
- **Artifact Path**: `e:/TechTrekGT/docs/_plans/dynamic-item-details-revamp.md`
- **Basis**: Stage 1 Read-Only Discovery Scan of Outpost UI, Category Taxonomy, `outpost-db` D1 Schema, and Downstream Consumers
- **Stack Invariants (Preserved)**:
  - Pure JavaScript (JSX/ESM) only (zero TypeScript `.ts`/`.tsx` files, no `tsc`).
  - React `^19.0.0`, Vite `^6.0.7`, Tailwind CSS `^3.4.17` (dark-mode first with amber tactical tokens in `src/index.css`).
  - Custom `pushState`/`popstate` routing in `src/App.jsx` (no `react-router-dom`), React Context + standard hooks (`InventoryContext`, `AuthContext`, `CommandPaletteContext`).
  - Cloudflare Workers ESM (`nodejs_compat`) with D1 SQLite (`outpost-db`, `env.DB`) positional `?` bindings and `env.DB.batch()` / `chunkedBatch()`.
  - Strict `/outpost/` subpath isolation and mobile `< 640px` responsiveness (`16px` input font guard, `dvh` modal clamping, touch fallbacks).

---

## 1. Executive Summary & Objectives

Stage 1 discovery revealed that Outpost's Item Details experience and taxonomy have outgrown the 7-bucket `resolveCategoryGroup()` layer in `src/utils/itemCategories.js`. While `functions/utils/itemTypeSchema.js` already defines 26 `ITEM_TYPE_PROFILES` (`item_type`) used by `DynamicItemFields.jsx` and `ListingDetailsForm.jsx`, `EditTabDetails.jsx` still drives Section 2 off `resolveCategoryGroup(category, item_name)` and splits attribute allowlists across duplicate frontend and Worker definitions.

This revamp achieves four concrete goals:
1. **Single Taxonomy Source of Truth**: Make `item_type` (`ITEM_TYPE_PROFILES`) + canonical `category` (`ALL_ITEM_CATEGORIES`) the unified schema driver across `EditTabDetails.jsx`, `DynamicItemFields.jsx`, `AddInvoiceModal.jsx`, `AmazonItemModal.jsx`, `SpreadsheetImporterModal.jsx`, `ListingDetailsForm.jsx`, and Worker APIs, retiring the divergent 7-bucket `resolveCategoryGroup()` heuristic.
2. **Dynamic, Progressive-Disclosure Item Details UI**: Redesign `EditTabDetails.jsx` into scannable, profile-driven sections that expose only relevant fields per `item_type`, surface previously orphaned Listing Creator fields (`specs`, `features`, `compatibility`, `condition_header`, `condition_subheader`), and keep mobile (`< 640px`) scrolling compact.
3. **Zero Attribute-Allowlist & Parser Drift**: Export one shared `CLIENT_SETTABLE_ATTR_KEYS` list from `functions/utils/itemTypeSchema.js` (resolving the active `compatibility` HTTP 400 mass-assignment bug in `PUT /api/items/:id`), align `ITEM_CONDITIONS` defaults across Amazon/Listing flows, and fix category inference in `spreadsheetParser.js` and `import/amazon-url.js`.
4. **D1 Column-Budget Safety**: Keep sparse category-specific fields in `auction_items.attributes` JSON rather than adding scalar columns to `auction_items` (which already sits near D1's hard 100-column result-set cap, requiring `json_object(...)` packing in `enriched.js`, `index.js`, and `[id].js`).

---

## 2. Stage 1 Findings Traceability Matrix

| Stage 1 Finding | Impact Today | Planned Resolution |
| :--- | :--- | :--- |
| **3-Way Taxonomy Split** (`category` 90 values vs `resolveCategoryGroup` 7 buckets vs `ITEM_TYPE_PROFILES` 26 profiles) | `Clothing` resolves to `jersey_apparel` (memorabilia COA/add-ons); `Funko Pop`, `Diecast`, `Comic Book`, `Ticket Stub / Credentials` collapse into `photo_print`; `Trunks / Shorts` drops wearable `size`; `EditTabDetails` ignores `form.item_type`. | **Phase 1 & 3**: Drive `EditTabDetails` + `DynamicItemFields` directly from `ITEM_TYPE_PROFILES`; fix `Clothing`, `Trunks / Shorts`, `Funko Pop`, `Diecast`, `Bobblehead / Figurine`, `Comic Book`, `Magazine / Program`, `Ticket Stub / Credentials` mappings. |
| **`compatibility` Mass-Assignment Bug** (`EditItemModal.jsx:1187` sends `attributes.compatibility`, omitted from `CLIENT_SETTABLE_ATTR_KEYS` in `functions/api/items/[id].js:29-85`) | Any item with `compatibility` saved from `EditItemModal` fails `PUT /api/items/:id` with HTTP 400 `Disallowed attribute key(s): compatibility`. | **Phase 1 & 2**: Export `CLIENT_SETTABLE_ATTR_KEYS` from `functions/utils/itemTypeSchema.js` (including `compatibility` and all listing keys); import into `[id].js`, `invoices/index.js`, `import/batch.js`, and `ListingCopyModal.jsx`. |
| **Orphaned Item Fields in `EditTabDetails.jsx`** (`specs`, `features`, `condition_header`, `condition_subheader`, `compatibility` live in `EMPTY_FORM` but have no inputs in `EditTabDetails`) | Users must open `ListingCopyModal` to edit specs, bullet features, or UTV/auto compatibility; `EditItemModal` carries blind state. | **Phase 3**: Add a collapsible **Listing Content, Specs & Fitment** card inside `EditTabDetails.jsx` driven by `activeItemType` (showing `compatibility` for `retail_automotive` or when populated). |
| **Condition & Platform Drift** (`ListingCopyModal` `'Brand New / Excellent'`, `amazon.js` / `amazon-url.js` `'New'`, 4 different platform lists) | Non-canonical conditions persist outside `ITEM_CONDITIONS`; platform presets diverge between `EditItemModal`, `InventoryContext`, and `PlatformListingsCard`. | **Phase 1 & 2**: Normalize `'New'` -> `'New / Unopened'` in Amazon importers; replace `'Brand New / Excellent'` in `ListingCopyModal`; centralize platform presets in `functions/utils/constants.js`. |
| **Parser & Intake Gaps** (`spreadsheetParser.js` maps Funko -> `'Other'`; `amazon-url.js` omits `item_type` and promoted `0010`/`0014` columns; `AddInvoiceModal` locks `item_type`) | Retail/collectible imports misclassify at intake and miss fast-path SQL columns. | **Phase 2 & 3**: Update `extractMetadataFromTitle()` patterns; write `item_type` + `0010`/`0014` columns in `amazon-url.js`; allow optional `item_type` override in intake modals. |
| **Form State & Performance** (`EditItemModal.jsx:694` runs `JSON.stringify(form) !== JSON.stringify(initialForm)` on every render; dual state across `EditItemModal` and `ListingCopyModal`) | Growing dynamic field count increases render-time serialization cost and maintenance surface. | **Phase 3**: Extract `src/utils/itemFormMapper.js` with field-level shallow dirty comparison and unified payload serialization. |
| **D1 100-Column Cap & Dormant Tables** (`auction_item_specs`, `ebay_reconciliation_fee_lines`, `auction_item_analytics` unused) | Adding scalar columns to `auction_items` risks breaking D1 queries; dormant tables cause schema confusion. | **Phase 2**: Zero new scalar columns on `auction_items`; store category-specific attributes in `attributes` JSON; leave `auction_item_images` and `auction_item_platform_listings` active and do not add hot-path writes to dormant tables. |

---

## 3. Phase 1: Unified Taxonomy & Schema Registry (`itemTypeSchema.js` + `itemCategories.js`)

### 3.1 Extend `functions/utils/itemTypeSchema.js` as the Single Schema Source
Keep `itemTypeSchema.js` pure ESM (zero DOM, zero `env`, zero Node built-ins) so both Cloudflare Workers and Vite React components import it directly.

1. **Enrich `FIELD_DEFS` with UI Rendering Metadata**:
   Extend each entry in `FIELD_DEFS` with declarative UI metadata consumed by `DynamicItemFields.jsx` and `EditTabDetails.jsx`:
   - `input`: `'text' | 'number' | 'select' | 'datalist' | 'checkbox' | 'textarea'`
   - `optionsKey` (optional): key referencing canonical preset lists (`ITEM_CONDITIONS`, `AUTH_TYPES`, `PREP_STATUSES`, `FRAMING_STATUSES`, `INK_COLORS`, `ITEM_COLOR_PRESETS`, `JERSEY_STYLES`, `WEARABLE_SIZE_PRESETS`, `PHOTO_DIMENSIONS`, `PHOTO_FINISHES`, `GUITAR_TYPES`, `MEDIA_FORMATS`, `SIGNATURE_LOCATIONS`)
   - `placeholder` (optional): profile-neutral example string
   - `colSpan` (optional): responsive grid hint (`1 | 2 | 'full'`)
   - `scope`: `'column' | 'attr'`

2. **Add Missing Attribute Definitions to `FIELD_DEFS`**:
   - `specs` (`textarea`, `scope: 'attr'`)
   - `features` (`textarea`, `scope: 'attr'`)
   - `compatibility` (`textarea`, `scope: 'attr'`)
   - `condition_header` (`text`, `scope: 'attr'`)
   - `condition_subheader` (`text`, `scope: 'attr'`)
   - `included_in_sale` (`text`, `scope: 'attr'`)
   - `media_included` (`checkbox`, `scope: 'attr'`)
   - `source_lot_ref` (`text`, `scope: 'attr'`)
   - `is_wearable`, `is_custom_jersey`, `is_pickguard_guitar`, `target_net` (`scope: 'attr'`)
   - `category_id`, `category_path`, `shipping_policy`, `return_policy`, `channel_meta`, `ai_middle_section` (`scope: 'attr'`, non-form metadata)

3. **Export Canonical `CLIENT_SETTABLE_ATTR_KEYS` & `CLIENT_SETTABLE_ATTR_SET`**:
   - Derive `CLIENT_SETTABLE_ATTR_KEYS` in `itemTypeSchema.js` from all `scope: 'attr'` keys in `FIELD_DEFS` plus legacy Vine/image sync keys (`asin`, `order_id`, `etv`, `tax_cost`, `cert_verified`, `cert_verified_at`, `is_vinescout`, `image_url`, `image_urls`, `ebay_image_url`, `condition`).
   - Add `compatibility` explicitly (fixing the `PUT /api/items/:id` 400 error).
   - Remove duplicate allowlists in `functions/api/items/[id].js` and `src/components/ListingCopyModal.jsx` and import from `itemTypeSchema.js`.

4. **Fix Profile Mappings & Field Groups in `ITEM_TYPE_PROFILES`**:
   - **`autographed_apparel`**: Set `categories: ['Jersey', 'Custom Jersey', 'Trunks / Shorts', 'Hat / Cap']` (note: `Hat / Cap` retains signed-keyword branching in `resolveItemType()`, while `Trunks / Shorts` moves here so wearable `size` is visible).
   - **`autographed_sports_equipment`**: Remove `'Trunks / Shorts'` from `categories`.
   - **`retail_clothing_footwear`**: Ensure `Clothing` always resolves here (`isMemorabilia: false`) unless an explicit signed/memorabilia flag or `item_type` override is set.
   - **`autographed_photo_print`**: Remove `'Other Memorabilia'` from automatic visual-photo coupling or keep `'Other Memorabilia'` mapped to a clean general memorabilia configuration without forcing glossy/matte photo finish inputs unless `dimensions`/`photo_finish` is chosen.
   - **`signed_funko_collectible` & `signed_comic_book` & `game_used_ephemera`**: Ensure `EditTabDetails.jsx` renders these profiles natively from `ITEM_TYPE_PROFILES` instead of falling back to `photo_print`.
   - **`retail_automotive`**: Include `compatibility` in its `retail` / `fitment` field group so vehicle fitment (`Make: ... / Model: Years`) renders automatically for automotive/UTV items.
   - **Memorabilia Add-On Eligibility**: Expose a profile boolean `supportsMemorabiliaAddons` (or `isMemorabilia` + collectibles) so `DynamicItemFields` renders Authentication/Framing/Case add-ons whenever `profile.isMemorabilia` is true or the user toggles `"Signed / Memorabilia Item?"`.

### 3.2 Align `src/utils/itemCategories.js` & `functions/utils/constants.js`
- Replace the 7-bucket `resolveCategoryGroup()` logic in `itemCategories.js` with a backwards-compatible wrapper or helper backed by `resolveItemType()`, and export `normalizeConditionLabel(raw)` mapping legacy `'New'` -> `'New / Unopened'` and `'Brand New / Excellent'` -> `'Like New'`.
- Move `PLATFORM_PRESETS` / `CROSS_PLATFORMS` canonical names into `functions/utils/constants.js` (`CANONICAL_PLATFORMS`, `CROSS_LISTING_PLATFORMS`) so `EditItemModal.jsx`, `InventoryContext.jsx`, `PlatformListingsCard.jsx`, and `functions/api/items/[id]/platform-listings.js` share consistent platform identifiers.

---

## 4. Phase 2: Backend API, Parsers & Search Alignment

### 4.1 Worker CRUD & Mass-Assignment (`functions/api/items/[id].js`)
- Import `CLIENT_SETTABLE_ATTR_KEYS` from `../../utils/itemTypeSchema.js`.
- Support explicit clearing (`null` / `''`) for `specs`, `features`, `compatibility`, `condition_header`, and `condition_subheader` when sent from `EditItemModal.jsx` (currently lines 401-405 in `EditItemModal.jsx` omit empty keys, making it impossible to clear `specs` or `features` back to empty once saved!).
- Keep `validateItemType` accepting any ID in `ITEM_TYPE_IDS`, and preserve an explicit `body.item_type` override without `resolveItemType()` clobbering it unless `body.category` changed AND `body.item_type` was omitted.
- Ensure `PUT /api/items/:id` continues returning `200` cleanly with no extra scalar columns added to `auction_items` (staying under D1's 100-column limit).

### 4.2 Intake & Parser Alignment
- **`functions/api/import/amazon-url.js`**:
  - Normalize `gatewayCategory` via `ALL_ITEM_CATEGORIES` matching (fallback `'Other'`).
  - Normalize `item_condition` (`'New / Unopened'`).
  - Populate `item_type` (`resolveItemType(gatewayCategory, gatewayTitle, false)`), `asin`, `image_url`, `source_vendor` (`'Amazon'`), and `item_condition` on `INSERT INTO auction_items`.
- **`functions/api/import/amazon.js`**:
  - Normalize `resolvedCat` against `ALL_ITEM_CATEGORIES` (fallback `'Other'`) and map `condition: 'New'` -> `'New / Unopened'` for `item_condition` column while keeping backward-compatible attribute keys.
  - Populate `item_type` (`ITEM_TYPES.AMAZON_VINE_RETAIL`) and `source_vendor` (`'Amazon Vine'`) on insert/update.
- **`src/utils/spreadsheetParser.js`**:
  - Update `extractMetadataFromTitle()` so `funko`/`pop` resolves to `'Funko Pop'`, `custom jersey` -> `'Custom Jersey'`, `diecast` -> `'Diecast'`, `comic book` -> `'Comic Book'`, `sealed wax` -> `'Sealed Wax / Box'`, `hat`/`cap` -> `'Hat / Cap'`.
- **`functions/api/items/enriched.js`**:
  - Add optional `item_type` query parameter filter (`i.item_type = ?`) alongside `category` and `prep_status`.
  - Extend search `q` (`LIKE`) to also match `i.item_type` and `json_extract(i.attributes, '$.brand')` / `json_extract(i.attributes, '$.model')` (guarded by `json_valid(i.attributes)`), improving Cmd+K and inventory lookup for retail/Amazon items.

### 4.3 Dormant Schema Hygiene
- Confirm `auction_item_images` and `auction_item_platform_listings` remain active.
- Do **not** add runtime reads/writes to dormant `auction_item_specs` or `ebay_reconciliation_fee_lines` during this revamp; document their dormant status cleanly in `outpost/docs/04_state.md`.

---

## 5. Phase 3: Category-Aware Item Details UI Redesign

### 5.1 Extract Form Serialization & Dirty-Tracking Helper (`src/utils/itemFormMapper.js`)
Move `EMPTY_FORM`, `buildFormFromItem`, and `buildItemPayloadFromForm` out of `EditItemModal.jsx` (currently 1,395 lines) into `src/utils/itemFormMapper.js`:
- **Unified Attribute Round-Trip**: Serialize all `FIELD_DEFS` keys consistently, including explicit `null` when clearing `specs`, `features`, `compatibility`, `condition_header`, or `condition_subheader`.
- **Fast Dirty Check**: Replace `JSON.stringify(form) !== JSON.stringify(initialForm)` in `EditItemModal.jsx` with a shallow field-by-field comparison helper `isItemFormDirty(form, initialForm)` that handles arrays (`image_urls`) cleanly without allocating JSON strings on every render.
- **Shared Sync Contract**: Reuse `itemFormMapper.js` when constructing the live draft passed to `ListingCopyModal.jsx` (`handleOpenCopyModal`).

### 5.2 Redesign `DynamicItemFields.jsx` (`mode="full"` + `mode="intake"` + `mode="batch_defaults"`)
Upgrade `DynamicItemFields.jsx` from a hardcoded Package + Add-Ons block into a true profile-driven field renderer backed by `getSchemaFieldsForType(itemType)`:
- **Section Renderer (`mode="full"`)**:
  - Accepts `itemType`, `values`, `onChange`, `excludeGroups` / `excludeKeys` (so top-level cards like `Condition, Prep & Framing` and `Authentication` keep their rich specialized UX while category-specific groups render dynamically).
  - Renders each profile's category-specific group(s) (`apparel`, `gear`, `instrument`, `media`, `photo`, `card`, `comic`, `provenance`, `collectible`, `retail`, `vine`) using `FIELD_DEFS` inputs (`select`, `datalist`, `checkbox`, `text`, `number`, `textarea`).
  - Handles special interactive couplings cleanly via callbacks/field rules:
    - `jersey_style === 'Custom Stitched'` auto-syncs `is_custom_jersey = true`, `is_wearable = true`, and suggests `item_subtype`.
    - `guitar_type` / `signed_surface` auto-syncs `is_pickguard_guitar`.
    - `retail_automotive` renders `compatibility` (`Make: ... / Model: Years`).
    - `amazon_vine_retail` keeps Vine fields (`asin`, `order_id`, `etv`, `tax_cost`) focused in `EditTabVineScout` while showing retail fields (`brand`, `model`, `upc`, `dimensions`, `color`) in Details.
  - Preserves Package Dimensions (`weight_oz`, `pkg_length_in`, `pkg_width_in`, `pkg_height_in`, plus `upc` for non-memorabilia) and Post-Acquisition Add-On Costs (`addon_auth_cost`, `addon_framing_cost`, `addon_case_cost`, `addon_notes` with live `addon_cost` + `true_total_cost` recalculation).
- **Intake Mode (`mode="intake"`)**:
  - Renders compact 2-3 high-signal intake fields per `itemType` in `AddInvoiceModal.jsx` and `AmazonItemModal.jsx` (e.g., `upc` + `weight_oz` for retail, `size` + `jersey_style` for apparel, `framing_status` + `inscription` for memorabilia).

### 5.3 Redesigned Layout for `EditTabDetails.jsx`
Reorganize `EditTabDetails.jsx` into 6 clean, progressive-disclosure cards with reduced vertical clutter:

1. **Card 1 - Product Media, Gallery & Smart Intake (`PhotoDropExtractor`)**:
   - Primary photo card + `Open Full-Resolution Photo` + VineScout quick-link badge.
   - Asset gallery strip (`image_urls` add/remove/promote primary).
   - `PhotoDropExtractor` collapsed behind a compact `"AI Photo Interpreter / Pristine URL Import"` toggle bar when a primary image already exists (auto-expanded when no photo is attached) to save ~220px of mobile/desktop scroll height on already-enriched items.

2. **Card 2 - Classification, Identity & Storage**:
   - `item_name` (required, full-width).
   - **Profile (`item_type`)** grouped `<select>` (`Memorabilia & Collectibles` vs `Retail, Consumer & Amazon / Vine`) paired with **Category (`category`)** grouped `<select>` (`Memorabilia & Collectibles` / `General & Retail` / `Custom`):
     - Changing `category` updates `item_type` automatically unless the user has manually pinned a different `item_type` (with a subtle `"Auto-matched"` / `"Custom profile"` chip).
     - Changing `item_type` immediately re-renders Card 3's category-specific fields without losing shared field values.
   - `item_subtype` (presets scoped dynamically to active `item_type` / profile), `sku` (with `Auto` + `Push` to eBay), `storage_location`, `quantity`.
   - `"Memorabilia / Signed Item?"` toggle on retail profiles that switches between retail and memorabilia mode cleanly (`forceMemorabilia` / switches `item_type` or reveals Subject + Auth + Add-ons).

3. **Card 3 - Category-Specific Attributes (Dynamic Profile Card)**:
   - Header displays the active `ITEM_TYPE_PROFILES[itemType].label` badge and downstream targets (`eBay Specifics, Comps & Multi-Channel Copy`).
   - Renders Memorabilia Subject row (`athlete_person`, `team_or_band`, `sport_genre`, `inscription` - omitting `inscription` for `trading_card_slab` unless populated) when `profile.isMemorabilia` or toggled.
   - Renders profile-specific fields via `DynamicItemFields` (`mode="full"`, profile group only) - eliminating the 7 hardcoded `categoryGroup === ...` JSX blocks from `EditTabDetails.jsx`.
   - Includes a compact **Multi-Platform Rule Guardrails & Target Net** collapsible footer (`target_net`, `included_in_sale`, `is_wearable`, `is_custom_jersey`, `is_pickguard_guitar`, plus eBay `category_id` / `category_path` readout if populated).

4. **Card 4 - Authentication & Certification** (auto-rendered when `profile.isMemorabilia`, toggled, or any auth/cert value exists):
   - `cert_verified` toggle, `Open Lookup` button, `authenticator`, `auth_type`, `cert_number`, `cert_verification_url`.

5. **Card 5 - Condition, Prep, Framing & Listing Copy Specs**:
   - `item_condition` (plus `Authentic Used` shortcut for memorabilia), `prep_status`, `framing_status` + conditional `frame_dimensions` (shown when `isFramedStatus()`).
   - Buyer-facing `condition_notes` textarea.
   - Collapsible **Listing Specs, Features & Fitment** drawer (auto-expanded if `specs`/`features`/`compatibility` already has content, or 1-click expand):
     - `condition_header`, `condition_subheader`
     - `features` (1 per line)
     - `specs` (`Key: Value`)
     - `compatibility` (`Make: ... / Model: Years` - surfaced for `retail_automotive` or when non-empty)

6. **Card 6 - Acquisition, Landed Cost (COGS), Package Specs & Notes**:
   - `source_vendor`, `source_lot_ref`, `unit_price`, `true_total_cost`, read-only prorated breakdown (collapsed summary pill on `< 640px` with tap-to-expand).
   - `DynamicItemFields` package dimensions (`weight_oz`, `pkg_length_in`, `pkg_width_in`, `pkg_height_in`, `upc` for retail) and post-acquisition add-ons (`addon_auth_cost`, `addon_framing_cost`, `addon_case_cost`, `addon_notes` when `profile.isMemorabilia` or non-zero).
   - `best_listing_window` and private internal `notes`.

### 5.4 Align Intake & Listing Surfaces
- **`AddInvoiceModal.jsx`**: Add optional `item_type` override selector (defaulting to `resolveItemType()`), use `normalizeConditionLabel()`, and pass `item_type` to `DynamicItemFields` `mode="intake"`.
- **`AmazonItemModal.jsx`**: Default `itemCondition` to `'New / Unopened'`, allow optional `item_type` selection (default `resolveItemType(category, itemName, isVineItem)`), and send `item_type` in `createInvoice()` payload.
- **`ListingCopyModal.jsx` & `ListingDetailsForm.jsx`**:
  - Import `CLIENT_SETTABLE_ATTR_KEYS` from `functions/utils/itemTypeSchema.js` instead of maintaining a local `CLIENT_SETTABLE_ATTR_ALLOWLIST`.
  - Normalize initial `condition` fallback to `'Like New'` / `'New / Unopened'` instead of `'Brand New / Excellent'`.
  - Keep bidirectional sync (`externalSyncVersion` + `onItemUpdated`) intact so edits made in either modal reflect immediately in the other.

### 5.5 Mobile (`< 640px`) Ergonomics
- Maintain the `16px` mobile input font-size rule in `src/index.css` and `h-[94dvh] max-h-[94dvh]` clamping in `EditItemModal.jsx`.
- Ensure every card in `EditTabDetails.jsx` uses `grid-cols-1` below `sm:` (with `grid-cols-2` reserved for compact numeric pairs like `weight_oz` / `L` / `W` / `H`, `Bin / Qty`, or `card_grade` / `auto_grade`).
- Ensure interactive pills/toggles (`Signed / Memorabilia Item?`, `Verified`, `AI Photo Interpreter` header, `Listing Specs` toggle) have minimum `min-h-[36px]` tap targets on `< 640px`.
- Default secondary sub-drawers (`PhotoDropExtractor` when image exists, `Prorated Breakdown`, `Multi-Platform Guardrails`, `Listing Specs` when empty) to collapsed on initial mobile mount so primary fields (`Title`, `Item Type / Category`, `Category Specifics`, `Condition`, `Cost`) are immediately reachable.

---

## 6. Execution Sequence & Verification Plan

### Step-by-Step Rollout
1. **Phase 1 - Shared Schema & Constants**:
   - Update `functions/utils/itemTypeSchema.js` (`FIELD_DEFS`, `CLIENT_SETTABLE_ATTR_KEYS`, profile fixes for `Clothing`, `Trunks / Shorts`, `Funko Pop`, `Diecast`, `Comic Book`, `Ticket Stub / Credentials`, `retail_automotive` compatibility).
   - Update `src/utils/itemCategories.js` and `functions/utils/constants.js` (condition normalizer, canonical platform lists, `resolveCategoryGroup` compatibility shim).
   - Add/update unit tests in `tests/phase2-dynamic-item-types.test.js` and `tests/item-detail-fields.test.js`.
2. **Phase 2 - Backend API & Parsers**:
   - Update `functions/api/items/[id].js` (shared `CLIENT_SETTABLE_ATTR_KEYS` fixing `compatibility`, explicit `null` attribute clearing, `item_type` override preservation).
   - Update `functions/api/import/amazon-url.js`, `functions/api/import/amazon.js`, `functions/api/items/enriched.js`, and `src/utils/spreadsheetParser.js`.
   - Run targeted API/parser tests (`tests/med-6-attribute-mass-assignment.test.js`, `tests/pristine-condition-defaults.test.js`, `tests/phase2-dynamic-item-types.test.js`).
3. **Phase 3 - Frontend Item Details & Intake UI**:
   - Create `src/utils/itemFormMapper.js` and refactor `EditItemModal.jsx` to consume it.
   - Refactor `DynamicItemFields.jsx` to render profile-driven field groups from `FIELD_DEFS`.
   - Redesign `EditTabDetails.jsx` using the 6-card progressive-disclosure layout.
   - Align `AddInvoiceModal.jsx`, `AmazonItemModal.jsx`, `ListingCopyModal.jsx`, and `ListingDetailsForm.jsx`.
   - Update `InventoryCommandBar.jsx` / `InventoryContext.jsx` only if `item_type` filtering is surfaced in Phase 3 (optional; verify no regressions on existing `categoryFilter` and `prepStatusFilter`).

### Verification & Post-Flight Gates (When Executing Implementation)
- **Automated Tests**: Run `node --test tests/*.test.js` inside `e:/TechTrekGT/outpost/` with 100% pass rate (add test coverage for `compatibility` round-trip, `Clothing` retail resolution, `Funko Pop` / `Comic Book` / `Trunks / Shorts` profile rendering, `amazon-url.js` `item_type` & `0010`/`0014` persistence, and `spreadsheetParser.js` category inference).
- **Build & Deploy**: Run `npm run build` (zero errors) and `npm run deploy` (`wrangler deploy`) from `e:/TechTrekGT/outpost/`, verifying live Cloudflare Worker deployment.
- **Browser & Mobile Verification**: Verify `EditTabDetails.jsx` across memorabilia (`Jersey`, `Baseball`, `Guitar`, `Trading Card`, `Funko Pop`, `Comic Book`) and retail (`Electronics`, `Automotive`, `Clothing`, `Amazon Vine`) profiles on desktop and `< 640px` mobile viewports, confirming bidirectional sync with `ListingCopyModal.jsx`.
- **Documentation Sync**: Immediately update `e:/TechTrekGT/outpost/docs/03_features.md` and `e:/TechTrekGT/outpost/docs/04_state.md` (and `e:/TechTrekGT/docs/04_state.md` if shared contracts change) upon completing source code edits.
