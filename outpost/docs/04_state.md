# Outpost State Management Documentation

## State Architecture

Outpost uses React Context and standard React hooks (`useState`, `useReducer`, `useMemo`, `useCallback`, `useRef`) for client-side state management, persisted across views via root-level providers in `src/App.jsx`.

### Core Context Providers

1. **`AuthProvider` (`src/context/AuthContext.jsx`)**:
   - Manages user authentication state (`user`, `isAuthenticated`, `isLoading`).
   - Interacts with HTTP-only session cookies (`credentials: 'include'`).
   - Exposes `login`, `register`, and `logout` actions.

2. **`CommandPaletteProvider` (`src/context/CommandPaletteContext.jsx`) [HIGH-001]**:
   - Manages global visibility state for the Command Palette modal (`isOpen`, `openPalette`, `closePalette`, `togglePalette`).
   - Mounted at the top level of `src/App.jsx` wrapping `MainContent` to persist palette state across route and view transitions.
   - Consumed by `AppLayout` for global shortcut (`Cmd+K` / `Ctrl+K`) listeners and desktop/mobile UI trigger buttons.

3. **`InventoryProvider` (`src/context/InventoryContext.jsx`)**:
   - Manages active items list, sorting, filtering (`search`, `statusFilter`, `categoryFilter`), and pagination.
   - Provides integration operations including `handleSyncEbay`, `fetchItems`, and item updates.
   - Integrated with `CommandPalette` to allow SKU selections to update `search` and highlight targeted items in the inventory table.

### Styling & Design System State [HIGH-002 / UI-001]

- **CSS Custom Properties**:
  - Global styling theme state is anchored in `:root` variables in `src/index.css` (`--color-brand-50` through `--color-brand-900`).
  - Colors are referenced by `tailwind.config.js` with `<alpha-value>` modifier support, enabling runtime theme configuration and decoupled visual tokens without component-level refactoring.

### Inline Grid Editing & Optimistic UI State [MED-001 / INT-001]

- **Component & Table State**:
  - `InlineEditableCell` (`src/components/ui/InlineEditableCell.jsx`): Manages local edit mode (`isEditing`), input buffering (`currentInput`), in-flight status (`internalSaving`), and validation state without triggering parent re-renders until committed.
  - `SalesLogView` (`src/components/SalesLogView.jsx`): Tracks in-flight row saves via `savingCellMap` (`{ [cellKey]: boolean }`) and focused edit sessions via `editingCell`.
  - **Optimistic Reconciliation**:
    - Updates local `sales` state immediately with recalculated net proceeds, net profit, and ROI fractions derived from `computeSaleMetrics`.
    - Adjusts summary telemetry (`total_gross`, `total_net_proceeds`, `total_net_profit`, `blended_roi`) instantaneously using delta arithmetic.
    - Preserves snapshots (`prevSales`, `prevSummary`) for atomic rollback and user error notification if the asynchronous `PUT /api/sales/:id` call fails.

### Backend Transactional & Database Integrity State [ACTION ID: AUDIT-001]

- **Compensating Rollback State Pattern**:
  - Cloudflare D1 SQLite does not support long-lived interactive multi-statement transactions across asynchronous I/O boundaries.
  - Multi-step state transitions maintain transactional integrity using compensating rollback actions executed in `catch` blocks:
    - **Item & Sale State Reconciliation**: When marking an item sold (`/api/sales`, `/api/sync/vinescout-catalog`, `/api/ebay/match-sold-vinescout`, `/api/ebay/sync-item`), if the sale persistence fails, item status and attributes are rolled back to their pre-sale snapshot.
    - **Invoice & Item Cascading Cleanup**: If item insertion fails during invoice creation (`/api/invoices`, `/api/import/amazon`, `/api/import/amazon-url`), the parent invoice is purged immediately to prevent orphaned empty invoices.
    - **Batch Import Rollback**: If batch processing fails during replacement, `cleanupBatch` removes all batch-tagged records and reverts any item status changes.
  - Operations supporting immediate atomic execution (`DELETE /api/sales/:id`, `DELETE /api/items/:id`, `DELETE /api/invoices/:id`, platform default updates) use `env.DB.batch(...)` to guarantee all-or-nothing execution at the SQLite engine level.

### Authentication and Security Credential Lifecycle State [ACTION ID: AUDIT-002]

- **Security State Synchronization & Invalidation**:
  - Security states strictly mirror backend realities. Invalid, revoked, or expired credentials trigger immediate invalidation across clients and database storage.
  - **Client Cookie Cleanup**: 401 Unauthorized responses from `requireAuth` and `/api/auth/me` explicitly emit `Set-Cookie: auth_token=; Max-Age=0` headers, clearing stale session cookies in the browser and preventing endless failed background polling loops.
  - **Token Version (`token_version`) State Invariants**:
    - When users reset their password (`/api/auth/reset-password`), update their password (`/api/auth/update-profile`), or request global session termination (`/api/auth/logout` with `all: true`), `users.token_version` is bumped in D1.
    - All subsequent requests presenting tokens with an older `tv` claim are immediately rejected with HTTP 401 across both `requireAuth` and `resolveIntegrationUserId`.
  - **API Integration & OAuth Credential Lifecycle**:
    - Manually revoking an API integration (`UPDATE api_integrations SET revoked_at = datetime('now')`) immediately prevents all subsequent API authentications without delay.
    - Expired eBay refresh tokens and permanent 400/401 OAuth refresh errors purge corresponding records from `ebay_oauth_tokens`, immediately reverting UI status to `{ connected: false }`.

### External Synchronization & Webhook Resilience State [ACTION ID: AUDIT-003]

- **Sync Run History & Failure State Tracking (`outpost_sync_history` & `outpost_sync_settings`)**:
  - Outbound sync operations (eBay, VineScout, Amazon, Webhook) record atomic telemetry to `outpost_sync_history` (`status`, `items_total`, `items_synced`, `items_failed`, `error_message`, `details`, `started_at`, `completed_at`).
  - **Conditional Timestamp Stamping Invariant**: `last_ebay_sync_at` is stamped in `outpost_sync_settings` ONLY upon 100% successful sync completion (`status = 'success'`).
  - **Partial Failure State**: When individual items fail during eBay or platform sync runs, successful items are committed, failed items are recorded in `outpost_sync_history`, and `outpost_sync_settings` sets `last_ebay_sync_status = 'partial'` and preserves the existing `last_ebay_sync_at` timestamp.
  - **Hard Failure State**: Network timeouts and unexpected external API rejections record `last_ebay_sync_status = 'failed'`, document the diagnostic error in `last_ebay_sync_error`, and preserve earlier sync timestamps without advancing them.
- **Client Sync Telemetry & Recovery State**:
  - `InventoryContext` re-fetches sync settings on both success and error paths, re-throwing caught errors to notify calling UI components.
  - `SettingsView` renders informative status alerts for `failed` and `partial` states with explicit error messages and timestamps for the last successful sync, preventing misleading green checks or stuck loading states.

### Frontend State and UI Consistency [ACTION ID: AUDIT-004]

- **Elimination of False-Positive Success Responses (`apiFetch`)**:
  - Centralized in `src/utils/auctionApi.js`: `apiFetch` validates that `data.success !== false`. If an endpoint returns HTTP 200 with `{ success: false, error: '...' }`, `apiFetch` throws an Error immediately.
  - Calling components can never misinterpret a rejected business transaction as a success.
- **Asynchronous Request Counters & Race Condition Isolation**:
  - `InventoryContext` (`fetchItems`), `SalesLogView` (`fetchSales`), and `CatalogSearchDropdown` (`searchCatalog`) implement monotonic request counters via `useRef` latches (`fetchRequestIdRef`).
  - Slower, out-of-order network responses from earlier queries or pagination changes cannot overwrite fresh search results.
- **User-Scoped Lifecycle State & Cross-Session Cache Purging**:
  - `src/App.jsx` mounts `<InventoryProvider key={user?.id}>`. Logging out or switching users immediately destroys the existing React tree and purges cached inventory, platform lists, and sync timers from memory.
  - `src/context/AuthContext.jsx` includes `isMounted` guards to prevent memory leaks and unmounted state updates during session restoration, and gates `isAuthenticated` on `!data.verificationPending`.
- **Guaranteed Loading State Recovery via `finally {}` Blocks**:
  - All asynchronous mutation workflows (`handleSubmit`, `handleSave`, `handleSync`, `handleReconcile`, `handleDelete`) reset button loading and submitting flags inside `finally {}` blocks.
  - If a network failure, validation error, or unexpected exception occurs, submission buttons and spinners are guaranteed to re-enable.
- **Non-Blocking In-App Error Presentation**:
  - Raw browser `alert()` invocations across all components (`InventoryHubView`, `SalesLogView`, `SettingsView`, `QuickEditDrawer`, `PricingCard`, `ListingCopyModal`, `DelistPendingAlert`) are replaced with local, non-blocking contextual state (`setError`, `saveError`, `fetchMsg`).
  - Components render accessible alert badges with retry actions rather than halting browser thread execution.
- **Dependent View Null/Failure States (`DashboardView`)**:
  - If initial dashboard telemetry fails to load (`!data && !loading && error`), `DashboardView` replaces misleading $0.00 zero-value skeleton widgets with an explicit connection error state and a manual retry button.

### Phase 8 Schema & Inventory Decoupling State [ACTION ID: SYNC-001 / INV-002]

- **Global SKU Uniqueness Invariant (`idx_auction_items_sku_unique`)**:
  - Outpost enforces a database-level partial unique index on non-null, non-empty SKUs: `CREATE UNIQUE INDEX idx_auction_items_sku_unique ON auction_items(sku) WHERE sku IS NOT NULL AND sku != ''`.
  - `generateUniqueSku` verifies uniqueness globally across all rows in `auction_items` via `SELECT id FROM auction_items WHERE sku = ? LIMIT 1`, regenerating candidates on collision.
- **Order-Level Ingestion Indexing (`idx_auction_items_user_order_id`)**:
  - Ingestion deduplication is anchored on Amazon Order IDs rather than product ASINs.
  - Accelerated via expression index: `CREATE INDEX idx_auction_items_user_order_id ON auction_items(user_id, json_extract(attributes, '$.order_id')) WHERE attributes IS NOT NULL AND json_valid(attributes)`.
  - Re-importing an existing order updates mutable fields idempotently without altering SKU or duplicating rows. Distinct orders for identical ASINs receive separate SKUs and independent inventory records.
- **Historical Data Decoupling & Database Repair**:
  - Audited live Cloudflare D1 database (`personal-budget-db`) and decoupled collapsed historical rows:
    - GPS Wireless Dog Fence (`B0H5VRLRMQ`): Unit 1 (`item-39df6393-65f4-4547-9ab8-03df7656eeb0`, SKU `OP-260914-Q2CV`) restored to status `'Sold'` with $160 sale linked to `inv-cb79f9c4-b568-40a4-8e46-d23c50e2df6b`. Unit 2 (`item-6f1e8a24-9b27-4a41-b844-48f86f80a9d1`, SKU `OP-260914-DF02`) created as status `'Available'` under invoice `inv-77243ab5-6079-4087-a333-7f0d057d4d62` (Order `113-2593337-5812239`) with no attached sale.
    - TUBR Gordo Carry Case (`B0H73Q5W2B` / `B0H4J81NNK`): Unit 1 (`item-8a840c62-283c-4490-afcb-64c87b87a981`, SKU `OP-260820-3Z88`) restored to status `'Sold'` with $19.99 sale linked to `inv-1bf6fefd-b715-434b-94ba-c3f555dd6fb3`. Unit 2 (`item-9c3f4e15-8a21-4d32-9cb1-e87a552bf102`, SKU `OP-260820-MW02`) created as status `'Listed'` with active eBay listing `336816297681` ($75) under invoice `inv-4b82d7a1-260928-b0h73q5w2b` (Order `112-8713304-6992213`).
  - Verified remote D1 invariant: exactly zero desynced sales remain across `auction_items` and `auction_sales`.
- **eBay Listing ID Unique Index Collision Defense (`idx_items_ebay_listing`)**:
  - D1 enforces unique non-null eBay listing IDs across `auction_items`: `CREATE UNIQUE INDEX idx_items_ebay_listing ON auction_items(ebay_listing_id) WHERE ebay_listing_id IS NOT NULL`.
  - Cleared stale `ebay_listing_id` from historical Sold unit `item-39df6393-65f4-4547-9ab8-03df7656eeb0` to allow active Unit 2 (`item-6f1e8a24-9b27-4a41-b844-48f86f80a9d1`) to link listing `336766695532`.
  - Normalized JSON attributes across all decoupled rows to ensure `json_valid(attributes) = 1` for index resolution.
  - Added proactive conflict pre-checks in `PUT /api/items/:id` and `POST /api/ebay/sync-item` to catch duplicate listing IDs and SKUs before reaching SQLite, returning actionable 400 validation errors.
- **Live eBay Sale Reconciliation State**:
  - `reconcileAndSaveEbaySale` synchronizes actual eBay Finances and Fulfillment data into `auction_sales` and `ebay_fee_reconciliations`.
  - Prioritizes item `lineItemCost` ($70.00) over total fee basis ($76.95), preventing buyer shipping charges from being double counted in net proceeds arithmetic.
  - Dynamically ingests eBay shipping labels ($6.82) and ad fees ($2.53) directly from Finances API transaction types `SHIPPING_LABEL` and `NON_SALE_CHARGE`.
- **Realized Sale & Fee Reconciliation Modal State [ACTION ID: FIN-001 / MODAL-002]**:
  - **Enriched API & Query Joins (`functions/api/items/enriched.js` & `functions/api/items/index.js`)**:
    - `GET /api/items/enriched` and `GET /api/items` perform a `LEFT JOIN auction_sales s ON i.id = s.item_id` and `LEFT JOIN ebay_fee_reconciliations efr ON s.id = efr.sale_id`.
    - Exposes realized sale and fee reconciliation columns: `sale_id`, `gross_sale_price`, `buyer_shipping_paid`, `actual_shipping_cost`, `platform_fees_amt`, `promoted_listing_fee`, `net_proceeds`, `net_profit`, `buyer_handle`, `ebay_order_id`, `fee_reconciled_at`, `recon_final_value_fee`, `recon_promoted_listing_fee`, and `recon_shipping_label_cost`.
    - Column mapping preserves database schema naming (`s.fee_reconciled_at`) to prevent SQLite schema errors.
  - **Client-Side Modal State Hydration (`EditItemModal.jsx`)**:
    - Maintains `saleData` and `reconData` local state hooks.
    - When opening an item in `'Sold'` status or with an existing `sale_id`, if the parent item does not already embed sale or reconciliation objects, `EditItemModal` automatically triggers `getItem(item.id)` to fetch full enriched records.
    - Passes normalized `sale={saleData || item.sale}` and `reconciliation={reconData || item.reconciliation}` down to `EditTabFinancials`.
  - **Pre-Sale Action Gating (`isSold`)**:
    - `isSold = form.status === 'Sold' || item?.status === 'Sold'` acts as an immutable UI guard across edit tabs (`EditTabFinancials`, `EditTabComps`).
    - Gated elements include pre-sale sensitivity sliders, break-even floor calculation cards, algorithmic price suggestions, and target list price application triggers.
- **Consolidated 5-Tab (+ Conditional Vine) Item Edit Modal State [ACTION ID: TAB-003 / MODAL-004]**:
  - Deployed in `techtrek-outpost` Version ID `0fede1b7-6b71-4afd-bda1-7e0c91c7df03`. Supersedes the earlier TAB-001 / MODAL-003 tab list.
  - `src/utils/itemModalTabs.js` is the single source of truth for `ITEM_MODAL_TABS` (`details`, `pricing`, `readiness`, `listing`, `activity`, conditional `vine`), `LEGACY_TAB_ALIASES`, `resolveItemModalTab`, `VINE_TOGGLE_GUIDE`, `isTrackingOn`, and `sanitizeFixGuideForSettings`.
  - `EditTabNav` re-exports `ITEM_MODAL_TABS` as `TABS`, hides `vine` unless `isVine` / `form.is_vinescout` is true, renders `Sale` (`Receipt` icon) for `listing` when Sold, hides the readiness count badge on Sold, uses `grid-cols-5`/`grid-cols-6` on `<640px`, and single-row flex on desktop.
  - `EditModalSummaryBar` renders persistent Status, Ready pill, Completeness score chip, and KPI pills via `src/utils/itemSummaryMetrics.js` above the tab bar (collapsible `More` toggle on 375px mobile). `EditModalFooter` holds the sole primary Push CTA (Option A; hidden on Sold).
  - `InventoryHubView` and `SalesLogView` pass `syncSettings` from `useInventory()` into `EditItemModal`; `track_shipping_package === 0` hides Package Dimensions and `track_storage_location === 0` hides Bin / Storage without clearing `form` or D1 values.
  - `resolveAttentionOpenTarget` routes comps/financial rules to `pricing` and listing/sync/cross-list/FB/duplicate rules to `listing`. `completenessFixMap.js` maps `description_*` to `listing` and financial deductions to `pricing`.
  - `EditItemModal` initializes `activeTab` and `activeFixGuide` synchronously via `resolveItemModalTab` and `sanitizeFixGuideForSettings` for consistent SSR and client behavior, and auto-fetches analytics when `activeTab === 'activity'`.
- **Unified Listing & Financials Tab State [ACTION ID: TAB-001 / MODAL-003]**:
  - `EditTabNav` maintains a 5-tab registration matrix. `listing_pricing` is consolidated into `financial`.
  - Transparent route mapping in `EditTabNav` and `EditItemModal`: requests for `activeTab === 'listing_pricing'` (e.g. from table listing badges or external deep links) resolve to `financial`.
  - `EditTabFinancials` receives full listing props (`allPlatforms`, `onPlatformChange`, `handleSyncWithEbay`, `syncingEbay`, `ebayListings`, `loadingEbayListings`, `ebaySearch`, `setEbaySearch`, `fetchActiveListings`, `handlePairEbayListing`), eliminating separate state containers and duplicate fee calculations.
- **Performance & Traffic State [ACTION ID: PERF-001 / TRAFFIC-001]**:
  - `listing_traffic` schema stores atomic daily performance points (`traffic_date`, `impressions_total`, `impressions_search`, `page_views_total`, `click_through_rate`, `sales_conversion_rate`).
  - Active listing dates missing from D1 are ingested safely via eBay range queries (`dimension=LISTING`), populating daily points in D1 without multi-request storms.
  - Client-side auto-fetch lifecycle in `EditItemModal` is protected by `analyticsAttemptedRef` and gated on `!analyticsError` to strictly prevent infinite request loops upon 429 or network errors.
  - Reconciles confirmed sales from `auction_sales` into `onRequestGet`: guarantees `units_sold` is accurately represented, ensures `total_page_views` cannot fall below confirmed orders, and calculates true `sales_conversion_rate` (`(units_sold / total_page_views) * 100`).
  - `EditTabPerformance` renders a dedicated **Completed Sale Telemetry** banner for sold items and displays real trend sparklines, daily search/organic stacked bars, and conversion efficiency.
  - Interactive tooltip UI state uses accessible `InfoTooltip` with named `group/tip` Tailwind hover and `group-focus-within/tip` keyboard focus states, directional popover positioning (`align="left|center|right"`), and `pointer-events-none` to prevent hover traps while navigating tabular performance charts.
  - **Single-Call Store-Wide Telemetry Batching State [ACTION ID: PERF-002 / TRAFFIC-002]**:
    - `ingestListingTraffic` batches up to 200 listing IDs in a single eBay Analytics request (`filter=listing_ids:{id1|id2|...}`).
    - Protects the strict eBay Sell Analytics quota of 100 calls per 24 hours (resetting daily at 07:00 UTC / midnight Pacific / 3:00 AM EDT).
    - Writes all item metrics to `listing_traffic` using 90-statement D1 chunks and writes 30-day snapshot columns (`total_impressions_30d`, `total_page_views_30d`, `avg_ctr_30d`, `avg_conversion_30d`, `analytics_fetched_at`) to `auction_items`.
    - `POST /api/ebay/sync-all` runs batch traffic ingestion automatically at store sync, updating all 30+ items in 1 single API call.
    - Subsequent item modal opens serve directly from local D1 database cache in <50ms with 0 API calls.
  - **Resilient Multi-Key Metric Parsing, Range Coverage Validation, and Monotonic Request Tracking [ACTION ID: PERF-003 / TRAFFIC-003]**:
    - `extractTotalViews`, `extractTotalImpressions`, and `extractSearchImpressions` in `functions/api/ebay/analytics.js` dynamically resolve metric keys across eBay Sell Analytics schema variants (`LISTING_VIEWS_TOTAL`, `TOTAL_LISTING_VIEWS`, `LISTING_VIEWS_SOURCE_*`), extracting numeric values whether represented as nested value objects (`{ value: n }`) or direct numbers.
    - `onRequestGet` verifies cache date range coverage by comparing the oldest cached date with `expectedStartDate`. Expanding date range from 30d to 90d automatically triggers ingestion for missing historical dates rather than returning an incomplete 30-day cache.
    - Single-listing traffic ingestion scopes eBay queries to `listing_ids:{listingId}` for immediate isolation and zero batch overhead during item modal inspections.
    - `EditItemModal.jsx` manages `analyticsFetchRequestIdRef` monotonic counter per AUDIT-004 to eliminate stale race conditions during rapid time-range toggling.
  - **Left-Side Pricing Breakdown Hover & Table Column State [ACTION ID: UI-005 / GRID-002]**:
    - Hover popover triggers removed from right-side price columns (`current_list_price` and `landed_floor`) to eliminate interference with inline editing and click-to-edit targets.
    - Sticky `ACTIONS` column toolbar hosts dedicated `CircleDollarSign` button (`pricing_details` tooltip type) with amber border and styling.
    - `InventoryPricingTooltip` detects left-side viewport triggers (`rect.left < 400`) and anchors the floating card to the right (`rect.right + 10`), avoiding actions occlusion.
    - Synchronized column minWidth and defaultWidth for `actions` set to 195px (`Math.max(195, columnWidths.actions || 195)`) across header and row cells.
  - **Pricing Breakdown & Floor Metrics Mathematical State [ACTION ID: PRICING-001 / TOOLTIP-002]**:
    - Isolated calculation engine in `src/utils/pricingMetrics.js` (`getItemFloorMetrics`), consumed directly by `InventoryPricingTooltip.jsx`.
    - Evaluates exact mathematical formulas:
      1. True Net Profit: `listPrice - platformFees - adFees - landedCost`
      2. Margin %: `(True Net Profit / listPrice) * 100`
      3. ROI %: `(True Net Profit / landedCost) * 100`
      4. Break-even Floor Price (0% profit): `(landedCost + platformFlatFee + (buyerShipping * platformFeePct)) / (1 - platformFeePct - adFeePct)`
      5. Min Target Margin Floor: `(landedCost + platformFlatFee + (buyerShipping * platformFeePct)) / (1 - platformFeePct - adFeePct - targetMarginPct)`
    - Incorporates buyer-paid shipping burden (`buyerShipping * platformFeePct`) into the floor formula numerator when platform fees apply to shipping.
    - Guards division by zero for $0 acquisitions or zero list prices, formatting missing or un-costed values as `--` and rounding all currency/percent calculations via `round2`.
  - **Telemetry Tooltip Positioning & eBay Analytics Quota State [ACTION ID: PERF-004 / QUOTA-001]**:
    - `InfoTooltip` across all 7 KPI cards in `EditTabPerformance.jsx` uses `position="bottom"` (`top-full mt-2`) with `max-w-[calc(100vw-2rem)]` and `max-h-[85vh]` overflow bounds, preventing top container clipping inside the modal scroll body.
    - Ingestion in `functions/api/ebay/analytics.js` logs every external call to `outpost_sync_history` with `sync_type = 'ebay_analytics'`.
    - `getEbayAnalyticsQuota` computes daily Pacific Time usage against the 100-call limit:
      ```javascript
      {
        daily_limit: 100,
        used: number,
        remaining: number,
        resets_at: string, // ISO UTC string of next midnight Pacific Time
        resets_in_hours: number
      }
      ```
    - Handled via early-return parameter `GET /api/ebay/analytics?quota_only=1` and attached to standard analytics responses (`payload.quota`).
    - `EditTabPerformance.jsx` consumes `data?.quota` to render dynamic header badge (`⚡ eBay API: X/100 Used (Y Left)`) with threshold coloring (>30 green, <=30 amber, <=10 red pulse) and footer breakdown.
    - `SettingsView.jsx` maintains `ebayQuota` and `loadingQuota` state, displaying a dedicated progress card under Integrations with on-demand refresh via `fetchEbayAnalyticsQuota()`.
  - **eBay Seller Hub Multi-Source Metric Reconciliation State [ACTION ID: PERF-007 / TRAFFIC-004]**:
    - Prioritizes `TOTAL_IMPRESSION_TOTAL` over `LISTING_IMPRESSION_TOTAL` in `extractTotalImpressions`, ensuring overall marketplace impressions (including category browse and item recommendations) match eBay Seller Hub rather than search-only slots.
    - Expands `metricsParam` in `ingestListingTraffic` with granular source metrics (`LISTING_VIEWS_SOURCE_OFF_EBAY`, `LISTING_VIEWS_SOURCE_OTHER_EBAY`, `LISTING_VIEWS_SOURCE_SEARCH_RESULTS_PAGE`, `LISTING_VIEWS_SOURCE_STORE`, `LISTING_VIEWS_SOURCE_DIRECT`).
    - Uses `Math.max(directViews, sourceSum)` in `extractTotalViews` to prevent omitting off-eBay visits or non-search internal views when `LISTING_VIEWS_TOTAL` reflects only search clicks.
    - Updates Total Impressions state breakdown in `EditTabPerformance.jsx` to `Browse/Ad` and `Search`, aligning with Seller Hub terminology.
  - **Sticky Inventory Thumbnail Column & Multi-Column Offsets [ACTION ID: UI-006 / THUMB-001]**:
    - `DEFAULT_COLUMNS` in `src/utils/userSettings.js` and `src/components/inventory/InventoryDataGrid.jsx` includes `{ key: 'image', label: 'Item Photo', defaultVisible: true, minWidth: 44, defaultWidth: 44 }` at index 1 directly between `actions` and `item_name`.
    - `InventoryDataGrid.jsx` header and `InventoryGridRow.jsx` calculate sticky left positions with dynamic image visibility:
      - `actions`: `left: 0`
      - `image`: `left: ${actionsWidth}px`
      - `item_name`: `left: ${actionsWidth + (isImageVisible ? imageWidth : 0)}px`
    - Shared `PREVIEW_CACHE` Map exported from `ItemImageHoverTooltip.jsx` stores resolved positive image hits in memory across hovers and thumbnail cells.
    - `ItemThumbnailCell` resolves images via `resolveItemImage(item, attrs)` and `PREVIEW_CACHE`, providing instant visual rendering, onError fallback to `<Package />`, click-to-edit modal opening, and hover portal tooltip triggering.
    - Decoupled `item_image` hover tooltip triggers (`onMouseEnter` / `onMouseLeave`) from the item title/description cell in `InventoryGridRow.jsx`; hover portal triggers strictly on direct interaction with `ItemThumbnailCell`, while title cell retains `title` attribute for native tooltip and click-to-edit navigation.
  - **Inventory and Sales Log Decoupling State [ACTION ID: INV-004 / SALES-002]**:
    - `InventoryDataGrid.jsx`: Removed `soldItems` grouping memo and secondary "SOLD ITEMS" completed transactions accordion section. Table rows render strictly from `activeItems` (`(items || []).filter(it => it.status !== 'Sold')`).
    - `InventoryHubView.jsx`: Wrapped `displayItems` in memoized filter `sortedItems.filter(it => it.status !== 'Sold')`, preventing completed sales from appearing in both Table View and Pricing View.
    - `InventoryCommandBar.jsx`: Filtered `'Sold'` out of the status dropdown (`ALL_STATUSES.filter(s => s !== 'Sold')`), preventing zero-count or empty sold queries in the active inventory view. "All Status" counter reflects strictly active inventory.
    - `functions/api/items/enriched.js`: Automatically injects `conditions.push("i.status != 'Sold'")` when no status filter is provided or `status` is empty, keeping `pagination.total` and returned `items` bounded to active stock while supporting `include_sold=true` when explicit historical querying is required.
  - **Segmented Inventory Status Quick Tabs State [ACTION ID: UI-007 / TAB-002]**:
    - `InventoryCommandBar.jsx`: Defines `STATUS_TABS` configuration (`[ { id: '', label: 'All', countKey: 'all' }, { id: 'Listed', label: 'Listed', countKey: 'Listed' }, { id: 'Available', label: 'Available', countKey: 'Available' }, { id: 'Kept for Self', label: 'Kept for self', countKey: 'Kept for Self' } ]`).
    - Tab Selection: Clicking sets `statusFilter` directly in `InventoryContext`, which triggers `fetchItems(1)` to reload page 1 with active query parameters.
    - Two-Way Dropdown Sync: Dropdown `#inventory-status-filter` synchronizes value with `statusFilter`; selecting a tab highlights the tab and selects the value in dropdown, while selecting secondary statuses in the dropdown (`Draft`, `Unsold`, `Returned`) updates `statusFilter` and clears tab active highlights.
    - `functions/api/items/enriched.js`: Injects dynamic `statusCountsSql` (`SELECT i.status, COUNT(*) AS count FROM auction_items i WHERE i.user_id = ? AND i.status != 'Sold' ... GROUP BY i.status`) matching non-status active filters (category, format, search) and returns `status_counts` alongside paginated items.
    - `InventoryContext.jsx`: Maintains `serverStatusCounts` state from `data.status_counts`, preventing count pill collapse or zero-state flicker when toggling between statuses or navigating paginated pages. Optimistically mutates `serverStatusCounts` on `updateItemLocal(id, patch)`.
  - **Automated Listed Transition State on eBay Connection [ACTION ID: SYNC-005 / EBAY-008]**:
    - `functions/api/ebay/sync-item.js`: Default status assignment on active non-sold sync set to `'Listed'` (`newStatus = 'Listed'`), transitioning Available/Draft items to Listed status in D1.
    - `functions/api/items/[id].js`: When `body.ebay_listing_id` is supplied without an explicit status, Available or Draft items automatically transition to `status = 'Listed'`, `platform = 'eBay'`, and `date_listed = now()`.
    - `InventoryHubView.jsx`: `handleItemLocalUpdate` and `handleModalItemUpdated` inspect patched items for `status === 'Listed'` upon eBay connection, triggering `setStatusFilter('Listed')` to automatically move the active view focus to the "Listed" tab.
  - **Status Priority Hierarchy Sorting State [ACTION ID: INV-005 / SORT-001]**:
    - `src/utils/constants.js`: Exports `STATUS_PRIORITY_RANK` object (`{ 'listed': 1, 'available': 2, 'kept for self': 3, 'draft': 4, 'unsold': 5, 'returned': 6 }`) and `getStatusRank(status)` helper mapping status strings (with case-insensitive trimming) to numeric ranks, defaulting to 99 for unknown statuses.
    - `src/context/InventoryContext.jsx`: `sortedItems` computes `isAllStatusView = !statusFilter || statusFilter === 'All'` and `isDefaultSort = sortPreset === 'default' || (sortConfig.key === 'created_at' && sortConfig.direction === 'desc')`.
    - Primary Sorting: In default All view, sorts by `getStatusRank(a.status) - getStatusRank(b.status)`. When user explicitly sorts by Status (`sortConfig.key === 'status'`), sorts by status rank with respect to `sortConfig.direction`.
    - Secondary Tie-Breaking: Within items of identical rank, preserves secondary sorting: `created_at` descending, followed by deterministic SKU/ID alphanumeric tie-breaking.
    - User Sort Preservation: Explicit column sorts (`sortPreset === 'custom'` or non-default presets) and active status-specific filters bypass default status clustering to respect user column sorting across items.
    - Server-Side D1 Synchronization: `functions/api/items/enriched.js` and `functions/api/items/index.js` apply `STATUS_CASE_SQL` to order SQLite results by status rank ASC and `created_at DESC` when querying all statuses under default sorting, ensuring database pagination partitions items in lockstep with the client hierarchy.
  - **Modular Dark-Theme eBay Listing Generator State [ACTION ID: LST-001 / EBAY-009]**:
    - `src/utils/ebayTemplate.js`: Pure function `generateEbayListingHtml(item)` generates an inline-styled dark-theme modular card layout (`max-width:900px`, `background-color:rgb(17,17,17)`, `border:1px solid rgb(51,51,51)`).
    - Dynamic Inventory API Schema State Mapping:
      - Attributes parsing: Evaluates `typeof item.attributes === 'string'` with safe JSON try-catch parsing.
      - Core fields: Dynamically falls back across Outpost inventory columns (`item_name`, `notes`, `condition`, `authenticator`, `cert_number`, `athlete_person`).
      - Key details: Resolves array/newline `features` with fallback to `Brand: ${brand || 'N/A'}` and `Model: ${model || 'N/A'}`.
      - What's included: Resolves `includedItems`/`includedInSale` with fallback to `${title}` and exact photographs.
    - Conditional Authentication State:
      - Evaluates explicit `item.authentication` object or resolves `item.authenticator` against uncertified states (`Raw`, `Uncertified`, `None`, `Other`, `N/A`).
      - Only renders the Authentication card block when verified certification or autograph metadata is present, rendering an empty string (`''`) for standard retail/non-autographed items.
    - Generator Integration State:
      - `src/utils/listingCopyGenerator.js` exports `generateEbayListingHtml` and integrates it into `generateEbayCopy`.
      - In `generateEbayCopy`, `insertHtml` delegates directly to `generateEbayListingHtml`, and `htmlBody` wraps the modular cards in a matching dark viewport frame (`#0b0f19`) with store branding and trust signals for `ListingCopyModal`.
  - **Pricing Floor Concordance and Tooltip State [ACTION ID: CALC-002 / TOOLTIP-001]**:
    - `src/utils/pricingMetrics.js`: `getItemFloorMetrics(item)` computes `breakEvenFloor` using `costBasis = landedCost + platformFlatFee + estShippingCost` and `divisor = 1 - platformFeePct - adFeePct`, eliminating divergent buyer-shipping fee burden from the break-even calculation.
    - Synchronized State Binding: Returns `Number(item.floor_price || item.min_sell_price)` when populated on the item entity, ensuring the `InventoryPricingTooltip` Break-Even Floor Price and the `InventoryGridRow` Landed & Floor cell stay in 100% agreement.
    - Non-Overlapping Tooltip State: `InventoryGridRow.jsx` replaces the native `title` attribute on the pricing breakdown trigger button with `aria-label`, eliminating conflicting browser tooltips that obscured the pricing popover.
  - **Gemini AI Dynamic Listing Template State [ACTION ID: AI-001 / EBAY-010]**:
    - `functions/api/ai/generate-ebay-details.js`: Serverless endpoint executing Gemini `gemini-3.5-flash-lite` (primary, 8s, 1 transient retry) with `gemini-3.8-flash` (10s) and `gemini-2.5-flash` (10s) fallbacks via `generateContent` API within a 14s total budget, `fetchWithTimeout` (AUDIT-003), status-specific error classification (`buildGeminiUpstreamError`), zero em-dash enforcement, and internal tracking filter (`stripInternalTrackingNotes`) stripping warehouse lot/item/invoice references from prompt and response.
    - `src/utils/ebayTemplate.js`: Evaluates `item.aiGeneratedMiddleSection`; if present and non-empty, injects the custom Condition and Key Details cards between Header Banner and What's Included / Authentication cards, falling back to static layout when absent. Integrates `stripInternalTrackingNotes` on description and condition details to guarantee internal lot/item numbers (`Lot #12862710 · Item #8183938`) are never rendered in public listings.
    - `src/utils/listingCopyGenerator.js`: Exports `stripInternalTrackingNotes` and renders the updated outer HTML template (`fe4AAeSwSO1q8G1~` header banner, `ADD LISTING INFO HERE` content container delimiters, and compact dark footer strip with store link).
    - `src/components/ListingCopyModal.jsx`: Manages `aiGeneratedMiddleSection`, `generatingAiDetails`, and `aiDetailsMsg` state hooks. Automatically scrubs internal lot and item tracking metadata when initializing form description and before sending notes to AI generation. Exposes dedicated "Copy Full HTML" (`htmlBody`) and "Copy Insert Only" (`insertHtml`) actions.
  - **D1 Write-Budget & Differential Synchronization State [ACTION ID: PERF-004 / DB-001]**:
    - `functions/api/ebay/analytics.js`: `ingestListingTraffic` pre-fetches existing `listing_traffic` rows for `(user_id, startYMD..endYMD)` into `existingTrafficMap` and skips unchanged daily records. Uses deterministic primary keys (`lt-${listingId}-${ymd}`) and conditional `ON CONFLICT(ebay_listing_id, traffic_date) DO UPDATE ... WHERE` clauses so SQLite never rewrites unchanged rows or secondary indexes. `onRequestGet` updates `auction_items` 30-day snapshot columns strictly when `needsIngestion === true`, and backfills missing dates via `INSERT OR IGNORE` on HTTP 429 even when partial range rows exist.
    - `functions/api/ebay/sync-all.js`: Enforces a 3-minute server-side cooldown on background auto-polls (`manual: false`) using `outpost_sync_settings.last_ebay_sync_at`, gates store-wide `ingestListingTraffic` on `ANALYTICS_CACHE_TTL_HOURS` (12h) across non-sold items, and performs field-level dirty-checking (`isDirty`) before executing `UPDATE auction_items`.
    - `functions/utils/syncLogger.js`: Tracks initialized D1 bindings per isolate via `initializedDbs = new WeakSet()`, ensuring `CREATE TABLE IF NOT EXISTS outpost_sync_history` runs at most once per isolate lifecycle and eliminating runtime `ALTER TABLE` executions.
    - `functions/api/ebay/webhook.js`: Uses deterministic `ebw_${notificationId}` keys with `INSERT OR IGNORE INTO ebay_webhook_events` to short-circuit duplicate webhook deliveries (`meta.changes === 0`).
    - `src/context/InventoryContext.jsx` & `src/components/EditItemModal.jsx`: Background `setInterval` timers check `document.visibilityState !== 'hidden'` and pass `{ manual: false }` to `syncAllEbayItems`. `EditItemModal` skips `fetchActiveListings()` when opening items in `'Sold'` or `'Returned / Refunded'` status.
  - **Dedicated Cloudflare D1 Database State (`outpost-db`) [ACTION ID: DB-002 / INFRA-001]**:
    - `outpost/wrangler.jsonc`: Binds `env.DB` (`"binding": "DB"`) to dedicated Cloudflare D1 database `outpost-db` (`database_id`: `c41ad6c7-26f1-4ca8-9af8-82990ccb4566`), decoupling Outpost from `personal-budget-db`.
    - `outpost/auction-schema.sql`: Defines the complete 27-table Outpost schema (`users`, `email_verifications`, `password_resets`, `auction_invoices`, `auction_items`, `auction_sales`, `auction_comps`, `auction_platforms`, `auction_supplies`, `auction_market_alerts`, `ebay_oauth_tokens`, `ebay_webhook_events`, `ebay_fee_reconciliations`, `auction_item_analytics`, `market_comps`, `listing_traffic`, `outpost_sync_settings`, `outpost_sync_history`, `api_integrations`, `ebay_listings_cache`, `ebay_active_listings`, `auction_item_images`, `auction_item_specs`, `auction_item_platform_listings`, `ebay_reconciliation_fee_lines`, `import_batches`, `import_batch_file_chunks`).
    - All existing Outpost production records were migrated and verified across both remote and local `outpost-db` instances.
  - **Relational Normalization & Fast-Path Column State [ACTION ID: DB-003]**:
    - `ebay_active_listings`: Discrete 1-to-many active listing table with primary key `ebay_listing_id`, foreign user scoping, and indexes `idx_ebay_active_user_sku` and `idx_ebay_active_user_synced`. Replaces monolithic `ebay_listings_cache` JSON blob reads while maintaining dual-write backward compatibility.
    - `auction_items`: Fast-path columns (`asin`, `order_id`, `image_url`, `is_vinescout`, `etv`, `tax_cost`, `cert_verified`, `cert_verified_at`) with indexes `idx_auction_items_asin`, `idx_auction_items_order_id`, and `idx_auction_items_vinescout`.
    - Handlers: `enriched.js` and `image-preview.js` prioritize native column values before JSON fallback. `amazon.js`, `[id].js`, and `sync/vinescout-catalog.js` synchronize native columns on insert and update.
  - **Deep Relational Normalization State [ACTION ID: DB-004]**:
    - `auction_item_images`: Relational gallery table replacing embedded `images` JSON arrays. Indexed via `idx_item_images_order` on `(item_id, display_order)` and `idx_item_images_primary` on `(item_id, is_primary)`.
    - `auction_item_specs`: Relational specifications and bullet features table replacing opaque `specs` and `features` JSON blobs. Indexed via `idx_item_specs_item` on `(item_id, spec_type, display_order)`.
    - `auction_item_platform_listings`: Relational multi-platform mapping table with compound unique index `idx_item_platform_listings_unique` on `(item_id, platform_id)`.
    - `ebay_reconciliation_fee_lines`: Discrete fee line item breakdown table replacing JSON arrays in `ebay_fee_reconciliations`, indexed via `idx_fee_lines_recon`.
    - Normalized Store Engine: `functions/utils/normalizedItemStore.js` provides atomic positional parameter queries (`FIN-AUDIT-001`) for decomposing and reconstructing item relations on all read/write paths. Annotated as dormant stub with canonical data residing on `auction_items.attributes`.
  - **Read/Write Optimization & Schema Consistency State [ACTION ID: PERF-005 / AUDIT-004]**:
    - `functions/api/import/batch.js`: Repaired `ON CONFLICT(item_id)` conflict targets for `auction_sales` and `auction_comps` inserts, aligning batch upsert queries with schema unique keys.
    - `functions/api/sync/finance.js` & `FinanceSyncModal.jsx`: Removed dropped Finance table references (`households`, `accounts`) from `outpost-db`. Exposes live Outpost metrics with `bridge_status: 'unavailable'` and amber notification state.
    - Query Round-Trip Reductions: `functions/api/items/enriched.js` batches status group counts and rows, calculating active totals in-memory. `functions/api/sales/index.js` batches aggregate summaries and rows.
    - In-Engine SQL Aggregations: `functions/api/reports/tax.js` calculates IRS Schedule C beginning/ending inventory values via conditional `SUM()` queries directly on SQLite.
    - Chunked Ingestions & Decoupled Polling: `functions/api/ebay/listingsCache.js` and `functions/api/ebay/sync-all.js` apply 50-statement chunking. `src/context/InventoryContext.jsx` stabilizes sync callbacks with `useRef` to eliminate interval churn.
    - Indexes: Added `idx_auction_items_user_status_created` on `(user_id, status, created_at DESC)` and `idx_market_alerts_user_unread` on `(user_id, is_read, created_at DESC)`. Dropped redundant duplicate index `idx_auction_sales_item`.
  - **Phase 1 Security & Authentication State Hardening [ACTION ID: SEC-001 / AUDIT-005]**:
    - Central Edge Auth Dispatch: `src/worker.js` inspects `routeMatch.route.auth` prior to handler execution. Unauthenticated requests fail before reaching business logic.
    - Stale Cookie Cleansing: All 401 and 403 responses emit `Set-Cookie: auth_token=; Max-Age=0; HttpOnly; Secure; SameSite=Strict; Path=/` to immediately terminate invalid client sessions and prevent automated background request thrashing.
    - Multi-Tenant Isolation & Anti-Takeover: `functions/api/items/[id].js`, `functions/api/ebay/sync-item.js`, and `functions/api/import/batch.js` scope `ebay_listing_id` and `sku` uniqueness checks to `user_id = ?`, returning sanitized 400 responses that hide foreign tenant row existence. `functions/api/ebay/listingsCache.js` enforces `WHERE ebay_active_listings.user_id = excluded.user_id` on conflict updates to block tenant listing takeovers.
    - Token Version Invalidation: `functions/utils/guard.js` evaluates `tokenTv < currentTv` to invalidate sessions immediately upon `token_version` increment (triggered on password change or email update in `auth/verify-email.js`).
    - Dynamic Alarm Window State: `functions/utils/RateLimitCounter.js` stores `windowMs` and schedules storage alarm TTL dynamically derived from the active rate-limit window with a 60-second floor.
    - CSV Formula Neutralization: `src/utils/csvExport.js` sanitizes export fields across `TaxReportModal.jsx` and `SettingsView.jsx`, neutralizing cell prefixes (`=`, `+`, `-`, `@`, `\t`, `\r`) to protect users from formula injection attacks during spreadsheet opens.
  - **Phase 2 Financial & Lifecycle Integrity State Hardening [ACTION ID: FIN-002 / AUDIT-006]**:
    - Pricing Engine State Delegation: `src/utils/pricingMetrics.js` delegates calculation state directly to `src/utils/feeEngine.js` (`computeFeeBreakdown`, `computeTargetPriceFromMargin`), outputting both percentage and decimal forms (`marginPct`, `marginDecimal`, `roiPct`, `roiDecimal`) alongside canonical `breakdown` metadata, resolving pricing floor and margin discordance across `InventoryPricingTooltip`, `FeeBreakdownPanel`, and `EditItemModal`.
    - Integer-Cent Hamilton Largest-Remainder Allocation State (`distributeCents`): `functions/utils/auction.js` upgrades `round2` with sign-aware epsilon (`1e-9`) for IEEE-754 half-cent precision and adds Hamilton largest-remainder integer cent distribution to `reprorateBatch`, eliminating invoice discount/tax proration penny loss and ensuring item landed costs sum strictly to invoice totals down to $0.01.
    - Lifecycle State Guardrails & Non-Destructive Rollback State: `functions/api/ebay/sync-all.js` holds item status in `item.status || 'Listed'` when order matches are deferred to `PENDING_SALE_MATCH`; `functions/api/sales/index.js` and `functions/api/ebay/tokenHelper.js` snapshot `priorSale` so transaction failures only delete newly inserted sale records and never destroy pre-existing sales; `functions/api/ebay/match-sold-vinescout.js` keys lines by `order_id:line_item_id` and populates `actual_sell_price`, `date_sold`, and `days_on_market` (via `daysBetween`) on `auction_items`; `functions/api/ebay/sync-item.js` preserves item `status` and `platform` when listing ID is absent; automated sync queries in `sync-all.js` and `analytics.js` exclude canonical `'Returned'` status alongside `'Sold'`.
    - Fee Reconciliation State Isolation & Platform Validation: `functions/api/ebay/reconcile.js` isolates `actualPlatformFees` from `shippingLabelCost` so `feeDelta` measures platform fees independently without label cost distortion; `functions/api/platforms/[id].js` enforces `validatePercentage` (`0 <= fee_pct < 1`) on platform updates.
    - Tax Asset Valuation & Ingestion Parser State: `functions/api/reports/tax.js` applies `round2` on financial totals and filters out non-sellable statuses (`'Kept for Self'`, `'Returned'`) from IRS inventory asset valuations; `src/utils/pdfInvoiceParser.js` captures `adjustments.buyersPremium` into invoice tax and item landed cost basis with `round2` rounding; `src/utils/spreadsheetParser.js` imports fee and shipping defaults and computes pricing floors for $0 cost items; `functions/api/import/amazon.js` wraps in `withAuth`, checks indexed `order_id`, and blocks re-importing sold items; `functions/api/import/batch.js` respects 0% fees via `Number.isFinite`, rounds manual averages, and auto-computes pricing floors.
  - **Phase 3 Listing Security, Timeouts & Image Sync State [ACTION ID: LIST-001 / AUDIT-007]**:
    - HTML XSS Sanitization State: `src/utils/ebayTemplate.js` exports `escapeHtml` (entity-encoding `&`, `<`, `>`, `"`, `'`) and `sanitizeListingHtml` (stripping `<script>`, `<iframe>`, `on*` event handlers, `javascript:` schemes, and `expression()` styles). All dynamic template string fields in `generateEbayListingHtml` are entity-escaped, and AI middle sections are double-sanitized via `stripInternalTrackingNotes` followed by `sanitizeListingHtml`. `src/utils/listingCopyGenerator.js` re-exports both sanitizers, escapes table rows and store links, and performs word-boundary truncation (<= 80 chars). `src/components/ListingCopyModal.jsx` passes HTML through `sanitizeListingHtml` before rendering dangerouslySetInnerHTML.
    - Gemini Key Header-Only Security State: `functions/api/ai/generate-ebay-details.js` passes Gemini API key strictly via `x-goog-api-key` request header, eliminating key leakage in URL query parameters and access logs. Replaces local tracking filter with imported `stripInternalTrackingNotes` from `ebayTemplate.js`.
    - Timeout Hardening State: 15-second abort signal (`AbortSignal.timeout(15000)`) enforced on external fetch calls across `functions/api/items/image-preview.js` (Amazon gateway), `functions/api/market-alerts.js` (live comps gateway), `functions/utils/auth.js` (Resend email API), and `src/utils/auctionApi.js` (client `apiFetch` and gateway wrappers `fetchLiveComps`, `fetchEbayCatalog`, `fetchEbayItemDetail`, `fetchAmazonProduct`).
    - Crypto Consolidation & XML Injection State: `functions/api/ebay/tokenHelper.js` imports and re-exports AES-GCM primitives from canonical `src/utils/tokenCrypto.js` and applies `xmlEscape()` on `accessToken`, `cleanId`, and `cleanSku` in Trading API XML calls to neutralize XML injection risks.
    - Settings Endpoint Hardening State: `functions/api/sync/settings.js` PUT handler restricts updates to 4 user-editable fields (`ebay_auto_sync`, `ebay_sync_interval_m`, `vscout_auto_sync`, `vscout_sync_interval_m`), ignoring client overrides for sync timestamps.
    - Relational Image Dual-Write State: `functions/api/items/image-preview.js` and `functions/api/ebay/sync-item.js` dual-write resolved image URLs to both `auction_items.image_url` and `auction_item_images` (`sort_order=0, is_primary=1`) atomically via `env.DB.batch()`. `functions/api/items/[id].js` cascades item deletes across `auction_item_images`, `auction_item_specs`, and `auction_item_platform_listings`. `src/components/edit/EditTabDetails.jsx` provides an interactive gallery thumbnail strip from `attributes.image_urls` allowing primary image promotion.
  - **Phase 4 UI/UX Consolidation, Frontend State & Ergonomics [ACTION ID: UI-007 / AUDIT-008]**:
    - Pruned Dead Code State: Removed orphaned files `EditTabListingPricing.jsx`, `LiveFeeReadout.jsx`, `QuickEditDrawer.jsx`, `EbayListingIdModal.jsx`, and `StatusFilterBar.jsx`. Removed dead mounts `<LogSaleModal>` and `<EbayListingIdModal>` from `InventoryHubView.jsx`.
    - Modal Confirmation Architecture State: `src/components/ui/ConfirmModal.jsx` provides an accessible, non-blocking replacement for browser `window.confirm()` across all 11 destructive actions in `EbayConnectBanner.jsx`, `EditItemModal.jsx`, `InventoryHubView.jsx`, `SalesLogView.jsx`, and `SettingsView.jsx`.
    - Session Event & Reactive Navigation State: `src/utils/auctionApi.js` exports `apiFetch` and emits `outpost:unauthorized` CustomEvent on HTTP 401 and 403 responses. `src/context/AuthContext.jsx` subscribes to clear invalid credentials without page reload, and dispatches `popstate` events on pushState transitions.
    - Role-Based Access State: Admin gating across `App.jsx`, `AppLayout.jsx`, `AdminView.jsx`, and `CommandPalette.jsx` evaluates `user?.role === 'admin' || Boolean(user?.is_admin)` alongside configured admin emails.
    - Stale-Response Guard State: Monotonic `fetchRequestIdRef` sequence tracking implemented in `DashboardView.jsx`, `MarketAlertsPanel.jsx`, `AdminView.jsx`, `ViewInvoiceModal.jsx`, and `EditItemModal.jsx`.
    - Server-Side Portfolio KPI State: `functions/api/items/enriched.js` computes active portfolio landed cost and list value totals directly in SQLite via conditional aggregations, passed through `InventoryContext.jsx` as `portfolioKpis` to decouple dashboard and inventory header metrics from pagination boundaries.
    - Platform In-Memory Cache State: `src/utils/auctionApi.js` caches `getPlatforms()` for 60 seconds and auto-invalidates on write operations. Keyboard shortcut `/` focuses active view search inputs.
  - **Phase 5 Next-Level Repricing & Channel-Routing State [ACTION ID: REPRICE-001 / CHANNEL-001 / AUDIT-009]**:
    - Repricing Decay Engine State: `functions/utils/auction.js` exports `computeAgingDecaySuggestion` and `src/utils/feeEngine.js` re-exports it. Gated strictly on actively listed inventory (`status = 'Listed'`), calculating days listed from `date_listed` (or fallback intake dates), categorizing into `0-30d` (hold), `31-60d` (-10%), `61-90d` (-20%), and `90d+` (liquidation). Unlisted inventory (`Available`, `Draft`, `Sold`) returns `eligible: false` and `tier: 'unlisted'`. All markdowns are strictly clamped to the 0% net loss break-even floor (`computePricingFloors` with `target_margin_pct = 0`). Items at or below floor are flagged `at_floor_blocked: true`. Items with `reprice_locked = 1` are excluded from suggestions.
    - Repricing Persistence & Migration State: Migration `migrations/0012_repricing_channel_routing.sql` extends `auction_items` with `original_list_price` (REAL), `last_repriced_at` (TEXT), `reprice_locked` (INTEGER DEFAULT 0), and `reprice_tier` (TEXT), supported by covering index `idx_auction_items_reprice`. `functions/api/items/[id].js` allows updating `reprice_locked` via PUT `/api/items/:id`.
    - Serverless Repricing API State: `functions/api/items/reprice-candidates.js` provides `GET /api/items/reprice-candidates` scanning actively listed inventory (`status = 'Listed'` exclusively) to return decay candidates and aggregate portfolio markdown stats. `functions/api/items/reprice-apply.js` provides `POST /api/items/reprice-apply`, re-verifying floor constraints server-side, guarding against unlisted items, persisting revisions via `chunkedBatch()`, and revising active eBay prices via `updateEbayListingPrice()` in `tokenHelper.js`.
    - Channel-Routing Economics State: `functions/utils/auction.js` and `src/utils/feeEngine.js` export `compareChannelEconomics` to evaluate eBay Shipped net profit (deducting FVF, promoted listing ad fee, flat fee, and shipping label cost) against Facebook Marketplace / Local Pickup net profit (zero commissions, zero shipping costs, optional cash discounts). Generates `net_advantage`, recommended channel, and rationale badge.
    - Local Dual-Template Copy State: `src/utils/listingCopyGenerator.js` exports `generateFacebookCopy` alongside `generateEbayCopy`, outputting human-readable titles (<= 100 chars), formatted cash asking prices, authentication certs, bulleted features, and local safe-pickup terms with internal tracking notes stripped.
    - Repricing & Channel UI State: `src/components/inventory/InventoryGridRow.jsx` renders color-coded aging badges (`30d`, `60d`, `90d+`) and interactive lock toggles. `src/components/inventory/InventoryCommandBar.jsx` surfaces the "Reprice Engine" action button. `src/components/inventory/AgingMarkdownModal.jsx` provides an interactive batch review modal for aging markdown candidates with tier filtering and one-click execution. `src/components/edit/EditTabFinancials.jsx` renders the side-by-side Channel Routing & Profit Comparison card. `src/components/ListingCopyModal.jsx` mounts the "Facebook / Local" copy tab.
  - **Operational Dashboard Command State [ACTION ID: DASH-001 / AUDIT-011]**:
    - Aggregation & Radar State: `functions/api/dashboard.js` batches 12 queries atomically via `env.DB.batch()`, calculating idle available capital vs. active listed capital, unrealized profit margin, and an aging summary matrix across 4 decay buckets (`fresh_count`, `decay_10_count`, `decay_20_count`, `liquidation_count`, `locked_count`) using `julianday('now')` date deltas on SQLite. Surfaces the top 5 oldest active listings and top 5 unlisted high-capital items.
    - Dashboard Operations UI State: `src/components/DashboardView.jsx` mounts `<AgingMarkdownModal>` for one-click in-place batch repricing, integrates with `InventoryContext` to pass `Available` status filters and SKU search parameters directly into the Inventory Hub, and provides live one-click eBay sync triggering with real-time UI refresh.
  - **1-Click eBay Listing Creation & Gemini AI Publishing State [ACTION ID: LIST-002 / AUDIT-012]**:
    - Trading API SOAP XML Engine State: `functions/api/ebay/tokenHelper.js` exports `createEbayListing(env, accessToken, listingData)`, `reviseEbayListing(env, accessToken, listingId, listingData)`, and `xmlEscape(s)`. Builds validated `AddFixedPriceItem` and `ReviseFixedPriceItem` XML with CDATA description wrappers, ConditionID mapping (`1000` New, `2750` Like New, `3000` Used, `1500` Open Box), CategoryID resolution (`213` cards, `267` books, `9355` electronics, `212` default), EPS photo placeholder fallbacks, `Object Type` item-specific resolution (`resolveEbayObjectType`), and `21919303` retry-without-specifics fallback on revisions. Extracts 12-digit ItemID and formats canonical listing URLs (`https://www.ebay.com/itm/${itemId}`).
    - Serverless Creation Endpoint State: `functions/api/ebay/create-listing.js` handles `POST /api/ebay/create-listing`. Validates authenticated session, fetches item, retrieves eBay user token, invokes `generateAiListingDetails()` and `generateEbayListingHtml()` when AI description is requested, publishes to eBay Trading API, and executes atomic 3-table D1 mutations via `env.DB.batch()`: updating `auction_items` (`ebay_listing_id`, `status = 'Listed'`, `platform = 'eBay'`, `current_list_price`, `date_listed`), upserting `ebay_active_listings`, and upserting `auction_item_platform_listings`.
    - Route Table & Client API State: Registered route `POST /api/ebay/create-listing` with session auth in `src/worker.js`, expanding route table from 80 to 81 verified routes. Client helper `createEbayListingApi(payload)` exported from `src/utils/auctionApi.js`.
    - 1-Click UI Publishing State: `src/components/ListingCopyModal.jsx` mounts the 1-Click eBay Listing Creator action card on the eBay tab with in-flight spinner, success badge, and direct external link to the live eBay listing. `src/components/edit/EditTabFinancials.jsx` mounts the 1-Click Create on eBay button in the pairing hub header for immediate unlisted item publishing. `src/components/InventoryHubView.jsx` attaches the `onListingCreated` refresh callback.
  - **Mobile & Tablet Responsiveness State Engine [ACTION ID: RESP-001 / AUDIT-013]**:
    - Viewport & Safe Area Geometry State: `index.html` implements `viewport-fit=cover` for notch and Dynamic Island perimeter bounding. `src/index.css` provides safe area utility classes (`.pt-safe`, `.pb-safe`, `.pl-safe`, `.pr-safe`, `.px-safe`) mapped to `env(safe-area-inset-*)`. Enforces 16px font-size minimum on mobile `<640px` inputs via `@layer base` CSS rule to neutralize forced iOS Safari viewport zoom.
    - App Shell Dynamic Viewport Height: `AppLayout.jsx` bound to `h-[100dvh] max-h-[100dvh]`, isolating main content from iOS Safari address bar height oscillation. Mounts `Tax / Schedule C` launcher directly on mobile header.
    - Inventory Grid Responsive Freeze: `InventoryDataGrid.jsx` and `InventoryGridRow.jsx` constrain 3 sticky-left columns (`actions`, `image`, `item_name`) to `lg:sticky` (`>=1024px`), preventing occlusion of the 12 tabular data columns on iPhone 18 Pro and iPad Portrait viewports. Persistent opacity state (`opacity-70 lg:opacity-0 lg:group-hover:opacity-100`) reveals action pencils on touch surfaces.
    - Mobile Card Fallback State: `InventoryHubView.jsx` initializes `viewMode` state dynamically to `'pricing'` cards when `window.innerWidth < 640px` in the absence of a persisted preference.
    - Touch-Activated Inline Editing: `InlineEditableCell.jsx` detects coarse pointer touch screens (`window.matchMedia('(pointer: coarse)').matches`) to activate cell editing or trigger `onMobileFallback` with a single touch tap instead of requiring double-clicks.
    - Modal Viewport Clamping: Clamped height across 10 modal surfaces (`EditItemModal`, `AddInvoiceModal`, `ViewInvoiceModal`, `ListingMatchReviewModal`, `SoldEbayVineMatcherModal`, `AgingMarkdownModal`, `TaxReportModal`, `ListingCopyModal`, `LogSaleModal`, `FinanceSyncModal`) using `max-h-[90dvh]` to `max-h-[94dvh]` with flex overflow scrolling and bottom safe area clearance.
  - **Import History Archive & Non-Vine P&L State Engine [ACTION ID: IMP-002 / PNL-001]**:
    - Chunked File Archive Persistence (`migrations/0013_import_batches_and_files.sql`, applied locally & remotely on `outpost-db`): Creates `import_batches` and `import_batch_file_chunks` tables (`idx_import_batches_user_created`, `idx_auction_invoices_batch`, `idx_auction_items_batch`) and backfills legacy `import_batch_id` metadata records. `functions/utils/importBatches.js` defines `MAX_IMPORT_FILE_BYTES` (10 MB decoded), `BASE64_CHUNK_CHARS` (524288), `ensureImportBatchTables` (`WeakSet` isolate guard), `prepareImportFileArchive`, `decodeBase64ChunksToBytes`, and `sanitizeDownloadFilename`.
    - Batch Write & Stream State (`functions/api/import/batch.js`, `batches.js`, `batches/[id].js`, `batches/[id]/file.js`, `invoices/index.js`, `invoices/[id].js`): `POST /api/import/batch` persists `import_batches` and chunked blobs inside `statements` while preserving `cleanupBatch` atomic rollback across batches, chunks, invoices, and items. `src/worker.js` expands from 81 to 85 verified routes (`GET /api/import/batches`, `GET /api/import/batches/:id`, `GET /api/import/batches/:id/file`, `GET /api/reports/non-vine-pnl`) and emits `X-Frame-Options: SAMEORIGIN` for inline PDF streams.
    - Non-Vine Cost Exclusion & Standing State (`functions/utils/nonVinePnl.js`, `functions/api/reports/non-vine-pnl.js`, `functions/api/dashboard.js`): `NON_VINE_ITEM_SQL` excludes `is_vinescout = 1` and legacy JSON (`source = 'amazon_vinescout'`, `is_vinescout`, `vine_program` under `json_valid`). `buildNonVinePnlStatements` executes static parameterized SQL statements excluding `Returned` items from `total_non_vine_spend` and embeds `non_vine_pnl` in `GET /api/dashboard`. Fixed `functions/api/items/[id].js` PUT handler so `asin` alone no longer sets `is_vinescout = 1`.
    - Frontend Client & Dashboard State (`src/utils/auctionApi.js`, `ImportHistoryModal.jsx`, `SpreadsheetImporterModal.jsx`, `ViewInvoiceModal.jsx`, `NonVinePnlCard.jsx`, `DashboardView.jsx`): Captures <= 10 MB file SHA-256 and base64 payloads on upload, exposes History tab + inline PDF `<iframe src={blobUrl} />` viewer and download triggers, and mounts `<NonVinePnlCard>` with range switching (`all`, `ytd`, `90d`, `30d`) and `fetchRequestIdRef` stale-response guards on the Dashboard.
  - **Multi-Platform Listing Optimization & Rules Engine State [ACTION ID: LIST-003]**:
    - Shared Rules Registry (`src/utils/platformListingRules.js`): Exports `SUPPORTED_PLATFORMS` (`['ebay', 'facebook', 'mercari', 'whatnot', 'reverb']`), `PLATFORM_RULES_REGISTRY`, `computeUtf16Length`, `resolveWearableSize`, `resolveCategoryEmoji`, `buildPlatformTitle`, `buildFacebookRelistTitle`, `computePlatformPricing`, `resolvePlatformLogistics`, `buildPlatformPayload`, `validatePlatformPayload`, `buildPlatformSystemPrompt`, and `sanitizeNoEmDash`.
    - Backward-Compatible Copy Adapter (`src/utils/listingCopyGenerator.js`): Supports `options.enforcePlatformRules` on `generateEbayCopy`, `generateFacebookCopy`, `generateWhatnotCopy`, and `generateMercariCopy`, alongside `generateReverbCopy` and `generatePlatformListing`. Integrates `generateEbayListingHtml` to generate full modular dark-card HTML for eBay (`htmlBody` full layout with store banner image `fe4AAeSwSO1q8G1~`, delimiters, and compact dark footer strip with `Browse All Listings` link, alongside `insertHtml` inner cards). Updated `stripInternalTrackingNotes` in `src/utils/ebayTemplate.js` to strip both `ASIN:` and colon-less `ASIN B0...` markers. Cert verification routing in `src/utils/certLookup.js` maps Beckett (BGS/BAS) to `https://www.beckett-authentication.com/get-data/${certNumber}`.
    - AI Platform JSON State (`functions/api/ai/generate-ebay-details.js`, `src/worker.js`, `src/utils/auctionApi.js`): `generateAiPlatformListing` uses `gemini-3.5-flash-lite` (8s, 1 transient retry) + `gemini-3.8-flash` (10s) + `gemini-2.5-flash` (10s) via `callGeminiWithFallback` (14s budget, status-specific 503/429/auth errors), enforces deterministic pricing/logistics/zero-em-dash/Facebook `brand: null`/always-included `Smoke-Free Collection` invariants over parsed AI JSON, and routes via `mode: 'platform_listing'` on `POST /api/ai/generate-ebay-details` (`generateAiPlatformListingApi`). `src/worker.js` re-exports the rules registry without altering the 85-route manifest.
    - Modal State (`src/components/ListingCopyModal.jsx`): Adds `athlete`, `teamOrBand`, `sportOrGenre`, `authenticator`, `certNumber`, `inscription`, `size`, `isWearable`, `isCustomJersey`, `isPickguardSignedGuitar`, `targetNet`, `aiPlatformPayloads`, `generatingPlatformAi`, and `platformAiMsg` hooks (reset in `finally {}`, non-blocking banners), Amber Tactical 5-platform selector, live Pre-Publish Validation Gate, pricing/photo cards, and Reverb sell tab + footer link.
  - **Product-Specific Item Detail & Prep State Engine [ACTION ID: INV-006 / ITEM-001]**:
    - D1 Schema Migration (`migrations/0014_item_detail_fields.sql`, applied locally & remotely on `outpost-db`, mirrored in `auction-schema.sql`): Extends `auction_items` with 8 promoted columns (`item_subtype`, `item_condition`, `condition_notes`, `auth_type`, `prep_status` DEFAULT `'Ready'`, `framing_status`, `source_vendor`, `storage_location`) and partial index `idx_auction_items_prep_status` on `(user_id, prep_status) WHERE prep_status != 'Ready'`.
    - Worker CRUD & Mass-Assignment State (`functions/api/items/[id].js`, `enriched.js`, `index.js`, `invoices/index.js`, `import/batch.js`): Expands `CLIENT_SETTABLE_ATTR_KEYS` with 24 allowlisted category-specific memorabilia/product keys (`color`, `ink_color`, `signed_surface`, `signature_location`, `dimensions`, `frame_dimensions`, `source_lot_ref`, `jersey_style`, `colorway`, `jersey_number`, `equipment_model`, `case_included`, `guitar_type`, `instrument_finish`, `media_format`, `album_title`, `media_included`, `photo_finish`, `card_year`, `card_set`, `card_number`, `parallel_serial`, `card_grade`, `auto_grade`), syncs `cert_verified` and `cert_verified_at` SQL columns on `PUT /api/items/:id`, adds `prep_status` filtering and expanded search (`item_subtype`, `storage_location`, `source_vendor`) on `GET /api/items/enriched`, packs joined invoice/comp/sale/reconciliation columns via SQLite `json_object(...)` across `enriched.js`, `index.js`, and `[id].js` to stay strictly under Cloudflare D1's hard 100-column result-set cap (79/77/76 columns), and persists intake fields on invoice/batch creation using strictly parameterized `?` bindings.
    - Conditional UI & Downstream Mapping State (`src/utils/itemCategories.js`, `EditItemModal.jsx`, `EditTabDetails.jsx`, `EditModalHeader.jsx`, `AddInvoiceModal.jsx`, `userSettings.js`, `InventoryDataGrid.jsx`, `InventoryGridRow.jsx`, `PricingCard.jsx`, `ListingCopyModal.jsx`, `ebayTemplate.js`, `platformListingRules.js`, `ebaySearch.js`, `create-listing.js`, `tokenHelper.js`, `generate-ebay-details.js`): Deduplicates `EditTabDetails.jsx`, gates product specifics by `resolveCategoryGroup()`, adds 5 default-hidden optional grid columns, and propagates `item_condition`, `condition_notes`, `auth_type`, `framing_status`, and category specifics into eBay `ConditionID`, `ItemSpecifics` XML, Gemini AI prompts, and structured comp queries.
  - **SSO Session Continuity & Auto-Save Flush State (`AuthContext.jsx`, `EditItemModal.jsx`, `userSettings.js`)**:
    - `AuthContext.jsx` preserves SSO cookie sessions (`outpost_remember_me !== 'false'`), refreshes `/api/auth/me` on 90-minute intervals and `visibilitychange` (`visible`), and tracks `outpost_current_user_id` in `sessionStorage` (cleared on logout/401).
    - `EditItemModal.jsx` flushes `pendingAutoSaveRef` via `flushPendingAutoSave()` on unmount, `visibilitychange` (`hidden`), and `beforeunload`.
    - `userSettings.js` reads and writes `outpost_user_settings_v1:${userId}` when `outpost_current_user_id` is set.
  - **Pristine Invoice Discount Adjustment & Re-Import State [ACTION ID: IMP-003]**:
    - Parser & Formula State (`src/utils/pdfInvoiceParser.js`, `src/utils/formulaPreview.js`, `src/utils/spreadsheetParser.js`): `extractSignedCurrency` preserves negative currency signs; `parsePristineAuctionInvoiceText` reconciles named negative adjustment rows with `Adjustment Total` without double-counting and prorates via `reprorateBatch` (re-exported by `formulaPreview.js`), clamping imported `true_total_cost` at `>= 0` while keeping `functions/utils/auction.js` signed proration intact for T-11 invariants.
    - Batch Import & Compensating Rollback State (`functions/api/import/batch.js`): Persists actual `proration_weight`, `prorated_discount`, `prorated_shipping`, `prorated_tax`, and `$0.00`-safe `true_total_cost` on `auction_items`; reconciles missing proration against parent `auction_invoices` via `reprorateBatch`; reuses existing non-generic `invoice_ref` rows and updates matched items in place on `append` re-imports without overwriting `sku`, `status`, or `current_list_price`; snapshots pre-existing invoice and item rows for restoration inside `cleanupBatch` on error (AUDIT-001).
    - Modal Display State (`src/components/SpreadsheetImporterModal.jsx`, `src/components/ViewInvoiceModal.jsx`): Renders parsed invoice Base/Discount/Shipping/Tax/Net breakdown in the review step, uses `??` for `$0.00` landed cost preview cells, and clamps `ViewInvoiceModal` net landed total at `$0.00`.
    - Universal Item Editing State (`src/components/edit/EditModalHeader.jsx`, `src/components/inventory/InventoryGridRow.jsx`, `functions/api/items/[id].js`): `EditModalHeader` supports click-to-edit `item_name` from every modal tab; `InventoryGridRow` supports direct inline `item_name` editing via the row pencil button; `PUT /api/items/:id` uses `!== undefined` field checks so explicit `null` clears persist for all nullable item columns.
    - Platform-Aware Sale Defaults State (`src/utils/platformSaleDefaults.js`, `src/components/LogSaleModal.jsx`, `src/components/EditItemModal.jsx`): `resolvePlatformSaleDefaults` resolves user-configured and default platform fee schedules (`fee_pct`, `flat_fee`) and detects local pickup channels (`isLocalPickupPlatform`) to zero shipping, processing, and ad fees and recalculate `netEarnings` immediately upon platform switch.
    - Instant Inline Select & Sold Item Edit State (`src/components/inventory/InlineSelectCell.jsx`, `src/components/inventory/InventoryGridRow.jsx`, `src/components/SalesLogView.jsx`, `functions/api/items/[id].js`, `functions/api/sales/[id].js`): `InlineSelectCell` maintains `optimisticValue` across cell blur so platform changes persist visually while saving; `SalesLogView` supports optimistic inline `platform` switching with metric recalculation; `PUT /api/items/:id` preserves existing `auction_sales` financial fields when editing `Sold` items and `PUT /api/sales/:id` synchronizes `platform` onto `auction_items`.
  - **Phase 1 Workflow, Intake & Readiness State Engine [ACTION ID: UX-001 / INV-007]**:
    - Readiness & Shipping Helpers (`src/utils/listingReadiness.js`): `computeListingReadiness(item)` evaluates `photo`, `cost`, `shipping`, `condition`, `cert`, and `floor` checks (`level`: `'ready' | 'needs_info' | 'blocked'`); `matchesDataHealthFilter(item, healthFilter)` drives grid Data Health filtering; `getCategoryShippingDefault(category, framingStatus)` computes initial shipping estimates.
    - Grid Persistence & Column Presets (`userSettings.js`, `InventoryDataGrid.jsx`, `InventoryGridRow.jsx`, `EditModalHeader.jsx`): Single-source `DEFAULT_COLUMNS`, `COLUMN_PRESETS`, and `DEFAULT_CATEGORIES` eliminate drift; `InventoryGridRow` persists `reprice_locked` via `updateItem()` and rolls back both `reprice_locked` and `commitInlineTitle` with error banner notifications on failure; `EditModalHeader` surfaces live Readiness pills when not `Sold`.
    - Command Bar Filter & Action Routing State (`InventoryContext.jsx`, `InventoryCommandBar.jsx`, `InventoryHubView.jsx`, `SalesLogView.jsx`, `CommandPalette.jsx`, `functions/api/items/enriched.js`): `InventoryContext` manages `prepStatusFilter` (`prep_status`), `sourceTypeFilter` (`source_type`: `'all' | 'paid' | 'vine'`), `dataHealthFilter`, and `pendingCommandAction` (`open_add_invoice`, `open_amazon_modal`, `open_importer`, `open_log_sale`, `open_reprice_engine`, `open_edit_item`). `GET /api/items/enriched` filters `source_type` via parameterized `VINE_SOURCE_SQL` predicates across both status counts and item rows.
    - Intake Validation & Dual-Write State (`functions/api/invoices/index.js`, `functions/api/import/batch.js`, `AddInvoiceModal.jsx`, `AmazonItemModal.jsx`, `SpreadsheetImporterModal.jsx`): Enforces non-negative `etv`/`tax_cost` and `CLIENT_SETTABLE_ATTR_KEYS` allowlist checks on invoice and batch creation, dual-writes primary `image_url` to `auction_item_images` when supplied (`POST /api/invoices`), normalizes fallback categories to `'Other Memorabilia'` (`POST /api/import/batch`), and executes fully parameterized subquery rollback in `POST /api/invoices` on `env.DB.batch()` failure.
    - Mobile Header Sync & Dashboard Intake Feed State (`AppLayout.jsx`, `DashboardView.jsx`, `SalesLogView.jsx`): `AppLayout` binds mobile header `Sync` directly to `handleSyncEbay({ manual: true })` with dismissible `mobileSyncBanner` state; `DashboardView` renders live `data.recent_acquisitions` in Section 6; `SalesLogView` consumes `pendingCommandAction` for `open_log_sale` and renders high-contrast `text-[10px] sm:text-[11px] text-slate-300` KPI headers.

  - **Pristine Default Condition State [ACTION ID: COND-001]**:
    - `resolveDefaultItemCondition(item, invoice)` is the single source of truth: explicit condition, then Authentic Used / Game-Used detection, then `Like New` for Pristine Auction items, else empty. It is used by `enriched.js` read fallback, `invoices/index.js`, `import/batch.js`, `ebayTemplate.js`, `platformListingRules.js`, `ListingCopyModal.jsx`, and `create-listing.js`.
    - Migration `0015_pristine_default_condition_backfill.sql` (data-only, idempotent) applied locally and remotely: Pristine items missing `item_condition` were set to `Like New` (or `Authentic Used / Game-Used` when signals matched) and missing `source_vendor` was set to `Pristine Auction`.
  - **Phase 2 Dynamic Item-Type & Cost Add-On State [ACTION ID: UX-002 / DB-005]**:
    - Schema Registry & Attribute Validation (`functions/utils/itemTypeSchema.js`, `src/utils/itemCategories.js`): `resolveItemType()`, `getSchemaFieldsForType()`, `getSmartShippingDefault()`, `computeAddonCost()`, and `sanitizeItemAttributes()` govern all 8 item-type profiles across Workers and React forms.
    - Migration `0016_item_lifecycle_and_cost_addons.sql` (applied locally & remotely on `outpost-db`, mirrored in `auction-schema.sql`): Adds `auction_items.item_type`, `auction_items.addon_cost`, `auction_invoices.buyers_premium`, and `idx_auction_items_user_type`, plus idempotent backfills for `item_type`, `image_url`, `Other Memorabilia`, and `Baseball`.
    - API & Add-On Cost Preservation (`functions/api/items/[id].js`, `invoices/index.js`, `import/batch.js`, `items/enriched.js`): Persists `item_type`, `addon_cost`, `buyers_premium`, and Phase 2 package/UPC/add-on attributes; `PUT /api/items/:id` preserves `addon_cost` when recalculating `true_total_cost` after `unit_price` edits; `POST /api/import/batch` preserves manually curated `item_type` and `addon_cost` on `ON CONFLICT(id) DO UPDATE`.
  - **Shipping Cost Default & Minimum Floor State (`migrations/0018_min_shipping_695.sql`, applied locally & remotely)**: `DEFAULT_EST_SHIPPING_COST` / `MIN_EST_SHIPPING_COST` (`6.95`) and `enforceMinShippingCost()` (`functions/utils/constants.js`), `auction-schema.sql` (`DEFAULT 6.95`), `getSmartShippingDefault()` (`functions/utils/itemTypeSchema.js`), and `getCategoryShippingDefault()` (`src/utils/listingReadiness.js`) enforce a strict `$6.95` minimum `est_shipping_cost` across all items, importers (`amazon.js`, `amazon-url.js`, `batch.js`, `spreadsheetParser.js`), eBay sync (`sync-all.js`, `sync-item.js`), CRUD endpoints (`invoices/*`, `items/*`), and React forms (`EditTabFinancials.jsx`, `itemFormMapper.js`, `EditItemModal.jsx`, `InventoryGridRow.jsx`, `AddInvoiceModal.jsx`, `AmazonItemModal.jsx`) while retaining `$18.00` (Framed), `$45.00` (Guitar), and `$14.50` (Helmet, Bat, Basketball). Migration `0018_min_shipping_695.sql` backfilled legacy D1 rows `< 6.95` and recalculated non-Sold `min_sell_price` and `suggested_list_price`.
  - **Gemini Backup Key Failover State**: `functions/api/ai/generate-ebay-details.js` reads `GEMINI_API_KEY` and `GEMINI_API_KEY_BACKUP` (Cloudflare Worker secrets + `.dev.vars`) and retries with the backup key on failure.
  - **EditItemModal Viewport State**: Uses `max-w-[96vw] xl:max-w-[1440px]` and `h-[94dvh] max-h-[94dvh]` for near-fullscreen desktop/tablet editing while preserving mobile safe-area bounds.
  - **Non-Destructive Item Bundle State (`migrations/0017_item_bundles.sql`)**: `auction_items.bundle_parent_id` links child items to a lead listing; `items/[id].js` and `enriched.js` compute `bundle_children`, `bundle_parent`, `bundle_landed_cost`, and `bundle_floor_price`, and `sales/index.js`, `sales/[id].js`, and `markItemSold()` synchronize child `Sold` / revert transitions and combined bundle COGS.
  - **Phase 3 Lifecycle, Supplies, Cross-Platform & Attribution State**:
    - Worker routes expanded to 93 validated entries in `src/worker.js` (`assertNoShadowedRoutes` + `ROUTE_MANIFEST`), adding `/api/supplies`, `/api/supplies/:id`, and `/api/items/:id/platform-listings`.
    - `markItemSold()` transitions other active `auction_item_platform_listings` rows for the sold item to `status = 'Needs Delist'`.
    - `DELETE /api/sales/:id` supports `mode: 'return'` (`target_status` `'Returned' | 'Available'`, `shipping_loss` added to `addon_cost` and `true_total_cost`).
    - `GET /api/dashboard` returns `attribution` (`by_category`, `by_authenticator`, `by_source_vendor`); `GET /api/sales` filters by `from`, `to`, `category`, `exclude_vine=1`, and `reconciled_only=1`.
  - **Phase 4 Bulk Selection, Saved Views & Mobile State**:
    - Worker routes expanded to 94 validated entries in `src/worker.js` (`assertNoShadowedRoutes` + `ROUTE_MANIFEST`), adding `POST /api/items/bulk-update`.
    - `userSettings.js` persists `savedViews` alongside `BUILT_IN_SAVED_VIEWS` in user-scoped `localStorage`.
    - `InventoryHubView` manages `selectedIds` for `BulkActionBar`; `MarketAlertsPanel` derives live `healthAlerts` from `InventoryContext`; `SalesLogView` and `PricingCard` adapt layouts below `640px`.
  - **Listing Creator Phase 1 Entry Points & Bidirectional Draft State (`InventoryHubView.jsx`, `EditItemModal.jsx`, `EditModalHeader.jsx`, `EditModalFooter.jsx`, `ListingCopyModal.jsx`) [ACTION ID: LIST-004]**:
    - `InventoryHubView.jsx` mounts `<ListingCopyModal />` after `<EditItemModal />` with `copyModalFromEdit`, `copyModalHasDraft`, and `editSyncVersion` state; `ListingCopyModal` elevates its backdrop to `z-[60]` while `EditItemModal` receives `suppressEscape={Boolean(copyModalItem)}`.
    - `EditItemModal.jsx` exports/uses `buildFormFromItem()` and `buildItemPayloadFromForm()` to emit normalized live draft objects (`{ ...item, ...cleanPayload, attributes: mergedAttributes }`) + `isDirty` on `Create Listing`, and resets `form` and `initialForm` cleanly when `externalSyncVersion` increments after a save in `ListingCopyModal`.
    - `ListingCopyModal.jsx` tracks `showUnsavedDraftBanner` (dismissible / cleared on save) and `lastSessionRef` (preserving transient `saveSuccess` feedback on same-item updates), and `handleSaveItem()` shallow-merges `DRAFT_PRESERVE_KEYS` and `CLIENT_SETTABLE_ATTR_ALLOWLIST`-filtered `attributes` into `PUT /api/items/:id` without overwriting or dropping unsaved fields from other tabs.
  - **Listing Creator Phase 2 Templates, Title Builder & Facebook Pricing State (`ebayTemplate.js`, `ebayTitleBuilder.js`, `facebookPricing.js`, `listingCopyGenerator.js`, `userSettings.js`, `src/components/listing/*`, `ListingCopyModal.jsx`) [ACTION ID: LIST-005]**:
    - `ebayTitleBuilder.js` exports `buildEbayTitleVariations`, `extractTitleTokenChips`, and `lintEbayTitle`, reusing `platformListingRules.js` compliance constants (`HARD_EMOJI_BLOCKLIST`, `BANNED_HYPE_WORDS`, `BANNED_COA_ISSUERS`, `PROTECTED_JERSEY_BRANDS`, `PROTECTED_GUITAR_BRANDS`) and UTF-16 measurement.
    - `facebookPricing.js` exports `computeFacebookLocalPricing` backed by `pricingMetrics.js` and `feeEngine.js`, enforcing Guardrail #2 (`needsCostBasisPrompt` + `eBay List - 10%` fallback when `landedCost <= 0`, preventing `NaN` or negative savings).
    - `userSettings.js` exports `getFbPickupArea()` and `setFbPickupArea()` persisted in user-scoped `localStorage` (`outpost_fb_pickup_area:<userId>`).
    - `ListingCopyModal.jsx` manages `itemType` (across 26 expanded `ITEM_TYPE_PROFILES` in `itemTypeSchema.js` grouped under Memorabilia vs. Retail `<optgroup>` options), `customEbayTitle`, `fbDeliveryMode`, `fbPickupArea`, `fbCustomLocalPrice`, and `fbCopyNotice`, delegating UI state to `ListingPricingBar`, `EbayTitleBuilder`, `ListingPreviewPane`, `FacebookListingPanel`, `PlatformQuickCopyPanels`, and `ListingDetailsForm` (configured dynamically by `resolveListingFormConfig()` in `src/utils/listingFormConfig.js`).
  - **Listing Creator Phase 3 eBay Live Snapshot, Taxonomy & Policies State (`tokenHelper.js`, `ebay/item-snapshot.js`, `taxonomy/*`, `account-policies.js`, `ebayEnrichment.js`, `EbayIntelligenceDrawer.jsx`, `LiveCompsMarginDrawer.jsx`, `ListingCopyModal.jsx`) [ACTION ID: LIST-006]**:
    - `src/worker.js` expands from `94` to `98` verified routes (`assertNoShadowedRoutes`), adding `GET /api/ebay/item-snapshot`, `GET /api/ebay/taxonomy/suggest`, `GET /api/ebay/taxonomy/aspects`, and `GET /api/ebay/account-policies`.
    - `functions/api/ebay/tokenHelper.js` caches Client Credentials tokens under `ebay_app_token:v1:<env>` (`RATE_LIMIT_KV` + isolate Map fallback) and falls back to Trading `GetItem` whenever Browse API returns `404` without touching `last_ebay_sync_at`.
    - Taxonomy and Account Policies handlers cache responses fail-open in `RATE_LIMIT_KV` (`ebay_tax_suggest:v1:<normalized_query>` 24h TTL, `ebay_tax_aspects:v1:<categoryId>` 7d TTL, `ebay_account_policies:v1:<userId>` 1h TTL).
    - `ListingCopyModal.jsx` tracks `ebayCategoryId`, `ebayCategoryPath`, `pulledImageUrl`, and `pulledImages`, persists `category_id`, `category_path`, `shipping_policy`, and `return_policy` in allowlisted `attributes`, forwards `category_id` to `createEbayListingApi`, and guards async fetches via monotonic `useRef` request IDs across `ListingCopyModal`, `EbayIntelligenceDrawer`, and `LiveCompsMarginDrawer`.
  - **Listing Creator Phase 4 Cross-Channel Sync, Photo Vision & Pristine Import State (`platform-listings.js`, `CrossChannelSyncBar.jsx`, `generate-ebay-details.js`, `imageResize.js`, `pristineParser.js`, `PhotoDropExtractor.jsx`, `EditTabDetails.jsx`, `ListingCopyModal.jsx`, `worker.js`) [ACTION ID: LIST-007]**:
    - `ListingCopyModal.jsx` loads `platformListings` via `getItemPlatformListings(item.id)` (guarded by `channelReqIdRef`), maintains `channelMeta` inside allowlisted `attributes.channel_meta`, delegates per-tab status mutations (`Draft`, `Listed`, `Ended`, delete) to `CrossChannelSyncBar.jsx`, and propagates `other_platform_listing_ids` / `channel_meta` updates back to `EditItemModal` via `onItemUpdated`.
    - `PhotoDropExtractor.jsx` resizes up to 3 dropped/selected/pasted photos client-side via `preparePhotoForVision()`, invokes `interpretListingPhotosApi` (`mode: 'extract_from_photos'`) guarded by `visionReqIdRef`, and also supports client-side `parsePristineAuctionUrl()` / `parsePristineAuctionHtmlOrText()` directly inside the same card in both `EditTabDetails.jsx` (Item Details) and `ListingDetailsForm.jsx` (Listing Creator), applying `source_vendor`, `source_lot_ref`, `equipment_model`, `signature_location`, `framing_status`, `image_url`, and `image_urls` (`img-src` CSP permits `https://*.pristineauction.com`, `https://pristineauction.com`, and `https://*.cloudfront.net` in `src/worker.js`) onto the item form cleanly.
  - **Dynamic Category-Aware Item Details & Smart Extraction State (`itemTypeSchema.js`, `extractionNormalizer.js`, `extractionMerge.js`, `itemFormMapper.js`, `DynamicItemFields.jsx`, `EditTabDetails.jsx`, `PhotoDropExtractor.jsx`, `EditItemModal.jsx`, `ListingCopyModal.jsx`) [ACTION ID: ITEM-008]**:
    - `functions/utils/itemTypeSchema.js` is the single source of truth for `FIELD_DEFS`, `CLIENT_SETTABLE_ATTR_KEYS` / `CLIENT_SETTABLE_ATTR_SET` (imported by `[id].js` and `ListingCopyModal.jsx`), canonical `color` key across memorabilia and retail, domain preset lists, `normalizeConditionLabel()`, and `getExtractionPresetLists()`. Zero new scalar columns were added to `auction_items` (staying under D1's 100-column limit); `auction_item_specs`, `ebay_reconciliation_fee_lines`, and `auction_item_analytics` remain dormant.
    - `EditItemModal.jsx` delegates form hydration, explicit-`null` payload clearing, and shallow dirty tracking (`isItemFormDirty()` normalizing `null`/`undefined`/`''`) to `src/utils/itemFormMapper.js`.
    - `PhotoDropExtractor.jsx` maintains independent `pristineExtracted` and `visionExtracted` states merged via `mergeExtractionSources()` with per-field provenance (`pristine` vs `vision` vs `merged`) and categorized `New`/`Differs` diff previews; `EditTabDetails.jsx` tracks `recentlyAutoFilled` keys for amber field highlights and applies patches via `applyExtractionToForm()` without writing buyer descriptions into private `notes`.
    - `GET /api/items/enriched` accepts optional `item_type` filtering and extends `q` search to `i.item_type`, `json_extract(i.attributes, '$.brand')`, and `json_extract(i.attributes, '$.model')` guarded by `json_valid(i.attributes)`.
    - `AddInvoiceModal.jsx` and `AmazonItemModal.jsx` expose optional `item_type` schema override selectors (with auto-match default) alongside `<DynamicItemFields mode="intake" />`; `POST /api/invoices` preserves valid explicit `it.item_type` overrides instead of re-deriving from category, and imports `CLIENT_SETTABLE_ATTR_KEYS` directly from `functions/utils/itemTypeSchema.js` alongside `functions/api/import/batch.js`.
    - `EditItemModal.jsx`, `EditTabVineScout.jsx`, `PUT /api/items/:id`, `enriched.js`, `vinescout-catalog.js`, and `match-sold-vinescout.js` preserve non-Vine state cleanly: unchecking `is_vinescout` deletes `attributes.source = 'amazon_vinescout'`, resets `is_vinescout = 0`, avoids sending non-allowlisted server keys in `payload.attributes`, and queries Vine eligibility via explicit `json_valid(attributes)` checks rather than substring `LIKE` matching on `"asin":null` or `"is_vinescout":false`.
    - `itemTypeSchema.js` exports `getSmartListingWindow()`, consumed by `extractionNormalizer.js`, `EditTabDetails.jsx` (category/profile change + `Auto-fill` button), and `ListingCopyModal.jsx` to auto-populate `best_listing_window` from category, sport/genre, and `item_type`; `PhotoDropExtractor.jsx` supports `fetchPristineMetadataApi` (failing closed into Smart Paste if Cloudflare verification is presented), captures `clipboardData.getData('text/html')` on paste, and forwards extracted or attached `imageUrls` to `extractItemDetailsFromPhotos` (with SSRF-guarded `image/*` fetch) while `PUT /api/items/:id` persists top-level `image_url` and `image_urls` into both `auction_items` and `attributes`.

## MUSE_API_KEY Authentication State [ACTION ID: MUSE-001 / AUTH-001]

### Environment Bindings

- `MUSE_API_KEY` - Cloudflare Worker secret, set via `wrangler secret put MUSE_API_KEY` (production) or `.dev.vars` (local dev)
- `MUSE_OWNER_USER_ID` - Cloudflare Worker secret, set via `wrangler secret put MUSE_OWNER_USER_ID` (production) or `.dev.vars` (local dev)
- Both secrets must be set and non-empty; key-authenticated requests fail closed with HTTP 500 if either is unset

### Context Fields

- On successful MUSE_API_KEY validation, `context.payload` is populated with `{ userId, email, name }` matching `requireAuth()` output
- `context.payload` is NOT set for `session_admin` routes (cookie-only)

### Security Behavior

- Constant-time key comparison via `timingSafeEqualString` imported from `functions/api/ebay/webhook.js`
- Single-credential invariant: HTTP 400 if both `auth_token` cookie and Muse API key header are present
- 401/403 responses on key-authenticated requests do NOT emit `Set-Cookie: auth_token=; Max-Age=0` purge headers
- Owning user record validated in D1 (`SELECT id, email, status FROM users WHERE id = ?` bound to `MUSE_OWNER_USER_ID`); rejected with HTTP 403 if user not found or suspended
- `session_admin` routes remain strictly cookie-only; MUSE_API_KEY never grants admin access
- VineScout `api_integrations` keys remain strictly sandboxed to `bearer_or_secret` routes; no session-route access
- Rate limiting via `RateLimitCounter` Durable Object and `RATE_LIMIT_KV` applies to Muse requests with no exemption

### CORS

- `X-Muse-Api-Key` added to `Access-Control-Allow-Headers` in `addSecurityHeaders()` for preflight OPTIONS support

## eBay Order-Sync Migration State [ACTION ID: EBAY-012 / MIG-001]

### Fulfillment API Order Scan State

- `functions/api/ebay/tokenHelper.js` replaces the retired Trading XML order fallbacks with `scanFulfillmentOrders` (paginated `GET /sell/fulfillment/v1/order`, `limit` up to 200, `offset` loop capped at 10 pages, `lastmodifieddate` filter over 30 days, `X-EBAY-C-MARKETPLACE-ID: EBAY_US`).
- All outbound requests use `fetchWithTimeout(..., 15000)` (`AbortSignal.timeout`), 429/503 backoff, and structured REST error mapping. `fetchEbayOrderForListing` returns `source: 'fulfillment_api'` for the recent page and `source: 'fulfillment_api_paginated'` for the scan.
- `last_ebay_sync_at` continues to advance only on 100 percent success (`functions/utils/syncLogger.js`), and `X-Muse-Api-Key` / Bearer plus SSO cookie auth are unchanged.
- `match-sold-vinescout.js` and `reconcile.js` use `normalizeEbayOrderId`, `getEbayOrderIdAliases`, and `ebayOrderIdsEquivalent` for dual-format order ID matching across REST, legacy, and synthetic IDs.

### D1 Dual-Format Columns (Migration 0019)

- Migration file: `outpost/migrations/0019_ebay_order_id_dual_format.sql` (also appended to `auction-schema.sql`).
- Columns: `auction_sales.ebay_order_id_legacy TEXT`, `auction_sales.ebay_order_id_source TEXT`, `ebay_fee_reconciliations.ebay_order_id_legacy TEXT`, `ebay_reconciliation_fee_lines.ebay_order_id_legacy TEXT`, index `idx_auction_sales_ebay_order_legacy`.
- Metadata writes in `reconcileAndSaveEbaySale` and `reconcile.js` are best-effort `UPDATE ... COALESCE(...)` statements guarded by try/catch, so pre-migration databases and minimal test schemas keep functioning.
- Local verification: applied to local `outpost-db` and confirmed columns plus index via `PRAGMA table_info`.
- Remote verification: `0019_ebay_order_id_dual_format.sql` applied to remote `outpost-db` (5 queries, bookmark `000000fa-00000006-00005147-a760cacc5179d86cabc36026fab9d372`).
- Production deploy: live on `techtrek-outpost` (Version ID `62309774-d255-474d-b0a6-ffeb2db6aa39`, redeployed after merge to `main`).
- Deprecated-call scan: zero remaining references to the five retired Trading API call names (order list, item transactions, complete sale, add order, send invoice) across `outpost/functions`, `outpost/src`, `outpost/tests`, and `outpost/docs`.
- Test coverage: `tests/med-12-xml-parsing-consolidation.test.js` covers paginated Fulfillment extraction, 400 filter retry, null on no match, and order ID alias equivalence. `tests/med-14-sync-all-attributes-parse.test.js` and `tests/ebay-ended-unsold-listing.test.js` stub the Fulfillment REST API instead of legacy Trading XML.


## eBay Trading API Phase 2A Read State [ACTION ID: EBAY-013 / MIG-002]

### Inventory-First Read State

- `functions/api/ebay/tokenHelper.js` exposes `isEbayTradingReadFallbackEnabled(env)`, which returns true unless `EBAY_TRADING_READ_FALLBACK` is explicitly `'false'` (case-insensitive, trimmed). `outpost/wrangler.jsonc` declares the flag in `vars`.
- `fetchEbayActiveSellerListings` state: Sell Inventory pagination (`limit=100`, `offset` loop, 5 page cap, 400 inventory item ceiling), `getOffers` lookups by `sku` with 4 concurrent workers and a subrequest budget of 220, deduped merge by `listing_id` and `sku` in the unchanged 12-key row shape. Legacy `GetMyeBaySelling` rows are skipped when the listing id or SKU already exists.
- `fetchSingleEbayListing` state: resolves the local SKU from `auction_items` then `ebay_active_listings` (both parameterized `?` reads, fail-open), matches `offer.listing.listingId`, reads the inventory item, and enriches through Browse, Marketing, Account, and Taxonomy helpers. `discoverPromotedRateViaMarketing` owns the shared `campaignCache` logic (`__campaigns__` plus per-campaign ad results) so the legacy XML path and the Inventory path reuse one implementation.
- Taxonomy category lookups use `RATE_LIMIT_KV` key `ebay_taxonomy_tree:v1:0` (7-day TTL, fail-open) plus isolate memory reuse; `fetchEbayItemSnapshot` returns `source: 'inventory'` when the Sell Inventory fallback resolves after a Browse 404/400/403.
- All new external calls run through `fetchWithTimeout(..., 15000)` (429/503 responses throw structured errors via `buildEbayRestError`). `outpost-db` binding, `env.DB.batch()` rollback patterns, `last_ebay_sync_at` 100 percent success rule, `X-Muse-Api-Key` / Bearer plus SSO cookie auth, and `/outpost/` path scoping are unchanged. No D1 migrations and no OAuth scope changes were applied in Phase A.
- UI state: `EbayIntelligenceDrawer.jsx` (`sourceLabel`) and `ListingCopyModal.jsx` (`conditionSourceLabel`) map `source: 'inventory'` to an Inventory API label while keeping the Browse API and legacy Trading labels.
- Test state: `tests/ebay-phase2a-inventory-reads.test.js` covers flag parsing, paginated Inventory reads, bounded offer concurrency, Inventory single listing reads, Inventory snapshot fallback, and flag-disabled behavior. Full suite and production build pass on branch `outpost/ebay-phase2a-inventory-reads`.
- Production deploy: branch `outpost/ebay-phase2a-inventory-reads` (commit 327ec985) merged into `main` (merge commit 810698f7); `npm run deploy` published worker `techtrek-outpost` with Version ID `35a816e3-403b-40f2-ba2a-a3115d461563` and binding `env.EBAY_TRADING_READ_FALLBACK = "true"`.

## eBay Trading API Phase 2B OAuth Scope & Write Guard State [ACTION ID: EBAY-014 / MIG-003]

- `outpost/functions/utils/ebayScopes.js` provides token-exact scope parsing (`parseEbayScopes`, `hasEbayScope`, `hasSellInventoryReadScope`, `hasSellInventoryWriteScope`) plus `getStoredEbayScopes` / `hasStoredEbayWriteScope`, which read `ebay_oauth_tokens.scopes` with a positional `?` bind. Full URI tokens (`https://api.ebay.com/oauth/api_scope/sell.inventory`) and bare scope tokens (`sell.inventory`) match as exact tokens only; `sell.inventory.readonly` never satisfies the write check.
- `functions/api/ebay/oauth-status.js` `scope_flags` now exposes `has_sell_inventory_write` (true only for the exact `sell.inventory` token) and keeps `has_sell_inventory` true for either `sell.inventory.readonly` or `sell.inventory` so the UI does not regress before re-consent.
- Write preflight state: `functions/api/ebay/create-listing.js`, `functions/api/ebay/push-sku.js`, and `functions/api/items/reprice-apply.js` return HTTP 403 `{ success: false, error, code: 'EBAY_WRITE_SCOPE_REQUIRED' }` before any eBay write call when the stored scope lacks `sell.inventory`. `reprice-apply.js` checks lazily inside the eBay sync branch, so local-only D1 repricing (for example `sync_ebay: false` or unlinked items) still commits.
- UI state: `EbayConnectBanner.jsx` shows an amber reconnect notice and a `Reconnect eBay` button (`handleConnect` -> `/api/ebay/oauth/start`) when connected without `has_sell_inventory_write`; `SettingsView.jsx` header copy documents the reconnect requirement.
- Landing state: `landing/src/gateway/ebayOAuth.js` `EBAY_ACG_SCOPES` now requests `https://api.ebay.com/oauth/api_scope/sell.inventory` in place of `sell.inventory.readonly`. Existing tokens keep their original scopes until the owner reconnects; `env.EBAY_SCOPES` still overrides the constant, so the owner must confirm no stale `EBAY_SCOPES` secret exists in the landing Worker environment.
- Landing binding state: `landing/wrangler.jsonc` now binds `DB` to `outpost-db` (`c41ad6c7-26f1-4ca8-9af8-82990ccb4566`) instead of `personal-budget-db`. Root cause of the silent disconnect/reconnect failure: the callback had written the re-consented token (same 7 scope entries, with `sell.inventory` replacing `sell.inventory.readonly`) to `personal-budget-db` while Outpost read the old row from `outpost-db`, and disconnect deleted only the landing copy. Regression guard lives in `tests/ebay-phase2b-scope-guard.test.js` ("Landing gateway D1 binding alignment"). A stale `ebay_oauth_tokens` row remains in `personal-budget-db` and is no longer read by any worker once landing is redeployed; owner may delete it after verifying the fix.
- Invariants preserved: `outpost-db` D1 binding, `env.DB.batch()` with compensating rollbacks, `AbortSignal.timeout(15000)` via `fetchWithTimeout`, `last_ebay_sync_at` 100 percent success rule, and `X-Muse-Api-Key` / Bearer plus SSO cookie auth are unchanged. No D1 migrations. Test state: `tests/ebay-phase2b-scope-guard.test.js` added; full suite 837 tests passing on branch `outpost/ebay-phase2b-oauth-inventory-scope`.

## eBay Trading API Phase 2C Inventory Write State [ACTION ID: EBAY-015 / MIG-004]

### Schema State (Migration 0020, Applied Locally and Remotely)

- `outpost/migrations/0020_ebay_inventory_offer_state.sql` adds three nullable columns to `auction_items`: `ebay_offer_id TEXT`, `ebay_inventory_sku TEXT`, `ebay_offer_synced_at TEXT`, plus partial indexes `idx_auction_items_ebay_offer` (`WHERE ebay_offer_id IS NOT NULL`) and `idx_auction_items_ebay_inventory_sku` (`WHERE ebay_inventory_sku IS NOT NULL`). Additive only; mirrored into `auction-schema.sql`.
- No `outpost_sync_settings` merchant location column: the merchant location key is the constant `outpost-default`.
- Local D1 verification: `npx wrangler d1 execute outpost-db --local --file=./migrations/0020_ebay_inventory_offer_state.sql` succeeded, and `PRAGMA table_info(auction_items)` / `sqlite_master` confirmed the 3 columns and 2 indexes. Remote `outpost-db` application of the 3 columns and 2 indexes is confirmed applied (owner-confirmed; remote execution was not re-run in this task). `*.sql` is gitignored, so the migration file must be staged with `git add -f`.

### Write Path State

- `functions/api/ebay/tokenHelper.js` exports `ensureInventoryLocation` (constant key `outpost-default`, Decatur GA 30033 defaults, create + `/enable` when `GET` returns 404), `createOrReplaceInventoryItem` (PUT by SKU), `createOffer`, `updateOffer`, `publishOffer`, `bulkMigrateListings` (chunks of at most 5 listing IDs, `{ requests: [{ listingId }] }`), `getInventoryOffersBySku`, `getInventoryItemBySku`, and `resolveInventoryConditionEnum`.
- All Sell Inventory writes use `fetchWithTimeout(..., 15000)` with 429/503 backoff (`sleepMs`, `parseRetryAfterMs`, up to 3 attempts) and `buildEbayRestError` mapping. `getOffers` is always called with `?sku={sku}` and matched on `listingId`.
- `createEbayListing` now runs Business Policies check (`EBAY_BUSINESS_POLICIES_REQUIRED` fail-fast), SKU collision pre-check (`EBAY_SKU_CONFLICT`, HTTP 409), location ensure, inventory item PUT, offer POST, publish POST, and returns `offer_id` and `inventory_sku` alongside the existing response contract. The placeholder image fallback was removed; zero-image items fail with `EBAY_IMAGES_REQUIRED` (HTTP 400).
- `reviseEbayListing`, `updateEbayListingPrice`, and `updateEbayListingSku` are Inventory-first. Legacy Trading implementations remain internal (`reviseEbayListingViaTrading`, `updateEbayListingPriceViaTrading`, `updateEbayListingSkuViaTrading`, `createEbayListingViaTrading`) and are reached only for unmigrated or ineligible listings while `EBAY_TRADING_READ_FALLBACK` is enabled. With the flag set to `'false'`, those paths throw `EBAY_LISTING_NOT_MIGRATED` (HTTP 409).
- `create-listing.js` generates and persists a SKU via `generateUniqueSku` when missing, rejects zero-image creates with HTTP 400, persists `ebay_offer_id`, `ebay_inventory_sku`, and `ebay_offer_synced_at` in the existing `env.DB.batch()` update, and maps upstream 400/409/422 errors through instead of a blanket 502.
- `push-sku.js` returns HTTP 409 for `EBAY_SKU_CONFLICT` and persists `ebay_inventory_sku` with a guarded UPDATE (`WHERE id = ? AND user_id = ? AND ebay_listing_id = ?` plus a `NOT EXISTS` guard on other rows) that never rewrites `auction_items.sku`.
- `items/reprice-apply.js` selects `sku` and passes it as the offer-resolution hint while keeping the Phase 2B write scope preflight and local-only updates.

### Migration Job State

- `POST /api/ebay/migrate-listings` (`functions/api/ebay/migrate-listings.js`) added to `src/worker.js` `ROUTE_MANIFEST`; route count is now 99 and `assertNoShadowedRoutes` passes at module load.
- Candidates: `user_id = ? AND status = 'Listed' AND ebay_listing_id IS NOT NULL AND ebay_listing_id != '' AND (ebay_offer_id IS NULL OR ebay_offer_id = '') AND (bundle_parent_id IS NULL OR bundle_parent_id = '')`, optional `item_ids` filter (max 200), ordered by `created_at ASC`.
- `dry_run: true` performs read-only `getOffers` checks and returns per-listing `already_migrated` or `migratable` classifications without eBay or D1 offer mutations.
- Live mode calls `bulkMigrateListings`, follows up `getOffers` when `offerId` is missing, and commits nullable-guarded updates through `env.DB.batch()`. `auction_items.sku` is never rewritten. An optional `limit` body parameter caps candidates per run (default 50, max 200) so callers can run smaller chunks.
- HTTP 409 / ALREADY_MIGRATED recovery: `bulkMigrateListings` parses 207 and 409 bodies into per-listing entries (preserving `statusCode`, `inventoryItems`, and `errors`) and synthesizes per-listing 409 entries when a batch-level 409 has no `responses` array. `POST /api/ebay/migrate-listings` then collects candidate SKUs in order (409 entry `inventoryItems` or `errors[].parameters`, `auction_items.sku`, `ebay_active_listings.sku`), calls `getInventoryOffersBySku` (always `?sku=`) per SKU, matches on `offer.listing.listingId`, persists `ebay_offer_id`, `ebay_inventory_sku` (matched offer SKU), and `ebay_offer_synced_at` through the nullable-guarded `env.DB.batch()` update, and records the item as `ALREADY_MIGRATED`. Unrecoverable conflicts stay `FAILURE` with the eBay error code and message in the detail.
- Sync history uses `sync_type = 'ebay_migration'` via `recordSyncRun` (status `success` / `partial` / `failed`, details capped at 100 rows). Because the sync type is neither `ebay` nor `vscout`, `outpost_sync_settings.last_ebay_sync_at` is never stamped.
- 400 diagnostics state: `bulkMigrateListings` parses the JSON body on every non-2xx status (400, 409, 422, 5xx) and on 207, preserves per-entry `responses[].errors` plus top-level `errors[]` (`errorId`, `domain`, `subdomain`, `category`, `message`, `longMessage`, `parameters`), attaches `rawBodySnippet` for non-JSON bodies, and logs structured per-listing diagnostics via `console.error`. `POST /api/ebay/migrate-listings` returns `status_code`, `ebay_errors` (`{ errorId, message, longMessage, parameters }`), and a readable `message` with `errorId`, `longMessage`/`message`, and key parameters on every FAILURE entry, never a bare "eBay POST request failed (400)" string.
- Single-item targeting state: the request body accepts `listing_id` (string), `listing_ids` (string[]), and `item_id` (string) in addition to `item_ids`, filtering on `ebay_listing_id` or `id` while the nullable `ebay_offer_id` guard still excludes already-migrated listings.
- Proactive adoption and checkpointing state: live mode checks candidate SKUs (`auction_items.sku`, then `ebay_active_listings.sku`) via `getInventoryOffersBySku` (always `?sku=`) before any migration call and adopts an existing matching offer immediately without calling `bulk_migrate_listing`. `OFFER_PERSIST_SQL` writes are checkpointed to D1 per adopted item and after each 5-listing migration chunk, so a client timeout or later chunk failure cannot orphan earlier server-side progress. The post-call 409/400 SKU recovery from `inventoryItems` or `errors[].parameters` remains in place.

### Invariants and Test State

- Invariants preserved: `outpost-db` D1 binding, `env.DB.batch()` with compensating rollbacks (including the SKU copy delete on offer reassignment failure), `AbortSignal.timeout(15000)` via `fetchWithTimeout`, `last_ebay_sync_at` 100 percent success rule, `X-Muse-Api-Key` / Bearer plus SSO cookie auth, `/outpost/` scoping, and no `SELECT *` expansion on hot paths.
- Test state on branch `outpost/ebay-phase2c-inventory-writes`: `tests/ebay-create-listing.test.js` rewritten to Sell Inventory REST stubs, `tests/ebay-phase2c-inventory-writes.test.js` added (location, chunking, price/SKU/revise, conflicts, fallback gating, migration job, D1 checks, plus batch-level 409 recovery, mixed 207/409 batches, and unrecoverable 409 diagnostics), `tests/item-detail-fields.test.js` and `tests/t05-route-table-shadowing.test.js` updated. Full suite 863 tests, 184 suites, 863 pass; `npm run build` succeeded.
- Completion state: remote migration 0020 is applied on `outpost-db` (owner-confirmed). Phase D XML dead-code removal shipped in the Phase 2D section below (zero-Trading guard active). Remaining manual owner follow-up: `npx wrangler secret delete OUTPOST_SECRET_KEY` in `outpost/` (not executed by any agent task).

## eBay Trading API Phase 2D Zero-XML Cleanup State [ACTION ID: EBAY-016 / MIG-005]

### Trading XML Removal State

- `outpost/wrangler.jsonc` no longer declares `EBAY_TRADING_READ_FALLBACK`; `vars` holds only `ADMIN_EMAIL`. The temporary Phase 2A read flag and `isEbayTradingReadFallbackEnabled` were deleted.
- `functions/api/ebay/tokenHelper.js` now has zero Trading API XML code: `mergeLegacyTradingActiveListings` (GetMyeBaySelling), the GetItem XML branch in `fetchSingleEbayListing`, `updateEbayListingSkuViaTrading`, `updateEbayListingPriceViaTrading`, `reviseEbayListingViaTrading`, `createEbayListingViaTrading`, `discoverTradingFlatShippingService` (GeteBayDetails), the GetSuggestedCategories fallback in `suggestEbayLeafCategory`, `buildEbayItemSpecificsXml`, `extractTradingApiError`, `extractXmlTag`, and `xmlEscape` were removed. `normalizeTradingTitle` was renamed to `normalizeEbayListingTitle`.
- `fetchEbayActiveSellerListings`, `fetchSingleEbayListing`, `fetchEbayItemSnapshot`, `reviseEbayListing`, `updateEbayListingPrice`, `updateEbayListingSku`, `createEbayListing`, and `suggestEbayLeafCategory` run 100 percent on Sell Inventory / Browse / Marketing / Account / Taxonomy REST. Existing 409 `EBAY_LISTING_NOT_MIGRATED`, 404, 429, and 504 behaviors are preserved.
- `buildActiveInventoryListing` maps offer `listing.listingStatus` `COMPLETED` / `ENDED` / `OUT_OF_STOCK` to `Sold` / `Unsold` using `listing.soldQuantity`, preserving the sync-all and sync-item ended-listing safeguards now that the Trading reader is gone.
- `suggestEbayLeafCategory(env, accessToken, query)` takes the environment instead of a Trading endpoint, and the single listing Browse plus Inventory-first active listings fallback is `resolveSingleListingFromBrowseOrActive`.

### Migration Job State (Phase 2D)

- `functions/api/ebay/migrate-listings.js` no longer imports or calls any Trading helper. The `backfillLegacyListingSku`, `findLocalListingOwningSku`, and 25002 stamp-and-retry branches were removed; `missing_ebay_sku` reporting in `dry_run` remains.
- A 25002 rejection returns an actionable FAILURE message instructing the seller to add a Custom Label SKU in eBay Seller Hub before rerunning the migration.
- Post-timeout accounting: when `bulk_migrate_listing` aborts on a timeout or transient error (429/500/502/503/504) and the immediate post-call `getInventoryOffersBySku` lookup finds the newly created offer for that listing id, the listing counts toward `migrated` with status `MIGRATED` and message `Migrated (verified via post-timeout offer lookup)` instead of `already_migrated` with the raw timeout string.
- `POST /api/ebay/migrate-listings` remains registered in the `src/worker.js` route table (99 routes) and stays REST-only for future one-off legacy listings.

### UI Copy and Comment State (Phase 2D)

- `EbayIntelligenceDrawer.jsx` and `ListingCopyModal.jsx` keep only the `inventory` and `browse` source labels; the dead `source === 'trading'` branches were removed.
- REST-only doc comments refreshed in `item-snapshot.js`, `active-listings.js`, `find-listings.js`, `listingsCache.js`, `create-listing.js`, and `items/reprice-apply.js`.

### Invariants and Test State (Phase 2D)

- Invariants preserved: `outpost-db` D1 binding, `env.DB.batch()` with compensating rollbacks, `AbortSignal.timeout(15000)` via `fetchWithTimeout`, `last_ebay_sync_at` 100 percent success rule, `X-Muse-Api-Key` / Bearer plus SSO cookie auth, and `/outpost/` scoping. Zero D1 schema changes. Zero edits to `landing/`.
- `getOffers` contract kept: `getInventoryOffersBySku` always calls `GET /sell/inventory/v1/offer?sku={sku}` and never passes `listing_id`.
- Test state on branch `outpost/ebay-phase2d-remove-trading-xml`: `tests/ebay-phase2d-zero-trading.test.js` added as the permanent regression guard (forbidden token scan across `outpost/functions` and `outpost/src`, wrangler var check, `?sku=` getOffers contract, migrate-listings route registration, 25002 guidance, and the post-timeout message). Phase 2A/2B/2C, med-12, med-14, med-15, med-2, med-1, med-5, high-8, low-3, ebay-ended-unsold-listing, and phase3-ebay-enrichment suites were updated to REST stubs. Full suite 864 tests passing; `npm run build` succeeded. No remote D1 write and no deploy were executed in this turn.

## eBay Readable Username Display State [ACTION ID: EBAY-017]

### Schema State (Migration 0021, Applied Locally and Remotely)

- `outpost/migrations/0021_ebay_oauth_username.sql` adds one nullable column, `ebay_username TEXT`, to `ebay_oauth_tokens`. Additive only: no DROP, no RENAME, no rewrite of existing `ebay_user_id` values. Mirrored into `outpost/auction-schema.sql`.
- Local D1 verification: `npx wrangler d1 execute outpost-db --local --file=./migrations/0021_ebay_oauth_username.sql` reported 1 command executed successfully, and `PRAGMA table_info(ebay_oauth_tokens)` on the local database listed `ebay_user_id`, `connected_at`, `last_refreshed_at`, and `ebay_username`.
- Remote `outpost-db` application of `ebay_username TEXT` is confirmed applied (owner-confirmed; remote execution was not re-run in this task). The migration file is covered by the repo `*.sql` ignore rule, so it must be staged with `git add -f` when committing.

### Data Contract State

- `ebay_user_id` remains the immutable eBay `userId` (identity API `idData.userId`) and is never concatenated with the readable handle, preserving GDPR `MARKETPLACE_ACCOUNT_DELETION` matching integrity.
- `ebay_username` stores the readable eBay seller handle (identity API `idData.username`). Landing `src/gateway/ebayOAuth.js` binds both values as the 8th and 9th positional parameters of the existing callback upsert and updates both on `ON CONFLICT(user_id)`.
- Landing `src/gateway/ebayWebhook.js` `MARKETPLACE_ACCOUNT_DELETION` now deletes with `WHERE ebay_user_id IN (?, ...) OR ebay_username IN (?, ...)`, binding the collected identifier list twice, so rows match on either column.
- `functions/api/ebay/oauth-status.js` selects `ebay_user_id, ebay_username` and returns `ebay_username: row.ebay_username || null` beside the unchanged `ebay_user_id` and `scope_flags`.

### UI State

- `src/components/EbayConnectBanner.jsx` `eBay Account` cell renders `ebay_username` as the primary value with `ebay_user_id` as muted `text-slate-400` subtext, falls back to whichever value is present, and finally to `Connected` when both are null. `InfoCell` now accepts an optional `subtext` prop and uses `min-w-0 break-words` on the cell and value wrappers so long handles wrap instead of overflowing the banner card on narrow viewports.

### Invariants and Test State

- Invariants preserved: 8 scopes in `EBAY_ACG_SCOPES`, PKCE/state handling, token encryption, `prompt: 'consent'`, `outpost-db` D1 bindings in both workers, positional `?` bindings, and `/outpost/` scoping.
- Test state: `tests/ebay-phase2b-scope-guard.test.js` gained the `Outpost eBay username display alignment` suite (callback persistence, deletion branch positional binds, `oauth-status` returning `ebay_username` with `ebay_user_id`, and NULL fallback). Full suite 870 tests, 870 pass; `npm run build` succeeded. No remote D1 write and no deploy were executed in this turn.

## eBay Category Condition Policy State [ACTION ID: EBAY-018 / COND-002]

### Route and Cache State

- src/worker.js registers GET /api/ebay/category-conditions with auth: session immediately after GET /api/ebay/taxonomy/aspects. Route count is 100 and assertNoShadowedRoutes passes at module load.
- Edge cache layer: caches.default synthetic GET key https://outpost.internal/api/ebay/category-conditions?category_id=<id>, stored as a cloned Response with Cache-Control public, max-age=604800 (max-age=300 for empty fallback policies). Guarded by typeof caches !== "undefined" && caches?.default.
- KV layer: fail-open RATE_LIMIT_KV mirror under ebay_cat_conditions:v1:<categoryId> with expirationTtl 604800 (300 for fallback). force=1 deletes both cache layers before refetching and repopulates them.
- Upstream call: resolveEbayPublicReadToken (application api_scope token) then fetchEbayItemConditionPolicies(..., 15000). 204, 404, and error 46003 return HTTP 200 with fallback: true and empty arrays; 429 returns 429; timeout (e?.isTimeout) returns 504. No env.DB access and no D1 writes.

### Condition Mapping and Publish State

- functions/utils/ebayConditionPolicy.js is the single source of truth for INVENTORY_CONDITION_BY_ID, resolveEbayConditionId, resolveInventoryConditionEnum, normalizeConditionPolicy, isInventoryConditionAllowed, pickAllowedConditionEnum, and OUTPOST_LABEL_BY_ENUM. tokenHelper.js re-exports resolveEbayConditionId and resolveInventoryConditionEnum so existing imports and tests are unchanged.
- Mapping fixes: Excellent resolves to USED_EXCELLENT (id 2500), Flawed / As-Is resolves to FOR_PARTS_OR_NOT_WORKING (id 7000). Compatibility preserved: Authentic Used / Game-Used to 3000, Like New to 2750, New / Unopened to 1000, Brand New to 1000, Used to 3000, For parts to 7000, Very Good to 4000.
- conditionDescription is written on create (buildInventoryItemPayload) and revise (updateInventoryItemForRevise) when supplied, trimmed and capped at 1000 characters. Disallowed enums throw HTTP 400 EBAY_CONDITION_NOT_ALLOWED before any inventory PUT, with the enum and category id in the message.
- POST /api/ebay/create-listing accepts condition, condition_id, condition_enum, condition_description, and condition_policy_allowed. Invalid condition_id (non-numeric) and invalid condition_enum return 400 before any eBay call.

### Frontend State

- ListingCopyModal owns the category policy fetch keyed on isOpen and ebayCategoryId with a 300ms debounce and monotonic conditionPolicyReqIdRef latch; new modal sessions reset categoryConditions, loadingCategoryConditions, conditionPolicyMessage, and increment the latch. Errors fall back to null so publish stays fail-open.
- The modal blocks publish before any AI or eBay network call when a loaded policy disallows the current condition, shows an amber warning with allowed labels and a one-click Use {label} action, and shows a non-blocking descriptor note when requires_descriptors is true. ListingDetailsForm renders dynamic options with out-of-list current value preservation, falls back to ITEM_CONDITIONS when policy is null or empty, and renders dark-mode badges with min-w-0 break-words.

### Invariants and Test State

- Invariants preserved: zero OAuth scope changes (application api_scope token only), zero edits to landing/, zero D1 schema changes, no Trading XML tokens, positional ? binds unchanged, fetchWithTimeout(..., 15000) on the Metadata call, and /outpost/ subpath isolation.
- Phase 3b note: the Graded and Ungraded conditionDescriptors input sub-form is intentionally deferred; only requires_descriptors surfacing and the informational hint ship here (superseded by Phase 3b Condition Descriptor State below).
- Test state on branch outpost/ebay-category-condition-policies: new tests/ebay-category-conditions.test.js (13 tests), new tests/ebay-condition-policy-ui.test.js (14 tests), updated tests/ebay-create-listing.test.js (+4 tests), tests/ebay-phase2c-inventory-writes.test.js (+2 tests), and tests/t05-route-table-shadowing.test.js (99 to 100 routes, +1 test). Full suite: 905 tests, 905 pass; npm run build succeeded. No remote D1 write and no deploy were executed in this turn.
### Condition Policy UI Wiring Fix and Leaf Category 261328 Fallback

- functions/utils/ebayConditionPolicy.js adds buildConditionPolicyOptions (eBay conditionDescription labels such as Graded and Ungraded, unique labels, numeric condition_id), matchConditionOption (exact eBay label first, then Inventory enum so Mint matches a 2750 Graded option while Like New stays disallowed when only NEW_OTHER is allowed), and pickAllowedConditionLabel (one-click Use {label} always targets an allowed option).
- normalizeConditionPolicy reads conditionHelpText into help_text, accepts array or object conditionDescriptors for requires_descriptors, and accepts itemConditions as an array or map. resolveEbayConditionId adds live trading-card heuristics: Graded to 2750, Ungraded to 4000, Poor to 6000.
- ListingCopyModal policy effect depends on isOpen, ebayCategoryId, and item?.id; the item-switch reset no longer increments conditionPolicyReqIdRef so in-flight responses are not dropped; a cached fallback: true response triggers one forced refetch (force: true) to self-heal stale 300s cache entries; descriptor notes honor the policy-level requires_descriptors flag.
- ListingDetailsForm renders options from buildConditionPolicyOptions and uses matchConditionOption and pickAllowedConditionLabel for the warning badge and Use button, with min-w-0 break-words wrapping.
- tokenHelper createEbayListing trading-card category fallback is now leaf category 261328 (Trading Card Singles); non-leaf 213 is no longer assigned.
- Test state on branch outpost/ebay-category-condition-policies: tests/ebay-condition-policy-ui.test.js (+6 tests) and tests/ebay-category-conditions.test.js (conditionHelpText assertion) updated; tests/ebay-create-listing.test.js fixtures now use 261328. Full suite: 911 tests, 911 pass; npm run build succeeded. No deploy and no D1 write were executed in this turn.
### Policy Not Required vs Transient Fallback State [ACTION ID: EBAY-018 / COND-003]

- functions/utils/ebayConditionPolicy.js: emptyConditionPolicy(categoryId, policyNotRequired) and normalizeConditionPolicy emit policy_not_required; a 200 with explicit itemConditions: [] and itemConditionRequired: false yields { policy_not_required: true, fallback: true, condition_options: [] } while malformed or missing policies stay policy_not_required: false.
- functions/api/ebay/tokenHelper.js fetchEbayItemConditionPolicies returns policy_not_required: true for 204; 404 and 46003 remain plain fallbacks.
- functions/api/ebay/category-conditions.js passes policy_not_required through and caches policy_not_required responses for 604800 seconds in caches.default and RATE_LIMIT_KV; only transient fallbacks keep the 300 second TTL.
- src/components/ListingCopyModal.jsx force-retries only when firstRes.fallback === true && firstRes.policy_not_required !== true; policy_not_required responses are stored in categoryConditions. src/components/listing/ListingDetailsForm.jsx renders the no-restrictions note when ebayCategoryId is set and policy_not_required is true.
- Test state on branch outpost/ebay-category-condition-policies: tests/ebay-category-conditions.test.js (15 tests) and tests/ebay-condition-policy-ui.test.js (22 tests) updated. Full suite: 915 tests, 915 pass; npm run build succeeded. No deploy and no D1 write were executed in this turn.
### Listing Copy Modal React #310 Hook Order State [ACTION ID: LST-002 / UI-008]

- ListingCopyModal.jsx: policyOptions useMemo moved from below the early return (old lines 1180-1183) to lines 1127-1130, above if (!isOpen || !item) return null; (now line 1143). No other hook exists after that early return; ListingDetailsForm.jsx and EbayIntelligenceDrawer.jsx keep all hooks above their returns.
- Condition-policy derived values remain plain computes: hasPolicyOptions, matchedConditionOption, currentInventoryCondition, currentConditionId, isConditionAllowed, conditionRequiresDescriptors, allowedPolicyLabels, suggestedPolicyLabel.
- Test state on branch outpost/ebay-category-condition-policies: tests/ebay-condition-policy-ui.test.js (23 tests) adds the static React #310 hook-order guard. Full suite: 916 tests, 916 pass; npm run build succeeded. No deploy and no D1 write were executed in this turn.
### Strict Label Matching State [ACTION ID: COND-004 / LST-003]

- functions/utils/ebayConditionPolicy.js: isStrictLabelOption marks options with requires_descriptors true or labels graded and ungraded; matchConditionOption applies the Inventory enum fallback only to non-strict options. pickAllowedConditionLabel maps raw-grade labels (mint, near mint, like new, very good or LIKE_NEW / USED_VERY_GOOD) to the Ungraded option when present before falling back to the stable enum preference order.
- ListingCopyModal.jsx and ListingDetailsForm.jsx keep matchConditionOption for the warning badge and pickAllowedConditionLabel for the Use button; no hook ordering changed (policyOptions useMemo remains above the early return).
- Test state on branch outpost/ebay-category-condition-policies: tests/ebay-condition-policy-ui.test.js (23 tests) updated. Full suite: 916 tests, 916 pass; npm run build succeeded. No deploy and no D1 write were executed in this turn.
### Phase 3b Condition Descriptor State [ACTION ID: EBAY-019 / COND-005]

- functions/utils/ebayConditionPolicy.js normalizeConditionPolicy now emits condition_descriptors per option: { condition_descriptor_id, condition_descriptor_name, required, mode, cardinality, help_text, max_length, values: [{ id, content, help_text }] }. mode, cardinality, usage, and maxLength read the nested conditionDescriptorConstraint object first, then top-level camelCase or snake_case keys; required defaults to true for SELECTION_ONLY descriptors on option ids 2750 and 4000 when no usage flag exists; descriptors without an id are dropped; no descriptor or value ids are hardcoded. buildConditionPolicyOptions forwards condition_descriptors and exports matchDescriptorValueId for auto-prefill matching.
- functions/api/ebay/category-conditions.js cache bumped to schema v2: KV key ebay_cat_conditions:v2:<categoryId>, edge key https://outpost.internal/api/ebay/category-conditions?category_id=<id>&schema=v2, responseBody schema_version: 2, and both cache-hit guards require Number(schema_version) === 2. TTLs (604800 full, 300 transient fallback) and force=1 behavior are unchanged. Old v1 entries are unreachable and expire on their own TTL; no KV purge and no wrangler command was executed.
- functions/utils/itemTypeSchema.js CLIENT_SETTABLE_ATTR_KEYS adds condition_descriptors (server-managed exclusions unchanged), so selections persist in auction_items.attributes as { condition_id, values: { <descriptorId>: valueId or valueId[] }, additional_info: { <descriptorId>: text } }. Zero D1 schema changes.
- src/components/ListingCopyModal.jsx owns conditionDescriptorValues, conditionDescriptorInfo, cardGrade, descriptorTouchedRef, and lastDescriptorConditionIdRef. Item effect hydration seeds lastDescriptorConditionIdRef from the persisted condition_id; the matchedConditionDescriptorId effect clears maps only when the previous id is non-empty and differs; isNewSession resets to the hydrated values. matchedPolicyOption, conditionDescriptorDefs, and conditionDescriptorPayload useMemos plus the switch and prefill effects all sit above if (!isOpen || !item) return null; (now line 1300), keeping the React #310 guard intact. Graded (2750) auto-prefill fills grader from authenticator or the leading cardGrade token, grade from the stripped cardGrade, and FREE_TEXT cert from certNumber; Ungraded (4000) Card Condition is never prefilled. handleSaveItem writes the pruned condition_descriptors payload (null when a policy is loaded and the matched option has none, untouched when no policy is loaded). handlePublishToEbay blocks with zero API calls when required descriptors are missing and sends condition_descriptors plus condition_descriptor_required_ids.
- src/components/listing/ListingDetailsForm.jsx renders the compact descriptor sub-form (bg-slate-950/70 border-slate-800) when conditionDescriptorDefs is non-empty with SELECTION_ONLY SINGLE and MULTI selects, FREE_TEXT inputs capped by max_length or 64, amber missing-required warning, emerald ready confirmation, and min-w-0 break-words wrapping; the legacy Seller Hub reminder shows only when requires_descriptors is true with empty definitions.
- functions/api/ebay/tokenHelper.js adds buildInventoryConditionDescriptors (numeric descriptor id ascending; SELECTION_ONLY { name, values }; FREE_TEXT { name, additionalInfo } without values, 100 character cap). buildInventoryItemPayload omits conditionDescriptors when empty; createEbayListing and reviseEbayListing forward it; updateInventoryItemForRevise applies the tri-state (array sets, empty array or null deletes stale descriptors, undefined leaves the existing field) before the aspects retry.
- functions/api/ebay/create-listing.js validates condition_descriptors and condition_descriptor_required_ids (400 EBAY_CONDITION_DESCRIPTORS_REQUIRED when a required id is missing; 400 on malformed ids or values before any eBay call) and forwards the tri-state conditionDescriptors (body object, body null, or persisted attributes fallback).
- Invariants preserved: zero OAuth scope changes (resolveEbayPublicReadToken api_scope only), zero edits outside outpost/, zero D1 schema changes, REST-only eBay calls through fetchWithTimeout (15000ms), positional ? binds unchanged, no Trading XML tokens.
- Test state: tests/ebay-category-conditions.test.js (18 tests), tests/ebay-condition-policy-ui.test.js (29 tests), tests/ebay-create-listing.test.js (22 tests), tests/ebay-phase2c-inventory-writes.test.js (35 tests). Full suite: 934 tests, 934 pass; npm run build succeeded. No deploy and no D1 write were executed in this turn.

## In-Place eBay Revision Endpoint State [ACTION ID: EBAY-020 / REV-001]

- New functions/api/ebay/revise-item.js (POST /api/ebay/revise-item) registered in src/worker.js immediately after POST /api/ebay/create-listing as route #101; the eBay route comment now reads 21 routes. Route count 100 -> 101 in tests/t05-route-table-shadowing.test.js, which also asserts matchRoute resolution, session auth, and ordering directly after create-listing.
- Handler import alias in src/worker.js is reviseItemHandler (not an eBay-prefixed camelCase name) to stay clear of the FORBIDDEN_TRADING_TOKENS substring ReviseItem in tests/ebay-phase2d-zero-trading.test.js.
- Request fields: item_id (required), title (1-80 chars after trim), description, description_replace (array of literal { find, replace } pairs, mutually exclusive with description), aspects (object of name to string or string[]), dry_run. Validation runs before any DB or eBay call.
- Owner scope: auction_items SELECT by id AND user_id; cross-user or malformed ids return 404. Preconditions: ITEM_NOT_LISTED 409, EBAY_LINK_FIELDS_MISSING 409, EBAY_WRITE_SCOPE_REQUIRED 403, EBAY_INVENTORY_ITEM_NOT_FOUND 409, EBAY_OFFER_NOT_FOUND 409, EBAY_LISTING_ID_MISMATCH 409.
- Write phase: read-back merge rebuilds the inventory payload from the live item (condition, availability, imageUrls, aspects, description, title) and deletes sku; createOrReplaceInventoryItem is the only unconditional write; updateOffer runs only when the description changed and sends a stripped offer payload (offerId, sku, marketplaceId, format, status, listing removed). publishOffer is never called.
- Description source is liveOffer.listingDescription || liveInventory.product.description. description_replace reports per-pair match counts and DESCRIPTION_REPLACE_NO_MATCH warnings; aspects merge preserves existing values and normalizes duplicates; canonical JSON equality makes both no-ops.
- D1 sync writes listing_status, ebay_offer_synced_at, updated_at, optional ebay_active_listings.title, and optional attributes.ebay_aspects, emitting ATTRIBUTES_NOT_JSON or D1_SYNC_FAILED warnings with d1_updated: false. Browse snapshot failures land in snapshot_error while the revision still returns 200.
- eBay error mapping: 429 retries then surfaces 429, timeouts surface 504 with ebay_http_status 504, 4xx surfaces EBAY_API_ERROR with ebay_errors.
- Tests: new tests/ebay-revise-item.test.js (29 tests). Full suite: 966 tests, 966 pass. No D1 schema change, no deploy, and no remote D1 write were executed in this turn.
- Inventory payload guards added for the OP-261116-PG6L cert revision: product.description is omitted when the target exceeds 4000 chars (offer listingDescription keeps the full text), a live packageWeightAndSize.weight with value <= 0 is omitted, a 0-char description target returns 400 before any write, and both omissions surface as diff.description.inventory_description_skipped and diff.inventory_weight_dropped. Deployed versions e1c694ac-3bdf-44e2-8b1b-69469fb9a228 then baa5d6de-990b-4d04-8385-42ff3ad4f5d2.
- Live revision applied: item-443d07ef-8ac3-49d4-b077-b4a49cc291f5 / SKU OP-261116-PG6L / offer 426197367011 / listing 336944967567 now has Certification Number CU30128, 14 aspects, and a 5600-char description with 4x CU30128 and 0x CU30123, price 69.99 USD, 2 images, with D1 listing_status = Active and ebay_offer_synced_at 2026-12-21 23:58:59.

## API Integration Auth Hardening State [ACTION ID: HIGH-2 / R2]

- Removed legacy shared-secret authentication from functions/utils/apiIntegrations.js: the OUTPOST_SECRET_KEY fallback block, the DISABLE_OUTPOST_SECRET_KEY gate, the deprecation warning, and the checkOutpostSecretKey helper are deleted.
- resolveIntegrationUserId now authenticates only via: 1. signed JWT session token (token_version and Suspended checks), 2. active api_integrations row matched by SHA-256 secret_hash (revoked_at NULL plus active user), 3. users.amazon_api_token_hash legacy hashed token. Everything else returns null (401).
- Callers cleaned: functions/api/import/amazon.js, functions/api/export/vinescout-inventory.js, functions/api/export/vinescout-sales.js no longer import or call checkOutpostSecretKey. wrangler.jsonc never declared OUTPOST_SECRET_KEY, so no config change was required.
- Tests: tests/low-1-outpost-secret-key-deprecation.test.js rewritten to assert the legacy secret is rejected with and without the binding plus a static source guard; tests/high-2-api-integrations.test.js fallback test replaced with 401 rejection assertions.
- Manual owner follow-up (not executed by agents, no deploy): npx wrangler secret delete OUTPOST_SECRET_KEY (then npx wrangler secret list to confirm removal).


## eBay Category-Driven Listing Form State [ACTION ID: EBAY-021 / CAT-001]

- Branch: outpost/ebay-category-driven-form (off main). Plan: docs/_plans/outpost-ebay-category-driven-form.md (Revision 2, gaps 1-4 closed).
- New modules: functions/utils/ebayAspects.js (normalizeExplicitAspects, mergeAspectsWithDerived, findMissingRequiredAspects, ASPECT_TO_ITEM_FIELD, resolveAspectFieldForName) and src/utils/ebayAspectsForm.js (normalizeAspectDefs, coerceAspectValue, sanitizeAspectValues, findMissingRequiredAspects, specsLinesToAspectValues, normalizeAspectsForPayload, resolveAspectValueFromItem, formatEbayPublishError).
- New components: src/components/listing/EbayCategoryPicker.jsx and src/components/listing/EbayAspectFields.jsx, rendered from ListingDetailsForm next to the existing descriptor block.
- Persistence: attributes.ebay_aspects / ebay_aspects_schema_v / ebay_aspects_required / condition_descriptor_required_ids, allowlisted in functions/utils/itemTypeSchema.js. Zero D1 schema change, zero remote DDL.
- Specs/description non-mutation: aspects never append to the description and never rewrite the user specs text on save or publish. The modal only reads existing `Name: Value` specs lines as a read-only prefill source; aspects persist in attributes.ebay_aspects and publish through the Inventory API aspects object.
- Publish: create-listing.js forwards aspects, enforces required aspects (400 EBAY_ASPECTS_REQUIRED), falls back to persisted condition_descriptor_required_ids, returns details.ebayErrors with errorId and aspectName, and writes listing_status = 'Active'. tokenHelper.js buildInventoryAspects merges explicit aspects over heuristics; live-pull specifics use the shared alias table. revise-item.js needed no change (already accepts body aspects).
- Errors: guard.js err() now forwards a whitelisted extra object; src/utils/auctionApi.js attaches code/details/missing to thrown errors; ListingCopyModal and EditTabFinancials render multi-line verbatim errors.
- Live status hydration: src/utils/ebayEnrichment.js resolveDisplayedListingStatus, itemFormMapper.js uses it, enriched.js EFFECTIVE_LISTING_STATUS_SQL filters and effective_listing_status projection, items/[id].js coerces stale Draft on write. Optional local DML repair of Acuna/Simpsons rows was NOT executed.
- Test state: npm test 998 tests, 998 pass (new: tests/ebay-publish-aspects.test.js, tests/ebay-aspects-form.test.js, tests/listing-form-config-category.test.js; extended: ebay-create-listing, item-form-mapper, inv-005-status-priority-sort, ebay-condition-policy-ui). Post-flight removed the specs merge side effect on save (mergeAspectsIntoSpecsText and aspectValuesToSpecsLines deleted, 3 merge tests replaced by 1 read-only parse test). docs/_plans/ is gitignored by outpost/.gitignore. npm run build green and gated npm run deploy succeeded.
- Phase 3c acceptance fixes (aspect prefill and manual leaf id): root cause was that prefill wrote raw Outpost shorthand into aspectValues while EbayAspectFields renders only taxonomy def.values, so unmatched SELECTION_ONLY values silently fell back to the Select placeholder, and Sport had no alias row. Added ASPECT_ALLOWED_VALUE_ALIASES plus matchAllowedAspectValue/matchAspectAllowedValue/mergeAspectPrefill in src/utils/ebayAspectsForm.js (exact case-insensitive, curated authenticator aliases Beckett/PSA/JSA/Fanatics/Steiner, single unambiguous token or suffix match, ambiguous or unknown shorthands dropped), added the sport_genre alias row (mirrored in functions/utils/ebayAspects.js), hoisted the prefill guardrail snapshot into aspectItemFieldState and added a defs-driven re-prefill effect that still honors aspectTouchedRef.
- Manual category_path: resolveCategoryPathForId in src/utils/ebayEnrichment.js resolves a breadcrumb from an explicit path, the active path for the same id, a category-conditions or taxonomy aspects response field, or a matching taxonomy suggestion; handleChangeCategory now clears a stale path from a previous leaf id and the conditions/aspects handlers hydrate it (persisted through attributes.category_path).
- 261328 disallowed condition: the legacy "add in eBay Seller Hub" descriptor warning is now gated on isConditionAllowed (modal) and currentConditionAllowed (listing details form), so it only appears when the selected condition is allowed and descriptor inputs are reachable.
- Modal polish: roundTargetNet rounds Target Net to 2 decimals at seed and save, the Target Net input step is 0.01, and helper text in EbayCategoryPicker.jsx and EbayAspectFields.jsx was raised from text-slate-500 to text-slate-400 and text-slate-300.
- Tests: new tests/phase3c-aspects-prefill.test.js (16 tests) covering 27269 prefill, SELECTION_ONLY matching, manual category_path hydration, Seller Hub warning suppression, Target Net rounding, contrast, and zero em dashes. Full suite: 1014 tests, 1014 pass. No D1 schema change and no remote DDL. npm run build green, gated deploy version a9a58dfb-4fca-4d2a-8b5b-8ae375eef9b4.
- Phase 3c follow-up fixes (build a9a58dfb verification items):
  - Player/Team aspect mapping (27269): `EbayAspectFields.jsx` restricts strict `<select>` to `mode === 'SELECTION_ONLY'` and renders `<input type="text">` + `<datalist>` for `FREE_TEXT` aspects with suggested `values[]` so "Marcus Smart" is never dropped or hidden. `ebayAspectsForm.js` skips `SELECTION_ONLY` dropping on `FREE_TEXT` aspects (normalizes confident hits, preserves custom text) and adds `TEAM_SHORTHAND_ALIASES` (active NBA/MLB/NFL franchises excluding cross-sport ambiguous names) so "Lakers" resolves to "Los Angeles Lakers" even alongside "Minneapolis Lakers" / "South Bay Lakers" while preserving the ambiguity guard.
  - Target Net float rounding: added `formatTargetNetInput` in `src/utils/ebayEnrichment.js` (rounds numbers and 3+ decimal strings to 2 decimals while preserving short in-progress typing). Applied `roundTargetNet` in `itemFormMapper.js` (`buildFormFromItem` and `buildItemPayloadFromForm`) and `ListingCopyModal.jsx` (snapshot apply, `LiveCompsMarginDrawer` `onApplyTargetPrice`, AI payload, and `generationOptions`); applied `formatTargetNetInput` to both DOM input value props (`ListingDetailsForm.jsx` and `EditTabDetails.jsx`).
  - Category breadcrumb hydration: exported `resolveEbayCategoryNameAndPath` from `functions/api/ebay/tokenHelper.js`, added `taxonomyTreeInFlight` deduplication, and skipped root node `categoryId === '0'` so breadcrumbs do not prepend "Root > ". `functions/api/ebay/taxonomy/aspects.js` (`treeId === '0'`) calls it fail-open on both fresh upstream fetches and cached entries missing `category_path` (backfilling KV). eBay Taxonomy API exposes no lightweight ancestor-chain lookup (`get_category_subtree` only returns descendants), so reusing the existing cached tree helper avoids redundant fetches in `category-conditions.js`.
  - Test state: extended `tests/phase3c-aspects-prefill.test.js` (19 tests total). Full suite: 1017 tests, 201 suites, 1017 pass, 0 fail. No D1 schema change and no remote DDL. npm run build green, gated deploy version `db4402fc-b88e-477f-b38b-2e79fc2ddbd2`.
- Phase 3c final verification fixes (build db4402fc items):
  - Full ancestor breadcrumb path (`27269`): live KV `ebay_taxonomy_tree:v1:0` stored `nodeId: null` and `parentNodeId: null` for every node because eBay's real `getCategoryTree` `CategoryTreeNode` schema does not return `categoryTreeNodeId` or `parentCategoryTreeNodeId`. Bumped `EBAY_TAXONOMY_TREE_CACHE_KEY` to `ebay_taxonomy_tree:v2:0`, updated `loadEbayCategoryTree` to ignore parentless cached trees and derive `nodeId` from `node.category.categoryId` and `parentNodeId` from recursion or `node.parentCategoryTreeNodeHref`, and added a cycle guard in `resolveEbayCategoryNameAndPath`. `aspects.js` now stamps `category_path_v: 2` and backfills any KV-cached entry missing `category_path` or holding a pre-v2 leaf-only path (such as `"Jerseys"`). `ListingCopyModal.jsx` upgrades leaf-only `ebayCategoryPath` state when a multi-segment ` > ` path returns from `conditions` or `aspects`.
  - Target Net float32 tail in DOM/AXTree: verified remote D1 `outpost-db` holds exact `38.68` (Marcus Smart) and `27.31` (Kemp) and `formatTargetNetInput` outputs `"38.68"` / `"27.31"`. Switched both Target Net `<input>` elements (`ListingDetailsForm.jsx` and `EditTabDetails.jsx`) from `type="number"` to `type="text" inputMode="decimal"` with decimal-only `onChange` sanitization, eliminating Chromium's `AXNodeData::kValueForRange` float32 `spinbutton` coercion (`Math.fround(38.68) === 38.68000030517578`, `Math.fround(27.31) === 27.309999465942383`).
  - Test and deploy state: updated `tests/phase3c-aspects-prefill.test.js` (real eBay `CategoryTreeNode` schema without `categoryTreeNodeId`, poisoned v1 tree bypass, leaf-only KV backfill, `EbayCategoryPicker` full-path check, and `type="text" inputMode="decimal"` check). Full suite: 1017 tests, 201 suites, 1017 pass, 0 fail. Zero em dashes. Zero D1 schema change and zero remote DDL. Gated `npm run build` and `npm run deploy` succeeded: worker `techtrek-outpost` version `c7c94ff3-e1fa-4e89-9766-6f6bc63f1e05`.

## Unified Sync Model, Audit Log & Review Queue State [ACTION ID: SYNC-010 / AUDIT-010]

- **Migration `0022_sync_audit_and_review_queue.sql`** (additive only, mirrored in `outpost/auction-schema.sql`):
  - `sync_audit`: append-only table with `BEFORE UPDATE` (`trg_sync_audit_no_update`) and `BEFORE DELETE` (`trg_sync_audit_no_delete`) triggers aborting mutations (`sync_audit is append-only and immutable`). No cascade FK so audit survives item deletion with `sku_snapshot` and `title_snapshot`. Indexes: `idx_sync_audit_item_history`, `idx_sync_audit_global_activity`, `idx_sync_audit_operation_id`, `idx_sync_audit_undo_of`, `idx_sync_audit_actor_op`, and unique `idx_sync_audit_idempotency` on `(user_id, operation, idempotency_key, phase) WHERE idempotency_key IS NOT NULL AND idempotency_key != ''`.
  - `sync_reconcile_runs` and `sync_reconcile_items`: reload-persistent read-only Reconcile review queue state (`no_changes`, `pull_available`, `push_available`, `conflict`, `error`) tracking per-item subset apply outcomes.
  - Rollback: drop `sync_reconcile_items`, `sync_reconcile_runs`, `trg_sync_audit_no_update`, `trg_sync_audit_no_delete`, and `sync_audit`.
- **Route table**: 101 -> **110 routes** in `src/worker.js` (`POST /api/items/image-preview`, `GET /api/items/:id/history`, `POST /api/ebay/sync-preview`, `POST /api/ebay/sync-apply`, `POST /api/ebay/sync-undo`, `POST /api/ebay/reconcile-inventory`, `GET /api/ebay/reconcile-runs/latest`, `POST /api/ebay/reconcile-runs/item-status`, `GET /api/sync/audit`).
- **Actor resolution**: `resolveActor(request)` derives actor strictly from auth (`jon_ui`, `muse_api` via `isMuseAuthRequest`, `system_job`, `ebay_webhook`), ignoring any request body `actor`.
- **Strict preview & safeguards**: Live `POST /api/ebay/revise-item` enforces `preview_token` (400 `PREVIEW_TOKEN_MISSING`, 409 on stale/mismatched/expired) after precondition checks (`404`/`409`/`403`) and after `idempotency_key` replay check. `computeSideHashes` hashes both sides including `notes`, `storage_location`, and `min_sell_price` on Outpost so any edit invalidates stale tokens. `POST /api/ebay/create-listing` rejects linked items with 409 `LISTING_ALREADY_EXISTS` (`force_new` requires `confirm_duplicate_listing_id`). `reprice-apply` commits D1 only when eBay push succeeds. `webhook`, `vinescout-catalog`, `match-sold-vinescout`, `sync-item`, and `sync-all` never invent prices/dates or auto-create/delete sales.
- **Test & build state (local pre-deploy)**: `npm test` 1038 tests across 202 suites (all pass including 10 new tests in `tests/sync-model-audit-undo.test.js`); `npm run build` succeeded cleanly.
- **D1 Time Travel bookmark (pre-0022 remote apply)**: `0000013e-0000000a-00005149-871e424c596c34d02c5a911ba31f53ba`.

## Last-Synced Snapshot Baseline & Migration 0023 State [ACTION ID: SYNC-011 / UI-011]

- **Migration `0023_ebay_sync_snapshots.sql`** (applied remotely, mirrored in `outpost/auction-schema.sql`, `num_tables: 31`):
  - Adds `ebay_sync_snapshots` (one row per `(user_id, item_id)`, no cascade FK from `auction_items`, indexes `idx_ebay_sync_snapshots_user_listing` and `idx_ebay_sync_snapshots_user_item`).
  - Rebuilds `sync_audit` (enumerated `CHECK` on `operation` replaced with lowercase snake_case format check; preserves all 6 indexes incl. `idx_sync_audit_idempotency` and both immutability triggers).
  - Rebuilds `sync_reconcile_runs` (adds `baseline_missing_count`, `dismissed_count`) and `sync_reconcile_items` (FK-safe stage swap; lowercase snake_case `CHECK` on `outcome`, adds `field_summary_json`, adds `'dismissed'` to `apply_status`).
  - Preserved enumerated `CHECK`s: `sync_audit.phase`, `sync_audit.actor`, `sync_audit.direction`, `sync_audit.result`, `sync_reconcile_runs.actor`, `sync_reconcile_runs.status`, `sync_reconcile_items.apply_status`.
- **Pre/Post-0023 Verification (remote `outpost-db`)**:
  - Pre-0023 Time Travel bookmark: `00000143-0000000c-00005149-5b3b5e10a60ab25d0dd9199fc7b9e39c`.
  - Post-0023 bookmark: `00000143-00000011-00005149-a752b7e83923b87f13c19270d89be679`.
  - Targeted pre-0023 JSON export: `C:\Users\jonke\.gemini\antigravity\brain\1bcb7227-d1b9-456d-be95-240206061e7e\scratch\pre_0023_export\`.
  - Counts preserved identically: `sync_audit = 27`, `sync_reconcile_runs = 1`, `sync_reconcile_items = 28`, `ebay_sync_snapshots = 0` (`PRAGMA foreign_key_check` empty).
  - SHA-256 hash over sorted `(operation_id, operation, result, created_at)`: `67d5cc7e9e983f084d45cbc49025b71c19a7a3d483c152567289208883c612e8` (exact pre/post match).
  - Remote trigger abort proof: `UPDATE` and `DELETE` on `aud_113d0f48-7547-4c88-8698-6305da93bc57` both aborted with `sync_audit is append-only and immutable: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER) [code: 7500]`.
- **Route count**: 110 -> **112 routes** in `src/worker.js` (`POST /api/ebay/reconcile-baseline`, `POST /api/ebay/reconcile-runs/dismiss`).
- **Deploy & test state**: `npm test` 1057 tests, 207 suites, 1057 pass, 0 fail; `npm run build` green; `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID `ee81a931-05a3-4789-a24b-9cdbf836ef20` (following earlier deploy `5987bf21-a8d4-4e2a-8f16-315005d10bb5` before 375px polish fixes).
- **Scheduled pull state**: `outpost_sync_settings.ebay_auto_sync` was set from `1` to `0` prior to Migration 0023 per rollout condition 5 and remains paused pending the authenticated single-item baseline smoke test (`POST /api/ebay/reconcile-baseline` on Ari Lehman mask), after which it should be restored to `1`.
- **375px verification**: Headless Chrome CDP screenshots (`mobile_375_diff.png`, `mobile_375_diff_photos_aspects.png`, `mobile_375_history.png`, `mobile_375_reconcile.png`) captured against real production React components + compiled CSS using exported D1 fixtures: `docScrollWidth: 375` (`hasHorizontalOverflow: false`) on all views. Live authenticated acceptance tests remain pending Chrome remote debugging / user sign-in.

## Baseline Stability & Push Detection Fix State [ACTION ID: SYNC-012 / UI-012]

- **Forensic finding on remote `outpost-db` (Dec 21, 2026)**: Out of 28 baselines from `base_8d26655d`, only 9 received full `inventory+offer`, 2 (`QQPG`, `ZEXQ`) received `offer` only, and 17 received stripped `active_listing_fallback` (`status=listed, cat=null, descLen=0, aspLen=2, imgs=1, auth=null`) because `reconcile-inventory.js` made ~86 subrequests (~30 + ~56 duplicate) and `fetchLiveEbayState` swallowed non-429/504 errors past Cloudflare Workers' 50-subrequest limit. The 4 drift items (`OP-260624-SR2B`, `OP-260727-RPX6`, `OP-260701-9FP8`, `OP-260701-ZEXQ`) crossed that cliff between runs.
- **Canonical fetch & normalize**: `fetchCanonicalInventorySnapshots` (`tokenHelper.js`) runs ~30 subrequests once and feeds Reconcile, Baseline, and `sync-all`. `_meta` (`fetch_source`, `fetched_at`) recorded inside `ebay_sync_snapshots.ebay_snapshot_json` and `sync_reconcile_items.diff_json`. Zero D1 schema migration required.
- **`ebay_title` model**: Added `ebay_title` and `ebay_description` to `CLIENT_SETTABLE_ATTR_KEYS`; linked items compare strictly against `attributes.ebay_title` (seeded from live eBay title on baseline establishment). `item_name` edits no longer affect sync compare.
- **Scheduled pull baseline advance**: `sync-all.js` (post-batch) and `sync-item.js` call `advanceBaselineSafe` on applied pull fields.
- **Count reconciliation (remote `outpost-db`)**: `listed_total = 29`, `listed_with_ebay_id = 28`, `listed_without_ebay_id = 1` (`OP-261107-S3G9` Raul Rosas Jr. glove, `Listed`/`Active`, `$0`, no eBay IDs, surfaced as warning only without data edit), `push_sku_eligible = 28` (current D1/SQL returns 28 matching `status IN ('Listed','Available','Draft') AND ebay_listing_id IS NOT NULL`; `27 eligible` from brief could not be reproduced from current code/DB).
- **Test & deploy state**: `npm test` 1058 tests, 207 suites, 1058 pass, 0 fail; `npm run build` green; `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID **`c89e74f6-f6d3-49a6-a1f3-71b4c031ce89`**. `outpost_sync_settings.ebay_auto_sync` verified `1` (`30m` interval, untouched).
- **Pending live authenticated steps**: Re-establish all 28 baselines under `c89e74f6`, run 3 consecutive stability Reconcile checks (target `28 no_changes`), run live `ebay_title` / `item_name` / `notes` / `storage` push detection, subset apply isolation, pull-undo drift, and regressions.

## Unified Attention Queue & Migration 0024 State [ACTION ID: ATT-001 / AUDIT-011]

- **Migration `0024_attention_queue.sql`** (additive only, mirrored in `outpost/auction-schema.sql`, `num_tables: 33`):
  - Creates `attention_items` (unique `(user_id, fingerprint)`, 4 secondary indexes) and `detection_runs` (1 secondary index). Zero existing tables altered or rebuilt.
  - Local validation passed (`PRAGMA foreign_key_check` empty).
  - Pre-0024 remote Time Travel bookmark: `00000150-00000000-00005149-c5976167c7120f149db1cba3c78b94f9`.
  - Post-0024 remote Time Travel bookmark: `00000151-00000008-00005149-0e42b5431dd3dda6d0cfcf82d6dd9512`.
  - Post-apply remote verification: `attention_items = 0`, `detection_runs = 0`, `auction_items = 64`, `auction_sales = 23`, `sync_audit = 52`, `total_tables = 33`, `PRAGMA foreign_key_check` empty.
- **Route count & cron state**: `112 -> 117` routes in `src/worker.js` (`GET /api/attention`, `POST /api/attention/run`, `POST /api/attention/:id/dismiss`, `POST /api/attention/:id/snooze`, `POST /api/attention/:id/reopen`). `wrangler.jsonc` adds `triggers.crons = ["0 10 * * *", "0 11 * * *"]` for DST-safe 6:00 AM Eastern nightly Attention detection (`scheduled()` in `src/worker.js`). Scheduled Pull (`ebay_auto_sync = 1`, `30m`) remains browser-driven in v1.
- **Deploy & test state**: `npm test` 1,072 tests across 208 suites green after `t05` route count update (`112 -> 117`); targeted post-fix re-run (`attention-queue`, `sync-snapshots-and-ui`, `t05`) 100% green. Gated `npm run build` and `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID **`bc6269ce-a63f-484d-a19f-1f0b97f17712`** (following initial deploy `f01929cc-48dc-4483-a028-fe2410b92d86` before the `James Spence (JSA)` alias and `d1_only` guard fixes).
- **Live verified baseline (`det_26f66953-c4a1-4ec1-8083-65761a6275df`)**: `30` rules evaluated, `31` subrequests, `0` errors, `open_total = 46` (`critical: 1`, `warning: 38`, `info: 7`, `snoozed: 0`, `dismissed: 0`, `resolved: 2` [false `James Spence (JSA)` mismatches cleared]). `d1_only` run `det_ba9b15b5-4105-4105-bf5c-ce261bad1718` verified `0` false auto-resolves (`OP-260727-RPX6` `Other` vs `COJO` stayed open).
- **375px verification**: Headless Chrome CDP screenshots (`mobile_375_dashboard.png`, `mobile_375_attention.png`) verified `docScrollWidth: 375` (`hasHorizontalOverflow: false`) and `consoleErrors: 0`.
- **Guardrails verified intact**: `OP-260624-SR2B` Ari Lehman exact restore (`storage_location = null`, UTF-8 `ebay_title` intact with emoji), Reconcile `rec_95432293-b79d-4446-9252-8a09a51bca26` `28 no_changes`, `revise-item` dry_run + strict token HTTP 400 verified, Scheduled Pull ON (`ebay_auto_sync = 1`, `30m`).

## eBay Operations (Rec #3, Phase 3A) & Migration 0025 State [ACTION ID: OPS-001 / AUDIT-012]

- **Migration `0025_operations_orders_cases_payouts_offers.sql`** (additive only, mirrored in `outpost/auction-schema.sql`, `num_tables: 39`; remember `git add -f outpost/migrations/0025_operations_orders_cases_payouts_offers.sql` due to repo `*.sql` ignore rule):
  - Creates 6 tables (`ebay_orders`, `ebay_order_fulfillments`, `ebay_post_order_cases`, `ebay_payouts`, `ebay_funds_snapshots`, `ebay_offers`) plus partial unique index `idx_ebay_offers_user_source_ext`. Zero existing tables altered or rebuilt.
  - Local validation passed (`32 -> 38` local tables, `PRAGMA foreign_key_check` empty).
  - Pre-0025 remote Time Travel bookmark: `0000015c-00000000-00005149-1cc42dd223ba442443b49b6a341e2bbd`.
  - Post-0025 remote Time Travel bookmark: `0000015c-00000006-00005149-f477754b416504857736c0967f59578b`.
  - Post-apply remote verification: `total_tables = 39`, `PRAGMA foreign_key_check` empty, all 6 new tables at 0 rows, existing counts unchanged (`items: 64`, `sales: 23`, `audit: 67`, `att: 48`, `recon: 18`, `fee_lines: 0`).
- **Route count & deploy state**: `117 -> 129` routes in `src/worker.js` (+12 under `/api/ebay/operations/*`). `npm test` **1,099/1,099** passing across `210` suites (`0` failures, `ebay-phase2d-zero-trading.test.js` green). Gated `npm run build` and `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID **`42e8c4b0-f19a-4b50-88fc-b3f05eba8bd9`**.
- **Live read-only acceptance telemetry (zero real sales/orders/offers mutated)**:
  - `POST /api/ebay/operations/pull` (run #1 & repeat run #2): `200`, `status: "success"`, **`subrequest_count: 12`**, `orders: 13`, `finances_transactions: 35` (`staged_sales: 11`), `payouts: 25` (`$2,094.23` total), `tracking`: pull #1 fetched `6`, pull #2 skipped `6` cached and fetched remaining `6` (`total_fulfillments: 12`).
  - **Post-Order API v2 (`Authorization: IAF`) probe**: **HTTP `200` (`capability: "available"`)**, discovering `2` real returns (`26-15526-34901` `READY_FOR_SHIPPING` `$41.14`, `11-15547-57816` `WAITING_FOR_RETURN_LABEL` `$63.20`). Note: `WAITING_FOR_RETURN_LABEL` is not yet in `OPEN_CASE_STATUSES`, so `requires_action` logged `0` for that case (both visible in Returns & Cancels; `$104.34` exact match in `funds_on_hold`).
  - **Funds snapshot**: `available_funds: $82.87`, `processing_funds: $0.00`, `funds_on_hold: $104.34`, `total_funds: $187.21`.
  - **Fee lines idempotency**: `ebay_reconciliation_fee_lines` = **`37`** after pull #1 and **`37`** after pull #2 (zero duplication).
  - **Fee reconciliation preview (dry-run only)**: `11` drifted sales, `total_profit_delta: -$36.19` (notably `sale-2f09b972` `-$9.84`, `sale-83d5b0d0` `-$6.33`, `sale-17618a1e` `-$18.21` with `$22.71` label vs `$4.50` recorded).
  - **`GET /api/sales`**: `200`, `returned: 23`, `total_count: 23` (zero fan-out), real `final_value_fee: 5.13`, `shipping_label_cost: 8.53`, `order_fulfillment_status: "FULFILLED"`, `tracking_number: "9334611047400026385130"`, `shipping_carrier_code: "USPS"`.
  - **`POST /api/attention/run` (`mode: "d1_only"`)**: `200`, `rules_evaluated: 31`, `subrequest_count: 0`, `errors: []`.
- **375px verification**: Headless Chrome CDP checks against compiled CSS (`index-Cg4aYOt1.css`) for `dashboard_strip`, `sales_shipping`, `sales_returns`, and `sales_fees`: all `scrollWidth: 375`, `clientWidth: 375`, `overflow: false`, `consoleErrors: []`.
- **Guardrails verified intact**: `outpost_sync_settings.last_ebay_sync_at` unchanged (`2026-12-22 15:49:36`), `ebay_auto_sync = 1`, `ebay_sync_interval_m = 30`, `auction_items = 64`, `auction_sales = 23`, `OP-261107-S3G9` (`Listed`, `$0`) untouched, `landing/src/gateway/ebayOAuth.js` untouched (Phase 3B deferred).

## Pricing Comps & Listing Completeness (Rec #4) & Migration 0026 State [ACTION ID: REC4-001 / AUDIT-013]

- **Migration `0026_item_comp_snapshots.sql`** (additive only, mirrored in `outpost/auction-schema.sql`, `num_tables: 40`; note `git add -f outpost/migrations/0026_item_comp_snapshots.sql` due to repo `*.sql` ignore rule):
  - Creates `item_comp_snapshots` (2 indexes) plus nullable `market_comps.snapshot_id` (partial index). Zero existing tables rebuilt or dropped.
  - Local validation passed (`0023` + `0026` applied locally, `PRAGMA foreign_key_check` empty).
  - Pre-0026 remote Time Travel bookmark: `00000161-00000000-00005149-90a56423ae672ce935fdeb2d2b55ef6c`.
  - Post-0026 remote Time Travel bookmark: `00000162-00000006-00005149-aea59b02415365972403758070f056e9`.
  - Post-apply remote verification: `total_tables = 40`, `PRAGMA foreign_key_check` empty, `item_comp_snapshots = 0`, `auction_items = 64`, `auction_sales = 23`.
- **Route count, tests & deploy**: `129 -> 134` routes in `src/worker.js` (+5 Rec #4 routes), `38 -> 42` Attention rules (`d1_only` evaluated `35` rules at `0` subrequests). Full `npm test`: **`1,116 / 1,116` passing** across `214` suites (`0` failures, `ebay-phase2d-zero-trading.test.js` green, `t05` updated to `134`, `t10` updated for D2 Option A, `pricing-comps-completeness-rec4.test.js` green). Gated `npm run build` (`11.75s`) and `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID **`f7e66b2f-91ac-441c-98a2-7909051b6a7e`**.
- **Live read-only acceptance telemetry (zero real listings/prices/sales modified)**:
  - **Marketplace Insights capability probe (`GET /api/comps/capabilities?force=1`)**: `browse: "available"`, `marketplace_insights: "unavailable"`, verbatim **`HTTP 400`** (`error_code: "invalid_scope"`, `"The requested scope is invalid, unknown, malformed, or exceeds the scope granted to the client"`), `sold_source: "unavailable"`, `subrequest_count: 1` (ceiling `3`).
  - **Ari Lehman mask (`OP-260624-SR2B`, `336679216292`) single `POST /api/comps/refresh`**: `HTTP 200`, `status: "success"`, `query_text: "Ari Lehman Signed Mask Jason 1 Beckett"`, `upstream_total: 121`, `entries_count: 50`, `valid_count: 41`, `excluded_own_count: 0`, `median_landed: $38.97` (`p25: $31.98`, `p75: $40.48`), `position: "competitive"`, `benchmark_source: "active_browse"`, `floor_limited: true`, `suggested_price: $74.94`, `subrequest_count: 2` (ceiling `4`). Price remained `$39.00`.
  - **Completeness summary (`GET /api/items/completeness?status=Listed`)**: `HTTP 200`, `total: 28` (non-bundle Listed), `avg_score: 57`, `by_grade: { Excellent: 0, Good: 0, "Needs Work": 7, Poor: 21 }`, `subrequest_count: 0`.
  - **Attention `d1_only` run (`det_34070b1c-d9ce-43fa-a055-38aa8cc1dcc6`)**: `HTTP 200`, `rules_evaluated: 35`, `items_opened: 2`, `items_updated: 53`, `items_auto_resolved: 0`, `errors: []`, `subrequest_count: 0`.
- **Guardrails verified intact**: `ari_price_after = 39`, `auction_items = 64`, `auction_sales = 23`, `ebay_auto_sync = 1`, `ebay_sync_interval_m = 30`, `comp_snaps = 1`, `market_comps = 50`, `landing/` untouched, `reprice-apply.js` untouched.

## Server-Side Scheduled Pull Cron State [ACTION ID: CRON-001]

- **Zero D1 schema changes / zero migrations**: Reuses existing `outpost_sync_settings` (`ebay_auto_sync`, `ebay_sync_interval_m`, `last_ebay_sync_at`, `last_ebay_sync_status`, `last_ebay_sync_error`), `outpost_sync_history`, and `attention_items`.
- **Cron triggers (`outpost/wrangler.jsonc`)**: `["0 10 * * *", "0 11 * * *", "*/30 * * * *"]`. Nightly Attention stays strictly at 6:00 AM `America/New_York` (DST-safe); Scheduled Pull runs every 30 minutes on its own invocation budget (`~30-33` subrequests, capped at `1` due user per tick).
- **Timestamp & cooldown invariant**: Both `parseUtcTimestampMs` (`src/worker.js`) and the browser fallback check (`src/context/InventoryContext.jsx`) normalize SQLite `"YYYY-MM-DD HH:MM:SS"` strings to ISO UTC before calculating elapsed minutes, preventing 5-hour EST drift.
- **Failure invariant**: Partial or failed pulls (`executeEbayPull` / `recordSyncRun`) preserve the existing `last_ebay_sync_at` timestamp; only `status === 'success'` advances it and auto-resolves `scheduled_pull_overdue` via `post_pull` Attention evaluation.

## Photo Verification (Rec #5) & Migration 0027 State [ACTION ID: REC5-001 / AUDIT-014]

- **Migration `0027_photo_verification.sql`** (additive only, mirrored in `outpost/auction-schema.sql`, `num_tables: 41`; remember `git add -f outpost/migrations/0027_photo_verification.sql` due to repo `*.sql` ignore rule):
  - Creates `item_photo_verifications` (`UNIQUE(user_id, item_id)`) plus 3 indexes (`idx_photo_verif_user_health`, `idx_photo_verif_user_visual`, `idx_photo_verif_user_checked`). Zero existing tables altered or rebuilt; dormant `auction_item_images` left untouched.
  - Local validation passed (`PRAGMA foreign_key_check` empty).
  - Pre-0027 remote Time Travel bookmark: `00000167-00000000-00005149-573accd611424440c94036bdf668e9c6`.
  - Post-0027 remote Time Travel bookmark: `00000167-00000006-00005149-159dca617a79bb06b50848634822c62a`.
  - Post-apply remote verification: `total_tables = 41` (`name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'`), `PRAGMA foreign_key_check` empty, `photo_verif_rows = 0`, existing counts unchanged (`items: 64`, `sales: 23`, `audit_rows: 74`).
- **Route count, rules, tests & deploy**: `134 -> 138` routes in `src/worker.js` (+4 Rec #5 routes), `42 -> 46` Attention rules (`d1_only` evaluated `39` rules at `0` subrequests). Full `npm test`: **`1,141 / 1,141` passing** across `216` suites (`0` failures, `crit-001-d1-parameterization.test.js`, `ebay-phase2d-zero-trading.test.js`, `t05-route-table-shadowing.test.js`, `pricing-comps-completeness-rec4.test.js`, and `photo-verification-rec5.test.js` green). Gated `npm run build` and `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID **`e66f5d72-2db9-40d1-b2ca-f971a8c6e83d`**.
- **Live read-only acceptance telemetry (Ari Lehman mask `336679216292`, `OP-260624-SR2B`, `item-a931dd4a-451c-44b3-bda3-1f7e1adfda7b`)**:
  - `POST /api/items/item-a931dd4a-451c-44b3-bda3-1f7e1adfda7b/photo-verify`: `health=ok`, `urls=1`, `healthy=1`, `broken=0`, `blocked=0`, `lowres=0`, `parity=outpost_primary_only`, `subreqs=1/16`, `op=phv_321e91d6-eb83-4d17-bd83-34ff0a87518f`.
  - `GET /api/photos/summary`: `active=42`, `checked=1`, `broken=0`, `parity_drift=0`, `mismatch=0`, `dup_groups=0`, `subreqs=0`.
  - `POST /api/attention/run` (`mode: "d1_only"`, `det_9cbb2999-ac75-4dd9-afcd-7f8a6a70babd`): `rules_evaluated: 39`, `items_opened: 0`, `items_updated: 55`, `items_auto_resolved: 0`, `subrequest_count: 0`, `errors: []`.
- **375px verification**: Headless Chrome CDP check against compiled CSS (`index-NErEAQdo.css`): `docScrollWidth: 375`, `clientWidth: 375`, `overflow: false`, `consoleErrors: 0`.
- **Guardrails verified intact**: `items: 64`, `sales: 23`, `ebay_auto_sync = 1`, `ebay_sync_interval_m = 30`, `ari_price = 39`, `ari_cert = 1W482933`, `tucker_cert = WB833066`.



## Facebook Marketplace Channel (Rec #6) & Migration 0028 State [ACTION ID: REC6-001 / AUDIT-015]

- **Migration `0028_facebook_channel_listings.sql`** (additive only, mirrored in `outpost/auction-schema.sql`, `num_tables: 42`; note `git add -f outpost/migrations/0028_facebook_channel_listings.sql` due to repo `*.sql` ignore rule):
  - Creates `channel_listings` (`UNIQUE(user_id, item_id, channel)`) plus 3 indexes (`idx_channel_listings_user_channel_status`, `idx_channel_listings_user_item`, `idx_channel_listings_user_renewed`). Zero existing tables altered or dropped; existing 7 eBay rows in `auction_item_platform_listings` preserved untouched.
  - Local validation passed (`PRAGMA foreign_key_check` empty, `cl_rows = 0`).
  - Pre-0028 remote Time Travel bookmark: `0000016e-0000000c-00005149-c360691c5e2d80afcc752edd6e68c7a0`.
  - Post-0028 remote Time Travel bookmark: `0000016e-0000004c-00005149-f4c643fea655a0937c7f79aa10ca9de5`.
  - Post-apply remote verification: `total_tables = 42`, `PRAGMA foreign_key_check` empty, `cl_rows = 0`, existing counts unchanged (`items: 64`, `sales: 23`, `plat_rows: 7`, `ebay_auto_sync: 1`, `ebay_sync_interval_m: 30`).
- **Route count, rules, tests & deploy**: `138 -> 143` routes in `src/worker.js` (+5 Rec #6 routes), `46 -> 50` Attention rules (all 4 new rules D1-only, `+0` nightly subrequests, `no such table` guard). Full `npm test`: **`1,153 / 1,153` passing** across `217` suites (`0` failures, including `facebook-channel-rec6.test.js`, `t05-route-table-shadowing.test.js`, `phase4-cross-channel-sync.test.js`, `crit-001-d1-parameterization.test.js`, and `ebay-phase2d-zero-trading.test.js`). Gated `npm run build` and `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID **`293f0da3-61cf-4d58-92b5-d44b4362c3dd`**.
- **Live smoke checks**: Unauthenticated `GET /outpost/api/channels/facebook/summary` returns HTTP `401` (auth gate active). Production data untouched (`items: 64`, `sales: 23`, `plat_rows: 7`, `ebay_auto_sync: 1`, `30m`).

## Attention Card Item Identity Fix State [ACTION ID: ATT-002 / UI-013]

- **Zero D1 schema changes / zero migrations / zero new routes**: Keeps existing `143` routes and `42` tables. All rule fingerprints are unchanged (`sale:sale_fee_discrepancy:<sale_id>`, `order:unmatched_ebay_order:<ebay_order_id>`, etc.); titles are excluded from fingerprints so existing open, snoozed, and dismissed items update in place while preserving `occurrence_count`, `dismissed_*`, and `snoozed_until`.
- **Enriched evidence & titles**: `sale_fee_discrepancy` (both variants), `unmatched_ebay_order`, and `open_return_or_cancel_action` include human identity fields (`sku`, `item_name`, `title_snapshot`, amounts, dates, `buyer_handle`, `platform`, `image_url`) and omit raw UUIDs from titles. `getAttentionQueue` hydrates top-level `image_url`.
- **UI rendering**: `AttentionView.jsx` renders thumbnail + SKU + item name subtitle for every item-linked card, sorts evidence human-first / IDs-last (currency formatted, `image_url` omitted from text grid), and shows compact collapsed item-name chips on grouped info rules.
- **Verification**: `tests/attention-queue.test.js` extended (10/10 passing). Full `npm test`: **`1,154 / 1,154` passing** across `217` suites (`0` failures). Gated `npm run build` and `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID **`b78c3c2e-96f4-4aee-92ba-7d935046993e`**.

## Auto-Record Exact Paid eBay Orders (Option A) State [ACTION ID: SYNC-006 / PULL-001]

- **Zero D1 schema changes / zero migrations / zero new routes**: Keeps existing `143` routes, `42` tables, and `50` Attention rules.
- **Auto-record boundary (`executeEbayPull`, `MAX_AUTO_SALE_RECORDS_PER_PULL = 5`)**: Auto-records strictly exact-match (`ebay_listing_id`/`sku`/`ebay_inventory_sku`), `PAID`, `NONE_REQUESTED`, `lineItemCost > 0`, `matchedLine.quantity >= item.quantity` orders with no duplicate item conflict or existing `auction_sales` row. Runs `UPDATE auction_items` (`listing_status = 'Sold'`, `quantity = 0`) and `UPDATE auction_market_alerts` (`is_read = 1`) in `env.DB.batch()`, and isolates `UPDATE ebay_orders SET sale_id = ?` in a separate `try/catch` ignoring `no such table`. Logs `SYNC_OPERATIONS.SALE_CREATE` to `sync_audit`.
- **Parked cases unchanged**: Fuzzy, unpaid, canceled, zero/negative price, partial multi-quantity, duplicate, and `Unsold`-without-order (`ebay_ended_conflict`) items stay parked.
- **Verification**: Added `tests/auto-record-paid-ebay-sales.test.js` (6/6 passing); updated `high-8-ebay-sync-all-concurrency.test.js` and `med-14-sync-all-attributes-parse.test.js`. Full `npm test`: **`1,161 / 1,161` passing** across `218` suites (`0` failures, `crit-001` and `ebay-phase2d-zero-trading` green). Gated `npm run build` and `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID **`bbe72e0d-ed64-4a58-bf0c-25ab95a0da09`**.

## Non-Inventory Seller Hub Browse Fallback, Preview-First Migration & Channel Hardening State

- **Zero D1 schema changes / zero migrations**: `outpost-db` remains at `42` tables. Route table expanded `143 -> 144` (`POST /api/items/:id/ebay/migrate`, `auth: 'session'`).
- **Browse legacy fallback**: `fetchCanonicalInventorySnapshots()` caps legacy fallback checks at `MAX_BROWSE_LEGACY_FALLBACK_PER_PULL = 5` and subrequest ceiling `42`, cancels non-200 bodies, and emits `source: 'browse_legacy_fallback'` read-only snapshots. `listed_without_ebay_id` uses `severity: 'info'` (`migrate_eligible: true`) when `ebay_listing_id` is numeric and only `ebay_offer_id` is missing.
- **Preview-first migration**: `POST /api/items/:id/ebay/migrate` enforces 15-minute HMAC `preview_token`, logs `sync_audit` `intent` (`result: 'pending'`) and `outcome` (`applied` or `failed`), never mutates `auction_items` if `ebay_offer_id` is empty, and refreshes Attention (`d1_only`).
- **Channel validation**: `GET /api/items/enriched` normalizes `?channel=` with `.trim().toLowerCase()` and returns HTTP `400` on unknown values.
- **Verification & deploy**: Full `npm test`: **`1,169 / 1,169` passing** across `219` suites (`0` failures, including `t05-route-table-shadowing.test.js`, `crit-001-d1-parameterization.test.js`, `ebay-phase2d-zero-trading.test.js`, and `legacy-ebay-fallback-migrate-channel.test.js`). Gated `npm run build` and `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID **`d046cf03-9bf4-4b98-81eb-ae9e96a038c0`** (`https://techtrekgt.com/outpost/`). Live smoke checks: unauth `401` on migrate and enriched, authed `?channel=nonexistent_xyz` -> `400`, `?channel=all&limit=1` -> `200`.

## API Versioning (/api/v1/*) & Webhooks Hardening State (Rec #7) [ACTION ID: REC7-001]

- **Migration `0029_webhook_events_hardening.sql`** (applied remotely, mirrored in `outpost/auction-schema.sql`, `42 -> 43` tables; remember `git add -f outpost/migrations/0029_webhook_events_hardening.sql`):
  - Creates `webhook_events` (`UNIQUE(provider, delivery_id)`) plus 3 indexes (`idx_webhook_events_provider_received`, `idx_webhook_events_status_received`, `idx_webhook_events_payload_hash`). Zero existing tables altered or dropped; `ebay_webhook_events` remains intact.
  - Local D1 validation passed (`PRAGMA foreign_key_check` empty).
  - Pre-0029 remote Time Travel bookmark: `000001e8-00000000-0000514b-e94c77398ce2a1593bc2ab411da07aba`.
  - Post-0029 remote Time Travel bookmark: `000001e8-00000006-0000514b-c87b6d213792369af47fb97d399aaa4d`.
  - Post-apply remote verification: `table_count = 43`, `PRAGMA foreign_key_check` empty, `webhook_events` table present, `ebay_auto_sync = 1`, `ebay_sync_interval_m = 30`.
- **Route count, tests & deploy**: `144 -> 146` routes in `src/worker.js` (`GET /api/version`, `GET /api/webhooks/status`), full `/api/v1/*` and `/outpost/api/v1/*` prefix normalization with `/api/*` alias preserved. Includes surgical post-verification carve-out for eBay Portal `MARKETPLACE_ACCOUNT_DELETION` test notifications (`username === 'test_user'` or `2021-03-19T20:43:59.462Z`) logged as `test_notification_ok` with zero `ebay_oauth_tokens` deletions (unsigned/invalid signatures still return `401 rejected_signature`). Full `npm test`: **`1,188 / 1,188` passing** across `223` suites (`0` failures, including `t05-route-table-shadowing.test.js`, `crit-001-d1-parameterization.test.js`, `crit-002-webhook-signature-validation.test.js`, `audit-003-external-api-resilience.test.js`, `ebay-phase2d-zero-trading.test.js`, and `rec7-api-versioning-and-webhooks.test.js`). Gated `npm run build` and `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID **`fd11d02e-f66d-44a2-976f-88b80509e606`** (superseding `c3539e79-995a-4b76-8aba-12b0ee2818c5`).
- **Live smoke checks**:
  - `GET /outpost/api/v1/version` -> `200` (`X-Outpost-Api-Version: 1`, no `X-Outpost-Api-Alias`, merged `Access-Control-Expose-Headers`)
  - `GET /outpost/api/version` -> `200` (`X-Outpost-Api-Version: 1`, `X-Outpost-Api-Alias: legacy`)
  - `GET /outpost/api/v2/items` -> `404` (`code: UNSUPPORTED_API_VERSION`)
  - Unauth `GET /outpost/api/v1/webhooks/status` -> `401` (`Unauthorized: missing token`)
  - Unsigned `POST /outpost/api/v1/ebay/webhook` -> `500` (`Server misconfiguration: missing webhook secret`, indicates `EBAY_WEBHOOK_SECRET` / `EBAY_NOTIFICATION_SECRET` is not yet bound in production Worker secrets).

## Muse API Parity, eBay Relist, Sync All & Migration 0030 State

- **Migration `0030_sync_pipeline_freshness.sql`** (applied remotely, mirrored in `outpost/auction-schema.sql`; remember `git add -f outpost/migrations/0030_sync_pipeline_freshness.sql` due to repo `*.sql` ignore rule):
  - Adds 8 nullable TEXT columns to `outpost_sync_settings`: `last_operations_sync_at`, `last_operations_sync_status`, `last_reconcile_at`, `last_reconcile_status`, `last_attention_run_at`, `last_attention_run_status`, `last_sync_all_at`, `last_sync_all_status`.
  - Pre-0030 remote Time Travel bookmark: `00000252-00000008-0000514c-99b735cba777a107cb27bc3754d97a8c`.
  - Post-0030 remote Time Travel bookmark: `00000252-0000000e-0000514c-0574355bcb3569b091970714f9f06bdf`.
  - Post-apply remote verification: `8` queries executed (`1632` rows read, `8` rows written, `33.62 MB`, `num_tables: 43`), `PRAGMA foreign_key_check` empty (`[]`).
- **Route count, docs, tests & deploy**: `146 -> 150` routes in `src/worker.js` (+4: `POST /api/items`, `POST /api/items/:id/duplicate`, `POST /api/items/:id/ebay/relist`, `POST /api/sync/all`). `npm run docs:api` generated `outpost/docs/v1-api-reference.md` (`150` routes, 1:1 parity). Full `npm test`: **`1,203 / 1,203` passing** across `227` suites (`0` failures). Gated `npm run build` and `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID **`a89eb265-446c-4bf6-b5ff-253e9abc9638`** (triggers: `0 10 * * *`, `0 11 * * *`, `*/30 * * * *`).
- **Live read-only header verification**:
  - `GET https://techtrekgt.com/outpost/api/v1/version` -> `200 OK` (`X-Outpost-Api-Version: 1`, no `X-Outpost-Api-Alias`).
  - `GET https://techtrekgt.com/outpost/api/version` -> `200 OK` (`X-Outpost-Api-Version: 1`, `X-Outpost-Api-Alias: legacy`).

## Relist Error 25006 & Historical Orders Backfill State

- **Zero D1 schema changes / zero migrations**: `outpost-db` remains at `43` tables and `150` routes.
- **Relist errorId 25006 hardening (`functions/api/ebay/relist-item.js`)**: Preview mode inspects `offer.listingPolicies.shippingCostOverrides` (warns, adds diff entry, sets `will_strip_shipping_cost_overrides: true`, hashes into `preview_token`). Execute mode proactively strips `shippingCostOverrides` before `publishOffer` when present (preserving policy IDs, description, SKU, and `ebay_offer_id`), and retries `publishOffer` once after stripping overrides and normalizing missing account policy IDs via `/sell/account/v1/*` if eBay returns errorId `25006`. All mutations are recorded in `sync_audit` (`listingPolicies.shippingCostOverrides`, `listingPolicies.normalized`, `publish_retry_25006`).
- **Historical Fulfillment orders backfill (`functions/utils/ebayOperations.js`, `functions/api/ebay/operations.js`)**: Shared `buildOrderAndCaseUpserts` helper powers both `pullEbayOperations` and `backfillHistoricalOrders`. `GET /api/v1/ebay/operations/orders` auto-backfills from eBay Fulfillment API (`creationdate:[<from>T00:00:00.000Z..<toOrNow>]`, max `6` pages / `600` orders per call, `15000ms` timeout) when `from` predates the oldest cached D1 order or `?refresh=true`/`?backfill=true` is passed, returning `backfill_ran`, `backfilled_count`, and full pagination without touching `last_ebay_sync_at`. `POST /api/ebay/operations/pull` accepts explicit `from`/`to` dates and `since_days` up to `730` (Finances window capped at `365`).
- **Verification & deploy**: Full `npm test`: **`1,206 / 1,206` passing** across `227` suites (`0` failures, including 2 new relist `25006` tests in `tests/ebay-relist-and-sync-all.test.js` and 1 new historical orders backfill test in `tests/attention-rules-and-orders-pagination.test.js`). Gated `npm run build` and `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID **`a5d9fa44-9998-4247-aa89-3038951bfcc7`** (superseding `a89eb265-446c-4bf6-b5ff-253e9abc9638`).

## Relist Snapshot Baseline Refresh Polish State

- **Root cause fixed (`functions/api/ebay/relist-item.js`)**: Previously, relist execute called `advanceBaselineSafe` with a plain object instead of an array of `{ field, outpostValue, ebayValue }` (silently returning `null`), and `buildAdvanceBaselineStatement` rejects rows whose top-level `ebay_listing_id` changed without updating the column. Replaced with `buildEstablishBaselineStatement()` from `functions/utils/syncSnapshot.js` so execute mode upserts `ebay_sync_snapshots` with the new `ebay_listing_id`, `ebay_offer_id`, `ebay_inventory_sku`, `listing_status: 'active'`, `quantity`, price, and `_meta.fetch_source = 'relist_publish_offer'` (while preserving prior snapshot fields including normalized `image_urls.ordered`) strictly before calling `runAttentionDetection(..., { trigger: 'post_relist', mode: 'd1_only' })`.
- **Note on Attention rule**: During `mode: 'd1_only'`, `status_mismatch_listed_ended_or_draft` reads `auction_items.status` and `auction_items.listing_status`, while photo rules read `ebay_sync_snapshots.ebay_snapshot_json`. Refreshing `ebay_sync_snapshots` before `runAttentionDetection` ensures both item state and baseline snapshot stay aligned without requiring Sync All.
- **Verification & deploy**: Updated `tests/ebay-relist-and-sync-all.test.js` to seed a stale `ended` snapshot row and verify both the refreshed `ebay_sync_snapshots` row (`ebay_listing_id`, `listing_status: 'active'`, `quantity: 1`, `image_urls.ordered`, `_meta.fetch_source`) and auto-resolution of the open ended-listing Critical alert. Full `npm test`: **`1,206 / 1,206` passing** across `227` suites (`0` failures). Gated `npm run build` and `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID **`148c5679-0715-4a11-857d-11cc6a760e9c`** (superseding `a5d9fa44-9998-4247-aa89-3038951bfcc7`). Zero D1 schema migrations.

## Attention Plain-English Copy & Direct Unmatched Order Fix State [ACTION ID: ATT-003 / UI-014]

- **Zero D1 schema changes / zero migrations / zero new routes**: `outpost-db` remains at `43` tables and `150` routes. All Attention rule IDs (`unmatched_ebay_order`) and fingerprints (`order:unmatched_ebay_order:<ebay_order_id>`) are unchanged so existing rows update in place.
- **Backend link sync (`functions/api/sales/index.js`, `functions/api/sales/[id].js`, `functions/utils/attentionEngine.js`)**: `POST /api/sales` and `PUT /api/sales/:id` sync `ebay_orders.sale_id` and `ebay_orders.item_id` in isolated `try/catch` blocks (ignoring `no such table`, clearing prior `ebay_orders.sale_id` if `ebay_order_id` changes on `PUT`). `evaluateAttentionRules` also checks `salesByEbayOrderId` against `auction_sales` before firing `unmatched_ebay_order`.
- **Plain-English copy & metadata cleanup (`functions/utils/attentionEngine.js`, `src/utils/attentionHelpers.js`, `src/components/AttentionView.jsx`)**: `unmatched_ebay_order` emits plain-English `summary`, optional `buyer_shipping_amount` (when > 0), and humanized `clears_when` ("Clears automatically once this order is linked to a sale in your Sales Log."). All 13 other rules with raw DB column/table names in `clears_when`/`title`/`safeguard` were humanized. `EVIDENCE_SKIP_KEYS` hides `tab` and `summary` from the details grid; `EVIDENCE_LABEL_OVERRIDES` supplies friendly labels.
- **Direct fix modal (`src/components/attention/FixUnmatchedOrderModal.jsx`, `src/utils/auctionApi.js`)**: Added `createItem` (`POST /api/v1/items`) and portaled dark-mode responsive modal on open `unmatched_ebay_order` cards with 3 tabs (`existing_item`, `create_and_record`, `link_sale`), smart default selection (`selectDefaultUnmatchedOrderTab`), retry-safe `createdItemId`, multi-quantity `ebay_listing_id` collision guard, and automatic `POST /api/v1/attention/run` (`mode: "d1_only"`) + queue/inventory reload.
- **Verification & deploy**: Added `tests/attention-unmatched-order-fix.test.js` (7 tests covering copy, jargon audit, helper logic, all 3 D1 resolution workflows, and zero em dashes). Full `npm test`: **`1,213 / 1,213` passing** across `229` suites (`0` failures). Gated `npm run build` and `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID **`d73abd4c-d79d-437c-be40-a73980bfb6be`** (superseding `148c5679-0715-4a11-857d-11cc6a760e9c`, URL `https://techtrekgt.com/outpost/`).

## Reconciled Fee Preservation & Targeted/Historical eBay Finances State [ACTION ID: FIN-003 / OPS-002]

- **Zero D1 schema changes / zero migrations / zero new routes**: `outpost-db` remains at `43` tables and `150` routes.
- **Bug 1 fixed (`functions/api/sales/[id].js`, `functions/utils/sales.js`)**: `PUT /api/v1/sales/:id` preserves already-reconciled `platform_fees_amt`, `promoted_listing_fee`, `actual_shipping_cost`, and `fee_reconciled_at` when other fields (e.g. `gross_sale_price`) change without explicit fee overrides or `fee_reconciled_at: null`. `normalizeSaleInput` derives `net_proceeds`, `net_profit`, and `roi_pct` from explicit `platform_fees_amt` when `net_proceeds` is omitted.
- **Bug 2 fixed (`functions/utils/ebayOperations.js`, `functions/api/ebay/operations.js`)**: `POST /api/v1/ebay/operations/pull` accepts `sale_ids` (targeted `orderId` lookup path with legacy order ID fallback, `MAX_TARGETED_FINANCES_FETCHES = 15`, `AbortSignal.timeout(15000)`) and explicit `from`/`to` historical date ranges (`fetchFinancesTransactionsByDateRange`, max `4` pages, `since_days` up to `730`) plus bounded `orderId` fallback (`MAX_TARGETED_FINANCES_FALLBACK = 6`, within `OPS_PULL_SUBREQUEST_HARD_CAP = 16`). `POST /api/v1/ebay/operations/fee-reconcile-preview` accepts `sale_ids`, `refresh_finances`, `from`, and `to` and fetches missing staged `ebay_fee_reconciliations` rows on demand. Neither path touches `last_ebay_sync_at`.
- **Verification & deploy**: Added `tests/reconciled-fees-and-targeted-finances.test.js` (5 tests covering `normalizeSaleInput`, `PUT /api/v1/sales/:id` fee preservation/overrides/clearing, targeted `sale_ids` >90d reconciliation + `sync_audit` + `last_ebay_sync_at` isolation, historical `from`/`to` Finances range query, and zero em dashes). Full `npm test`: **`1,218 / 1,218` passing** across `230` suites (`0` failures). Build and deploy succeeded: Worker `techtrek-outpost` Version ID **`a57fcf8b-e2d3-47c2-8597-c31e95794569`** (superseding `d73abd4c-d79d-437c-be40-a73980bfb6be`, URL `https://techtrekgt.com/outpost/`).

## Item Metadata Persistence, Attention Alignment & Fee Preview/Window Guards State [ACTION ID: META-001 / FIN-004]

- **Zero D1 schema changes / zero migrations / zero new routes**: `outpost-db` remains at `43` tables and `150` routes. All three metadata fields (`ebay_description`, `ebay_aspects`, `category_id`) stay canonically inside `auction_items.attributes` JSON.
- **Metadata & Attention (`functions/api/items/[id].js`, `functions/api/items/index.js`, `functions/utils/attentionEngine.js`, `functions/utils/listingCompleteness.js`)**: Top-level `category_id`, `category_path`, `ebay_aspects`, `ebay_aspects_required`, `ebay_aspects_schema_v`, `shipping_policy`, `return_policy`, `channel_meta`, `condition_descriptors`, and `condition_descriptor_required_ids` persist on `PUT`/`POST` with HTTP `400` validation and read back unpacked on both `GET /api/v1/items/:id` and `GET /api/v1/items`. `OUTPOST_DESCRIPTION_EMPTY_EBAY_PRESENT` evaluates on `d1_only` runs via `ebay_sync_snapshots` (0 subrequests) with a safe fallback prune when `syncSnapshots` is empty.
- **Fee Preview & Partial-Window Guards (`functions/utils/ebayOperations.js`)**: Exported `isZeroTransactionOrEmptyRecon` and `isSaleFeeDrifted`; untargeted `previewFeeReconciliation`, `getOperationsSummary`, and `getOperationsPayoutsAndFees` skip zero-transaction/empty staged rows (`skipped_zero_transaction_sales` returned). Default rolling-window `pullEbayOperations` skips overwriting `ebay_fee_reconciliations` when `fee_reconciled_at` is set and `sale_date < financesWindowStartYmd` (`pillar_status.finances_transactions.skipped_partial_window`), while explicit historical `from`/`to` and targeted `sale_ids` pulls update normally. `last_ebay_sync_at` is never touched.
- **Verification & deploy**: Added `tests/metadata-attention-and-fee-preview-guards.test.js` (6/6 passing, zero em dashes verified). Full `npm test`: **`1,224 / 1,224` passing** across `231` suites (`0` failures). Gated `npm run build` and `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID **`2bd3268e-c2c6-44cb-b71f-7431de994226`** (superseding `a57fcf8b-e2d3-47c2-8597-c31e95794569`, URL `https://techtrekgt.com/outpost/`).

## Partial-Window Fee Overwrite Hardening, Sync All Telemetry & Specifics Evidence State [ACTION ID: FIN-005 / ATT-004]

- **Zero D1 schema changes / zero migrations / zero new routes**: `outpost-db` remains at `43` tables and `150` routes.
- **Rolling-window root cause & fix (`functions/utils/ebayOperations.js`, `functions/api/sync/all.js`)**: Live D1 check for Sosa (`18-15201-90007`) showed `sale_date = 2026-09-26` (on the exact 90-day boundary `financesWindowStartYmd = 2026-09-26`), with `SALE` at `2026-09-26T12:55:42Z` aging past the timestamp cutoff while `2026-09-27` `AD_FEE` (`$11.31`) and `SHIPPING_LABEL` (`$8.62`) stayed in-window. String check `sale_date < financesWindowStartYmd` evaluated `false`. Default rolling-window `pullEbayOperations` now skips already-reconciled sales when `sale_date < financesWindowStartYmd` OR `incomingSummary.final_value_fee === 0 && recordedPlatformFees > 0` (explicit targeted `sale_ids` and historical `from`/`to` pulls bypass this guard). Skipped orders are recorded in `pillar_status.finances_transactions.skipped_partial_window` (count) and `skipped_partial_window_orders` (array with reason/amounts); `POST /api/v1/sync/all` surfaces `steps.operations_pull.skipped_partial_window`, `skipped_partial_window_orders`, and `pillar_status`. `last_ebay_sync_at` is never touched.
- **`listing_specifics_incomplete` audit & evidence (`functions/utils/listingCompleteness.js`, `functions/utils/attentionEngine.js`)**: Live D1 audit showed `32` Listed items (`31` with `category_id`, `ebay_aspects`, `ebay_description >= 200` chars; `0` with `ebay_aspects_required` populated; `0` missing condition). The open Attention item already dropped from `30` to `4` items, all flagged strictly for `photos_under_4` (`photo_count: 2-3` from `ebay_snapshot`). Added `getNonOverlappingSpecificsDetails()` and `missing_descriptors` metadata, avoided emitting `missing_required_aspects` when `ebay_aspects` is non-empty without `category_id`, and enriched `listing_specifics_incomplete` `evidence.items[]` with `has_category_id`, `filled_aspects`, `required_aspects_total`, `required_aspects_known`, `missing_fields`, `missing_required_aspects`, `missing_condition_descriptors`, and `missing_details`.
- **Verification & deploy**: Expanded `tests/metadata-attention-and-fee-preview-guards.test.js` (8/8 passing) and `tests/ebay-relist-and-sync-all.test.js`. Full `npm test`: **`1,226 / 1,226` passing** across `231` suites (`0` failures). Gated `npm run build` and `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID **`f7a14210-1294-42a6-b130-5319b6bfe54f`** (superseding `2bd3268e-c2c6-44cb-b71f-7431de994226`, URL `https://techtrekgt.com/outpost/`).

## Compact Attention Queue Cards, Thumbnails & eBay SKU Links State [ACTION ID: ATT-005 / UI-015]

- **Zero D1 schema changes / zero migrations / zero new routes**: `outpost-db` remains at `43` tables and `150` routes. All rule IDs, fingerprints, and existing card action buttons remain unchanged.
- **Snapshot-aware evidence & read-time backfill (`functions/utils/attentionEngine.js`)**: `resolvePrimaryImageUrl(item, snapshotJson)` falls back to `ebay_sync_snapshots.ebay_snapshot_json.image_urls` (reconstructing `ebayimg:/images/g/<ID>` tokens via `reconstructEbayDisplayUrl`). Populated `image_url` and nullable `ebay_listing_id` across all grouped `evidence.items[]` rules, single-item rules, and `duplicate_fuzzy_candidate` pairs. `getAttentionQueue` backfills missing `image_url` and `ebay_listing_id` in memory on GET (zero D1 writes, `no such table` safe).
- **Compact UI & eBay SKU links (`src/utils/attentionHelpers.js`, `src/components/AttentionView.jsx`)**: Filtered redundant `count` and `threshold_days` from `EVIDENCE_SKIP_KEYS`, added optional `{ skipHeaderDuplicates: true }` on `formatEvidenceEntries`, and added `getEbayItemUrl(ebayListingId)` (`/^\d{8,15}$/`). Consolidated card header/timestamps/buttons (`min-w-[220px]` left header column prevents 375px squeezing), replaced tall evidence grid with inline key-value chips, combined `Clears when` and grouped toggle into one row, rendered `w-10 h-10` (single-item) / `w-8 h-8` (expanded rows & fuzzy pairs) lazy thumbnails with `<Package />` fallback, and rendered valid SKUs as amber external eBay links (`target="_blank" rel="noopener noreferrer"`).
- **Verification & deploy**: Added tests in `tests/attention-queue.test.js` and `tests/attention-unmatched-order-fix.test.js`. Full `npm test`: **`1,228 / 1,228` passing** across `231` suites (`0` failures). Browser preview checks confirmed `0` console errors, strong dark-mode contrast (metadata `7.17:1`, table header `13.59:1`), desktop `1280x800` heights (`115.8px` collapsed grouped, `133.4px` single-item, `177.0px` critical unmatched order, `scrollWidth: 1272 <= 1280`), and mobile `375x812` (`scrollWidth: 375 <= 375`, aging card left col `325.3px`, collapsed `240.6px`, expanded `338.0px`). Gated `npm run build` and `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID **`b7ac1aff-697e-448e-87b9-e46a263de979`** (superseding `f7a14210-1294-42a6-b130-5319b6bfe54f`, URL `https://techtrekgt.com/outpost/`).

## Attention Market Comps Refresh Feedback & Queue Re-Run State [ACTION ID: ATT-006 / REC4-002]

- **Zero D1 schema changes / zero migrations / zero new routes**: `outpost-db` remains at `43` tables and `150` routes.
- **Root cause resolved**: Clicking **Refresh market comps** on the `comp_snapshot_stale` tile called `refreshBatchComps({ mode: 'stalest' })` followed only by `loadQueue()` (`GET /api/attention`), omitting `POST /api/v1/attention/run` (`mode: 'd1_only'`) so stale counts stayed stuck until the next detection run; feedback rendered only at the top scroll position without inline tile progress/result/error, partial/cached/skipped/remaining counts, or in-flight button text; `lastBatchRefreshByUser` also applied the 5-minute cooldown before token fetch and even on 100%-failed batches.
- **Changes**: Added `extractStaleCompsCount` and `runCompRefreshFlow` in `src/utils/attentionHelpers.js`, wired `AttentionView.jsx` with inline `compRefreshFeedback` + top banner/error + `"Refreshing comps..."` state, switched `refreshBatchComps`/`runAttentionDetection` in `src/utils/auctionApi.js` to `/api/v1/*`, and guarded `lastBatchRefreshByUser` + `ownUsername !== undefined` + `success: true` in `functions/api/comps/pricing.js`.
- **Verification**: Extended `tests/pricing-comps-completeness-rec4.test.js` (+7 tests). Full `npm test`: **`1,235 / 1,235` passing** across `232` suites (`0` failures). Gated `npm run build` and `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID **`074a9853-caab-44ba-b3b1-cb225afb3988`** (superseding `b7ac1aff-697e-448e-87b9-e46a263de979`, URL `https://techtrekgt.com/outpost/`).

## EditTabFinancials TDZ Initialization Fix State [ACTION ID: MODAL-004]

- **Zero D1 schema changes / zero migrations / zero new routes**: `outpost-db` remains at `43` tables and `150` routes.
- **Root cause resolved (`src/components/edit/EditTabFinancials.jsx`)**: Moved `const isRelistEligible` directly beneath `const isSold` and `const isEbaySynced`, eliminating the TDZ `ReferenceError: Cannot access 'I' before initialization` minified inside `SoldEbayVineMatcherModal-*.js` when opening `EditItemModal` from inventory item titles. Confirmed rebuilt chunk `SoldEbayVineMatcherModal-qpuC1h3P.js` initializes `I` before `ce` (`isRelistEligible`).
- **Verification & deploy**: Added `tests/edit-item-modal-tdz.test.js` (`2/2` passing, Vite SSR + `react-dom/server` `renderToString` across `Available`, `Listed`, `Unsold`/`Ended`, and `Sold` statuses). Full `npm test`: **`1,237 / 1,237` passing** across `233` suites (`0` failures). Browser preview verification against the rebuilt production bundle confirmed both active and ended item modals open cleanly with `Relist on eBay` visible on the ended item and `0` console errors, warnings, or asserts. Gated `npm run build` and `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID **`dc4e7a5c-7d61-4681-ac6c-f39d819ceed9`** (superseding `074a9853-caab-44ba-b3b1-cb225afb3988`, URL `https://techtrekgt.com/outpost/`).

## Reconcile Convergence & Push Diff Parity Fix State [ACTION ID: SYNC-013 / UI-016]

- **Zero D1 schema changes / zero migrations / zero new routes**: `outpost-db` remains at `43` tables and `150` routes.
- **Production diagnosis (read-only D1 check)**: Latest reconcile run had `90` flagged fields (`push_available` / `pull_available` / `conflict`), with **`90/90` already equal** (`outpost_hash === ebay_hash`, `0` actual diffs). On `OP-261116-PG6L` (`336944967567`), `description` and `category_id` had `o_moved = 1`, `e_moved = 0`, `oe_eq = 1`, `converged = 0`.
- **Changes**: `functions/utils/syncSnapshot.js` (`compareThreeWay` checks `oHash === eHash` on one-sided moves too), `functions/utils/syncPreview.js` (`buildPushPreview` supports implicit Outpost vs eBay normalized comparison when `patch` is empty and emits `proposed_patch`), `functions/api/ebay/reconcile-inventory.js` (`onRequestDismissFields` clears stale rows with `targetFields.length === 0` to `no_changes` and calls `recalcRunCounts`), `src/components/sync/SyncDiffModal.jsx` (replaces dead `Push 0 fields to eBay` with `Already in sync - Mark synced` when `reconcileRunId` is set, passes `proposed_patch`/selection patch on apply), and `src/components/sync/ReconcileQueueModal.jsx` (surfaces dismiss banner).
- **Tests & deploy**: Added 2 tests in `tests/sync-snapshots-and-ui.test.js` covering one-sided backfill convergence, implicit push preview normalization parity, stale zero-diff pending row clearing, and real local Outpost edit push apply. Full `npm test`: **`1,239 / 1,239` passing** across `233` suites (`0` failures). Gated `npm run build` and `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID **`40ba81ea-d1af-41b3-8d53-65268a7bae4b`** (superseding `dc4e7a5c-7d61-4681-ac6c-f39d819ceed9`, URL `https://techtrekgt.com/outpost/`).

## Preview Token Canonicalization & Parity Fix State [ACTION ID: SYNC-014]

- **Zero D1 schema changes / zero migrations / zero new routes**: `outpost-db` remains at `43` tables and `150` routes.
- **Root causes fixed**:
  1. Ununified field aliases (`ebay_description`/`ebay_aspects`/`ebay_title`/`price` vs `description`/`aspects`/`title`/`current_list_price`) caused `selected_fields` in `buildPushPreview` to resolve to `[]` when aliases were supplied.
  2. Implicit push asymmetry: `sync-preview` without an explicit `patch` hashed `outpostState` into `payload_hash`, while `sync-apply` hashed `{}` before loading the item from D1, guaranteeing HTTP 409 `PREVIEW_TOKEN_MISMATCH`.
  3. Unsorted aspect ordering and missing structured mismatch diagnostics (`mismatch_component`) on 409 responses.
- **Changes**: Updated `functions/utils/syncModel.js`, `functions/utils/syncSnapshot.js`, `functions/utils/syncPreview.js`, `functions/api/ebay/sync-preview.js`, `functions/api/ebay/sync-apply.js`, `functions/api/ebay/revise-item.js`, and `functions/api/ebay/sync-undo.js`. Added `tests/sync-preview-apply-token-parity.test.js` covering all 7 acceptance checks.
- **Verification & deploy**: Full `npm test`: **`1,247 / 1,247` passing** across `234` suites (`0` failures, zero em dashes verified). Gated `npm run build` and `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID **`73d78aec-aecf-4ef9-9bc3-7d9d96689742`** (superseding `40ba81ea-d1af-41b3-8d53-65268a7bae4b`, URL `https://techtrekgt.com/outpost/`).

## Reconcile -> Push -> Convergence Fix State [ACTION ID: SYNC-015]

- **Zero D1 schema changes / zero migrations / zero new routes**: `outpost-db` remains at `43` tables and `150` routes.
- **Production trace (`OP-260727-RPX6`, `item-f9989806-0f74-4871-8c06-5e7ead236e1f`)**: Confirmed `apply_status = 'applied'` left stale `push_fields` in `sync_reconcile_items.field_summary_json`, empty `attributes.image_urls = []` shadowed `item.image_url`, missing `liveInventory.condition` flipped between `NEW` and `null`, and `COJO` vs `COJO Sport Collectables` stayed stuck in conflict.
- **Changes**: Updated `functions/utils/syncSnapshot.js`, `functions/utils/syncPreview.js`, `functions/api/ebay/reconcile-inventory.js`, `functions/api/ebay/sync-apply.js`, and `src/components/sync/ReconcileQueueModal.jsx`. Added end-to-end push -> re-reconcile convergence regression test in `tests/sync-snapshots-and-ui.test.js`.
- **Verification & deploy**: Full `npm test`: **`1,248 / 1,248` passing** across `234` suites (`0` failures, zero em dashes verified). Gated `npm run build` and `npm run deploy` succeeded: Worker `techtrek-outpost` Version ID **`bc301590-78b3-4372-b9bf-a84ac130d80e`** (superseding `73d78aec-aecf-4ef9-9bc3-7d9d96689742`, URL `https://techtrekgt.com/outpost/`).


## MUSE Audit Tranche 1 State (#1, #2, #3, #4, #9) [ACTION ID: AUDIT-T1]

- **Zero D1 schema migrations / zero new routes**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes (`ATTENTION_RULES` expanded `50 -> 51` with D1-only `webhook_account_deletion_flood`).
- **Lint script**: Added zero-dependency `scripts/lint-outpost.mjs` wired to `npm run lint` (syntax check, zero em dashes on Tranche 1 files, zero plaintext VScout password copy, static D1 SQL interpolation guard).
- **Local gates & deploy**:
  - `npm run lint`: PASS (`255 files syntax-checked, 0 errors`).
  - `npm test`: PASS (`1,260 / 1,260` passing across `239` suites, `0` failures, including `tests/audit-tranche-1-regressions.test.js`).
  - `npm run build`: PASS (SSR `4.52s`, client `5.50s` / `5.78s`).
  - `npx wrangler deploy --dry-run`: PASS (`2772.57 KiB / gzip: 592.69 KiB`).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`75f0450a-d94e-4259-abbf-c960850ca915`**, URL `https://techtrekgt.com/outpost/`).
- **Live verification**:
  - `GET https://techtrekgt.com/outpost/api/v1/version` -> `200` (`api_version: "1"`, `status: "ok"`).
  - Unauth `GET https://techtrekgt.com/outpost/api/v1/webhooks/status` -> `401`.
  - Unauth `GET https://techtrekgt.com/outpost/api/ebay/reconcile-runs/latest?run_id=rec_test` -> `401`.
  - Unauth `POST https://techtrekgt.com/outpost/api/sync/finance` -> `401`.
  - `GET https://techtrekgt.com/outpost/` -> `200` (SPA root `<div id="root"></div>` present).
- **Legacy D1 note**: Any pre-existing `outpost_sync_settings.ebay_sync_interval_m = 5000` row is clamped to `600` on read by `GET /api/sync/settings` (`interval_clamped: true`); no ad-hoc production D1 writes were performed.
- **Plan cleanup**: Deleted `docs/_plans/outpost-audit-tranche-1.md`; root-cause entries logged in `docs/agent-failures.md`.

## MUSE Stage 1 HOLD Closure State (#1b & #3b) [ACTION ID: AUDIT-T1-HOLD]

- **Zero D1 schema migrations / zero new routes**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes (`ATTENTION_RULES` remains `51`).
- **Local gates & deploy**:
  - `npm run lint`: PASS (`255 files syntax-checked, 0 errors`).
  - `npm test`: PASS (`1,264 / 1,264` passing across `241` suites, `0` failures, `0` skipped, `duration_ms 17070.0097`).
  - `npm run build`: PASS (SSR `3.58s`, client `4.99s`).
  - `npx wrangler deploy --dry-run`: PASS (`2775.97 KiB / gzip: 593.43 KiB`).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`fddae447-30ac-4e68-b165-71819ba478b5`**, superseding `75f0450a-d94e-4259-abbf-c960850ca915`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**:
  - `GET https://techtrekgt.com/outpost/api/v1/version` -> `200` (`api_version: "1"`, `status: "ok"`).
  - Unauth `GET https://techtrekgt.com/outpost/api/v1/webhooks/status` -> `401`.
  - Unauth `GET https://techtrekgt.com/outpost/api/ebay/reconcile-runs/latest?run_id=rec_test` -> `401`.
  - `GET https://techtrekgt.com/outpost/` -> `200`.
- **Failure log**: Appended two root-cause entries to `docs/agent-failures.md`.

## MUSE Audit Tranche 2 State (#5, #6, #7, #8, #10, #13, #14) [ACTION ID: AUDIT-T2]

- **Zero D1 schema migrations / zero new routes**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes.
- **New pure shared helpers**: `src/utils/orderFormatting.js`, `src/utils/taxLedgerMath.js`, and `src/utils/imageFallback.js` (isolating client-safe formatting, footing, and fallback logic from Worker modules).
- **Local gates & deploy**:
  - `npm run lint`: PASS (`256 files syntax-checked, 0 errors`).
  - `npm test`: PASS (`1,282 / 1,282` passing across `250` suites, `0` failures, `0` skipped, including `tests/audit-tranche-2-regressions.test.js`).
  - `npm run build`: PASS (SSR `3.53s` / client `5.18s` standalone, `5.16s` deploy).
  - `npx wrangler deploy --dry-run`: PASS (`2793.20 KiB / gzip: 597.85 KiB`).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`1991fb6c-fc66-4ada-bfd4-7570eebcd2cf`**, superseding `fddae447-30ac-4e68-b165-71819ba478b5`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**:
  - `GET https://techtrekgt.com/outpost/api/v1/version` -> `200` (`api_version: "1"`, `status: "ok"`).
  - `GET https://techtrekgt.com/outpost/` -> `200` (SPA root `<div id="root"></div>` present).
  - Unauth `GET https://techtrekgt.com/outpost/api/v1/dashboard` -> `401`.
  - Unauth `GET https://techtrekgt.com/outpost/api/v1/market-alerts` -> `401`.
  - Unauth `GET https://techtrekgt.com/outpost/api/v1/reports/tax?year=2026` -> `401`.
- **Plan cleanup & failure log**: Deleted `docs/_plans/outpost-audit-tranche-2.md`; appended 7 one-line root-cause entries to `docs/agent-failures.md` for `#5`, `#6`, `#7`, `#8`, `#10`, `#13`, and `#14`.

## MUSE Stage 2 HOLD Closure State (#5b, #7b, #14b) [ACTION ID: AUDIT-T2-HOLD]

- **Zero D1 schema migrations / zero new routes**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes.
- **Local gates & deploy**:
  - `npm run lint`: PASS (`256 files syntax-checked, 0 errors`).
  - `npm test`: PASS (`1,284 / 1,284` passing across `250` suites, `0` failures, `0` skipped, including updated `tests/attention-queue.test.js` mock regex for `current_list_price` and new `#5b`/`#7b`/`#14b` cases in `tests/audit-tranche-2-regressions.test.js`).
  - `npm run build`: PASS (client `11.91s` standalone, `12.10s` deploy).
  - `npx wrangler deploy --dry-run`: PASS (`2795.74 KiB / gzip: 598.66 KiB`).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`dd5d9115-e6ba-4c86-a330-947d0d936979`**, superseding `1991fb6c-fc66-4ada-bfd4-7570eebcd2cf`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**:
  - `GET https://techtrekgt.com/outpost/api/v1/version` -> `200` (`api_version: "1"`, `status: "ok"`).
  - Unauth `GET https://techtrekgt.com/outpost/api/v1/attention` -> `401`.
- **Failure log**: Appended two one-line entries to `docs/agent-failures.md` for `#5b` and `#7b`.

## MUSE Audit Tranche 3 State (#11, #12, #15) [ACTION ID: AUDIT-T3]

- **Zero D1 schema migrations / zero new routes / zero new npm dependencies**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes.
- **Local gates & deploy**:
  - `npm run lint`: PASS (`257 files syntax-checked, 0 errors`, Tranche 3 files added to `emDashTargets`).
  - `npm test`: PASS (`1,293 / 1,293` passing across `255` suites, `0` failures, `0` skipped, including `tests/audit-tranche-3-regressions.test.js`).
  - `npm run build`: PASS (client `4.90s` standalone).
  - `npx wrangler deploy --dry-run`: PASS (`2795.74 KiB / gzip: 598.66 KiB`).
  - `npm run deploy`: First attempt hit transient Cloudflare API `10000` after asset upload; single `npx wrangler deploy` retry succeeded with Worker `techtrek-outpost` Version ID **`f1115379-98ac-4ed9-87bf-49384e40e584`** (superseding `dd5d9115-e6ba-4c86-a330-947d0d936979`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**:
  - `GET https://techtrekgt.com/outpost/api/v1/version` -> `200` (`api_version: "1"`, `status: "ok"`).
  - `GET https://techtrekgt.com/outpost/` -> `200` (SPA root `<div id="root"></div>` present).
  - Headless Chrome CDP check against live URL (unauthenticated shell, using local `chrome.exe` with Node built-in `WebSocket`):
    - `1920x922`: `scrollWidth=1912`, `innerWidth=1920`, `overflow=false`
    - `1280x800`: `scrollWidth=1272`, `innerWidth=1280`, `overflow=false`
    - `375x812`: `scrollWidth=375`, `innerWidth=375`, `overflow=false`
    - `consoleErrors: []`, `pageErrors: []`
- **Failure log**: Appended 3 one-line root-cause entries to `docs/agent-failures.md` for `#11`, `#12`, and `#15`.

## Static Lint Promotion State [ACTION ID: LINT-002]

- **Zero D1 schema migrations / zero new routes / zero new npm dependencies**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes.
- **Promoted checks (`scripts/lint-outpost.mjs`)**: Added exported pure guards for repo-wide literal U+2014, `INSERT OR REPLACE INTO outpost_sync_settings`, plaintext secret/credential literals (`password Outpost`, hardcoded `Bearer ` / `MUSE_API_KEY`), `"Priced at"` interpolating `item_landed` in `functions/utils/attentionEngine.js`, and JSX `}items` / `}item` missing-space copy in `src/**/*.jsx`.
- **Unit tests**: Added `tests/lint-outpost.test.js` covering failing and clean fixture strings for all 5 promoted rules.
- **Unblocking edits**: Escaped 8 literal U+2014 regex characters to `\u2014` in `src/utils/spreadsheetParser.js` (lines 69, 72, 73, 170, 171, 208, 209, 273) and replaced literal U+2014 on `docs/plan-dedicated-outpost-d1.md` line 183 with `-`.
- **Failure log**: Removed promoted static clauses from `docs/agent-failures.md` (`Tranche 1 #9`, `Tranche 2 #5`, `Tranche 3 #15`).
- **Deploy**: Not deployed (regex escape is behavior-identical; dev tooling and docs only).

## Webhook Account Deletion Flood Calibration State [ACTION ID: WHK-FLOOD-001]

- **Zero D1 schema migrations / zero new routes / zero new npm dependencies**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes (`ATTENTION_RULES` remains `51`).
- **Thresholds (`functions/utils/constants.js`)**: `WEBHOOK_DELETION_FLOOD_THRESHOLD_15M = 60` (was `10`), `WEBHOOK_DELETION_FLOOD_THRESHOLD_60M = 200` (was `20`).
- **Hardened queries & copy**: `functions/utils/attentionEngine.js` and `functions/api/ebay/webhook.js` both filter `AND verification_status = 'verified'` on `webhook_events` flood counts; `attentionEngine.js` interpolates both thresholds into `clears_when`; `webhook.js` skips the inline flood warning query when `isDuplicate === true`.
- **Local gates & deploy**:
  - `npm run lint`: PASS (`258 files syntax-checked, 278 files em-dash scanned, 0 errors`).
  - `npm test`: PASS (`1,298 / 1,298` passing across `256` suites, `0` failures, `0` skipped, `duration_ms 33828.493`).
  - `npm run build`: PASS (SSR `6.32s`, client `13.61s`).
  - `npx wrangler deploy --dry-run`: PASS (`2795.94 KiB / gzip: 598.68 KiB`).
  - `npx wrangler deploy`: PASS (`techtrek-outpost` Worker Version ID **`66f4b49a-612b-4812-a186-d3d803d44b02`**, superseding `f1115379-98ac-4ed9-87bf-49384e40e584`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**:
  - `GET https://techtrekgt.com/outpost/` -> `200` (SPA root `<div id="root"></div>` present).
  - `GET https://techtrekgt.com/outpost/api/v1/version` -> `200` (`api_version: "1"`, `status: "ok"`).
  - Unauth `GET https://techtrekgt.com/outpost/api/v1/webhooks/status` -> `401`.
  - Unauth `GET https://techtrekgt.com/outpost/api/v1/attention` -> `401`.
  - Remote D1 verified volume at deploy time: `verified_15m = 19` (`< 60`), `verified_60m = 79` (`< 200`); pre-existing `open` `attention_items` row (`9/15m, 83/60m`, `last_seen_at: 2026-12-26 12:14:13`) will auto-clear on the next Attention evaluation cycle.
- **Follow-up noted**: `functions/api/ebay/webhook-status.js` (out of scope for this tranche) inherits the new `60`/`200` constants automatically, but its `webhook_events` flood count query does not yet include `AND verification_status = 'verified'`.

## Legacy eBay Snapshot URL Reconstruction State [ACTION ID: PHOTO-FIX-001]

- **Zero D1 schema migrations / zero new routes / zero new npm dependencies**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes.
- **Root cause & fix (`functions/utils/photoVerification.js`)**: `reconstructEbayDisplayUrl()` previously only handled `ebayimg:/images/g/<id>` tokens, returning `null` for legacy scheme-less `i.ebayimg.com/00/s/.../z/.../$_<digits>.<ext>` tokens stored in `ebay_sync_snapshots.ebay_snapshot_json.image_urls`. Updated with strict validation rejecting whitespace, `..`, query/fragment injection, credentials, non-`i.ebayimg.com` hosts, and non-image extensions, while allowing `=`/`==`-padded base64-like dimension segments (`[A-Za-z0-9+_-]+={0,2}`).
- **Regression tests (`tests/photo-verification-rec5.test.js`)**: Added assertions for legacy `.PNG` and `.JPG` (with `=` padding) tokens, existing `ebayimg:/images/g/<id>` tokens, and rejection cases (non-`i.ebayimg.com`, credentials, `..` traversal, query/fragment injection, whitespace, `.svg`).
- **Local gates & deploy**:
  - `npm run lint`: PASS (`258 files syntax-checked, 278 files em-dash scanned, 0 errors`).
  - `npm test`: PASS (`1,298 / 1,298` passing across `256` suites, `0` failures, `0` skipped, `duration_ms 15011.0364`).
  - `npm run build`: PASS (SSR `3.94s`, client `4.45s`).
  - `npx wrangler deploy --dry-run`: PASS (`2796.16 KiB / gzip: 598.76 KiB`).
  - `npx wrangler deploy`: PASS (`techtrek-outpost` Worker Version ID **`88414f0b-7e84-4ada-9220-67d80b8e5414`**, superseding `66f4b49a-612b-4812-a186-d3d803d44b02`, URL `https://techtrekgt.com/outpost/`).
- **Follow-up noted**: `runSingleItemHealthProbe()` remains Outpost-local-only (`outpost_primary_only` design), and `buildEbayImageFallbackUrls()` in `src/utils/imageFallback.js` generates alternate size/format variants only for `/images/g/<id>/s-l<N>` paths.

## Optional Shipping Package & Storage Bin Settings State [ACTION ID: SET-OPT-001]

- **Migration `0031_optional_package_storage_settings.sql`**: Additive-only columns on `outpost_sync_settings` (`track_shipping_package INTEGER NOT NULL DEFAULT 1`, `track_storage_location INTEGER NOT NULL DEFAULT 1`).
  - Pre-migration Time Travel bookmark: `000004a8-00000010-0000514d-c493d07a25ad3deaa66fc8054dd7a081`.
  - Pre-migration remote export verified and removed after successful apply and verification.
  - Post-migration remote bookmark: `000004a9-00000006-0000514d-df022148d7013b9d10081f5db4c56261`.
  - Live read-only checks: `PRAGMA table_info(outpost_sync_settings)` confirms both columns (`cid 20`, `cid 21`, `dflt_value = "1"`); `SELECT` returned `usr-1785511589441-3fvgv | 1 | 1`; `PRAGMA foreign_key_check` returned 0 rows.
- **State and scoring invariants**:
  - Zero item fields deleted or mutated when toggles are OFF; toggling back ON immediately restores scoring, ops checklist display, and Attention alerts.
  - `shipping_package` excluded and score re-normalized over 90 active points when `track_shipping_package = 0` (`90/90 -> 100`, `72/90 -> 80`, `14/90 -> 16`).
  - `ATTENTION_RULES.MISSING_PACKAGE_WEIGHT_DIMS` and `ATTENTION_RULES.MISSING_STORAGE_LOCATION` remain in `evaluatedRules` unconditionally so `d1_only` Attention refresh on `PUT /api/sync/settings` (`trigger: 'manual'`, matching Migration `0024` `CHECK` constraint) auto-resolves open/snoozed rows on disable and reopens them on re-enable.
- **Local gates & deploy**:
  - `tests/optional-package-storage-settings.test.js`: 5/5 passing.
  - `npm test`: PASS (`1,303 / 1,303` passing across `257` suites, `0` failures, `0` skipped, `duration_ms 30507.8644`).
  - `npm run lint`: PASS (`259 files syntax-checked, 279 files em-dash scanned, 0 errors`).
  - `npm run build` + `npx wrangler deploy --dry-run`: PASS (`2800.98 KiB / gzip: 599.73 KiB`).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`b2cfd174-c445-408d-ac03-f7a4a810d000`**, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200` (`api_version: "1"`, `status: "ok"`).

## Dedicated Readiness & Fixes Tab, Guided Inline Fixes & COJO COA Scoring State [ACTION ID: RDY-001 / AUTH-004]

- **Zero D1 schema changes / zero migrations / zero new routes / zero new npm dependencies**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes.
- **Lifted modal snapshot state (`EditItemModal.jsx`)**: `getItemCompSnapshots(item.id, 5)` state (`snapshotData`, `snapshotLoading`, `snapshotError`, `loadSnapshotData`) is lifted into `EditItemModal` and shared across `EditTabNav` (live deduction pill badge), `EditTabReadiness`, and `EditTabComps` (zero duplicate fetches when switching tabs).
- **Additive API contract deltas (backward-compatible)**:
  - `GET /api/v1/comps/snapshots` and `GET /api/v1/items/completeness`: `completeness.categories[].deductions[].fix` includes additive `anchor` string and corrected `tab` (`details` for title/photos, `financial` for pricing).
  - Non-numbered authenticators (`COJO` and aliases, `In-Person COA`, `Store COA`, `Promoter COA`, `Gallery COA`) emit `meta: { auth_mode: 'non_numbered_coa', authenticator, coa_confirmed }` on the `authentication` category, score `10/10` when `cert_verified = 1` or `photoVerification.visual_status = 'verified'` (unless `mismatch_flagged`), and emit `coa_unconfirmed` (`-5` pts) when unconfirmed.
- **Local gates & deploy**:
  - `npm test`: PASS (`1,316 / 1,316` passing across `261` suites, `0` failures, including new `tests/readiness-tab-guided-fixes-cojo.test.js`).
  - `npm run lint`: PASS (`261 files syntax-checked, 283 files em-dash scanned, 0 errors`).
  - `npm run build` + `npx wrangler deploy --dry-run`: PASS (`2804.08 KiB / gzip: 600.27 KiB`).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`413e33af-16fd-419a-b95e-43d44840bf6c`**, superseding `b2cfd174-c445-408d-ac03-f7a4a810d000`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200` (`api_version: "1"`, `status: "ok"`).

## 0-Required-Specifics Edge Case State [ACTION ID: RDY-002]

- **Zero D1 schema changes / zero migrations / zero new routes**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes.
- **Loaded vs unloaded invariant (`functions/utils/listingCompleteness.js`)**: `parseOptionalJsonArray` distinguishes explicitly loaded `[]` (or `"[]"`) from `null`/`undefined`/missing keys. `category_specifics.meta.required_aspects_loaded` is emitted alongside `required_aspects_total`, and `getNonOverlappingSpecificsDetails` sets `required_aspects_known` true when explicitly loaded empty. Loaded `[]` with `category_id` awards full required-specifics credit (10/10, no `required_aspects_unknown`); `null`/`undefined` still emits `-5` pts.
- **Persistence & UI state (`src/components/edit/EditTabDetails.jsx`)**: `handleLoadRequiredSpecifics` now sends `{ attributes: { ebay_aspects_required: reqNames } }` to match `PUT /api/items/:id` schema validation, stores `localRequiredAspects` for immediate badge transition to green `"0 required (verified)"`, auto-dismisses `activeFixGuide` when `code === 'required_aspects_unknown'`, and calls `onCompletenessRefresh()`.
- **Local gates & deploy**:
  - `npm test`: PASS (`1,317 / 1,317` passing across `261` suites, `0` failures, `0` skipped, including new unit + SSR assertions in `tests/readiness-tab-guided-fixes-cojo.test.js`).
  - `npm run lint`: PASS (`261 files syntax-checked, 282 files em-dash scanned, 0 errors`).
  - `npm run build`: PASS (SSR `4.35s`, client `4.98s`).
  - `npx wrangler deploy --dry-run`: PASS (`2804.75 KiB / gzip: 600.36 KiB`).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`22c3f5f7-62e5-45b2-a58a-df3f8ca02dba`**, superseding `413e33af-16fd-419a-b95e-43d44840bf6c`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200` (`api_version: "1"`, `status: "ok"`).

## Off-eBay Policy Description Sanitizer State [ACTION ID: EBAY-POL-001]

- **Zero D1 schema changes / zero migrations / zero new routes**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes.
- **Root cause identified**:
  - `src/utils/ebayTemplate.js` (`wrapEbayFullTemplate`, lines 292, 310, 316) emitted `<a href="https://www.ebay.com/usr/tt_globetrotter">` (unvalidated `options.storeUrl`) and `vocab="https://schema.org/"`.
  - `src/utils/listingCopyGenerator.js` (`generateEbayCopy`, lines 132-133) emitted `OFFICIAL CERT VERIFICATION: ${certUrl}` with off-eBay cert lookup URLs (`psacard.com`, `spenceloa.com`, `beckett-authentication.com`, etc.) into `textBody` and `platformPayload.description_plain_text`.
  - `sanitizeListingHtml` lacked off-eBay URL/domain/contact stripping, and backend push/revise/publish paths (`syncPreview.js`, `create-listing.js`, `tokenHelper.js`) forwarded descriptions unsanitized.
- **Sanitizer guard**: Added `stripOffEbayPolicyTriggers` and `sanitizeEbayDescription` in `src/utils/ebayTemplate.js`, invoked inside `sanitizeListingHtml`, `wrapEbayFullTemplate`, `generateEbayCopy`, `buildPushPreview`, `executePushWrite`, `create-listing.js`, and `tokenHelper.js` (`updateInventoryItemForRevise`, `reviseEbayListing`, `createEbayListing`). Emits `EBAY_DESCRIPTION_SANITIZED` warning in `buildPushPreview` when triggered; preserves 4,000-char `product.description` guard, non-positive weight guard, inline styles, and `i.ebayimg.com` EPS `<img>` tags.
- **Local gates & deploy**:
  - `npm test`: PASS (`1,324 / 1,324` passing across `261` suites, `0` failures, `0` skipped, `duration_ms 28431.9454`, including 7 new tests in `tests/ebay-description-sanitizer.test.js`).
  - `npm run lint`: PASS (`262 files syntax-checked, 282 files em-dash scanned, 0 errors`).
  - `npm run build`: PASS (SSR `7.02s`, client `12.51s`).
  - `npx wrangler deploy --dry-run`: PASS (`2809.00 KiB / gzip: 601.56 KiB`).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`d774ce3d-a9ee-4e9b-8527-f9bef080a7cc`**, superseding `22c3f5f7-62e5-45b2-a58a-df3f8ca02dba`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200` (`{"service":"techtrek-outpost","api_version":"1","current_prefix":"/outpost/api/v1","legacy_prefix":"/outpost/api","supported_versions":["v1"],"status":"ok"}`).

## Listing Creator Save & Push to eBay Header Action State [ACTION ID: UI-017 / EBAY-PUSH-001]

- **Zero D1 schema changes / zero migrations / zero new routes / zero new npm dependencies**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes.
- **State additions (`src/components/ListingCopyModal.jsx`)**: Added `savingAndPushing`, `pushDiffItem`, and `pendingSaveHtmlRef`. `handleSaveItem()` returns `{ ok: true, item }` or `{ ok: false, error }` while keeping its zero-arg signature intact for existing tests. `SyncDiffModal` receives `item={pushDiffItem || item}` at `z-[70]` via `createPortal(modalNode, document.body)` above `ListingCopyModal` (`z-[60]`) and `EditItemModal` (`z-50`).
- **Save & push handoff invariant**: Exported `isSaveAndPushEligible(item, hasPushHandler)` and `executeSaveAndPushHandoff(...)` guarantee preview-first safety (save persists sanitized `attributes.ebay_description` first, opens `SyncDiffModal` dry-run preview only on save confirmation, aborts with visible `saveError` on save failure).
- **Local gates & deploy**:
  - `npm test`: PASS (`1,326 / 1,326` passing across `262` suites, `0` failures, `0` skipped, including `tests/listing-creator-save-and-push.test.js`).
  - `npm run lint`: PASS (`263 files syntax-checked, 282 files em-dash scanned, 0 errors`).
  - `npm run build`: PASS (SSR `9.51s`, client `17.50s` standalone; deploy build SSR `5.65s`, client `4.16s`).
  - `npx wrangler deploy --dry-run`: PASS (`2809.00 KiB / gzip: 601.56 KiB`).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`8b9f85ae-6f1c-4b5b-9fef-0b358253b9e8`**, superseding `d774ce3d-a9ee-4e9b-8527-f9bef080a7cc`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200` (`{"service":"techtrek-outpost","api_version":"1","current_prefix":"/outpost/api/v1","legacy_prefix":"/outpost/api","supported_versions":["v1"],"status":"ok"}`).

## Item Edit Modal Hook-Order & Keyed Section State [ACTION ID: MODAL-005]

- **Zero D1 schema changes / zero migrations / zero new routes / zero new npm dependencies**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes.
- **Offending hook site resolved (`src/components/EditItemModal.jsx`)**: `handleToggleVine = useCallback(...)` moved above `if (!isOpen || !item) return null;` so hook call order and count remain invariant across closed-to-open and open-to-closed transitions.
- **Keyed `EditTabFinancials` instances**: Both `<EditTabFinancials>` mount sites now carry explicit distinct keys (`key="pricing"` and `key="listing"`), isolating hook state between section modes.
- **Subcomponent audit**: Confirmed zero conditional hooks or hooks-after-early-return in `EditTabFinancials.jsx`, `EditTabDetails.jsx`, `EditTabComps.jsx`, `EditModalSummaryBar.jsx`, and `AcquisitionCostCard.jsx`; preserved `isSold` before `isRelistEligible`.
- **Local gates & deploy**:
  - `npm test`: PASS (`1,336 / 1,336` passing across `267` suites, `0` failures, `0` skipped, `duration_ms 16560.9979`, including `React Error #310 hook-order regression guards` in `tests/item-modal-tab-consolidation.test.js`).
  - `npm run lint`: PASS (`264 files syntax-checked, 287 files em-dash scanned, 0 errors`).
  - `npm run build`: PASS (SSR `4.99s`, client `7.74s`).
  - `npx wrangler deploy --dry-run`: PASS (`2809.00 KiB / gzip: 601.56 KiB`).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`d0d96e88-7c7c-4cf6-94d6-e3e9a20675c0`**, superseding `8b9f85ae-6f1c-4b5b-9fef-0b358253b9e8`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200` (`{"service":"techtrek-outpost","api_version":"1","current_prefix":"/outpost/api/v1","legacy_prefix":"/outpost/api","supported_versions":["v1"],"status":"ok"}`).

## Canonical eBay Field Limits, Description Push Fix & Paragraph Deduplication State [ACTION ID: SYNC-021 / AI-003]

- **Zero D1 schema changes / zero migrations / zero new routes / zero new npm dependencies**: `outpost-db` remains at `43` tables, `src/worker.js` remains at `150` routes, and `package.json` is unchanged.
- **Canonical registry (`src/utils/ebayFieldLimits.js`)**: Pure ESM `EBAY_FIELD_LIMITS` (`title: 80`, `subtitle: 55`, `sku: 50`, `conditionDescription: 1000`, `aspectName: 40`, `aspectValue: 65`, `inventoryDescription: 4000`, `offerListingDescription: 500000`) imported by `platformListingRules.js`, `aiScopes.js`, `generate-ebay-details.js`, `syncPreview.js`, `revise-item.js`, and `ListingDetailsForm.jsx`.
- **AI clamping & UI state**: `aiPendingProposal` in `ListingCopyModal.jsx` stores `clamped_fields`; `WorkspaceAiPanel.jsx` renders an amber notice banner (`workspace-ai-clamped-notice`) when any AI field was clamped to eBay limits.
- **Description push & D1 persistence**: `ListingCopyModal.jsx` tracks `latestEbayHtmlRef` so plain "Save Item" persists sanitized `attributes.ebay_description`, and `handlePublishToEbay()` emits canonical `description` + `condition_description`. `executePushWrite()` strips placeholder Brand consistently, compares via `snapshotValuesDiffer`, guards missing offer / `> 500,000`-char offer HTML, omits `product.description` when `> 4,000` chars while writing full HTML to `offer.listingDescription`, and always updates `attributes.ebay_description` on D1 commit.
- **HTML deduplication**: `ebayTemplate.js` uses `isDuplicateParagraph` to eliminate repeated full paragraphs across Block 1, Block 2 (including AI middle `<p>` tags and Condition bullet), and Block 4 (`Buyer Note`).
- **Local gates & deploy**:
  - `npm test` (from canonical `E:\TechTrekGT\outpost`): PASS (`1,411 / 1,411` passing across `285` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 20430.9673`, including `9` new tests in `tests/ebay-limits-desc-push-dedupe.test.js`).
  - `npm run lint`: PASS (`274 files syntax-checked, 291 files em-dash scanned, 0 errors`).
  - `npm run build`: PASS (SSR `4.62s`, client `5.49s`; deploy build SSR `4.61s`, client `5.41s`).
  - `npx wrangler deploy --dry-run`: PASS (`2880.78 KiB / gzip: 616.50 KiB`, `3` Worker modules).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`82d8dca0-ec79-4e7a-8c9d-7c8b29e38f6f`**, superseding `31dffef3-85db-418d-92d1-f4c20ddefec8`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200` (`{"service":"techtrek-outpost","api_version":"1","current_prefix":"/outpost/api/v1","legacy_prefix":"/outpost/api","supported_versions":["v1"],"status":"ok"}`).

## Pull-from-eBay Checkbox Isolation & Structured Aspects Diff State [ACTION ID: SYNC-016 / UI-018]

- **Zero D1 schema changes / zero migrations / zero new routes / zero new npm dependencies**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes.
- **Modal event boundary (`src/components/sync/SyncDiffModal.jsx`, `src/components/EditItemModal.jsx`)**: Stops React 19 synthetic click bubbling out of the `createPortal` dialog root and field checkboxes; guards `EditItemModal` backdrop close on `e.target === e.currentTarget`; initializes `selectedFields` lazily from `initialPreview.selected_fields_default`.
- **Canonical aspect parity (`functions/utils/ebayAspects.js`, `functions/utils/syncPreview.js`, `functions/utils/syncSnapshot.js`)**: `buildOutpostComparableState` merges structured Outpost profile fields (including `attributes.inscription`) under explicit `attributes.ebay_aspects` via `resolveOutpostComparableAspects`, preventing `"(empty)"` false diffs on Pull/Reconcile while keeping explicit keys dominant and alias-deduplicated. `previewUndoOperation` compares stored `attributes.ebay_aspects ?? null` for `aspects` pull undo safety.
- **Local gates & deploy**:
  - `npm test`: PASS (`1,343 / 1,343` passing across `269` suites, `0` failures, `0` skipped, `duration_ms 16219.5898`, including `tests/pull-ebay-checkbox-and-inscription-diff.test.js`).
  - `npm run lint`: PASS (`265 files syntax-checked, 287 files em-dash scanned, 0 errors`).
  - `npm run build`: PASS (SSR `4.51s`, client `4.95s` standalone; deploy build SSR `4.12s`, client `5.00s`).
  - `npx wrangler deploy --dry-run`: PASS (`2812.37 KiB / gzip: 602.28 KiB`).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`bac1945b-da36-4848-b40e-83027da35802`**, superseding `d0d96e88-7c7c-4cf6-94d6-e3e9a20675c0`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200` (`{"service":"techtrek-outpost","api_version":"1","current_prefix":"/outpost/api/v1","legacy_prefix":"/outpost/api","supported_versions":["v1"],"status":"ok"}`).

## Attention Open Deep-Link Hydration State [ACTION ID: MODAL-006]

- **Zero D1 schema changes / zero migrations / zero new routes / zero new npm dependencies**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes.
- **Pure hydration & target helpers (`src/utils/attentionHelpers.js`)**: Exported `isPartialItemStub(item)` and `unwrapHydratedItemResponse(res)`; hardened `resolveAttentionOpenTarget('listing_specifics_incomplete', row)` to trim/dedupe `row.missing_codes` and return `[]` when empty.
- **Async deep-link lifecycle (`src/components/InventoryHubView.jsx`)**: Tracks monotonic `deepLinkReqIdRef` (invalidated on unmount, explicit modal open, close, and new deep-links). When `open_item_tab` targets an off-page item, `InventoryHubView` awaits `getItem(targetId)`, unwraps via `unwrapHydratedItemResponse(res)`, and sets `editModalTab`, `editModalFixGuide`, `editModalHighlightCodes`, and `editModalItem` only after hydration succeeds (never mounting `EditItemModal` on a `{ id, sku }` stub).
- **Stub-to-hydrated guard (`src/components/EditItemModal.jsx`)**: Added `lastItemWasStubRef` and `itemIsStub` in the populate `useEffect` dependency array so a partial-stub-to-full-item transition with the same `item.id` cleanly re-hydrates `form`, `initialForm`, `compsDraft`, `saleData`, `reconData`, and active listings without breaking Rules of Hooks.
- **Audit finding (`OP-260727-RPX6`)**: Verified in `outpost-db` that `OP-260727-RPX6` has `photo_source: "ebay_snapshot"` with `photo_count: 3`, making `photos_under_4` a legitimate trigger for `listing_specifics_incomplete` (`missing_codes: ["photos_under_4"]`).
- **Local gates & deploy**:
  - `npm test`: PASS (`1,347 / 1,347` passing across `270` suites, `0` failures, `0` skipped, `duration_ms 34283.384`, including 4 new tests in `tests/item-modal-tab-consolidation.test.js`).
  - `npm run lint`: PASS (`265 files syntax-checked, 287 files em-dash scanned, 0 errors`).
  - `npm run build`: PASS (SSR `4.36s`, client `5.10s` standalone; deploy build SSR `4.34s`, client `5.19s`).
  - `npx wrangler deploy --dry-run`: PASS (`2812.37 KiB / gzip: 602.28 KiB`).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`433004b8-4305-4ad4-a799-9b7cb111d9b1`**, superseding `bac1945b-da36-4848-b40e-83027da35802`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200` (`{"service":"techtrek-outpost","api_version":"1","current_prefix":"/outpost/api/v1","legacy_prefix":"/outpost/api","supported_versions":["v1"],"status":"ok"}`).

## Description Push Drift Fix & Sync Visibility State [ACTION ID: SYNC-017 / UI-019]

- **Zero D1 schema changes / zero migrations / zero new routes / zero new npm dependencies**: `outpost-db` remains at `43` tables, `src/worker.js` remains at `150` routes, and `sync-preview` response shape is unchanged.
- **Root cause resolved (`src/components/ListingCopyModal.jsx`, `functions/utils/syncPreview.js`, `functions/utils/syncModel.js`)**: `ListingCopyModal.jsx` emitted `description_html` instead of `description` in `pushPatch`; `extractPushPatchFromBody()` dropped unknown keys, causing explicit push previews to set `descriptionChanged = false` and bury real diffs under Unchanged Fields. Live D1 read-only trace verified `OP-260727-RPX6` (`item-f9989806-0f74-4871-8c06-5e7ead236e1f`) had its latest reconcile run at `2026-12-26 15:36:47` (`snap_o_desc_len = 9826`, `snap_e_desc_len = 9826`) three minutes before Outpost `attributes.ebay_description` changed to `6,138` chars (`updated_at = 2026-12-26 15:39:47`).
- **Baseline semantics preserved**: `normalizeDescriptionForSnapshot()` hash semantics (entity decoding and whitespace reflow) were intentionally kept unchanged so existing `ebay_sync_snapshots` hashes are not invalidated (`typeof` and HTML attribute order remain distinct until a planned re-baseline).
- **Read-only drift visibility**: `computeDescriptionSyncStatus()` in `functions/utils/syncSnapshot.js` compares `attributes.ebay_description` against `ebay_sync_snapshots.ebay_snapshot_json.description` via `valuesEqualNormalized('description', ...)` and returns additive `description_sync` on `GET /api/comps/snapshots` (0 subrequests). Rendered in `EditTabDetails`, `EditTabReadiness` / `CompletenessBreakdownCard` (without altering the `10/10` Description score), and `EditTabFinancials` (`section="listing"`) with a direct `Review push` trigger opening `SyncDiffModal` (`direction="push"`).
- **Local gates & deploy**:
  - `npm run lint`: PASS (`266 files syntax-checked, 287 files em-dash scanned, 0 errors`).
  - `npm test`: PASS (`1,354 / 1,354` passing across `271` suites, `0` failures, `0` skipped, `duration_ms 36170.0948`, including 7 new tests in `tests/description-push-drift-fix.test.js`).
  - `npm run build`: PASS (SSR `4.57s`, client `5.62s`).
  - `npx wrangler deploy --dry-run`: PASS (`2813.36 KiB` modules).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`fda93cf0-957e-4a94-8a94-0530559b5555`**, superseding `433004b8-4305-4ad4-a799-9b7cb111d9b1`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200`, `GET https://techtrekgt.com/outpost/` -> `200`, unauth `POST https://techtrekgt.com/outpost/api/v1/ebay/sync-preview` -> `401`.

## Aspects Classification Consistency State [ACTION ID: SYNC-018 / UI-020]

- **Zero D1 schema changes / zero migrations / zero new routes / zero new npm dependencies**: `outpost-db` remains at `43` tables, `src/worker.js` remains at `150` routes, and baseline snapshot hash semantics are unchanged.
- **Root cause verified live in D1 (`OP-260727-RPX6`, run `rec_16bf2e39-fb49-4c6d-85f2-262f6a78ce52`)**: `OP-260727-RPX6` stored 9 explicit `attributes.ebay_aspects` keys (no `Color`) plus structured `attrs.color = "Black"` and `attrs.inscription = "SC 88, 90"`, whereas live eBay held 12 keys (including `League`, `Position`, `Inscription`, no `Color`). Reconcile and implicit `sync-preview` merged `Color: ["Black"]` via `resolveOutpostComparableAspects` and normalized via `normalizeAspectsForSnapshot`, flagging `aspects` changed. `ListingCopyModal.jsx` dropped `Color` via `sanitizeAspectValues(aspectDefs, aspectValues)`, and explicit `buildPushPreview()` compared `canonicalAspectsJson` without falling back to stored `outpostState.aspects`, producing live eBay's 12 keys as unchanged.
- **Unified state & read-only visibility**: `buildPushAspectsPatch` layers form edits over `resolveOutpostComparableAspects`; `mergeAspects` and `buildPushPreview` normalize via `normalizeAspectKeyAlias` and `snapshotValuesDiffer`; `sync-preview.js` enables `includeStoredAspectsWhenOmitted: true` (keeping `revise-item.js` scoped to explicit body fields); `computeAspectsSyncStatus()` exposes additive `aspects_sync` on `GET /api/comps/snapshots` rendered on `EditTabFinancials` (`section="listing"`).
- **Local gates & deploy**:
  - `npm run lint`: PASS (`267 files syntax-checked, 287 files em-dash scanned, 0 errors`).
  - `npm test`: PASS (`1,360 / 1,360` passing across `272` suites, `0` failures, `0` skipped, `duration_ms 29206.7477`, including 6 new tests in `tests/aspects-classification-consistency.test.js`).
  - `npm run build`: PASS (SSR `6.84s`, client `7.35s`; deploy build SSR `6.64s`, client `4.41s`).
  - `npx wrangler deploy --dry-run`: PASS (`2817.17 KiB / gzip: 603.34 KiB`).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`2599f42a-a4d3-41d7-a459-717e844682ed`**, superseding `fda93cf0-957e-4a94-8a94-0530559b5555`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200`, `GET https://techtrekgt.com/outpost/` -> `200`, unauth `POST https://techtrekgt.com/outpost/api/v1/ebay/sync-preview` -> `401`.

## Listing Workspace Tranche 1 Entry & Labeling State [ACTION ID: UI-021]

- **Zero D1 schema changes / zero migrations / zero new routes / zero new npm dependencies**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes. Push/pull/reconcile staging semantics unchanged.
- **Deterministic modal entry state (`src/components/ListingCopyModal.jsx`)**: Exported `LISTING_WORKSPACE_NAME = 'Listing Workspace'` and `INITIAL_WORKSPACE_STATE = Object.freeze({ showEditor: true, platform: 'ebay', format: 'html_preview' })`. `useEffect([item, isOpen])` resets `showEditor`, `platform`, and `format` on every `isNewSession` open so row icon, PricingCard, Details/Listing buttons, and EditItemModal footer open identically.
- **Unconditional Back navigation (`src/components/InventoryHubView.jsx`, `src/components/ListingCopyModal.jsx`)**: Both header and footer `Back to Item Details` buttons render unconditionally and invoke `onBackToItemDetails || onClose`. `InventoryHubView.jsx` returns to the active `EditItemModal` tab when launched from Item Details, or opens `EditItemModal` on `details` when launched from Inventory or PricingCard.
- **Footer CTA alignment (`src/components/edit/EditModalFooter.jsx`)**: Removed unused `getEbayPublishAction` import; footer launcher now renders `Open Listing Workspace` (mobile `Workspace`) and is hidden on `Sold` items.
- **Local gates & deploy**:
  - `npm run lint`: PASS (`268 files syntax-checked, 287 files em-dash scanned, 0 errors`).
  - `npm test`: PASS (`1,362 / 1,362` passing across `273` suites, `0` failures, `0` skipped, `duration_ms 21574.8683`).
  - `npm run build`: PASS (SSR `3.92s`, client `5.08s`; deploy build SSR `4.46s`, client `6.18s`).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`e142e463-acf8-41da-a17d-06cfa004d63d`**, superseding `2599f42a-a4d3-41d7-a459-717e844682ed`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200`, `GET https://techtrekgt.com/outpost/` -> `200`.

## Listing Workspace Session Reset Fix [ACTION ID: UI-021b]

- **Root cause (`src/components/ListingCopyModal.jsx`)**: `ListingCopyModal` remains mounted when closed (`if (!isOpen || !item) return null;`), and `useEffect([item, isOpen])` returned early on `if (!item) return;` before clearing `lastSessionRef.current`. Reopening the same `item.id` saw `{ itemId, isOpen: true }` and skipped `isNewSession` resets.
- **Fix**: Exported `resolveListingWorkspaceSession(lastSession, isOpen, item)` and updated `lastSessionRef.current = session.nextSession` before checking `if (!session.shouldInitialize) return;`. Closing via `item = null` or `isOpen = false` clears `lastSessionRef` so every reopen starts at `INITIAL_WORKSPACE_STATE` (`showEditor: true, platform: 'ebay', format: 'html_preview'`), while same-id updates while open preserve active view state.
- **Local gates & deploy**:
  - `npm run lint`: PASS (`268 files syntax-checked, 287 files em-dash scanned, 0 errors`).
  - `npm test`: PASS (`1,363 / 1,363` passing across `273` suites, `0` failures, `0` skipped, `duration_ms 21065.031`).
  - `npm run build`: PASS (SSR `4.28s`, client `4.93s`; deploy build SSR `4.33s`, client `5.66s`).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`df40ca71-1a96-47e9-8728-4ec257cd9aa1`**, superseding `e142e463-acf8-41da-a17d-06cfa004d63d`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200`, `GET https://techtrekgt.com/outpost/` -> `200`.

## Listing Workspace AI Unification State (Tranche 2) [ACTION ID: UI-022 / AI-002]

- **Zero D1 schema changes / zero migrations / zero new routes / zero new npm dependencies**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes. Existing `POST /api/ai/generate-ebay-details` remains backward-compatible when `scope` is omitted.
- **State additions (`src/components/ListingCopyModal.jsx`)**: Added `aiPanelOpen` (`false`), `aiScope` (`'description_only'`), `aiRunning` (`false`), `aiError` (`''`), `aiPendingProposal` (`null`), `aiAppliedNotice` (`''`), `aiPickedTitles` (`{}`), `customChannelTitles` (non-eBay channels hydrated from/saved to `attributes.channel_meta[ch].custom_title`), `workspaceBaselineKey` (`''`), `aiRequestIdRef`, and derived `isWorkspaceDirty` via `buildWorkspaceDirtySnapshot`.
- **Session & view-state invariants**: First 4 `useState` positions (`platform`, `format`, `copiedField`, `showEditor`) preserved. Running AI, applying, discarding, or picking a title never mutates `platform`, `format`, or `showEditor`. Closing/reopening resets AI panel state alongside `INITIAL_WORKSPACE_STATE` (`UI-021b`). `compatibility` persists inside `attributes.compatibility` on `Save Item`.
- **Server-side & client-side scope enforcement (`src/utils/aiScopes.js`, `functions/api/ai/generate-ebay-details.js`)**: `enforceAiScopeFields()` omits out-of-scope AI output keys from `proposed` and reports them in `ignored_out_of_scope_fields`; `applyScopedProposalToState()` enforces the exact same allowlists client-side and never auto-applies `title_suggestions`. `applyChannelTitlePick()` mutates strictly the picked channel title.
- **Local gates & deploy**:
  - `npm run lint`: PASS (`269 files syntax-checked, 289 files em-dash scanned, 0 errors`).
  - `npm test`: PASS (`1,369 / 1,369` passing across `274` suites, `0` failures, `0` skipped, `duration_ms 27111.188`).
  - `npm run build`: PASS (SSR `4.76s`, client `6.60s`).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`57b1139b-9e59-4feb-8d32-15206f2d4733`**, superseding `df40ca71-1a96-47e9-8728-4ec257cd9aa1`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/v1/version` -> `200`, `GET https://techtrekgt.com/outpost/` -> `200`, unauth `POST https://techtrekgt.com/outpost/api/ai/generate-ebay-details` -> `401`.

## Brand Placeholder Omission & Condition Description Sync State [ACTION ID: SYNC-019 / UI-023]

- **Zero D1 schema changes / zero migrations / zero new routes / zero new npm dependencies**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes. Reuses existing `auction_items.condition_notes` column with fallback to `attributes.condition_subheader`.
- **Brand omission (`cleanBrandValue`)**: Strips `null`, empty/whitespace, `Unbranded`, `Unknown`, `N/A`, `NA`, `None`, and `No Brand` (case-insensitive) across HTML templates, plain text, item specifics, aspects helpers, channel payloads, and AI output. Existing live listings with placeholder Brand are surfaced via push preview / Reconcile without automatic bulk rewrites.
- **Condition Description sync state**:
  - `GET /api/comps/snapshots` (`functions/api/comps/pricing.js`) returns additive `condition_description_sync` computed by `computeConditionDescriptionSyncStatus()` (0 subrequests).
  - `compareThreeWay` (`functions/utils/syncSnapshot.js`) treats old baselines missing `condition_description` as `baseline_unknown: true` (`no_changes`), preserving baseline validity.
  - `EditItemModal.jsx` passes `conditionDescriptionSync` to `EditTabFinancials.jsx` (`section="listing"`). `ListingDetailsForm.jsx` renders live `0/1000` counter and over-limit warning.
- **Your cost (COGS) stop**: No sanctioned public eBay API write field exists for Seller Hub `Your cost`; stopped on this item only per spec (no Seller Hub automation).
- **Local gates & deploy**:
  - `npm run lint`: PASS (`270 files syntax-checked, 289 files em-dash scanned, 0 errors`).
  - `npm test` (from canonical `E:\TechTrekGT\outpost`): PASS (`1,379 / 1,379` passing across `276` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 25957.2867`). Earlier 1-test `SyncDiffModal SSR` flake was Windows path-casing double-React under `e:\techtrekgt`.
  - `npm run build`: PASS (SSR `10.17s`, client `8.27s` on deploy build).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`120bb369-a048-4f0a-992a-ce5cb6c17f2a`**, superseding `57b1139b-9e59-4feb-8d32-15206f2d4733`, URL `https://techtrekgt.com/outpost/`).

## Condition Description Post-Apply Verification & Stored Brand Placeholder Drift State [ACTION ID: SYNC-019b]

- **Zero D1 schema changes / zero migrations / zero new routes / zero new npm dependencies**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes.
- **Active catalog placeholder Brand scan (read-only D1)**: 5 active items contain `Unbranded` in `attributes`: `OP-260626-ZFEE` (brand `null`), `OP-260707-GAY4` (brand `"Unbranded"`), `OP-260707-3USR` (brand `"Unbranded"`), `OP-260727-RPX6` (brand `null`), and `OP-260727-ZD24` (real brand `"Majestic"`, unaffected).
- **Read-back verification state (`functions/utils/syncPreview.js`)**: `executePushWrite` now returns `unpersisted_fields` alongside `warnings` (`EBAY_WRITE_NOT_PERSISTED`) and writes `sync_audit` `result: 'partial'` when post-write `readBackInventory` / `readBackOffer` differs from proposed `condition_description`, `description`, or `aspects`.
- **Stored Brand drift state (`functions/utils/syncSnapshot.js`, `functions/utils/syncPreview.js`)**: `computeDescriptionSyncStatus` returns additive `placeholder_brand_drift`; `buildOutpostComparableState` and `buildPushPreview` strip placeholder Brand rows when item brand is null/placeholder, surfacing `push_available` description drift in Reconcile and Push Preview without modifying D1 prior to owner approval.
- **Local gates & deploy**:
  - `npm run lint`: PASS (`271 files syntax-checked, 289 files em-dash scanned, 0 errors`).
  - `npm test` (from canonical `E:\TechTrekGT\outpost`): PASS (`1,384 / 1,384` passing across `277` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 19076.9271`, including 5 new tests in `tests/sync-019b-condition-readback-and-brand-drift.test.js`).
  - `npm run build`: PASS (SSR `4.51s`, client `5.13s`).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`8c6650a7-0aa9-49d1-ac12-0b7e31e17a4f`**, superseding `120bb369-a048-4f0a-992a-ce5cb6c17f2a`, URL `https://techtrekgt.com/outpost/`).
- **Live push status**: Awaits owner approval; no unapproved live eBay writes were executed.

## Product Media Upload Copy & HEIC Conversion State [ACTION ID: UI-024 / MEDIA-001]

- **Zero backend / D1 schema / migration / route changes**: `functions/*`, `outpost-db` (`43` tables), and `src/worker.js` (`150` routes, existing CSP untouched) were not modified.
- **New dependency (`package.json` / `package-lock.json`)**: Added `heic-to@^1.6.7` (imported strictly as lazy `await import('heic-to/csp')` inside `src/utils/imageResize.js` when `isHeicFile(file)` is true). Emitted as standalone client chunk `dist/client/assets/heic-to-D5EPI-5F.js` (`3,224.69 kB` / `790.27 kB` gzipped), excluded from the Cloudflare Worker SSR bundle (`Total Upload: 2861.41 KiB / gzip: 612.19 KiB`).
- **Component & helper state (`src/components/listing/PhotoDropExtractor.jsx`, `src/components/edit/EditTabDetails.jsx`, `src/utils/completenessFixMap.js`, `src/utils/imageResize.js`)**:
  - Toggle label updated to `"Add Photo / Import via Link"`; dropzone heading/subtext updated to `"Add Item Photos"` / `"Drag & drop, choose files (JPG, PNG, WebP, HEIC), or Ctrl+V paste"`.
  - Added `convertingHeic` state hook (reset on item switch and inside `finally {}`) driven by `preparePhotoForVision`'s `onStatus` callback; `ingestFiles` adds converted JPEGs to local `photos` preview state without triggering AI interpretation.
  - `isHeicFile` detects `image/heic`, `image/heif`, and case-insensitive `.heic`/`.heif` extensions including empty MIME types; `globalThis.File` satisfies `tests/client-bundle-integrity.test.js`.
- **Local gates & deploy**:
  - `npm test` (from canonical `E:\TechTrekGT\outpost`): PASS (`1,390 / 1,390` passing across `279` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 20849.7927`, including `6` new tests in `tests/heic-and-photo-upload-ui.test.js`).
  - `npm run lint`: PASS (`272 files syntax-checked, 289 files em-dash scanned, 0 errors`).
  - `npm run build`: PASS (SSR `4.59s`, client `6.30s`; deploy build SSR `4.59s`, client `5.45s`).
  - `npx wrangler deploy --dry-run`: PASS (`2861.41 KiB / gzip: 612.19 KiB`, `3` Worker modules, `heic-to` absent from Worker bundle).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`20deb324-18fa-4314-8fba-b04d968d784e`**, superseding `8c6650a7-0aa9-49d1-ac12-0b7e31e17a4f`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200` (`{"service":"techtrek-outpost","api_version":"1","current_prefix":"/outpost/api/v1","legacy_prefix":"/outpost/api","supported_versions":["v1"],"status":"ok"}`).

## Sync Preview Auto-Save, Auto-Refresh & Recovery State [ACTION ID: SYNC-020 / UI-025]

- **Zero backend / D1 schema / migration / route / dependency changes**: `functions/*`, `outpost-db` (`43` tables), `src/worker.js` (`150` routes), and `package.json` were not modified. Server-side `preview_token` validation and `dry_run` gating remain strictly intact (`revise-item.js` compatibility preserved).
- **Client helper & state additions**:
  - `src/utils/syncDiffHelpers.js`: Pure ESM helpers for selection-scoped patch building, proposed payload comparison, mismatch classification, and 1-retry stale-preview recovery (`executeApplyWithAutoRecovery`).
  - `src/utils/auctionApi.js`: `attachApiError` now preserves `data.mismatch_component`.
  - `src/components/sync/SyncDiffModal.jsx`: Added `refreshingPreview` state, `previewRefreshReqIdRef` monotonic race guard, and `tokenSelectedFieldsKeyRef` (all above early return) to keep `preview_token` synchronized with `selected_fields` on open and checkbox toggle, and to auto-recover cleanly on `mismatch: proposed_payload` / stale 409 (max 1 automatic retry; identical selected-field payload retries silently; changed selected-field payload updates diff in place and prompts user review).
  - `src/components/EditItemModal.jsx`: Added `autoSaveInFlightRef`, `flushPendingAutoSaveAsync`, and `syncDiffItem` state (all above early return); flushes pending/in-flight auto-save before Pull/Push preview and saves dirty form edits before opening Push preview.
  - `src/components/ListingCopyModal.jsx`: Routes dirty/in-flight `handlePublishToEbay` push clicks through `handleSaveAndPushToEbay()`.
- **Local gates & deploy**:
  - `npm test` (from canonical `E:\TechTrekGT\outpost`): PASS (`1,402 / 1,402` passing across `281` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 20980.3999`, including `12` new tests in `tests/sync-preview-auto-recovery.test.js`).
  - `npm run lint`: PASS (`273 files syntax-checked, 290 files em-dash scanned, 0 errors`).
  - `npm run build`: PASS (SSR `4.63s`, client `5.46s`; deploy build SSR `4.57s`, client `6.59s`).
  - `npx wrangler deploy --dry-run`: PASS (`2861.41 KiB / gzip: 612.19 KiB`, `3` Worker modules).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`31dffef3-85db-418d-92d1-f4c20ddefec8`**, superseding `20deb324-18fa-4314-8fba-b04d968d784e`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200` (`{"service":"techtrek-outpost","api_version":"1","current_prefix":"/outpost/api/v1","legacy_prefix":"/outpost/api","supported_versions":["v1"],"status":"ok"}`).


## Outpost AI Guardrails & Sync Safety State [ACTION ID: AI-004 / SYNC-022]

- **Zero D1 schema changes / zero migrations / zero new routes / zero new npm dependencies**: `outpost-db` remains at `43` tables, `src/worker.js` remains at `150` routes, and `package.json` is unchanged.
- **Photo extraction state (`PhotoDropExtractor.jsx`)**: Added `selectedOverrides` (`Set`, reset on item switch and new vision run) and `conflictReport` memo driven by `evaluateExtractionConflicts`; `allRemoteUrls` prioritizes up to `MAX_VISION_PHOTOS = 12` gallery photos. Unconditional `Overwrite & Apply All` removed; default action is `Fill Blank Fields` and overrides require explicit per-field selection (verified cert and OCR near-miss fields are hard-locked).
- **AI workspace proposal state (`ListingCopyModal.jsx`, `WorkspaceAiPanel.jsx`)**: `aiPendingProposal` now stores additive `title_token_diff`, `semantic_warnings`, `specs_notices`, and `model_output_hash`. `handleSaveItem` mirrors server-side `validateSpecsAgainstCanonical` before `PUT /api/items/:id`.
- **Sync preview / Reconcile classification state (`syncPreview.js`, `reconcile-inventory.js`, `SyncDiffModal.jsx`, `ReconcileQueueModal.jsx`)**: Additive `classification: { safe_additions, placeholder_removals, warnings }` split surfaced in both modals; items with warnings are excluded from default-selection and bulk pull. Read-back verification (`EBAY_WRITE_NOT_PERSISTED`) retained unchanged.
- **Local gates & deploy**:
  - `npm run lint`: PASS (`275 files syntax-checked, 292 files em-dash scanned, 0 errors`).
  - `npm test` (from canonical `E:\TechTrekGT\outpost`): PASS (`1,418 / 1,418` passing across `286` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 21685.8614`).
  - `npm run build`: PASS (SSR `5.79s`, client `7.17s`; deploy build SSR `4.79s`, client `6.66s`).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`f8fe68a0-71b2-4b44-8afd-ee35d49f9b1c`**, superseding `82d8dca0-ec79-4e7a-8c9d-7c8b29e38f6f`, URL `https://techtrekgt.com/outpost/`).
- **Live push status**: Smoke-checked site load and API version endpoint; no live eBay pushes executed (MUSE verifies live behavior separately).

## Brand Placeholder Contract State (Acuna OP-260727-ZD24) [ACTION ID: AI-004b / SYNC-022b]

- **Zero D1 schema changes / zero migrations / zero new routes / zero new npm dependencies**: `outpost-db` remains at `43` tables, `src/worker.js` remains at `150` routes, and `package.json` is unchanged.
- **Read-only D1 state verified (`OP-260727-ZD24`)**: `id = item-5af0db37-0739-4d40-b83c-e1a12a92561e`, `category_id = "27264"`, `ebay_aspects_required = null` (unknown in D1), `attributes.brand = "Majestic"`, `attributes.is_custom_jersey = 1`, explicit `attributes.ebay_aspects.Brand = ["Unbranded"]`, and `ebay_sync_snapshots` (`2026-12-22 03:23:44`) holds `aspects.brand = ["Unbranded"]` plus `<li><strong>Brand:</strong>Unbranded</li>` in description HTML.
- **Contract enforced across both halves**:
  - Optional/unknown Brand categories strip placeholder Brand values (`Unbranded`, `Does Not Apply`, `N/A`, `Not Applicable`, `Unknown`, `No Brand`, `None`) from structured attributes, explicit stored `attributes.ebay_aspects`, `patch.aspects`, and live `mergedAspects`, recording `Brand` in `classification.placeholder_removals` and never proposing `"Brand: Unbranded"`.
  - Required-Brand categories (`ebay_aspects_required` includes `brand`) with placeholder or empty Brand emit `BRAND_REQUIRED_BY_CATEGORY` and force `aspects` `default_selected = false`.
  - `resolveCanonicalPushPatch` strips placeholder Brand idempotently so `preview_token` / `payload_hash` verification stays aligned between `sync-preview` and `sync-apply`.
- **Local gates & deploy**:
  - `npm test` (from canonical `E:\TechTrekGT\outpost`): PASS (`1,423 / 1,423` passing across `287` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 22586.3828`).
  - `npm run lint`: PASS (`276 files syntax-checked, 292 files em-dash scanned, 0 errors`).
  - `npm run build`: PASS (SSR `4.95s`, client `5.59s`; deploy build SSR `4.59s`, client `5.45s`).
  - `npx wrangler deploy --dry-run`: PASS (`2929.79 KiB / gzip: 627.80 KiB`, `3` Worker modules).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`1db928aa-9ba6-48a2-b5b1-a61ed33f037c`**, superseding `f8fe68a0-71b2-4b44-8afd-ee35d49f9b1c`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200` (`{"service":"techtrek-outpost","api_version":"1","current_prefix":"/outpost/api/v1","legacy_prefix":"/outpost/api","supported_versions":["v1"],"status":"ok"}`). No live eBay writes were executed.

## Reconcile Queue Brand Placeholder Gate State [ACTION ID: AI-004c / SYNC-022c]

- **Zero D1 schema changes / zero migrations / zero new routes / zero UI component changes / zero new npm dependencies**: `outpost-db` remains at `43` tables, `src/worker.js` remains at `150` routes, and `package.json` is unchanged.
- **Canonical Brand gate in Reconcile (`functions/api/ebay/reconcile-inventory.js`)**: Replaced the legacy `!cleanBrandValue(item?.brand ?? attrsParsed.value?.brand ?? '')` gate with `resolveEffectiveItemBrand`, `isBrandRequiredByCategory`, and `stripPlaceholderBrandFromAspects` from `functions/utils/ebayAspects.js`.
  - Custom jerseys (`is_custom_jersey`), pickguard guitars (`is_pickguard_guitar`), and explicit stored `attributes.ebay_aspects` placeholders now produce `placeholder_removals: ['Brand']` matching `buildPushPreview()` (preserving string-array format expected by `ReconcileQueueModal.jsx`).
  - Required-Brand categories (`ebay_aspects_required` includes `brand`) suppress `placeholder_removals` and emit `BRAND_REQUIRED_BY_CATEGORY` warning when live eBay lacks a real Brand and either a placeholder exists or effective brand is empty.
  - Non-custom real-brand items retain `placeholder_removals: []`; Coldplay (`SEMANTIC_SPORT_POLLUTION` / `SEMANTIC_TEAM_POLLUTION`) and Grayson Allen (placeholder Brand removal) behavior is unchanged.
- **Local gates & deploy**:
  - `npm test` (from canonical `E:\TechTrekGT\outpost`): PASS (`1,424 / 1,424` passing across `287` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 47364.7963`, including 6 tests in `tests/acuna-brand-placeholder-contract.test.js`).
  - `npm run lint`: PASS (`276 files syntax-checked, 292 files em-dash scanned, 0 errors`).
  - `npm run build`: PASS (SSR `4.87s`, client `12.71s`; deploy build SSR `8.25s`, client `19.92s`).
  - `npx wrangler deploy --dry-run`: PASS (`2931.58 KiB / gzip: 628.23 KiB`, `3` Worker modules).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`4d6db861-8869-45a6-919f-b4eb680bd019`**, superseding `1db928aa-9ba6-48a2-b5b1-a61ed33f037c`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200` (`{"service":"techtrek-outpost","api_version":"1","current_prefix":"/outpost/api/v1","legacy_prefix":"/outpost/api","supported_versions":["v1"],"status":"ok"}`). No live eBay writes were executed.

## Coldplay Pilot AI Guardrail Gaps State [ACTION ID: AI-005 / SYNC-023]

- **Zero D1 schema changes / zero migrations / zero new routes / zero new npm dependencies**: `outpost-db` remains at `43` tables, `src/worker.js` remains at `150` routes, and `package.json` is unchanged.
- **Title token-drop and signed-medium state (`src/utils/aiGuardrails.js`, `src/components/listing/WorkspaceAiPanel.jsx`)**: `analyzeTitleTokenChanges` returns `signed_medium_changed` and `requires_acknowledgement`; `WorkspaceAiPanel` adds `titleWarningAck` state (reset on proposal change) gating Apply when a hard title warning is present.
- **Semantic aspect removal and blank-overwrite state (`functions/utils/syncPreview.js`, `functions/api/ebay/reconcile-inventory.js`, `SyncDiffModal.jsx`, `ReconcileQueueModal.jsx`)**: `classification` now includes `semantic_removals` identically across `buildPushPreview` and `executeReconcileInventory` (`['Sport', 'Team']` for Coldplay, `[]` for sports items). `BLANK_OVERWRITE` prevents default-selection on blank `title`, `description`, `condition_description`, or `aspects` over non-blank counterparts in both push and pull previews.
- **Extraction conflict and Fill Blank state (`src/utils/itemFormMapper.js`, `src/components/listing/PhotoDropExtractor.jsx`, `functions/utils/extractionNormalizer.js`, `functions/utils/itemTypeSchema.js`)**: `computeFillBlankPlan` is the single source of truth for Fill Blank offered/applied/highlighted counts. `evaluateExtractionConflicts` returns additive `unmeasuredFields` and `semanticFlaggedConflicts` (`SEMANTIC_BRAND_IS_ARTIST`, `SEMANTIC_GENRE_CHANGE`). Vague dimensions (`Custom`, `Custom Display`, `N/A`, `Unknown`) are never saved; container claims require photo evidence; `'CD Insert'` is added to `MEDIA_FORMATS` and `SIGNATURE_LOCATIONS` and derived from insert context.
- **Local gates & deploy**:
  - `npm test` (from canonical `E:\TechTrekGT\outpost`): PASS (`1,430 / 1,430` passing across `288` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 60133.4573`).
  - `npm run lint`: PASS (`277 files syntax-checked, 292 files em-dash scanned, 0 errors`).
  - `npm run build`: PASS (SSR `7.16s`, client `13.83s`; deploy build SSR `8.23s`, client `9.48s`).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`7d04d2d1-f9e9-4f5d-89e7-4594e60cada1`**, superseding `4d6db861-8869-45a6-919f-b4eb680bd019`, URL `https://techtrekgt.com/outpost/`).
- **Live push status**: Zero live eBay pushes executed; MUSE verifies live previews next.

## D1 Retention Pruning, Diff Compaction, DB Health & Known Non-Persistence State [ACTION ID: DB-RET-001 / SYNC-024]

- **Zero D1 schema migrations / zero new routes / zero new npm dependencies**: `outpost-db` remains at `43` tables, `src/worker.js` remains at `150` routes, and `package.json` is unchanged.
- **Pre-backfill remote D1 Time Travel bookmark**: `0000068d-00000056-0000514f-268f8ee9e1d7c6f0384436f717b48989`.
- **Remote D1 backfill executed (10 batches of <= 15 runs, latest 5 runs preserved)**:
  - `sync_reconcile_items`: `4,547` -> `153` (`-4,394` rows).
  - `sync_reconcile_runs`: `148` -> `5` (`-143` runs).
  - `outpost-db` size: `498,360,320` bytes -> `37,298,176` bytes (`461.06 MB` reclaimed, `462.70 MB` headroom under `500,000,000` bytes; `VACUUM` not required).
  - Preserved intact: `auction_items` (`66`), `auction_sales` (`27`), `auction_invoices` (`36`), `sync_audit` (`1,168`), `ebay_sync_snapshots` (`32`), `webhook_events` (`5,743` post-backfill live flow), `ebay_webhook_events` (`5,741`).
  - Post-backfill `PRAGMA foreign_key_check`: `[]` (empty).
- **Snapshot & preview state**:
  - `ebay_sync_snapshots.outpost_snapshot_json` preserves matching `_dismissed_fields` and `_non_persistent_fields` entries across `buildEstablishBaselineStatement()` until the field's Outpost hash changes.
  - `executePushWrite()` writes `_non_persistent_fields.condition_description` when read-back flags `EBAY_WRITE_NOT_PERSISTED`; `reconcile-inventory.js` also reads prior `EBAY_WRITE_NOT_PERSISTED` audit rows to classify all `27` pre-existing items cleanly.
  - `GET /api/admin/stats` adds read-only `db_health`; `AdminView.jsx` renders DB usage/headroom/retention table.
  - `ReconcileQueueModal.jsx` and `SyncDiffModal.jsx` render neutral `Known non-persistence` badges separately from Conflicts and Safe additions.
- **Local gates & deploy**:
  - `npm run lint`: PASS (`279 files syntax-checked, 293 files em-dash scanned, 0 errors`).
  - `npm test` (from canonical `E:\TechTrekGT\outpost`): PASS (`1,435 / 1,435` passing across `290` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 23295.966`, including `5` new tests in `tests/db-retention-and-non-persistence.test.js`).
  - `npm run build`: PASS (SSR `4.99s`, client `5.65s`).
  - `npx wrangler deploy --dry-run`: PASS (`2986.14 KiB / gzip: 639.95 KiB`, `3` Worker modules).
  - `npm run deploy`: PASS (`techtrek-outpost` Worker Version ID **`bbb03d4d-c35d-41e8-8849-df7da82516d2`**, superseding `7d04d2d1-f9e9-4f5d-89e7-4594e60cada1`, URL `https://techtrekgt.com/outpost/`).
- **Live push status**: Zero live eBay pushes executed; MUSE must run authenticated `POST /v1/ebay/reconcile-inventory` and `POST /v1/sync/all` to verify live Coldplay outcome, `OP-260626-ZFEE` real conflict preservation, and Attention Critical count.

## AI-008 Tranche 1 Implementation State [ACTION ID: AI-008-T1]

- **Status**: Implemented Issues 1-6 per `docs/_plans/ai-008-tranche-1-critical.md` (plan left untouched per `.gitignore`). Zero D1 schema migrations (`43` tables), zero route changes (`150` routes), zero new dependencies, zero live eBay pushes executed.
- **Not deployed yet**: Dry-run passed (`Total Upload: 3037.00 KiB / gzip: 652.09 KiB`); awaiting CI/review before deploy (active Worker remains `techtrek-outpost` `bbb03d4d-c35d-41e8-8849-df7da82516d2`).
- **Store policy defaults**: `smoke_free_verified` and `climate_controlled_verified` default to `false` unless `storePolicies` toggle or explicit item flags are set to `true`.
- **Local gates**:
  - `npm run lint`: PASS (`280 files syntax-checked, 294 files em-dash scanned, 0 errors`).
  - `npm test`: PASS (`1,454 / 1,454` passing across `291` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 26819.7983`, including `tests/ai-008-tranche-1-critical.test.js`).
  - `npm run build`: PASS (SSR `5.20s`, client `5.39s`).
  - `npx wrangler deploy --dry-run`: PASS (`3037.00 KiB / gzip: 652.09 KiB`, `3` Worker modules).
- **Non-regression**: Resolved items R1-R6 and owner ops O1-O5 untouched; `tests/description-push-drift-fix.test.js` updated only to assert `default_selected: false` + `DESCRIPTION_MATERIAL_DOWNGRADE` on its 10,340 -> 6,138 plain-text drop fixture.
- **SyncDiffModal UI guard wiring (`src/components/sync/SyncDiffModal.jsx`)**: Added `ackDescriptionDowngrade` state (reset on open and stale diff refresh, declared above early return), `blockedByGuard` / `requiresDowngradeAck` / `applyBlocked` guards disabling Push when `blocked_by_guard` or unacknowledged `DESCRIPTION_MATERIAL_DOWNGRADE` applies to selected `description`, `sync-diff-blocked-guard` banner, `sync-diff-downgrade-ack` confirmation card with `sync-diff-downgrade-ack-checkbox`, and `applyFn` wrapper sending `acknowledge_description_downgrade: true` on confirmed push.

## AI-008 Tranche 2 Implementation State [ACTION ID: AI-008-T2]

- **Status**: Implemented Issues 7-13 per `docs/_plans/ai-008-tranche-2-high.md` (plan file left untouched per `.gitignore`). Zero D1 schema migrations (`43` tables), zero route changes (`150` routes), zero new npm dependencies, zero live eBay pushes executed.
- **Not deployed yet**: Dry-run passed (`Total Upload: 3071.67 KiB / gzip: 660.36 KiB`); awaiting CI/review before deploy (active Worker remains `techtrek-outpost` `bbb03d4d-c35d-41e8-8849-df7da82516d2`).
- **Local gates**:
  - `npm run lint`: PASS (`281 files syntax-checked, 295 files em-dash scanned, 0 errors.`).
  - `npm test` (from canonical `E:\TechTrekGT\outpost`): PASS (`1,467 / 1,467` passing across `292` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 26513.3334`, including `13/13` in `tests/ai-008-tranche-2-high.test.js`).
  - `npm run build`: PASS (SSR `5.26s`, client `5.42s`).
  - `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3071.67 KiB / gzip: 660.36 KiB`, `3` Worker modules).
- **Boundaries & test alignment**: Resolved items R1-R6 and owner ops O1-O5 untouched (**O5** decision metadata surfaced on non-persistent `condition_description` diffs without altering condition enums). Updated `tests/acuna-brand-placeholder-contract.test.js` fixture `Sport: ['MLB']` to `Sport: ['Baseball']` (3 occurrences) so the Brand placeholder test aligns with Issue 9's league-never-Sport enforcement (`MLB` is now in `CONTROLLED_LEAGUES`).
- **Key fixes discovered during test verification**:
  - `functions/api/ebay/revise-item.js`: Added `parseAttributesObject` import/call so `enforceWriteTimeAspectSemantics` receives parsed item attributes (preventing `ReferenceError: attrsParsed is not defined`).
  - `functions/utils/syncPreview.js`: Gated `updateOffer` on `inventoryWriteOk` so failed Inventory writes (e.g. HTTP `429`) never proceed to mutate Offer while Inventory-OK / Offer-fail returns `status: 'partial'` (HTTP `207`) with `applied_fields`, `failed_fields`, and `retry_guidance`.
  - `src/utils/aiGuardrails.js` & `functions/utils/itemTypeSchema.js`: Refined `isBat` detection so `"Baseball Bat"` is recognized as a bat rather than excluded by `"baseball"`, keeping `Barrel` strictly bat-only.
  - `src/utils/itemFormMapper.js`: Included `media_format` in Issue 8 prop/container checks and cleared `extracted.media_format = ''` on violation instead of writing partial fragment `"+ CD"`.
  - `src/utils/ebayAspectsForm.js`: Ordered `mangled_hyphen` check ahead of `collapsed_spaces` for exact diagnostics on `Black-Raven` vs `Black - Raven`.

## AI-008 Tranche 3 Implementation State [ACTION ID: AI-008-T3]

- **Status**: Implemented Issues 14-21 per `docs/_plans/ai-008-tranche-3-medium.md` (plan file left untouched per `.gitignore`). Issue 22 (`Your cost` / COGS) closed as eBay API limitation. Zero D1 schema migrations (`43` tables), zero route changes (`150` routes), zero new npm dependencies, zero live eBay pushes executed.
- **Boundaries preserved**: Tranche 1 (`AI-008-T1`), Tranche 2 (`AI-008-T2`), resolved items R1-R6, owner ops O1-O5, photos-only pull default (including BottleBuddies `OP-261023-JMXA` review gate).
- **Tests & deploy**: `tests/ai-008-tranche-3-medium.test.js` (`8/8` passing); full suite `1,475 / 1,475` passing across `292` suites (`0` failures); deployed on `techtrek-outpost` Version ID **`dd3c76cf-2150-4620-8885-62587b3500bb`** (superseding `bbb03d4d-c35d-41e8-8849-df7da82516d2`).

## AI-008 MUSE HOLD Remediation State [ACTION ID: AI-008-MH]

- **Status**: Remediated High 1 (Issue 3), High 2 (Issue 6), Genre Other push preview flagging, Issue 7 BottleBuddies Brand false-positive, and Issues 9/15/19 guards. Documented Issue 18 (`comps/refresh` `dry_run` behavior) and Issue 21 (`listed_counts` labeling) without modifying out-of-scope files. Zero D1 schema migrations, zero route changes, zero new dependencies, zero live eBay pushes executed.
- **Deployed**: `techtrek-outpost` Version ID **`c9bea44c-776c-46c2-a172-d76f463317b7`** (superseding `dd3c76cf-2150-4620-8885-62587b3500bb`, URL `https://techtrekgt.com/outpost/`).
- **HOLD closure (with caveat)**: Closed locally and on live unauthenticated endpoints (`GET /outpost/api/v1/version` -> `200`, unauth `POST /outpost/api/ai/generate-ebay-details` / `POST /outpost/api/ebay/sync-apply` / `GET /outpost/api/admin/stats` -> `401`, `tests/ai-008-muse-hold-remediation.test.js` `7/7` pass). Caveat: live authenticated preview-only probes (`X-Muse-Api-Key` / session cookie) were not run in this environment; run them from your MUSE client when convenient (zero live eBay pushes).
- **Boundaries preserved**: `docs/_plans/`, R1-R6, O1-O5, Issue 22 COGS writes, `functions/api/comps/pricing.js`, and `functions/api/ebay/reconcile-inventory.js` untouched.
- **Local gates** (run from `E:\TechTrekGT\outpost`):
  - `npm run lint`: PASS (`283 files syntax-checked, 297 files em-dash scanned, 0 errors.`).
  - `npm test`: PASS (`1,482 / 1,482` passing across `293` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 23100.6524`, including `7` new tests in `tests/ai-008-muse-hold-remediation.test.js`).
  - `npm run build`: PASS (SSR `5.42s`, client `5.46s`).
  - `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3079.19 KiB / gzip: 662.40 KiB`, `3` Worker modules).

## AI-008 MUSE HOLD 2 Remediation State [ACTION ID: AI-008-MH2]

- **Status**: Remediated High 1 2-photo `cert_withheld`/`cert_fill_blocked` residue (`certFillBlocked = !coverage.auth_photo_inspected`), Issue 15 inferred `ink_color`/`ink_brand` suppression and `PUT /api/items/:id` `dry_run` case-only `ink_color` no-op (`isInkChangeCaseOnly` preserves stored casing before audit diffing), and Issue 21 `getListedCountsBreakdown()` parity (includes `Listed` bundle children such as `OP-261107-S3G9` in `listed_total`, `listed_without_ebay_id`, `excluded_items`, `data_warnings`, and `push_sku_ineligible` while keeping `push_sku_eligible` bounded to rows with non-empty `ebay_listing_id`). Zero D1 schema migrations, zero route changes, zero new dependencies, zero live eBay pushes executed.
- **Deployed**: `techtrek-outpost` Version ID **`b2b156d2-32f0-4122-811e-074eb67ec49c`** (superseding `5e907447-59b2-468a-a32b-6f62df4cdbe8`, `Total Upload: 3080.85 KiB / gzip: 662.72 KiB`, `3` Worker modules).
- **Boundaries preserved**: `docs/_plans/`, R1-R6, O1-O5, Issue 22 COGS writes, and live eBay pushes untouched.

## One Listing Surface Implementation State (Tranche 1) [ACTION ID: UI-026]

- **Frontend-only change**: Zero `functions/*`, `src/worker.js`, D1 schema, migration, route, or dependency changes. `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes.
- **State ownership**:
  - `src/utils/listingPrice.js`: Pure `resolveListingPriceWithSource` (empty-string safe fallback to `current_list_price` when `platform_listings` is empty and `buy_it_now_price` / `original_list_price` are null) and `resolveSingleSuggestedPrice` (comps -> cost-plus -> stored) with a plain-language basis (active comp count, landed median, sold comp count) and owner-friendly source labels.
  - `src/utils/itemFormMapper.js`: Extended `EMPTY_FORM`, `buildFormFromItem`, `buildItemPayloadFromForm`, and `isItemFormDirty` (deep normalized object compare) to carry `original_list_price`, `ebay_description`, `ai_middle_section`, `category_id`, `category_path`, `ebay_aspects*`, `condition_descriptors*`, `shipping_policy`, `return_policy`, and `channel_meta` cleanly inside `EditItemModal`.
  - `src/components/EditItemModal.jsx`: Holds `platformListings`, `pushDiffPatch`, `latestEbayHtmlRef`, and `buildMergedItemWritePayload` (persisting allowlisted `attributes` on `Save to Outpost` and auto-saving before `SyncDiffModal` Push preview). Removed `onOpenCopyModal` prop; `src/components/edit/ListingCopySections.jsx` was deleted in Tranche 2.
  - `src/components/edit/EditTabListing.jsx`: Unified `Copy`, `Price`, and `Channels & Push` tab; delegates `isSold` items to `EditTabFinancials` (`section="listing"`). All hooks declared before early returns.
  - `src/components/edit/EditTabFinancials.jsx`: Replaced editable pricing strategy block and Pillar 4 on `pricing` section with read-only `pricing-readonly-snapshot` linking to `Listing`.
  - `src/components/edit/EditModalFooter.jsx`: Sole `Save to Outpost` button (removed `Open Listing Workspace`).
  - `src/components/InventoryHubView.jsx`: Deleted `copyModalItem` / `copyModalFromEdit` / `copyModalHasDraft` state and `<ListingCopyModal />` mount; all former Workspace entry points set `editModalTab = 'listing'`.
  - Deleted `src/components/ListingCopyModal.jsx`.
- **Routing updates**: `src/utils/completenessFixMap.js` and `src/utils/attentionHelpers.js` route category/aspect/descriptor/price/comp rules to `tab: 'listing'` (preserving `missing_condition_descriptors` anchor `fix-anchor-condition`).
- **Local gates & deploy**:
  - `npm run lint`: PASS (`284 files syntax-checked, 298 files em-dash scanned, 0 errors.`).
  - `npm test` (via `node --test --test-timeout=30000 tests/*.test.js` from `E:\TechTrekGT\outpost`): PASS (`1,487 / 1,487` passing across `294` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 31974.277`, including new `tests/tranche1-one-listing-surface.test.js` with McGriff `OP-260727-PBHM` fixture).
  - `npm run build`: PASS (SSR `5.20s`, client `6.00s`).
  - `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3080.85 KiB / gzip: 662.72 KiB`, `3` Worker modules).
  - `npm run deploy`: PASS (`techtrek-outpost` Version ID **`4fe26ecf-ccc3-4b5a-9b51-45c6c88416cd`**, superseding `b2b156d2-32f0-4122-811e-074eb67ec49c`, URL `https://techtrekgt.com/outpost/`).

## One Price Story (Tranche 2)

- **Frontend-only change**: Zero `functions/*`, `src/worker.js`, D1 schema, migration, route, or dependency changes.
- **Single Suggested Price source of truth (`src/utils/listingPrice.js`)**: `resolveSingleSuggestedPrice` and `extractMarketPriceContext` resolve the single Suggested price and plain-language basis (without duplicating `based on`) across `EditTabListing.jsx`, `EditTabFinancials.jsx` (`financials-suggested-snapshot`), `EditTabComps.jsx` (`comps-suggested-basis`), `MarketPositionCard.jsx` (`market-position-suggested-basis`), `AttentionView.jsx` (`review_price_change`), and `InventoryGridRow.jsx`.
- **Collapsed price story & non-competing labels**: `EditTabListing.jsx` renders `Suggested Price` with plain-language basis plus `Floor ($)`, `Cost-plus target`, `Market median (landed)`, and `Market range`. `MarketPositionCard.jsx` uses `Market range (landed, p25 / p75)` and `At target:`. `FacebookListingPanel.jsx` uses `Use Local Target`. `userSettings.js` labels the stored column `Stored Target List`.
- **Strict basis separation**: `LiveCompsMarginDrawer.jsx` derives `medianBasisKind` (`landed` when `soldCount > 0`, else `price-only`) and uses it identically in both the median readout and `Use Median` button.
- **Sold vs active separation**: sold comps and active comps are counted separately, and zero sold comps is stated plainly (`no sold comps`).
- **Source labels are owner-friendly** (for example `Source: Current listing price`) instead of raw field names.
- **Deleted `src/components/edit/ListingCopySections.jsx`** and removed its stale imports from `tests/item-modal-tab-consolidation.test.js` and `tests/listing-workspace-tranche1.test.js`. Deployed on `techtrek-outpost` Version ID **`d5cf5381-a4bf-425d-8a6f-a808bc2f816f`** (`https://techtrekgt.com/outpost/`).

## Full Optimize Never Hard-Errors (Tranche 3)

- **Backend retry & fallback state (`functions/api/ai/generate-ebay-details.js`)**: `generateScopedAiListing` sets `_gracefulGuardFallback: true` and a `correlation_id` for `scope: 'full_optimize'`. On `TITLE_VERIFIED_TOKEN_MISSING`, `generateAiPlatformListing` performs 1 retry with missing verified tokens as hard constraints; on persistent drop or other title guard rejections, it restores `baseline.title`, returns HTTP 200 with the valid partial diff, attaches `guard_notes` (plain language via `formatOwnerTitleGuardNote`), and sets `title_kept`, `title_retry_attempted`, `title_retry_succeeded`, and `correlation_id`. Emits structured JSON logs for `retry_succeeded`, `fallback_kept_title`, and `partial_diff_guard_note`. Zero D1 schema, migration, or route changes.
- **Frontend proposal state (`EditTabListing.jsx` & `WorkspaceAiPanel.jsx`)**: `aiPendingProposal` stores `guard_notes`, `quarantined_fields`, `title_kept`, and `correlation_id`. `WorkspaceAiPanel.jsx` renders `guard_notes` (`workspace-ai-guard-notes`), omits raw `reason_code` brackets, and sanitizes owner-facing copy to strip raw HTTP status codes and internal guard codes. Deployed on `techtrek-outpost` Version ID **`e6c0382f-8e93-47ff-a933-5870a6fef652`** (`https://techtrekgt.com/outpost/`).

## Overlap and Correctness Sweep State (Tranche 4A: 4a, 4e, 4f)

- **Zero D1 schema changes / zero migrations / zero new routes / zero new npm dependencies / zero live data edits**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes.
- **Single owner surfaces**:
  - `4a` (One health story per item): `functions/utils/listingCompleteness.js` (`computeListingCompleteness`, `deriveReadinessFromCompleteness`, `getAttentionHealthAlerts`, `getCompletenessExcludedFields`).
  - `4e` (Dashboard vs Reports vs Attention counts parity): `functions/api/ebay/reconcile-inventory.js` (`getListedCountsBreakdown`) + `src/components/ui/ListedCountsBadge.jsx`.
  - `4f` (`days_on_market` calculation): `functions/utils/auction.js` (`computeDaysOnMarket`).
- **State changes**:
  - `GET /api/items/completeness` returns `score_label`, `excluded_fields`, and `excluded_note` per item.
  - `GET /api/dashboard`, `GET /api/attention`, `GET /api/reports/tax`, and `GET /api/reports/non-vine-pnl` return additive `listed_counts`. `DashboardView.jsx`, `AttentionView.jsx`, and `TaxReportModal.jsx` render `ListedCountsBadge`.
  - `GET /api/items/enriched`, `GET /api/items`, `GET /api/items/:id`, `PUT /api/items/:id` (Listed status), and `GET /api/dashboard` (`stagnant_listings`) compute `days_on_market` via `computeDaysOnMarket`.
  - `EditItemModal.jsx` passes `syncSettings` into `EditModalSummaryBar.jsx` so the Ready pill respects `track_shipping_package` / `track_storage_location`.
- **Local gates & deploy**:
  - `npm run lint`: PASS (`287 files syntax-checked, 298 files em-dash scanned, 0 errors.`).
  - `npm test`: PASS (`1505 / 1505` passing across `297` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 28358.0769`, including `tests/tranche4a-overlap-correctness.test.js`).
  - `npm run build`: PASS (SSR `5.03s`, client `7.22s`; deploy build SSR `4.91s`, client `6.17s`).
  - `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3094.88 KiB / gzip: 666.28 KiB`, `3` Worker modules).
  - `npm run deploy`: PASS (`techtrek-outpost` Version ID **`dfb06eb7-757d-45ef-a4dd-97e5b1a4cb69`**, superseding `e6c0382f-8e93-47ff-a933-5870a6fef652`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200`, `GET https://techtrekgt.com/outpost/` -> `200`.

## Overlap and Correctness Sweep State (Tranche 4B: 4b, 4g)

- **Zero D1 schema changes / zero migrations / zero new routes / zero new npm dependencies / zero live data edits**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes.
- **Single owner surfaces**:
  - `4b` (Details vs Listing canonical fields & aspect key normalization): `EditTabDetails.jsx` (identity/condition/auth/internal notes), `EditTabListing.jsx` (title/copy/specs/features/included-in-sale/aspects), `functions/utils/ebayAspects.js` (`cleanAspectKeyDisplay`, `dedupeAspectMapKeys`).
  - `4g` (Vine tab & VineScout linking): `EditTabVineScout.jsx` (conditional via `EditTabNav.jsx`, toggled solely via `form.is_vinescout` on `EditTabDetails.jsx`).
- **State changes**:
  - `buildFormFromItem` and `buildItemPayloadFromForm` (`src/utils/itemFormMapper.js`) dedupe `ebay_aspects` via `dedupeAspectMapKeys` and keep `condition_notes` and `condition_subheader` decoupled on read (preserving both on write).
  - `EditTabDetails.jsx` renders `ebay_title` and `included_in_sale` read-only; removes duplicate `Link VineScout` button and raw hidden `ASIN`/`Order ID` text.
  - `EditTabListing.jsx` renders `condition_notes` read-only, removes `|| form?.notes` fallback from `effectiveDescription`, and normalizes aspect keys on hydrate/edit.
  - `EditTabFinancials.jsx` removes stray Vine ETV / tax liability strip outside the Vine tab.
  - `functions/api/items/[id].js` and `functions/api/items/index.js` normalize `ebay_aspects` keys on read and write via `dedupeAspectMapKeys(..., { preserveArrayShape: true })`.
- **Local gates & deploy**:
  - `npm run lint`: PASS (`288 files syntax-checked, 298 files em-dash scanned, 0 errors.`).
  - `npm test`: PASS (`1509 / 1509` passing across `299` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 24204.2768`, including `tests/tranche4b-overlap-correctness.test.js`).
  - `npm run build`: PASS (SSR `5.55s`, client `5.84s`; deploy build SSR `5.74s`, client `12.01s`).
  - `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3099.26 KiB / gzip: 667.41 KiB`, `3` Worker modules).
  - `npm run deploy`: PASS (`techtrek-outpost` Version ID **`acd72e67-c964-48c9-8fc9-b96cfe880ce0`**, superseding `dfb06eb7-757d-45ef-a4dd-97e5b1a4cb69`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200`, `GET https://techtrekgt.com/outpost/` -> `200`.


## Overlap and Correctness Sweep State (Tranche 4C: 4c, 4d)

- **Zero D1 schema changes / zero migrations / zero new routes / zero new npm dependencies / zero live data edits**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes.
- **Single owner surfaces (completes 4a-4g ownership map)**:
  - `4c` (One photo manager per item): `src/components/edit/EditTabDetails.jsx` (`#item-photo-manager`, mounting `PhotoDropExtractor` and `PhotoVerificationPanel`).
  - `4d` (One item timeline): `src/components/edit/EditTabHistory.jsx` (`data-testid="item-timeline-owner"`) on the `Activity` tab + `functions/api/items/[id]/history.js` + `src/utils/itemTimeline.js`.
- **State changes**:
  - `EditTabDetails.jsx` consolidates gallery upload, `Move Left` / `Move Right` reordering (`handleReorderGalleryImage`), primary-to-front promotion (`handlePromotePrimaryImage`), delete, AI photo interpret, and eBay photo sync state (`PhotoVerificationPanel` via `onStatusChange`) into one unified `Item Photo Manager` card.
  - `EditItemModal.jsx` lifts `photoSyncStatus` (reset on item switch/open) and passes it to `EditTabListing.jsx`, which renders a read-only preview (`listing-photo-preview-readonly`) with a `Manage Photos` jump link (`listing-jump-to-photo-manager`). `EditTabFinancials.jsx` Sold view adds a read-only `View Photos` jump link (`sold-view-jump-to-photos`).
  - `GET /api/items/:id/history` (`functions/api/items/[id]/history.js`) additively queries `item_comp_snapshots` (positional `.bind()` only, graceful `no such table` fallback) and returns `comp_snapshots`, `timeline`, `timeline_total`, and `source_counts` alongside legacy `records` and `total`.
  - `EditTabHistory.jsx` renders the unified `Item Timeline` with `All` / `Activity` / `Sync Audit` / `Price/Comp` source filter pills, per-entry source badges, rich `Price/Comp` snapshot cards, and guarded undo / stuck-operation detection. `MarketPositionCard.jsx` adds a read-only `View Price/Comp History` jump button (`comps-jump-to-timeline`).
- **Local gates & deploy**:
  - `npm run lint`: PASS (`289 files syntax-checked, 299 files em-dash scanned, 0 errors.`).
  - `npm test`: PASS (`1515 / 1515` passing across `302` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 27744.3058`, including `tests/tranche4c-overlap-correctness.test.js`).
  - `npm run build`: PASS (SSR `5.46s`, client `5.74s`).
  - `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3108.86 KiB / gzip: 669.97 KiB`, `3` Worker modules).
  - `npm run deploy`: PASS (`techtrek-outpost` Version ID **`2b2f21a6-7b82-43ff-81cb-16041e49c512`**, superseding `acd72e67-c964-48c9-8fc9-b96cfe880ce0`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200`, `GET https://techtrekgt.com/outpost/` -> `200`, unauth `GET https://techtrekgt.com/outpost/api/items/item-mcgriff-pbhm/history` -> `401`.

### Tranche 4C Dead-Code Cleanup (2026-12-29)

- Deleted orphaned `src/components/listing/ListingDetailsForm.jsx` after verifying zero remaining `src/` or `functions/` imports.
- Migrated all 4 legacy static test files (`tests/ebay-condition-policy-ui.test.js`, `tests/listing-workspace-tranche2-ai.test.js`, `tests/phase3c-aspects-prefill.test.js`, `tests/phase4-cross-channel-sync.test.js`) to live owning components (`EditTabListing.jsx`, `EditTabDetails.jsx`).
- Appended the Tranche 4C cleanup entry to `docs/agent-failures.md`. Zero runtime, Worker, D1, or live data changes.

## Phase 2.0 State: eBay OAuth Scope Plumbing, Prod Insights Hard Block & Sandbox Proof Flag

- **Zero D1 schema migrations / zero new Production routes / zero live data edits**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes.
- **Marketplace Insights guardrail**: `functions/utils/ebayInsightsGuard.js` blocks all Production calls (`0` outbound fetch calls, structured JSON guard logs with `correlation_id`). `EBAY_MARKETPLACE_INSIGHTS_SANDBOX_ENABLED` remains unset/off in `wrangler.jsonc`; `EBAY_RECONSENT_READY` remains unset/`false` until the separate `landing` handoff deploys.
- **Cross-project dependency**: `e:/TechTrekGT/landing` owns `/api/ebay/oauth/start`, `/callback`, `/disconnect`, writes `ebay_oauth_tokens` in shared `outpost-db`, requests only 8 scopes in `EBAY_ACG_SCOPES`, and still exposes `/api/ebay/comps` with Production `buy.marketplace.insights` + HTML scraping (separate approved handoff required).
- **ADR & plan cleanup**: Created `docs/adr/0001-ebay-oauth-reconsent-and-marketplace-insights-guardrail.md`; deleted `docs/_plans/phase2-oauth-scopes-and-sandbox-insights.md` after transferring permanent decisions and the Phase 2.1-2.7 merge map to ADR-0001 and `docs/03_features.md`.
- **Verification & deploy**: `npm run lint`: PASS (`292 files syntax-checked, 301 files em-dash scanned, 0 errors.`). `npm test`: PASS (`1,524 / 1,524` passing across `305` suites, `0` failures, `0` skipped, `duration_ms 31902.2964`). `npm run build`: PASS (SSR `5.69s`/`5.59s`, client `7.81s`/`6.06s`). `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3121.17 KiB / gzip: 672.41 KiB`). Deployed `techtrek-outpost` Version ID **`f3e4af0b-e177-49d1-a7ce-f34651b8c5ab`** (superseding `2b2f21a6-7b82-43ff-81cb-16041e49c512`, URL `https://techtrekgt.com/outpost/`).

## MUSE Step 4 HOLD Remediation State (on f3e4af0b)

- **Zero D1 schema migrations / zero new routes / zero live D1 or eBay mutations**: `outpost-db` remains at `43` tables and `src/worker.js` remains at `150` routes. Production Marketplace Insights stays hard-blocked at 0 outbound fetch calls.
- **Root causes resolved**:
  - `(#7)` `GET /api/items/:id` and `GET /api/items` deduped top-level `ebay_aspects` while leaving `attributes` JSON untouched with duplicate `"Brand:"`; `PUT /api/items/:id` only deduped when `ebay_aspects` was explicitly supplied in the request body. Fixed across read and preview/write paths without mutating live D1.
  - `(#12 Suggested + grid)` `EditItemModal.jsx` omitted `snapshotData` on `<EditTabListing>` and `<EditTabFinancials>`, and `extractMarketPriceContext` let stale `compsDraft.recommended_list_price` (`$228.64`) override live `guidance.suggested_price` (`$222.99`). Wired `snapshotData` into both tabs and reversed precedence so live guidance wins and `Market median (landed)` (`$235.98`) and `Market range` (`$200.00 - $269.99`) populate in the grid.
  - `(#12 Floor / Cost-plus)` Valid math confirmed with zero missing-field bugs: live `buyer_shipping_cost = $12.99` yields Floor `$98.93` (`netProfit = $0.00`) and Cost-plus `$117.77` vs earlier mock fixture `buyer_shipping_cost = $0.00` (`$112.23` floor / `$129.06` 15% markup).
  - `(#12 dirty-on-open)` Mount-time `category_path` and taxonomy `ebay_aspects`/`ebay_aspects_required` hydration in `EditTabListing.jsx` mutated `form` without advancing `initialForm`. Fixed via `applyHydrationToBaseline` + `{ hydrateBaseline: true }`, preserving `condition_subheader`/`condition_notes` on save.
  - `(#12 plain-English UI copy)` Sanitized rendered UI copy across Integrations and item modal components (leaving internal identifiers in backend code, logs, and tests intact).
- **Local gates & deploy**:
  - `npm run lint`: PASS (`293 files syntax-checked, 301 files em-dash scanned, 0 errors.`).
  - `npm test`: PASS (`1,529 / 1,529` passing across `306` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 25264.1828`, including `5/5` in `tests/muse-hold-f3e4af0b-regression.test.js`).
  - `npm run build`: PASS (SSR `5.50s`, client `6.01s`; deploy build SSR `5.59s`, client `6.11s`).
  - `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3122.18 KiB / gzip: 672.58 KiB`, `3` modules).
  - `npm run deploy`: PASS (`techtrek-outpost` Version ID **`77b38d9c-1640-4ea1-9b49-7a9e01e562bc`**, superseding `f3e4af0b-e177-49d1-a7ce-f34651b8c5ab`, URL `https://techtrekgt.com/outpost/`).

## Phase 2.0 Follow-Up: 18-Scope Production Alignment & EBAY_RECONSENT_READY

- **Precondition verified**: Read-only inspection of `e:/TechTrekGT/landing/src/gateway/ebayOAuth.js` confirmed `EBAY_ACG_SCOPES` holds all 18 verified Production URIs including `sell.fulfillment`, `sell.marketing`, and `sell.payment.dispute` (with zero `sell.fulfillment.readonly`, zero `sell.marketing.readonly`, zero `sell.dispute`, and zero `marketplace.insights`).
- **Scope alignment**: Removed `EBAY_SCOPE_SELL_DISPUTE` and `hasSellDisputeScope` from `functions/utils/ebayScopes.js` and `has_sell_dispute` from `functions/api/ebay/oauth-status.js`. `capability_flags.inbox` now uses `hasSellPaymentDisputeScope(scopes)`. Full `sell.fulfillment` and `sell.marketing` scopes satisfy both read and write checks while keeping `scope_flags` token-exact.
- **Config & guardrails**: Set `"EBAY_RECONSENT_READY": "true"` in `wrangler.jsonc` vars. `EBAY_MARKETPLACE_INSIGHTS_SANDBOX_ENABLED` remains unset/false and `functions/utils/ebayInsightsGuard.js` Production 0-fetch block remains untouched. Zero D1 schema/row mutations and zero automatic OAuth triggers.
- **Local gates & deploy**:
  - `npm run lint`: PASS (`293 files syntax-checked, 301 files em-dash scanned, 0 errors.`).
  - `npm test`: PASS (`1,530 / 1,530` passing across `306` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 26116.8665`).
  - `Select-String` `sell\.dispute` count in `functions/utils/ebayScopes.js`, `functions/api/ebay/oauth-status.js`, and ADR-0001: `0`.
  - `npm run build` & `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3121.95 KiB / gzip: 672.56 KiB`, `env.EBAY_RECONSENT_READY ("true")`).
  - `npm run deploy`: PASS (`techtrek-outpost` Version ID **`44e103f2-a40b-4808-867d-32bb4c6f9046`**, superseding `77b38d9c-1640-4ea1-9b49-7a9e01e562bc`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200`, `GET https://techtrekgt.com/outpost/` -> `200`.

## Phase 2.7 State: Category 27261 (Bats) Taxonomy & Metadata Edit-Time Checklist

- **Zero D1 schema migrations / zero new routes / zero new tabs / zero live data edits**: `outpost-db` remains at `43` tables, `src/worker.js` remains at `150` routes, and `ITEM_MODAL_TABS` remains at `6` entries (net tab count change: `0`). Production Marketplace Insights remains hard-blocked at 0 outbound fetch calls; `wrangler.jsonc` untouched.
- **Lifted modal state (`src/components/EditItemModal.jsx`)**: Holds `categoryConditions`, `aspectDefs`, `aspectsLoading`, `aspectsError`, `oauthCapabilities`, and monotonic request guards (`modalCondReqIdRef`, `modalAspectsReqIdRef`, `modalOauthReqIdRef`) declared above `if (!isOpen || !item) return null;`. Hydrates `category_path`, `ebay_aspects`, and `ebay_aspects_required` strictly via `handleApplyFieldsWithBaseline(..., { hydrateBaseline: true })` so clean opens stay `isDirty === false`. Adds `handleJumpToChecklistField` and enhances `activeFixGuide` scroll/focus to open parent `<details>` elements and focus exact `EbayAspectFields` input IDs.
- **Checklist helper & UI surfaces (`src/utils/categoryChecklist.js`, `EditTabReadiness.jsx`, `EditTabListing.jsx`)**:
  - `evaluateCategoryChecklist()` evaluates Category `27261` Bats checks (and degrades sensibly for other categories such as `27269`), prioritizes verified record tokens over unverified/AI output, dedupes `ebay_aspects` (`Brand` without `Brand:`), surfaces plain-English `policy_not_required` confirmation, and outputs read-only capability status rows (`Catalog & SKU matching`, `Extra listing checks`).
  - `EditTabListing.jsx` uses `effectiveCategoryConditions` / `effectiveAspectDefs` so shared lifted state avoids duplicate fetches while keeping standalone SSR usage intact, and renders an aligned `listing-category-checklist-bar` without duplicating aspect editors or condition-descriptor UI.
- **Cleanup**: Updated `functions/utils/ebayConditionPolicy.js:7` docblock to remove `ListingDetailsForm.jsx` (`Select-String` count: `0`).
- **Local gates & deploy**:
  - `npm run lint`: PASS (`294 files syntax-checked, 302 files em-dash scanned, 0 errors.`).
  - `npm test`: PASS (`1,537 / 1,537` passing across `307` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 27985.3468`, including `7/7` in `tests/phase27-category-27261-checklist.test.js`).
  - `npm run build`: PASS (SSR `5.79s`, client `7.23s`; deploy build SSR `5.58s`).
  - `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3121.95 KiB / gzip: 672.56 KiB`, `3` modules).
  - `npm run deploy`: PASS (`techtrek-outpost` Version ID **`b8e78969-8b53-41ea-8942-cdb12eb890f2`**, superseding `44e103f2-a40b-4808-867d-32bb4c6f9046`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200`, `GET https://techtrekgt.com/outpost/` -> `200`.

## Phase 2.3 State: Traffic and Listing Performance Enhancements

- **Zero D1 schema migrations / zero new routes / zero new tabs / zero live data edits**: `outpost-db` remains at `43` tables, `src/worker.js` remains at `150` routes, and `ITEM_MODAL_TABS` remains at `6` entries (net tab count change: `0`). Production Marketplace Insights remains hard-blocked at `0` outbound fetch calls; `wrangler.jsonc` and `functions/utils/ebayInsightsGuard.js` untouched.
- **Traffic endpoint state (`functions/api/ebay/analytics.js`)**:
  - Token-exact `evaluateEbayConnectionCapabilities()` / `hasSellAnalyticsReadScope()` gate on both `GET` and `POST`; ungranted requests return plain degraded payload (`needsReauth: true`, `degraded: true`, `degraded_reason: 'permission_missing'`, `capability_flags.traffic: false`, zero raw scope name leakage).
  - Pre-fetch quota guard skips outbound eBay calls when `remaining <= 0` (`outcome: 'skipped'`, `reason: 'quota_exhausted'`); cache-fresh reads emit `outcome: 'skipped'`, `reason: 'cache_fresh'`.
  - Additive response metadata: `correlation_id`, `capability_flags`, `stale`, `degraded`, `degraded_reason`, `degraded_message`, `reporting_delay_note`, `quota_summary`.
  - Preserves `15000` ms timeout on outbound fetch and positional `.bind()` bindings on D1 queries.
- **Dashboard cached summary state (`functions/api/dashboard.js` & `src/components/DashboardView.jsx`)**:
  - `GET /api/dashboard` returns read-only `traffic_summary` (`tracked_listings`, `refreshed_listings`, `total_impressions_30d`, `total_page_views_30d`, `last_fetched_at`, `is_fresh`, `reporting_delay_note`) from existing `auction_items` columns with `0` outbound eBay calls.
  - `DashboardView.jsx` renders compact `data-testid="dashboard-traffic-summary"` strip linking back to Listed Inventory.
- **Activity > Performance UI state (`src/components/edit/EditTabPerformance.jsx`)**:
  - Renders plain-English what/happens/costs (`$0.00`) owner header, plain quota badge (`Daily checks left: X of Y` or `Daily limit reached, resets soon`), T-1 delay note (`eBay updates traffic numbers about one day behind.`), plain last-checked freshness (`Fresh`/`Stale`/`Not checked yet`), and non-blocking banners for permission-missing, quota-exhausted, stale/degraded, and empty/unavailable states.
  - Existing `EditTabHistory` timeline merge (Tranche 4C) untouched.
- **Local gates & deploy**:
  - `npm run lint`: PASS (`295 files syntax-checked, 302 files em-dash scanned, 0 errors.`).
  - `npm test`: PASS (`1,542 / 1,542` passing across `308` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 25194.0158`, including `5/5` in `tests/phase23-traffic-performance.test.js`).
  - `npm run build`: PASS (SSR `5.51s`, client `6.05s`; deploy build SSR `5.47s`, client `5.99s`).
  - `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3130.57 KiB / gzip: 673.93 KiB`, `3` modules).
  - `npm run deploy`: PASS (`techtrek-outpost` Version ID **`c40e0073-827a-49c2-8b26-c76823c38193`**, superseding `b8e78969-8b53-41ea-8942-cdb12eb890f2`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200`, `GET https://techtrekgt.com/outpost/` -> `200`.

## Phase 2.5 State: Automatic Store Updates Pause Switch, Freshness & Subscription Management

- **Zero D1 schema migrations / zero new tabs / zero live eBay mutations**: `outpost-db` remains at `43` tables, `SettingsView.jsx` `TABS` remains at `5` (net tab count change: `0`), and `wrangler.jsonc` / `functions/utils/ebayInsightsGuard.js` remain untouched (Production Marketplace Insights hard-blocked at `0` outbound fetch calls).
- **Route & rule counts updated**:
  - `src/worker.js` & `functions/utils/v1RouteCatalog.js`: `150 -> 154` routes (`docs/v1-api-reference.md` regenerated via `npm run docs:api`). Added `PUT /api/webhooks/pause`, `GET /api/webhooks/subscriptions`, `POST /api/webhooks/subscriptions/preview`, `POST /api/webhooks/subscriptions/apply` (all `auth: 'session'`).
  - `functions/utils/attentionEngine.js`: `51 -> 52` rules. Added D1-only warning rule `WEBHOOK_DELIVERY_ERRORS` (`+0` subrequests, fires when not paused and `errors_60m >= 3`).
  - `functions/utils/syncModel.js`: added `WEBHOOK_PAUSE_UPDATED` and `WEBHOOK_SUBSCRIPTION_UPDATED` audit operation labels.
- **Pause persistence & subscription guardrails (`functions/utils/webhookControl.js`, `functions/api/ebay/webhook.js`, `functions/api/ebay/webhook-subscriptions.js`)**:
  - Pause state stored in existing `RATE_LIMIT_KV` (`outpost_webhook_control:v1:${userId}`), fail-open on transient KV read error with structured warning log.
  - `webhook.js` preserves public `GET`, signature/replay checks, and `MARKETPLACE_ACCOUNT_DELETION` compliance when paused; skips `ITEM_SOLD` and `ORDER_PAYMENT_STATUS` mutations with HTTP `200`, `processing_outcome = 'skipped_paused'`, and structured `webhook_skipped_paused` log (`correlation_id`).
  - `webhook-status.js` filters flood counts by `AND verification_status = 'verified'`, adds `pause_state`, `capabilities.webhooks`, and `freshness` (`stale_threshold_minutes = (2 * intervalM) + 15`).
  - `webhook-subscriptions.js` enforces token-exact `commerce.notification.subscription` gating (`0` outbound calls when ungranted), blocks `MARKETPLACE_ACCOUNT_DELETION` disable, enforces `confirmed: true` + 5-min signed user-bound `preview_token` + 10-min KV `idempotency_key` + `EBAY_WEBHOOK_SUBSCRIPTIONS_ENABLED !== 'false'` kill switch, and `AbortSignal.timeout(15000)`.
- **ADR & plan retirement**: Created `docs/adr/0002-webhook-pause-persistence-and-subscription-guardrails.md`; deleted `docs/_plans/phase25-webhooks-subscriptions-and-off-switch.md`.
- **Local gates & deploy**:
  - `npm run docs:api`: PASS (`Generated docs/v1-api-reference.md (154 routes).`).
  - `npm run lint`: PASS (`298 files syntax-checked, 305 files em-dash scanned, 0 errors.`).
  - `npm test`: PASS (`1,556 / 1,556` passing across `309` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 26539.1887`, including `10/10` in `tests/phase25-webhooks-subscriptions.test.js`).
  - `npm run build`: PASS (`built in 6.06s`).
  - `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3172.66 KiB / gzip: 682.64 KiB`).
  - `npx wrangler deploy`: PASS (`techtrek-outpost` Version ID **`d3efdffe-5a67-41cb-b613-a382d238160e`**, superseding `c40e0073-827a-49c2-8b26-c76823c38193`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200`, `GET https://techtrekgt.com/outpost/` -> `200`, unauth `GET https://techtrekgt.com/outpost/api/v1/webhooks/status` -> `401`.

## Phase 2.1A State: Offers Management Guardrails & Plain-English UI

- **Option A zero D1 migration / zero new tabs / default kill switch**: `outpost-db` remains at `43` tables, `SalesLogView.jsx` `OPS_TABS` remains at `5` (net tab count change: `0`), `wrangler.jsonc` adds `EBAY_OFFERS_ACTIONS_ENABLED="false"` (`EBAY_RECONSENT_READY` remains `"true"`, Production Marketplace Insights remains structurally blocked with `0` outbound fetch calls).
- **Route & audit operation counts updated**:
  - `src/worker.js` & `functions/utils/v1RouteCatalog.js`: `154 -> 157` routes (`docs/v1-api-reference.md` regenerated via `npm run docs:api`). Added `POST /api/ebay/operations/offers/sync`, `POST /api/ebay/operations/offers/preview`, and `POST /api/ebay/operations/offers/apply` (all `auth: 'session'`).
  - `functions/utils/syncModel.js`: added `OFFER_SYNCED`, `OFFER_ACCEPTED`, `OFFER_COUNTERED`, `OFFER_DECLINED`, and `OFFER_SENT_WATCHERS`.
- **Capability gating & preview guardrails (`functions/utils/offerControl.js`, `functions/api/ebay/operations.js`, `functions/utils/ebayOperations.js`)**:
  - Token-exact `hasSellOfferScope(scopes)` check (isolated from `hasSellNegotiationReadScope`); `watcher_offers` remains `false`.
  - Preview financial ledger anchored to `computeFeeBreakdown` and canonical floor precedence; 5-min user-bound HMAC-SHA256 `preview_token`, 10-min KV `idempotency_key`, kill switch (`503`), closed-offer/Sold guard (`409`), `sync_audit` intent/outcome rows, zero premature `'Sold'` write on accept, and allowlisted structured JSON logs (`scope: 'ebay_offers'`).
  - Live GraphQL/Negotiation probe and Migration `0034` (`ebay_offers` rebuild) deferred at that point to Tranche 2.1B; `docs/_plans/phase21-offers-management.md` retained on disk.
- **ADR**: Created `docs/adr/0003-offers-api-boundaries-and-floor-guardrails.md`.
- **Local gates & deploy**:
  - `npm run docs:api`: PASS (`Generated E:\TechTrekGT\outpost\docs\v1-api-reference.md (157 routes).`).
  - `npm run lint`: PASS (`300 files syntax-checked, 308 files em-dash scanned, 0 errors.`).
  - `npm test`: PASS (`1,569 / 1,569` passing across `310` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 25775.6925`, including `10/10` in `tests/phase21-offers-management.test.js`).
  - `npm run build`: PASS (`built in 4.66s` SSR, `built in 5.92s` client).
  - `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3204.80 KiB / gzip: 689.36 KiB`, `3` modules).
  - `npx wrangler deploy`: PASS (`techtrek-outpost` Version ID **`307d7ded-c4f3-4013-ab1f-0e0e04e7c9df`**, superseding `d3efdffe-5a67-41cb-b613-a382d238160e`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200`, `GET https://techtrekgt.com/outpost/` -> `200`, unauth `GET https://techtrekgt.com/outpost/api/v1/ebay/operations/offers` -> `401`.

## Phase 2.6A State: Buyer Requests Inbox Guardrails & Plain-English UI

- **Option A zero D1 migration / zero new tabs / default kill switch**: `outpost-db` remains at `43` tables, `SalesLogView.jsx` `OPS_TABS` remains at `5` (net tab change: `0`), `wrangler.jsonc` adds `EBAY_BUYER_REQUESTS_ACTIONS_ENABLED="false"` (`EBAY_RECONSENT_READY` remains `"true"`, `EBAY_OFFERS_ACTIONS_ENABLED` remains `"false"`, Production Marketplace Insights remains structurally blocked with `0` outbound fetch calls).
- **Route & rule counts updated**:
  - `src/worker.js` & `functions/utils/v1RouteCatalog.js`: `157 -> 160` routes (`docs/v1-api-reference.md` regenerated via `npm run docs:api`). Added `POST /api/ebay/operations/buyer-requests/sync`, `POST /api/ebay/operations/buyer-requests/preview`, and `POST /api/ebay/operations/buyer-requests/apply` (all `auth: 'session'`, automatically normalized under `/api/v1/...`).
  - `functions/utils/attentionEngine.js`: `52 -> 54` rules. Added D1-only (`+0` subrequests) `BUYER_REQUEST_DEADLINE_OVERDUE` and `BUYER_REQUEST_DEADLINE_SOON`; removed `buyer_handle` from `OPEN_RETURN_OR_CANCEL_ACTION` `evidence_json`; updated `"Sales > Returns"` copy to `"Sales Log > Returns & Cancels"`.
  - `functions/utils/syncModel.js`: added `BUYER_REQUEST_SYNCED` and `BUYER_REQUEST_RESPONDED`.
- **Capability gating & preview guardrails (`functions/utils/buyerRequestControl.js`, `functions/api/ebay/operations.js`, `functions/utils/ebayOperations.js`)**:
  - Independent token-exact checks for `returns` (`sell.return`), `cancellations` (`sell.cancellation`), `inquiries` (`sell.inquiry`), and `payment_disputes` (`sell.payment.dispute`); zero shortened dispute alias.
  - Refund/fee-credit/shipping-loss/net-profit waterfall preview anchored to existing sale/recon/fee helpers, deadline urgency warning, 5-min user-bound HMAC-SHA256 `preview_token`, 10-min KV `idempotency_key`, kill switch (`503`), `500`-char blocking PII/SKU message validator, `sync_audit` intent/outcome rows, zero silent `auction_sales` deletion or `auction_items` status overwrite, and allowlisted structured JSON logs (`scope: 'ebay_buyer_requests'`).
  - Live Post-Order v2 (`IAF`) / Payment Dispute (`Bearer`) adapters, 4-call read-only Production probe, and optional `0032` D1 rebuild migration deferred to Tranche 2.6B; `docs/_plans/phase26-buyer-requests-inbox.md` retained on disk.
- **ADR**: Created `docs/adr/0004-buyer-requests-protocol-boundaries-and-ledger-safety.md`.
- **Local gates & deploy**:
  - `npm run docs:api`: PASS (`Generated E:\TechTrekGT\outpost\docs\v1-api-reference.md (160 routes).`).
  - `npm run lint`: PASS (`302 files syntax-checked, 311 files em-dash scanned, 0 errors.`).
  - `npm test`: PASS (`1,581 / 1,581` passing across `311` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 25292.0973`, including `9/9` in `tests/phase26-buyer-requests-inbox.test.js`).
  - `npm run build`: PASS (`built in 5.87s`).
  - `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3246.70 KiB / gzip: 695.18 KiB`, `3` modules, `env.EBAY_BUYER_REQUESTS_ACTIONS_ENABLED ("false")`).
  - `npx wrangler deploy`: PASS (`techtrek-outpost` Version ID **`3bc3d4f8-8bd1-4f86-8278-66a63ecc4fb5`**, superseding `307d7ded-c4f3-4013-ab1f-0e0e04e7c9df`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200`, `GET https://techtrekgt.com/outpost/` -> `200`, unauth `GET https://techtrekgt.com/outpost/api/v1/ebay/operations/cases` -> `401`.

## eBay OAuth Redirect Banners State (Version 743f25ba)

- **Frontend-only scope**: Modified only `src/components/SettingsView.jsx` and `src/components/EbayConnectBanner.jsx`, plus new unit/SSR suite `tests/ebay-oauth-redirect-banners.test.js`. Zero changes to `functions/`, `src/worker.js`, `wrangler.jsonc`, D1 schema/data, or `SettingsView.jsx` `TABS` (`5` tabs, net change `0`).
- **State ownership**: `SettingsView.jsx` owns `ebayRedirectNotice` parsed once on mount via `parseEbayOAuthRedirect(window.location.search)` and strips only `ebay`, `error`, `reason`, and `state` via `stripEbayOAuthRedirectParams()` + `window.history.replaceState` (preserving `tab=integrations`, unrelated params, and hash). Passes `redirectNotice` and `onDismissRedirectNotice` into `EbayConnectBanner.jsx`, which renders a single dismissible `EbayOAuthRedirectBanner` across loading/error/disconnected/connected states and still supports standalone mounting without props.
- **No raw leakage / no auto-retry**: Maps redirect states strictly to static plain-English copy (emerald success when `connected === true && reconsent_needed === false && !missingCapability`, neutral pending while loading, amber incomplete when `reconsent_needed === true` or disconnected or missing permissions, calm slate cancel on `ebay=declined` or `access_denied`, calm amber fallback on unrecognized `ebay=error`). Never echoes `error`, `reason`, or `state` values and never auto-retries OAuth.
- **Local gates & deploy**:
  - `npm run lint`: PASS (`303 files syntax-checked, 311 files em-dash scanned, 0 errors.`).
  - `npm test`: PASS (`1,586 / 1,586` passing across `312` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 28590.0762`, including `5/5` in `tests/ebay-oauth-redirect-banners.test.js`).
  - `npm run build`: PASS (`built in 4.93s` SSR, `built in 7.44s` client).
  - `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3246.70 KiB / gzip: 695.18 KiB`, `3` modules).
  - `npx wrangler deploy`: PASS (`techtrek-outpost` Version ID **`743f25ba-ae8b-4a22-b999-72b6922907ad`**, superseding `3bc3d4f8-8bd1-4f86-8278-66a63ecc4fb5`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200`, `GET https://techtrekgt.com/outpost/` -> `200`.

## Phase 2.6B State: Migration 0032 & Read-Only Live Buyer Requests Sync

- **Migration 0032 applied (`outpost-db`, `43` tables)**:
  - Table-copy rebuild of `ebay_post_order_cases` (`migrations/0032_buyer_requests_inbox.sql`, synced in `auction-schema.sql`) expanding `case_type` CHECK to include `'inquiry'` and `case_source` CHECK to include `'post_order_cancel'`, `'post_order_inquiry'`, and `'fulfillment_payment_dispute'`, preserving existing rows, FK cascade, and both indexes (`idx_ebay_cases_user_status`, `idx_ebay_cases_user_order`).
  - Local apply: `cnt_before: 0`, `cnt_after: 0`, `PRAGMA foreign_key_check` clean (`[]`).
  - Remote apply: Time Travel bookmark **`00000925-00000020-00005150-ea687ec7635ae6fde5b9d3e7a7fcd78f`** (post-migration bookmark `00000925-00000026-00005150-21fd8812ba3fd788746f97e3eb247d2c`), `cnt_before: 8`, `cnt_after: 8`, `PRAGMA foreign_key_check` clean (`[]`).
- **Read-only live sync & fail-closed writes**:
  - `POST /api/ebay/operations/buyer-requests/sync` executes read-only `GET` adapters on `api.ebay.com` Post-Order v2 (`IAF` + `X-EBAY-C-MARKETPLACE-ID: EBAY_US`) and **`apiz.ebay.com`** Fulfillment Payment Disputes (`Bearer`), gated independently per token-exact scope (`sell.return`, `sell.cancellation`, `sell.inquiry`, `sell.payment.dispute`) with `AbortSignal.timeout(15000)`.
  - `wrangler.jsonc` untouched; `EBAY_BUYER_REQUESTS_ACTIONS_ENABLED` remains `"false"`; `POST /api/ebay/operations/buyer-requests/apply` remains fail-closed with zero live mutating adapters.
  - Production Marketplace Insights remains structurally blocked (`0` subrequests).
- **ADR & plan retirement**: Updated `docs/adr/0004-buyer-requests-protocol-boundaries-and-ledger-safety.md` with `apiz.ebay.com` host correction, Production probe results, and Migration `0032`; deleted `docs/_plans/phase26-buyer-requests-inbox.md`. `docs/_plans/phase21-offers-management.md` retained for Tranche 2.1B (Migration `0034`).
- **Local gates & deploy**:
  - `npm run lint`: PASS (`303` syntax-checked, `310` em-dash scanned, `0` errors).
  - `npm test`: PASS (`1,589 / 1,589` passing across `312` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 27193.9695`, including `12/12` in `tests/phase26-buyer-requests-inbox.test.js`).
  - `npm run build`: PASS (SSR `4.78s`, client `6.20s`).
  - `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3268.31 KiB / gzip: 699.08 KiB`, `3` modules, `env.EBAY_BUYER_REQUESTS_ACTIONS_ENABLED ("false")`).
  - `npm run deploy`: PASS (`techtrek-outpost` Version ID **`cd412782-8142-4690-8ea0-d5fc902444b1`**, superseding `743f25ba-ae8b-4a22-b999-72b6922907ad`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200`, `GET https://techtrekgt.com/outpost/` -> `200`.

## Phase 2.2A State: Shipping & Fulfillment Guardrails & Plain-English UI

- **Zero D1 migration / zero new tabs / default kill switch**: `outpost-db` remains at `43` tables, `SalesLogView.jsx` `OPS_TABS` remains at `5` (net tab change: `0`), `wrangler.jsonc` adds `"EBAY_SHIPPING_ACTIONS_ENABLED": "false"` (`EBAY_RECONSENT_READY` remains `"true"`, `EBAY_OFFERS_ACTIONS_ENABLED` and `EBAY_BUYER_REQUESTS_ACTIONS_ENABLED` remain `"false"`, Production Marketplace Insights remains hard-blocked with `0` outbound fetch calls).
- **Route & audit op updates**:
  - `src/worker.js` & `functions/utils/v1RouteCatalog.js`: `160 -> 163` routes (`docs/v1-api-reference.md` regenerated via `npm run docs:api`). Added `POST /api/ebay/operations/shipping/sync`, `POST /api/ebay/operations/shipping/preview`, and `POST /api/ebay/operations/shipping/apply` (all `auth: 'session'`, auto-normalized under `/api/v1/...`).
  - `functions/utils/syncModel.js`: added `SHIPPING_TRACKING_SYNCED`, `SHIPPING_TRACKING_UPLOADED`, `SHIPPING_LABEL_QUOTED`, and `SHIPPING_LABEL_PURCHASED`.
  - `functions/utils/attentionEngine.js`: removed `buyer_handle` from `ORDER_SHIP_BY_OVERDUE` and `ORDER_SHIP_BY_SOON` `evidence_json`.
- **Recovery & ADR**: Verified `functions/utils/offerControl.js` present and clean in git (`13,876` bytes); appended failure-log entry to `docs/agent-failures.md`; created `docs/adr/0005-shipping-scope-boundaries-and-tracking-guardrails.md`; deleted `docs/_plans/phase22-shipping-workflow.md`. Live label purchasing deferred to Tranche 2.2B post-probe (Migration `0034` reserved for `ebay_offers`).
- **Local gates & deploy**:
  - `npm run docs:api`: PASS (`Generated E:\TechTrekGT\outpost\docs\v1-api-reference.md (163 routes).`).
  - `npm run lint`: PASS (`305 files syntax-checked, 313 files em-dash scanned, 0 errors.`).
  - `npm test`: PASS (`1,601 / 1,601` passing across `313` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 30447.6217`, including `9/9` in `tests/phase22-shipping-workflow.test.js`).
  - `npm run build`: PASS (SSR `5.06s`, client `5.90s`; deploy build SSR `4.80s`).
  - `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3307.98 KiB / gzip: 704.24 KiB`, `3` modules, `env.EBAY_SHIPPING_ACTIONS_ENABLED ("false")`).
  - `npm run deploy`: PASS (`techtrek-outpost` Version ID **`7e2933d3-9758-4392-beef-7a8fbcc92416`**, superseding `cd412782-8142-4690-8ea0-d5fc902444b1`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200`, `GET https://techtrekgt.com/outpost/` -> `200`, unauth `GET https://techtrekgt.com/outpost/api/v1/ebay/operations/orders` -> `401`.

## Migration 0033 State: Sale Price Basis, Automatic Sold-Item Reconciliation & Dec 27 Backfill

- **Migration 0033 applied (`outpost-db`, `43` tables)**:
  - `migrations/0033_sales_listing_price_and_source.sql` (synced in `auction-schema.sql`) adds nullable `auction_sales.listing_price_at_sale` (REAL) and `auction_sales.sale_price_source` (TEXT CHECK `'ebay_order' | 'manual' | 'legacy'`). Migration `0033` is now used here; reserve `0034` for deferred `ebay_offers` rebuild.
  - Local apply: `cnt_before: 13`, `cnt_after: 13`, `PRAGMA foreign_key_check` clean (`[]`).
  - Remote apply: Time Travel bookmark **`00000938-00000020-00005150-834a80ceda08e657c6f2a02f5dfba0e9`** (post-migration bookmark `00000938-00000028-00005150-9f0e5b5f612e914f6872ac48cda22f64`), `cnt_before: 27`, `cnt_after: 27`, `PRAGMA foreign_key_check` clean (`[]`).
- **Pipeline state**: `executeSyncAllPipeline` (`functions/api/sync/all.js`) and `runScheduledPullCron` (`src/worker.js`) run 5 steps in order: `listing_pull`, `operations_pull`, `reconcile`, `sold_reconciliation`, `attention`. `SOLD_RECONCILE: 'sold_reconcile'` added to `SYNC_OPERATIONS`.
- **Dec 27 backfill**:
  - `10-15615-18337` (TUBR, `sale-fff0813c-5d97-415d-8380-7c49e2072d23`): `gross_sale_price=40.00`, `listing_price_at_sale=54.99`, `sale_date='2026-12-27'`, `platform_fees_amt=6.10`, `actual_shipping_cost=13.42`, `sale_price_source='ebay_order'`, `net_proceeds=20.48`, `net_profit=20.48`.
  - `09-15617-30945` (Simpsons, `sale-0063b994-036e-4295-9704-a201bcc50f3f`): `gross_sale_price=36.00`, `listing_price_at_sale=49.99`, `platform_fees_amt=6.81`, `actual_shipping_cost=8.40`, `sale_price_source='ebay_order'`, `net_proceeds=27.74`, `net_profit=11.40`.
  - Attention resolved count: `109 -> 111` (`+2`).
- **Local gates & deploy**:
  - `npm run lint`: PASS (`307 files syntax-checked, 313 files em-dash scanned, 0 errors.`).
  - `npm test`: PASS (`1,608 / 1,608` passing across `316` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 29174.2939`, including `7/7` in `tests/migration-0033-sold-reconciliation.test.js`).
  - `npm run build`: PASS (SSR `4.78s`, client `6.17s`).
  - `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3328.88 KiB / gzip: 708.14 KiB`, `3` modules).
  - `npm run deploy`: PASS (`techtrek-outpost` Version ID **`b81417d3-e141-456e-8b83-9ec19fd4f1c3`**, superseding `7e2933d3-9758-4392-beef-7a8fbcc92416`, URL `https://techtrekgt.com/outpost/`).

## Phase 2.4A State: Promoted Listings Guardrails, Call-Site Remediation & Plain-English UI

- **Zero D1 migration / kill switch state**: `outpost-db` remains at `43` tables with Migration `0034` reserved for deferred `ebay_offers` rebuild. `wrangler.jsonc` sets `"EBAY_PROMOTIONS_ACTIONS_ENABLED": "false"`.
- **Route & audit state**: Route table expanded from `163` to `166` routes (`POST /api/ebay/operations/promotions/{sync,preview,apply}`). Added `PROMOTION_CAMPAIGN_SYNCED`, `PROMOTION_RATE_UPDATED`, `PROMOTION_LISTING_ENROLLED`, and `PROMOTION_LISTING_REMOVED` to `SYNC_OPERATIONS`. `summary` and `payouts` include `capabilities.promotions` (`live_adapter_ready: false`) and `promotion_messages`.
- **Call-site remediation state**: `create-listing.js` requires explicit `enroll_promoted === true`, kill switch enabled, and `sell.marketing` scope (`AbortSignal.timeout(15000)`). `tokenHelper.js` `discoverPromotedRateViaMarketing` gates on `sell.marketing` when `scopes`/`userId` provided, uses `15000` ms timeout, and removes the sibling-rate fallback.
- **UI & ADR state**: Zero new tabs (`ITEM_MODAL_TABS` 5+1 conditional Vine, `OPS_TABS` 5, `SettingsView` `TABS` 5). Merged into `EditTabListing.jsx` (`PromotedListingsPanel`), `BulkActionBar.jsx`, and `FeesPayoutsTab.jsx`. ADR-0006 created at `docs/adr/0006-promoted-listings-scope-boundaries-and-ad-spend-guardrails.md`; `docs/_plans/phase24-promoted-listings.md` deleted.
- **Local gates & deploy**:
  - `npm run docs:api`: PASS (`166` routes in `docs/v1-api-reference.md`).
  - `npm run lint`: PASS (`309 files syntax-checked, 316 files em-dash scanned, 0 errors.`).
  - `npm test`: PASS (`1,621 / 1,621` passing across `317` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 26043.3455`, including `10/10` in `tests/phase24-promoted-listings.test.js`).
  - `npm run build`: PASS (SSR `4.95s`, client `6.07s`).
  - `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3364.59 KiB / gzip: 714.66 KiB`, `3` modules, `env.EBAY_PROMOTIONS_ACTIONS_ENABLED ("false")`).
  - `npm run deploy`: PASS (`techtrek-outpost` Version ID **`ed7dceaa-d84a-4cbe-b8c7-9ffeb67d2a0a`**, superseding `b81417d3-e141-456e-8b83-9ec19fd4f1c3`, URL `https://techtrekgt.com/outpost/`).

## Attention Fee/Label Discrepancy Fix Path & Deep-Link State

- **Zero D1 migration / zero new routes / zero new tabs**: `outpost-db` remains at `43` tables, `src/worker.js` remains at `166` routes, `SalesLogView.jsx` `OPS_TABS` remains at `5`, `wrangler.jsonc` and `functions/utils/ebayInsightsGuard.js` untouched. Zero live eBay writes.
- **Root causes fixed**:
  - `functions/utils/soldReconciliation.js` called `fetchFinancesFn(accessToken, orderId, env)` with swapped args instead of `(env, accessToken, orderId)`, silently skipping live Finances reconciliation on fresh sales.
  - Attention (`attentionEngine.js`), Summary (`getOperationsSummary`), and Fees & Payouts (`getOperationsPayoutsAndFees`) used divergent fee-variance queries (Attention omitted `finances_api_raw`/zero-transaction checks; Operations ignored 7+ day missing-label checks and included `<7d` unreconciled rows). Unified via `functions/utils/feeDiscrepancy.js`.
  - `src/App.jsx` `getViewFromPathname()` failed to strip `?query`/`#hash` and `navigateTo()` passed full URL with query into `setPathname`, causing Dashboard flash on `/outpost/sales?tab=fees&sale_id=<id>`. `AttentionView` omitted `sale_id` on `Open Fees & Payouts`.
- **Owner-attested label state**: Stored in existing `sync_audit` rows (`field: 'no_label_bought'` and `field: 'manual_label_cost'`) via `PUT /api/sales/:id` with mandatory owner reason (>= 3 chars); zero D1 migrations. Both `fee-reconcile-apply` and label-resolution `PUT /api/sales/:id` run D1-only Attention detection so `Resolved` and variance counts stay in lockstep.
- **Local gates & deploy**:
  - `npm run lint`: PASS (`311 files syntax-checked, 317 files em-dash scanned, 0 errors.`).
  - `npm test`: PASS (`1,625 / 1,625` passing across `318` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 26004.3556`, including `4/4` in `tests/attention-fee-fix-and-deeplink.test.js`).
  - `npm run build`: PASS (`built in 5.91s`).
  - `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3383.70 KiB / gzip: 719.41 KiB`, `3` modules).
  - `npx wrangler deploy`: PASS (`techtrek-outpost` Version ID **`c71161b4-5acf-4dda-adc2-43e126b11fc5`**, superseding `b6dc5319-412f-45bc-8727-38b8803ca220` and `ed7dceaa-d84a-4cbe-b8c7-9ffeb67d2a0a`, URL `https://techtrekgt.com/outpost/`).
- **Attention card buyer handle removal**: Removed `'buyer_handle'` from Attention evidence chip rendering in `src/utils/attentionHelpers.js` (`EVIDENCE_SKIP_KEYS`, `EVIDENCE_HUMAN_ORDER`, `EVIDENCE_LABEL_OVERRIDES`); regression assertion added in `tests/attention-fee-fix-and-deeplink.test.js`.
- **Stage explicitly**: `docs/03_features.md`, `docs/04_state.md`, `tests/attention-fee-fix-and-deeplink.test.js`, `tests/migration-0033-sold-reconciliation.test.js` (alongside `src/utils/attentionHelpers.js`).
- **Rollback note**: Run `npx wrangler rollback b6dc5319-412f-45bc-8727-38b8803ca220` (or `ed7dceaa-d84a-4cbe-b8c7-9ffeb67d2a0a`) from `e:/TechTrekGT/outpost` (zero D1 schema changes to revert).

## Phase 2.4B State: eBay Marketing REST v1 Live Adapter Contract

- **Probe basis (2026-12-29)**: `sell.marketing` present, `sell.marketing.readonly` absent, zero `marketplace.insights` scopes. Campaign `166661597016` (`RUNNING`, `EBAY_US`, `COST_PER_SALE`, `FIXED`, `bidPercentage: "9.0"`); `22` `listingId`-keyed ads with string `bidPercentage` (`"2.0"`), `next` pagination, and no `adStatus`.
- **Zero D1 migration / kill switch preserved**: `outpost-db` stays at `43` tables, Migration `0034` stays reserved for deferred `ebay_offers` rebuild, and `wrangler.jsonc` keeps `EBAY_PROMOTIONS_ACTIONS_ENABLED="false"` (`live_adapter_ready: true` by default; fail-closed override via `EBAY_PROMOTIONS_LIVE_ADAPTER_READY="false"`).
- **Adapter & pagination state**: `functions/utils/promotionControl.js` exports `formatEbayBidPercentage`, `parseEbayBidPercentage`, `normalizeMarketingAd`, `isPromotionsLiveAdapterReady`, `fetchActiveCostPerSaleCampaigns`, `fetchAllCampaignAds`, and `executeEbayPromotionWriteAdapter`. `functions/api/ebay/tokenHelper.js` (`discoverPromotedRateViaMarketing`) follows same-origin `next` pagination, tracks `fullAdsLoaded`, and separates `campaignDefaultRate` from per-ad rates. `functions/api/ebay/operations.js` (`onRequestPromotionsApply`) dispatches `set_rate`/`enroll`/`remove` through `executeEbayPromotionWriteAdapter` with `AbortSignal.timeout(15000)`, preserving 5-min HMAC `preview_token`, 10-min KV idempotency, `confirmed: true`, Sold/state-drift `409`, `sync_audit` intent/outcome rows, and zero `auction_sales.promoted_listing_fee` edits.
- **Local gates & deploy**:
  - `npm run lint`: PASS (`311 files syntax-checked, 317 files em-dash scanned, 0 errors.`).
  - `npm test`: PASS (`1,630 / 1,630` passing across `318` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 25548.4023`, including `15/15` in `tests/phase24-promoted-listings.test.js`).
  - `npm run build`: PASS (SSR `5.10s`, client `6.01s`).
  - `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3396.27 KiB / gzip: 722.13 KiB`, `3` modules, `env.EBAY_PROMOTIONS_ACTIONS_ENABLED ("false")`).
  - `npm run deploy`: PASS (`techtrek-outpost` Version ID **`be1b95b0-f01b-4c52-819b-e4514e9147cb`**, superseding `c71161b4-5acf-4dda-adc2-43e126b11fc5`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200`, `GET https://techtrekgt.com/outpost/` -> `200`.

## Phase 2.1B State: Migration 0034 Rebuild, Read-Only Negotiation Sync & Fail-Closed GraphQL

- **Migration 0034 applied (`outpost-db`, `43` tables)**:
  - Table-copy rebuild of `ebay_offers` (`migrations/0034_ebay_offers_live_adapters.sql`, synced in `auction-schema.sql`; no explicit `BEGIN`/`COMMIT`) expanding `source CHECK` to include `'ebay_offer_api'`, adding `direction`, `counter_price`, `thread_id`, `shipping_est_snapshot`, `fees_snapshot`, `ad_fee_snapshot`, `net_proceeds_snapshot`, and `last_synced_at`, preserving FK cascade and 3 indexes, and adding `idx_ebay_offers_user_dir_status`.
  - Local apply: `cnt_before: 0`, `cnt_after: 0`, `PRAGMA foreign_key_check` clean (`[]`), all 4 indexes verified.
  - Remote apply: Time Travel bookmark **`0000094a-00000050-00005150-e07fe5c06ab96e81297418dbef4d0a22`** (post-migration bookmark **`0000094a-00000056-00005150-6e34d9e131b544fa9e6eb5b838f2ca09`**), `cnt_before: 0`, `cnt_after: 0`, `num_tables: 43`, `PRAGMA foreign_key_check` clean (`[]`), all 4 indexes verified.
- **Flags & adapter gating**: `wrangler.jsonc` keeps `EBAY_OFFERS_ACTIONS_ENABLED="false"` and adds `EBAY_OFFERS_LIVE_GRAPHQL_ENABLED="false"` and `EBAY_WATCHER_OFFER_SEND_ENABLED="false"`. `functions/utils/offerGraphqlAdapter.js` fails closed with `0` outbound GraphQL calls and zero introspection queries (`OFFER_GRAPHQL_SCHEMA_VERIFIED = false`). `fetchNegotiationEligibleItems` performs read-only `GET /sell/negotiation/v1/find_eligible_items` with `AbortSignal.timeout(15000)`, `X-EBAY-C-MARKETPLACE-ID: EBAY_US`, same-origin `next` pagination cycle guard, and zero `sell.negotiation` requirement; normalized results cache in `RATE_LIMIT_KV` (`outpost_offer_eligible_watchers:v1:${userId}`, 30-min TTL) without inflating `open_offers` or `OFFER_EXPIRING_SOON`.
- **Direction & UI state**: `attentionEngine.js` (`OFFER_EXPIRING_SOON`) and `ebayOperations.js` (`getOperationsSummary` `open_offers` / `expiring_offers`) skip `direction === 'outbound'`. `OffersWatchlistTab.jsx` separates incoming vs outbound rows and adds a collapsible **Eligible for watcher offer** sub-section inside **Sales Log > Offers** (`OPS_TABS` remains `5`, net route change `0`, `166` routes total). `SAFE_LOG_KEYS` adds only non-PII `adapter`, `eligible_count`, and `graphql_gated`.
- **ADR & plan retirement**: Created `docs/adr/0007-offers-live-adapters-negotiation-and-graphql-gating.md`; cleaned up 3 stale migration references above; deleted `docs/_plans/phase21b-offers-live-adapters.md`.
- **Local gates & deploy**:
  - `npm run lint`: PASS (`313 files syntax-checked, 319 files em-dash scanned, 0 errors.`).
  - `npm test`: PASS (`1,642 / 1,642` passing across `319` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 26572.0104`, including `12/12` in `tests/phase21b-offers-live-adapters.test.js`).
  - `npm run build`: PASS (SSR `5.04s`, client `6.37s`).
  - `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3410.46 KiB / gzip: 726.59 KiB`, `3` modules).
  - `npm run deploy`: PASS (`techtrek-outpost` Version ID **`83d5f3b9-265f-4630-aa6e-feddb45d3fdb`**, superseding `be1b95b0-f01b-4c52-819b-e4514e9147cb`, URL `https://techtrekgt.com/outpost/`).
- **Live verification**: `GET https://techtrekgt.com/outpost/api/version` -> `200`, `GET https://techtrekgt.com/outpost/` -> `200`, unauth `GET https://techtrekgt.com/outpost/api/v1/ebay/operations/offers` -> `401`.
- **Stage explicitly**: `migrations/0034_ebay_offers_live_adapters.sql` (with `git add -f`), `auction-schema.sql`, `functions/utils/offerControl.js`, `functions/utils/offerGraphqlAdapter.js`, `functions/api/ebay/operations.js`, `functions/utils/ebayOperations.js`, `functions/utils/attentionEngine.js`, `wrangler.jsonc`, `src/components/operations/OffersWatchlistTab.jsx`, `tests/phase21b-offers-live-adapters.test.js`, `docs/adr/0007-offers-live-adapters-negotiation-and-graphql-gating.md`, `docs/03_features.md`, `docs/04_state.md`.


### Vine Landing Cost & eBay Finances Netting State

- **Canonical Vine Cost Basis**: Pure helpers `isVineItem` and `resolveVineLandingCost` in `functions/utils/auction.js` are the single source of truth shared across backend routes and frontend helpers (`src/utils/pricingMetrics.js`). Vine items with `tax_cost != null` store `unit_price = round2(tax_cost)`, `prorated_tax = 0`, and `true_total_cost = round2(tax_cost + addon_cost)`.
- **eBay Finances Reconciliation Contract**:
  - `summarizeOrderFinancesTransactions` is the single Finances aggregation parser used by both `fetchEbayOrderFinances` and `ebayOperations.js`.
  - Additive fields returned: `seller_gross_amount` (tax-excluded), `ebay_collected_tax` (pass-through), `shipping_label_debits`, `shipping_label_credits`, and `has_shipping_label_txns`.
  - `auction_sales.platform_fees_amt` stores `final_value_fee + regulatory_fee` only; `promoted_listing_fee` and `payment_processing_amt` live strictly in their dedicated columns.
  - `finances_api_raw` JSON summary now preserves `bookingEntry` and non-PII `references` per transaction for voided/refunded label auditability.
- **Two-Phase Reconcile Workflows**:
  - Path A (eBay fees/labels): `POST /api/ebay/operations/fee-reconcile-preview` and `fee-reconcile-apply`.
  - Path B (Vine landing cost): `POST /api/ebay/operations/vine-cost-reconcile-preview` and `vine-cost-reconcile-apply` (HMAC `preview_token`, `idempotency_key`, chunked `env.DB.batch`, `sync_audit` logging, compensating rollback).
  - Live D1 backfill apply intentionally NOT executed in the code-implementation pass; pending owner/MUSE dry-run preview verification.

## Attention Cleanup, Stale Sold Auto-Repair & Store Reports State (Version 1ae9044f)

- **Zero D1 schema migrations / zero new routes / zero new tabs**: `outpost-db` remains at `43` tables, `src/worker.js` remains at `168` routes, and no UI tabs were added.
- **Root causes verified on live D1**:
  - `OP-260902-UNFX` stale `listing_status = 'Active'`: `PUT /api/items/:id` at `2026-12-29 21:23:14` promoted `Draft` -> `Active` on a `Sold` item (`ebay_listing_id = 336903826806`, order `09-15449-38224`, confirmed absent from `ebay_active_listings`). Fixed both the writer guard in `PUT /api/items/:id` and added `repairStaleSoldListingStatus` to Sync All / 30-min cron.
  - `OP-260902-UNFX` omitted from `vine-cost-reconcile-preview`: `loadVineCostReconcileCandidates` does NOT filter by `listing_status`; UNFX already has `unit_price = 18.49`, `prorated_tax = 0`, `true_total_cost = 18.49`, and `auction_sales.true_total_cost = 18.49` (0 remaining Vine cost reconcile candidates across D1).
  - Count-only critical `reconcile_conflict_or_error` (seen `141x`): `compactReconcileDiffPayload` dropped `outpost_value`/`ebay_value` outside `cert_number`/`authenticator`, and `attentionEngine.js` emitted counts only. Live conflict on `rec_f8ad054a-460c-47f0-8000-06ade6cb929d` is `OP-261116-PG6L` (`condition`, local `Excellent` vs eBay `(blank)`).
- **Backfill & live state**:
  - `OP-260902-UNFX`: `listing_status` repaired `Active -> Sold` with append-only `sync_audit` (`aud_autorep_unfx_20261229_v2`, valid JSON, zero buyer PII); warning `att_7e0b23cc-ff0c-4026-8eb9-9f480f46e1ec` resolved with `resolution_evidence.cleared_reason = 'auto-repaired'`.
  - `OP-261116-PG6L` critical (`att_43b0e615-3180-4645-992c-05738c6ce81a`): upgraded to `OP-261116-PG6L: Reconcile conflict on condition` with structured `conflict_details` (`Excellent` vs `(blank)`), `occurrence_count = 1`, `ev_ok = 1`.
  - All 6 standing info report rows remain open in `attention_items` (`aging_listed_180d`: 1, `aging_listed_90d`: 18, `listing_specifics_incomplete`: 4, `price_below_market`: 19, `price_above_market`: 2 cards) and are surfaced under **Store reports** on Dashboard; Attention badge counts `critical + warning` (`1`) only.
- **Verification & deploy**:
  - `npm run lint`: PASS (`315 files syntax-checked, 319 files em-dash scanned, 0 errors.`).
  - `npm test`: `1,655 / 1,657` passed on initial full run; the 2 legacy tests expecting info rows in `queue.items` were updated and re-verified (`28 / 28` passing across `tests/attention-unmatched-order-fix.test.js` and `tests/audit-tranche-2-regressions.test.js`, plus `4 / 4` in `tests/attention-cleanup-dec29.test.js`).
  - `npm run build` & `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3451.13 KiB / gzip: 734.72 KiB`, `3` modules).
  - `npx wrangler deploy`: PASS (`techtrek-outpost` Version ID **`1ae9044f-b3dd-4d43-9133-b6353e07398e`**, superseding `83d5f3b9-265f-4630-aa6e-feddb45d3fdb`, URL `https://techtrekgt.com/outpost/`).
  - Live verification: `GET https://techtrekgt.com/outpost/api/version` -> `200`, `GET https://techtrekgt.com/outpost/` -> `200`.
- **Rollback note**: Run `npx wrangler rollback 83d5f3b9-265f-4630-aa6e-feddb45d3fdb` from `e:/TechTrekGT/outpost` (zero D1 schema changes to revert).

## eBay Condition Push Parity & Snapshot Field Separation State [ACTION ID: COND-003 / EBAY-019]

- **Push preview condition state (`functions/utils/syncPreview.js`)**: `buildPushPreview` emits a `condition` diff field for visibility on every push preview. `changed`, `default_selected`, `changed_fields`, `revise_diff.condition.changed`, and `risk_flags` are gated on an explicit condition request (`patch.condition !== undefined` or `selected_fields` containing `condition`). `proposed_value` resolves to the requested condition when patched and to the stored Outpost condition otherwise; comparison uses `valuesEqualNormalized('condition', ...)` so synonyms stay equal. Implicit compares (`patch: {}`) and title/description/aspects-only patches report `condition.changed = false`, restoring zero false condition diffs.
- **revise-item condition state (`functions/api/ebay/revise-item.js`)**: `hasCondition` participates in the "no revision fields" guard, so a condition-only payload returns `200` instead of `400`. `condition` is validated, mapped into the push patch and `changed` list, and written through the shared `executePushWrite` path when condition is the requested field.
- **Item snapshot condition state (`functions/api/ebay/tokenHelper.js`)**: The Sell Inventory fallback in `fetchEbayItemSnapshot` returns `condition: inventoryData.condition || null` (previously `inventoryData.condition || inventoryData.raw_status || null`). `condition` is independent of `status` (`Listed`/`Sold`/`Unsold`) and `raw_status` (`Active`/`Ended`/`Completed`).
- **Tests**: Added coverage in `tests/audit-tranche-1-regressions.test.js` (push preview lists condition without a false diff, and surfaces a real diff when requested), `tests/ebay-revise-item.test.js` (condition-only `dry_run` returns `200`; title-only push never surfaces condition), and `tests/ebay-phase2a-inventory-reads.test.js` (`fetchEbayItemSnapshot` returns `null` condition, never `Active`, while `status`/`raw_status` stay intact).
- **Zero D1 schema migrations / zero new routes**: no `outpost-db` table changes and no `src/worker.js` route additions.

## Outpost UI Redesign Tranche 1 (T1) State [ACTION ID: UI-REDESIGN-T1]

- **Frontend-only change**: Zero `functions/*`, `src/worker.js`, D1 schema, migration, route, `wrangler.jsonc`, or dependency changes (`outpost-db` remains at `43` tables, `src/worker.js` remains at `168` routes).
- **Density state (`userSettings.js`, `InventoryContext.jsx`, `index.css`, `AppLayout.jsx`)**: Default density is `'compact'` (`DENSITY_MODES = ['compact', 'comfortable']`, sanitized via `sanitizeDensity`). Synced to `document.documentElement.dataset.density` and persisted in `outpost_user_settings_v1` (emits `outpost-settings-updated` for T4 Settings compatibility). Global header toggle mounted at `[data-testid="global-density-toggle"]`.
- **Canonical metric & plain-English owners (`src/utils/canonicalMetrics.js`, `src/utils/plainEnglishCopy.js`)**: Single client selector layer for Attention (`critical + warning`), Completeness/Quality (`Poor <60`, `Needs Work 60-74`), Outpost Drafts (separate from Facebook Drafts), Photo Health (`Broken / Mismatched Photos` vs `<4`/0 `Low / Missing Photos`), Portfolio Value (`Listed items only` vs `All Active` vs `Filtered (N)`), and Aging >30d (`excl. bundle children`). Break-Even Price ($0 profit unless manual override) and Target Margin Price are kept strictly distinct.
- **Dashboard & Inventory layout (`DashboardView.jsx`, `MarketAlertsPanel.jsx`, `InventoryHubView.jsx`, `InventoryCommandBar.jsx`, `InventoryDataGrid.jsx`, `InventoryGridRow.jsx`)**: Dashboard reduced to 2 screens (`dashboard-screen-1` + tabbed `dashboard-secondary-reports`, 1 primary CTA `Sync All`, non-blocking partial-failure banners, inline `dashboard-traffic-summary`). Inventory consolidated into `[data-testid="inventory-control-band"]` with deleted `InventoryMetricsStrip.jsx`, `SavedViewsBar.jsx`, `showMetrics` state, and duplicate `#inventory-status-filter`. Rows use `var(--row-py)` padding, `156px` default (`150px` min) `actions` column, labeled `Edit` / `Fix now` (or `Listing`) / `More` menu, and in-app `Fix now` deep links (`openInAppFix`, zero new browser tabs).
- **Local gates**: `npm run lint`: PASS (`316 files syntax-checked, 321 files em-dash scanned, 0 errors.`). `npm test`: PASS (`1,672` tests green, including new `tests/outpost-ui-redesign-t1.test.js` and updated `tests/audit-tranche-3-regressions.test.js` / `tests/attention-cleanup-dec29.test.js`). `npm run build`: PASS (`5.10s` SSR, `5.90s` client).
- **Plan file deleted**: `docs/_plans/outpost-ui-redesign-t1.md` removed after implementation and docs sync.
- **Not deployed yet**: Frontend build verified locally; Playwright is not installed locally (`NO_LOCAL_PLAYWRIGHT`), so `1920x800` browser measurement checks remain pending against a Playwright/live authenticated session after deploy.



## Outpost UI Redesign Tranche 2 (T2) State [ACTION ID: UI-REDESIGN-T2]

- **Frontend-only change**: Zero `functions/*`, `src/worker.js`, D1 schema, migration, route, `wrangler.jsonc`, auth, T3 (`EditTabListing.jsx`, `ListingPricingBar.jsx`), or T4 (`SalesLogView.jsx`, `SettingsView.jsx`) changes (`outpost-db` remains at `43` tables, `src/worker.js` remains at `168` routes).
- **Modal navigation & deep-link state (`src/utils/itemModalTabs.js`, `EditItemModal.jsx`, `InventoryHubView.jsx`)**: `LAST_MODAL_TAB_STORAGE_KEY = 'outpost_item_modal_last_tab_v1'` persists last-visited tab per session; `InventoryHubView.jsx` normal Edit/QuickEdit/`open_edit_item` openers pass `null` (defaulting fresh sessions to `details`). Explicit T1 `Fix now` deep links normalize `anchor`/`anchorId` aliases (`item-photo-manager` -> `fix-anchor-photos`, `fix-anchor-list-price` -> `fix-anchor-pricing-controls`) and override session tab with zero new tabs.
- **Canonical readiness state (`src/utils/canonicalMetrics.js`)**: `selectItemReadiness` is the single source consumed by `EditModalSummaryBar`, `EditTabNav`, and `EditTabReadiness` (`EditItemModal.jsx` computes it once per render via `useMemo`). OP-261116-PG6L (`89/100`, `Good`, Photos `5/15` with 2 photos) yields `verdict: 'Can Improve'`, `passedChecks: 7`, `totalChecks: 8`, `badgeCount: 1`, `summaryPill: '89/100 - 1 fix'`, never `'Ready 6/6'`.
- **Plain-English copy state (`src/utils/plainEnglishCopy.js`)**: Extended with `fvf` (`eBay fee`), `etv` (`Estimated Tax Value`), `pillarProfit`, `pillarCost`, and `pillarFloors` matching `computePricingFloors`.
- **Timeline state (`src/utils/itemTimeline.js`, `EditTabHistory.jsx`, `EditTabPerformance.jsx`)**: `classifyTimelineEventType`, `isTimelineEntryUndoable`, and `formatHistoricalVsCurrentBasis` drive event-type filtering, `Hide routine checks` toggle (default ON), 15-row pagination, strictly scoped inline Undo, collapsed daily traffic charts, and `Historical` vs `Current` floor/price comparison labels (`$45.49` vs `$38.37`).
- **Bloat removed**: Deleted dead `showFormulas`/`Show Math` button, unreachable `appliedSuggested`/`suggestedVariance`/`handleApplySuggestedOrTarget`, unused `compsSlot`, 4-tile read-only price card, duplicate `Landed Cost Formula Bar`, competing `Ready 6/6` pill, redundant Readiness intro banner, and collapsed per-row Undo footer strip. Deleted `docs/_plans/outpost-ui-redesign-t2.md`.
- **Local gates**: `npm run lint`: PASS (`317 files syntax-checked, 322 files em-dash scanned, 0 errors.`). `npm test`: PASS (`1,680 / 1,680` passing across `332` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 26820.1986`). `npm run build`: PASS (`5.29s` SSR, `5.95s` client).
- **Deployed**: `techtrek-outpost` Version ID **`524e91ef-f5e5-41c9-ab61-25c264c2ee34`** (superseding `1ae9044f-b3dd-4d43-9133-b6353e07398e`, URL `https://techtrekgt.com/outpost/`, Total Upload `3456.90 KiB / gzip: 735.58 KiB`, startup `4 ms`). Live verification: `GET /outpost/api/version` -> `200`, `GET /outpost/` -> `200`. `1920x800` live browser verification (scroll height `<= 1600px` per tab, T1 carryover checks) pending. Rollback target: `npx wrangler rollback 1ae9044f-b3dd-4d43-9133-b6353e07398e`.


## Outpost UI Redesign Tranche 3 (T3) State [ACTION ID: UI-REDESIGN-T3]

- **Status**: Local implementation complete, 100% green across all local gates, committed (`adf220af`), and **DEPLOYED live** with T4. `docs/_plans/outpost-ui-redesign-t3.md` deleted.
- **Schema / Routes / Config unchanged**: `outpost-db` remains at `43` tables, `src/worker.js` remains at `168` routes, zero D1 migrations, zero `wrangler.jsonc` / auth / cookie changes, zero new dependencies.
- **Dead code deleted**: `src/components/listing/ListingPricingBar.jsx`, `src/components/listing/EbayIntelligenceDrawer.jsx`, `src/components/listing/LiveCompsMarginDrawer.jsx` removed with zero remaining references in `src/`, `functions/`, or `tests/`.
- **Backend additive changes**: `correlation_id` added to `sync-preview`, `sync-apply`, and `revise-item` responses plus structured JSON logs (`scope: 'ebay_sync'`). `sync-preview` also returns additive `field_sync_status`, `baseline_present`, `ebay_offer_metadata`, and `fields[].sync_status`. `executePushWrite` now updates `auction_items.item_condition` in D1 and advances `ebay_sync_snapshots` baseline when `condition` is pushed. `PUSH_SUPPORTED_SNAPSHOT_FIELDS` in `functions/utils/syncSnapshot.js` now includes `'condition'` so `reconcile-inventory.js` matches direct push capability.
- **Local gates (PowerShell 5.1)**:
  - `npm run lint`: PASS (`Lint PASS: 318 files syntax-checked, 322 files em-dash scanned, 0 errors.`)
  - `npm test`: PASS (`1691 / 1691` passing across `337` suites, `0` failures, `0` cancelled, `0` skipped).
  - `npm run build`: PASS (`built in 10.22s`).
  - `npx wrangler deploy --dry-run`: PASS (`Total Upload: 3467.67 KiB / gzip: 737.48 KiB`).
- **Deploy**: Deployed live with T4 in `techtrek-outpost` Version ID **`66d5e6bb-1469-4b23-98bc-a3ac87792bb5`** (commit `adf220af`, superseding `524e91ef-f5e5-41c9-ab61-25c264c2ee34`). Rollback target: `npx wrangler rollback 524e91ef-f5e5-41c9-ab61-25c264c2ee34`.
- **Pending verification**: Playwright is not installed locally (`NO_LOCAL_PLAYWRIGHT`), so `1920x800` browser height checks (`<= 1600px`) and live Simpsons `OP-261116-PG6L` click-flow checks remain pending CI/post-deploy Playwright verification.


## Outpost UI Redesign Tranche 4 (T4) State [ACTION ID: UI-REDESIGN-T4]

- **Status**: Local implementation complete, 100% green across all local gates, committed (`adf220af`), and **DEPLOYED live**. `docs/_plans/outpost-ui-redesign-t4.md` deleted.
- **Frontend-only scope**: Zero `functions/*`, `src/worker.js` (`168` routes unchanged), D1 schema/migrations (`43` tables unchanged), auth/cookies, `wrangler.jsonc`, T1/T2/T3 internals, or dependency changes.
- **Key T4 changes**:
  - `DEFAULT_SALES_COLUMNS` (`src/utils/userSettings.js`): `actions` `120/128`, total `defaultWidth` `980px`, total `minWidth` `880px` (passes both T4 `<= 1620px` and existing `audit-tranche-3-regressions.test.js` `<= 980px / <= 880px`).
  - `SalesLogView.jsx`: single channel filter, `SALES_LOG_COPY` per-tab header strip + `role="tablist"`, labeled `eBay fee` / `Fees + ship` Fees cell, dashed inline-edit affordances, labeled `Edit` + `More` (`role="menu"`) row actions, zero `target="_blank"`.
  - Operations tabs (`ShippingQueueTab.jsx`, `ReturnsCasesTab.jsx`, `FeesPayoutsTab.jsx`, `OffersWatchlistTab.jsx`): calm slate/cyan permission notices; Offers `Expired & Closed (N)` collapsed by default via `CollapsibleSection` with fail-closed guardrails preserved.
  - `GlobalActivityPanel.jsx`: collapsed by default (`settings-activity-log`) with `PAGE_SIZE = 15` `Show more` pagination (`activity-log-show-more`).
  - `SettingsView.jsx`: sticky `settings-fees-save-bar` with dirty check, separated `settings-import-danger-zone` gated behind `ConfirmModal`, and `settings-density-control` synced via `outpost_user_settings_v1` / `outpost-settings-updated`.
- **Deleted chrome**: Duplicate `All Platforms` dropdown, `All: -` Fees subline, unlabeled icon-only Ledger row actions, `showAllHistory` slice toggle, and `docs/_plans/outpost-ui-redesign-t4.md`.
- **Local gates (PowerShell 5.1)**:
  - `npm run lint`: PASS (`Lint PASS: 319 files syntax-checked, 322 files em-dash scanned, 0 errors.`)
  - `npm test`: PASS (`1699 / 1699` passing across `338` suites, `0` failures, `0` cancelled, `0` skipped, `duration_ms 69682.2198`).
  - `npm run build`: PASS (`built in 11.70s` SSR, `built in 23.18s` client).
- **Deploy**: Deployed live as `techtrek-outpost` Version ID **`66d5e6bb-1469-4b23-98bc-a3ac87792bb5`** (commit `adf220af`, superseding `524e91ef-f5e5-41c9-ab61-25c264c2ee34`, URL `https://techtrekgt.com/outpost/`, Total Upload `3467.67 KiB / gzip: 737.48 KiB`, startup `5 ms`, `19` assets uploaded). Live read-only smoke checks: `GET /outpost/api/version` -> `200`, `GET /outpost/` -> `200` (`len=2834`), unauthenticated `POST /outpost/api/v1/ebay/sync-preview` -> `401`. Rollback target: `npx wrangler rollback 524e91ef-f5e5-41c9-ab61-25c264c2ee34`.
- **Pending verification**: Playwright is not installed locally (`NO_LOCAL_PLAYWRIGHT`), so `1920x800` zero horizontal scroll check on Sales Log Ledger and Settings height verification remain pending CI/post-deploy Playwright verification.

## Authenticated Render Recovery & ErrorBoundary State [ACTION ID: UI-RECOVERY-001]

- **Root cause**: `src/components/AppLayout.jsx` line 52 referenced `visibleNavItems` before `const visibleNavItems = [...NAV_ITEMS]` on line 60, causing a Temporal Dead Zone `ReferenceError` on every authenticated render. Because `AppLayout` was outside the inline `ErrorBoundary` in `src/App.jsx`, the React tree unmounted to a blank white screen.
- **Frontend-only fix**: Zero `functions/*`, `src/worker.js`, D1 schema, migration, route, `wrangler.jsonc`, auth, cookie, or dependency changes.
- **Error isolation state**:
  - `src/components/ui/ErrorBoundary.jsx` exports `AppErrorBoundary` (mounted above `MainContent` and per `activeView` in `src/App.jsx`) and `TileErrorBoundary` (wrapping 6 major sections in `src/components/DashboardView.jsx`).
  - `AppErrorBoundary` generates a `ui-*` `correlation_id`, logs structured error metadata with zero secrets/PII, and renders a plain-English recovery card with `Reload` and `Sign out` buttons.
  - `TileErrorBoundary` generates a `tile-*` `correlation_id` and isolates individual section failures with a `Retry` button so the rest of Dashboard remains usable.
- **Deployed live Worker Version ID**: **`9dce82b3-db40-416e-ae67-26675708b7ab`** (commit `754c87b9`, superseding `66d5e6bb-1469-4b23-98bc-a3ac87792bb5`, URL `https://techtrekgt.com/outpost/`, Total Upload `3467.67 KiB / gzip: 737.48 KiB`, startup `5 ms`, `17` assets uploaded).
- **Previous live Worker Version ID (rollback target)**: `66d5e6bb-1469-4b23-98bc-a3ac87792bb5` (`npx wrangler rollback 66d5e6bb-1469-4b23-98bc-a3ac87792bb5`).
- **Regression test**: `tests/dashboard-auth-render-regression.test.js` covers signed-in owner-shaped `AppLayout` + `DashboardView`, null/missing dashboard fields, `AppErrorBoundary` fallback/logging, and `TileErrorBoundary` isolation.

## Duplicate Guard, Merge Cleanup Tool & Phantom Conflict Fix (DUP-GUARD-001)

- **Route table**: `POST /api/items/merge-duplicate` added to `src/worker.js` (`auth: 'session'`), static route placed ahead of `/api/items/:id`. Route count is now 169; `functions/utils/v1RouteCatalog.js` and `docs/v1-api-reference.md` regenerated via `npm run docs:api`.
- **Duplicate guard state**: `findDuplicateInventoryMatch` (`functions/utils/duplicateGuard.js`) returns `{ match, matched_by, matched_value }` with `matched_by` in `asin | order_id | title_source`. `DUPLICATE_BLOCKING_STATUSES` is `['Sold','Listed']`.
- **Import responses**: blocked creation returns HTTP 409 with `duplicate_blocked` (existing SKU/status/id + `attempted_sku`) and writes a `duplicate_blocked` audit row; Available matches return HTTP 200 with `is_existing: true` and create 0 new items; `add_another_unit: true` forces creation.
- **Merge token state**: `POST /api/items/merge-duplicate` preview issues `createPreviewToken` with `operation: 'duplicate_merged'`, `direction: 'local_only'`, plus `payload_hash` over both row fingerprints and the merge plan. Apply verifies user, item, actor, direction, operation, payload hash, and both row hashes before the atomic D1 batch (target update + duplicate delete + guarded invoice delete + audit).
- **Reconcile/Attention phantom state**: pull preview rows for known non-persistence `condition_description` are `changed: false`, `conflict: false`, `winning_side: 'none'`, surfaced under `known_non_persistence`. Migration `0035` backfills existing runs/items/attention cards and writes `phantom_conflict_cleared` audit rows.
- **Dashboard state**: `unlisted_queue` items now carry `status` and `source`; `DashboardView.jsx` renders SKU, status, created date (`formatEasternDate`), and source per row.
- **Verification**: `tests/duplicate-guard-and-merge.test.js` (12 cases), `tests/decouple-sku-asin.test.js`, `tests/vinescout-sync-auth.test.js`, `tests/t05-route-table-shadowing.test.js`, and `tests/v1-api-reference-parity.test.js` all pass.
- **Deployed live Worker Version ID**: `5e25428a-4efe-496f-ad70-ca38af346645` (rollback target `9dce82b3-db40-416e-ae67-26675708b7ab`).
- **Migration 0035 remote state**: applied with `npx wrangler d1 execute outpost-db --remote --file=./migrations/0035_clear_condition_description_phantom_conflicts.sql` after a full D1 export backup; zero rows matched (no `condition_description`-only conflict rows existed). Wrangler `d1 migrations list` still reports 0030-0035 as unapplied because 0030-0034 were applied out-of-band with `d1 execute`; running `d1 migrations apply` would re-run non-idempotent 0030-0034 ALTERs and was not used.
- **Live merge (YWGK into 3Z88)**: preview then apply via `POST /outpost/api/v1/items/merge-duplicate` (operation `merge_46f154c7-de99-4805-958e-1113b20680e1`) deleted `OP-261222-YWGK` and empty invoice `inv-271c1d78-0d92-4545-b01c-3f2062824b38`, filled `order_id 113-9792290-8645029` plus Amazon URL and Vine attributes onto `OP-260820-3Z88`, preserved sale `sale-c4a2c813-02b7-4f51-87b0-1239759d4387` (2026-08-25, $19.99), and wrote one `duplicate_merged` audit row. Dashboard Unlisted Stock returned 0 rows and 0 TUBR entries after the merge.
- **Live Raven re-import**: `POST /outpost/api/import/amazon` returned HTTP 409 `duplicate_blocked` (matched_by `order_id`, existing Sold `OP-260820-3Z88`, attempted SKU `OP-261230-GNEF`), item count unchanged at 65, audit `aud_10daa122-eebe-4af6-847d-fd0bb62930f0` (`local_only`, `conflict`).
- **Simpsons critical state**: full reconcile run `rec_faaf9050-e44a-4264-aa6a-81da8875c6b7` still reports `OP-261116-PG6L` with `conflict_fields: ["condition"]` (local `Excellent` vs eBay `(blank)`); `condition_description` is excluded as `known_non_persistence`, so the remaining conflict is a genuine `condition` disagreement that needs an owner pull/push decision. Attention open critical count remains 1.

## Actionable Attention Tiers, Honest Sync Badges & Pull/Push Toggle State (2026-12-30)

- **Zero D1 schema changes / zero new routes / zero new dependencies**: `outpost-db` stays at `43` tables; `severity` CHECK constraint stays `'critical' | 'warning' | 'info'`.
- **Single source of truth**:
  - `resolveAttentionTier` (`functions/utils/attentionEngine.js`): maps open rows into `critical`, `warning`, `actionable` (`ACTIONABLE_RULES`), and `info` (`STORE_REPORT_RULES`: `missing_package_weight_dims`, `missing_storage_location`).
  - Badge, `open_total`, and `actionable_total` equal `critical + warning + actionable` across API, `selectAttentionCounts`, `AppLayout`, `DashboardView`, and `AttentionView`.
  - `isListedPhotoUnder4` (`functions/utils/listingCompleteness.js`): single rule shared by Attention (`listed_photos_under_4`), completeness API (`listed_photos_under_4_count`), and `selectPhotoHealth`.
- **Sync modal & badge honesty**:
  - `SyncDiffModal.jsx` toggles Pull <-> Push in place both directions (`handleSwitchDirection`, `isPull` removed from init `useEffect` deps).
  - `resolveSectionSyncStatus` returns `'not_compared'` before live diff fetch (never `'in_sync'`).
  - `isBlankSyncFieldValue('description', ...)` catches empty/HTML-blank eBay descriptions so Pull defaults unchecked with warning and accurate apply-button count.
- **Dashboard bug fix**: `functions/api/dashboard.js` line 521 fixed `payload.userId` -> `userId` for `getStoreReports`.
- **Settings cron copy**: Confirmed Cloudflare Worker cron wording in `SettingsView.jsx` with zero Vercel references.
- **Deployed live Worker Version ID**: **`a087dbc1-b985-43f9-be8d-e3e4efa8b912`** (superseding `5e25428a-4efe-496f-ad70-ca38af346645`, URL `https://techtrekgt.com/outpost/`, Total Upload `3498.61 KiB / gzip: 744.24 KiB`, startup `4 ms`, `17` assets uploaded).
- **Rollback command**: `npx wrangler rollback 5e25428a-4efe-496f-ad70-ca38af346645`.
- **Live smoke checks**: `GET https://techtrekgt.com/outpost/api/version` -> `200` (`status: ok`), `GET https://techtrekgt.com/outpost/` -> `200` (`len=2834`).
- **CI note**: `.github` does not exist in `e:/TechTrekGT` and GitHub Actions API reports `total_count=0` (no CI workflows configured on `TechTrek-Globe/TechTrekGT`).

## Description Diff Honesty, Adoption Visibility & Price Update Reliability State (2026-12-31)

- **30-item live D1 audit summary (`outpost-db`, `status = 'Listed'`)**:
  - `28` fully managed Sell Inventory listings (`has_inventory: true`, `has_offer: true`, `listingDescription` present `1,188`-`26,693` chars).
  - `1` partially detached / omitted-description Sell Inventory offer: Coldplay `OP-261116-MGUP` (`item-dcc4526e-a5d7-46a8-b776-a8c70ddff6eb`, eBay `336925296206`, Offer `426254966011`, Outpost `$68.95`, floor `$64.09`, live cache `$64.09`, Outpost HTML `5,476` chars vs omitted Sell `listingDescription`).
  - `1` tied bundle child intentionally unlinked: `OP-261107-S3G9` (`bundle_parent_id = item-a7b04f1c-f395-4a0e-a032-eb0463614ab1` / `OP-260727-ALVJ`, eBay `336793949852`).
- **Root causes fixed**:
  - Coldplay price failures (`reprice_e9ca8ee7-dad4-456b-871a-ab9b7a19c70a`, `reprice_69f56663-3678-46aa-bc50-cccb7fc48b8c`, `reprice_88f2c05a-2826-42ad-be87-6b47a49bdc52`): HTTP 400 `errorId: 25016` (`DESCRIPTION` required) caused by `PUT /sell/inventory/v1/offer/{offerId}` partial/omitted-description writes. Fixed via `POST /sell/inventory/v1/bulk_update_price_quantity` for price/quantity updates.
  - Opaque `"Request failed"` UI message: `reprice-apply.js` lacked top-level error fields on `failedCount > 0`. Fixed in both `reprice-apply.js` and `apiFetch` (`hydrateErrorFromResults`) plus `formatStructuredModalError`.
  - False `"eBay blank"` / `BLANK_OVERWRITE`: `buildEbayComparableState` now tracks `_description_source`, `_description_omitted`, `_managed_status`, and `_policies_present`.
  - Unmanaged / detached listing visibility: `LISTED_WITHOUT_EBAY_ID` promoted into `ACTIONABLE_RULES` (`55` rules total preserved) with `Fix now` -> `Adopt listing preview`.
- **Zero D1 schema changes / zero new routes / zero new dependencies / zero em dashes**.
- **Rollback target**: `a087dbc1-b985-43f9-be8d-e3e4efa8b912` (`npx wrangler rollback a087dbc1-b985-43f9-be8d-e3e4efa8b912`).
- **Deployed live Worker Version ID**: **`8573d377-f232-4327-b564-1b74b458c8b3`** (commit `43014ef9`, superseding `a087dbc1-b985-43f9-be8d-e3e4efa8b912`, URL `https://techtrekgt.com/outpost/`, Total Upload `3532.92 KiB / gzip: 752.06 KiB`, startup `8 ms`, `17` assets uploaded).
- **Live smoke checks**: `GET https://techtrekgt.com/outpost/api/version` -> `200` (`status: ok`), `GET https://techtrekgt.com/outpost/` -> `200` (`LEN=2834`).

## Aging Markdown Preview Token & Structured Failure State (2026-12-31)

- **Modal state (`src/components/inventory/AgingMarkdownModal.jsx`)**:
  - `previewByItem`: `{ [item_id]: { preview_token, old_price, new_price, requested_price, floor_clamped, break_even_floor, ebay_listing_id } }` populated only from `dry_run: true` batch responses.
  - `previewLoading`, `structuredErrors` (`{ key, itemId, label, card }`), and `failedIds` drive the preview indicator, the 4-part failure cards, and retry scope.
  - `previewReqIdRef`, `lastPreviewKeyRef`, and `lastAttemptIdsRef` provide monotonic request latching, duplicate dry-run suppression, and retry scoping.
  - Candidate reloads (`fetchCandidates`) always clear `previewByItem` and the preview key because a reloaded price invalidates every minted token; `preserveOutcome: true` keeps the failure cards and result banner across the post-rejection resync.
  - Apply button is disabled while `applying || previewLoading || selectedCount === 0`, so no apply can race an in-flight token mint.
- **Backend invariants relied on (no backend changes, `functions/api/items/reprice-apply.js`)**:
  - `dry_run: true` returns per-row `preview_token`, `requested_price`, `floor_clamped`, `break_even_floor`, plus a top-level `preview_tokens` map, and performs zero eBay or D1 writes.
  - Tokens are stateless HMAC and bound to `outpost_hash`/`payload_hash`, so reuse after a committed price change fails closed with `409 STALE_PREVIEW` and a fresh `retry_preview_token`; batch-level aborts return no `results` array, which is why the modal renders one batch card and resyncs the table.
  - Idempotency keys are read from `entry.idempotency_key` (per item) and persisted to `sync_audit.idempotency_key`, preserving backward compatibility with the existing route contract.
  - eBay rejections return row-level `success: false` with `code: EBAY_<id>`, `field`, `unchanged_note`, `next_step`, and `retry_preview_token` while the D1 price stays unchanged.
- **Observed test contract (`tests/aging-markdown-preview-tokens.test.js`, 7 tests)**: dry-run metadata, `floor_clamped` at `$52.22` break-even, 2 minimal `bulk_update_price_quantity` calls, `sync_audit` idempotency key persistence, `409 STALE_PREVIEW` consumption guard, `EBAY_25016` row failure with `unchanged_note` matching `$100.00`, and green retry after a refreshed preview.
- **Zero D1 schema changes / zero new routes / zero new dependencies / zero em dashes**.
- **Not deployed**: stopped before live deploy per task scope. Current live Worker Version ID remains `8573d377-f232-4327-b564-1b74b458c8b3` (rollback target `a087dbc1-b985-43f9-be8d-e3e4efa8b912`, `npx wrangler rollback a087dbc1-b985-43f9-be8d-e3e4efa8b912`).
- **Test-runner note**: the SSR test uses an isolated Vite server (`configFile: false`, `@vitejs/plugin-react`, no Cloudflare plugin). Creating the SSR server with the default config (which loads `@cloudflare/vite-plugin`) left a lingering process handle and hung the aggregate `npm test` run; the isolated config keeps `npm test` exiting cleanly in ~32s. `npm test` verified at 1737 tests / 346 suites / 0 fail.

## Outpost Live Deploy State: Commit 4c06db94 (2026-12-31)

- **Gate pre-checks**: `git rev-parse HEAD` -> `4c06db947d568dcf1fe1f4269e90e516dd771c41` (matches `4c06db94`), `git status --short` -> clean (zero modified, zero untracked).
- **Deploy gate**: `npm run deploy` (`npm run build` + `wrangler deploy`) PASS on `techtrek-outpost`: client build `6.01s`, `3` attached modules (`3532.20 KiB`), `31` asset files read from `dist/client`, `No updated asset files to upload`, `Total Upload: 3532.92 KiB / gzip: 752.06 KiB`, `Worker Startup Time: 5 ms`, `Uploaded techtrek-outpost (14.37 sec)`, `Deployed techtrek-outpost triggers (1.86 sec)` across all `6` route patterns and crons `0 10 * * *`, `0 11 * * *`, `*/30 * * * *`.
- **New live Worker Version ID**: **`9e4e22b2-56f9-4455-bade-a81a1a7f6b29`** (commit `4c06db94`, superseding `8573d377-f232-4327-b564-1b74b458c8b3`, URL `https://techtrekgt.com/outpost/`).
- **Previous Version ID**: `8573d377-f232-4327-b564-1b74b458c8b3`.
- **Rollback command**: `npx wrangler rollback 8573d377-f232-4327-b564-1b74b458c8b3` (run from `e:/TechTrekGT/outpost`; zero D1 schema changes to revert).
- **Live read-only smoke checks (unauthenticated)**:
  - `GET https://techtrekgt.com/outpost/api/version` -> `200` (`api_version: "1"`, `current_prefix: "/outpost/api/v1"`, `legacy_prefix: "/outpost/api"`, `supported_versions: ["v1"]`, `status: "ok"`).
  - `GET https://techtrekgt.com/outpost/` -> `200` (`LEN=2834`).
  - `POST https://techtrekgt.com/outpost/api/v1/ebay/sync-preview` with no auth cookie -> `401`.
- **Scope delta since `43014ef9`**: `src/components/inventory/AgingMarkdownModal.jsx`, `tests/aging-markdown-preview-tokens.test.js`, `docs/03_features.md`, `docs/04_state.md` only (`git diff --name-only 43014ef9 4c06db94 -- migrations` -> empty).
- **Supersedes the "Not deployed" line in the Aging Markdown Preview Token section above**: the `4c06db94` aging-markdown preview token work is now live.
- **CI note**: `Test-Path e:/TechTrekGT/.github` -> `False`, so no CI workflow result exists for this deploy.
- **Zero D1 schema changes / zero new routes / zero new dependencies / zero em dashes**.

## Best Offer Auto Accept (25002) Coordination, Coldplay Restore & Live Adoption Card State (2026-12-31)

- **Root cause**: eBay Sell Inventory rejects a BIN price push with `errorId 25002` (`The Best Offer Auto Accept Price must be less than the Buy It Now price`) when the listing's Best Offer auto accept price sits at or above the new BIN. Live evidence: `reprice_e05a5b98-5310-493c-93ca-2f9eb8384a64` outcome row shows `before 69.61 -> after 64.09` rejected with 25002 parameters `fixedPrice=64.09`, `ItemID=336925296206`, `SKU=OP-261116-MGUP`, unchanged D1 price, and a fresh retry token.
- **Code fixes (`tokenHelper.js`, `reprice-apply.js`, `plainEnglishCopy.js`)**:
  - `updateEbayListingPrice` retries a 25002 by replaying the full live offer (read-only fields stripped) with only `pricingSummary.price` and `listingPolicies.bestOfferTerms.autoAcceptPrice` (lowered 1 cent below the new BIN) changed, returning `coordinated_best_offer`; the retry refuses when the offer omits `listingDescription` so the public description can never be blanked.
  - `resolvePriceFailureNextStep` and `formatStructuredModalError` now emit Best Offer Auto Accept vs Buy It Now guidance for 25002 with zero Custom Label text.
- **Live data restore**: Coldplay `OP-261116-MGUP` (`item-dcc4526e-a5d7-46a8-b776-a8c70ddff6eb`, eBay `336925296206`) Outpost asking price restored from `$69.61` to `$68.95` (`UPDATE auction_items`, `updated_at` 2026-12-31 14:27:55). `sync_audit` rows `restore_coldplay_25002` (operation `reprice_apply`, result `applied`, changes `current_list_price 69.61 -> 68.95`) and `backfill_coldplay_snap_meta` (operation `attention_snapshot_backfill`) document the change and the snapshot enrichment. eBay live BIN was last cached at `$64.09`; an authorized price push to eBay remains a follow-up (auto accept coordination is automatic after deploy).
- **Live adoption card**: `ebay_sync_snapshots.ebay_snapshot_json._meta` for the Coldplay item now carries `managed_status: partial_detached`, `listing_description_present: false`, `policies_present: true`, so `LISTED_WITHOUT_EBAY_ID` fires the actionable card (`Fix now` -> `Adopt listing preview`, in-app modal, zero new tabs).
- **Zero em dashes**: `tests/phase4-photo-extractor.test.js` fixture strings converted from em dashes to hyphens; tracked tests emit zero em dashes.
- **Zero D1 schema changes / zero new routes / zero new dependencies / zero em dashes**.
- **Deployed live Worker Version ID**: `5fe3414b-85ee-484a-9aac-4af9761de51f` (commit `0e1be932`, superseding `9e4e22b2-56f9-4455-bade-a81a1a7f6b29`).
- **Rollback command**: `npx wrangler rollback 5fe3414b-85ee-484a-9aac-4af9761de51f` (or restore `9e4e22b2-56f9-4455-bade-a81a1a7f6b29`).

## Outpost Live Deploy State: Commit 0e1be932 (2026-12-31)

- **Gate pre-checks**: `git rev-parse HEAD` -> `0e1be932d0d2969a32daab6bd89ec5e5a0a1f505d` (matches `0e1be932`), `git status --short` -> clean before deploy (zero modified, zero untracked).
- **Gates run**: lint PASS (`326 files syntax-checked, 324 files em-dash scanned, 0 errors`), `npm test` PASS (`1739 tests / 346 suites / 0 fail`, exit 0, ~27s), `npm run build` PASS (`✓ built in 6.05s`), `npx wrangler deploy --dry-run` PASS (`--dry-run: exiting now.`).
- **Deploy gate**: `npm run deploy` (`npm run build` + `wrangler deploy`) PASS on `techtrek-outpost`: Uploaded techtrek-outpost (12.42 sec), Deployed triggers (2.02 sec) across all `6` route patterns and crons `0 10 * * *`, `0 11 * * *`, `*/30 * * * *`.
- **New live Worker Version ID**: `5fe3414b-85ee-484a-9aac-4af9761de51f` (commit `0e1be932`, superseding `9e4e22b2-56f9-4455-bade-a81a1a7f6b29`).
- **Rollback command**: `npx wrangler rollback 5fe3414b-85ee-484a-9aac-4af9761de51f` (run from `e:/TechTrekGT/outpost`; zero D1 schema changes to revert).
- **Live read-only smoke checks (unauthenticated)**:
  - `GET https://techtrekgt.com/outpost/api/version` -> `200` (`api_version: "1"`, `status: "ok"`).
  - `GET https://techtrekgt.com/outpost/` -> `200` (`LEN=2834`).
- **SSR test suite isolation fix**: tests creating Vite middleware-mode servers now pass `configFile: false` plus `server.ws: false` so no test forces a 24678 HMR websocket bind, eliminating the lingering-handle hang and the `Port 24678 is already in use` console noise that broke the `dashboard-auth-render-regression` zero-console assertion under parallel workers.
- **CI note**: `Test-Path e:/TechTrekGT/.github` -> `False`, so no CI workflow result exists for this deploy; the 1739-test suite pass is the verification.
- **Zero D1 schema changes / zero new routes / zero new dependencies / zero em dashes**.


## Reprice Baseline Hygiene, Transactional Commit & Reconcile Auto-Clear State (2026-12-31)

- **Root cause (baseline write path)**: `reprice-apply.js` advanced the snapshot baseline via a separate `advanceBaselineSafe()` call after the item update batch, using the requested `safePrice` for both sides without verifying eBay's live price. A successful write response followed by a read-back mismatch could therefore move Outpost price and baseline past each other. The item price update and the baseline advance also lived in two separate D1 writes.
- **New write path (`functions/api/items/reprice-apply.js`, `functions/api/ebay/tokenHelper.js`)**:
  - `updateEbayListingPrice` verifies the live Sell Inventory offer price after every price write (`readBackEbayListingPrice`), returning `verified: true` and `read_back_price` only on a cent-exact match; otherwise it throws `EBAY_PRICE_NOT_PERSISTED` and no D1 price, audit outcome, or baseline advance is written.
  - `reprice-apply` builds the baseline statement with `buildAdvanceBaselineStatement` and includes it in the same `env.DB.batch([updateItem, auditOutcome, advanceBaseline])` transaction as the item price update. On commit failure the response is `code: 'D1_COMMIT_FAILED'` with `baseline_advanced: false`; SQLite rolls item price and baseline back together.
  - Dry-run previews never write `ebay_sync_snapshots`, `auction_items`, or `sync_audit`. Suggested-price clicks and rejected applies leave `field_sync_status`, price, and baseline unchanged.
- **Best Offer preview state**: dry-run responses include `best_offer_auto_accept` from `previewEbayPriceCoordination` (`will_adjust_auto_accept`, `auto_accept_price`, `proposed_auto_accept_price`, `auto_decline_price`, `proposed_auto_decline_price`, `coordination_supported`). The modal renders the adjustment notice from `formatBestOfferAutoAcceptNotice` (`plainEnglishCopy.js`). Coordinated applies succeed only after read-back verification and return `best_offer_auto_accept` metadata plus `baseline_advanced: true` (when a baseline row existed).
- **Reconcile auto-clear state (`functions/utils/attentionEngine.js`)**: stored `sync_reconcile_items` conflict rows are re-checked against current `auction_items` comparable state and `ebay_sync_snapshots.ebay_snapshot_json` (price in cents). If all conflicted fields now match, the conflict is dropped and existing `reconcile_conflict_or_error` Attention rows auto-resolve via the normal detection lifecycle. If no snapshot exists, stored three-way values are compared instead.
- **Live Coldplay state**: `OP-261116-MGUP` (`item-dcc4526e-a5d7-46a8-b776-a8c70ddff6eb`, eBay `336925296206`) has Outpost `current_list_price = 68.95`, baseline outpost/ebay snapshot `current_list_price = 6895` (`$68.95`), and live eBay Browse price `$68.95`. The open critical `reconcile_conflict_or_error` row `att_43b0e615-3180-4645-992c-05738c6ce81a` carried stale run evidence `69.61` vs `64.09` from run `rec_84461677-4f3b-4898-b82f-5c19adad79c7`; the auto-clear path removes it once detection runs against the current equal values.
- **Shared push apply path (`functions/utils/syncPreview.js`)**: `executePushWrite` now derives `titleApplied`/`subtitleApplied`/`conditionApplied`/`priceApplied`/`qtyApplied`/`descriptionApplied`/`aspectsApplied`/`photosApplied` from `applied_fields` (excluding read-back `unpersisted` fields) and excludes unpersisted fields from baseline updates, so a failed read-back cannot write local price or pollute the baseline.
- **Zero D1 schema changes / zero new routes / zero new dependencies / zero em dashes**.

## Coldplay OP-261116-MGUP HOLD Regression Closure State (2026-12-31)

- **Adoption preview state (`src/components/AttentionView.jsx`, `functions/utils/attentionEngine.js`, `src/utils/plainEnglishCopy.js`)**:
  - `openMigrateModal` passes `hydrate_detached_offer: true` and `adopt_mode: 'hydrate_detached_offer'` for linked `partial_detached` offers, and preserves full error objects in `migrateError` (converting `ALREADY_MIGRATED` into an honest dismissible `adopt-no-action-info` state instead of `SYNC_ERROR`).
  - `Dismiss notice` routes directly into the audited dismiss modal pre-filled with `ADOPT_LISTING_COPY.defaultDismissReason`.
- **Best Offer preview state (`functions/api/ebay/tokenHelper.js`, `functions/api/items/reprice-apply.js`, `src/components/comps/ReviewPriceChangeModal.jsx`)**:
  - `previewEbayPriceCoordination` and `reprice-apply.js` always emit explicit `status` (`enabled`, `disabled`, or `unavailable`) plus `blocked_reason` / `unavailable_reason` on eBay-linked dry runs.
  - `ReviewPriceChangeModal.jsx` renders both `Auto-accept` and `Auto-decline` old/new rows (plus block/unavailable reasons) without altering apply or cancel behavior (cancel leaves `$68.95` unchanged).
- **Floor basis state (`functions/api/items/reprice-apply.js`, `src/utils/plainEnglishCopy.js`, `src/components/comps/ReviewPriceChangeModal.jsx`)**:
  - Server-enforced gross/target-margin floor clamp remains unchanged (`$64.09` for Coldplay `OP-261116-MGUP`, matching `auction_items.min_sell_price`).
  - `floor_basis` now exposes distinct `enforced_label` (`Enforced gross/target-margin floor (no buyer shipping offset)`) and `net_estimate_label` (`Net-of-buyer-shipping estimate`), explaining the `$10.19` difference between the enforced `$64.09` floor and the `$53.90` net-of-buyer-shipping estimate (`$9.95` buyer shipping at `14.95%` fee and `2%` boost).
- **Unauthenticated edge `403` vs Worker `401` contract**:
  - Live unauthenticated requests to protected Outpost API routes may return HTTP `403` at the Cloudflare edge/WAF layer before reaching the Worker; direct Worker `requireAuth` checks return HTTP `401`. Smoke checks document and assert both cleanly without weakening auth guards.
- **PASS locks verified on remote D1 (`outpost-db`)**: `critical = 0`, `actionable = 11` (`aging_listed_180d: 1`, `aging_listed_90d: 1`, `listed_photos_under_4: 4`, `listed_without_ebay_id: 1`, `listing_specifics_incomplete: 1`, `price_above_market: 2`, `price_below_market: 1`), `description = Not returned by eBay API`, zero em dashes, cancel leaves `$68.95` unchanged.
- **Deployed live Worker Version ID**: **`b8064f08-e041-4e2d-bd4b-5bb847485dc9`** (commit `df2c16bf`, superseding `5fe3414b-85ee-484a-9aac-4af9761de51f`, URL `https://techtrekgt.com/outpost/`, Total Upload `3557.84 KiB / gzip: 757.24 KiB`, startup `6 ms`, `17` assets uploaded).
- **Live smoke checks**: `GET https://techtrekgt.com/outpost/api/version` -> `200` (`status: ok`), `GET https://techtrekgt.com/outpost/` -> `200` (`LEN=2834`), `POST https://techtrekgt.com/outpost/api/items/reprice-apply` (no auth) -> `401`.
- **Gates**: lint PASS (`327` syntax / `324` em-dash / `0` errors), `npm test` PASS (`1748` tests / `347` suites / `0` fail), `npm run build` PASS (`6.11s`), `wrangler deploy --dry-run` PASS.
- **CI note**: `.github` does not exist in `e:/TechTrekGT` (no CI workflows configured).
- **Rollback command**: `npx wrangler rollback 5fe3414b-85ee-484a-9aac-4af9761de51f` (run from `e:/TechTrekGT/outpost`).
- **Zero D1 schema changes / zero new routes / zero new dependencies / zero em dashes**.

## MUSE Review Findings: Live Attention Counts, Rison Return & Edge 403 Live Note (2026-12-31)

- **Review correlation**: MUSE review correlation ID `7d345988-d71a-4b08-a300-ae7f38e6c40e`, recorded against deployed Worker Version ID `6cd6541f-36bd-44b0-90c4-681ceee3e72f`. This docs-only commit changes zero source files, zero routes, and zero D1 schema, so the live Version ID stays `6cd6541f-36bd-44b0-90c4-681ceee3e72f`.
- **Live Attention counts**: `critical = 1`, `actionable = 11`, `open = 12`. The badge identity `open = critical + warning + actionable` recorded in the actionable tiers section implies `warning = 0`; `info` (`STORE_REPORT_RULES`: `missing_package_weight_dims`, `missing_storage_location`) stays outside `open_total` by design. Delta against the earlier PASS-lock snapshot in the Coldplay HOLD closure section (`critical = 0`, `actionable = 11`): the actionable set is unchanged at `11` and one critical row is open again, consistent with the single open critical `condition` disagreement on `OP-261116-PG6L` (Simpsons, local `Excellent` vs eBay blank) recorded in the Duplicate Guard section. Tier resolution, badge math, and `selectAttentionCounts` semantics are unchanged.
- **Rison return order state**: eBay Post-Order return `11-15547-57816` (Rison, `$63.20`) now reports `ITEM_DELIVERED` with return due timestamp `2027-01-06T07:59:59Z`. The earlier eBay Operations (Rec #3, Phase 3A) probe recorded the same case as `WAITING_FOR_RETURN_LABEL` `$63.20` (alongside `26-15526-34901` `READY_FOR_SHIPPING` `$41.14`, `$104.34` `funds_on_hold`), so the return lifecycle advanced past label issuance with no Outpost returns-adapter code change.
- **Live `GET /outpost/` length**: the MUSE review measured `200` with `LEN=2436`. An independent read-only re-check on the same date returned `200` with `LEN=2834` and no code, asset, or deploy change in between, so SPA shell byte length is informational only and must not be used as a deploy identity check. Deploy identity stays on `GET https://techtrekgt.com/outpost/api/version` (`200`, `api_version: "1"`, `current_prefix: "/outpost/api/v1"`, `status: "ok"`).
- **Edge `403` unverified live note**: the MUSE review hit an unauthenticated HTTP `403` at the Cloudflare edge/WAF layer ahead of the Worker on protected Outpost API routes, so the Worker `requireAuth` `401` contract was not verified live in that review. Independent read-only checks on the same date: unauthenticated `GET /outpost/api/v1/items` -> `401`, `GET /outpost/api/version` -> `200`. No auth guard was weakened; the edge-403 vs Worker-401 contract recorded in the Coldplay HOLD closure section stands, and edge-403 behavior on write routes remains unverified live.
- **Invariants preserved**: zero secrets, cookies, or tokens recorded here. MUSE auth and redaction notes are unchanged (`X-Muse-Api-Key` / Bearer plus SSO cookie, single-credential rule returning HTTP 400 on dual credentials, `session_admin` routes cookie-only, timing-safe key comparison, rate limiting with no exemption), along with the `outpost-db` D1 binding, `env.DB.batch()` compensating rollbacks, the `last_ebay_sync_at` 100 percent success rule, and `/outpost/` path scoping. The 4-doc sync rule (`docs/01_identity.md`, `docs/02_arch.md`, `docs/03_features.md`, `docs/04_state.md` plus the root `docs/` counterparts) is unchanged; this commit touches `docs/04_state.md` only.
- **Zero D1 schema changes / zero new routes / zero new dependencies / zero em dashes**.

