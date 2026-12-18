# Outpost Tracker: Dynamic Category-Aware Item Details Revamp Plan

- **Target Application**: TechTrekGT - Outpost Tracker (`e:/TechTrekGT/outpost/`)
- **Plan Path**: `e:/TechTrekGT/outpost/docs/_plans/dynamic-item-details-revamp.md`
- **Basis**: Stage 1 Read-Only Discovery Scan of Outpost UI, Category Taxonomy, `outpost-db` D1 Schema, Downstream Consumers, and Photo/Pristine Extraction Pipeline
- **Stack Invariants (Preserved)**:
  - Pure JavaScript (JSX/ESM) only (zero TypeScript `.ts`/`.tsx` files, no `tsc`).
  - React `^19.0.0`, Vite `^6.0.7`, Tailwind CSS `^3.4.17` (dark-mode first with amber tactical tokens in `src/index.css`).
  - Custom `pushState`/`popstate` routing in `src/App.jsx` (no `react-router-dom`), React Context + standard hooks (`InventoryContext`, `AuthContext`, `CommandPaletteContext`).
  - Cloudflare Workers ESM (`nodejs_compat`) with D1 SQLite (`outpost-db`, `env.DB`) positional `?` bindings and `env.DB.batch()` / `chunkedBatch()`.
  - Strict `/outpost/` subpath isolation, `AbortSignal.timeout(15000)` on external fetches, UI alert banners (no `alert()`), and mobile `< 640px` responsiveness (`16px` input font guard, `dvh` modal clamping, touch fallbacks).

---

## 1. Executive Summary & Objectives

Stage 1 discovery revealed that Outpost's Item Details experience, taxonomy, and photo/Pristine auto-fill pipeline have outgrown the legacy 7-bucket `resolveCategoryGroup()` layer in `src/utils/itemCategories.js`. While `functions/utils/itemTypeSchema.js` already defines 26 `ITEM_TYPE_PROFILES` (`item_type`) used by `DynamicItemFields.jsx` and `ListingDetailsForm.jsx`, `EditTabDetails.jsx` still drives Section 2 off `resolveCategoryGroup()`, duplicates attribute allowlists across frontend and Worker files, and leaves key eBay listing and visual memorabilia fields unmapped during Photo + Pristine URL extraction.

