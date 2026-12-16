# Multi-Channel Listing Creator Audit & Architectural Upgrade Plan

- **Target Application**: TechTrekGT - Outpost Tracker (`outpost/`)
- **Read-Only Contract Reference**: TechTrekGT - Landing Hub (`landing/`)
- **Audit Mode**: Strictly Read-Only (zero source, Wrangler, D1 schema, or canonical `docs/01-04` modifications)
- **Preserved Stack Invariants**:
  - Pure JavaScript (JSX/ESM) only (zero TypeScript `.ts`/`.tsx`).
  - React `^19.0.0`, Vite `^6.0.7` (`outpost/package.json`), Tailwind CSS `^3.4.17` (dark-mode first), custom `pushState`/`popstate` routing (no `react-router-dom`), React Context + standard hooks only (no Redux/Zustand).
  - Strict `/outpost/` subpath isolation (no root `/` fetch or route leaks; Landing Gateway calls use explicit `getGatewayBase()`).
  - Cloudflare Workers ESM (`nodejs_compat`), positional D1 SQLite bindings (`?` with `.bind()`), `env.DB.batch()` with compensating rollbacks where writes occur.
  - `AbortSignal.timeout(15000)` via `fetchWithTimeout` on all external eBay API calls; only update `last_ebay_sync_at` on 100% success.
  - Monotonic race guards (`fetchRequestIdRef`) for async UI fetches, non-blocking UI alert banners (never `window.alert()`), and full responsive support including `< 640px` mobile modal fallbacks.

---

## 1. Current Multi-Channel Listing Creator Inventory

### 1.1 Frontend Components, Utilities & State
| File Path | Role | Key Responsibilities |
| :--- | :--- | :--- |
| `outpost/src/components/ListingCopyModal.jsx` (2,241 lines) | Primary Multi-Channel Listing Creator Modal | Hosts 5 platform tabs (`ebay`, `facebook`, `mercari`, `whatnot`, `reverb`), live form editor, Amazon ASIN/Smart Paste extractor, eBay Browse condition-report fetcher, Gemini AI details generator, HTML preview/code toggle, copy buttons, `Save Item` (`PUT /api/items/:id`), and 1-Click `Publish to eBay`. |
| `outpost/src/utils/listingCopyGenerator.js` (520 lines) | Channel Copy Orchestrator | Exports `generateEbayCopy`, `generateFacebookCopy`, `generateWhatnotCopy`, `generateMercariCopy`, `generateReverbCopy`, and re-exports `platformListingRules.js` + `ebayTemplate.js` helpers. |
| `outpost/src/utils/ebayTemplate.js` (670 lines) | eBay HTML Template & Sanitizer | Exports `generateEbayListingHtml`, `wrapEbayFullTemplate`, `stripInternalTrackingNotes`, `escapeHtml`, `sanitizeListingHtml`, `scrubCustomJerseyClaims`. Builds Schema.org `Product` wrapper, header banner (`i.ebayimg.com`), `ADD/END LISTING INFO HERE` delimiters, category SEO hook, clean white specifications card (Block 2), conditional authentication card (Block 3), custom jersey/collector disclosures (Block 4), and compact dark footer strip. |
| `outpost/src/utils/platformListingRules.js` (2,048 lines) | Multi-Platform Validation & Title Normalization | Enforces platform character limits (eBay 80 UTF-16 chars, FB 80-100 chars), `HARD_EMOJI_BLOCKLIST`, `BANNED_HYPE_WORDS`, `APPROVED_AUTHENTICATORS`, `BANNED_COA_ISSUERS`, `PROTECTED_JERSEY_BRANDS`, `PROTECTED_GUITAR_BRANDS`, `TEAM_MASCOT_MAP`, `buildPlatformTitle`, `buildFacebookRelistTitle`, `buildPlatformPayload`, and `validatePlatformPayload`. |
| `outpost/src/utils/listingReadiness.js` | Listing Readiness Scorer | Computes item readiness score/checklist displayed in `EditModalHeader.jsx`. |
| `outpost/src/utils/pricingMetrics.js` & `src/utils/feeEngine.js` | Pricing & Fee Waterfall Engine | Computes `breakEvenFloor`, `minTargetMarginFloor`, `netProceeds`, `netProfit`, `marginPct`, `roiPct`. Currently used by `InventoryPricingTooltip` and `EditTabFinancials`, but **not** wired into `ListingCopyModal` for live profit/margin or eBay-vs-FB net-proceeds previews. |
| `outpost/src/utils/auctionApi.js` | Client API Wrapper | Exposes `fetchEbayItemDetail`, `fetchEbayComps`, `fetchEbayCatalog`, `fetchAmazonProduct`, `generateAiEbayDetails`, `generateAiPlatformListingApi`, `createEbayListingApi`, `updateItem`. |
| `outpost/src/components/InventoryHubView.jsx` | Parent Modal Host | Owns `copyModalItem` and `editModalItem` state; renders `<ListingCopyModal />` (line 541) and `<EditItemModal />` (line 551). |

