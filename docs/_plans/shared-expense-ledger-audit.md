# Shared Expense Ledger: Audit & Per-Person Tab Architecture Plan

**Project:** TechTrekGT - Wayfinder Guide (Project 4)  
**Scope:** Shared Expense Ledger (read-only audit + phased optimization proposal)  
**Status:** Draft - waiting for user review (zero source files modified)  
**Subpath & Stack:** `/wayfinder/`, Pure JS/JSX (ESM, zero TypeScript), React `^19.0.0`, Vite `^6.0.7`, Tailwind CSS `^3.4.17`, custom `pushState`/`popstate` routing, React Context + hooks, Cloudflare Workers ESM (`nodejs_compat`), D1 SQLite (`wayfinder-db`, positional `?` + `.bind()`), shared SSO `auth_token` cookie (`credentials: 'include'`).

---

## 1. Workspace Discovery & File Map

Every file powering or touching the Shared Expense Ledger across frontend, utilities, backend Workers, and D1 schema:

| Layer | File | Role |
| :--- | :--- | :--- |
| Frontend Container | `wayfinder/src/components/budget/ExpenseLedger.jsx` (1,536 lines) | Main ledger UI, overview KPI cards, settle-up banner, category/scope/search filters, expense list, Add/Edit Expense modal, Total Settle & Item Settle modals, payment method & booking site `localStorage` stores. |
| Frontend Breakdown | `wayfinder/src/components/budget/PersonBreakdownPanel.jsx` (681 lines) | Collapsible per-person breakdown cards, formula tooltip popover, dual progress bars, category breakdown, payment instruments, feed filter buttons. |
| Frontend Mount | `wayfinder/src/components/PrivateHub.jsx` (lines 20-22, 55, 153-162, 213-214) | Lazy-loads `ExpenseLedger` under `/wayfinder/poland-christmas-2026/private/expenses` (and aliases `/budget`, `/ledger`). |
| Frontend Core Math | `wayfinder/src/utils/expenseLedger.js` (356 lines) | `convertCurrency`, `formatCurrency`, `splitEqually`, `calculateSettleUp` (greedy bipartite matching), `computePersonCategoryBreakdown`, `computePersonPaymentMethods`, `buildNetFormula`, module-level `dynamicExchangeRates`. |
| FX Hook | `wayfinder/src/hooks/useExchangeRate.js` (195 lines) | Fetches `/api/wayfinder/exchange-rate`, caches in `localStorage` (`wayfinder_pln_usd_rate`, 4h TTL), pushes live rates into `expenseLedger.js` via `setDynamicExchangeRates`. |
| API & Auth Utils | `wayfinder/src/utils/api.js` (59 lines) | `getApiUrl` subpath normalizer (`/wayfinder/api/...`), `apiFetch` with `credentials: 'include'` and `wayfinder:auth-expired` event on `401` / `/api/auth/*` `403`. |
| Offline Queue | `wayfinder/src/utils/mutationQueue.js` | `resilientFetch`, IndexedDB `mutation_queue`, emits `wayfinder:sync-complete` (`{ syncedCount, failedCount, remainingCount }`). |
| Backend Ledger API | `wayfinder/functions/api/wayfinder/expenses.js` (648 lines) | `GET/POST/PUT/DELETE /api/wayfinder/expenses`, `POST/DELETE /api/wayfinder/expenses/settle`, `POST /api/wayfinder/expenses/preset`. |
| Backend Budget API | `wayfinder/functions/api/wayfinder/budget.js` (106 lines) | `GET /api/wayfinder/budget` aggregate category/USD summary. |
| Backend FX Proxy | `wayfinder/functions/api/wayfinder/exchange-rate.js` (156 lines) | Proxies NBP Table A (`api.nbp.pl`) with `open.er-api.com` secondary fallback, static fallback, and Cloudflare `caches.default` (4h TTL). |
| Ingestion: Email | `wayfinder/functions/api/wayfinder/email-worker.js` (lines 919-982) | Auto-creates `wayfinder_expenses` + equal `wayfinder_expense_splits` from forwarded booking emails. |
| Ingestion: Doc OCR | `wayfinder/functions/api/wayfinder/import-jobs.js` (lines 454-560) | Creates/updates `wayfinder_expenses` + splits on document extraction approval/re-approval. |
| Cascade: Doc Delete | `wayfinder/functions/api/wayfinder/documents.js` (lines 406-475) | Deletes linked `wayfinder_expense_splits` and `wayfinder_expenses` when deleting a document. |
| Cascade: User Delete | `wayfinder/functions/utils/deleteAccount.js` (lines 52-65) | Deletes splits, settlements, and expenses for a deleted user. |
| Access Control | `wayfinder/functions/utils/agendaAccess.js` (195 lines) | `resolveAgendaAccess`, `getAgendaMembers`, `canViewSensitive` (owner/admin/editor), `canEdit` (owner/admin/editor). |
| D1 Schema | `wayfinder/schema-wayfinder.sql` (lines 248-296, 338-341, 446-464) | Defines `wayfinder_expenses`, `wayfinder_expense_splits`, `wayfinder_expense_settlements`, and indexes. |

