# Implementation Plan: Fix Mortgage Account Monthly Ledger Population

**Target Application:** TechTrekGT - Finance OS (`e:/TechTrekGT/finance`)  
**Status:** Proposed (Awaiting User Approval)  
**Pre-Flight Docs Verified:** `docs/04_state.md`, `finance/docs/01_identity.md`, `finance/docs/02_arch.md`, `finance/docs/03_features.md`, `finance/docs/04_state.md`  
**Stack Invariants:** Pure JS/JSX (ESM, zero TypeScript), React 19, Vite 6, Tailwind 3.4, custom `pushState`/`popstate` routing, React Context + hooks, `round2(val)` (`Number.EPSILON`, `-0 -> 0`), `parseMoney`/`cleanNum`, `spreadsheet.worker.js`, user-scoped IndexedDB + CAS backup sync, `/finance/` subpath isolation.

---

## 1. Root Cause Summary & Historical vs. Stale Row Distinction

### Why Mortgage Bills and Credits Fail to Populate
1. **Stale projected `importedLedgerRows` locking dates through `todayStr`:**
   - Multi-year spreadsheet workbook imports (`spreadsheetParser.js:460-512, 1031-1083`) populate `acc.importedLedgerRows` for every calendar day across multiple years (for example, `2026-01-01` through `2027-06-06` in `tests/fixtures/incident-household.json:17-24`).
   - Both `LedgerView.jsx:996-1044` and `ledgerEngine.js:286-295, 324` compute `maxImportDateStr = max(Object.keys(importedRows))` and clamp `effectiveLockEnd = min(maxDataDate, todayStr)`.
   - When `importedLedgerRows` contains stale projected dates past real bank history (into 2027), `effectiveLockEnd` continuously advances with `todayStr` (currently `2026-12-14`). Every day `<= todayStr` becomes `isLockedDay = true`, which suppresses both projected bills (`LedgerView.jsx:1126-1138`, `ledgerEngine.js:346`) and projected earner credits (`allocateEarnerCredit` in `ledgerEngine.js:84-103`) on any day without a pre-stored `dailyMatrix` cell.
2. **Comparison with Migration V8 (`healHoaBankStatementAndPurgeStaleRows` in `budgetMigrations.js:815-1007`):**
   - V8 purged stale projected rows only for HOA (`acc.id === 'acc-hoa'`) using 43 hardcoded bank transactions. All other accounts (including Mortgage) received no stale-row cleanup.
3. **Genuine Historical Bank Rows vs. Stale Projected Workbook Rows:**
   - **Genuine bank CSV/statement imports** (`importer.js:287-298`, `spreadsheetParser.js:972-985`, `spreadsheet.js:754-772`):
     - Never contain keys strictly greater than `todayStr`.
     - Only write `importedLedgerRows` on dates with actual bank `transactions` for that account (plus an optional opening balance anchor on `acc.startDate` or `acc.balanceAsOfDate`).
   - **Stale multi-year projected workbook imports** (e.g. `incident-household.json:17-24` and `fix-23` fixture):
     - Contain future-dated keys (`dKey > todayStr`, such as `2027-01-15`, `2027-06-06`).
     - Populate dense daily calendar rows continuing past the account's latest real `transaction` date (`maxHistoricalTxnDate`), including dates that have already crossed `todayStr` (e.g., `2026-11-01` through `2026-12-14`).
4. **Secondary Gaps Contributing to Mortgage Suppression:**
   - **`enabledEarners: []` inconsistency:** `AccountsPeoplePanel.jsx:706` forbids reducing `enabledEarners` below 1, and `BillsSplitsPanel.jsx:386`, `BillEditorModal.jsx:70`, `DashboardView.jsx:380, 387` treat `[]` as uninitialized (all earners). However, `LedgerView.jsx:858` (`handleToggleEarner`) allows unchecking every earner to `[]`, and `LedgerView.jsx:844`, `ledgerEngine.js:34, 153, 281`, `MainBudgetView.jsx:80` treat `[]` as zero earners (hiding all credit columns and zeroing projections).
   - **Mortgage parser and bill-matching gaps:** `importer.js:56` (`knownSheets`) and `spreadsheetParser.js:295` (`isDailyMatrixSheet`) omit `'mortgage'`; `spreadsheetParser.js:923, 1138` (`parseSingleSheet`) matches bills against unfiltered `existingBills` instead of `targetAccountId` bills first; `spreadsheet.js:571-630` routes any pre-matched cross-account `txn.billId` into `bill.accountId`'s `dailyMatrix` even during a single-account import.