### 1.2 Backend Worker Endpoints
| Endpoint | Handler File | Role |
| :--- | :--- | :--- |
| `POST /api/ebay/create-listing` | `outpost/functions/api/ebay/create-listing.js` | 1-Click Publish to eBay via Trading API (`AddFixedPriceItem` / `ReviseFixedPriceItem`), optional Gemini AI middle section, and D1 `ebay_listing_id` persistence. |
| `POST /api/ai/generate-ebay-details` | `outpost/functions/api/ai/generate-ebay-details.js` | Generates AI Condition & Key Details HTML cards via Gemini (`gemini-3.5-flash-lite` primary + fallbacks) with `stripInternalTrackingNotes` and zero em-dash enforcement. |
| `GET /api/ebay/active-listings` | `outpost/functions/api/ebay/active-listings.js` | Pulls active store listings (D1 `ebay_active_listings` / Trading API). |
| `GET /api/ebay/item/:itemId` | `landing/src/gateway/ebayItem.js` (Gateway) | Proxies eBay Browse API item detail lookup using Client Credentials token cached in `GATEWAY_KV`. |
| `POST /api/ebay/comps` | `landing/src/gateway/ebay.js` (Gateway) | Fetches sold/active comparable sales via eBay Marketplace Insights + Browse fallback. |
| `GET /api/ebay/catalog` | `landing/src/gateway/ebayCatalog.js` (Gateway) | Queries eBay Commerce Catalog product summaries. |

### 1.3 Data Flow: Auto-Populated vs. Manual Fields
When `ListingCopyModal` opens (`useEffect([item, isOpen])`, lines 113-209):
- **Auto-populated from `item` and `item.attributes` JSON**: `title` (`item_name`), `brand`, `productType` (`category`), `subtitle` (`model`), `condition` (`item_condition`), `conditionHeader`, `conditionSubheader` (`condition_notes`), `features`, `specs` (with fallback synthesis from `framing_status`, `dimensions`, `color`, `ink_color`, `signed_surface`, `jersey_style`, `card_year`, `upc`, etc.), `compatibility`, `description` (scrubbed via `stripInternalTrackingNotes`), `includedInSale` (with `bundle_children` synthesis), `athlete`, `teamOrBand`, `sportOrGenre`, `authenticator`, `certNumber`, `inscription`, `size`, `isWearable`, `isCustomJersey`, `isPickguardSignedGuitar`, `targetNet`, `asinInput`, and `aiGeneratedMiddleSection`.
- **Manual / Hardcoded Defaults**: `shippingPolicy` (hardcoded bubble mailer/box string), `returnPolicy` (hardcoded 30-day returns string), Facebook pickup area/payment terms (hardcoded defaults inside `generateFacebookCopy`), eBay Category ID (not exposed in the modal UI), eBay Item Specifics overrides, and live eBay listing sync state.