---

## 2. Full Technical & UX Audit Findings

Summary counts: **4 P0 Critical**, **8 P1 High**, **6 P2 Polish** (18 total findings).

### P0 Critical (Correctness, Data Integrity & Financial Accuracy)

1. **[P0-1] Orphaned settlements corrupt net balances forever on expense delete or split edit**
   - **Where:** `wayfinder/functions/api/wayfinder/expenses.js:635-638` (`DELETE /:id`), `expenses.js:589-619` (`PUT /:id`), `wayfinder/functions/api/wayfinder/documents.js:408-418`.
   - **Issue:** Deleting an expense removes `wayfinder_expense_splits` and `wayfinder_expenses`, but never removes linked rows in `wayfinder_expense_settlements` (`WHERE expense_id = ?`). Those orphaned settlement rows remain in `GET /expenses` and continue shifting `calculateSettleUp` balances permanently. Additionally, `PUT /:id` deletes and re-inserts splits with brand-new random `spl-*` IDs when splits change, silently breaking `wayfinder_expense_settlements.split_id` foreign references and `DELETE /settle?split_id=...` undo.
   - **Fix:** Include `DELETE FROM wayfinder_expense_settlements WHERE expense_id = ?` on expense/document delete (or soft-void with UI warning if settled). On `PUT /:id`, upsert existing split rows in place (`UPDATE` by `id`/`user_id`) so `split_id` stays stable and settlement links survive edits.

2. **[P0-2] `POST /expenses/settle` lacks positive-amount validation, participant checks, and duplicate-submit protection**
   - **Where:** `wayfinder/functions/api/wayfinder/expenses.js:199-257`.
   - **Issue:** Any authenticated editor can submit `amount: 0`, negative numbers, `NaN`, or non-member `from_user_id`/`to_user_id` values. There is no check that `split_id` belongs to `expense_id` or that the split is not already settled (`is_settled = 0`). A double-tap or network retry inserts duplicate settlement rows that silently double-credit the debtor in `calculateSettleUp`.
   - **Fix:** Validate `Number.isFinite(parsedAmount) && parsedAmount > 0`, verify `from_user_id !== to_user_id`, verify `currency` is in `['PLN','USD','EUR','GBP']`, verify `split_id` exists in this journey and is unsettled before batching, and gate the `UPDATE wayfinder_expense_splits ... SET is_settled = 1 WHERE id = ? AND is_settled = 0` with an idempotency/conflict check (returning HTTP `409` if already settled).

3. **[P0-3] Backend FX conversion hardcodes stale rates and silently treats GBP as 1:1 USD**
   - **Where:** `wayfinder/functions/api/wayfinder/expenses.js:376-378, 448-450, 530-532`, `email-worker.js:923-925`, `import-jobs.js:455-460`.
   - **Issue:** All three backend write paths ignore `/api/wayfinder/exchange-rate` (NBP Table A) and hardcode `PLN / 4.0` and `EUR * 1.08`. Worse, `GBP` is not handled at all, so `£100` is stored as `$100.00` instead of `~$132.71`. `wayfinder_expenses` already defines `exchange_rate`, `exchange_rate_date`, `exchange_rate_source`, and `is_converted` columns, yet none of those columns are ever written.
   - **Fix:** Extract a single shared server FX helper (using `handleExchangeRate` logic with NBP Table A + fallback) and use it across `expenses.js`, `email-worker.js`, and `import-jobs.js`. Always store `exchange_rate`, `exchange_rate_date`, `exchange_rate_source`, `is_converted`, and accurate `amount_usd` for `PLN`, `USD`, `EUR`, and `GBP`.

