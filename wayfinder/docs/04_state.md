# Wayfinder Guide - State Architecture and Data Persistence

## 1. Overview of State Architecture

Wayfinder employs a hybrid state management model combining immutable client-side catalog structures with authenticated, serverless relational persistence. Public city and travel discovery data is static and inlined, while personal travel schedules, uploaded documents, and budget ledgers persist in the dedicated Cloudflare D1 database (`wayfinder-db`).

## 2. Client-Side State Management (React Context)

Client state is partitioned into specialized React Context providers:

- WayfinderContext: Declared in [wayfinder/src/context/WayfinderContext.jsx](file:///e:/TechTrekGT/wayfinder/src/context/WayfinderContext.jsx).
  - State Fields: itinerary (chronological list of travel events), accommodations (active lodging bookings enriched with check-in/out dates, vouchers, and metadata), documents (uploaded travel files), jobs (background document extraction tasks), bookmarks, savedItemIds, timelineOrder (per-day custom key arrays synced with D1 `wayfinder_timeline_orders`), isLoading, and error.
  - Action Handlers: fetchItinerary, fetchAccommodations, fetchDocuments, fetchJobs, fetchBookmarks, toggleBookmark, saveTimelineDayOrder, resetTimelineDayOrder, uploadDocument, getJobFields, saveExtractedFields, and refreshAgendaAccess.
  - Lifecycle: Uses per-channel `AbortController` cancellation, falls back to user-scoped IndexedDB `offline_cache` snapshots on network failure, handles HTTP `202 { queued: true }` offline mutation deferral via `mutationQueue.js`, and synchronizes authenticated D1 bookmarks and agenda permissions.
- AuthContext: Declared in [wayfinder/src/context/AuthContext.jsx](file:///e:/TechTrekGT/wayfinder/src/context/AuthContext.jsx).
  - State Fields: user (authenticated profile with id, email, name, is_admin), isAuthenticated, and isLoading.
  - Lifecycle: Inspects `/api/auth/me` on mount with `credentials: 'include'`, listens for `wayfinder:auth-expired` events dispatched on `401` / `/api/auth/*` `403`, clears `offline_cache` read snapshots on auth expiration, and purges all IndexedDB local documents, offline caches, and queued mutations on explicit `logout()` or `deleteAccount()`.
- SettingsContext: Declared in [wayfinder/src/context/SettingsContext.jsx](file:///e:/TechTrekGT/wayfinder/src/context/SettingsContext.jsx).
  - State Fields: currency (`USD`, `EUR`, `GBP`, `PLN`), temperature (`F` or `C`), distance (`mi` or `km`), weight (`lbs` or `kg`), and timeFormat (`12h` with AM/PM or `24h` military).
  - Persistence: Persisted to browser localStorage under `wayfinder_user_settings` for instant retrieval across browser sessions.
- Client Document & Offline Cache Storage (IndexedDB): Declared in [wayfinder/src/utils/documentStorage.js](file:///e:/TechTrekGT/wayfinder/src/utils/documentStorage.js).
  - Database: `WayfinderDocumentDB` (`DB_VERSION = 3`, object stores: `document_files` and `offline_cache`).
  - Capabilities: Persists uploaded booking PDFs and images locally using WebKit-safe `ArrayBuffer` payloads alongside user-scoped offline API read snapshots (`itinerary`, `accommodations`, `documents`, `jobs`, `bookmarks`). Authenticated documents stored on the server are served exclusively via chunked D1 blobs (`wayfinder_document_blobs`) with zero unauthenticated static PDFs in `dist/client/Poland-2026/docs`.
- Timeline Custom Ordering (D1 + localStorage + IndexedDB): Governed by [wayfinder/src/utils/itineraryTimeline.js](file:///e:/TechTrekGT/wayfinder/src/utils/itineraryTimeline.js), [WayfinderContext.jsx](file:///e:/TechTrekGT/wayfinder/src/context/WayfinderContext.jsx), and [itinerary.js](file:///e:/TechTrekGT/wayfinder/functions/api/wayfinder/itinerary.js).
  - Primary Store: Cloudflare D1 table `wayfinder_timeline_orders` (`journey_id`, `day_number`, `order_keys`, `updated_by`, `updated_at`), hydrated on `GET /api/wayfinder/itinerary` (`timelineOrder`) and mutated via `PUT /api/wayfinder/itinerary/order` (gated by `canEdit(access.role)`).
  - Local / Offline Cache: `localStorage` key `wayfinder_timeline_order_v1` (cleared on logout in [documentStorage.js](file:///e:/TechTrekGT/wayfinder/src/utils/documentStorage.js)) and IndexedDB `timelineOrder:<journeyId>`, with `resilientFetch` offline queue replay (`entityType: 'itinerary_order'`).
  - Structure: Record mapping day numbers to ordered arrays of timeline item keys (e.g. `{ "1": ["pub-1-confirmed_arrival...-13:30", "pub-1-ska1_airport...-14:15", "acc-1", ...] }`).
- Map Travel Navigation & Document Preview State: Governed by [PolandLanding.jsx](file:///e:/TechTrekGT/wayfinder/src/components/PolandLanding.jsx) and [ItineraryView.jsx](file:///e:/TechTrekGT/wayfinder/src/components/ItineraryView.jsx).
  - State Fields: `highlightedTravelId` (DOM id of active travel event, e.g. `travel-train-krakow-wroclaw`), `viewerDoc` (active document or synthetic ticket object passed to [DocumentViewerModal.jsx](file:///e:/TechTrekGT/wayfinder/src/components/DocumentViewerModal.jsx)), and `isDocViewerOpen`.
  - Capabilities: Highlights matched cards with a pulsating amber ring for 3.5s after clicking map train or airplane badges, while gating travel document inspection modals strictly behind `isAuthenticated === true`.

## 3. Static POI Catalog Memory Model

The core travel guide data lives in the centralized data module [wayfinder/src/data/poland-2026.js](file:///e:/TechTrekGT/wayfinder/src/data/poland-2026.js):

- Immutable Data Structures: Deep JavaScript object trees organizing cities, coordinates, historical narratives, photo assets, operating hours, and verified venue metadata.
- Zero Latency Rendering: By bundling verified POI records directly into the client bundle, city tab navigation executes instantaneously with zero network round-trips.
- Offline Capability: Even when traveling with spotty mobile network roaming or in airplane mode, the complete catalog of attractions, restaurants, and safety details remains fully interactive.

## 4. Persistent Relational Schema (Cloudflare D1)

Private travel data persists in the dedicated Cloudflare D1 database (`wayfinder-db`, ID: `f95ad16e-8b63-419e-b828-d749b6fdd8f1`) governed by [wayfinder/schema-wayfinder.sql](file:///e:/TechTrekGT/wayfinder/schema-wayfinder.sql):

- Tables `users`, `email_verifications`, and `password_resets`:
  - Core identity, PBKDF2 password hashes, API key entitlements (`api_key_enabled`), 8-digit HMAC verification codes, and password recovery tokens.
- Table wayfinder_journeys:
  - Stores journey containers (such as poland-christmas-2026) with ownership and visibility flags.
  - Fields: id, slug, title, tagline, description, hero_image_url, start_month, start_year, start_date, end_date, status, visibility, created_by, created_at, updated_at.
- Table wayfinder_itinerary_items:
  - Stores scheduled events and milestones within a journey with normalized booking columns.
  - Fields: id, journey_id, user_id, destination_id, item_type (flight, hotel, rail, excursion, restaurant, other), title, provider, supplier, confirmation_number (indexed via `idx_wf_items_confirmation`), booking_reference, status, verification_status, local_date, local_time, end_date, end_time, timezone, location, location_address, origin, destination, room_type, seat, guests, tickets, language, duration, pickup_window, bag_restriction, mobile_ticket_url, activity_details_url, import_source, notes, source_document_id, purchase_site, payment_method, visibility, has_conflict, conflict_notes, created_at, updated_at.
- Table wayfinder_documents:
  - Stores metadata and references for uploaded booking documents and inbound email attachments.
  - Fields: id, user_id, journey_id, original_filename, safe_display_name, mime_type, file_size_bytes, file_hash, storage_key, storage_status, upload_date, processing_status, detected_provider, detected_doc_type, security_scan_status, extraction_version, retention_status, deleted_at, deleted_by.
- Table wayfinder_expenses, wayfinder_expense_splits & wayfinder_expense_settlements:
  - Tracks trip costs, receipt currencies, 50/50 participant balance splits, and debt settlements (`expense_id`, `split_id`).
  - Fields: id, journey_id, itinerary_item_id, document_id, user_id, paid_by_name, paid_by_user_id, category, description, amount_original, currency_original, amount_usd, purchase_site, payment_method, paid_status, verification_status, created_at.
- Table wayfinder_extraction_jobs & wayfinder_extracted_fields:
  - Tracks document field parsing tasks (`id`, `document_id`, `user_id`, `status`, `reviewed_at`, `reviewed_by`, `review_decision`) and field-level extraction results.
- Table wayfinder_audit_events:
  - Immutable audit log with normalized context columns (`target_user_id`, `target_email`, `previous_value`, `new_value`, `metadata_summary`, `details`).
- Table wayfinder_packing_items:
  - Stores personal and shared winter checklist items with bag allocations and weights.
  - Fields: id, journey_id, user_id, category, name, quantity, weight_grams, is_packed, is_shared, assigned_to, bag_type (checked, carryon, personal), notes, sort_order, created_at, updated_at.
- Table wayfinder_calendar_tokens:
  - Stores secure, token-based calendar subscription records for live iCal feeds.
  - Fields: id, user_id, journey_id, token (32-character crypto random hex string), feed_name, is_active, last_polled_at, poll_count, created_at.
  - Constraints: UNIQUE(token), UNIQUE(user_id, journey_id). Indexed on token and user_id.

## 5. Ephemeral Edge State and Rate Limiting

Transient edge state is isolated to specific performance and security layers:

- RATE_LIMIT_KV: Bound in [wayfinder/wrangler.jsonc](file:///e:/TechTrekGT/wayfinder/wrangler.jsonc) to track IP-based and account-based authentication attempts. Protects /api/auth/login and password reset routes with automated lockout windows.
- Calendar Feed Caching and Telemetry: The public worker endpoint /api/wayfinder/calendar/feed/:token.ics applies Cloudflare edge caching headers (1,800s browser / 3,600s Cloudflare edge) to prevent calendar client polling spikes from overloading D1. Each poll automatically increments `poll_count` and updates `last_polled_at` asynchronously via `ctx.waitUntil`.
- Calendar Subscription Modal State: Managed in [CalendarSubscribeModal.jsx](file:///e:/TechTrekGT/wayfinder/src/components/calendar/CalendarSubscribeModal.jsx) via `useState`. Tracks token retrieval, rotation operations, clipboard copy confirmation badges, and direct `.ics` snapshot triggers.
- NBP Exchange Rate Edge Caching: The worker proxy endpoint /api/wayfinder/exchange-rate caches current Polish zloty exchange tables in memory with short TTLs to shield the upstream National Bank of Poland API from redundant client queries.
- Open-Meteo Weather Telemetry Edge & Session Cache: The worker endpoint /api/wayfinder/weather caches normalized forecast and climate payloads in both an isolate-local L1 map (`HIT-MEMORY`, 1h upstream / 5m `300s` fallback TTL) and Cloudflare `caches.default` L2 Edge Cache (`HIT-EDGE`) using canonical quantized keys, emitting `Cache-Control: public, max-age=3600, s-maxage=10800` for upstream responses and `public, max-age=300, s-maxage=300` for upstream fallback responses. On the client, WeatherWidget deduplicates concurrent identical requests (`inFlightWeatherRequests`), defers offscreen fetches via `IntersectionObserver` (`rootMargin: '250px'`), and persists entries in browser sessionStorage (`wf_weather_v3_*`) with 1-hour expiration.
- Packing Manager Local State & Weight Telemetry: Managed in [PackingManager.jsx](file:///e:/TechTrekGT/wayfinder/src/components/packing/PackingManager.jsx) via `useState` and `useMemo`. Tracks live baggage utilization against 23.0 kg checked and 8.0 kg carry-on limits, category filters, search terms, and category fold states. For unauthenticated travelers, persists state locally to browser `localStorage` (`wayfinder_offline_packing_v1`), syncing with D1 upon login.
- UI Modal and Filter State: Drill-down category filters, active city tab selections, search queries, and modal states (AuthModal, CurrencyConverterModal, SettingsModal, BookingDetailModal) are held strictly in component memory and discarded on navigation.
- Document Center Synced Booking State: Managed in [DocumentCenter.jsx](file:///e:/TechTrekGT/wayfinder/src/components/DocumentCenter.jsx) via `selectedBooking` and `copiedConf`. Clicking any synced trip confirmation card activates `selectedBooking`, opening the inspection modal with confirmation code copy, vendor metadata, and date-to-journey day mapping (`getDayNumber`).
- Itinerary Deep-Linking, Current-Date Alignment, and Timeline Query State: Managed in [ItineraryView.jsx](file:///e:/TechTrekGT/wayfinder/src/components/ItineraryView.jsx) with pure timezone-safe helpers (`getTripTodayIso`, `resolveActiveTripDay`, `resolveActiveStopForDate`) in [itineraryTimeline.js](file:///e:/TechTrekGT/wayfinder/src/utils/itineraryTimeline.js) using `Europe/Warsaw` calendar dates (`Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Warsaw' })`). `selectedDay` initializes from `new URLSearchParams(window.location.search).get('day') || 'all'` and all 10 days remain mounted in the continuous DOM timeline. On initial mount without `?day=` / `?city=`, `ItineraryView` restores `sessionStorage` key `wf_itinerary_last_day` (preserving position across `PrivateHub` tab switches) or aligns directly to `resolveActiveTripDay(publicDays).targetDay` when `status` is `'active'` or `'completed'`, re-aligning via `requestAnimationFrame` if async D1 `privateItems` / `accommodations` hydrate before user scroll input. `App.jsx` and `PolandLanding.jsx` skip `window.scrollTo(0, 0)` on itinerary routes (`/private`, `/itinerary`, `/timeline`) so scroll alignment is never overridden. Clicking any city pill (or navigating with `?city=`) clears stale `selectedDay` filters via `replaceState`, immediately updates `scrollSpyDay` and `wf_itinerary_last_day`, and smooth-scrolls to `#day-X` with sticky-header offset compensation (`228px` desktop / `132px` mobile). Clicking `All Cities` or `All` clears `wf_itinerary_last_day` and scrolls to top; repeated `?day=` `popstate` transitions track `lastScrolledUrlDayRef` so every deep-link scrolls reliably. Verified by [itinerary-date-alignment.test.js](file:///e:/TechTrekGT/wayfinder/tests/itinerary-date-alignment.test.js).
- Itinerary API Item Sanitization: Handled in [itinerary.js](file:///e:/TechTrekGT/wayfinder/functions/api/wayfinder/itinerary.js) `sanitizeItem` which automatically extracts and exposes `confirmation_number` from `notes` regex matching (`confirmation:\s*([A-Za-z0-9]+)`).
- Client Route Optimizer State: Managed locally in [CityAttractionsTab.jsx](file:///e:/TechTrekGT/wayfinder/src/components/city/CityAttractionsTab.jsx) via `useState` and `useMemo`. Tracks `isOptimized` (boolean toggle between curated and 2-opt order), `anchorMode` ('market' base vs 'none' / first sight), `isRoundTrip` (whether loop closes back to base), and `includeExcursions` (whether day-trip sights >12km are grouped into city walks). Computations execute deterministically in memory via [routeOptimizer.js](file:///e:/TechTrekGT/wayfinder/src/utils/routeOptimizer.js) with zero backend round-trips.
- Persistent Navigation State: Handled via popstate events in [wayfinder/src/components/Layout.jsx](file:///e:/TechTrekGT/wayfinder/src/components/Layout.jsx) and synchronized down to [wayfinder/src/components/BottomTabBar.jsx](file:///e:/TechTrekGT/wayfinder/src/components/BottomTabBar.jsx). Active state indicators (isCities, isSchedule, isPractical, isDocs) dynamically evaluate against current window.location.pathname.
- Protected Routing & PrivateHub Auth State: All `/private/*` routes (and aliases `/documents*`, `/Poland-2026/docs/*`, `/itinerary`, `/timeline`, `/expenses`, `/budget`, `/ledger`, `/packing`, `/admin`) evaluate session state through [ProtectedRoute.jsx](file:///e:/TechTrekGT/wayfinder/src/components/ProtectedRoute.jsx). Unauthenticated visitors receive a session verification / Sign-In prompt without rendering `ItineraryView` or private overlays; once authenticated, [PrivateHub.jsx](file:///e:/TechTrekGT/wayfinder/src/components/PrivateHub.jsx) resolves `agendaAccess.permissions` and parses `:docId` / `?doc=` into `initialDocId` state for [DocumentCenter.jsx](file:///e:/TechTrekGT/wayfinder/src/components/DocumentCenter.jsx).
- PolandLanding Journey Sequence State: [wayfinder/src/components/PolandLanding.jsx](file:///e:/TechTrekGT/wayfinder/src/components/PolandLanding.jsx) manages viewMode (defaults to 'cards' with toggle to 'schedule'), selectedStopFilter ('all' or individual city IDs), and expandedStops object state. When authenticated, D1 private itinerary items and accommodations fetched via WayfinderContext are merged into matching stop date windows.

## 6. Booking Import State

### 6.1 Email Inbox Table (wayfinder_email_inboxes)

Stores the unique per-user per-journey forwarding address records:

- `id`, `user_id`, `journey_id`: ownership identifiers.
- `inbox_token`: 6-digit random numeric token used in the local-part of the email address.
- `email_address`: fully constructed address (e.g. `tt351825.poland-christmas-2026@techtrekgt.com`). Lowercase normalized and queried with `COLLATE NOCASE` alongside token lookup.
- `is_active`, `emails_received`, `last_received_at`: operational counters.
- Constraints: `UNIQUE(user_id, journey_id)` - one active inbox per journey. Matches by 6-digit `inbox_token` with fallback to `email_address COLLATE NOCASE`.

### 6.2 Retired Legacy Gmail Table (wayfinder_gmail_connections)

Legacy Gmail OAuth integration has been removed from active ingestion in favor of dedicated email forwarding. Existing D1 queries and API endpoints explicitly filter out any historical items tagged with `gmail:` notes to ensure clean itineraries.

### 6.3 Email Forward Security

The Email Forward channel relies on the existing `DB` binding and the unique inbox token as implicit access control, requiring no external Google Cloud OAuth dependencies.

### 6.4 PDF Text Extraction and Profitroom Ingestion State

To process raw booking vouchers without external OCR API dependencies, the import pipeline leverages in-memory stream extraction:
- `extractPdfText`: Decompresses flate streams with `node:zlib`, parses variable-width CMaps, and decodes textual operators (`Tj`/`TJ` kerning arrays) alongside uncompressed URI strings.
  - `findStreamBoundaries`: Scans raw PDF binary buffers using byte offsets to isolate stream payloads across CRLF, LF, and CR delimiters.
  - `decompressStream`: Sequentially attempts zlib inflate, raw inflate (`inflateRawSync`), and uncompressed ASCII text fallback.
  - `parseCMapEntries`: Parses `beginbfchar` and `beginbfrange` blocks, supporting variable code lengths (2-byte and 4-byte hex keys) and mapping them to UTF-16BE / UTF-8 characters.
  - `extractTextFromContentStream`: Decodes literal strings `(text) Tj` with balanced parenthesis handling, hex strings `<hex> Tj`, single-quote newline operators, and array kerning expressions `[(string) kern (string)] TJ` with automatic word-spacing on kerning deltas < -100.
- Heuristic Parser Enhancements: Multi-pattern date extraction (Arrival/Departure, Check-in/Check-out, Polish month words, European and ISO formats), dynamic hotel/venue title extraction, Polish address matching (`ul. ...`), and multi-currency parsing (PLN/zł, USD/$, EUR/€) with comma decimal normalization.
- Client-Side Re-Parse Cache Recovery: When document re-parse requests omit a local file reference, `WayfinderContext.jsx` queries IndexedDB via `getLocalDocumentFile` to rehydrate the binary payload before sending to the server.
- Profitroom Engine Ingestion: Normalizes confirmation numbers (7-letter alphanumeric `IMIWHDH`), hotel name (`Hotel Altus Palace Wrocław`), address (`ul. Wierzbowa 15, 50-056 Wrocław`), room type (`Junior Suite`), check-in/out timestamps (`2026-12-07 15:00` to `2026-12-09 12:00`), and Polish zloty totals (`1,420.20 zł` / `1420.20 PLN` / `$359.79 USD`).
- Sanitized Thousand Separators: Pre-processes numeric fields to collapse whitespace in Polish currency formats (e.g. `1 420.20` -> `1420.20`), eliminating numeric drop errors.
- Automatic Title Upgrades: When generic PDF names like `Your booking confirmation.pdf` are parsed, `safe_display_name` in `wayfinder_documents` is automatically upgraded to `${provider} Confirmation.pdf`.

---

## 7. Dynamic iCalendar Feed Tokens State (`wayfinder_calendar_tokens`)

Stores 32-character crypto-random subscription tokens for secure, unauthenticated iCalendar reader access:

- `id`: unique token identifier (e.g. `caltok-1730000000000-abc12`).
- `user_id`: owning traveler UUID.
- `journey_id`: associated journey slug (`poland-christmas-2026`).
- `feed_token`: 32-character hex secret used in the URL path `/api/wayfinder/calendar/feed/:token.ics`. UNIQUE indexed.
- `is_active`: toggle flag allowing instant user token revocation.
- `poll_count`: telemetry counter recording feed reads from external clients.
- `last_polled_at`: ISO timestamp of latest calendar client fetch.
- `created_at`, `updated_at`: lifecycle timestamps.

---

## 8. Unified Timeline and Deduplication Runtime State (`itineraryTimeline.js`)

Governs the deterministic chronological rendering and deduplication pipeline across the UI and iCal feed:

- `buildUnifiedDayTimeline(dayItem, dayPrivate, dayAccommodations)`: pure ESM transformer that merges public, private, and accommodation datasets.
- Time Normalization: parses `HH:MM` strings into absolute minute integers (`parseTimeToMinutes`).
- Deduplication Predicate: `isGenericHotelPlaceholder(event)` tests for generic hotel recommendation items (`Recommended Base Zone` badge, `Check-in (from 15:00)`, `Settle into chosen base`).
- Hotel Active Flag: `hasConfirmedHotel` evaluates true whenever curated accommodations or D1 hotel bookings are present for the given day, automatically suppressing generic base suggestions.
- Cross-Source Accommodation Deduplication: When `dayPrivate` contains a hotel booking matching a curated accommodation (e.g. `Altus Palace Wrocław`), the static accommodation is suppressed to prevent duplicate cards, and the private booking is enriched with `phone`, `email`, and `website_url`.
- Private Hotel Deduplication: Filters redundant private hotel entries for the same document or hotel key.
- Tie-Breaker Precedence: identical minute timestamps are resolved by entity priority (Accommodations: 1, Private Bookings: 2, Public Schedule Events: 3).

---

## 9. Multi-Currency Expense Ledger & Splits State (`wayfinder_expenses`, `wayfinder_expense_splits`, `wayfinder_expense_settlements`)

Tracks shared expedition costs, member split allocations, and debt settlements in Cloudflare D1 `personal-budget-db`:

### 9.1 Primary Expenses Table (`wayfinder_expenses`)
- `id`: unique expense identifier (e.g. `exp-1730000000000-abc12`).
- `journey_id`: associated journey slug (`poland-christmas-2026`).
- `itinerary_item_id`: optional foreign key referencing linked `wayfinder_itinerary_items(id)`.
- `document_id`: optional foreign key referencing source `wayfinder_documents(id)`.
- `user_id`: creator UUID (the authenticated user who recorded the expense in D1).
- `paid_by_name`: display name of the member who actually fronted the payment (e.g. `Jonathan Kemp`, `Ronnie Few`).
- `paid_by_user_id`: UUID of the member who fronted the payment. This is the authoritative payer field used by `calculateSettleUp` in [expenseLedger.js](file:///e:/TechTrekGT/wayfinder/src/utils/expenseLedger.js) to determine net balances. Distinct from `user_id` (which is the row creator). Falls back to `user_id` for legacy rows where this column is null.
- `category`: categorized domain (`flight`, `lodging`, `transit`, `activity`, `dining`, `market`, `other`).
- `description`: expense title or merchant name.
- `amount_original`, `currency_original`: raw payment amount and ISO 4217 currency (`PLN`, `USD`, `EUR`, `GBP`).
- `amount_usd`: calculated USD equivalent at booking exchange rate.
- `purchase_site`: booking vendor or platform website (e.g. `Booking.com`, `Hotels.com`, `Delta.com`, `PKP Intercity`, `GetYourGuide`, `On-Site`).
- `payment_method`: method or instrument used for payment (e.g. `American Express`, `Visa`, `Mastercard`, `Apple Pay`, `PayPal`, `Cash`).
- `paid_status`: payment status (`paid`, `pending`, `reimbursed`).
- `verification_status`: verification state (`verified`, `unverified`).
- `notes`: optional receipt or split notes.
- `created_at`: record creation timestamp.

### 9.2 Expense Splits Table (`wayfinder_expense_splits`)
- `id`: split record identifier (`spl-...`).
- `expense_id`: foreign key referencing parent `wayfinder_expenses(id)`.
- `user_id`: owing member UUID.
- `user_name`: owing member display name.
- `amount_owed`: fractional cost allocation in original expense currency (calculated to exact cent).
- `percentage`: percentage share of total cost (e.g. 50.0).
- `is_settled`: binary settlement flag (0 or 1).
- `settled_at`: ISO timestamp of settlement.
- `settle_method`: payment channel used when settled item-by-item (e.g. `zelle`, `venmo`, `apple_pay`, `cash_app`, `cash`, `bank_transfer`, `split_separately`, `paypal`, `credit_card_pos`, `revolut`, `other`).

### 9.3 Expense Settlements Table (`wayfinder_expense_settlements`)
- `id`: settlement transaction identifier (`stl-...`).
- `journey_id`: associated journey slug.
- `from_user_id`, `from_user_name`: debtor who sent funds.
- `to_user_id`, `to_user_name`: creditor who received funds.
- `amount`, `currency`: payment amount and currency.
- `settled_date`: date payment occurred.
- `method`: payment channel (`cash`, `bank_transfer`, `zelle`, `venmo`, `apple_pay`, `cash_app`, `split_separately`, `paypal`, `credit_card_pos`, `revolut`, `other`).
- `notes`: settlement transaction memo.
- `expense_id`: optional foreign key referencing specific parent `wayfinder_expenses(id)` for item-by-item settlements.
- `split_id`: optional foreign key referencing specific `wayfinder_expense_splits(id)` for item-by-item settlements.

### 9.4 Tabbed Ledger & Per-Person Client State (`ExpenseLedger.jsx`, `PersonLedgerTab.jsx`, `SettleUpTab.jsx`, `expenseLedger.js`)
- `activeTab`: URL-synced query param state (`?tab=overview`, `?tab=person:<userId>`, or `?tab=settle`) managed via `window.history.replaceState` and `popstate` strictly under `/wayfinder/`. Unknown `person:<id>` params fall back safely to `overview`.
- `personItemFilter`: per-tab filter state (`'all' | 'paid_by' | 'outstanding' | 'settled'`) scoped strictly to the active traveler tab.
- `timingFilter` & `formTiming`: client-side Prepaid vs. On-Trip classification (`'all' | 'prepaid' | 'on_trip'`) derived via `getExpenseTiming()` (`^(?:trip|tip)\s+expense\s*[-:]\s*/i`) with zero schema changes; Add/Edit modal writes `Trip Expense - <title>` when `on_trip` is selected.
- Live FX reactivity: `ExpenseLedger` subscribes directly to `useExchangeRate()` and passes `plnPerUnit` explicitly to `calculateSettleUp`, `computeFxVariance`, `LedgerInsightsStrip`, `PersonLedgerTab`, `ShareSettleModal`, and `exportLedgerCsv`.
- Client-side payment handles (`ShareSettleModal.jsx`): optional Venmo/PayPal/Zelle/Revolut handles persisted in `localStorage` under `wayfinder_payment_handles_v1`.
- Additive migration `wayfinder/migrations/003_expense_ledger_indexes.sql` (mirrored in `wayfinder/schema-wayfinder.sql`, pending remote execution approval): adds `idx_wf_settle_expense`, `idx_wf_settle_split`, `idx_wf_expenses_item`, and `idx_wf_expenses_payer`.
- Removed `PersonBreakdownPanel.jsx` (migrated into `PersonLedgerTab.jsx`, zero external references).

### 9.5 Trip-Persistent Payment Methods & Vendor Stores (`ExpenseLedger.jsx`)
- `savedPaymentMethods`: component state in `ExpenseLedger.jsx` synced with `localStorage` key `wf_payment_methods_${journeyId}` holding traveler-added custom payment instruments (e.g. `US Bank VISA`).
- `availablePaymentMethods`: memoized collection merging saved custom cards, unique methods extracted from active trip expenses (`expenses.map(e => e.payment_method)`), and standard base defaults (`Visa`, `Mastercard`, `Amex`, `Apple Pay`, `PayPal`, `Cash`) with case-insensitive deduplication and custom card priority. Connected to native `<datalist id="trip-payment-methods-list">` and interactive quick-select pills.
- `savedBookingSites` & `availableBookingSites`: parallel persistent store and auto-discovery pipeline for booking vendors (`wf_booking_sites_${journeyId}`).

## 10. Confirmed Excursion State & Timeline Occlusion Architecture

Tracks confirmed private tour bookings, time window parameters, and reconciliation metadata in `wayfinder_itinerary_items`:

### 10.1 Itinerary Excursion Fields
- `local_date`: ISO date of excursion (e.g. `2026-12-06`).
- `local_time`: Excursion departure / pickup midpoint time (e.g. `06:30`).
- `end_time`: Tour return time (e.g. `17:30`).
- `source_document_id`: Foreign key referencing attached voucher or ticket in `wayfinder_documents` (`doc-gyg-7vkk692wy`).
- `notes`: Structured metadata parsed during email or document ingestion:
  - `Confirmation: <GYG_CONF>`
  - `Booking Reference: <BOOKING_REF>`
  - `Supplier: <OPERATOR>` (e.g. `Mr.Shuttle`)
  - `Tickets: <COUNT>` (e.g. `2 Adults (Age 17 - 99) • English • 11 hours`)
  - `Cost: <AMOUNT> <CURRENCY>` (e.g. `284.76 USD`)
  - `Pickup Window: <WINDOW>` (e.g. `05:30 - 07:30`)
  - `Bag Restrictions: <RESTRICTION>` (e.g. `Max 30x20x10 cm on Museum grounds`)
  - `Mobile Tickets: <AUTHENTICATED_URL>` (includes `visitor_id` for instant guest access)
  - `Activity Details: <AUTHENTICATED_URL>`

### 10.2 Timeline Conflict Resolution Rules
- Landmark Keyword Matching: Reconciles matching public events against booked excursion keywords (`auschwitz`, `wieliczka`, `salt mine`). Suppresses placeholder ideas on confirmed dates.
- All-Day Time Occlusion: When excursion duration is >= 4 hours, suppresses daytime sight suggestions within `[start_time + 30m, end_time - 15m]`, while preserving evening dining, drinks, and markets (`itemType: food`, `market`).

### 10.3 Metadata Normalization & Sanitization State
- Raw Note Storage: In SQLite D1, multiline string values are stored using standard line breaks (`CHAR(10)`). Existing records with escaped string literals (`\\n`) are converted to `CHAR(10)`.
- Client Runtime Sanitization: `parseBookingMetadata(item)` splits on normalized line breaks (`\n`), populating typed metadata:
  - `confNumber`: Confirmation / booking code.
  - `supplier`: Tour operator or service provider (strictly null for hotels).
  - `pickupWindow`: Confirmed pickup timeframe (strictly null for hotels).
  - `bagRestriction`: Museum size limits (strictly null for hotels).
  - `rawTickets`: Participant and ticket counts with duration decoupled.
  - `rawDuration`: Parsed duration (e.g. `11 hours`).
  - `mobileTicketUrl` & `activityDetailsUrl`: Canonical web booking links (strictly null for hotels; only populated for excursions and GetYourGuide bookings).
  - `description`: Curated narrative description preventing raw metadata leakage.

---

## 11. Core Lodging & Expedition Expense State Ingestion

Active persistent entities for confirmed trip reservations:

### 11.1 Hotel Experior Boutique Kraków
- Document Record (`wayfinder_documents`): `id: 1b8d5a44-96a7-4ee5-905b-2b0a6e1274b5`, `original_filename: english check-in voucher (for visa application).pdf`, `safe_display_name: Hotel: Your booking at Hotel Experior Boutique - Destigo Hotels has been confirmed-NoReply`, `storage_status: imported`, `processing_status: imported`.
- Itinerary Record (`wayfinder_itinerary_items`): `id: bffe6e8f-54ce-4211-816b-2fd61ae75697`, `item_type: hotel`, `title: Hotel Experior Boutique Kraków (Check-in)`, `local_date: 2026-12-04`, `local_time: 15:00`, `end_date: 2026-12-07`, `source_document_id: 1b8d5a44-96a7-4ee5-905b-2b0a6e1274b5`.
- Expense Record (`wayfinder_expenses`): `id: exp-altus-palace-hotel`, `amount_original: 366.43`, `currency_original: USD`, `amount_usd: 366.43`, `paid_by_name: Jon Kemp`, `paid_by_user_id: usr-1785511589441-3fvgv`, `category: lodging`, linked to splits `spl-1793468636871-ioshc` ($183.22 USD) and `spl-1793468636925-hs8y2` ($183.21 USD).

### 11.2 Hotel Altus Palace Wrocław
- Document Record (`wayfinder_documents`): `id: doc-altus-palace-wroclaw`, `original_filename: Hotel_Altus_Palace_Wroclaw_Confirmation.pdf`, `storage_status: imported`, `processing_status: imported`.
- Itinerary Record (`wayfinder_itinerary_items`): `id: itin-altus-palace-wroclaw`, `item_type: hotel`, `title: Altus Palace Wrocław 5-Star Stay (Check-in)`, `local_date: 2026-12-07`, `local_time: 15:00`, `end_date: 2026-12-09`, `end_time: 11:00`, `source_document_id: doc-altus-palace-wroclaw`.
- Expense Record (`wayfinder_expenses`): `id: exp-altus-palace-wroclaw-hotel`, `amount_original: 2400.00`, `currency_original: PLN`, `amount_usd: 600.00`, `paid_by_name: Jonathan Kemp`, `category: lodging`, linked to splits `spl-altus-wroc-1` (1,200.00 PLN) and `spl-altus-wroc-2` (1,200.00 PLN).

### 11.3 Hotel Brovaria Poznań
- Document Record (`wayfinder_documents`): `id: 266f700b-0004-444c-915b-af303a822083`, `original_filename: confirmation of payment.pdf`, `safe_display_name: BROVARIA Room reservation (confirmation of payment.pdf)`, `storage_status: imported`, `processing_status: imported`.
- Itinerary Record (`wayfinder_itinerary_items`): `id: e7cbb11e-a89d-4546-8f6a-f0675f8f9749`, `item_type: hotel`, `title: Hotel Brovaria Poznań (Room Reservation)`, `local_date: 2026-12-09`, `local_time: 15:00`, `end_date: 2026-12-10`, `source_document_id: 266f700b-0004-444c-915b-af303a822083`.
- Expense Record (`wayfinder_expenses`): `id: exp-brovaria-hotel-poznan`, `amount_original: 450.00`, `currency_original: PLN`, `amount_usd: 112.50`, `paid_by_name: Jonathan Kemp`, `category: lodging`, linked to splits `spl-brovaria-1` (225.00 PLN) and `spl-brovaria-2` (225.00 PLN).

### 11.4 Inbound Transatlantic Flights
- Document Record: `ea78634a-eaa9-46e8-b40c-b3703bb6e2ca` (`Poland_Delta.pdf`).
- Itinerary Record: `471a82a3-2251-4d01-a308-a8f084b6108a` (`Flight: ATL to KRK`).
- Expense Record: `exp-delta-flight-dl9208`, `amount_original: 1980.00`, `currency_original: USD`, `amount_usd: 1980.00`, `paid_by_name: Ronnie Few`, `paid_by_user_id: usr-7cfbdbd4-f1f2-4853-915c-2addcdd58fa8`, linked to splits for Jon Kemp (`usr-1785511589441-3fvgv`, `$990.00 USD`) and Ronnie Few (`usr-7cfbdbd4-f1f2-4853-915c-2addcdd58fa8`, `$990.00 USD`).

### 11.5 Auschwitz & Wieliczka Guided Excursion
- Document Record: `doc-gyg-7vkk692wy` (`GetYourGuide_Ticket_GYG7VKK692WY.pdf`).
- Itinerary Record: `5263ea74-fc84-4b85-8f9d-9d5179e7f292` (`GetYourGuide: Auschwitz-Birkenau & Wieliczka Salt Mine Tour`).
- Expense Record: `exp-gyg-7vkk692wy`, `amount_original: 284.76`, `currency_original: USD`, `amount_usd: 284.76`, linked to splits `split-gyg-1` and `split-gyg-2` ($142.38 USD each).
---

## 12. Offline Mutation Queue State & Idempotency Governance

Governs the state transitions, local storage contracts, and replay guarantees for offline operations:

### 12.1 Client IndexedDB Object Store Schema (`mutation_queue`)
- Database: `wayfinder_offline_docs`, Version: `2`.
- Object Store: `mutation_queue` with keyPath `id`.
- Indexes:
  - `idx_status`: Bounded lookup for mutations matching `pending`, `replaying`, `failed`, or `completed`.
  - `idx_createdAt`: Ascending timestamp sort ensuring deterministic First-In-First-Out (FIFO) replay.

### 12.2 Mutation Record Schema
Each queued mutation record comprises:
- `id`: Client-generated unique identifier (`mut-<timestamp>-<random>`).
- `idempotencyKey`: UUIDv4 header value transmitted via `X-Idempotency-Key` to guarantee idempotency across multiple delivery attempts.
- `url`: Target endpoint URL (e.g. `/api/wayfinder/packing/item-123`).
- `method`: Mutating HTTP method (`POST`, `PUT`, `DELETE`, `PATCH`).
- `headers`: Key-value map of outbound HTTP headers.
- `body`: Serialized JSON payload string or null.
- `entityType`: Domain identifier (`packing_item`, `expense`, `document_field`, `import_job`).
- `entityId`: Associated entity identifier for UI display.
- `action`: Human-readable mutation description (`toggle_packed`, `add_expense`, `update_quantity`).
- `status`: Lifecycle stage (`pending` -> `replaying` -> `completed` / `failed`).
- `attempts`: Integer tracking retry attempts (default: 0).
- `lastError`: Error message captured from failed network response.
- `createdAt`: ISO 8601 creation timestamp.
- `syncedAt`: ISO 8601 completion timestamp.

### 12.3 DOM Event Bus Contracts
- `wayfinder:queue-updated`: Dispatched with `{ count, mutations }` when items are enqueued, removed, or state transitions occur.
- `wayfinder:sync-start`: Dispatched when the background replay processor begins draining pending items.
- `wayfinder:sync-complete`: Dispatched with `{ syncedCount, failedCount, remainingCount }` upon queue drain completion, triggering automatic component data refreshes.
- `wayfinder:mutation-synced`: Dispatched with `{ mutation, result }` when an individual mutation is successfully delivered to the Cloudflare edge.

---

## 13. Gemini Extraction Job State & Schema Normalization

Tracks structured extraction metadata, prompt generation, and review validation across both file uploads and inbound forwarded emails:

### 13.1 Extraction Entity Lifecycle
1. `pending`: Document or email attachment registered in `wayfinder_documents` and `wayfinder_extraction_jobs`.
2. `processing`: Serverless Gemini 2.5 Flash / 3.8 Flash REST extraction actively running.
3. `ready_for_review`: Structured fields populated into `wayfinder_extracted_fields` and awaiting traveler confirmation.
4. `approved`: Fields verified; verified itinerary record written to `wayfinder_itinerary_items` and document status updated to `imported`.
5. `rejected`: Extraction dismissed; job marked `rejected` without polluting itinerary schedules.

### 13.2 Normalized Extraction Payload
The structured JSON output produced by `gemini-parser.js` adheres to:
- `item_type`: enum [`flight`, `rail`, `hotel`, `excursion`, `restaurant`, `transport`, `other`]
- `title`: String descriptor (e.g. "PKP Intercity 13100: Wrocław Główny -> Poznań Główny")
- `provider`: Service provider or operator name (e.g. "PKP Intercity", "Delta Air Lines", "Hotel Altus Palace")
- `confirmation_number`: Booking confirmation code or PNR
- `start_date`: ISO date `YYYY-MM-DD`
- `start_time`: 24-hour time `HH:MM`
- `end_date`: Optional ISO date `YYYY-MM-DD`
- `end_time`: Optional 24-hour time `HH:MM`
- `location`: Street address or venue coordinates
- `origin`: Departure station / airport IATA code
- `destination`: Arrival station / airport IATA code
- `price`: Total monetary amount
- `currency`: ISO 4217 currency code (`PLN`, `USD`, `EUR`, `GBP`)
- `seat`: Coach, seat number, or platform
- `purchase_site`: Booking platform or website (e.g. `Booking.com`, `Hotels.com`, `Delta.com`, `PKP Intercity`, `GetYourGuide`, `On-Site`)
- `payment_method`: Method or card used for payment (e.g. `Visa`, `Mastercard`, `American Express`, `Apple Pay`, `PayPal`, `Cash`)
- `notes`: Human-readable summary of cancellation policies, pickup directions, or baggage limits
- `confidence`: enum [`high`, `medium`, `low`]

---

## 14. Document Cascade Deletion & Purge Lifecycle

To allow travelers to remove erroneously imported documents (e.g., incorrect dates, mismatched venues, or botched OCR scans) and re-import cleanly without duplicate file hash collisions:

### 14.1 Cascading Purge Sequence (`DELETE /api/wayfinder/documents/:id`)
When a document deletion is requested by the document owner or journey participant:
1. `wayfinder_expense_splits`: Removes all split allocations linked to child expenses of the document (`DELETE FROM wayfinder_expense_splits WHERE expense_id IN (SELECT id FROM wayfinder_expenses WHERE document_id = ?)`).
2. `wayfinder_expenses`: Deletes all expense ledger records created from this document (`DELETE FROM wayfinder_expenses WHERE document_id = ?`).
3. `wayfinder_itinerary_items`: Deletes all itinerary bookings generated from this document (`DELETE FROM wayfinder_itinerary_items WHERE source_document_id = ?`).
4. `wayfinder_extracted_fields`: Clears all parsed field records (`DELETE FROM wayfinder_extracted_fields WHERE document_id = ?`).
5. `wayfinder_extraction_jobs`: Clears extraction processing jobs (`DELETE FROM wayfinder_extraction_jobs WHERE document_id = ?`).
6. `wayfinder_documents`: Hard deletes the document row (`DELETE FROM wayfinder_documents WHERE id = ?`).
7. IndexedDB Binary Purge: Removes the cached PDF or image blob from local browser storage via `documentStorage.deleteDocument(docId)`.

### 14.2 Hash Lock Release & Re-Import Capability
Because `wayfinder_documents` enforces SHA-256 file hash checks (`file_hash`) to avoid duplicate uploads, hard deletion purges the hash record from D1. This allows the traveler to immediately re-upload the same document or an amended copy with zero "duplicate document" blocks.

### 14.3 Document Renaming State Lifecycle (`PUT` / `PATCH /api/wayfinder/documents/:id`)
Allows travelers to edit the display title of stored travel documents:
1. Client Mutation: Dispatched via `renameDocument(docId, newTitle, journeyId)` in `WayfinderContext.jsx` with `{ safe_display_name: newTitle }`.
2. D1 Update: Edge worker updates `wayfinder_documents.safe_display_name` and logs the previous and new title in `wayfinder_audit_events`.
3. Optimistic State Propagation: Instantly updates local `documents` state in context and triggers background refreshes for all itinerary and document views.
4. Static Fallback Protection: Strict heuristic boundaries ensure that renaming or viewing documents never causes non-Altus lodging to resolve to `Hotel_Altus_Palace_Wroclaw_Confirmation.pdf`.

## 15. Extraction Job Execution State & Approval Re-Sync

Governs the state transitions, foreign key alignment, and ledger synchronizations when travel confirmation fields are extracted, edited, and approved via [import-jobs.js](file:///e:/TechTrekGT/wayfinder/functions/api/wayfinder/import-jobs.js):

### 15.1 Atomic Extracted Fields Mutation State
- Extracted fields storage in `wayfinder_extracted_fields` executes atomically:
  - Both `/parse` (serverless extraction) and `/fields` (client-side extraction) combine `DELETE FROM wayfinder_extracted_fields WHERE document_id = ?` and new `INSERT` statements into a single Cloudflare D1 `env.DB.batch([deleteStmt, ...stmts])`.
  - Guarantees zero orphaned rows or empty states if an error occurs mid-operation.
  - Sensitive field filtering is normalized (`isSensitiveField`), allowing `payment_method` while stripping card numbers, CVVs, and passport IDs.

### 15.2 Target Item Foreign Key State Alignment
- Approval route (`action === 'approve'`) checks for existing items by `source_document_id`:
  - `targetItemId = existingItem ? existingItem.id : generateId();`
  - Re-approving an already imported document performs an `UPDATE` on `wayfinder_itinerary_items` instead of an `INSERT`.
  - `targetItemId` is consistently bound to `wayfinder_expenses.itinerary_item_id`, `wayfinder_audit_events`, and the response JSON (`itinerary_item_id: targetItemId`), eliminating detached or phantom foreign keys.

### 15.3 Re-Approval Expense Synchronization & 50/50 Split Rounding
- When a document includes a parsed cost (`total_cost`, `cost`, `price`, `amount`):
  - Split rounding avoids penny loss on odd amounts:
    - `split1 = Math.floor((parsedCost.amount / 2) * 100) / 100` (assigned to user / payer)
    - `split2 = Number((parsedCost.amount - split1).toFixed(2))` (assigned to Ronald Milton Few)
    - Invariant: `split1 + split2 === parsedCost.amount` strictly holds across all amounts.
  - Initial Approval: Inserts `wayfinder_expenses` and two `wayfinder_expense_splits` rows.
  - Re-Approval: When `existingExpense` exists for the document, an `UPDATE` statement updates `wayfinder_expenses` (`amount_original`, `currency_original`, `description`, `purchase_site`, `payment_method`) and updates both `wayfinder_expense_splits` rows with recalculated split amounts, ensuring traveler price edits propagate to the shared ledger.

## 16. Edge API Hardening & State Mutation Invariants

Governs the state invariants, atomic transaction guarantees, and edge lifecycle contracts across Wayfinder backend services:

### 16.1 Shared Journey Resolution & Expense Normalization
- Journey Lookup Invariant:
  - Approval and budget queries resolve journeys using `(journey_id = ? OR journey_id = ?)` against both `journey.id` and `journey.slug`, with fallback to the platform default `poland-christmas-2026`.
- Amount USD Normalization:
  - Both `import-jobs.js` and `expenses.js` compute and persist `amount_usd` upon creation and edit (`parsedCost.amount` for USD, `Math.round((amount / 4.0) * 100) / 100` for PLN, `Math.round((amount * 1.08) * 100) / 100` for EUR), preventing imported ledger items from classifying as unpriced items in `budget.js`.
  - Ledger queries in `budget.js` surface shared expenses where the user has an assigned split in `wayfinder_expense_splits`, ensuring companion expenses are accounted for.

### 16.2 Atomic Mutation Batch Invariants
- All multi-statement write operations across `expenses.js` (`POST /preset`, `POST /expenses`, `PUT /expenses/:id`, `DELETE /expenses/:id`, `DELETE /settle`) execute via atomic `env.DB.batch(stmts)`.
- Eliminates orphaned split records or partial state transitions on network or database exceptions.
- Preset seeding checks existing descriptions (`SELECT description FROM wayfinder_expenses WHERE journey_id = ? OR journey_id = 'poland-christmas-2026'`), executing insert batches only for novel entries.

### 16.3 Inbox Lifecycle & Calendar Rollover Invariants
- Email Inbox State:
  - When provisioning an inbox via `POST /api/wayfinder/email-inboxes`, existing soft-deleted records (`is_active === 0`) are reactivated to `is_active = 1` in D1, restoring email forwarding without violating the unique `(user_id, journey_id)` database constraint.
- RFC 5545 Chronological Invariant:
  - The calendar generator applies `addMinutesWithDate(dateStr, timeStr, minsToAdd)` across scheduled activities, flight arrivals, hotel check-in/out, and private items.
  - Invariant: `DTEND >= DTSTART` strictly holds even when activities or bookings cross midnight (advancing `endDate` via `addDays(dateStr, Math.floor(total / 1440))`).

### 16.4 API Key Connectivity & Parsing Authentication Invariants
- API Key Connectivity Invariant:
  - `isApiKeyConnected(env)` checks `GEMINI_API_KEY`, `GOOGLE_API_KEY`, or `GOOGLE_MAPS_API_KEY` for non-empty string content.
  - In `callGeminiRestApi`, requests missing a valid API key throw an explicit error before initiating any network `fetch`.
  - Default model targets `gemini-3.5-flash` with `env.GEMINI_MODEL` override for current Google Generative Language API compatibility.
- Authenticated Parser Gating:
  - Gemini extraction in `parseBookingDocument` executes only when both `isApiKeyConnected(env)` and `user?.userId` are present.
  - If unauthenticated or if the API key is disconnected, Gemini calls are bypassed and execution gracefully falls back to `heuristicParseDocument` with structured warning logs, guaranteeing zero 500 crashes or leaked exceptions to clients.
- Production Secret Deployment:
  - `GEMINI_API_KEY` is persisted in local development via `.dev.vars` and provisioned to Cloudflare Workers production environment via `wrangler secret put GEMINI_API_KEY`.

### 16.5 Account-Level API Key Entitlements & Administrative Governance
- Database Column Extension (`users.api_key_enabled`):
  - Extends the shared platform `users` table with `api_key_enabled INTEGER NOT NULL DEFAULT 0`.
  - Administrator accounts (`role = 'admin'` or `is_admin = 1`) possess default entitlement to the API key.
- Parser Entitlement Gating Invariant:
  - In `gemini-parser.js`, before initiating any Gemini REST API request, the engine validates that the user is authenticated AND `api_key_enabled === 1` in D1 (or `isAdmin` is true).
  - Unentitled accounts trigger a structured log warning and immediately fall back to local heuristic extraction, preventing unauthorized consumption of Gemini tokens while maintaining flawless user experience.
- Session Claims & Auth Serialization:
  - `me.js` and `login.js` query and serialize `isAdmin` and `apiKeyEnabled` into public user payloads and JWT tokens, providing consistent client state across the application lifecycle.
- Real-Time Admin State Mutation:
  - `POST /api/wayfinder/admin/user-api-access` updates `api_key_enabled` in D1 with atomic validation.
  - `POST /api/wayfinder/admin/user-status` updates user status (`Active`/`Suspended`) and bumps `token_version` on suspension to revoke active sessions.

### 16.6 Layout, Navigation & Coordinate Invariants
- Fixed Navigation Anchor Invariant:
  - `Layout.jsx` enforces `sticky top-0 z-50 bg-slate-950/95 backdrop-blur-xl border-b border-[#b48214]/30 shadow-xl` without CSS transforms or intermediate overflow scroll contexts, locking navigation to the viewport top across all pages.
- Overflow Clipping Boundary:
  - The root layout container applies `overflow-x-clip flex-1` rather than `overflow-x-hidden`. This prevents Blink/WebKit from instantiating an internal scroll container trap that miscalculates child sticky offsets.
- Sub-Toolbar In-Flow Invariant:
  - In `PrivateHub.jsx`, the journey sub-toolbar resides directly in document flow (`relative z-20 w-full`) without child `sticky top-14` positioning. This prevents coordinate displacement inside `<main>`, guaranteeing gap = 0.0px directly against the sticky main navbar.
- Day Header Sticky Realignment:
  - In both `ItineraryView.jsx` and `PolandLanding.jsx` (`JourneyStopSchedule`), daily timeline headers specify `sticky top-14 sm:top-16 z-20 bg-slate-950/95 backdrop-blur-md` matching the main navbar height (`h-14 sm:h-16`). Each day's schedule items are enclosed in a `relative space-y-4` container, and the parent stop card container omits `overflow-hidden`, preserving viewport scroll context and ensuring natural CSS sticky replacement as successive days scroll into view.

### 16.7 Public Schedule Isolation & Unauthenticated Data Invariants
- Public State Boundary:
  - The static POI catalog (`polandJourney.itinerary`) must never contain personal booking confirmations, passenger identities, or booking reference codes.
  - Public timeline events for transit arrival and departures describe destination milestones ("Target Arrival: Kraków Airport (KRK)", "Morning Departure: Gdańsk (GDN) -> Amsterdam (AMS)") with public badges.
- Timeline Overlay State:
  - `buildUnifiedDayTimeline(dayItem, dayPrivate, dayAccommodations, isAuthenticated)` dynamically upgrades public flight events to confirmed personal itineraries and injects private D1 records only when `isAuthenticated === true`.
  - When `isAuthenticated === false`, `dayPrivate` and `dayAccommodations` are forced to empty collections (`[]`), ensuring unauthenticated visitors cannot access private reservations.
- Document Vault & Asset Verification Invariant:
  - `DocumentViewerModal` checks `isAuthenticated` in both `useEffect` (short-circuiting lookups when unauthenticated) and render (`if (!isOpen || !isAuthenticated) return null;`), and every parent modal mount (`PolandLanding`, `ItineraryView`, `CityOverviewTab`, `CityHotelsTab`, `RouteVisualization`, `PrivateBookingCard`) is similarly gated by `isAuthenticated`.
  - Unauthenticated DOM surfaces strip all links to `/private/documents`, `/private/packing`, PKP/Delta document buttons, `Conf: GUDI3J`, `WN 71563945`, and clickable `isTravelCard` handlers (`BottomTabBar` swaps Hub for Sign In; `PracticalPage` swaps checklist link for Sign In; `PrivateBookingCard` returns `null` after hooks).
  - Static PDF fallback resolution uses the strict `BUNDLED_STATIC_PDFS` allowlist (`Poland_Delta.pdf`, `GetYourGuide_Ticket_GYG7VKK692WY.pdf`, `Hotel_Altus_Palace_Wroclaw_Confirmation.pdf`) and performs `HEAD` `content-type` checks (rejecting `text/html` SPA fallback responses) in `DocumentViewerModal` and `DocumentCenter.openPdfPreview`. The `<iframe>` only mounts when `!embedError && Boolean(fileUrl)`.
- Protected Route & Deep-Link Resolution Invariant:
  - `App.jsx` preserves mixed-case segments (`rawNormalizedPath`) and wraps all `/private*`, `/documents*`, `/Poland-2026/docs/*`, `/itinerary`, `/timeline`, `/expenses`, `/budget`, `/ledger`, `/packing`, `/gmail-callback`, and `/admin` (`requireAdmin`) views inside `<ProtectedRoute>`.
  - `ProtectedRoute` waits on `AuthContext.isLoading` before prompting unauthenticated sign-in once per route entry (and `AdminView` awaits `authLoading` before calling `fetchStats()`), eliminating spurious 401 calls and raw 404s.
  - `PrivateHub` extracts `:docId` / `?doc=` and passes `initialDocId` to `DocumentCenter`, which matches by vault `id`, filename, or title and surfaces a dismissible `missingDocNotice` banner when no matching vault item exists.
- Calendar Sync Authentication Gating Invariant:
  - `CalendarSubscribeModal` requires `isAuthenticated === true` (`if (!isOpen || !isAuthenticated) return null;`), preventing unauthenticated initialization or feed token retrieval.
  - Cloudflare edge worker route `GET /api/wayfinder/calendar/export.ics` enforces `requireAuth` (`if (!auth.ok) return auth.error;`), restricting .ics snapshot downloads to authenticated sessions.
- Schedule Stop Scope Invariant:
  - `JourneyStopSchedule` resolves `isAuthenticated` from props and context fallback, guaranteeing safe evaluation of `dayPrivate` and `dayAccommodations` across both authenticated and unauthenticated rendering paths with zero undefined reference exceptions.

### 16.8 Deep-Linking, Smooth Auto-Scroll & Navigation State Invariants
- Deterministic DOM Identifier Invariant:
  - All sights in `mustSee` and all markets in `markets` across all 5 itinerary cities (Kraków, Wrocław, Poznań, Toruń, Gdańsk) must possess unique, explicit, kebab-case `id` strings matching destination hashtag targets in `itineraryTimeline.js`.
  - Cards render with `id={sight?.id}` / `id={market.id}` and `scroll-mt-36` to ensure the viewport clears fixed sticky headers (56px navbar + sticky sub-toolbar).
- Deep-Link Scroll Preemption Invariant:
  - In `CityPage.jsx`, `useLayoutEffect` strictly checks `if (typeof window !== 'undefined' && window.location.hash) return;`.
  - Generic sub-page header scroll animations are bypassed whenever a hash is present in the URL, granting exclusive control to the target tab component's smooth scrolling logic.
- Target Highlight Lifecycle:
  - When a target hash (`#targetId`) or query parameter (`?sight=...`, `?market=...`) is detected upon mount or `hashchange`, the target DOM node is smoothly scrolled to `block: 'center'`.
  - The node receives transient highlight styling (`ring-4 ring-amber-400 shadow-[0_0_35px_rgba(245,158,11,0.8)]`).
  - An unmount/cleanup timer removes the ring after exactly 3500ms to restore default card styling without polluting DOM state.
- Market Grid Mounting Invariant:
  - When deep-linking to an individual Christmas market, `CityMarketsTab.jsx` automatically sets `activeMarketTab = 'all'`, ensuring all market articles are rendered into the DOM before `document.getElementById` executes.
- Geographic Turn-by-Turn Routing Invariant:
  - All direct navigation anchors (`MustSeeCard`, `CityMarketsTab`, `ItineraryView`, `PolandLanding`) generate Google Maps URL strings with fully qualified query parameters (`https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(`${venueLocation}, ${cityName || 'Poland'}`)}`).
  - Appending the explicit city name prevents Google Maps from resolving identical street names in foreign jurisdictions.

### 16.9 Compact Tile Geometry & Action Footer Invariants
- Tile Viewport Fitting Invariants:
  - Attraction card hero images maintain responsive heights (`h-36 sm:h-40 md:h-44`) to cap card vertical dimensions at <= 500px, allowing complete tiles to remain in the active desktop and laptop viewport alongside top navigation and routing tools.
  - Attraction descriptions are strictly clamped to `line-clamp-3` to prevent variable multiline text from skewing grid row alignment or causing card overflow.
- 2-Column Action Footer Invariant:
  - Action button containers across attraction (`MustSeeCard`), dining (`CityFoodTab`), and venue (`CityLgbtqTab`) cards must maintain a 2-column responsive grid layout (`grid grid-cols-2 gap-2`).
  - Truncation classes (`truncate`) are prohibited on action button labels (`Website`, `Directions`, `View on Map`, `+ Itinerary` / `Saved`), guaranteeing full text visibility without ellipsis clipping across all card widths.
  - When unauthenticated, the secondary action ("View on Map") spans full width (`col-span-2`) to maintain balanced grid geometry.


### 16.10 Shared Agenda Invite & Share State

- Tables (`schema-wayfinder.sql`, also created idempotently at runtime by `ensureShareTables` in `functions/utils/agendaAccess.js`): `wayfinder_agenda_invites` (`id`, `agenda_id`, `invited_email` NOCASE, `role`, `token_hash` UNIQUE, `status` pending|accepted|revoked, `invited_by`, `created_at`, `expires_at`, `accepted_at`, `accepted_by`) and `wayfinder_agenda_shares` (`agenda_id`, `user_id`, `role`, `invite_id`, UNIQUE(`agenda_id`,`user_id`)).
- Raw invite tokens are never persisted. The client stores a pending token only in `sessionStorage` key `wf_pending_invite` (not an auth token) until claimed.
- `PrivateHub` & `WayfinderContext` state: `agendaAccess` object `{ role, permissions, loaded }` (from `GET /agendas/poland-christmas-2026/access`) drives collaborator access across Itinerary, Packing, Expense Ledger, and Documents. Linked collaborator accounts have access scoped by their capability matrix. `canShare` (owner/admin) controls collaborator invite modal access.
- `journeys.js` list/detail also return agendas shared with the caller.

### 16.11 Multi-User Tenant Isolation & Access Control Invariants

- Canonical Access Resolution Invariant:
  - Caller role must resolve deterministically via `resolveAgendaAccess(env, ref, user)` to one of: `owner`, `admin`, `editor`, `viewer`, or `none`.
  - Unaffiliated authenticated users with no membership row in `wayfinder_agenda_shares` and no ownership of `wayfinder_journeys` resolve strictly to `role: 'none'`.
- Cryptographic Ownership Invariant:
  - Implicit ownership by previous inviters (`invited_by`) is strictly prohibited.
  - Ownership is rooted in `wayfinder_journeys.created_by = user.userId` (or platform administrator status verified via `users.is_admin = 1`).
  - Journey record `'poland-christmas-2026'` is relationally owned by primary administrator ID `'usr-1785511589441-3fvgv'`.
- Sensitive Data Boundary Invariant:
  - Document vaults (`documents.js`), Expense Ledgers (`expenses.js`), Aggregated Budgets (`budget.js`), and Extraction Jobs (`import-jobs.js`) require `canViewSensitive(role)` (`owner`, `admin`, or `editor`). SQL fallback filters in `documents.js` and `import-jobs.js` accept `role IN ('admin', 'editor')`.
  - Cross-user document `DELETE`, agenda sharing (`agenda-shares.js`), and email inbox provisioning (`email-inboxes.js`) remain restricted to `canManage(role)` (`owner` or `admin`).
  - `viewer` and `none` callers querying sensitive endpoints receive HTTP 403 Forbidden.
  - Naive fallbacks matching `journey.visibility !== 'public'` or hardcoded `OR journey_id = 'poland-christmas-2026'` are prohibited on all sensitive queries.
- Accommodations Data Sanitization Invariant:
  - Accommodations endpoint requires `isMember(role)`. Non-members receive an empty list (`[]`).
  - For `viewer` callers (`!canViewSensitive(role)`), financial costs (`total_cost`, `currency`), and source document metadata (`source_document_id`, `filename`, `safe_display_name`, `mime_type`) are scrubbed to `null`; `owner`, `admin`, and `editor` receive full fields.
- Client-Side Isolation, Mobile Hub Routing & Expense Identity Invariant:
  - `WayfinderContext` state hooks (`fetchDocuments`, `fetchJobs`) are gated on `agendaAccess.permissions.documents`. Unauthorized (`viewer` / `none`) accounts never query or store private documents in client state.
  - `PrivateHub` propagates `agendaRole` to `PackingManager`, `ExpenseLedger`, and `DocumentCenter`, and `BookingImportChannels` only queries `/api/wayfinder/email-inboxes` when `agendaAccess.permissions.share` is true.
  - `BottomTabBar` routes mobile **Hub** taps to `${BASE}/private/documents` for `permissions.documents`, `${BASE}/private/packing` for `viewer`, and `${BASE}/private` for `none`. `Layout` mobile header and `SettingsModal` provide Sign Out access across all authenticated roles.
  - `PersonBreakdownPanel` matches `"You"` strictly via `person.id === currentUserId` without hardcoded name string checks.
  - If `role === 'none'`, `PrivateHub` renders `NoAccessPanel` and unmounts all private subviews (`ItineraryView`, `DocumentCenter`, `ExpenseLedger`, `PackingManager`).
  - Unpermitted deep link paths are intercepted and replaced with `/private`, rendering an explanatory notice.

### 16.12 Email Verification State & Invariants (`email_verifications`)

- Table Schema (`personal-budget-db`):
  - `email_verifications` (`id` TEXT PRIMARY KEY, `user_id` TEXT NOT NULL, `email` TEXT NOT NULL, `token` TEXT NOT NULL, `expires_at` INTEGER NOT NULL, `used` INTEGER NOT NULL DEFAULT 0, `attempts` INTEGER NOT NULL DEFAULT 0, `created_at` INTEGER NOT NULL).
- Verification Token Hashing Invariant:
  - Tokens are stored as SHA-256 HMAC digests using message format `verify:${cleanEmail}:${verificationCode}` signed with `CODE_HMAC_SECRET || JWT_SECRET`. Plaintext verification codes are never stored.
- Sign In Gating Invariant:
  - `POST /api/auth/login` checks `user.email_verified === 1 || Boolean(user.email_verified_at)`.
  - Accounts with `email_verified = 0` are denied session issuance with HTTP 403 and `code: 'EMAIL_VERIFICATION_REQUIRED'`.
- Code Lifecycle & Invalidation:
  - Verification codes expire after exactly 24 hours (`now + 86,400,000ms`).
  - After 5 invalid attempts, the verification record is marked `used = 1` to prevent brute force discovery.
  - Resending verification code invalidates all prior unconsumed codes for that user/email before inserting a new record.

### 16.13 Admin Dashboard Trip Collaboration State & Invariants

- Dual Role Invariant:
  - Platform administrator status is strictly read from `users.role = 'admin'` or `users.is_admin = 1`.
  - Trip collaborator role is read from `wayfinder_agenda_shares.role` (`viewer`, `editor`, `admin`), or `'owner'` if `wayfinder_journeys.created_by = user.id`.
  - Administrative endpoints never overwrite platform role when updating trip collaborator membership, nor vice versa.
- Trip Membership Mutation Invariant (`POST /api/wayfinder/admin/trip-membership`):
  - Validates `role` in `['viewer', 'editor', 'admin', 'none', 'unaffiliated']`.
  - When `role` is `'none'` or `'unaffiliated'`, atomically deletes the collaborator from `wayfinder_agenda_shares` and records an `admin_unaffiliate_trip_user` audit event.
  - Prohibits demoting or altering the permissions of the trip owner (`journey.created_by === userId`).
  - Upserts into `wayfinder_agenda_shares` with `ON CONFLICT(agenda_id, user_id) DO UPDATE SET role = excluded.role`.
- Collaborator Disconnection Invariant (`POST /api/wayfinder/admin/trip-membership/remove`):
  - Deletes matching `(agenda_id, user_id)` from `wayfinder_agenda_shares`.
  - Prohibits disconnecting the trip owner.
- Platform Role Modification Invariant (`POST /api/wayfinder/admin/user-role`):
  - Accepts `role` in `['admin', 'user']` and synchronizes `users.role` and `users.is_admin`.
  - Strictly prevents callers from demoting their own active platform admin account (`userId === user.userId`).

### 16.14 Account Deletion State & Invariants

- Atomic Cascading Purge (`deleteUserAccount`):
  - Execution runs strictly inside a single `env.DB.batch(stmts)` array, guaranteeing all statements commit atomically or rollback completely on error.
  - Clears `wayfinder_agenda_shares`, `wayfinder_agenda_invites`, `email_verifications`, `password_resets`, `wayfinder_calendar_tokens`, `wayfinder_packing_items`, `wayfinder_expense_splits`, `wayfinder_expense_settlements`, `wayfinder_email_inboxes`, `wayfinder_gmail_connections`, `wayfinder_extracted_fields`, `wayfinder_extraction_jobs`, `wayfinder_documents`, and `wayfinder_expenses`.
  - Preserves Public Guide Continuity: If the deleted user created system journeys (e.g., `poland-christmas-2026`), `wayfinder_journeys.created_by` is safely updated to `'system'` rather than cascaded or deleted, preventing loss of platform-wide itineraries.
- Session Invalidation Invariant:
  - Whenever an account is deleted (either via self-service `/api/auth/delete-account` or an administrator deleting their own account via `/api/wayfinder/admin/user-delete`), the response MUST return `Set-Cookie: auth_token=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`.
- Audit Logging Invariant:
  - Account deletion records an immutable audit event in `wayfinder_audit_events` with `action = 'account_deleted'` capturing `deletedUserId`, `deletedEmail`, and `isSelf`.

### 16.15 Transactional Email & Modal Viewport Invariants

- Cloudflare Email Routing Configuration Invariant:
  - The canonical sender address for Wayfinder transactional emails is bound to `noreply@techtrekgt.com` via `wrangler.jsonc` `MAIL_FROM` variable.
  - Workers use the `SEND_EMAIL` binding with native `EmailMessage` and base64 RFC 5322 MIME encoding.
  - Gating endpoints (`/api/auth/register`, `/api/auth/resend-verification`) never suppress mail delivery errors; non-zero delivery failures bubble up as explicit errors or warnings.
- Viewport & Stacking Invariant:
  - Authentication modal (`AuthModal.jsx`) maintains an invariant `z-[100]` stacking index, strictly superseding the `sticky top-0 z-50` navigation header.
  - Modal dialog frame enforces `max-h-[85vh]` with `shrink-0` header/footer anchors and an internal `overflow-y-auto` scroll container, preventing title clipping across all device viewports.

### 16.16 D1 Write-Volume Governance & Idempotency Invariants

- Isolate-Scoped DDL Singleton Invariant:
  - Runtime schema helpers (`ensureTables` in `expenses.js`, `ensureTable` in `packing.js`, `ensureCalendarTable` in `calendar.js`, and `ensureShareTables` in `agendaAccess.js`) cache completion state in isolate-scoped flags (`tablesReady`, `packingTableReady`, `calendarTableReady`) with in-flight promise locks (`tablesInitPromise`, `packingTablePromise`, `calendarTablePromise`, `shareTablesPromise`).
  - `ALTER TABLE` statements are strictly prohibited on request hot paths.
  - `GET` handlers never proactively invoke DDL helpers; DDL only executes on write requests (`POST`, `PUT`, `DELETE`) or if a `SELECT` throws `no such table`.
- Read-Only `GET` Invariant:
  - `GET /api/wayfinder/import-jobs/:doc_id` never inserts into `wayfinder_extraction_jobs` or `wayfinder_extracted_fields`; missing records are synthesized as virtual preview objects (`virtual-job-*`, `virtual-fld-*`) until a user-initiated `POST` or `PUT` mutation occurs.
  - `GET /api/wayfinder/calendar/feed/:token.ics` throttles `poll_count` and `last_polled_at` updates to once per 6-hour window per token (`6 * 60 * 60 * 1000` ms).
- Idempotent Batch & Client Mutation Invariants:
  - `POST /api/wayfinder/packing` (`action: 'apply_preset'`) deduplicates preset items by `(category, name)` before executing `env.DB.batch`.
  - `PUT /api/wayfinder/expenses/:id` diffs incoming split allocations against existing `wayfinder_expense_splits` rows and omits `DELETE` + `INSERT` statements when unchanged.
  - `handleInboundEmail` (`email-worker.js`) deduplicates against `wayfinder_itinerary_items` by `confirmation_number` or `(title, local_date)` prior to executing the 16-row batch insert.
  - Client-side `PackingManager.jsx` debounces per-item `PUT` updates by 400ms, and `mutationQueue.js` drops failed offline mutations after 5 failed attempts (`nextAttempts >= 5`).

### 16.17 Dedicated Database (`wayfinder-db`) & Relational Normalization Invariants

- Database Isolation Invariant:
  - Wayfinder binds `env.DB` exclusively to `wayfinder-db` (`f95ad16e-8b63-419e-b828-d749b6fdd8f1`) in `wayfinder/wrangler.jsonc`.
  - All 22 schema tables (`users`, `email_verifications`, `password_resets`, `wayfinder_journeys`, `wayfinder_destinations`, `wayfinder_itinerary_items`, `wayfinder_documents`, `wayfinder_document_blobs`, `wayfinder_extraction_jobs`, `wayfinder_extracted_fields`, `wayfinder_expenses`, `wayfinder_expense_splits`, `wayfinder_expense_settlements`, `wayfinder_audit_events`, `wayfinder_email_inboxes`, `wayfinder_gmail_connections`, `wayfinder_packing_items`, `wayfinder_calendar_tokens`, `wayfinder_agenda_invites`, `wayfinder_agenda_shares`, `wayfinder_bookmarks`, `wayfinder_timeline_orders`) reside in `wayfinder-db` (with `ensureDocumentBlobsTable`, `ensureBookmarksTable`, and `ensureTimelineOrdersTable` guarding write paths while `migrations/001_fix_fks_and_document_blobs.sql` remains pending on remote due to CLI OAuth `[code: 7403]`).
- Normalized Itinerary Columns Invariant:
  - Structured booking attributes (`supplier`, `confirmation_number`, `booking_reference`, `origin`, `destination`, `room_type`, `seat`, `guests`, `tickets`, `language`, `duration`, `pickup_window`, `bag_restriction`, `mobile_ticket_url`, `activity_details_url`, `import_source`) are persisted as typed scalar columns on `wayfinder_itinerary_items` in addition to human-readable summary lines in `notes`.
  - `sanitizeItem` (`itinerary.js`), `handleAccommodations` (`accommodations.js`), and `parseBookingMetadata` (`PrivateBookingCard.jsx`) read normalized scalar columns first before falling back to regex extraction on `notes`.
- Rail Timeline Deduplication Invariant:
  - When a confirmed private rail booking (`item_type IN ('rail', 'train')`) exists on a day, `buildUnifiedDayTimeline` (`itineraryTimeline.js`) suppresses generic intercity rail placeholders (`isGenericRailPlaceholder`) and deduplicates private rail entries via `seenRailKeys`.
  - In `PolandLanding.jsx`, inter-stop transit connector banners (`nextTransitTitle`) are hidden when `nextStopExpanded` is true so expanded day timelines do not stack redundant train banners above the timeline cards.

### 16.18 D1 Covering Indexing & Query Concurrency Invariants

- Covering Index Governance:
  - `wayfinder_extracted_fields` maintains index `idx_wf_fields_doc` on `(document_id)` to prevent table scans on field reads, updates, and deletes.
  - `wayfinder_expenses` maintains index `idx_wf_expenses_doc` on `(document_id)` for sub-millisecond document link checks.
  - `wayfinder_itinerary_items` maintains composite index `idx_wf_items_journey_type` on `(journey_id, item_type)` for accommodation filtering and index `idx_wf_items_source_doc` on `(source_document_id)` for document joins.
  - `wayfinder_documents` maintains composite index `idx_wf_docs_user_deleted` on `(user_id, deleted_at)` to accelerate user document listings.
- Read Concurrency Invariant:
  - Independent read queries within API handlers (`expenses.js`, `import-jobs.js`, `budget.js`) MUST be coalesced via `Promise.all` rather than executed sequentially.
- Write Atomic Batching Invariant:
  - Mutation endpoints performing both a primary table write and an audit log insertion (`admin.js`, `documents.js`) MUST bundle all statements into a single `env.DB.batch()` transaction.
- Single-Item Synthesis Invariant:
  - Single-row mutation endpoints (`POST` and `PUT` in `packing.js`) MUST synthesize returned item objects from confirmed input parameters and avoid redundant post-write `SELECT` round-trips.

### 16.19 Mobile WebKit Document Persistence & Safe Viewport Invariants

- WebKit IndexedDB ArrayBuffer Invariant:
  - Browser-side file storage in `documentStorage.js` MUST NOT attempt to store native `File` objects directly in IndexedDB.
  - Files and Blobs are read into transferable `ArrayBuffer` payloads (`{ buffer, type, name, size, lastModified }`), ensuring structured cloning compliance on iOS Safari and mobile WebKit runtimes.
- MIME Normalization & Extension Fallback Invariant:
  - Document registration (`POST /api/wayfinder/documents`) MUST normalize missing or `application/octet-stream` MIME types by inspecting the filename extension (`.pdf`, `.png`, `.jpg`, `.jpeg`, `.webp`, `.heic`) before evaluating `ALLOWED_MIME`.
- Explicit User Approval Invariant:
  - User-initiated approval in `import-jobs.js` (`POST /api/wayfinder/import-jobs/:doc_id/approve`) is an explicit verification intent. The server MUST update all remaining unverified fields on the document to `verification_status = 'user_verified'` and MUST NOT reject the user's approval with HTTP 422.
- Mobile Modal Z-Index & Gesture Clearance Invariant:
  - All dialog overlays in `DocumentCenter.jsx` MUST specify `z-[100]` to strictly supersede the fixed mobile bottom navigation bar (`BottomTabBar.jsx`, `z-50`).
  - Action footers inside modals MUST include `pb-safe` or equivalent touch padding to prevent button occlusion by native iOS home indicator bars.

### 16.20 Interactive 3D Route Map Coordinate & Layering Invariants (`PolandLanding.jsx`)

- Unified Aspect-Locked Canvas Invariant:
  - The 3D relief map asset ([poland-map-route-clean.jpg](file:///e:/TechTrekGT/wayfinder/src/assets/poland-map-route-clean.jpg), 1264x848 landscape relief) MUST remain free of baked-in trains or duplicate track graphics; all rail lines and indicators are rendered dynamically via React + SVG.
  - The outer map container in [PolandLanding.jsx](file:///e:/TechTrekGT/wayfinder/src/components/PolandLanding.jsx) locks proportions (`aspect-[7/6] sm:aspect-[3/2]`) and houses a centered `aspect-[3/2]` coordinate canvas (`object-fill`), ensuring city nodes, quadratic Bezier SVG tracks (`vectorEffect="non-scaling-stroke"`), flight badges, and PKP train pills stay pixel-locked across mobile and desktop breakpoints without `object-cover` vertical clipping or hover-zoom drift (`group-hover:scale-[1.02]` applied to the unified wrapper rather than the bare `<img>`).
- Map Z-Index & Pointer Isolation Invariant:
  - Map rendering layers follow strict stacking order: relief `<img>` (`z-0`), SVG vector paths (`z-10 pointer-events-none`), interactive flight/train buttons (`z-20 hover:z-40 focus:z-40`), and the city micro-nodes wrapper (`z-30 pointer-events-none`) with `pointer-events-auto hover:z-40 focus:z-40` on individual city `<a>` anchors.
  - Each city anchor is centered directly on its avatar circle (`w-6 h-6 sm:w-9 sm:h-9 -translate-x-1/2 -translate-y-1/2`) while its pill label is offset directionally (`bottom`, `right`, or `top`) so adjacent northern/central stops (Toruń, Gdańsk, Poznań) never collide with `PKP • DAY 4/6/7` pills positioned at exact quadratic Bezier midpoints.

### 16.21 Travel Ticket Mapping, Deep-Link Resolution & Navigation Sync Invariants

- Confirmed Travel Document Matching Invariant (`itineraryTimeline.js`):
  - `isConfirmedIntercityRail(itemData)` MUST return `false` for urban/commuter shuttles (`SKA1 Airport Train`), optional regional day trips (`Sopot`), and layovers (`AMS Transit`).
  - `getTravelDocForScheduleItem(data, dayItem)` MUST return `null` when an item is neither a confirmed intercity PKP rail leg (Days 4, 6, 7 morning/afternoon) nor a confirmed Delta flight leg (Day 1 arrival, Day 10 `DL9528` / `DL9227`). Unmatched rail/transit cards MUST NOT fall back to an unrelated train ticket (such as `SCHEDULED-PKP-07B`).
  - `getTravelDomIdForScheduleItem(itemData, dayNumber)` guarantees globally unique DOM element IDs across all 10 itinerary days (`travel-flight-krk`, `travel-flight-gdn`, `travel-flight-atl`, `travel-train-krakow-wroclaw`, `travel-train-wroclaw-poznan`, `travel-train-poznan-torun`, `travel-train-torun-gdansk`).
- Fallback Identity Isolation Invariant (`DocumentViewerModal.jsx`, `PrivateBookingCard.jsx`, `DocumentCenter.jsx`):
  - Static bundled PDFs (`Poland_Delta.pdf`, `GetYourGuide_Ticket_GYG7VKK692WY.pdf`) and hardcoded confirmation identifiers (`GUDI3J`, `WN 71563945`, `GYG7VKK692WY`) are strictly scoped via record predicates (`isDeltaFlight`, `isGalicjaRail`, `isAuschwitzGyg`, `isAltusHotel`). Unrelated records render dynamic `activeDoc.details` without injecting mismatched confirmations or URLs.
- Deep-Link & Navigation Synchronization Invariant:
  - Every `#hash` emitted by `getItemDestination` MUST correspond to an element ID mounted in the target city sub-tab (`markets`, `attractions`, or `restaurants`).
  - `CityMarketsTab`, `CityFoodTab`, and `CityAttractionsTab` listen to both `hashchange` and `popstate` events so `window.history.pushState` route transitions reliably trigger card scrolling and focus highlights.
  - `Layout.jsx` tracks `window.location.pathname + window.location.search` so `BottomTabBar.jsx` evaluates `?scroll=journey-sequence` accurately and keeps `Cities` vs `Schedule` active states mutually exclusive.
  - `CityPage.jsx` OpenStreetMap embed URLs use raw `&` query separators and map each of the 5 stops (`krakow`, `wroclaw`, `poznan`, `torun`, `gdansk`) to its own bounding box and pin coordinates.

### 16.22 Chunked Blob Persistence, Bookmarks, NBP FX, and Geo-Audit State

- Authenticated Document Blobs & Static PDF Purge Invariant:
  - Unauthenticated static PDF directories (`dist/client/Poland-2026/docs`) are eliminated. Authenticated uploads and email-ingested PDF/image attachments are split into `256 KB` base64 chunks (`CHUNK_RAW_BYTES = 256 * 1024`, `MAX_D1_BLOB_SIZE = 10 * 1024 * 1024`) inside `wayfinder_document_blobs`.
  - `readDocumentBlob` and `headDocumentBlob` fail open to `null` when catching `no such table`, and write paths invoke isolate-scoped `ensureDocumentBlobsTable`.
- User Bookmarks State Invariant (`bookmarks.js`, `WayfinderContext.jsx`):
  - `wayfinder_bookmarks` stores per-user saved POIs scoped by `UNIQUE(user_id, journey_id, item_id)`. `GET /api/wayfinder/bookmarks` catches `no such table` without executing DDL, while `POST` and `DELETE` invoke `ensureBookmarksTable`.
- Upstream Fetch & Cache Bounds Invariant (`weather.js`, `exchange-rate.js`):
  - `weather.js` enforces strict ISO calendar validation (`400`), `AbortSignal.timeout(5000)` on Open-Meteo requests, bounded FIFO L1 memory caching (`MAX_CACHE_ENTRIES = 100`) paired with Cloudflare `caches.default` L2 caching (`3600s` / `s-maxage=10800` upstream, `300s` fallback TTL on transient upstream errors/525), and dynamic prior-year `Date.UTC` archive clamping.
  - `exchange-rate.js` queries NBP Table A (`api.nbp.pl`) with `open.er-api.com` secondary fallback and Cloudflare Cache API caching (`max-age=14400`), supplying all client FX calculations (`useExchangeRate.js`, `CurrencyConverterModal.jsx`, `expenseLedger.js`).
- Dual Geospatial Verification & Asset Tree Invariant (`poland-2026.js`, `verify-pois-dual-geo.mjs`, `fetch-new-poi-images.mjs`):
  - All POI assets follow `public/Poland-2026/images/[city]/[category]/` (`attractions`, `food`, `markets` only; `general/` removed and opaque market/map PNGs standardized to optimized `.jpg` files, expanded with `22` new venue photos to `183` `.jpg` assets) with legacy `city.restaurants` arrays pruned.
  - `scripts/verify-pois-dual-geo.mjs` audits `mustSee`, `markets`, `restaurantsDetailed`, `drinksDetailed`, `cafesDetailed`, and `lgbtq` venue arrays across Geoapify and Google Places (`GOOGLE_PLACES_SERVER_KEY` in `.dev.vars`, `< 250m` cross-provider delta threshold). All `37` newly added/updated stops in the Dec 4-13, 2026 sync passed `< 250m` dual verification (`1m` to `29m` delta).

### 16.23 Edge Asset Caching, Bundle Splitting & Compositor Invariants

- Edge Static Asset Caching & `Vary: Origin` Invariant (`worker.js`):
  - `env.ASSETS.fetch(assetReq)` passes through `withAssetCacheHeaders(assetRes, subPath)` while `addSecurityHeaders` enforces `no-cache, no-store, must-revalidate` on `text/html`.
  - Non-HTML fingerprinted assets under `/assets/*` MUST carry `Cache-Control: public, max-age=31536000, immutable`; non-HTML media under `/Poland-2026/images/*` and static icons/manifest MUST carry `Cache-Control: public, max-age=86400, stale-while-revalidate=604800`.
  - `applyResponseHeaders` MUST omit `Vary: Origin` for non-CORS (`!includeCors`) responses whose `Cache-Control` includes `public` (and is not `application/json`) so browser and Cloudflare edge caches remain unified.
- Client Bundle & Render Performance Invariants (`vite.config.js`, `Layout.jsx`, `PrivateHub.jsx`, `main.jsx`, `index.css`):
  - `vite.config.js` `manualChunks(id)` splits `react`, `react-dom`, and `scheduler` into `vendor` (`lucide-react` into `icons`) so React runtime stays separate from application entry code (`index-*.js`).
  - `Layout.jsx` MUST lazy-load `CurrencyConverterModal` and `SettingsModal` only when opened (preventing eager `/api/wayfinder/exchange-rate` calls on unvisited pages), and `PrivateHub.jsx` lazy-loads `ItineraryView`, `DocumentCenter`, `PackingManager`, and `ExpenseLedger` behind `<Suspense>`.
  - Google Fonts `Inter` is injected asynchronously from `src/main.jsx` (keeping `index.html` free of render-blocking font stylesheets and inline HTML event handlers disallowed by CSP), and `.glass-panel`/`.glass-card` omit per-card `backdrop-filter: blur` and `mix-blend-screen` background layers for compositor smoothness.
- Sticky Section Toolbar, Scrollspy & Auth-Aware Date Display Invariant (`PolandLanding.jsx`, `CityPage.jsx`, `RouteVisualization.jsx`, `PrivateHub.jsx`, `ItineraryView.jsx`, `Formatters.jsx`):
  - Section filter/navigation bars remain locked beneath the `h-14 sm:h-16` primary header (`sticky top-14 sm:top-16 z-30`), with `ItineraryView.jsx` City/Day quick-jump docking at `md:sticky md:top-[116px] z-20` and `PolandLanding.jsx` schedule day headers docking at `sticky top-[166px] md:top-[124px] z-20`.
  - `ItineraryView.jsx` tracks `scrollSpyDay` via passive `scroll` / `resize` listeners throttled with `requestAnimationFrame` against `#day-X` bounding rectangles (`anchor = 245` desktop / `145` mobile, plus bottom-of-page fallback). When `selectedDay === 'all'` and `scrollSpyDay !== null`, `highlightedDay` and `highlightedCityId` drive active pill highlighting and horizontal-only `scrollTo` inside `cityBarRef` / `dayBarRef` without overriding filter state (`selectedCity` / `selectedDay`).
  - Bar density adapts to `useAuth().isAuthenticated`: signed-out visitors see basic stop/city labels (`All Stops (5)` / `01 Kraków`), while signed-in users see compact date ranges (`formatCompactStopDates`, e.g. `Dec 4-7`) across `PolandLanding.jsx`, `CityPage.jsx` city quick-switcher, `RouteVisualization.jsx`, `PrivateHub.jsx`, and `ItineraryView.jsx`.
- Canonical Signed-In Navigation & Home Routing (`Layout.jsx`, `BottomTabBar.jsx`, `PolandLanding.jsx`, `ItineraryView.jsx`):
  - Both desktop (`Layout.jsx`) and mobile (`BottomTabBar.jsx`) expose an explicit **Home** button linking to `/wayfinder/poland-christmas-2026` (`Cards View` + interactive map).
  - Desktop `Private Hub` in `Layout.jsx` functions as an interactive dropdown menu with click-outside dismiss handling, providing direct shortcuts to `Daily Itinerary` (`/private`), `Documents & Tickets` (`/private/documents`), `Packing List` (`/private/packing`), and `Expense Ledger` (`/private/expenses`).
  - When `isAuthenticated` is true, desktop `Itinerary`, mobile `Schedule`, `PolandLanding.jsx` `Schedule View`, `CityRouteCard` `View Stop Schedule`, and interactive map train pins (`navigateToTravel`) route directly to `/wayfinder/poland-christmas-2026/private` (passing `?city=` or `?day=` when launched from a stop card or train segment), and `PolandLanding.jsx` keeps `viewMode` locked to `'cards'` when authenticated. `ItineraryView.jsx` parses both `?city=` and `?day=` query parameters on mount and `popstate`.

### 16.24 Mobile Viewport, Touch Target & iOS Safe Area Invariants

- Safe Area Inset Invariant:
  - Sticky primary header in `Layout.jsx` MUST incorporate `pt-[env(safe-area-inset-top,0px)]` to clear the Dynamic Island and camera housing on modern iOS devices.
  - Fixed bottom navigation bar in `BottomTabBar.jsx` MUST use `pb-[env(safe-area-inset-bottom,0px)]` and `.safe-pb` (`max(0.75rem, env(safe-area-inset-bottom))`) to clear the home indicator bar.
  - `<main>` and `<footer>` containers in `Layout.jsx` MUST maintain `pb-24` clearance to ensure no interactive elements or text content are obscured behind the fixed bottom bar.
- Dynamic Viewport Height & Scroll Containment Invariant:
  - Global `#root` and full-page layout shells MUST use `min-h-[100dvh]` rather than `100vh` to avoid layout shifts when mobile browser address bars expand or contract.
  - All modal dialogs, drawers, and bottom sheets MUST constrain container height with `max-h-[85dvh]` or `max-h-[90dvh]` and provide internal scrolling via `overflow-y-auto`.
- Touch Target & Hit Area Invariant:
  - All primary interactive touch targets (bottom navigation items, modal close buttons, filter buttons, item toggles, and action links) MUST meet accessible touch target dimensions (`min-h-[44px] min-w-[44px]`).
  - Where visible dimensions must remain compact due to visual layout constraints (e.g. 3D route map station pills or timeline reorder buttons), hit targets MUST be expanded using pseudo-elements (`before:absolute before:-inset-2 before:content-['']`) or explicit minimum dimensions (`min-h-[36px] min-w-[36px]`).
- iOS Safari Auto-Zoom Guard Invariant:
  - All text inputs, numeric inputs, textareas, and select elements MUST render at a minimum font size of `16px` on viewports `< 640px` (`text-base sm:text-xs` or `text-base sm:text-sm`).
  - The global stylesheet (`index.css`) MUST enforce this as an invariant safeguard: `@media screen and (max-width: 640px) { input, select, textarea { font-size: 16px; } }`.
- Stacking Hierarchy & Modal Isolation Invariant:
  - Modal backdrops and dialog overlays MUST use `z-[100]` to guarantee they render cleanly above the `z-50` sticky navigation header and fixed bottom navigation bar.

### 16.25 Context-Aware Lodging Base Display & Tooltip Invariants

- Confirmed Hotel Day Evaluation Invariant (`hasConfirmedHotelForDay`):
  - `hasConfirmedHotelForDay(dayItem, accommodations, privateItems, cities)` evaluates confirmed hotels across both `accommodations` and `privateItems` records matching `dayItem.date` within `[check_in_date, check_out_date)` or matched city window (`city.startDate` to `city.endDate`).
- Header Declutter & Redundancy Guard Invariant:
  - The Recommended Base pill MUST NOT be rendered on days where `hasConfirmedHotelForDay` is true, keeping the day header uncluttered and prioritizing the confirmed private hotel card on the timeline.
- Tooltip Truncation Guard Invariant:
  - Whenever the Recommended Base pill is rendered on unbooked days, it MUST provide both native `title={dayItem.base}` and a rich CSS floating tooltip with non-clipped full text so recommendations are never lost to ellipsis truncation.

### 16.26 Verified Poland Catalog Trip-Status Schema (`poland-2026.js`, `tripStatusBadge.js`)

- Optional Trip-Date Availability Fields:
  - POI objects across `markets`, `mustSee`, `restaurantsDetailed`, `drinksDetailed`, `cafesDetailed`, and `lgbtq` (`barsAndClubs`, `cafesAndDining`, `communityAndCulture`) optionally carry `tripStatus` (`'open' | 'partial' | 'closed'`), `tripStatusLabel` (human-readable Dec 4-13 availability summary), `hours` (stay-specific operating hours), and `tripNotes` (watchouts such as closures, service fees, cash-only rules, or tram construction).
  - `getTripStatusMeta(item)` in [tripStatusBadge.js](file:///e:/TechTrekGT/wayfinder/src/utils/tripStatusBadge.js) centralizes badge color tokens (`open`: emerald, `partial`: amber, `closed`: rose) across `CityFoodTab.jsx`, `CityLgbtqTab.jsx`, `CityMarketsTab.jsx`, and `MustSeeCard.jsx`.
  - Excluded / closed venues (`LaF`, `Oberża Pod Dzwonkiem`, `Bruderschaft` / `Bruderszaft`, `HAH Gdańsk`) and hijacked/stale domains (`barstagiewna.pl`, `"Art Cafe"` in Toruń, `Chmielna 101` address) are omitted from active POI records (`Bar Mleczny Stągiewna` stores `websiteUrl: ""`).
  - `torun.lgbtq` is populated (`Projekt Nano`, `Centrum Równik`) and `CityPage.jsx` preserves `/lgbtq` across all 5 route cities.

### 16.27 Cookie Session Continuity & Unified 401/Unload Handling

- `AuthContext.jsx` tracks `wayfinder_remember_me` in `sessionStorage` (`!== 'false'` bypasses the 15-minute idle logout for SSO cookie logins) and polls `/api/auth/me` every 90 minutes and on `visibilitychange` (`visible`).
- `WayfinderContext.jsx`, `PackingManager.jsx`, and `ExpenseLedger.jsx` use `apiFetch` (`src/utils/api.js`) for authenticated GETs so HTTP 401s dispatch `wayfinder:auth-expired`.
- `PackingManager.jsx` flushes `pendingPutPayloadsRef` on `visibilitychange` (`hidden`), `beforeunload`, `pagehide`, and unmount using `keepalive: true`.

### 16.28 Muse Programmatic API Key Bridge State (`MUSE_API_KEY` + `MUSE_OWNER_USER_ID`)

- Provisioned dedicated 32-byte URL-safe base64 `MUSE_API_KEY` and `MUSE_OWNER_USER_ID` (`usr-1785511589441-3fvgv`) in gitignored `wayfinder/.dev.vars` and Cloudflare Worker `techtrek-wayfinder` secrets.
- `functions/utils/auth.js` exports `setMuseAuthPayload`, `getMuseAuthPayload`, `isMuseAuthRequest`, and SHA-256 constant-time `timingSafeEqualString`.
- `src/worker.js` dispatches `/api/admin/*` and `/api/wayfinder/admin/*` strictly before `validateMuseApiKey()` (plus an explicit `!apiPath.startsWith('/api/wayfinder/admin/')` guard), excludes `/api/auth/*` and `email()`, falls through to standard JWT auth on non-matching 3-segment Bearer JWTs, normalizes `String(user.status || 'active').toLowerCase()` in `resolveMuseUser()`, and rejects mixed cookie+key requests with HTTP `400`.
- Verified by `node --test tests/itinerary-date-alignment.test.js tests/muse-api-key.test.js` (14/14 passing), deployed `techtrek-wayfinder` version `ae853eb0-9d7c-4489-b73a-c253c38fe71a`, and live smoke tests (`200` valid key/bearer, `401` invalid key, `400` mixed cookie+key, `401` on `/api/wayfinder/admin/users` and `/api/auth/me`).

### 16.29 Booking Import, Unicode Classification & Expense Sync State (Branch `fix/wayfinder-email-import-expense-sync`)

- Zero D1 migrations required; uses existing `wayfinder_expenses`, `wayfinder_expense_splits`, `wayfinder_expense_settlements`, `wayfinder_itinerary_items`, `wayfinder_documents`, and `wayfinder_audit_events` schema.
- `wayfinder/functions/utils/expenseSync.js` centralizes `parseCost`, `mapDocTypeToExpenseCategory`, `buildEqualMemberSplits`, `findExistingExpense`, and `buildExpenseSyncStatements` with settled/partial-settlement split preservation.
- `wayfinder/functions/api/wayfinder/gemini-parser.js` exports Unicode-aware `classifyBookingCategory`, `hasStrongRailSignal`, and `hasAttractionSignal`, and defaults `GEMINI_MODEL` to `'gemini-2.5-flash'`.
- `wayfinder/functions/api/wayfinder/email-worker.js` logs redacted `console.warn` for unmatched recipients (no D1 audit insert without a valid journey), audits duplicates/failures when `inbox.journey_id` exists, runs Stage 2 Gemini fallback when `fields.cost` is missing, and routes expense writes through `expenseSync.js`.
- `wayfinder/package.json` `"test"` script explicitly lists `tests/itinerary-date-alignment.test.js`, `tests/muse-api-key.test.js`, and `tests/booking-import-and-expense-sync.test.js` (Windows PowerShell/cmd safe, no glob).
- Verified locally with `npm test` (30/30 passing, including >80-char `Message-ID` with `%` and `_`), `node scripts/verify-import-parser.mjs` (32/32 passing), and `npm run build` (`vite build` succeeded).
- Deployed `techtrek-wayfinder` Worker version `425b4375-3bb4-407c-bc08-302cadaaebc5` (superseding `07757a31-8a3c-477c-8a6c-0318bb45667d`) on `techtrekgt.com/wayfinder` and `techtrekgt.com/wayfinder/*`; smoke checks returned HTTP `200` on `GET /wayfinder/` and `GET /wayfinder/api/wayfinder/exchange-rate` (`src/worker.js` has no dedicated `/api/health` route).
- Fixed Issue 1 runtime failure (`2026-12-21 13:15:29`, `Fwd: Your Malbork Castle Tickets`, `D1_ERROR: LIKE or GLOB pattern too complex: SQLITE_ERROR`): replaced `notes LIKE ?` in `email-worker.js` `Message-ID` dedupe with `instr(COALESCE(notes, ''), ?) > 0` bound to literal `Message-ID: ${messageId}`. The only other `LIKE` clause in `email-worker.js` is static `notes LIKE '%Source: email-forward%'` (safe literal, no bound variable).