---

## 2. Entry-Point & Navigation Gap Audit

### 2.1 Root Cause of the Item Detail Launch Bug
`EditModalFooter.jsx` (lines 26-36) already renders a `Listing Copy` button wired to `onOpenCopyModal`, and `InventoryHubView.jsx` (line 558) passes `onOpenCopyModal={() => setCopyModalItem(editModalItem)}` to `EditItemModal`. However, **three architectural defects** make it effectively broken or invisible from inside an item:

1. **Modal Stacking / Z-Index Occlusion (Critical Bug)**:
   - In `InventoryHubView.jsx`, `<ListingCopyModal />` is mounted at **line 541** and `<EditItemModal />` is mounted at **line 551**.
   - Both modals use the exact same stacking class: `fixed inset-0 z-50` (`ListingCopyModal.jsx:755` and `EditItemModal.jsx:1121`).
   - Clicking `Listing Copy` inside `EditItemModal` sets `copyModalItem` **without closing `EditItemModal`**. Because `EditItemModal` appears later in the DOM with the same `z-50`, it paints completely on top of `ListingCopyModal`. The user clicks the button and sees nothing happen.
2. **Stale State Handoff (Data Loss Risk)**:
   - `InventoryHubView.jsx:558` passes `editModalItem` (the snapshot from when the modal opened) rather than the live `form` state inside `EditItemModal`. Any unsaved edits (title, price, condition, authenticator, cert number, dimensions, notes) made in `EditItemModal` are silently dropped when opening the Listing Creator.
3. **Discoverability & Mobile `< 640px` Ergonomics**:
   - `EditModalHeader.jsx` has no quick-launch action for the Listing Creator; the trigger is buried in `EditModalFooter.jsx` alongside `Cancel` and `Save Changes`, where it wraps awkwardly on `< 640px` viewports.
   - `ListingCopyModal` is also missing a "Return to Item Details" breadcrumb when launched from inside `EditItemModal`, forcing the user to re-open the item from the grid if they want to adjust financials or comps.

### 2.2 Proposed Entry-Point & State-Handoff Design
- **Header + Footer Entry Points in `EditItemModal`**:
  - Add a compact, high-contrast `Create Listing` action button in `EditModalHeader.jsx` (amber pill on desktop, icon+short label on `< 640px` mobile) next to the close button, and keep the `EditModalFooter.jsx` trigger synchronized.
- **Explicit Modal Stacking & Return Flow**:
  - Mount `<ListingCopyModal />` *after* `<EditItemModal />` in `InventoryHubView.jsx` AND elevate `ListingCopyModal` to `z-[60]` (or transition cleanly via a `returnToEditItem` state flag so closing `ListingCopyModal` restores `EditItemModal` on the exact tab the user left).
- **Live Form Draft Handoff**:
  - Change `onOpenCopyModal` signature to `onOpenCopyModal(mergedDraftItem)`. Inside `EditItemModal`, merge `{ ...item, ...form, attributes: mergedAttributes }` before invoking `onOpenCopyModal`.
  - If `isDirty` is true when launching, show a non-blocking banner inside `ListingCopyModal` ("Loaded with unsaved edits from Item Detail - click Save Item to persist to D1") and propagate `onItemUpdated` back into `EditItemModal`'s `form` state so both modals stay 100% synchronized.

---

## 3. eBay API Integration & Smart Enrichment Audit