4. **[P0-4] `ExpenseLedger` never subscribes to `useExchangeRate()`, leaving balances stale until manual reload**
   - **Where:** `wayfinder/src/components/budget/ExpenseLedger.jsx:1-15, 293-307`, `wayfinder/src/utils/expenseLedger.js:12-44`.
   - **Issue:** `ExpenseLedger` calls `calculateSettleUp` and `convertCurrency`, which read module-level `dynamicExchangeRates`. Because `ExpenseLedger` never calls `useExchangeRate()`, navigating directly to `/private/expenses` on a cold cache uses hardcoded defaults (`USD: 3.73`, `EUR: 4.30`, `GBP: 4.95`) and never recomputes when fresh NBP rates arrive, or fails to show rate freshness / offline fallback warnings.
   - **Fix:** Call `useExchangeRate()` inside `ExpenseLedger`, pass `rates.plnPerUnit` explicitly as a dependency to `useMemo` for `calculateSettleUp` and `totalExpeditionInDisplay`, and surface a compact NBP rate status pill (date + live/fallback indicator).

### P1 High (Security, Precision, API Hardening & Core UX)

5. **[P1-1] `ExpenseLedger.jsx` bypasses `apiFetch` auth-expiration handling on mutations**
   - **Where:** `wayfinder/src/components/budget/ExpenseLedger.jsx:427, 466, 512, 553, 578, 602`.
   - **Issue:** `loadExpenses` uses `apiFetch`, while all 6 mutation calls use `resilientFetch(getApiUrl(...), { credentials: 'include' })` directly. On a `401` (expired cookie), `ExpenseLedger` opens the AuthModal manually, but does not dispatch `wayfinder:auth-expired` to clear `offline_cache` or purge stale auth state consistently.
   - **Fix:** Ensure `resilientFetch` (or a small local helper inside `ExpenseLedger`) emits `wayfinder:auth-expired` on `401` (while keeping offline `202` queueing intact).

6. **[P1-2] `PUT /expenses/:id` and `POST /expenses` lack server-side split-sum reconciliation & input validation**
   - **Where:** `wayfinder/functions/api/wayfinder/expenses.js:426-496, 513-624`.
   - **Issue:** The server trusts client-supplied `splits` amounts without verifying that `sum(amount_owed)` equals `amount_original` (within `0.00` cents), allows negative/NaN `amount_original`, and does not validate `category` or `currency_original` allowlists. `PUT` also accepts empty `description` or missing `amount_original` without returning `400`.
   - **Fix:** Validate `description.trim().length > 0`, `Number.isFinite(amt) && amt > 0`, `currency_original` in `['PLN','USD','EUR','GBP']`, and verify integer-cent split sum matches `Math.round(amt * 100)`. Reject mismatched splits with HTTP `400`.

7. **[P1-3] `DELETE /api/wayfinder/expenses/settle` uses `settlement_id` without journey scoping on final DELETE**
   - **Where:** `wayfinder/functions/api/wayfinder/expenses.js:276-283`.
   - **Issue:** While the pre-check `SELECT` filters by `(journey_id = ? OR journey_id = ?)`, the subsequent `DELETE FROM wayfinder_expense_settlements WHERE id = ?` and `UPDATE wayfinder_expense_splits ... WHERE id = ?` omit the journey scoping clause. Same pattern on `PUT /:id` (`expenses.js:547`) and `DELETE /:id` (`expenses.js:636-637`). Also `expenses.js:211` allows `method` arbitrary strings and `amount` is not rounded to integer cents.
   - **Fix:** Add `AND (journey_id = ? OR journey_id = ?)` directly to every `UPDATE` / `DELETE` statement on `wayfinder_expenses` and `wayfinder_expense_settlements`, and guard `UPDATE wayfinder_expense_splits` with `expense_id IN (SELECT id FROM wayfinder_expenses WHERE journey_id = ? OR journey_id = ?)`.

8. **[P1-4] Floating-point drift across multi-currency rounding & `convertCurrency` intermediate rounding**
   - **Where:** `wayfinder/src/utils/expenseLedger.js:49-62, 131-169, 208-245`.
   - **Issue:** `convertCurrency` rounds each individual split and expense to 2 decimal places (`Math.round(target * 100) / 100`). When converting a `$10.01` expense split 50/50 (`$5.01` + `$5.00`) to PLN and summing, rounding each split separately can cause a `0.01` discrepancy between `totalPaid` and `sum(owed)` in `calculateSettleUp`, leaving a phantom `$0.01` or `0.01 zł` balance. Also `splitEqually` computes `percentage: Math.round((100 / count) * 10) / 10`, which sums to `99.9%` for 3 people (unlike backend `buildEqualSplits` which adjusts the last share to `100.00%`).
   - **Fix:** Convert in full floating-point (or integer minor units / 1/10,000th scaling) during aggregation and round only at final display/transfer output. Update `splitEqually` to compute `percentage` in basis points so the last participant always closes the sum to exactly `100.00%`.