This revamp achieves five concrete goals:
1. **Single Taxonomy Source of Truth**: Make `item_type` (`ITEM_TYPE_PROFILES`) + canonical `category` (`ALL_ITEM_CATEGORIES`) the unified schema driver across `EditTabDetails.jsx`, `DynamicItemFields.jsx`, `PhotoDropExtractor.jsx`, `AddInvoiceModal.jsx`, `AmazonItemModal.jsx`, `SpreadsheetImporterModal.jsx`, `ListingDetailsForm.jsx`, and Worker APIs, retiring the divergent 7-bucket `resolveCategoryGroup()` heuristic.
2. **Dynamic, Progressive-Disclosure Item Details UI**: Redesign `EditTabDetails.jsx` into 6 scannable, profile-driven cards that expose only relevant fields per `item_type`, surface previously orphaned Listing Creator fields (`specs`, `features`, `compatibility`, `condition_header`, `condition_subheader`), and keep mobile (`< 640px`) scrolling compact.
3. **Smart Photo & Pristine URL Auto-Fill for eBay Listing Readiness**: Feed canonical preset lists from `itemTypeSchema.js` into Gemini Vision (`extractItemDetailsFromPhotos`) and `pristineParser.js`, combine Pristine lot metadata with Vision visual analysis without clobbering higher-confidence values, and provide a non-destructive merge UX with live `ListingCopyModal` sync.
4. **Zero Attribute-Allowlist, Color, or Parser Drift**: Export one shared `CLIENT_SETTABLE_ATTR_KEYS` list from `functions/utils/itemTypeSchema.js` (resolving the active `compatibility` HTTP 400 mass-assignment bug in `PUT /api/items/:id`), standardize on a single canonical `color` key across memorabilia and retail, normalize `null` vs `''` in `isItemFormDirty()`, and align Amazon/spreadsheet parsers.
5. **D1 Column-Budget Safety**: Keep sparse category-specific fields in `auction_items.attributes` JSON rather than adding scalar columns to `auction_items` (which already sits near D1's hard 100-column result-set cap, requiring `json_object(...)` packing in `enriched.js`, `index.js`, and `[id].js`).

---

## 2. Stage 1 & Photo/Pristine Audit Traceability Matrix

| Audit Finding | Impact Today | Planned Resolution |
| :--- | :--- | :--- |
| **3-Way Taxonomy Split** (`category` 90 values vs `resolveCategoryGroup` 7 buckets vs `ITEM_TYPE_PROFILES` 26 profiles) | `Clothing` resolves to `jersey_apparel` (memorabilia COA/add-ons); `Funko Pop`, `Diecast`, `Comic Book`, `Ticket Stub / Credentials` collapse into `photo_print`; `Trunks / Shorts` drops wearable `size`; `EditTabDetails` ignores `form.item_type`. | **Phase 1 & 3**: Drive `EditTabDetails` + `DynamicItemFields` directly from `ITEM_TYPE_PROFILES`; fix `Clothing`, `Trunks / Shorts`, `Funko Pop`, `Diecast`, `Bobblehead / Figurine`, `Comic Book`, `Magazine / Program`, `Ticket Stub / Credentials` mappings. |
| **`compatibility` Mass-Assignment Bug** (`EditItemModal.jsx:1187` sends `attributes.compatibility`, omitted from `CLIENT_SETTABLE_ATTR_KEYS` in `functions/api/items/[id].js:29-85`) | Any item with `compatibility` saved from `EditItemModal` fails `PUT /api/items/:id` with HTTP 400 `Disallowed attribute key(s): compatibility`. | **Phase 1 & 2**: Export `CLIENT_SETTABLE_ATTR_KEYS` from `functions/utils/itemTypeSchema.js` (including `compatibility` and all listing keys); import into `[id].js`, `invoices/index.js`, `import/batch.js`, and `ListingCopyModal.jsx`. |
| **Orphaned Item Fields in `EditTabDetails.jsx`** (`specs`, `features`, `condition_header`, `condition_subheader`, `compatibility` live in `EMPTY_FORM` but have no inputs in `EditTabDetails`) | Users must open `ListingCopyModal` to edit specs, bullet features, or UTV/auto compatibility; `buildItemPayloadFromForm` omits empty strings so cleared values cannot be wiped. | **Phase 3**: Add a collapsible **Listing Specs, Features & Fitment** card inside `EditTabDetails.jsx` driven by `activeItemType` and support explicit `null` clearing in `itemFormMapper.js` and `PUT /api/items/:id`. |
| **Photo Vision Prompt & Schema Gaps** (`functions/api/ai/generate-ebay-details.js:667-867`) | Does not inject canonical preset enums (`ALL_ITEM_CATEGORIES`, `INK_COLORS`, `SIGNATURE_LOCATIONS`, `ITEM_COLOR_PRESETS`, `AUTH_TYPES`, `JERSEY_STYLES`, `PHOTO_DIMENSIONS`, `PHOTO_FINISHES`, `GUITAR_TYPES`, `FRAMING_STATUSES`); omits 20+ visual/memorabilia/card fields and strips signed metadata on non-memorabilia profiles. | **Phase 2B**: Inject schema preset lists into the Vision prompt, expand response schema + `normalizeExtractedItemPayload()` post-processor, and preserve signed metadata when autograph evidence is detected. |
| **Pristine Parser & Combined Merge Gaps** (`src/utils/pristineParser.js`, `src/components/listing/PhotoDropExtractor.jsx`) | `pristineParser.js` outputs `authTier` (`'In The Presence'`) only inside `specs` (never top-level `auth_type` or `cert_verification_url`) and misses visual/subtype fields; `PhotoDropExtractor.jsx` overwrites Pristine state when Vision runs instead of merging both sources. | **Phase 2B & 3B**: Upgrade `pristineParser.js` to emit canonical `auth_type`, `cert_verification_url`, and visual/subtype fields; add provenance-aware `mergeExtractionSources(pristine, vision)` in `src/utils/extractionMerge.js`. |
| **Apply-Handler Drift** (`EditTabDetails.jsx:159-259` & `ListingCopyModal.jsx:662-722`) | `EditTabDetails` misses 20+ extracted keys, never auto-generates `cert_verification_url`, and writes `extracted.description` into private `notes`; `ListingCopyModal` drops `color`, `dimensions`, `upc`, `ink_color`, `signature_location`, `jersey_style`, `framing_status`, `source_lot_ref`. | **Phase 3B**: Unify apply logic via `applyExtractionToForm()` in `itemFormMapper.js`, stop polluting private `notes`, highlight newly filled fields, and sync both modals via `externalSyncVersion`. |
| **Color Key Drift (`item_color` vs `color`)** | Mixing `item_color` and `color` would split eBay Item Specifics (`Color`) and inventory grid columns between memorabilia and retail. | **Phase 1**: Standardize on canonical `color` in `FIELD_DEFS` and `attributes` for both memorabilia and retail; reserve `colorway` for jersey uniform variant and `instrument_finish` for guitar finish; normalize any `item_color` extraction alias to `color`. |
| **Dirty-Check & `null`/Empty-String False Positives** (`EditItemModal.jsx:694` uses `JSON.stringify(form) !== JSON.stringify(initialForm)`) | High per-render serialization cost and false unsaved-changes prompts when D1 `null` values meet empty `''` form inputs. | **Phase 3**: Implement shallow `isItemFormDirty(form, initialForm)` in `src/utils/itemFormMapper.js` that normalizes `null`, `undefined`, and `''` identically. |
| **Condition, Platform & Parser Drift** (`ListingCopyModal` `'Brand New / Excellent'`, `amazon.js` / `amazon-url.js` `'New'`, `spreadsheetParser.js` Funko -> `'Other'`) | Non-canonical conditions persist; retail imports miss `item_type` and promoted `0010`/`0014` columns. | **Phase 1 & 2**: Normalize conditions via `normalizeConditionLabel()`, centralize platforms in `constants.js`, and align `amazon-url.js`, `amazon.js`, and `spreadsheetParser.js`. |

---

## 3. Phase 1: Unified Taxonomy & Schema Registry (`itemTypeSchema.js` + `itemCategories.js`)

### 3.1 Extend `functions/utils/itemTypeSchema.js` as the Single Schema Source
Keep `itemTypeSchema.js` pure ESM (zero DOM, zero `env`, zero Node built-ins) so both Cloudflare Workers and Vite React components import it directly.

1. **Enrich `FIELD_DEFS` with UI Rendering Metadata**:
   Extend each entry in `FIELD_DEFS` with declarative UI metadata consumed by `DynamicItemFields.jsx` and `EditTabDetails.jsx`:
   - `input`: `'text' | 'number' | 'select' | 'datalist' | 'checkbox' | 'textarea'`
   - `optionsKey` (optional): key referencing canonical preset lists (`ITEM_CONDITIONS`, `AUTH_TYPES`, `AUTHENTICATORS`, `PREP_STATUSES`, `FRAMING_STATUSES`, `INK_COLORS`, `ITEM_COLOR_PRESETS`, `JERSEY_STYLES`, `WEARABLE_SIZE_PRESETS`, `PHOTO_DIMENSIONS`, `PHOTO_FINISHES`, `GUITAR_TYPES`, `MEDIA_FORMATS`, `SIGNATURE_LOCATIONS`)
   - `placeholder` (optional): profile-neutral example string
   - `colSpan` (optional): responsive grid hint (`1 | 2 | 'full'`)
   - `scope`: `'column' | 'attr'`

2. **Reconcile Color Strategy (`color` Canonical Key)**:
   - Use **`color`** (existing `FIELD_DEFS.color`, `scope: 'attr'`, `optionsKey: 'ITEM_COLOR_PRESETS'`) as the single canonical color key for **both memorabilia and retail** profiles (jerseys, helmets, hats, shoes, electronics, automotive, Funko, general retail).
   - Keep **`colorway`** strictly for jersey/apparel uniform variant style (e.g. `Home White`, `Black Alternate`, `Throwback Teal`) and **`instrument_finish`** for guitar body finish (e.g. `Sunburst`, `Gloss Black`).
   - Do **not** introduce a separate `item_color` key in `FIELD_DEFS` or `CLIENT_SETTABLE_ATTR_KEYS`. In the extraction normalizer (`normalizeExtractedItemPayload`), map any incoming `item_color` alias cleanly into `color` so eBay `Color` Item Specifics, `InventoryGridRow.jsx`, `EditTabDetails.jsx`, and `ListingCopyModal.jsx` never drift.

3. **Add Missing Attribute Definitions to `FIELD_DEFS`**:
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

4. **Export Canonical `CLIENT_SETTABLE_ATTR_KEYS`, `CLIENT_SETTABLE_ATTR_SET`, and `getExtractionPresetLists()`**:
   - Derive `CLIENT_SETTABLE_ATTR_KEYS` in `itemTypeSchema.js` from all `scope: 'attr'` keys in `FIELD_DEFS` plus legacy Vine/image sync keys (`asin`, `order_id`, `etv`, `tax_cost`, `cert_verified`, `cert_verified_at`, `is_vinescout`, `image_url`, `image_urls`, `ebay_image_url`, `condition`).
   - Include `compatibility` explicitly (fixing the `PUT /api/items/:id` HTTP 400 bug).
   - Export `getExtractionPresetLists()` returning canonical arrays (`categories`, `itemTypes`, `inkColors`, `signatureLocations`, `itemColors`, `authTypes`, `authenticators`, `jerseyStyles`, `photoDimensions`, `photoFinishes`, `guitarTypes`, `framingStatuses`, `itemConditions`, `mediaFormats`) for both Worker AI prompts and client-side normalizers.
   - Remove duplicate allowlists in `functions/api/items/[id].js` and `src/components/ListingCopyModal.jsx` and import from `itemTypeSchema.js`.

5. **Fix Profile Mappings & Field Groups in `ITEM_TYPE_PROFILES`**:
   - **`autographed_apparel`**: Set `categories: ['Jersey', 'Custom Jersey', 'Trunks / Shorts', 'Hat / Cap']` (`Hat / Cap` retains signed-keyword branching in `resolveItemType()`, while `Trunks / Shorts` moves here so wearable `size` is visible).
   - **`autographed_sports_equipment`**: Remove `'Trunks / Shorts'` from `categories`.
   - **`retail_clothing_footwear`**: Ensure `Clothing` always resolves here (`isMemorabilia: false`) unless an explicit signed/memorabilia flag or `item_type` override is set.
   - **`autographed_photo_print`**: Decouple `'Other Memorabilia'` from forced glossy/matte photo finish inputs unless `dimensions`/`photo_finish` is chosen.
   - **`signed_funko_collectible`, `signed_comic_book`, `game_used_ephemera`**: Ensure `EditTabDetails.jsx` renders these profiles natively from `ITEM_TYPE_PROFILES` instead of falling back to `photo_print`.
   - **`retail_automotive`**: Include `compatibility` in its `retail` / `fitment` field group so vehicle fitment (`Make: ... / Model: Years`) renders automatically for automotive/UTV items.
   - **Memorabilia Add-On Eligibility**: Expose `supportsMemorabiliaAddons` (or `isMemorabilia`) so `DynamicItemFields` renders Authentication/Framing/Case add-ons whenever `profile.isMemorabilia` is true or the user toggles `"Signed / Memorabilia Item?"`.

### 3.2 Align `src/utils/itemCategories.js` & `functions/utils/constants.js`
- Replace the 7-bucket `resolveCategoryGroup()` logic in `itemCategories.js` with a backwards-compatible wrapper backed by `resolveItemType()`, and export `normalizeConditionLabel(raw)` mapping legacy `'New'` -> `'New / Unopened'` and `'Brand New / Excellent'` -> `'Like New'`.
- Move canonical platform presets (`CANONICAL_PLATFORMS`, `CROSS_LISTING_PLATFORMS`) into `functions/utils/constants.js` so `EditItemModal.jsx`, `InventoryContext.jsx`, `PlatformListingsCard.jsx`, and `functions/api/items/[id]/platform-listings.js` share consistent platform identifiers.

---

## 4. Phase 2: Backend API, Parsers & Search Alignment

### 4.1 Worker CRUD & Mass-Assignment (`functions/api/items/[id].js`)
- Import `CLIENT_SETTABLE_ATTR_KEYS` from `../../utils/itemTypeSchema.js`.
- Support explicit clearing (`null` / `''`) for `specs`, `features`, `compatibility`, `condition_header`, and `condition_subheader` when sent from `EditItemModal.jsx`.
- Keep `validateItemType` accepting any ID in `ITEM_TYPE_IDS`, and preserve an explicit `body.item_type` override without `resolveItemType()` clobbering it unless `body.category` changed AND `body.item_type` was omitted.
- Keep zero new scalar columns on `auction_items` (staying under D1's 100-column limit).

### 4.2 Intake & Parser Alignment
- **`functions/api/import/amazon-url.js`**:
  - Normalize `gatewayCategory` via `ALL_ITEM_CATEGORIES` matching (fallback `'Other'`).
  - Normalize `item_condition` (`'New / Unopened'`).
  - Populate `item_type` (`resolveItemType(gatewayCategory, gatewayTitle, false)`), `asin`, `image_url`, `source_vendor` (`'Amazon'`), and `item_condition` on `INSERT INTO auction_items`.
- **`functions/api/import/amazon.js`**:
  - Normalize `resolvedCat` against `ALL_ITEM_CATEGORIES` (fallback `'Other'`) and map `condition: 'New'` -> `'New / Unopened'` for `item_condition` while keeping backward-compatible attribute keys.
  - Populate `item_type` (`ITEM_TYPES.AMAZON_VINE_RETAIL`) and `source_vendor` (`'Amazon Vine'`) on insert/update.
- **`src/utils/spreadsheetParser.js`**:
  - Update `extractMetadataFromTitle()` so `funko`/`pop` -> `'Funko Pop'`, `custom jersey` -> `'Custom Jersey'`, `diecast` -> `'Diecast'`, `comic book` -> `'Comic Book'`, `sealed wax` -> `'Sealed Wax / Box'`, `hat`/`cap` -> `'Hat / Cap'`.
- **`functions/api/items/enriched.js`**:
  - Add optional `item_type` query parameter filter (`i.item_type = ?`) alongside `category` and `prep_status`.
  - Extend search `q` (`LIKE`) to also match `i.item_type` and `json_extract(i.attributes, '$.brand')` / `json_extract(i.attributes, '$.model')` (guarded by `json_valid(i.attributes)`).

### 4.3 Dormant Schema Hygiene
- Confirm `auction_item_images` and `auction_item_platform_listings` remain active.
- Do **not** add runtime reads/writes to dormant `auction_item_specs`, `ebay_reconciliation_fee_lines`, or `auction_item_analytics`; keep their dormant status documented in `outpost/docs/04_state.md`.

---

## 5. Phase 2B & 3B: Smart Photo & Pristine URL Auto-Fill (eBay Listing Readiness)

### 5.1 Shared Extraction Normalizer (`functions/utils/extractionNormalizer.js`)
Create a pure ESM module imported by both Worker (`generate-ebay-details.js`) and frontend (`pristineParser.js`, `PhotoDropExtractor.jsx`) that snaps raw AI/parser output to canonical Outpost enums and eBay Item Specifics:
- **Canonical Enum Snapping**:
  - `category`: fuzzy/exact match against `ALL_ITEM_CATEGORIES` (mapping common synonyms like `'Autographed Jersey'` -> `'Jersey'`, `'Custom Stitched Jersey'` -> `'Custom Jersey'`, `'Acoustic Guitar'` -> `'Guitar'`).
  - `item_type`: auto-resolved via `resolveItemType(category, item_name, isVine, { hasAutographSignal })` so Card 3 switches profile immediately.
  - `ink_color`: snap to `INK_COLORS` (e.g. `'silver paint pen'` / `'silver sharpie'` -> `'Silver'`, `'black marker'` -> `'Black'`).
  - `signature_location` & `signed_surface`: snap to `SIGNATURE_LOCATIONS` (e.g. `'back number'` -> `'Back Number'`, `'pickguard'` -> `'Pickguard'`, `'sweet spot'` -> `'Sweet Spot'`).
  - `color`: accept `color` or AI `item_color` alias, snap to `ITEM_COLOR_PRESETS` (preserving clean freeform fallback if custom).
  - `authenticator`: snap variants (`'PSA/DNA'` -> `'PSA'`, `'Beckett Authentication Services'` / `'BAS'` -> `'Beckett'`, `'James Spence'` -> `'JSA'`).
  - `auth_type`: snap to `AUTH_TYPES` (`'In The Presence'` / `'Witnessed'` -> `'Witnessed'`, `'Basic Cert'` -> `'Basic'`, `'Full LOA'` / `'Letter of Authenticity'` -> `'LOA'`).
  - `cert_verification_url`: auto-populate via `getCertVerificationUrl(authenticator, cert_number)` whenever `authenticator` + `cert_number` are present and URL is blank.
  - `jersey_style` -> `JERSEY_STYLES`, `dimensions` -> `PHOTO_DIMENSIONS` (for photo/print profiles), `photo_finish` -> `PHOTO_FINISHES`, `guitar_type` -> `GUITAR_TYPES`, `framing_status` -> `FRAMING_STATUSES`, `item_condition` -> `ITEM_CONDITIONS`.
  - Auto-derive boolean eBay flags when clearly supported: `is_custom_jersey` (when `jersey_style === 'Custom Stitched'` or category `'Custom Jersey'`), `is_wearable` (when jersey/apparel/hat/shoe), `is_pickguard_guitar` (when guitar + `signed_surface === 'Pickguard'`).

### 5.2 Upgrade Gemini Vision Photo Extraction (`functions/api/ai/generate-ebay-details.js`)
Update `extractItemDetailsFromPhotos` (`mode === 'extract_from_photos'`, lines 667-867):
1. **Schema-Driven Prompt Injection**:
   - Inject `getExtractionPresetLists()` into the Vision system/user prompt so Gemini selects directly from Outpost's canonical dropdown values (`ALL_ITEM_CATEGORIES`, `ITEM_TYPE_PROFILES`, `INK_COLORS`, `SIGNATURE_LOCATIONS`, `ITEM_COLOR_PRESETS`, `AUTH_TYPES`, `AUTHENTICATORS`, `JERSEY_STYLES`, `PHOTO_DIMENSIONS`, `PHOTO_FINISHES`, `GUITAR_TYPES`, `FRAMING_STATUSES`, `ITEM_CONDITIONS`).
2. **Full eBay Listing Readiness Output Schema**:
   - Expand the structured JSON output to cover:
     - **Core identity & routing**: `item_name`, `category`, `item_type`, `item_subtype`, `sport_genre`.
     - **Memorabilia & visual specifics**: `athlete_person`, `team_or_band`, `inscription`, `ink_color`, `signature_location`, `signed_surface`, `color`, `brand`, `size`, `jersey_style`, `colorway`, `jersey_number`, `dimensions`, `photo_finish`, `guitar_type`, `instrument_finish`, `equipment_model`, `framing_status`, `frame_dimensions`, `case_included`, `media_format`, `album_title`, `media_included`, plus card slab fields (`card_year`, `card_set`, `card_number`, `parallel_serial`, `card_grade`, `auto_grade`).
     - **Authentication**: `authenticator`, `auth_type`, `cert_number`, `cert_verification_url`.
     - **eBay listing readiness**: `item_condition`, `condition_notes`, `specs`, `features`, `included_in_sale`, `compatibility`, `is_custom_jersey`, `is_wearable`, `is_pickguard_guitar`.
3. **Signed Non-Memorabilia Preservation**:
   - Stop blindly blanking `athlete_person`, `team_or_band`, `authenticator`, `cert_number`, and `inscription` when `!profile.isMemorabilia` if Vision detects a visible autograph or COA hologram (instead flag `is_signed_detected: true` so the UI can offer switching to the matching signed profile or enabling the Memorabilia toggle).
4. **Post-Processing**:
   - Pass raw Vision output through `normalizeExtractedItemPayload()` before returning JSON to the client.

### 5.3 Upgrade Pristine Auction Parser (`src/utils/pristineParser.js`)
Upgrade `buildMemorabiliaExtras`, `buildExtractedPayload`, and `parsePristineAuctionHtmlOrText`:
- Emit top-level `auth_type` (mapped cleanly into `AUTH_TYPES`, e.g. `'Witnessed'` for `'In The Presence'` / `'Witnessed'`), `cert_verification_url` (via `getCertVerificationUrl`), `item_subtype`, `ink_color`, `signed_surface`, `color`, `jersey_style`, `colorway`, `jersey_number`, `photo_finish`, `guitar_type`, `framing_status`, `frame_dimensions`, `included_in_sale`, and `is_custom_jersey` / `is_wearable` / `is_pickguard_guitar` when parsed from Pristine title/description/HTML.
- Route final output through `normalizeExtractedItemPayload()` so Pristine and Vision payloads share an identical canonical shape.

### 5.4 Combined Enrichment Merge (`src/utils/extractionMerge.js`)
Allow Pristine URL / Smart Paste metadata and dropped-photo Vision analysis to complement each other cleanly in `PhotoDropExtractor.jsx`:
- Store `pristinePayload` and `visionPayload` independently inside `PhotoDropExtractor.jsx` (so running Vision after Pristine URL, or pasting a Pristine URL after dropping photos, never erases the other source).
- Implement `mergeExtractionSources(pristinePayload, visionPayload)` with deterministic provenance priority:
  - **Pristine priority** (structured lot metadata): `source_vendor`, `source_lot_ref`, `cert_number`, `authenticator`, `auth_type`, `cert_verification_url`, `image_url`, `item_name` (when full lot title parsed from Smart Paste; otherwise Vision title if richer than URL slug), `athlete_person`, `team_or_band`.
  - **Vision priority** (visual evidence from photos): `ink_color`, `signature_location`, `signed_surface`, `color`, `colorway`, `jersey_style`, `jersey_number`, `brand`, `size`, `framing_status`, `frame_dimensions`, `photo_finish`, `guitar_type`, `instrument_finish`, `item_condition`, `condition_notes`, `inscription` (visible on item), `dimensions`, `compatibility`, `card_grade`, `auto_grade`.
  - **Additive union**: `specs` (merge keys, keeping Pristine values when both exist and adding Vision keys), `features` (deduplicated line union), `image_urls` (deduplicated URL array, prioritizing high-res Pristine URLs first).
  - Return `{ merged, fieldSources }` so the UI can badge each detected value (`Pristine` vs `Photo AI`).

### 5.5 Safe Frontend Merge UX (`PhotoDropExtractor.jsx`, `EditTabDetails.jsx`, `ListingCopyModal.jsx`)
- **Non-Destructive Default**: Primary CTA `"Fill Blank Fields (N)"` populates only currently empty fields on the form.
- **Compact Categorized Diff Preview**: Inside `PhotoDropExtractor.jsx`, group detected fields into compact pills/rows (`Identity & Routing`, `Visual & Memorabilia`, `Authentication`, `eBay Listing Readiness`), marking each field as `New` (target is blank) or `Replace` (target already has a value) alongside its source badge (`Pristine` / `Photo AI`).
- **Explicit Overwrite Option**: Secondary CTA `"Overwrite & Apply All"` applies all detected fields, including non-empty targets, with clear visual confirmation inside the panel (no `window.confirm()` / `alert()`).
- **Newly Populated Field Highlights**: Track `recentlyAutoFilledKeys` in `EditTabDetails.jsx` (auto-clearing on manual edit or after a subtle timeout/dismissal) to render an amber highlight ring on newly auto-filled inputs.
- **Immediate Profile Switching**: Applying `category` / `item_type` immediately updates `activeItemType` so Card 3 switches to the matching profile without losing entered values.
- **Private Notes Protection**: Stop copying `extracted.description` into `form.notes` (Private Internal Notes); route buyer-facing condition observations to `condition_notes` and listing copy fields only.
- **Live Sync to `ListingCopyModal.jsx`**: Use a shared `applyExtractionToForm(prevForm, extracted, { overwrite })` helper in `src/utils/itemFormMapper.js` consumed by both `EditTabDetails.jsx` and `ListingCopyModal.jsx`, ensuring full field parity and immediate cross-modal sync via `externalSyncVersion`.

### 5.6 Worker Safety & Bot-Protection Compliance
- **Pristine Host Allowlist & SSRF Guard**: Any Worker URL-validation or metadata helper touching Pristine links MUST enforce `https:` protocol, strict hostname allowlist (`pristineauction.com` / `www.pristineauction.com`), and reject private/loopback IPs or arbitrary redirects.
- **Cloudflare Bot-Check Respect**: `pristineauction.com` enforces Cloudflare bot verification (`_cf_chl_opt`). Never attempt to bypass, solve, or circumvent bot challenges. Keep client-side URL-slug parsing + Smart Paste + dropped photo Vision analysis as the primary workflow; if any optional external fetch receives HTTP 403/429/503 or bot challenge HTML, fail closed immediately and surface a clear UI alert banner prompting Smart Paste or photo drop.
- **Timeouts & Error Banners**: Enforce `AbortSignal.timeout(15000)` on external HTTP fetches and bounded timeout (`AbortSignal.timeout(30000)`) on Gemini Vision API calls, returning structured JSON error responses rendered as non-blocking UI alert banners (never `alert()`).
- **Secret Redaction**: Zero logging of Gemini API keys, cookies, OAuth tokens, or `.dev.vars` values in Worker logs or client error payloads.

---

## 6. Phase 3: Category-Aware Item Details UI Redesign

### 6.1 Extract Form Serialization & Dirty-Tracking Helper (`src/utils/itemFormMapper.js`)
Move `EMPTY_FORM`, `buildFormFromItem`, `buildItemPayloadFromForm`, and `applyExtractionToForm` out of `EditItemModal.jsx` (currently 1,395 lines) into `src/utils/itemFormMapper.js`:
- **Unified Attribute Round-Trip**: Serialize all `FIELD_DEFS` keys consistently, including explicit `null` when clearing `specs`, `features`, `compatibility`, `condition_header`, or `condition_subheader`.
- **Normalized Shallow Dirty Check (`isItemFormDirty(form, initialForm)`)**:
  - Replace `JSON.stringify(form) !== JSON.stringify(initialForm)` in `EditItemModal.jsx:694`.
  - Normalize scalar values via `const norm = (v) => (v === null || v === undefined ? '' : String(v))` so `null`, `undefined`, and `''` compare equal and untouched forms **never** false-trigger unsaved changes.
  - Compare booleans via `Boolean(a) === Boolean(b)` and arrays (`image_urls`) by length + normalized element equality.
- **Shared Sync Contract**: Reuse `itemFormMapper.js` when constructing the live draft passed to `ListingCopyModal.jsx` (`handleOpenCopyModal`).

### 6.2 Redesign `DynamicItemFields.jsx` (`mode="full"` + `mode="intake"` + `mode="batch_defaults"`)
Upgrade `DynamicItemFields.jsx` from a hardcoded Package + Add-Ons block into a profile-driven field renderer backed by `getSchemaFieldsForType(itemType)`:
- **Section Renderer (`mode="full"`)**:
  - Accepts `itemType`, `values`, `onChange`, `highlightedKeys` (for auto-fill highlights), and `excludeGroups` / `excludeKeys`.
  - Renders each profile's category-specific group(s) (`apparel`, `gear`, `instrument`, `media`, `photo`, `card`, `comic`, `provenance`, `collectible`, `retail`, `vine`) using `FIELD_DEFS` inputs (`select`, `datalist`, `checkbox`, `text`, `number`, `textarea`).
  - Handles interactive couplings cleanly:
    - `jersey_style === 'Custom Stitched'` auto-syncs `is_custom_jersey = true`, `is_wearable = true`, and suggests `item_subtype`.
    - `guitar_type` / `signed_surface` auto-syncs `is_pickguard_guitar`.
    - `retail_automotive` renders `compatibility` (`Make: ... / Model: Years`).
    - `amazon_vine_retail` keeps Vine fields (`asin`, `order_id`, `etv`, `tax_cost`) focused in `EditTabVineScout` while showing retail fields (`brand`, `model`, `upc`, `dimensions`, `color`) in Details.
  - Preserves Package Dimensions (`weight_oz`, `pkg_length_in`, `pkg_width_in`, `pkg_height_in`, plus `upc` for non-memorabilia) and Post-Acquisition Add-On Costs (`addon_auth_cost`, `addon_framing_cost`, `addon_case_cost`, `addon_notes` with live `addon_cost` + `true_total_cost` recalculation).
- **Intake Mode (`mode="intake"`)**:
  - Renders compact 2-3 high-signal intake fields per `itemType` in `AddInvoiceModal.jsx` and `AmazonItemModal.jsx`.

### 6.3 Redesigned 6-Card Layout for `EditTabDetails.jsx`
Reorganize `EditTabDetails.jsx` into 6 clean, progressive-disclosure cards:

1. **Card 1 - Product Media, Gallery & Smart Intake (`PhotoDropExtractor`)**:
   - Primary photo card + `Open Full-Resolution Photo` + VineScout quick-link badge.
   - Asset gallery strip (`image_urls` add/remove/promote primary).
   - `PhotoDropExtractor` collapsed behind a compact `"AI Photo Interpreter / Pristine URL Import"` toggle bar when a primary image already exists (auto-expanded when no photo is attached) to save ~220px of mobile/desktop scroll height on already-enriched items.

2. **Card 2 - Classification, Identity & Storage**:
   - `item_name` (required, full-width).
   - **Profile (`item_type`)** grouped `<select>` (`Memorabilia & Collectibles` vs `Retail, Consumer & Amazon / Vine`) paired with **Category (`category`)** grouped `<select>` (`Memorabilia & Collectibles` / `General & Retail` / `Custom`):
     - Changing `category` updates `item_type` automatically unless the user has manually pinned a different `item_type` (with `"Auto-matched"` / `"Custom profile"` chip).
     - Changing `item_type` immediately re-renders Card 3 without losing shared field values.
   - `item_subtype` (presets scoped dynamically to active `item_type`), `sku` (with `Auto` + `Push` to eBay), `storage_location`, `quantity`.
   - `"Memorabilia / Signed Item?"` toggle on retail profiles that switches between retail and memorabilia mode cleanly.

3. **Card 3 - Category-Specific Attributes (Dynamic Profile Card)**:
   - Header displays the active `ITEM_TYPE_PROFILES[itemType].label` badge and downstream targets (`eBay Specifics, Comps & Multi-Channel Copy`).
   - Renders Memorabilia Subject row (`athlete_person`, `team_or_band`, `sport_genre`, `inscription`) when `profile.isMemorabilia` or toggled.
   - Renders profile-specific fields via `DynamicItemFields` (`mode="full"`, profile group only), eliminating the 7 hardcoded `categoryGroup === ...` JSX blocks from `EditTabDetails.jsx`.
   - Compact **Multi-Platform Rule Guardrails & Target Net** collapsible footer (`target_net`, `included_in_sale`, `is_wearable`, `is_custom_jersey`, `is_pickguard_guitar`, plus eBay `category_id` / `category_path` readout).

4. **Card 4 - Authentication & Certification** (auto-rendered when `profile.isMemorabilia`, toggled, or any auth/cert value exists):
   - `cert_verified` toggle, `Open Lookup` button, `authenticator`, `auth_type`, `cert_number`, `cert_verification_url`.

5. **Card 5 - Condition, Prep, Framing & Listing Copy Specs**:
   - `item_condition` (plus `Authentic Used` shortcut for memorabilia), `prep_status`, `framing_status` + conditional `frame_dimensions` (shown when `isFramedStatus()`).
   - Buyer-facing `condition_notes` textarea.
   - Collapsible **Listing Specs, Features & Fitment** drawer (auto-expanded if `specs`/`features`/`compatibility` already has content):
     - `condition_header`, `condition_subheader`
     - `features` (1 per line)
     - `specs` (`Key: Value`)
     - `compatibility` (`Make: ... / Model: Years` - surfaced for `retail_automotive` or when non-empty)

6. **Card 6 - Acquisition, Landed Cost (COGS), Package Specs & Notes**:
   - `source_vendor`, `source_lot_ref`, `unit_price`, `true_total_cost`, read-only prorated breakdown (collapsed summary pill on `< 640px` with tap-to-expand).
   - `DynamicItemFields` package dimensions (`weight_oz`, `pkg_length_in`, `pkg_width_in`, `pkg_height_in`, `upc` for retail) and post-acquisition add-ons (`addon_auth_cost`, `addon_framing_cost`, `addon_case_cost`, `addon_notes` when `profile.isMemorabilia` or non-zero).
   - `best_listing_window` and private internal `notes`.

### 6.4 Align Intake & Listing Surfaces
- **`AddInvoiceModal.jsx`**: Add optional `item_type` override selector (defaulting to `resolveItemType()`), use `normalizeConditionLabel()`, and pass `item_type` to `DynamicItemFields` `mode="intake"`.
- **`AmazonItemModal.jsx`**: Default `itemCondition` to `'New / Unopened'`, allow optional `item_type` selection (default `resolveItemType(category, itemName, isVineItem)`), and send `item_type` in `createInvoice()` payload.
- **`ListingCopyModal.jsx` & `ListingDetailsForm.jsx`**:
  - Import `CLIENT_SETTABLE_ATTR_KEYS` from `functions/utils/itemTypeSchema.js` instead of maintaining a local allowlist.
  - Normalize initial `condition` fallback to `'Like New'` / `'New / Unopened'` instead of `'Brand New / Excellent'`.
  - Route `handleApplyPhotoExtraction` through `applyExtractionToForm()` so Photo + Pristine extraction populates the full field set and syncs bidirectionally with `EditItemModal.jsx`.

### 6.5 Mobile (`< 640px`) Ergonomics
- Maintain the `16px` mobile input font-size rule in `src/index.css` and `h-[94dvh] max-h-[94dvh]` clamping in `EditItemModal.jsx`.
- Ensure every card in `EditTabDetails.jsx` uses `grid-cols-1` below `sm:` (with `grid-cols-2` reserved for compact numeric pairs like `weight_oz` / `L` / `W` / `H`, `Bin / Qty`, or `card_grade` / `auto_grade`).
- Ensure interactive pills/toggles (`Signed / Memorabilia Item?`, `Verified`, `AI Photo Interpreter` header, `Listing Specs` toggle, `Fill Blank Fields` / `Overwrite` actions) have minimum `min-h-[36px]` tap targets on `< 640px`.
- Default secondary sub-drawers (`PhotoDropExtractor` when image exists, `Prorated Breakdown`, `Multi-Platform Guardrails`, `Listing Specs` when empty) to collapsed on initial mobile mount.

---

## 7. Execution Sequence: Discrete Rollout Checkpoints

Execute and verify each checkpoint in order so regressions are isolated cleanly before moving to the next layer.

### Checkpoint A: Phase 1 + Phase 2 (Schema Registry, Worker API & Parsers)
- **Scope**:
  - Update `functions/utils/itemTypeSchema.js` (`FIELD_DEFS` UI metadata, canonical `color` strategy, `CLIENT_SETTABLE_ATTR_KEYS` including `compatibility`, `getExtractionPresetLists()`, profile fixes for `Clothing`, `Trunks / Shorts`, `Funko Pop`, `Diecast`, `Comic Book`, `Ticket Stub / Credentials`, `retail_automotive`).
  - Update `src/utils/itemCategories.js` and `functions/utils/constants.js` (`normalizeConditionLabel()`, canonical platform lists, `resolveCategoryGroup` compatibility shim).
  - Update `functions/api/items/[id].js` (shared `CLIENT_SETTABLE_ATTR_KEYS`, explicit `null` clearing for `specs`/`features`/`compatibility`, `item_type` override preservation).
  - Update `functions/api/import/amazon-url.js`, `functions/api/import/amazon.js`, `functions/api/items/enriched.js`, and `src/utils/spreadsheetParser.js`.
- **Checkpoint A Verification Gate**:
  - Run unit tests: `cd e:/TechTrekGT/outpost; node --test tests/phase2-dynamic-item-types.test.js tests/med-6-attribute-mass-assignment.test.js tests/item-detail-fields.test.js tests/pristine-condition-defaults.test.js`.
  - Confirm `compatibility` round-trips cleanly without HTTP 400, `Clothing` resolves to `retail_clothing_footwear`, `Trunks / Shorts` exposes wearable `size`, and `spreadsheetParser.js` classifies `Funko Pop` / `Custom Jersey` / `Comic Book`.

### Checkpoint B: Phase 2B (Smart Photo & Pristine URL Extraction Pipeline)
- **Scope**:
  - Create `functions/utils/extractionNormalizer.js` (enum snapping for `category`, `item_type`, `ink_color`, `signature_location`, `color` / `item_color` alias, `authenticator`, `auth_type`, `cert_verification_url`, `jersey_style`, `dimensions`, `photo_finish`, `guitar_type`, `framing_status`, `item_condition`, and eBay boolean flags).
  - Create `src/utils/extractionMerge.js` (`mergeExtractionSources(pristinePayload, visionPayload)` with field provenance tracking).
  - Update `functions/api/ai/generate-ebay-details.js` (`extractItemDetailsFromPhotos` prompt injection of `getExtractionPresetLists()`, expanded schema, signed-item preservation, `AbortSignal.timeout`, and post-extraction normalization).
  - Update `src/utils/pristineParser.js` (canonical `auth_type`, auto `cert_verification_url`, visual/subtype fields, shared normalizer, and strict Pristine host allowlist / Cloudflare bot-check respect).
- **Checkpoint B Verification Gate**:
  - Add and run extraction unit tests (`tests/extraction-normalizer-merge.test.js`) verifying:
    - Raw Vision outputs snap cleanly to Outpost dropdowns (`PSA/DNA` -> `PSA`, `silver paint pen` -> `Silver`, `item_color` -> `color`).
    - Pristine URL + Vision photo merge preserves Pristine `cert_number`/`source_lot_ref`/`image_urls` while adding Vision `ink_color`/`signature_location`/`color`/`jersey_style` without clobbering.
    - Non-Pristine hosts are rejected and bot-challenge HTML triggers clean fallback without bypass attempts.

### Checkpoint C: Phase 3 + 3B (Dynamic Item Details UI & Auto-Fill Merge)
- **Scope**:
  - Create `src/utils/itemFormMapper.js` (`EMPTY_FORM`, `buildFormFromItem`, `buildItemPayloadFromForm`, `isItemFormDirty()` with `null`/`undefined`/`''` normalization, and `applyExtractionToForm()`).
  - Refactor `EditItemModal.jsx` to consume `itemFormMapper.js` (eliminating `JSON.stringify` dirty-check).
  - Upgrade `DynamicItemFields.jsx` to render profile-driven field groups from `FIELD_DEFS` with `highlightedKeys` support.
  - Redesign `EditTabDetails.jsx` into the 6-card progressive-disclosure layout.
  - Upgrade `PhotoDropExtractor.jsx` with combined Pristine + Vision state, categorized `New`/`Replace` preview, non-destructive default (`Fill Blank Fields`) + `Overwrite & Apply All`, and `recentlyAutoFilledKeys` highlights.
  - Align `AddInvoiceModal.jsx`, `AmazonItemModal.jsx`, `ListingCopyModal.jsx`, and `ListingDetailsForm.jsx`.
- **Checkpoint C Verification & Deploy Gate**:
  - Run full test suite: `cd e:/TechTrekGT/outpost; node --test tests/*.test.js` (100% pass rate, including `isItemFormDirty()` `null` vs `''` test cases).
  - Execute production build and live Cloudflare deploy (PowerShell 5.1 syntax):
    `cd e:/TechTrekGT/outpost; npm run build; if ($LASTEXITCODE -eq 0) { npm run deploy }`
  - Verify live UI on desktop and `< 640px` mobile viewports across memorabilia (`Jersey`, `Baseball`, `Guitar`, `Trading Card`, `Funko Pop`, `Comic Book`) and retail (`Electronics`, `Automotive`, `Clothing`, `Amazon Vine`) profiles, confirming Pristine + Photo combined auto-fill and live `ListingCopyModal.jsx` sync.
  - Immediately update `e:/TechTrekGT/outpost/docs/03_features.md` and `e:/TechTrekGT/outpost/docs/04_state.md` (and `e:/TechTrekGT/docs/04_state.md` if shared contracts change) upon completing implementation.