### 3.1 Current eBay OAuth Scope Matrix (Read-Only Reference: `landing/src/gateway/ebayOAuth.js`)
| Scope | Status Today | APIs Enabled |
| :--- | :--- | :--- |
| `https://api.ebay.com/oauth/api_scope` | **Granted** (User ACG + Client Credentials in `GATEWAY_KV`) | Browse API (`buy/browse/v1`), Taxonomy API (`commerce/taxonomy/v1`), Catalog API (`commerce/catalog/v1`), Trading API (`GetItem`, `AddFixedPriceItem`, `ReviseFixedPriceItem`). |
| `https://api.ebay.com/oauth/api_scope/sell.inventory.readonly` | **Granted** | Read-only Sell Inventory API (`GET /sell/inventory/v1/inventory_item`, `GET /sell/inventory/v1/offer`). |
| `https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly` | **Granted** | Order & shipping fulfillment reads. |
| `https://api.ebay.com/oauth/api_scope/sell.finances` | **Granted** | Transaction, payout, and fee reconciliation reads. |
| `https://api.ebay.com/oauth/api_scope/sell.marketing.readonly` | **Granted** | Promoted Listings ad campaign / ad rate reads. |
| `https://api.ebay.com/oauth/api_scope/sell.analytics.readonly` | **Granted** | Traffic reports (`traffic_report`, 100 calls/day quota). |
| `https://api.ebay.com/oauth/api_scope/sell.account.readonly` | **Granted** | Fulfillment, return, and payment business policies (`GET /sell/account/v1/*_policy`). |
| `https://api.ebay.com/oauth/api_scope/sell.inventory` (write) | **NOT Granted** | Required only if migrating publish/revise from Trading API to modern Sell Inventory API (`PUT inventory_item`, `POST offer`). **Not required** for Phase 1-3 read/enrichment upgrades. |

### 3.2 Gaps in Current Listing Creator eBay Integration
1. **Broken Live Listing Pull (`handleAutoGenerateCondition`, `ListingCopyModal.jsx:356-415`)**:
   - Currently searches `asinInput`, `item.notes`, and `item.invoice_ref` for a 12-digit number, **completely ignoring `item.ebay_listing_id`**!
   - Even when it succeeds via `fetchEbayItemDetail`, it **only** populates `conditionHeader`, `conditionSubheader`, and appends a text block to `description`. It ignores live eBay `title`, `price`, `categoryId`, `categoryPath`, `localizedAspects` (Item Specifics), `image`/`additionalImages`, and `shippingOptions`.
   - No monotonic `fetchRequestIdRef` race guard on `handleAutoGenerateCondition` or `handleFetchAmazon`.
2. **Zero eBay Taxonomy / Item Specifics Intelligence**:
   - No integration with eBay Commerce Taxonomy API (`get_category_suggestions` or `get_item_aspects_for_category`). Users must guess eBay categories and required Item Specifics manually, and `create-listing.js` relies on static heuristics.
3. **Hardcoded Shipping & Return Policies**:
   - `sell.account.readonly` is **already granted**, yet `ListingCopyModal` hardcodes generic shipping/return strings instead of pulling the seller's real eBay business policies (handling time, return window, shipping service).
4. **Disconnected Pricing, Comps & Profit Preview**:
   - `ListingCopyModal` has a raw `targetNet` input, but does **not** surface Outpost's `landed_cost`, `breakEvenFloor`, `minTargetMarginFloor`, or live eBay comps (`POST /api/ebay/comps` on Landing Gateway) inside the creator.

### 3.3 Proposed Smart Enrichment Architecture
1. **Live eBay Listing Pull ("Pull Live eBay Listing")**:
   - Prioritize `item.ebay_listing_id` first (falling back to regex scan of `notes`/`invoice_ref` or manual 12-digit input).
   - Call existing Landing Gateway `GET /api/ebay/item/:itemId` (Browse API, `api_scope` already granted) or Outpost `GET /api/ebay/item-snapshot?listing_id=...` (Trading `GetItem` for seller-private fields like SKU/watchCount/quantity) with `fetchWithTimeout(..., 15000)` and a `fetchRequestIdRef` race guard.
   - Surface a diff preview ("Apply Live eBay Fields") allowing 1-click import of live `title`, `price`, `categoryId`, `condition`, `localizedAspects` (mapped into `specs`), and `images` without clobbering unsaved local edits unexpectedly.