9. **[P1-5] `totalSpend` in `ExpenseLedger` uses a different FX conversion path than `balances` sum**
   - **Where:** `wayfinder/src/components/budget/ExpenseLedger.jsx:301-307` vs `wayfinder/src/utils/expenseLedger.js:141`.
   - **Issue:** `totalExpeditionInDisplay` converts the *aggregate* `totalSpendByCurrency[cur]`, while `calculateSettleUp` converts *per expense* and sums. That causes subtle `0.01-0.05` mismatch between "Total Expedition Spend" and the sum of `Paid Out-of-Pocket` across travelers.
   - **Fix:** Derive `totalExpeditionInDisplay` directly from `sum(balances.map(b => b.paid))` in minor units (or single pass inside `calculateSettleUp`) so `Total Trip Spend === sum(Paid) === sum(Fair Share)` always holds.

10. **[P1-6] Hardcoded "50/50" copy and 2-person assumptions break for 3+ travelers**
    - **Where:** `wayfinder/src/components/budget/PersonBreakdownPanel.jsx:437, 528-530`, `PersonBreakdownPanel.jsx:192-195`.
    - **Issue:** Card subtitles read `"50/50 of $X trip"` even if 3+ travelers are on the journey or custom/solo splits exist. `getOtherParticipantName()` simply grabs the first participant whose ID is not `currentPersonId`, showing misleading `"Owed by Alice"` when Alice and Bob both exist.
    - **Fix:** Replace `"50/50"` with dynamic split share wording (e.g. `"Your share of $X trip"` or `"XX.X% of $X trip"`), and derive exact debtor/creditor labels from the `transfers` array for groups of 3+.

11. **[P1-7] Missing D1 indexes for common settlement & expense lookups**
    - **Where:** `wayfinder/schema-wayfinder.sql:464` (settlements) and `expenses.js:158-162, 270, 635`.
    - **Issue:** `wayfinder_expense_settlements` only has `idx_wf_settle_journey(journey_id)`. Queries filtering by `split_id`, `expense_id`, or `from_user_id`/`to_user_id` (used on undo, cascade delete, and account delete) perform table scans. `wayfinder_expenses` lacks an index on `itinerary_item_id` and `paid_by_user_id`.
    - **Fix:** Add non-destructive `CREATE INDEX IF NOT EXISTS` statements in a new additive migration file (`wayfinder/migrations/003_expense_ledger_indexes.sql`): `idx_wf_settle_expense`, `idx_wf_settle_split`, `idx_wf_expenses_item`, `idx_wf_expenses_payer`.

12. **[P1-8] Mobile ergonomics & error-handling gaps under 640px (`alert()`/`confirm()`, no inline error banner, 1,536-line monolith)**
    - **Where:** `wayfinder/src/components/budget/ExpenseLedger.jsx:271, 455, 495, 542, 550, 567, 575, 592, 600, 617, 622-1127`.
    - **Issue:** `error` state is set on line 271 (`setError(...)`) but **never rendered anywhere in JSX**! All mutation errors and delete/undo confirmations rely on blocking native `alert()` and `window.confirm()`, which feel jarring on iOS/mobile webviews. Also, the entire ledger stacks Overview KPIs + Settle-Up Banner + huge expanded `PersonBreakdownPanel` + Scope Switcher + Category Pills + Search + Feed + Settlement Log in one very long vertical scroll (>3,000px on mobile). `ExpenseLedger` itself is 1,536 lines, making every keystroke in modals re-render the full list.
    - **Fix:** Render a dismissible error banner with a Retry button when `error` is set, replace `alert()`/`confirm()` with lightweight toast + inline confirm modal, decompose modals and tabs into focused sub-components, and move to the Per-Person Tab Architecture below.

### P2 Polish (Minor Bugs, Consistency, Accessibility & Doc Sync)