---

## 2. Exact Boundary Rule for the "Crossed `todayStr`" Edge Case

A naive `d <= todayStr` filter fails on `2026-12-14` because stale workbook rows from `2026-12-01` through `2026-12-14` (and all of November 2026) are already `<= todayStr`, keeping Dec 1 Mortgage bill and Dec 1-14 credits locked.

### Shared Detection & Cutoff Algorithm (`computeEffectiveLockBoundary`)
Extract one shared pure helper in `src/utils/ledgerEngine.js`, consumed by `calculateRunningBalanceAsOf`, `LedgerView.jsx`, and Migration V9:

1. **Inputs:** `{ account, transactions = [], dailyMatrix = {}, todayStr }` (defaulting `todayStr` to local `YYYY-MM-DD`).
2. **Collect Historical Anchors (`<= todayStr`):**
   - `accTxns`: transactions where `t.accountId === account.id && t.date && t.date <= todayStr`.
   - `maxHistoricalTxnDate`: latest `t.date` in `accTxns` (or `null`).
   - `importedDates`: sorted keys of `account.importedLedgerRows` (valid `YYYY-MM-DD` strings).
   - `historicalImportDates`: `importedDates.filter(d => d <= todayStr)`.
   - `anchorDates`: set of `{ account.startDate, account.balanceAsOfDate }` that are `<= todayStr`.
3. **Detect Stale/Projected Workbook Contamination (Two Signals):**
   - **Signal A (`hasFutureImportRows`):** `importedDates.some(d => d > todayStr)`. (A real bank statement never contains future-dated balances.)
   - **Signal B (`hasDenseProjectedTail`):** `Boolean(maxHistoricalTxnDate)` AND `historicalImportDates.filter(d => d > maxHistoricalTxnDate && !anchorDates.has(d)).length > 14`. (Catches accounts whose `> todayStr` rows were already stripped by an earlier merge import while leaving dense daily projected rows past the last real bank transaction, without false-triggering on legitimate synthetic or 1-to-14-day reconciliation offsets like `fix-20`.)
4. **Compute Authoritative Cutoff (`effectiveLockEnd` and `purgeCutoffDate`):**
   - **Case 1: Clean real bank statement (`!hasFutureImportRows && !hasDenseProjectedTail`):**
     - Working accounts are completely untouched.
     - `maxImportDateStr = historicalImportDates.length > 0 ? historicalImportDates[historicalImportDates.length - 1] : null`.
     - `maxDataDate = max(maxImportDateStr, maxHistoricalTxnDate)` (already `<= todayStr`).
     - `effectiveLockEnd = maxDataDate` (or `null` if no data).
     - `hasStaleRows = false`.
   - **Case 2: Contaminated projected workbook (`hasFutureImportRows || hasDenseProjectedTail`):**
     - `hasStaleRows = true`.
     - Resolve `realCutoffDate` (always `<= todayStr`):
       1. Primary: `maxHistoricalTxnDate`, if `accTxns.length > 0`.
       2. Fallback (if zero historical `transactions` exist for the account): `maxHistoricalMatrixActivityDate`, computed as the latest date `<= todayStr` with a non-zero `dailyMatrix` activity cell matching `^${account.id}_(\d{4}-\d{2})_(\d{1,2})_(?:bill_|credit_|extra_credit_|other_amount|other_credit_amount)`.
       3. Secondary fallback (if neither transactions nor matrix activity exist): `max(anchorDates)` if present, otherwise `null`.
     - `effectiveLockEnd = realCutoffDate`.
     - Any date `isoDate > effectiveLockEnd` (including `2026-12-01`..`2026-12-14` when `realCutoffDate` is earlier, e.g. `2026-09-30` or `2026-10-31`) evaluates `isLockedDay = false`, immediately unlocking monthly Mortgage bills and earner credits.