2. **Smart Category & Required Item Specifics (Taxonomy API)**:
   - Add a lightweight Outpost Worker endpoint `GET /api/ebay/taxonomy/suggest?q=...` and `GET /api/ebay/taxonomy/aspects?category_id=...` (using existing Client Credentials `api_scope` token; zero new OAuth scopes needed).
   - Auto-suggest top 3 eBay leaf categories from Outpost item title/subtype/brand, fetch required vs. recommended Item Specifics (`aspectConstraint.aspectRequired`), and pre-map Outpost fields (`athlete_person` -> `Player`, `authenticator` -> `Autograph Authentication`, `cert_number` -> `Authentication Number`, `team_or_band` -> `Team`, `brand` -> `Brand`, `size` -> `Size`).
3. **Market Comps & Live Profit/Margin Bar**:
   - Wire `src/utils/pricingMetrics.js` (`getItemFloorMetrics`) directly into a sticky pricing strip in `ListingCopyModal`: shows Landed Cost (COGS), Break-Even Floor, eBay Net Profit/Margin at current list price, and a 1-click "Check Live Comps" drawer calling existing `fetchEbayComps`.
4. **Caching & Rate-Limit Resilience**:
   - Cache Taxonomy category suggestions (TTL 24h) and category aspects (TTL 7 days) in Cloudflare `RATE_LIMIT_KV` (already bound in `outpost/wrangler.jsonc`) or a dedicated `ebay_taxonomy_cache` D1 table to avoid redundant upstream calls.
   - Enforce `fetchWithTimeout` (`AbortSignal.timeout(15000)`) on all new handlers; handle HTTP 429 cleanly with non-blocking UI alerts; never mutate `last_ebay_sync_at` on partial or failed enrichment calls.

---

## 4. Templates & Conversion Engine Redesign (eBay + Facebook Marketplace)

### 4.1 Audit of Current Templates & Conversion Weaknesses
- **eBay Title Builder (`listingCopyGenerator.js` + `platformListingRules.js`)**:
  - `platformListingRules.js` has strong compliance rules (no emojis, no hype words, no protected brand claims on custom jerseys), but `ListingCopyModal` lacks an interactive **80-character SEO Title Builder** with live token chips, keyword-order presets, and instant character-budget feedback as the user edits.
- **eBay HTML Description (`ebayTemplate.js`)**:
  - **Strengths**: Already migrated to clean white specs card (Block 2), Schema.org `Product` microdata, `sanitizeListingHtml` (active-content compliant, zero JS/scripts), and `stripInternalTrackingNotes`.
  - **Weaknesses**:
    1. External image dependency on a single hardcoded `i.ebayimg.com` banner URL (`fe4AAeSwSO1q8G1~`) with no fallback text header if eBay prunes the hosted image.
    2. Footer uses a 2-column `<table>` with `white-space: nowrap` CTA button that can squeeze or cause horizontal overflow on narrow `< 375px` eBay mobile app webviews.
    3. `generateEbayListingHtml` omits clickable/clear COA verification instructions (e.g., "Verify Cert #XXXX on JSA/PSA/Beckett") when `verificationUrl` is null, and lacks a structured **Condition Highlights** callout separate from generic boilerplate.
    4. `ListingCopyModal` renders a monolithic 2,241-line component mixing form state, AI orchestration, and preview rendering, making mobile `< 640px` tab switching and copy actions cramped.