13. **[P2-1] `Settled Items` filter button ignores which person card was clicked**
    - **Where:** `wayfinder/src/components/budget/PersonBreakdownPanel.jsx:662-669` and `ExpenseLedger.jsx:321-323`.
    - **Issue:** Clicking "Settled Items" inside Alice's card sets `activeFeedFilter.mode === 'settled'`, which lights up the "Settled Items" button on *both* Alice's and Bob's cards and shows all settled items trip-wide regardless of person.
    - **Fix:** Scope the `settled` filter by `activePersonId` inside each person tab/card.

14. **[P2-2] `ExpenseLedger` search checks non-existent `e.expense_date` field**
    - **Where:** `wayfinder/src/components/budget/ExpenseLedger.jsx:333`.
    - **Issue:** `wayfinder_expenses` has `created_at`, not `expense_date`, so searching by date always fails unless `expense_date` is later added or mapped from `created_at`.
    - **Fix:** Include `e.created_at` (and `e.expense_date` when present) in search predicates.

15. **[P2-3] `deleteAccount.js` deletes `wayfinder_expenses` by `user_id` without deleting its child `splits`/`settlements`**
    - **Where:** `wayfinder/functions/utils/deleteAccount.js:52-65`.
    - **Issue:** If a deleted user created an expense that other travelers split, deleting `wayfinder_expenses WHERE user_id = ?` runs with `PRAGMA foreign_keys` behavior that may leave dangling splits/settlements for other users if FK enforcement is off in D1.
    - **Fix:** Delete `wayfinder_expense_splits` and `wayfinder_expense_settlements` where `expense_id IN (SELECT id FROM wayfinder_expenses WHERE user_id = ?)` before deleting `wayfinder_expenses`.

16. **[P2-4] Hardcoded English `USD` default in `activeItemToSettle` display**
    - **Where:** `wayfinder/src/components/budget/ExpenseLedger.jsx:523, 1484-1487, 1528`.
    - **Issue:** Falls back to `'USD'` when `currency_original` is missing, whereas `expenses.js` and `expenseLedger.js` fall back to `'PLN'`.
    - **Fix:** Standardize fallback currency to `'PLN'` everywhere (matching the schema default).

17. **[P2-5] `PersonBreakdownPanel` uses `text-slate-500` on `bg-slate-900` in minor labels**
    - **Where:** `wayfinder/src/components/budget/PersonBreakdownPanel.jsx:574`, `ExpenseLedger.jsx:973, 1073, 1115`.
    - **Issue:** `text-slate-500` (`#64748b`) on dark slate backgrounds (`#0f172a` / `#020617`) drops below WCAG AA 4.5:1 contrast (~3.8:1).
    - **Fix:** Bump muted metadata text to `text-slate-400` (`#94a3b8`, >6.5:1 contrast).

18. **[P2-6] Minor docs drift on `wayfinder:sync-complete` payload**
    - **Where:** `wayfinder/docs/04_state.md` section 12.3 vs `wayfinder/src/utils/mutationQueue.js:240-242`.
    - **Issue:** Docs say `{ synced, failed, remaining }`, while actual code emits `{ syncedCount, failedCount, remainingCount }`. (`ExpenseLedger.jsx:284` already matches the code.)
    - **Fix:** Reserve doc update for post-implementation sync (do not edit `04_state.md` in this read-only audit).

---

## 3. Per-Person Tab Architecture

Replace the long vertically stacked `Overview + Settle Banner + Expanded PersonBreakdownPanel + Feed` with a crisp, scannable **Tabbed Ledger Shell** inside `ExpenseLedger.jsx` (no `react-router-dom`, no root `/` leaks):

### 3.1 Tab Bar Structure

| Tab | ID | Icon | Badge / Micro-Indicator | Primary Purpose |
| :--- | :--- | :--- | :--- | :--- |
| **All Expenses** | `overview` | `Receipt` | Total count (e.g. `12`) | Trip KPI strip, total spend, category filter pills, search, full chronological feed. |
| **\<Traveler 1\>** | `person:<userId>` | Initials Avatar | Net pill (`+$240` emerald / `-$240` amber / `Settled`) | Dedicated personal dashboard for that traveler. |
| **\<Traveler 2\>** | `person:<userId>` | Initials Avatar | Net pill (`+$240` emerald / `-$240` amber / `Settled`) | Dedicated personal dashboard for that traveler. |
| **\<Traveler N\>** | `person:<userId>` | Initials Avatar | Net pill | Scales cleanly to 3+ travelers via horizontal scroll pills. |
| **Settle Up** | `settle` | `Scale` / `CheckCircle2` | Pending transfers count | Simplified minimum-transfer plan, 1-click Record Settlement, full Settlement Payment Log with undo. |