5. **Runtime `isLockedDay` Contract:**
   - `isLockedDay = Boolean(isImportMode && effectiveLockEnd && isoDate <= effectiveLockEnd)`.
   - All three calculation paths (`LedgerView.jsx`, `LedgerDataContext.getCalculatedBalanceAsOf`, `spreadsheet.getLedgerRunningBalanceAsOfDate`) use this single helper, preserving 100% 3-engine parity.

### Migration V9 (`purgeStaleProjectedStatementRows` in `budgetMigrations.js`)
- Bump `CURRENT_BUDGET_SCHEMA_VERSION` from `8` to `9` (and update fallback `|| 8` in `src/utils/api.js:268` to `CURRENT_BUDGET_SCHEMA_VERSION`).
- Run `purgeStaleProjectedStatementRows(budget, todayStr)` during `8 -> 9`:
  - For every account in `budget.accounts`, invoke `computeEffectiveLockBoundary({ account, transactions: budget.transactions, dailyMatrix: budget.dailyMatrix, todayStr })`.
  - If `!hasStaleRows`: **skip account completely** (zero mutations to genuine historical bank statement accounts).
  - If `hasStaleRows`:
    - Rebuild `account.importedLedgerRows` keeping only keys `d <= effectiveLockEnd` (plus any explicit `anchorDates` `<= todayStr`).
    - All keys `d > todayStr` AND all stale projected keys `effectiveLockEnd < d <= todayStr` are purged.
    - If rebuilt `importedLedgerRows` is empty and the account has zero historical `transactions`, set `account.ledgerMode = 'projected'` so the account exits stale import-lock mode cleanly.
  - Note: Does NOT delete any `transactions`, `bills`, `people`, `fundingGoals`, or historical `dailyMatrix` cells.
- Also tighten `spreadsheet.js:796-804` (`processSpreadsheetImport` merge path): when merging existing `importedLedgerRows` during a new CSV/spreadsheet import, prune stale future keys (`> todayStr`) and any pre-existing projected tail past the new import's max date so stale rows are never re-persisted.

---

## 3. CAS Backup Sync `<10%` Shrink Defense (`SYNC_SUSPICIOUS`) Safety

### Risk Assessment
- In `src/worker.js:655-666` (`handleSyncBackup`), `POST /api/sync/backup` rejects any non-forced write where `incomingSize < storedSize * 0.1` with HTTP `409` `{ code: 'SYNC_SUSPICIOUS', suspicious: true }`.
- Per `finance/docs/04_state.md:249`, stale multi-year `importedLedgerRows` can account for ~69 KB per account. On a compact budget, purging stale `importedLedgerRows` in Migration V9 could shrink the serialized JSON payload below 10% of `user_backups.data_byte_length`.
- Furthermore, `LedgerDataContext.jsx:419-433` handles `result.conflict` but ignores `result.suspicious`, causing a silent sync stall where the unmigrated v8 cloud backup could later overwrite or conflict with the migrated v9 local state.

### Minimal Safe Mitigation (Preserves Real Data-Loss Protection)
1. **Server-side schema-upgrade verification (`src/worker.js:655-666`):**
   - Only inside the rare `if (incomingSize < storedSize * 0.1)` branch (zero overhead on normal syncs), load the stored `data` JSON from `user_backups` and parse `storedBudget` alongside `incomingBudget` (from `body.data`).
   - Verify **all** of the following before allowing the shrink:
     - `Number(incomingBudget?.schemaVersion || 0) > Number(storedBudget?.schemaVersion || 0)` (strict forward schema migration).
     - Core entity counts are non-decreasing (no accidental wipe):
       - `(incomingBudget.accounts?.length ?? 0) >= (storedBudget.accounts?.length ?? 0)`
       - `(incomingBudget.bills?.length ?? 0) >= (storedBudget.bills?.length ?? 0)`
       - `(incomingBudget.people?.length ?? 0) >= (storedBudget.people?.length ?? 0)`
       - `(incomingBudget.transactions?.length ?? 0) >= (storedBudget.transactions?.length ?? 0)`
   - If all checks pass, log `emitMetric('sync.backup.schema_shrink_allowed', context.requestId)` and allow the CAS push to proceed (normal CAS version checks at lines 632-653 remain fully enforced).
   - Otherwise, keep returning HTTP `409 SYNC_SUSPICIOUS` unchanged so accidental empty/wiped payloads remain 100% blocked.
