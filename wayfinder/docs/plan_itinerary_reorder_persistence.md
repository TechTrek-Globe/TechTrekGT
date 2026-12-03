# Implementation Plan: Persist Itinerary Item Reordering to Cloudflare D1

## 1. Diagnosis & Root Cause

### Full Lifecycle Trace
1. **Local React State Update**:
   - In [ItineraryView.jsx](file:///e:/TechTrekGT/wayfinder/src/components/ItineraryView.jsx#L43-L122) (`moveTimelineItem` at lines 55-65, `handleDrop` at lines 90-112) and [PolandLanding.jsx](file:///e:/TechTrekGT/wayfinder/src/components/PolandLanding.jsx#L161-L240) (`moveTimelineItem` at lines 173-183, `handleDrop` at lines 208-230), reordering updates local component state `customOrder` (keyed by `dayNumber` -> array of `timelineItem.key` strings).
2. **Persistence Trigger**:
   - Both components call `saveCustomTimelineOrder(updatedMap)` in [itineraryTimeline.js](file:///e:/TechTrekGT/wayfinder/src/utils/itineraryTimeline.js#L403-L411), which writes **only** to browser `localStorage` under `TIMELINE_CUSTOM_ORDER_KEY = 'wayfinder_timeline_order_v1'` and dispatches a `wayfinder:timeline-order-changed` window event.
   - **No API request is fired** to `/api/wayfinder/itinerary`, and [WayfinderContext.jsx](file:///e:/TechTrekGT/wayfinder/src/context/WayfinderContext.jsx) has no state or persistence handler for custom timeline ordering.
3. **Backend Worker / D1 Handler**:
   - `wayfinder_itinerary_items` in [schema-wayfinder.sql](file:///e:/TechTrekGT/wayfinder/schema-wayfinder.sql#L106-L150) has no `sort_order` column, and there is no D1 table storing per-day unified timeline order (which must cover D1 `wayfinder_itinerary_items`, `accommodations`, and static `poland-2026.js` public schedule items).
   - `GET /api/wayfinder/itinerary` in [itinerary.js](file:///e:/TechTrekGT/wayfinder/functions/api/wayfinder/itinerary.js#L29-L42) always executes `ORDER BY local_date, local_time`, and `PUT /api/wayfinder/itinerary/:id` (`UPDATABLE_FIELDS` at lines 122-130) has no order field or reorder endpoint.
4. **Frontend Hydration / Mount**:
   - On mount, `ItineraryView` and `PolandLanding` initialize `customOrder` solely from `localStorage` (`getCustomTimelineOrder()`). Any cross-device, cross-session, incognito, or collaborator view falls back to `buildUnifiedDayTimeline` chronological sorting (`timeMinutes` + entity priority).
   - Additionally, `clearOfflineReadCaches()` in [documentStorage.js](file:///e:/TechTrekGT/wayfinder/src/utils/documentStorage.js#L327) references the wrong key (`'wayfinder_custom_timeline_order'` instead of `'wayfinder_timeline_order_v1'`), leaving stale order data on logout.

---

## 2. Affected Files

- `e:/TechTrekGT/wayfinder/schema-wayfinder.sql`
- `e:/TechTrekGT/wayfinder/migrations/002_timeline_orders.sql` (new migration)
- `e:/TechTrekGT/wayfinder/functions/api/wayfinder/itinerary.js`
- `e:/TechTrekGT/wayfinder/src/context/WayfinderContext.jsx`
- `e:/TechTrekGT/wayfinder/src/components/ItineraryView.jsx`
- `e:/TechTrekGT/wayfinder/src/components/PolandLanding.jsx`
- `e:/TechTrekGT/wayfinder/src/utils/documentStorage.js`
- `e:/TechTrekGT/wayfinder/docs/03_features.md` (post-flight sync)
- `e:/TechTrekGT/wayfinder/docs/04_state.md` (post-flight sync)
- `e:/TechTrekGT/docs/04_state.md` (post-flight sync for new D1 table)

---

## 3. Proposed Surgical Fix

### Step 1: D1 Schema & Migration
- Add `wayfinder_timeline_orders` table to `schema-wayfinder.sql` and `migrations/002_timeline_orders.sql`:
  - Columns: `journey_id TEXT NOT NULL`, `day_number INTEGER NOT NULL`, `order_keys TEXT NOT NULL` (JSON array of `timelineItem.key`), `updated_by TEXT`, `updated_at TEXT NOT NULL DEFAULT (datetime('now'))`.
  - Primary key: `PRIMARY KEY (journey_id, day_number)`, foreign key on `journey_id` referencing `wayfinder_journeys(id) ON DELETE CASCADE`.
  - Why a per-day `order_keys` table instead of `wayfinder_itinerary_items.sort_order`: unified day timelines interleave D1 private items, accommodations, and static catalog items from `poland-2026.js` (which have no rows in `wayfinder_itinerary_items`).

### Step 2: Worker API (`functions/api/wayfinder/itinerary.js`)
- Add isolate-scoped `ensureTimelineOrdersTable(db)` helper used only on write paths (preserving read-only GET enforcement; GET catches `no such table` and returns `{}`).
- Update `GET /api/wayfinder/itinerary`:
  - Query `SELECT day_number, order_keys FROM wayfinder_timeline_orders WHERE journey_id = ? OR journey_id = ?` with `.bind(journeyId, journey.id)`.
  - Return `{ items: safeItems, timelineOrder }` (non-breaking addition).
- Add `PUT /api/wayfinder/itinerary/order` handler (`itemId === 'order'`):
  - Validate auth, `resolveAgendaAccess(env, journey_id, user)`, and `canEdit(access.role)`.
  - Validate `day_number` (integer >= 1) and `order_keys` (array of strings or null/empty to reset).
  - If `order_keys` is empty/null, `DELETE FROM wayfinder_timeline_orders WHERE journey_id = ? AND day_number = ?`.
  - Otherwise, upsert `wayfinder_timeline_orders` with positional `?` bindings and log a `wayfinder_audit_events` row in `env.DB.batch([...])`.

### Step 3: Context & Offline Resilience (`src/context/WayfinderContext.jsx`)
- Add `timelineOrder` state initialized from `getCustomTimelineOrder()`.
- In `fetchItinerary`: hydrate `timelineOrder` from `data.timelineOrder` when returned, sync to `localStorage` via `saveCustomTimelineOrder`, and persist in IndexedDB user cache (`saveUserCache(userId, \`timelineOrder:\${journeyId}\`, ...)`).
- Expose `saveTimelineDayOrder(dayNumber, orderKeys, journeyId = 'poland-christmas-2026')` and `resetTimelineDayOrder(dayNumber, journeyId = 'poland-christmas-2026')`:
  - Optimistically update `timelineOrder` state and `localStorage`.
  - Dispatch `PUT /api/wayfinder/itinerary/order` via `resilientFetch` with `credentials: 'include'`, `entityType: 'itinerary_order'`, and `action: 'reorder_day'` so offline reorders queue and replay automatically.

### Step 4: Frontend Components & Cache Cleanup
- `src/components/ItineraryView.jsx`:
  - Consume `timelineOrder`, `saveTimelineDayOrder`, and `resetTimelineDayOrder` from `useWayfinder()`.
  - Update `moveTimelineItem`, `handleDrop`, and `resetDayOrder` to call `saveTimelineDayOrder` / `resetTimelineDayOrder` (removing isolated local-only `customOrder` drift).
- `src/components/PolandLanding.jsx`:
  - When `isAuthenticated`, delegate `moveTimelineItem`, `handleDrop`, and `resetDayOrder` to `WayfinderContext` (`timelineOrder`, `saveTimelineDayOrder`, `resetTimelineDayOrder`), keeping `localStorage` fallback when unauthenticated.
- `src/utils/documentStorage.js`:
  - Update `clearOfflineReadCaches()` at line 327 to clear `'wayfinder_timeline_order_v1'` instead of `'wayfinder_custom_timeline_order'`.

### Step 5: Verification, Post-Flight Docs & Deploy
- Apply D1 migration (`002_timeline_orders.sql`) to `wayfinder-db`.
- Update `wayfinder/docs/03_features.md`, `wayfinder/docs/04_state.md`, and `e:/TechTrekGT/docs/04_state.md`.
- Run `npm run build` and `npm run deploy` from `e:/TechTrekGT/wayfinder/`.