### 3.2 URL & State Synchronization (`/wayfinder/` Scoped)

- Store the active tab in the URL query parameter `?tab=overview`, `?tab=settle`, or `?tab=person:<userId>` using `window.history.replaceState` (preserving `/wayfinder/poland-christmas-2026/private/expenses` base path).
- Hydrate initial tab from `new URLSearchParams(window.location.search).get('tab')` on mount and listen to `popstate` so browser back/forward works seamlessly without touching `App.jsx` or leaking to root `/`.
- Guard unknown `person:<userId>` params gracefully by falling back to `overview`.

### 3.3 Exact Metrics & Views on Each Person's Tab

When a traveler's tab is active, display a focused, mobile-friendly view:

1. **Compact Identity & Status Header:** Avatar initials, full name, role badge (`Owner`/`Editor`/`Viewer`), `"You"` pill if `person.id === currentUserId`, and a small `"Math Formula"` info button opening the epsilon-safe formula popover.
2. **3-Card KPI Row (`grid-cols-3` compact on desktop, 2+1 on `<640px`):**
   - **Total Paid (Out of Pocket):** Direct expenses fronted in `displayCurrency` (+ subtle note if settlements sent exist).
   - **Total Fair Share:** Sum of allocated splits across all expenses (+ `% of total trip` dynamically computed).
   - **Net Balance:** Owed (`+$X`, emerald) vs Owes (`-$X`, amber) vs Settled (`$0.00`, slate), with accurate direction text derived from the transfer graph.
3. **1-Click Settlement / Reimbursement Action Bar (hidden for `viewer` role):**
   - If the person owes money: primary amber button **`Settle Up ($X)`** pre-opening the Settle modal with exact debtor, creditor, and remaining balance (or jumping straight to `Settle Up` tab when multiple creditors exist).
   - If the person is owed money: subtle emerald pill **`Awaiting $X`** + **`Record Received`** shortcut.
   - Always includes **`+ Add Paid by [FirstName]`** shortcut that opens the Add Expense modal with `formPayer` pre-selected to that traveler.
4. **Segmented Item Filter Pills:**
   - **`All`** (paid by or split involving this person)
   - **`Paid by [FirstName]`** (out-of-pocket charges)
   - **`Outstanding`** (unsettled splits owed by this person OR unsettled splits owed *to* this person, clearly badged)
   - **`Settled`** (only splits involving this person that have `is_settled === 1`)
5. **Compact Category & Card Breakdown (Collapsible on mobile, expanded on desktop):**
   - Clean horizontal bars for Categories (`Flights`, `Hotels`, `Rail/Trans`, `Activities`, `Dining`, `Markets`, `Other`) showing `Paid` vs `Share`.
   - Payment instruments used by this person (card/method counts + totals).

### 3.4 Mobile Ergonomics (`< 640px`)

- **Sticky Scrollable Tab Pills:** `flex items-center gap-1.5 overflow-x-auto scrollbar-none snap-x snap-mandatory -mx-4 px-4 pb-1` so travelers can thumb-swipe across `All`, `Jon`, `Ronnie`, and `Settle Up` with zero horizontal page overflow.
- **Sticky Compact Mobile Action:** Keep `+ Add` button accessible in the ledger header with `min-h-[44px]` touch targets on all action buttons, edit/delete icons, and tab pills.
- **Progressive Disclosure:** On mobile, collapse the Category & Payment Instrument drawer by default inside each person's tab so their KPIs and actionable Outstanding items appear immediately above the fold.

---

## 4. Outside-the-Box "Next Level" Upgrades

Grounded strictly in Wayfinder's existing stack (10-day Poland itinerary, NBP FX proxy, `email-worker.js`, `wayfinder_expenses`, dark-mode React 19 UI):