2. **Client-side handling (`src/context/LedgerDataContext.jsx:419-433`):**
   - Add an `else if (result.suspicious)` branch in `pushCloudBackup` that logs a structured `logSync('CLOUD_BACKUP_SUSPICIOUS', ..., 'warn')` entry so shrink rejections are observable rather than silently dropped.
3. **Cloud restore migration check (`src/context/LedgerDataContext.jsx:446-451`):**
   - Confirmed: cloud payloads stored at `schemaVersion: 8` are truthy on `parsedData.schemaVersion`, so `runBudgetMigrations(dataToRestore)` automatically upgrades v8 -> v9 on restore as well.

---

## 4. `enabledEarners: []` Semantics Alignment

### Findings Across Settings, Bills, Dashboard, and Ledger
- `AccountsPeoplePanel.jsx:592-594, 704-711`: explicitly blocks unchecking the last earner (`if (enabledList.length <= 1) return;`), so users can never intentionally save `enabledEarners: []` in Settings.
- `BillsSplitsPanel.jsx:386-388`, `BillEditorModal.jsx:70-72`, `DashboardView.jsx:380, 387`: all guard with `Array.isArray(acc.enabledEarners) && acc.enabledEarners.length > 0`, treating `[]` as uninitialized / fall back to all earners.
- `LedgerView.jsx:844, 850-863`, `ledgerEngine.js:34, 153, 281`, `MainBudgetView.jsx:80`: omit `.length > 0`, AND `LedgerView.jsx:858` lacks the `<= 1` guard, allowing accidental uncheck of the final earner in the Ledger popover to hide all earner credit columns and zero all credit projections.

### Minimal Targeted Fix
- Standardize on `.length > 0` across `LedgerView.jsx:844`, `ledgerEngine.js:34, 153, 281`, and `MainBudgetView.jsx:80` so `enabledEarners: []` consistently falls back to all `people` (matching Settings/Bills/Dashboard).
- Add `if (currentEnabled.length <= 1) return;` in `LedgerView.jsx:858` (`handleToggleEarner`) and visually disable unchecking the last remaining checked earner in the earner popover (`LedgerView.jsx:1672-1692`), matching `AccountsPeoplePanel.jsx:706`.

---

## 5. Mortgage Parser & Account-Scoped Bill Matching Fixes

1. **Recognize Mortgage sheets in file-type detection and workbook matrix parsing:**
   - `src/utils/importer.js:56` (`detectFileType`): add `'mortgage'` to `knownSheets`.
   - `src/utils/spreadsheetParser.js:295` (`parseSpreadsheet`): add `|| lowerSheet.includes('mortgage')` to `isDailyMatrixSheet`.
2. **Scope `findMatchingBill` in `parseSingleSheet` to `targetAccountId` bills first:**
   - `src/utils/spreadsheetParser.js:923` (flat transaction branch) and `src/utils/spreadsheetParser.js:1138` (daily matrix header branch):
     - Pre-compute `const unarchivedBills = existingBills.filter(b => !b.isArchived);`
     - Pre-compute `const accountScopedBills = targetAccountId ? unarchivedBills.filter(b => !b.accountId || b.accountId === targetAccountId) : unarchivedBills;`
     - In flat transaction branch (line 923): match `findMatchingBill(description, notes, accountScopedBills)` first; only fall back to `unarchivedBills` when `!targetAccountId` (or if falling back, mark `autoMatchedCrossAccount: true` so `spreadsheet.js` knows it was not user-confirmed).
     - In daily matrix branch (line 1138): match `findMatchingBill(h, null, accountScopedBills)` first before falling back to `unarchivedBills`.
3. **Prevent single-account Mortgage imports from misrouting bills in `processSpreadsheetImport`:**
   - `src/utils/spreadsheet.js:571-630`:
     - When `txn.billId` was pre-stamped by parser auto-matching (i.e., not a user override) and belongs to a different account (`bill.accountId && bill.accountId !== accountId`):
       - First attempt to match against `accountBills` (`!b.isArchived && (!b.accountId || b.accountId === accountId)`). If an account-local bill matches, use that bill instead.
       - If no account-local bill matches and `data.targetAccountId` is explicitly set (single-account import), keep emitting the existing `cross_account` warning (`spreadsheet.js:623-628`) for `SpreadsheetImporter`'s `REVIEW_ISSUES` flow, and only write into another account's `dailyMatrix` if the user explicitly assigned `txn.billId` during review; otherwise record as `other_amount` on `accountId` so the debit is never silently dropped from the imported Mortgage account's ledger.