- **Facebook Marketplace Copy (`generateFacebookCopy` in `listingCopyGenerator.js` & `platformListingRules.js`)**:
  - **Weaknesses**:
    1. **Weak Above-the-Fold Hook**: The first 3 lines repeat the raw title, price (already shown in FB's native price field), and generic `Condition:` label, wasting the ~120-character preview before Facebook's `"See more"` fold.
    2. **No Fee-Adjusted Local Pricing Suggestion**: Uses the same eBay asking price instead of calculating a **Local Cash / Pickup Target** (e.g., discounting ~10-13% vs. eBay list price while netting the seller *more* after avoiding eBay Final Value + Promoted Ad fees).
    3. **No Searchable Keyword Tags Block**: Missing a clean, comma-separated tag line (up to 20 FB Marketplace tags) derived from player/team/brand/category/authenticator.
    4. **Manual Copy Friction**: Lacks dedicated individual 1-click copy buttons for **Title**, **Suggested Local Price**, **Description**, and **Tags** with a non-blocking confirmation toast/banner.

### 4.2 Upgraded eBay Listing Engine Design
1. **Interactive 80-Character SEO Title Builder**:
   - Live UTF-16 character counter (`XX / 80` with emerald/amber/rose thresholds) and real-time noise-word / banned-hype-word / protected-brand linter badges.
   - Item-type-aware keyword ordering presets (front-loading high-intent buyer terms):
     - *Memorabilia*: `[Player/Artist] Signed [Item] [Team/Band] [Authenticator] COA [Key Modifier/Size]`
     - *Retail / Electronics / Tools*: `[Brand] [Model] [Product Type] [Key Spec/Color] [Condition]`
   - One-click variation presets (`Balanced SEO`, `Collector / COA Focus`, `Short Mobile-First`) that populate the editable title input without overwriting `item_name` unless saved.
2. **Mobile-First, Active-Content-Compliant eBay HTML Template v2**:
   - Strictly inline CSS, zero `<script>`, zero `<style>`, zero external non-eBay links, light/dark-safe contrast (`#ffffff` card surfaces with `#111111` ink and `#b37a16` amber accents that remain readable even if eBay mobile app applies dark-mode inversion).
   - Responsive single-column stacking for the footer strip (replace rigid 2-column `nowrap` table with wrapping `inline-block` / stacked `div` blocks so `< 375px` mobile views never scroll horizontally).
   - Modular item-type sections:
     - **Above-the-Fold SEO Summary** (`<span property="description">`, <= 160 chars).
     - **Authenticity & COA Verification Callout** (conditional: highlights authenticator, cert #, and verification instructions).
     - **Condition Highlights & Specs** (scannable key-value rows + bullet highlights).
     - **Protective Packaging & Shipping Assurance** (category-aware packaging note + seller's real handling/return terms).
   - Live rendered preview (desktop/mobile width toggle) + 1-click `Copy Full HTML` and `Copy Insert Only` with non-blocking confirmation banner.

### 4.3 Upgraded Facebook Marketplace Listing Engine Design
1. **Plain-Text, Mobile-First Conversion Format (Zero HTML Tags)**:
   - **Above-the-Fold Hook (first 1-2 lines)**: High-intent value line immediately answering *what it is, why it's legit, and condition* (e.g., `Authentic hand-signed [Player] [Item] - [Authenticator] Certified (#[Cert]) | Clean display condition, ready for pickup or shipping.`).
   - **Scannable Specs Block**: Compact hyphen-prefixed lines (Brand/Player, Size/Dimensions, Condition, Authentication/COA, What's Included).
   - **Local vs. Shipped Framing**: Toggleable mode (`Local Pickup`, `Shipping Available`, or `Local + Shipping`) with customizable pickup area (persisted in user settings/localStorage preference, never hardcoded) and payment terms.
   - **Searchable Tags Block**: Auto-generated, de-duplicated 10-20 keyword tags (player, team, sport, brand, authenticator, item subtype) formatted for quick paste into FB Marketplace's Tags field.
2. **Fee-Adjusted Local Pricing Calculator**:
   - Side-by-side comparison inside the FB tab using `pricingMetrics.js`:
     - *eBay List Price* -> *Est. eBay Net Proceeds* (after FVF + Ad Fee + Shipping).
     - *Suggested FB Local Cash Price* (e.g., `eBay Net + 5%` or `eBay List - 10%`, floored above `landed_cost`) showing exact buyer savings AND extra seller net profit.
3. **Frictionless 1-Click Copy Workflow**:
   - Four distinct, mobile-friendly 1-click copy buttons: `Copy Title`, `Copy Price`, `Copy Description`, `Copy Tags`, plus `Copy All`, each triggering a non-blocking inline confirmation banner.

---

## 5. Phased Implementation Roadmap

### Phase 1: Entry Points, Modal Stacking & Item Detail Wiring (Low Risk, High Impact)
- **Scope**:
  - Fix modal stacking order in `outpost/src/components/InventoryHubView.jsx` (mount `<ListingCopyModal />` after `<EditItemModal />` and set `ListingCopyModal` to `z-[60]`).
  - Add `Create Listing` button to `outpost/src/components/edit/EditModalHeader.jsx` (desktop + `< 640px` mobile) and refine `EditModalFooter.jsx`.
  - Pass merged live `form` draft from `EditItemModal.jsx` into `onOpenCopyModal(draftItem)` and sync `onItemUpdated` back into `EditItemModal` so unsaved/just-saved edits flow seamlessly in both directions.
  - Add a "Back to Item Details" button in `ListingCopyModal` when launched from `EditItemModal`.
- **Verification**: Open any item in `EditItemModal`, edit title/condition/price without saving, click `Create Listing` (desktop and `< 640px` mobile), verify `ListingCopyModal` opens on top with the edited values, save or return, and confirm state consistency.

### Phase 2: Smart Title Builder, Upgraded Templates & FB Marketplace Engine (Pure Frontend)
- **Scope**:
  - Decompose `ListingCopyModal.jsx` into focused sub-components under `outpost/src/components/listing/` (e.g., `EbayTitleBuilder.jsx`, `FacebookListingPanel.jsx`, `ListingPricingBar.jsx`, `ListingPreviewPane.jsx`) to reduce maintenance risk and improve `< 640px` mobile ergonomics.
  - Add interactive 80-char eBay SEO Title Builder with live counter, compliance linter, and keyword-order presets.
  - Upgrade `outpost/src/utils/ebayTemplate.js` for `< 375px` responsive footer stacking, fallback header, and refined COA/Condition callouts (preserving `sanitizeListingHtml` and `stripInternalTrackingNotes`).
  - Upgrade `generateFacebookCopy` in `outpost/src/utils/listingCopyGenerator.js` with above-the-fold hook, local vs. shipped toggle, fee-adjusted local pricing via `pricingMetrics.js`, searchable tags, and 1-click per-field copy buttons with non-blocking confirmation banners.
- **Verification**: Unit tests in `outpost/tests/` for title length/ordering, HTML sanitization (zero scripts/em dashes), and FB fee-adjusted pricing; manual `< 640px` mobile and desktop preview checks.

### Phase 3: eBay API Live Pull, Taxonomy/Item Specifics & Pricing Assist (Backend + Frontend)
- **Scope**:
  - Upgrade `ListingCopyModal` live eBay pull to read `item.ebay_listing_id` first, add `fetchRequestIdRef` monotonic race guard, and offer a selective diff-apply panel for live eBay `title`, `price`, `condition`, `aspects`, and `images`.
  - Add Outpost Worker endpoints (with `fetchWithTimeout(..., 15000)` and `RATE_LIMIT_KV` caching):
    - `GET /api/ebay/taxonomy/suggest?q=...` (eBay Commerce Taxonomy `get_category_suggestions`, uses existing `api_scope`).
    - `GET /api/ebay/taxonomy/aspects?category_id=...` (eBay Commerce Taxonomy `get_item_aspects_for_category`, uses existing `api_scope`).
    - `GET /api/ebay/account-policies` (eBay Account API fulfillment/return policies, uses existing `sell.account.readonly`).
  - Wire existing Landing Gateway `fetchEbayComps` (`POST /api/ebay/comps`) into a collapsible "Live Comps & Margin" drawer inside `ListingCopyModal`.
- **Verification**: Worker unit tests for Taxonomy/Account handlers (including 15s timeout and 429 handling), KV cache hit/miss verification, and end-to-end live pull test on a linked eBay item.

### Phase 4: Polish, Mobile Verification & Optional Cross-Channel Sync
- **Scope**:
  - Optional: Persist per-channel listing drafts/status (e.g., `facebook` posted date/price) into existing `auction_item_platform_listings` table.
  - Optional: If migrating from Trading API (`AddFixedPriceItem`) to modern Sell Inventory API (`PUT /sell/inventory/v1/inventory_item`), plan OAuth scope upgrade (`sell.inventory` write) in Landing Hub.
  - Full mobile `< 640px` QA pass and documentation sync (`outpost/docs/03_features.md` and `outpost/docs/04_state.md`).

---

## 6. Review Flags: Schema, Gateway Contracts & OAuth Scopes

Before approving implementation, note the following explicit boundaries:

1. **D1 Schema Changes**:
   - **Phases 1-3 require ZERO D1 schema changes.** Taxonomy/aspect responses can be cached in the existing `RATE_LIMIT_KV` binding (`outpost/wrangler.jsonc`), and all item fields already exist on `auction_items` (including Migration 0014 columns).
   - **Phase 4 (Optional)**: Uses existing `auction_item_platform_listings` table (no new tables required).
2. **Landing Hub Gateway Contract Changes**:
   - **Phases 1-3 require ZERO changes to `landing/`.** Existing `/api/ebay/item/:itemId` and `/api/ebay/comps` contracts are consumed read-only, and new Taxonomy/Account reads can execute directly in the Outpost Worker using Outpost's own eBay token helper (`outpost/functions/api/ebay/tokenHelper.js`).
3. **eBay OAuth Scope Updates**:
   - **Phases 1-3 require ZERO new eBay OAuth scopes.** All planned reads (Browse, Taxonomy, Account policies, Analytics, Comps) are already covered by `api_scope`, `sell.account.readonly`, `sell.inventory.readonly`, and `sell.analytics.readonly`.
   - **Phase 4 (Optional)**: Only if replacing Trading API publish with modern Sell Inventory API write endpoints would `https://api.ebay.com/oauth/api_scope/sell.inventory` need to be added to `landing/src/gateway/ebayOAuth.js` (requiring users to re-authorize eBay OAuth).

---

## 7. Approved Technical Guardrails (Phases 2-3)

- **Guardrail #2 (Phase 2 - Template Delimiters, Compliance & Pricing Safety)**:
  - Splitting `ListingCopyModal.jsx` and upgrading `ebayTemplate.js` must preserve the `ADD/END LISTING INFO HERE` delimiters, `sanitizeListingHtml`, `scrubCustomJerseyClaims`, and all `platformListingRules.js` compliance blocklists.
  - Guard the Facebook fee-adjusted pricing helper against missing or zero `landed_cost` (prevent `NaN` or negative savings; fall back cleanly to eBay List minus 10% with a prompt to add cost basis).
- **Guardrail #3 (Phase 3 - eBay Token Type, Legacy IDs & Browse 404 Fallback)**:
  - Verify whether `outpost/functions/api/ebay/tokenHelper.js` supports Application (Client Credentials) tokens vs. User tokens for Commerce Taxonomy (`category_tree_id=0` / `EBAY_US`), and handle ended or draft listings cleanly by falling back to Trading `GetItem` whenever Browse API returns 404.
- **Guardrail #4 (Phase 3 - `RATE_LIMIT_KV` Key Hygiene & Subpath Isolation)**:
  - Prefix Taxonomy cache keys cleanly (e.g., `ebay_tax_suggest:v1:<normalized_query>` and `ebay_tax_aspects:v1:<categoryId>`), wrap all KV reads/writes in fail-open try/catch blocks, and route every new frontend fetch URL through Outpost's subpath-aware `auctionApi.js` helper (never raw root `/api/` leaks).