| # | Upgrade | Impact | Effort | D1 Migration Needed? | Grounded Rationale & Summary |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **A** | **Minimum-Transfers Debt Simplification & Partial Settlement Trail** | High | Low-Med | Optional (No for MVP; Yes for partial audit notes/void status) | Upgrade `calculateSettleUp` to return both *direct* debts and *simplified minimum-transfer* graph (showing "2 payments reduced to 1"), allow entering a **partial payment amount** in the Settle modal, and display a visual timeline of who paid what with timestamps and undo protection. |
| **B** | **Dual-Currency FX Transparency & Rate-Locking** | High | Med | No (uses existing `exchange_rate`, `exchange_rate_date`, `exchange_rate_source`, `is_converted` columns!) | Lock the NBP Table A rate on expense creation/edit (with optional manual override for card FX fee reality, e.g., Amex/Visa spread). Render crisp side-by-side local + home currency pills (`450.00 zł` / `$120.64`) and an **FX variance chip** (`+2.1% vs today's NBP rate`) when live rates drift. |
| **C** | **Itinerary & Email Booking Auto-Linking ("Unlogged Bookings" Radar)** | High | Med | No (links existing `itinerary_item_id` & `document_id` columns) | Surface a compact **"Unlogged Paid Bookings"** banner by comparing `wayfinder_itinerary_items` (from `email-worker.js` / OCR imports) against `wayfinder_expenses.itinerary_item_id`. One tap pre-fills an Add Expense form with title, date, city, vendor, and confirmation ref; plus show cost-per-city and cost-per-day chips. |
| **D** | **Trip Burn Rate, Category Insights & CSV / Print Export** | Med-High | Low | No (100% client-side over loaded expenses + `poland-2026.js` trip dates) | Pure-JS SVG/CSS daily burn rate sparkline (pre-trip booked vs on-trip daily spend), average spend per day across the 10-day Poland window, top category % bars, and **1-click CSV export** (RFC 4180 escaped, UTF-8 BOM for Excel) plus clean `@media print` summary view. |
| **E** | **One-Tap Settlement Share Cards** | Med-High | Low | No (optional `localStorage` handles for Venmo/Zelle/PayPal/Revolut; additive column only if synced) | Inside each person's tab and the Settle Up tab, generate a clean copyable text card ("Poland 2026 Settle-Up: Jon owes Ronnie $183.21 USD (~683.37 zł) for Hotel Experior...") plus quick payment deep-links (Venmo/PayPal/Cash App/Revolut). |
| **F** | **Itemized Receipt / Dinner Splitter** | High | High | Yes (`wayfinder_expense_line_items` additive table) | Inside the Add/Edit Expense modal, toggle "Itemized Receipt" to enter line items (e.g., Pierogi, Żurek, Grzaniec), assign each line to 1+ travelers, and automatically distribute **tax, tip, and rounding cents proportionally** in integer minor units. |

**Recommended MVP Bundle (highest ROI, zero schema risk):** **A + B + D + E**, followed optionally by **C** and **F**.

---

## 5. Phased Implementation Plan

Every phase is independently shippable, minimal, and strictly keeps `/wayfinder/` subpath scoping and pure JS/JSX invariants.

### Phase 1: P0/P1 Audit Fixes (Math, FX, API Hardening & Data Integrity)

- **D1 Migration (Additive, Safe, Zero Destructive DDL):**
  - Create `wayfinder/migrations/003_expense_ledger_indexes.sql` with `CREATE INDEX IF NOT EXISTS` statements only (no `DROP TABLE`, no column drops):
    - `idx_wf_settle_expense` on `wayfinder_expense_settlements(expense_id)`
    - `idx_wf_settle_split` on `wayfinder_expense_settlements(split_id)`
    - `idx_wf_expenses_item` on `wayfinder_expenses(itinerary_item_id)`
    - `idx_wf_expenses_payer` on `wayfinder_expenses(paid_by_user_id)`
  - *Remote D1 Safety Gate:* Do **not** run `wrangler d1 execute --remote` without separate explicit user approval.