---

## 6. Exact Files & Symbols to Modify (Upon Approval)

| File | Symbol(s) / Line(s) | Planned Change |
|---|---|---|
| `finance/src/utils/ledgerEngine.js` | New `computeEffectiveLockBoundary`; `allocateEarnerCredit` (L34, L153); `calculateRunningBalanceAsOf` (L281-296, L324) | Export shared lock-boundary helper handling `hasFutureImportRows` and `hasDenseProjectedTail` (crossed-`todayStr` rule); align `enabledEarners.length > 0`. |
| `finance/src/components/LedgerView.jsx` | `visiblePeople` (L844); `handleToggleEarner` (L850-863); lock setup (L996-1044); earner popover (L1672-1692) | Consume `computeEffectiveLockBoundary` from `ledgerEngine.js`; align `enabledEarners.length > 0` and guard `<= 1` earner uncheck. |
| `finance/src/components/MainBudgetView.jsx` | Earner filter (L80) | Align `enabledEarners.length > 0` fallback. |
| `finance/src/migrations/budgetMigrations.js` | `CURRENT_BUDGET_SCHEMA_VERSION` (L12); new `purgeStaleProjectedStatementRows` (V9); `runBudgetMigrations` | Bump schema version `8 -> 9`; add generic V9 stale projected row purge using `computeEffectiveLockBoundary`; leave clean working accounts untouched. |
| `finance/src/utils/api.js` | `syncBackup` fallback (L268) | Use `CURRENT_BUDGET_SCHEMA_VERSION` instead of hardcoded `8`. |
| `finance/src/worker.js` | `handleSyncBackup` (L655-666) | Allow `<10%` shrink only on strict forward `schemaVersion` upgrade when core entity counts (`accounts`, `bills`, `people`, `transactions`) are preserved; preserve `409 SYNC_SUSPICIOUS` for all real data-loss shrinks. |
| `finance/src/context/LedgerDataContext.jsx` | `pushCloudBackup` (L419-433) | Handle `result.suspicious` explicitly with structured warning log (`logSync`). |
| `finance/src/utils/importer.js` | `detectFileType` (L56) | Add `'mortgage'` to `knownSheets`. |
| `finance/src/utils/spreadsheetParser.js` | `parseSpreadsheet` (L295); `parseSingleSheet` (L923, L1138) | Add `'mortgage'` to `isDailyMatrixSheet`; scope `findMatchingBill` to `targetAccountId` bills first. |
| `finance/src/utils/spreadsheet.js` | `processSpreadsheetImport` (L571-630, L796-804) | Re-resolve auto-matched cross-account `txn.billId` against `accountBills` first; prevent silent cross-account misrouting on single-account import; prune stale future/projected rows on merge. |
| `finance/tests/fix-09-consistent-credit-rule.test.js` | `computeLedgerViewRows` (L42); `computeCalculatedBalanceAsOf` (L152); lock-end test (L260-270) | Import `computeEffectiveLockBoundary` so the 3-engine parity test stays synchronized with the new crossed-`todayStr` lock rule. |
| `finance/tests/fix-23-hoa-bank-statement-reconciliation-and-stale-rows-purge.test.js` & `finance/tests/unit-migrations-lint.test.js` | `schemaVersion` assertions | Update expected `schemaVersion` from `8` to `CURRENT_BUDGET_SCHEMA_VERSION` (`9`). |
| `finance/tests/fix-mortgage-ledger-population.test.js` (new) | New regression suite | Cover V9 stale row purge, crossed-`todayStr` unlocking, working-account preservation, CAS shrink guard (upgrade vs. wipe), `enabledEarners: []`, Mortgage sheet detection, and account-scoped bill matching. |
| `finance/docs/03_features.md` & `finance/docs/04_state.md` | Post-flight documentation sync | Document Migration V9, `computeEffectiveLockBoundary`, schema-aware CAS shrink check, `enabledEarners` guard, and Mortgage parser support. |