- **Files to touch:**
  - `wayfinder/functions/utils/fx.js` *(new tiny helper)*: Shared NBP Table A fetch/cache + fallback converter returning `{ amountUsd, exchangeRate, exchangeRateDate, exchangeRateSource, isConverted }` for `PLN`, `USD`, `EUR`, `GBP`.
  - `wayfinder/functions/api/wayfinder/expenses.js`: Fix P0-1 (delete linked settlements on expense delete, update splits in place on `PUT`), P0-2 (validate settle amount/members/unsettled split, duplicate guard returning `409`), P0-3 (use shared `fx.js` helper and populate FX lock columns), P1-2 (input & integer-cent split-sum validation), P1-3 (journey scoping on all `UPDATE`/`DELETE`).
  - `wayfinder/functions/api/wayfinder/email-worker.js`: Use shared `fx.js` helper for GBP + live NBP rate + FX lock columns.
  - `wayfinder/functions/api/wayfinder/import-jobs.js`: Use shared `fx.js` helper for GBP + live NBP rate + FX lock columns.
  - `wayfinder/functions/api/wayfinder/documents.js`: Also delete `wayfinder_expense_settlements WHERE expense_id IN (...)` during document cascade purge.
  - `wayfinder/functions/utils/deleteAccount.js`: Clean up splits/settlements for expenses created by the deleted user.
  - `wayfinder/src/utils/expenseLedger.js`: Fix P1-4 (full-precision accumulation, integer-cent rounding at output, basis-point percentage closing to `100.00%`), P1-5 (consistent total calculation), P2-4 (`'PLN'` fallback).
  - `wayfinder/src/components/budget/ExpenseLedger.jsx`: Wire `useExchangeRate()` (P0-4), emit `wayfinder:auth-expired` on mutation `401` (P1-1), render error banner with Retry (P1-8), fix `created_at` search (P2-2).
  - `wayfinder/schema-wayfinder.sql`: Append the 4 new `CREATE INDEX IF NOT EXISTS` statements to match migration `003`.

### Phase 2: Per-Person Tabs & Core Ledger UX Optimization

- **D1 Migration:** None required.
- **Files to touch:**
  - `wayfinder/src/components/budget/ExpenseLedger.jsx`: Decompose into tabbed shell (`overview` | `person:<id>` | `settle`), sync `?tab=` via `replaceState`/`popstate` under `/wayfinder/`, replace `alert()`/`window.confirm()` with inline toast + confirm modal, fix `text-slate-400` contrast (P2-5).
  - `wayfinder/src/components/budget/PersonLedgerTab.jsx` *(new focused component)*: Dedicated per-person dashboard with 3-card KPI row, 1-click Settle Up / Add Paid By actions, scoped `All / Paid by / Outstanding / Settled` pills (fixing P2-1), collapsible category & payment instrument breakdowns on mobile, and dynamic multi-traveler labels (fixing P1-6).
  - `wayfinder/src/components/budget/SettleUpTab.jsx` *(new focused component)*: Dedicated Settle Up view with minimum-transfer cards, 1-click settlement trigger, and Settlement Payment Log with undo.
  - `wayfinder/src/components/budget/PersonBreakdownPanel.jsx`: Keep for backwards compatibility or gracefully fold into `PersonLedgerTab.jsx` once approved (zero dead code left behind).

### Phase 3: Modular "Next Level" Upgrades (Pick & Choose)

Each module is isolated so you can select any subset:

- **3A. Minimum-Transfers & Partial Settlements** *(no migration for MVP)*: `expenseLedger.js`, `SettleUpTab.jsx`, `expenses.js` (allow partial amount <= remaining).
- **3B. Dual-Currency FX Rate-Lock & Variance Pill** *(no migration; uses existing columns)*: `ExpenseLedger.jsx`, `PersonLedgerTab.jsx`, `fx.js` (manual rate override input in Add/Edit modal + live variance badge).
- **3C. Itinerary & Booking Auto-Linking Radar** *(no migration)*: `ExpenseLedger.jsx`, new `UnloggedBookingsBanner.jsx` (cross-references `WayfinderContext` `itinerary` items against `expenses.itinerary_item_id`).
- **3D. Burn Rate, Category Insights & CSV/Print Export** *(no migration)*: new `LedgerInsightsStrip.jsx`, `exportLedgerCsv()` helper in `expenseLedger.js`, `@media print` rules in Tailwind classes.
- **3E. One-Tap Settlement Share Cards** *(no migration; handles cached in `localStorage`)*: new `ShareSettleModal.jsx` triggered from `PersonLedgerTab.jsx` and `SettleUpTab.jsx`.
- **3F. Itemized Receipt / Dinner Splitter** *(requires additive migration `004_expense_line_items.sql`)*: new `ReceiptSplitter.jsx`, `expenses.js` persistence for `wayfinder_expense_line_items`.

### Post-Implementation Verification Checklist (for later phases)

- Update `wayfinder/docs/03_features.md` and `wayfinder/docs/04_state.md` (including fixing the `wayfinder:sync-complete` payload note in section 12.3).
- Update root `docs/03_features.md` and `docs/04_state.md` only if shared schema/auth contracts change.
- Run `npm run build` in `wayfinder/` and verify zero errors before any approved deploy.