---

## 7. Edge Cases Addressed

1. **Account with stale `2026-11`..`2026-12-14` rows AND `2027-*` rows:** Signal A triggers; cutoff anchors to `maxHistoricalTxnDate` (or `maxHistoricalMatrixActivityDate`), immediately unlocking December 2026 bills and credits while keeping verified prior bank history locked.
2. **Account whose `2027-*` rows were previously stripped, leaving stale `2026-11`..`2026-12-14` rows past `maxHistoricalTxnDate`:** Signal B (`> 14` non-anchor daily rows past `maxHistoricalTxnDate`) detects and unlocks/purges the stale projected tail without touching accounts with normal bank statement rows.
3. **Working accounts with genuine historical bank statements (Checking, Bills, HOA post-V8):** Neither Signal A nor Signal B triggers; `importedLedgerRows` and `effectiveLockEnd` remain 100% unchanged.
4. **Account imported purely from a multi-year workbook with zero flat `transactions`:** Falls back to `maxHistoricalMatrixActivityDate` (or opening anchor), preventing total history unlock while still releasing future/stale months.
5. **Account with `startingBalance` / `balanceAsOfDate` anchor only:** Anchor date is preserved in `importedLedgerRows` so opening balance continuity and `round2(val)` math remain intact (`-0` normalized to `0`).
6. **Small budget shrinking `<10%` after V9 purge vs. genuine accidental wipe:** Worker allows shrink only when `incoming.schemaVersion > stored.schemaVersion` AND `accounts`/`bills`/`people`/`transactions` counts are all `>=` stored counts; accidental wipes still return `409 SYNC_SUSPICIOUS`.
7. **Three-engine parity (`LedgerView`, `getCalculatedBalanceAsOf`, `getLedgerRunningBalanceAsOfDate`):** Single shared `computeEffectiveLockBoundary` eliminates lock-boundary drift across all three engines.

---

## 8. Verification Plan (Executed Only After Approval)

1. **Automated Unit & Math Verification (`e:\TechTrekGT\finance`):**
   - Run existing `node --test` suites (`fix-09`, `fix-20`, `fix-22`, `fix-23`, `fix-november-autoload-and-duemonths`, etc.) and Vitest (`unit-migrations-lint.test.js`).
   - Run new `tests/fix-mortgage-ledger-population.test.js` asserting:
     - Mortgage account with stale `2026-11`..`2027-06` `importedLedgerRows` populates Dec 2026 bill and earner credits on `todayStr = '2026-12-14'`.
     - Working accounts with real historical bank statements retain every historical `importedLedgerRows` entry and exact `round2` running balances.
     - V9 is idempotent (`v9 -> v9` sets `wasMigrated: false`).
     - Worker CAS shrink guard allows `v8 -> v9` shrink with preserved entities and blocks real `<10%` data-loss wipes with `409 SYNC_SUSPICIOUS`.
     - `enabledEarners: []` falls back to all earners in both `LedgerView` and `ledgerEngine`.
     - `detectFileType`, `isDailyMatrixSheet`, `parseSingleSheet`, and `processSpreadsheetImport` detect Mortgage sheets and match Mortgage bills to the Mortgage account first.
2. **Dark-Mode Browser Preview Check (Local Dev Server under `/finance/`):**
   - Start local Vite dev server and inspect `/finance/` in dark mode:
     - Switch to Mortgage account in Monthly Ledger view: verify Mortgage bill appears on its due day, earner credits populate on paydays, running reg/extra/total balances update cleanly, and no stale lock icon covers unlocked December dates.
     - Switch to working accounts (e.g., Bills / Checking / HOA): verify historical locked days, balances, bills, and credits match pre-change expectations with zero regressions.
     - Verify Ledger "Earners" popover prevents unchecking the final remaining earner.
3. **Post-Flight Documentation Synchronization:**
   - Update `finance/docs/03_features.md` and `finance/docs/04_state.md` (no `ARCHITECTURE.md`).
4. **Gated PowerShell Build & Deploy (Only After All Tests & Checks Pass):**
   - `cd e:\TechTrekGT\finance; npm run build` (must succeed with zero errors).
   - `cd e:\TechTrekGT\finance; npm run deploy` (verify live Cloudflare Worker deployment status and URL).
