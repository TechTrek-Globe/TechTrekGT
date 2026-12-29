# Finance OS - State Management & Persistence Architecture

## 1. Overview & Context

Finance OS uses an offline-first state architecture with cloud synchronization. Client state lives in React Contexts backed by IndexedDB, while the cloud backend uses Cloudflare D1 (SQLite) with optimistic concurrency control (Compare-And-Swap) and version history.

## 2. Client-Side State Hierarchy

State is partitioned into four primary layers in the component tree:

```
<AuthProvider>
  └── <BudgetMetadataProvider>
        └── <LedgerDataProvider>
              └── <MainContent />
```

- **`AuthProvider` (`src/context/AuthContext.jsx`):** Manages user session state, authentication claims, and CSRF tokens. Backed by HttpOnly `SameSite=Strict` cookies (`auth_token` and `csrf_token`).
- **`BudgetMetadataProvider` (`src/context/BudgetMetadataContext.jsx`):** Manages accounts, people/earners, bills, funding goals, loans, and categories.
- **`LedgerDataProvider` (`src/context/LedgerDataContext.jsx`):** Manages historical transactions, imported ledger rows, daily matrix balances, and cash-flow projections. `dailyMatrixRef.current` is synchronized on render to prevent stale matrix reads following database seeding.
- **`useBudget()` hook:** Composes metadata and ledger data via memoization for consumer components.
- **Daily Matrix & Credit Resolution:** `allocateEarnerCredit` supports both account-specific resolution and multi-account aggregation for 'all' accounts view, ensuring stored non-zero credits display their exact values while stored zeros display "$ -".
- **Ending Balance Calculation & Bank Variance Invariant (FIX-08):** In `matrixData`, `getCalculatedBalanceAsOf`, and `getLedgerRunningBalanceAsOfDate`, ending balances strictly follow the ledger math formulas (Reg Beg + Extra Beg = Total Beg; Reg Beg - Bills and Deductions (except Other $) = Reg End; Extra Beg (+/-) Other = Extra End; Reg End + Extra End = Total End; Extra = Extra Payment Goal for account +/- Other $) every day without replacement from stored bank ending values (`reg_ending`, `extra_ending`, `importedLedgerRows`). Stored values are preserved for statement variance checks against Total End (`|totalEnd - bank| > 0.01`), displaying 'Differs from bank by $X' in the sticky right Total End column.
- **Unified Credit Lock & Pay Period Deduplication (FIX-09):** All three engines (`LedgerView`, `getCalculatedBalanceAsOf`, `getLedgerRunningBalanceAsOfDate`) enforce the exact same lock boundary: `lock end = min(last imported date, today)`. Past locked dates show only stored/imported credits. Imported bank credits land on the bank date. If an imported credit exists within an earner's pay period, the scheduled payday projection is suppressed to eliminate duplicate credits.
- **Bank Import Ending Balance Separation (FIX-10):** Bank imports via `processSpreadsheetImport` never write or overwrite `reg_ending` keys in `dailyMatrix`. Stated bank running balances are stored exclusively in `account.importedLedgerRows` for statement discrepancy tracking. Existing `reg_ending` cells are preserved untouched.
- **Zero Household Data & Generic Ingestion (FIX-13):** No hardcoded household account names, digits, earner IDs, or default balances exist in source code or default state. Generic CSV imports create zero hardcoded accounts or earners. Goals-versus-bills coverage is generic and dynamic.
- **Double Bill Preservation, Pay Cycle Alignment & Generic Reconciliation (FIX-18 & FIX-19):** Completely eliminated runtime and import-time clamping (`2 * expectedBillAmt`) and the continuous `REPAIR_BILL_DOUBLE` effect in `LedgerDataContext.jsx`. Re-importing or overriding bank transactions never halves real charges. Payday deposit suppression dynamically evaluates person pay cycles (`getPersonTargetPayDaysForMonth`) to match early bank postings and eliminate spurious alerts. Under `strategies.transactions === 'override'`, `processSpreadsheetImport` fully purges stale statement rows and `SpreadsheetImporter.jsx` unblocks authoritative override application. `ColumnHeaderHoverTooltip.jsx` aligns displayed amounts with recorded matrix cells. Upgraded schema version to 4 (`CURRENT_BUDGET_SCHEMA_VERSION = 4`): `healShiftedLedgerRowsAndAlignMatrix` generically aligns `dailyMatrix` bill cells to actual paid transactions and zeroes out alternate scheduled due days dynamically without hardcoded digits, while preserving authentic bank statement rows (`importedLedgerRows`) as immutable comparison history. Pinned `LedgerView.jsx` headers (`Date`, `Day`, `Total Beg`, `Total End`) utilize `rowSpan={2}` at `top-0 z-40` with solid `bg-slate-950` backgrounds. The Total End body cell is `overflow-hidden` and wraps the bank variance text, because the unwrapped text spilled past the 125px sticky column and showed above the header. Schema version 5 (`rebuildLockedMatrixFromTransactions`): per account, locked-history matrix cells (bill, credit, other) are rebuilt from stored transactions via the override import path, and the rebuild is kept only when the variance against the bank statement at the lock boundary strictly shrinks. Root cause of the persistent variance was stale pre-import matrix cells (wrong day, wrong amount, orphan Other $) that no transaction supported.
- **Tiered Bill Matching, Same-Day Multi-Bill Realignment & Beginning Balance Continuity (FIX-21):** Upgraded schema version to 6 (`CURRENT_BUDGET_SCHEMA_VERSION = 6`). In `spreadsheetParser.js`, added tiered bill matching (`findMatchingBill`) to prioritize exact bill name matches and exact aliases over loose substring/keyword contains, preventing payment fee transactions (e.g. "HOA Payment Fee") from erroneously mapping to adjacent bills ("HOA Dues Payment"). In `budgetMigrations.js`, Migration V6 (`healHoaAndBillMappings`) re-associates transactions to exact bill names, realigns `dailyMatrix` so multi-bill same-day debits correctly record each bill's independent amount without overwriting, and heals continuity gaps where an account's `2025-12-31` statement ending row diverged from `2026-01-01` beginning balance. In `LedgerView.jsx`, replaced `rowSpan={2}` sticky table header cells with explicit Row 1 (`top-0 z-40 bg-slate-950`) and Row 2 (`top-[24px] z-40 bg-slate-900`) cells, completely eliminating the vertical gap and browser rendering bleed-through of scrolled variance values above `Total End`.
- **Transaction-Driven Lock Boundary & HOA Bank Statement Reconciliation (FIX-22):** Upgraded schema version to 7 (`CURRENT_BUDGET_SCHEMA_VERSION = 7`). In `getLedgerRunningBalanceAsOfDate`, `LedgerDataContext` (`getCalculatedBalanceAsOf`), and `LedgerView` (`matrixData`), extended the historical lock boundary to include the maximum transaction date (`maxDataDate = max(maxImportDate, maxTxnDate)`), guaranteeing that imported CSV files without a running balance column lock historical days and prevent projected paydays or duplicate bills from projecting onto past dates. In `spreadsheet.js`, updated debit matching to use `findMatchingBill` and accumulate multi-transaction amounts on same-day bills, and set `ledgerMode: 'import'` upon override when transactions exist. Migration V7 (`healHoaStartingBalanceAndLock`) preserves the authentic verified HOA opening balance on 2025-12-31 of $3,013.05 ($2,374.21 reg + $638.84 extra), activates import mode, re-associates debits to bills with homeo/emory keyword support, and realigns daily matrix bill cells to paid charges, reconciling the HOA account running balance cleanly to $1,739.00 as of today.
- **Purge Stale Statement Rows, Target Account Binding & Bank Statement Reconciliation (FIX-23):** Upgraded schema version to 8 (`CURRENT_BUDGET_SCHEMA_VERSION = 8`). In `spreadsheet.js` (`processSpreadsheetImport`), when overriding transactions without incoming statement rows, stale phantom `importedLedgerRows` (such as historical Emory Parc matrix rows projecting $1,514.90 through 2027) are purged so they no longer cause spurious 'Differs from bank by $0.87' warnings. In `SpreadsheetImporter.jsx`, explicitly bound `targetAccountId` to `payloadWithTarget` across both dry-run and commit execution paths so single-account CSV imports consistently map transactions and apply account-level settings. Migration V8 (`healHoaBankStatementAndPurgeStaleRows`) purges stale future/phantom statement rows while maintaining verified 2025-12-31 / 2026-01-01 continuity and aligns authentic bank transactions to reconcile the HOA account cleanly to $1,739.00 as of today.
- **Import-Time Reconciliation Only (FIX-24):** Bank comparison was removed from `LedgerView.jsx`: no `bankBalance`/variance fields, no 'Differs from bank' indicator, no toggle, and no use of stored `total_ending`/`reg_ending`/`extra_ending` matrix cells or transaction `balance` for ledger checks. Ending balances are pure row math. `importedLedgerRows` remains only for lock-boundary and start-date logic. Checks happen at import time in `SpreadsheetImporter.jsx` (`REVIEW_ISSUES` stage) using `importWarnings` from `processSpreadsheetImport` plus a per-date projected-ledger vs file-balance comparison.
- **Merge Realignment, Persistent Alias Learning & Interest Credit Automation (FIX-25):** In `importer.js` and `spreadsheet.js`, merge reconciles date shifts by moving cells to the actual posting date and zeroing out cells on prior days/months within a 35-day window. Unresolved amount conflicts default to merging/updating with imported file actuals. Manual mappings in `SpreadsheetImporter.jsx` immediately update `bankMatchNames` / `matchingKey` on bills and earners, which persists through metadata updates and allows future imports to match automatically via `findMatchingBill` and `matchCreditToEarner`. Interest credits bypass conflict detection and import warnings, directly populating positive `other_amount`. Other $ amounts reset per transaction day upon merge instead of accumulating on top of existing matrix cells, preserving user-defined `other_desc`.
- **Other Description & Comment Preservation (FIX-26):** User-authored comments in the "Other Description" column (`other_desc` and `other_credit_desc`) are strictly protected from overwrite or erasure across both merge and override import paths. In `spreadsheet.js`, override mode retains all comments across all accounts (`key.endsWith('_other_desc') || key.endsWith('_other_credit_desc')`) and only purges transaction cells for the targeted account, preserving non-target account matrix state. Removed `matrixNoteShifts` entirely so that when a bill's actual payment date differs from its scheduled `dueDay`, the user's manual comments on the scheduled date are never moved or cleared (`next[projNoteKey] = ''`). Unmatched credit and debit ingestion prioritizes existing user comments (`priorUserDesc`) and concatenates multiple imported bank descriptions with ` | ` without clobbering existing comments. In `importer.js`, `mergeTransactions` preserves existing transaction descriptions (`ex.description || inc.description`).
- **Last 10 Manual Syncs & Ongoing Single Sync Architecture (FIX-27):** Background auto-sync pushes with `{ auto: true }`, updating only the single active record in `user_backups` without generating historical snapshot rows. Explicit user clicks on "Save Manual Backup Now" pass `{ manual: true, force: true }`, inserting an entry into `user_backup_versions` and pruning older rows to retain strictly the last 10 manual backups. `ALLOWED_KEYS` in `api.js` explicitly permits `schemaVersion` so cloud backups preserve the schema version, and `dailyMatrix` cleaning converts numeric strings via `Number(v)` to prevent dropping valid cell amounts. On restore (`restoreFromBackup`), context sets `schemaVersion = CURRENT_BUDGET_SCHEMA_VERSION`, guaranteeing that legacy migration passes V2-V8 do not execute destructively against restored data. The entire budget including accounts, transactions, imported ledger rows, bills, earners, and full daily matrix state is restored cleanly to IndexedDB and reactive context state.

## 3. Storage & Offline-First Strategy

- **IndexedDB Client Cache:** Primary local data store. Stores full budget documents keyed by user ID to isolate multi-account client state.
- **Offline Mutation Queue:** State modifications apply optimistically to local IndexedDB. If network connectivity is unavailable, updates queue locally until reconnected.
- **Cloud Vault Passcode Gate (`/api/verify-sync-code`):** Authenticated gate requiring valid session and constant-time match against `SYNC_UNLOCK_CODE`.

## 4. Cloud Sync & Concurrency Control (CAS)

- **Endpoint:** `POST /api/sync/backup`
- **Concurrency Guard:** Optimistic lock via `baseVersion` timestamp. Rejects stale writes with HTTP 409 `SYNC_CONFLICT` if `storedVersion > baseVersion`.
- **Payload Schema Enforcement:** Strict schema validation (`validateBudgetPayloadDetailed`) rejects unknown keys, enforces string length limits, and caps array counts (e.g. max 25,000 transactions, 10,000 line items).
- **Suspicious Shrink Defense:** Rejects incoming payloads smaller than 10% of stored backup size with HTTP 409 `SYNC_SUSPICIOUS` unless `force: true` is passed.
- **Byte-Accurate Size Tracking:** Measures payloads with `TextEncoder` in UTF-8 bytes (`data_byte_length`) to avoid multi-byte Unicode drift.
- **Sync Reconcile & Classification Hardening (FIX-29):** (Cloud-wins policy) At login, if the cloud version is newer than the last synced version (or newer than local on a first sync), the cloud budget is applied silently and the stale pending queue is cleared; no conflict dialog is shown. The dialog remains only for mid-session 409s on non-auto pushes. (Addendum) `pushCloudBackup` falls back to the user-scoped `tt_budget_cloud_version:${userId}` when the in-memory version is 0 (prevents spurious 409 with baseVersion 0 after login), refreshes `cloudVersionRef` after queue flushes, and the auto-backup debounce only arms on real data changes (`lastSeenDataRef`, `autoPushPendingRef`), not on dependency-only re-runs. `POST /api/sync/backup` treats a push as a snapshot only when `manual: true` is explicit (unflagged or `auto: true` update `user_backups` only). `pushCloudBackup` in `LedgerDataContext.jsx` forwards `auto`, `manual` and `force`; `flushPendingCloudSync` sends `auto: true`. Login reconcile is single-flight per user (`reconcileUserIdRef`, `reconcileInFlightRef`), uses a content fingerprint to silently adopt identical cloud data, stamps `tt_budget_last_modified:${userId}` with the server version after pushes, suppresses dirty marking during restore/resolution (`suppressDirtyUntilRef`), and dedupes conflicts (`autoConflictPendingRef`, `conflictResolvedAtRef` 10s window). All refs purge on `techtrek:user-logout`.
- **Version Snapshot History (FIX-27):** Separates single ongoing background sync (`user_backups`) from historical rollback snapshots (`user_backup_versions`). Automated background syncs update the ongoing record only, while explicit manual backups record up to 10 historical rollback snapshots for point-in-time recovery without auto-save noise.
- **D1 Write-Storm Prevention & Payload Idempotency (FIX-30):**
  - **Client Seed Hydration Gate (`isSeedHydratedRef`):** The 5-second auto-backup `useEffect` in `LedgerDataContext.jsx` waits for `isDbLoaded && isSeedHydratedRef.current` before clearing `isInitialMountRef`, ensuring initial IndexedDB hydration never triggers false-dirty auto-backups or overwrites `tt_budget_last_modified:${uid}`.
  - **Deterministic Payload Hash Guard (`lastSyncedPayloadHashRef`):** `computePayloadFingerprint` calculates a fast FNV-1a digest over `ALLOWED_BUDGET_KEYS`. Automated pushes (`options.auto === true`) skip network and D1 writes when the ledger fingerprint matches `lastSyncedPayloadHashRef.current`.
  - **Server-Side No-Op Write Guard:** `handleSyncBackup` (`src/worker.js`) checks `CASE WHEN data_byte_length = ? AND data = ? THEN 1 ELSE 0 END AS is_identical` in D1 and short-circuits with `{ success: true, unchanged: true }` when an automated sync payload is unchanged.
  - **Offline Sync Queue Terminal Cleanup:** `pushCloudBackupOptimistic` and `flushPendingCloudSync` (`src/utils/api.js`) immediately purge `cf_pending_sync:${targetLid}` on HTTP 409 Conflict or 4xx validation/permission errors, and refuse to flush queued payloads without a valid `baseVersion` (eliminating blind `force: true` overwrites).
- **Granular Delta Synchronization (FIX-31):**
  - **Endpoint:** `POST /api/sync/delta`
  - **Mutation Op Stream:** Accepts batch payloads (`mutations` array, max 50 ops, capped by `MAX_BODY_DELTA = 64KB`) containing typed mutation operations (`upsert_matrix_cell`, `delete_matrix_cell`).
  - **Targeted D1 Writes:** Emits `INSERT INTO finance_daily_matrix (...) VALUES (...) ON CONFLICT(ledger_id, field_key) DO UPDATE SET num_value = excluded.num_value, str_value = excluded.str_value`, targeting only modified cells. Backed by unique index `idx_finance_daily_matrix_ledger_field` (`0013_delta_sync_constraints.sql`).
  - **Lossless Key Normalization:** Delta endpoint imports `parseMatrixCompositeKey` from `structuredBudgetStore.js` to ensure consistent `accountId`, `monthKey`, and `dayNum` field normalization with snapshot writes while storing the full client key in `field_key`.
  - **Client-Side In-Memory Queue (`src/utils/deltaQueue.js`):** Deduplicates ops by key in a `Map`. Flushes after a 400ms debounce with a 2-second max-wait cap (`MAX_FLUSH_DELAY = 2000`) to guarantee writes dispatch even during continuous editing sessions. Automatically flushes upon reconnect and uses keepalive fetch during `visibilitychange` (`hidden`) and `beforeunload`.
  - **Snapshot Decoupling:** `matrixVersion` is excluded from the auto-backup effect dependencies in `LedgerDataContext.jsx`, stopping full-budget D1 snapshot rewrites on matrix edits while preserving the snapshot path for structural metadata, line item, and transaction changes.

## 5. Backend Transactional Integrity & Compensating Rollbacks (FIN-AUDIT-001)

All D1 SQLite interactions strictly enforce parameterization and rollback safety:

- **Strict SQL Parameterization:** All queries use `?` placeholders with chained `.bind(...)`. Zero template literal variable interpolations are permitted in any query.
- **Compensating Rollbacks on Mutation Failure:**
  - **`handleSyncBackup`:** If an error occurs during or after backup batch execution, the catch block executes a compensating `DELETE FROM user_backup_versions WHERE id = ?` to prevent orphaned version rows in D1.
  - **`register`:** If an error occurs during verification code generation or session issuance after user insertion, the catch block deletes both the user row and any created verification record, preventing orphaned, locked accounts.
  - **`update-profile`:** If an error occurs during profile updates involving email change requests, any newly issued unlinked `email_verifications` record is rolled back.

## 6. Authentication, Authorization & Session Lifecycle Invariants (FIN-AUDIT-002)

Authentication states strictly reflect backend database authority and maintain zero client-side token storage:

- **HttpOnly Cookie Boundaries:** All authentication relies exclusively on `HttpOnly; Secure; SameSite=Strict` cookies (`auth_token` and `csrf_token`) scoped to `/finance` and `/api`. No JWTs or sensitive credentials are ever persisted in `localStorage` or `sessionStorage`.
- **Immediate Credential Purging on 401/403:** Failed token validations (expired signatures, malformed tokens, revoked users, or stale `token_version`) instantly emit `Set-Cookie` headers with `Max-Age=0` across `/finance`, `/api`, and `/`, purging invalid cookies from the browser immediately.
- **Token Version (`token_version`) Invalidation Protocol:**
  - Password resets (`/api/auth/reset-password`), profile password changes (`/api/auth/update-profile`), email changes (`/api/auth/confirm-email-change`), administrative suspensions (`/api/admin/user-status`), and user logouts (`/api/auth/logout`) atomically increment `token_version` in Cloudflare D1.
  - The in-memory / KV session cache (`user-session:<id>`) is explicitly invalidated (`invalidateCachedUser`).
  - Any subsequent request carrying an older JWT with `tv !== token_version` is actively denied with HTTP 401 `SESSION_EXPIRED` and purges cookies on the client.
- **Multi-Cookie Resolution & Collision Recovery:** `getAllTokensFromRequest` extracts all candidate `auth_token` cookies to prevent sub-path collision (e.g. `/` vs `/finance`). Candidate tokens are evaluated sequentially; requests with conflicting dual credentials (both Cookie and Bearer) are actively rejected with HTTP 400.
- **Declarative Route Guarding (`requireAuth` / `withAuth`):** Centralized `requireAuth` middleware uniformly rejects unauthenticated and revoked states without leaking database driver details, returning standardized JSON error payloads.
- **First-Time Sign-In Exemption & Subsequent Verification Protocol:**
  - Upon user registration (`POST /api/auth/register`), the user receives an active authenticated session without requiring upfront email verification, setting `sign_in_count = 1`. For accounts created without a session (`sign_in_count = 0`), the initial sign-in via `POST /api/auth/login` is permitted and increments `sign_in_count` to 1.
  - On subsequent login attempts by unverified accounts (`sign_in_count >= 1 && email_verified !== 1`), `POST /api/auth/login` actively rejects the request with HTTP 403 `EMAIL_VERIFICATION_REQUIRED` and clears cookies.
  - `POST /api/auth/verify-email` supports unauthenticated verification by accepting `{ email, code, rememberMe }`. Upon successful 8-digit OTP validation, it marks `email_verified = 1`, timestamps `email_verified_at`, issues active session cookies (`issueSession`), and returns the public user object so the client immediately enters the dashboard.
  - `POST /api/auth/resend-verification` supports unauthenticated OTP dispatch by accepting `{ email }`, rate-limiting attempts to 3 requests per 300s and delivering a fresh 8-digit verification code.
  - `POST /api/admin/user-verify` enables platform administrators to manually mark any unverified account as verified (`email_verified = 1`, `email_verified_at = datetime('now')`) directly from the Admin Dashboard.
- **Workers Email Routing Infrastructure (SEND_EMAIL):**
  - Transactional authentication and invitation emails dispatch natively through Cloudflare Workers Email Routing (`send_email: [{ name: "SEND_EMAIL" }]`) with sender `noreply@techtrekgt.com` via `dispatchEmail` in `functions/utils/inviteEmail.js`.
  - Dispatches multipart MIME with responsive HTML cards containing styled 8-digit verification tokens, with automatic fallback to `RESEND_API_KEY` or dev console output.
- **Fail-Closed Security Headers (FIX-12):** All responses enforce fail-closed security headers (HSTS and CSP) unless `ENVIRONMENT` is explicitly `'development'` and the request hostname is `localhost` or `127.0.0.1`. Requests bearing ports no longer default to localhost classification (`Boolean(url.port)` stripped), and `http://techtrekgt.com` is omitted from `PRODUCTION_ORIGINS` to deny unencrypted HTTP origin access.

## 7. Financial Math Engine & State Calculation Invariants (FIN-AUDIT-003)

- **Sanitization on Ingestion & Migration:**
  - `cleanNum` and `parseMoney` strip non-numeric formatting (currency symbols, commas, trailing whitespace) and convert accounting parentheses into signed numbers before any raw cell or CSV input enters the state tree.
  - Non-numeric or non-finite inputs (`NaN`, `Infinity`, `null`, `undefined`) are safely coerced to zero (or explicit nulls where required by database schemas), completely blocking silent `NaN` poisoning.
- **State Calculation Invariants:**
  - **Running Balance Precision:** `getCalculatedBalanceAsOf`, `getTotalCashOnHand`, and `getTotalMonthEndCashOnHand` accumulate values using `round2` at each step, preventing sub-cent floating-point accumulation drift over 365-day projection horizons.
  - **Negative Zero Normalization:** Any arithmetic yielding `-0` is automatically converted to `0` by `round2` via `Object.is(val, -0) ? 0 : val`, guaranteeing deterministic state serialization.
  - **Credit Allocation Conservation:** `allocateEarnerCredit` enforces that total earner distributions strictly equal the earner's deposit (`earnerReg + earnerExtra === earnerDeposit`), preventing balance phantom surpluses or deficits.
  - **Ending Balance Row Calculation Invariant:** Every ledger row strictly maintains the following formulas:
    * Reg Beg + Extra Beg = Total Beg
    * Reg Beg - Bills and Deductions (except Other $) = Reg End
    * Extra Beg (+/-) Other = Extra End
    * Reg End + Extra End = Total End
    * Extra = Extra Payment Goal for account +/- Other $
    Stored bank statement balances (`reg_ending`, `extra_ending`, `importedLedgerRows`) are preserved purely for statement discrepancy comparisons against Total End (`|totalEnd - bank| > 0.01` in the sticky right Total End column) and never override row cash-flow math.
  - **Archived Bills Calculation Invariant (FIN-LEDGER-002):** Bills marked as `isArchived` correctly preserve historical ledger math without projecting into the future. Archived bills apply imported actuals and manual matrix overrides exactly as active bills do, but bypass standard scheduled projections (`expectedBillAmt`). This guarantees past `Reg End` totals remain accurate after an active bill is archived, while halting its future cash-flow impact.
  - **Bank Import Ending Balance Separation (FIX-10):** Bank imports via `processSpreadsheetImport` never write or overwrite `reg_ending` keys in `dailyMatrix`. Stated bank running balances are stored exclusively in `account.importedLedgerRows` for statement discrepancy tracking. Existing `reg_ending` cells are preserved untouched.
  - **Spreadsheet Ingestion Bounds (FIX-11):** Upgraded `xlsx` to pinned official SheetJS release (`https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz`). File size is strictly clamped to `MAX_SPREADSHEET_FILE_SIZE = 15MB` and worksheet row count is capped at `MAX_SPREADSHEET_ROW_COUNT = 50,000` prior to parsing in `spreadsheet.worker.js` and client utilities.
  - **Zero Household Data & Generic Ingestion (FIX-13):** Eliminates hardcoded accounts, digits, earner names/IDs, and default balances. Generic CSV imports instantiate zero hardcoded accounts or people.
  - **Preserved Bill Amounts & Zero Silent Rewrites (FIX-14):** Bill amounts remain immutable across reloads. Silent amount rewrites (442.32 / 2601.45 / 2757.68) have been eliminated.
  - **Independent Earner Credit Offsets (FIX-15):** Negative extra savings overrides (`ec`) do not mathematically inflate the regular deposit. The extra offset applies independently, ensuring `runningRegBeg` and `runningExtraBeg` calculate true independent starting balances without double-counting.
  - **Other $ Regular Routing & Deficit Transfer Invariant (FIX-16):** Miscellaneous/other transactions (`otherAmt`) route directly into `regEnding`. When extra savings is in a deficit (`extraEnding < 0`) while regular cash is positive (`regEnding > 0`), an automatic deficit transfer (`transfer = Math.min(regEnding, -extraEnding)`) balances the funds, preventing negative Extra Beg balances from corrupting subsequent daily rows. Schema version bumped to 3 via `healCorruptedLedgerRows` across IndexedDB and Cloudflare D1 storage.
  - **Merge Matching & Full-Clear Override (FIX-17):** `mergeTransactions`/`detectTransactionConflicts` pair imported bank rows to existing ledger entries via a shared logical matcher: same date+amount dedupes silently, same description within 31 days auto-merges and updates the payment date to the bank posted date, and amount mismatches within the window become review-required conflicts. `strategies.transactions === 'override'` in `processSpreadsheetImport` fully clears the transaction list, `dailyMatrix`, and line items, then rebuilds them exclusively from imported Credits/Debits so `getLedgerRunningBalanceAsOfDate` matches the imported bank statement (delta <= $0.01).
  - **Double Bill Preservation, Ghost Matrix Key Pruning & Override Statement Purge (FIX-18):** All bill cells in `dailyMatrix` faithfully record the actual amount paid without artificial clamping against expected scheduled amounts. Pruning of orphaned matrix keys (`pruneOrphanedMatrixKeys` in `budgetMigrations.js`) cleans up residual cells whenever bills, earners, or accounts are removed, ensuring ghost data does not persist across schema migrations. In `processSpreadsheetImport`, when `strategies.transactions === 'override'`, the target account's `startDate` and `startingBalance` are correctly adopted from the imported rows, and transaction/matrix purges are scoped strictly to the target account. `healStaleBankDifferences` migration in `budgetMigrations.js` has been deprecated to prevent overriding correctly imported balances.
  - **Amortization Schedule Integrity:** `AmortizationView` accumulates interest, principal, and balance reductions with deterministic 2-decimal rounding per monthly period, preventing amortized total interest drift.
- **Zero Drift Storage Mandate:** All balances stored in IndexedDB or sent to Cloudflare D1 via `/api/sync/backup` are guaranteed to be finite 2-decimal numbers.

## 8. Frontend State Management & UI Synchronization Invariants (FIN-AUDIT-004)

- **Context Lifecycle & Multi-Account Isolation:**
  - **Global Sign-Out Reset:** `BudgetMetadataContext` and `LedgerDataContext` listen to `techtrek:user-logout` window events. Upon sign-out, all in-memory React state (`budget`, `dailyMatrix`, `lineItems`, `transactions`, `syncPasscode`, `isSyncUnlocked`, `syncConflict`, `cloudVersion`) and tracking refs (`hasAutoPulledRef`, `isPendingSaveRef`) are instantly reset to default starter structures.
  - **Strict User-Scoped Storage & Sync Queue:** IndexedDB database access, pending mutation queues (`getPendingSync`, `clearPendingSync`, `flushPendingCloudSync`), and cloud version markers (`tt_budget_cloud_version:${userId}`) are strictly scoped to `userId`, preventing cross-account data contamination across browser sessions.
- **Asynchronous Error Handling & Rollback Safety:**
  - **Preserved Retries on Disk Save Failure:** If a disk commit in `flushSaveToIndexedDB` fails, `isPendingSaveRef.current` is preserved as `true` and the error is surfaced to `saveError` state, allowing subsequent user edits to retry writing without silent data loss.
  - **Resilient Network Parsing:** All network response handlers use safe JSON parsing (`res.json().catch(() => ({}))`) to guard against unformatted 502/504 HTML error gateways crashing component state.
  - **Conflict Resolution Safety:** `resolveConflictKeepLocal` and `resolveConflictUseCloud` wrap version writes and cloud pulls in guarded `try / catch` blocks to prevent unhandled promise rejections from freezing the sync modal.
- **Guaranteed Loading State Resets (`finally` Block Mandate):**
  - All asynchronous mutation workflows (`isSubmitting`, `isProcessing`, `isVerifying`, `isResending`, `isFlushingCache`, `isClearingCredits`, `isPruning`, `isRestoringGoals`) enforce state cleanup inside `finally {}` blocks.
  - Interactive elements and submission buttons never remain permanently disabled or frozen in loading states following network dropouts or backend rejections.
  - In `SpreadsheetImporter.jsx`, `processFile` guarantees `setIsDragging(false)` and resets `stage` inside a `finally` block to prevent lingering drag highlights or locked parsing spinners.
- **Dynamic Chunk Lifecycle & CSP Nonce State (FIX-CHUNK-CSP):**
  - `<meta property="csp-nonce" />` in `index.html` receives runtime cryptographic nonces via Cloudflare Worker `HTMLRewriter`, enabling Vite's `__vitePreload` helper to attach valid nonces to dynamic module preload links under CSP `'strict-dynamic'`.
  - `lazyWithRetry` in `App.jsx` and `window.addEventListener('vite:preloadError')` in `main.jsx` track reload attempts via `sessionStorage` (`last_chunk_reload`, `last_vite_preload_reload`), preventing infinite reload loops while transparently healing chunk hash drift upon new production deployments.
- **Admin & Maintenance Route Synchronization:**
  - `AdminView` user status updates target the canonical POST `/api/admin/user-status` endpoint with structured payloads (`{ userId, status }`), matching backend Cloudflare Worker routing and avoiding 404 route drift.

## 9. Automated Verification & Typecheck Governance
- **Zero-Error Typecheck Validation (WP-01):** `npm run typecheck` (`tsc -p jsconfig.json`) passes cleanly with zero errors. The JSDoc signature for `pushCloudBackupOptimistic` in `src/utils/api.js` explicitly includes `ownershipConflict?: boolean` to maintain type safety across ownership verification branches.
- **Turnstile Bot Verification Active Integration (WP-02):** Full-stack Cloudflare Turnstile token integration is active. `GET /api/auth/turnstile-config` dynamically delivers configuration to `AuthContext`, and `TurnstileWidget` mounts in `AuthModal` and `AuthPage` to transmit user verification tokens during login and registration, preventing lockout when `TURNSTILE_SECRET_KEY` is configured.
- **Client Route Guarding & Fallback State (WP-03):** `/finance/admin` route access is guarded by user permission checks; unauthenticated or non-admin attempts render an explicit access-denied state with navigation actions back to the dashboard, preventing blank screen states.
- **ErrorBoundary Persistence Purge (WP-04):** `ErrorBoundary.handleReset` triggers `window.indexedDB.deleteDatabase('TechTrekFinanceDB')` on reset requests to ensure corrupt local schemas or state blobs do not prevent client recovery.
- **Vite Clean-Bundle Chunk Splitting (WP-05):** Zero dynamic import chunk collision warnings exist across Vite builds. `indexedDB.js` methods are imported statically across contexts, guaranteeing clean and deterministic asset generation.
- **Sidebar Views Navigation Taxonomy (UI-NAV-01):** The left sidebar views navigation menu in `AppLayout.jsx` maps `{ id: 'settings', label: 'Settings & Setup' }`, ensuring consistent labeling across views and settings sections.
- **Settings Section Navigation Taxonomy (UI-NAV-02):** The settings section navigation in `SettingsView.jsx` and `SettingsModal.jsx` maps `{ id: 'data', label: 'Backup & Sync' }`, establishing consistent label semantics across settings hubs.
- **Per Paycheck Target Calculation Invariant (FIX-24):** `getPersonPerPaycheckTotal` inverts `MONTHLY_DISPLAY_PERIODS` baseline factors (`bi-weekly: round2(monthlyTotal / 2)`, `semi-monthly: round2(monthlyTotal / 2)`, `weekly: round2(monthlyTotal / 4)`, `monthly: round2(monthlyTotal)`), preserving round-trip symmetry with `getPersonMonthlyTotal` and preventing fractional penny drift across pay periods.
- **Shortfall Tooltip & Breakdown State (UI-SHORTFALL-01):** `DashboardView` manages `shortfallTooltipOpen` local state to toggle an accessible breakdown panel (`#shortfall-info-panel`) displaying real-time per-earner net income, obligation totals, and balance indicators.
- **Demo Preset Data Allocation Invariant (FIX-25):** `fakeDemoBudgetData` in `demoPresetData.js` strictly aligns funding goals directly to earner net pay without redundant buffer goals, ensuring demo seed states maintain 100% goals-versus-net-pay coverage and zero artificial shortfall.
- **Earner Monthly Obligation Invariant (FIX-26):** `getPersonMonthlyTotal` sums earner obligations strictly through `getPersonBillMonthlyPortionForAccount` and `getAccountSaveExtraPersonPortion` across accounts, guaranteeing that total monthly obligations for fully-funded accounts strictly equal the earner's monthly deposit without premature sub-cent division rounding drift.
- **Transactions Grid State Mutation & Rollback Invariant (FIX-GRID):** In `LedgerDataContext.jsx`, `moveDailyMatrixCell` captures atomic pre-mutation snapshots of `sourceKey`, `targetKey`, and linked descriptions (`other_desc`, `other_credit_desc`). On mutation failure, the snapshot is atomically restored in a `catch` block to guarantee state integrity. All matrix mutations (`updateDailyMatrixCell`, `moveDailyMatrixCell`, `InlineEdit.onCommit`, `handleCellCommit`) strictly enforce `round2(val)` with `Number.EPSILON` boundary preservation and `-0` elimination. `moveDailyMatrixCell` accepts an optional 9th `targetField` parameter; when provided, `resolvedTargetField = targetField || field` is used for `targetKey` construction and `targetDescKey` resolution, enabling cross-earner credit reallocation (e.g. `credit_[jonId]` -> `credit_[ronnieId]`) within the same account. The `MatrixPointerSensor` activator handler returns `true`/`false` without calling `onActivation`, preserving correct `activationConstraint: { distance: 8 }` enforcement by `DndContext`. The `matrixCollisionDetection` function applies earner-family-aware filtering: when `activeField.startsWith('credit_')`, all `credit_*` droppable containers are eligible drop targets; all other field types (`bill_*`, `other_amount`) retain strict same-column matching. In `DroppableCellTd`, `isCellOver` strictly requires active pointer dragging and field family compatibility (`Boolean(active && isOver && isValidField)`), and `DragOverlay` sets `dropAnimation={null}`, preventing stale or orphaned drop target highlight classes (e.g., green/rose rectangular backgrounds) from persisting in the DOM post-drop.





- **Recent Activity Ledger Authority (FIX-RECENT-STALE):** The `dailyMatrix` is authoritative over stale `personId`/`billId` stamps on transactions when resolving header tooltip Recent Activity; covered by `tests/fix-tooltip-ledger-sync.test.js`.
- **Transactions Grid Lifecycle & Account Switch Optimization (FIX-PERF-ACCOUNT-SWITCH):** In `LedgerView.jsx`, `ActiveDragContext` holds `activeDragField` (null when idle; set on `handleDragStart`, cleared on `handleDragEnd` and `handleDragCancel`). `DroppableCellTd` mounts `useDroppable` dynamically inside `ActiveDroppableCellTdInner` only when an active drag is in progress and compatible, reducing droppable hook unmount/remount churn to zero during account switches. `MatrixCell` routes to `StaticMatrixCell` whenever `!props.draggable`, eliminating `useDraggable` registration overhead across empty and zero-value cells. Switching accounts resets `yearRange` to the active 2-year window (`{ startYear: Math.max(minYear, curYear), endYear: curYear + 1 }`), preventing accumulated multi-year scroll range rows from stalling React re-renders.

---

## 10. Shared Ledger Collaboration & Tenant Isolation State Architecture

Finance OS implements multi-tenant ledger collaboration and access gating ported directly from the Wayfinder platform standard:

### 10.1 Cloudflare D1 Relational Collaboration Schema

```sql
CREATE TABLE IF NOT EXISTS finance_ledgers (
  id          TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL,
  name        TEXT NOT NULL DEFAULT 'Household Budget',
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_finance_ledgers_owner ON finance_ledgers(owner_id);

CREATE TABLE IF NOT EXISTS ledger_invites (
  id            TEXT PRIMARY KEY,
  ledger_id     TEXT NOT NULL,
  invited_email TEXT NOT NULL COLLATE NOCASE,
  role          TEXT NOT NULL CHECK(role IN ('viewer','editor','admin')),
  token_hash    TEXT NOT NULL UNIQUE,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','revoked')),
  invited_by    TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at    TEXT NOT NULL,
  accepted_at   TEXT,
  accepted_by   TEXT
);
CREATE INDEX IF NOT EXISTS idx_ledger_invites_ledger ON ledger_invites(ledger_id);
CREATE INDEX IF NOT EXISTS idx_ledger_invites_email  ON ledger_invites(invited_email);

CREATE TABLE IF NOT EXISTS ledger_shares (
  id         TEXT PRIMARY KEY,
  ledger_id  TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  role       TEXT NOT NULL CHECK(role IN ('viewer','editor','admin')),
  invite_id  TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(ledger_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_ledger_shares_user   ON ledger_shares(user_id);
CREATE INDEX IF NOT EXISTS idx_ledger_shares_ledger ON ledger_shares(ledger_id);
```

### 10.2 Backward Compatibility Invariant
For every existing user, their personal ledger ID is identical to their user ID (`user.id = ledger_id`), aligning directly with `user_backups.id = user.id`. This guarantees 100% backward compatibility for all existing single-user backup records with zero migrations or data restructuring.

### 10.3 Dynamic Tenant Access Resolver
- **Resolver Function:** `resolveLedgerAccess(env, ledgerId, user)` evaluates caller permissions against target ledger:
  - Caller matching `ledger.owner_id` or `ledgerId === user.id` yields `role: 'owner'`.
  - Active `ledger_shares` row yields caller role (`'admin'`, `'editor'`, or `'viewer'`).
  - Platform administrator (`user.role === 'admin'`) yields `role: 'admin'`.
  - Unaffiliated callers yield `role: 'none'`, failing closed with HTTP 403 Forbidden.
- **Backend Sync Hardening:** All `/api/sync/*` endpoints resolve access dynamically against `targetLedgerId` before executing queries.

### 10.4 Client-Side Collaboration State (`LedgerDataContext.jsx`)
- **Active Ledger State:**
  - `activeLedgerId`: ID of currently active ledger (initialized from `sessionStorage` or defaulting to `currentUserId`).
  - `ledgerRole`: Derived access role (`'owner'`, `'admin'`, `'editor'`, `'viewer'`, or `'none'`).
  - `ledgerPermissions`: `{ read, edit, manageShares, isOwner, role }`.
  - `availableLedgers`: List of owned and shared ledgers populated by `GET /api/finance/ledgers`.
  - `isShareModalOpen`: Boolean controlling `ShareLedgerModal.jsx` presentation.
- **Client Read-Only Mutation Guards:**
  - When `ledgerRole === 'viewer'`, mutations in `updateDailyMatrixCell`, `updateDailyMatrixCells`, `moveDailyMatrixCell`, and `pushCloudBackup` exit early without altering refs or queuing sync backups.
- **Tenant Isolation Gate:**
  - When `ledgerRole === 'none'`, `App.jsx` restricts access and renders `NoAccessPanel` instead of exposing private budget views.
- **Session Purge Lifecycle:**
  - On `techtrek:user-logout` window events, `LedgerDataContext` resets `activeLedgerId`, sets `ledgerRole` to `'owner'`, empties `availableLedgers`, closes modals, and removes `finance_active_ledger_id` from `sessionStorage`.

---

## 11. Cross-App Account Isolation & Administration State

### 11.1 Dynamic App Filtering (`GET /api/admin/stats`) & Dedicated D1 Database (`finance-os-db`)
- Finance OS operates on its dedicated Cloudflare D1 database `finance-os-db` (ID: `1746a2c8-2653-4136-8301-d217748621fa`), initialized via `finance/finance-schema.sql`, `finance/migrations/0012_deep_relational_normalization.sql`, and `finance/migrations/0014_finance_muse_api.sql` (adding `finance_api_audit`) across 24 structured relational tables:
  - Identity & Auth: `users`, `password_resets`, `email_verifications`
  - Collaboration: `finance_ledgers`, `ledger_invites`, `ledger_shares`
  - Domain Tables: `finance_ledger_settings`, `finance_accounts`, `finance_people`, `finance_bills`, `finance_transactions`, `finance_line_items`, `finance_funding_goals`, `finance_loans`, `finance_daily_matrix`
  - Normalized Tables (Migration 0012): `finance_account_statement_rows`, `finance_bill_splits`, `finance_person_allocations`, `finance_account_splits`, `finance_dashboard_widgets`, `finance_categories`
  - Snapshots & Version History: `user_backups`, `user_backup_versions`
- **Deep Relational Normalization (Phase 2):**
  - Statement row comparison maps (`importedLedgerRows`) are fully normalized into `finance_account_statement_rows` (`PRIMARY KEY (ledger_id, account_id, date_key)`), shrinking `finance_accounts.extra_json` from 69 KB down to < 300 bytes (99.6% reduction).
  - Explicit scalar columns (`starting_balance`, `extra_starting_balance`, `balance_as_of_date`, `start_date`, `ledger_mode`, `is_archived`) are promoted directly to SQL columns on `finance_accounts`.
  - Splits and allocations (`splits_json`, `account_allocations`, `saveExtraSplits`, `overflowSplits`) are decomposed into discrete junction tables (`finance_bill_splits`, `finance_person_allocations`, `finance_account_splits`).
  - Settings arrays (`dashboard_widgets_json`, `custom_categories_json`) are normalized into `finance_dashboard_widgets` and `finance_categories`.
  - Delta-only storage with `_p` (present keys set) in `structuredBudgetStore.js` ensures 100% key-for-key idempotency and zero full-item duplication in `extra_json`.
- Accounts in `finance-os-db` are strictly filtered so Finance OS has zero awareness of other platforms:
  - A user is recognized as a Finance user only if they have active rows in `user_backups`, `user_backup_versions`, `finance_ledgers`, or `ledger_shares`, or if their `users.created_app` is `'finance'` or role is `'admin'`.
  - Accounts belonging exclusively to other platforms (such as Wayfinder or Outpost) are completely omitted from API responses and never rendered in the UI.
- `totalUsers` and `users` reflect strictly Finance-scoped accounts.

### 11.2 Collaborator Membership Governance (`/api/admin/ledger-membership`)
- Administrators can manage collaborator permissions (`viewer`, `editor`, `admin`) on Finance household ledgers (`finance_ledgers`), or disconnect collaborators via `POST /api/admin/ledger-membership/remove`.
- **Zero-Write Virtual Personal Ledger Resolution (FIX-30):** `GET /api/admin/stats`, `resolveLedgerAccess`, and `GET /api/finance/ledgers` are strictly read-only and synthesize default personal ledger entries in memory when a `finance_ledgers` row does not yet exist, reserving `ensureLedgerTables` and `INSERT OR IGNORE INTO finance_ledgers` strictly for explicit mutation endpoints (`POST / PUT / DELETE`).

### 11.3 Universal Cascading Account Deletion (`deleteUserAccount`)
- Executed by administrative endpoints `POST /api/admin/user-delete` and `DELETE /api/admin/user`.
- Checks `sqlite_master` for table existence and executes atomic cascading cleanup across all dependent records:
  - `ledger_shares` (both as collaborator and owner)
  - `ledger_invites` (both invited email and invited_by)
  - `user_backups` and `user_backup_versions`
  - `finance_ledgers`
  - `email_verifications` and `password_resets`
  - `wayfinder_*` and `auction_*` tables (if present)
  - `users` (primary record)
- If the calling administrator deletes their own account, session cookies are cleared automatically.

## 12. Security, Persistence & Math Remediation Invariants (Phase 1 & 2 Audit)

### 12.1 Authentication & Session Cache State Invariants
- **Session Cookie & CSRF Cleanup Order:** In `AuthContext.jsx`, `setCsrfToken(null)`, `setUser(null)`, and local session storage purges execute inside a `finally` block *after* `await apiFetch('/api/auth/logout')`, ensuring CSRF verification passes on the logout call and credentials clear even on network failure.
- **Inactivity Timer Closure Stability:** The 15-minute inactivity timeout invokes `logoutRef.current()` rather than an inlined stale closure, ensuring clean session termination during uninterrupted usage.
- **Client Routing Transition:** Session expiry events (`techtrek:session-expired`) dispatch `techtrek:navigate` with `{ path: '/finance' }`, allowing the single-page application router to handle view state transitions without raw `pushState` de-synchronization.
- **KV Edge Session Caching (`USER_CACHE`):** Namespace `17a4f483c801496e92837c1b050c66e4` is currently commented out in `finance/wrangler.jsonc` (not bound live); active session revocation still invalidates isolate memory (`invalidateCachedUser`) and D1 `token_version`.

### 12.2 Delta Queue & CAS Persistence Invariants
- **Delta Queue Deduplication Keying:** Delta mutation queue in `src/utils/deltaQueue.js` keys operations strictly by `${ledgerId}:${key}` (excluding operation type), ensuring `upsert -> delete -> upsert` pipelines resolve last-write-wins without duplicate statement generation.
- **Terminal Rejection Cleanup:** Permanent 4xx HTTP responses (`400`, `403`, `404`) during delta flushes drop the rejected mutations from `pendingOps` and broadcast `techtrek:delta-sync-rejected` rather than re-enqueuing failing operations indefinitely.
- **CAS Verification Sequencing in `handleSyncBackup`:** The Compare-And-Swap batch update against `user_backups` executes and checks `changes > 0 || force` *before* generating and batching relational statements via `buildStructuredWriteStatements`. Stale client pushes are rejected with HTTP 409 `SYNC_CONFLICT` without modifying relational tables.
- **Delta Sync Timestamp Bumping:** `handleSyncDelta` updates `user_backups.updated_at_ms = Date.now()` upon processing matrix cell mutations, ensuring subsequent `GET /api/sync/restore` requests receive a fresh ETag and do not return stale HTTP 304 responses.
- **Relational Loan Schema Integrity:** Loan fields (`interestCompounding`, `paymentFrequency`, `paymentType`) are bound to first-class table columns in `finance_loans` and mapped to/from `extra_json` fallback without loss. Database read errors propagate as HTTP 500 rather than swallowing exceptions.

### 12.3 Financial Math & Running Balance Invariants
- **Strict Currency Validation:** Multi-dot and multi-minus numeric strings are rejected by `round2()` and `isValidMoney()`, returning safe default zeros.
- **Canonical Running Balance Engine:** `calculateRunningBalanceAsOf` in `src/utils/ledgerEngine.js` unifies balance projection across `LedgerDataContext.jsx` and `spreadsheet.js`, enforcing a unified `2024-01-01` baseline date, checking `lineItems` overrides, filtering archived bills, and capping iteration loops at `maxDays = 1826`.
- **Importer Column Alignment & Bi-Weekly Math:** `parseGenericFlat` preserves raw column indices across blank headers, and `matchCreditToEarner` standardizes bi-weekly earner matching on `(amount * 26) / 12`.
- **Migration Fixture Gating:** V7 and V8 migrations in `budgetMigrations.js` are strictly guarded by `hasHoaAcc` (`acc.id === 'acc-hoa'`) or `options.enableHouseholdRecovery`, ensuring non-fixture user budgets are never mutated by legacy fixture logic.

## 13. Multi-Tenant State Isolation, Viewer Enforcement & Performance (Phase 3 & 4 Audit)

### 13.1 Multi-Tenant IndexedDB Partitioning & Connection Lifecycle (`src/utils/indexedDB.js`)
- **Key Scoping:** Storage keys are partitioned strictly by `(userId, ledgerId)` via `budgetRecordKey(userId, ledgerId)` (`budget:<userId>:<ledgerId>` or `budget:<userId>`), preventing cross-user data leakage on shared browser profiles.
- **Targeted Storage Clears:** Reset operations execute single-key deletions instead of clearing the entire object store, preserving unrelated tenant records.
- **Immutable Caller State:** State persistence treats `budgetData.owner_id` as immutable, preventing accidental object reference mutations during save passes.
- **Connection Lifecycle Management:** The database connection is cached with an explicit `closeDB()` helper and `onversionchange` listener, preventing database lockups when executing `indexedDB.deleteDatabase`.
- **Actionable Database Recovery:** `AppLayout.jsx` surfaces `dbLoadError` states with explicit "Pull from Cloud" and "Reset Local Database" actions, eliminating indefinite loading screens.
- **Aborted Ledger Switches:** `switchLedger` in `LedgerDataContext.jsx` cancels in-flight requests using `AbortController` and validates data before switching `activeLedgerId`.

### 13.2 Read-Only Viewer Enforcement & Cascading Model Invariants
- **Context Mutator Guards:** `ledgerRole === 'viewer'` and `!ledgerPermissions.edit` are enforced across `BudgetMetadataContext` setters and `LedgerDataContext` mutators.
- **UI Control Disabling:** Mutating controls across `LedgerView`, `DashboardView`, `AmortizationView`, `MainBudgetView`, `SpreadsheetImporter`, and Settings subpanels are disabled or hidden for viewers.
- **Atomic Loan Creation:** `addLoan` in `BudgetMetadataContext.jsx` returns the generated loan ID for immediate selection and schedule inspection in `AmortizationView`.
- **Cascading Metadata Deletion:** Deleting an account removes dependent `fundingGoals`, `loans`, `saveExtraSplits`, and `overflowSplits`; deleting a person removes dependent `fundingGoals`, `bills.splits`, `saveExtraSplits`, and `overflowSplits`.

### 13.3 SheetJS Worker Decoupling & Backup Ingestion Whitelist
- **Dynamic Vendor Loading:** Main-thread fallback paths in `spreadsheetWorkerClient.js` and `ImportExportSubPanel.jsx` load `xlsx` via dynamic `import('xlsx')`, keeping SheetJS out of the primary entry chunk.
- **Decoupled Parser Utilities:** Spreadsheet parsing and transaction matching logic are isolated in `src/utils/importerHelpers.js`.
- **Whitelist Backup Validation:** JSON backup files are validated against the `ALLOWED_BUDGET_KEYS` schema whitelist (`budgetSchema.js`) before restoration.
- **Conditional ETag Caching:** Client-side caching (`apiEtagCache` with `If-None-Match` and 304 handling) optimizes `/api/sync/restore` and `/api/sync/versions` queries.

### 13.4 Zero-Dependency UX & Navigation Enhancements
- **Modal Accessibility:** Modals (`SettingsModal.jsx`, `ShareLedgerModal.jsx`, `AuthModal.jsx`) implement `Escape` key close listeners and restore focus to trigger elements.
- **Amortization Schedule Pagination:** Replaced the hard `.slice(0, 36)` cap with 60-period interactive pagination, period ranges, and previous/next controls.
- **Ledger Windowing & Navigation:** `LedgerView.jsx` features active month windowing (+/- 4 months rendered with distant month placeholders and "Scroll into view" triggers), instant text and status filters, `Ctrl+J`/`Cmd+J`/`T` Jump to Today, and cell keyboard navigation.
- **Bills Table Alignment & Grid Separators (`MainBudgetView.jsx`, `InlineEdit.jsx`):** `InlineEdit` honors explicit `justify-start` / `justify-center` overrides without CSS specificity collision against `justify-end`, and `MainBudgetView` enforces cell-level `border-b border-slate-800/80` and `border-r border-slate-800/80` grid dividers across `thead`, `tbody`, and `tfoot` (`border-t-2 border-slate-700`) under `border-separate border-spacing-0`.
- **Recurring Bill `dueMonths` & Matrix Null/Lock Consistency:** `structuredBudgetStore.js` preserves `bill.dueMonths` across D1 save/restore round-trips (`finance_bills.due_months`), `LedgerView.jsx` ignores `null`/`''` bill matrix values consistently with `calculateRunningBalanceAsOf` (while treating numeric `0` as an explicit per-date suppression override), and `processSpreadsheetImport` (`spreadsheet.js`) prunes stale future `importedLedgerRows` (`> todayStr`) on merge imports to prevent unintended lock boundary advancement. Verified by `tests/fix-november-autoload-and-duemonths.test.js`.
- **Schema Version 9 (`CURRENT_BUDGET_SCHEMA_VERSION = 9`) & Forward-Only Lock Boundary Invariants (FIX-32):**
  - `computeEffectiveLockBoundary` (`src/utils/ledgerEngine.js`) is the single source of truth for `isImportMode` and `effectiveLockEnd` across `LedgerView.jsx`, `calculateRunningBalanceAsOf`, and `budgetMigrations.js`. On imported accounts, `effectiveLockEnd` locks all past dates strictly before today (`yesterdayStr`, or `todayStr` if a real bank transaction posted on `todayStr`), preventing duplicate projections in the past while allowing today and future dates (`>= todayStr`) to project cleanly forward.
  - Migration V9 (`purgeStaleProjectedStatementRows` in `src/migrations/budgetMigrations.js`) purges only stale future workbook `importedLedgerRows` (`> effectiveLockEnd`) while preserving all past historical rows (`< todayStr`) and account `ledgerMode`.
  - `isAllowedSchemaMigrationShrink` (`src/worker.js`) permits `<10%` payload shrinkage in `handleSyncBackup` only when `incoming.schemaVersion > stored.schemaVersion` and core entity counts (`accounts`, `bills`, `people`, `transactions`) are non-decreasing; `LedgerDataContext.jsx` logs `result.suspicious` warnings explicitly.
  - `enabledEarners: []` consistently falls back to all household earners (`.length > 0` check) across `LedgerView.jsx`, `ledgerEngine.js`, and `MainBudgetView.jsx`, and `handleToggleEarner` (`LedgerView.jsx`) prevents unchecking the final remaining earner.
  - `importer.js` (`knownSheets`), `spreadsheetParser.js` (`isDailyMatrixSheet`, account-scoped `findMatchingBill` in `parseSingleSheet`), and `spreadsheet.js` (`processSpreadsheetImport`) recognize Mortgage sheets and prevent single-account auto-matched debits from silently misrouting into another account's `dailyMatrix`. Verified by `tests/fix-mortgage-ledger-population.test.js`.
- **Cookie-Authenticated Auto-Load & Auto-Save Defaults:**
  - `isAutoCloudBackupEnabled` (`cf_auto_backup_enabled`) and `isSyncOnLoadEnabled` (`cf_sync_on_load_enabled`) default to `true` when unset in `BudgetMetadataContext.jsx`, while preserving explicit `'false'` opt-outs.
  - `LedgerDataContext.jsx` clears `dbLoadError` and sets `isDbLoaded(true)` on `/api/sync/restore` HTTP 404 for new accounts, flushes `autoPushPendingRef` on `visibilitychange` (`hidden`) / `beforeunload` / `pagehide`, and requires `isAuthenticated` before calling `enqueueDelta`.
  - `flushPendingCloudSync` (`src/utils/api.js`) passes `baseVersion: 0` when `tt_budget_cloud_version:<uid>` is unset so initial offline-queued backups use safe CAS rather than being dropped.
- **Interest -> Reg, Other -> Extra & Display-Only Negative Debit State:**
  - `calculateRunningBalanceAsOf` (`src/utils/ledgerEngine.js`) and `LedgerView.jsx` (`matrixData`) route `interest_amount` (signed) strictly to `Reg` and `other_amount` / `other_credit_amount` to `Extra` when `showExtra` is true (falling back to `Reg` when `enableExtraSavings === false`). Retroactive read-time rule with zero stored snapshot rewrites.
  - Existing historical `other_amount` cells remain untouched until owner approves any historical shift; `structuredBudgetStore.js` and `POST /api/sync/delta` store `interest_amount` losslessly without D1 DDL changes. Old backups without `interest_amount` or `categories` restore with `interestAmt === 0`.
  - `columnTotals` (`LedgerView.jsx`) tracks `interest`, `interestInflows`, and `interestOutflows` via `round2` (no separate Inflows/Outflows Summary card exists in `LedgerView.jsx`).
- **Schema Version 10 (`CURRENT_BUDGET_SCHEMA_VERSION = 10`) & Post-Deploy Fixes State:**
  - `CURRENT_BUDGET_SCHEMA_VERSION` bumped from `9` to `10` in `src/migrations/budgetMigrations.js`. Migration V9 -> V10 executes `migratePureInterestEntries`, migrating only pure single-entry `"interest"` / `"interest credit"` `other_desc` cells from `other_amount` to `interest_amount` (parsed with `parseMoney` + `round2`), combining existing `interest_amount` values via `round2`, deleting migrated `other_amount` / `other_desc` keys, and skipping merged (`|`) or non-numeric entries safely.
  - `LedgerDataContext.jsx` `restoreFromBackup` invokes `migratePureInterestEntries` directly after `runBudgetMigrations` so backups missing `schemaVersion` still migrate pure Interest entries cleanly while continuing to bypass V2-V8 legacy migrations (FIX-27).
  - `AppLayout.jsx` header KPI pill `Net Flow` formats through `fmtSignedMoney(netFlow, { showPlus: true, zeroText: '$0.00' })`.
  - `LedgerView.jsx` Interest tooltip reads `"Interest (routes to Reg). Positive = credit, negative = charge."`, sticky left columns align at `Date` (`88px`, `left-0`, `z-[42]`/`z-[23]`), `Day` (`54px`, `left-[88px]`, `z-[41]`/`z-[22]`), and `Total Beg` (`84px`, `left-[142px]`, `z-[40]`/`z-[21]`) across `thead`, `tbody`, and `tfoot`. Bidirectional Extra-to-Reg deficit spillover in `ledgerEngine.js` and `LedgerView.jsx` remains untouched.
  - Verified by `node --test tests/finance-interest-other-formatter.test.js` (14/14 passing), `npm test` (545/545 passing), `npm run test:unit` (103/103 passing across 15 files), and `npm run build` (exit 0).
- **Schema Version 11 (`CURRENT_BUDGET_SCHEMA_VERSION = 11`) & Total Beg Sticky Opaque Fix State:**
  - `CURRENT_BUDGET_SCHEMA_VERSION` bumped from `10` to `11` in `src/migrations/budgetMigrations.js`. `migratePureInterestEntries` now matches pure trimmed, case-insensitive `other_desc` values `"interest"`, `"interest credit"`, and `"interest earned"` (still a strict full-string match: never `|`-merged or extended descriptions). Amounts parse via `parseMoney` + `round2`, combine into `${prefix}_interest_amount`, delete the migrated `other_amount` / `other_desc` keys, and route to Reg.
  - Migration V10 -> V11 re-runs `migratePureInterestEntries` and records `details.v11.migratedInterestCount`, so profiles already persisted at `schemaVersion: 10` migrate Dec 21 `"Interest Earned"` entries on load; a second run is a no-op (`wasMigrated: false`).
  - `LedgerView.jsx` `row.isHistoricalLock` rows no longer carry `opacity-70` / `hover:opacity-90`, keeping the sticky `Date`, `Day` (`NOW` / `START` badge), and `Total Beg` cells fully opaque so scrolled columns never show through them during mid-to-far-right horizontal scroll. Widths (`88px` / `54px` / `84px`), sticky offsets (`left-0` / `left-[88px]` / `left-[142px]`), and z-index layering (`thead` `z-[42..40]`, `tbody` `z-[23..21]`, `tfoot` `z-[42..40]`) are unchanged and confirmed in Chromium at every scroll position.
  - Verified by `node --test tests/finance-interest-other-formatter.test.js` (15/15 passing), `npm test` (545/545 passing), `npm run test:unit` (103/103 passing across 15 files), and `npm run build` (exit 0). Deploy not yet run.
- **Muse Programmatic API Key Bridge State (`MUSE_API_KEY` + `MUSE_OWNER_USER_ID`):**
  - Provisioned dedicated 32-byte URL-safe base64 `MUSE_API_KEY` and `MUSE_OWNER_USER_ID` (`usr-1785511589441-3fvgv`) in gitignored `finance/.dev.vars` and Cloudflare Worker `techtrek-budget` secrets.
  - `functions/utils/auth.js` (`authenticate`) resolves `museAuthPayloads.get(request)` with `source: 'muse'` (exempting programmatic key calls from double-submit CSRF cookies while preserving browser cookie CSRF, CAS `baseVersion` concurrency, and `resolveLedgerAccess` tenant checks).
  - `src/worker.js` scopes `validateMuseApiKey` strictly via `isMuseEligibleFinanceRoute` (sync + ledger routes only), excludes `/api/admin/*` and `/api/auth/*`, falls through to standard JWT auth for non-matching 3-segment Bearer JWTs, enforces case-insensitive `users.status` active/suspended checks, and rejects mixed cookie+key requests with HTTP `400`.
  - Verified by `npm test` (545/545 passing), `node --test tests/muse-api-key.test.js` (10/10 passing), deployed `techtrek-budget` version `b1b291ca-4fd0-4e90-85e0-207559e944b9`, and live smoke tests (`200` valid key/bearer, `401` invalid key, `400` mixed cookie+key, `401` on `/api/admin/stats` and `/api/auth/me`).
  - **Custom Muse router fix (`functions/api/muse/index.js`):** Fixed `matchRoute()` from `r.regex.exec(path)` to `r.pattern.exec(path)` and stripped the `/finance` prefix before route matching in `handleMuseRequest()`; deployed `techtrek-budget` version `0c4c138d-9c38-4dbc-8573-916c2a58b0ce`.
- **P0 Data-Loss & Truthful Sync State (2026-12-23 Audit, Deployed):**
  - Decision 1 default selected: **verify-first gate** (`VerifyEmailGate.jsx` in `App.jsx`). Unverified users (`emailVerified === false`) cannot access Dashboard, Ledger, Bills, or Settings until verified.
  - `LedgerDataContext.jsx` exposes `isCloudSyncing`, `cloudSyncError`, `lastSyncedAt`, and `retryCloudSync`; binds `loadedRecordKeyRef.current = currentUserId` on `404` and triggers automatic first backup on `404` with local data and on `emailVerified: false -> true`.
  - `src/utils/syncStatus.js` exports `deriveSyncStatus` and `deriveLocalSaveLabel` consumed by `CloudSyncSubPanel.jsx`, `AppLayout.jsx`, `SettingsView.jsx`, and `SettingsModal.jsx`.
  - `BudgetMetadataContext.jsx` sets `dbLoadError` on IndexedDB `catch` and exports `retryDbLoad`; `AppLayout.jsx` hides the KPI pill during `!isDbLoaded || dbLoadError` and shows `Retry`, `Restore from Cloud`, `Export Diagnostics`, and `Reset Local Database`.
  - Verified with `npm test` (`562/562` passing across `114` suites, including `17` new tests in `tests/fix-p0-data-loss-and-sync-truth.test.js`), `npm run build` (exit 0), and deployed `techtrek-budget` version `f9ebe472-1bf0-4d8b-9223-ea08ab98ac9b` (`techtrekgt.com/finance`, `techtrekgt.com/finance/*`).
- **P0.1 Signup Transition, First-Backup Auto-Push & Gate Controls State (2026-12-23, Deployed):**
  - `AuthContext.jsx` validates `register()` user payloads, sets `accountMayExist` on 5xx/network/missing-user responses, emits sanitized signup telemetry, and marks `emailVerified: true, pendingEmail: null` strictly on `confirmEmailChange` (never on `updateProfile`).
  - `VerifyEmailGate.jsx` displays a disabled email input (`verify-gate-email`), "Check your email" framing, 60s resend countdown, Change Email (current-password confirmation), and explicit `Sign Out`. `resend-verification.js` supports resending to `auth.user.pending_email` for authenticated unverified callers.
  - `BudgetMetadataContext.jsx` and `LedgerDataContext.jsx` gate background DB load errors, ledger access/list fetches, initial restore reconcile, and auto-push on `isVerifiedSession` (`emailVerified !== false`), resetting reconcile guards on `emailVerified: false -> true`.
  - `LedgerDataContext.jsx` tracks reactive `isSeedHydrated` and `isAutoPushPending`, exposes `scheduleFirstCloudBackup` on `updateDailyMatrixCell` / `updateDailyMatrixCells` when `!lastSyncedAt && cloudVersionRef.current === 0`, fixes `savePendingSync(budgetRef.current, '', targetLid)` argument order, and clears `cloudSyncError` + sets `lastSyncedAt` in `handleOnlineRetry`.
  - Verified with `npm test` (`573/573` passing across `118` suites, including `11` new tests in `tests/fix-p0-1-signup-and-first-backup.test.js`), `npm run build` (exit 0), and deployed `techtrek-budget` version `2dba6e61-5813-4b75-bfa9-22ebc741bcfd` (`techtrekgt.com/finance`, `techtrekgt.com/finance/*`; health checks `GET /finance/api/health` -> `200`, `GET /finance/` -> `200`).
- **P0.1 Defect B Follow-Up State (In-Session Auto-Push & Queue Residue Fix, 2026-12-23, Deployed):**
  - `LedgerDataContext.jsx`: `fetchLedgerAccess`, `pullCloudRestore`, `switchLedger`, `reconcile`, and `clearAllData` now depend on stable destructured setters from `BudgetMetadataContext` (`setMetadataLedgerRole`, `setMetadataLedgerPermissions`, `setMetadataDbLoadError`, `setMetadataIsDbLoaded`) instead of the entire `metadata` object, and `fetchLedgerAccess` skips state updates when role/permissions are shallow-equal, breaking the ~200ms refetch loop that repeatedly recreated `pushCloudBackup` and cleared the 5s auto-backup timer.
  - `LedgerDataContext.jsx`: 5s auto-backup effect invokes `pushCloudBackupRef.current` (removing `pushCloudBackup` from effect deps) and tracks reactive `isReconciling` so edits made during reconcile arm cleanly once reconcile completes. Fixed `flushAutoBackupOnLeave` dependency array to use `isVerifiedSession` instead of `isAuthenticated`.
  - `LedgerDataContext.jsx` & `BudgetMetadataContext.jsx`: All sync success paths (`pushCloudBackup` success + `PUSH_SKIPPED_IDENTICAL`, `restoreFromBackup`, reconcile branches 1/2/3, `flushPendingCloudSync` in reconcile `finally`, and `handleOnlineRetry`) clear `autoPushPendingRef.current`, `isAutoPushPending`, `firstBackupTimerRef`, and `clearPendingSync(...)`. Logout and user switches reset `isInitialMountRef.current = true`, `lastSeenDataRef.current = { ui: null }`, `isSeedHydrated`, `isDbLoaded = false`, and `lastCloudSyncTime = null`, and `initLocalStorageOrIndexedDB` resets `isDbLoaded(false)` before reading IndexedDB so re-login hydration establishes a clean baseline without false-dirty queuing.
  - `DataSyncPanel.jsx` & `SyncQueueSubPanel.jsx`: Re-evaluate `getPendingSync(currentUserId)` immediately on `isCloudSyncing`, `isAutoPushPending`, and `lastSyncedAt` transitions.
  - Verified with `npm test` (`574/574` passing across `118` suites), `npm run test:unit` (`103/103` passing across `15` files), `npm run build` (exit 0), and deployed `techtrek-budget` version `e20fa31a-eb72-437c-b3ad-8af2a3d8a361` (`techtrekgt.com/finance`, `techtrekgt.com/finance/*`; health checks `GET /finance/api/health` -> `200`, `GET /finance/` -> `200`).
- **P1 Trust, Safety, and Hygiene State (2026-12-23, Deployed):**
  - `BudgetMetadataContext.jsx`: Tracks `needsCloudInit` and `loadedForUserId` alongside `isDbLoaded` and `dbLoadError`, resetting all four cleanly on unverified sessions and `techtrek:user-logout` so fresh browser profiles never show a false Local Database Error banner post-verification and same-tab account switches never bypass the IndexedDB load gate.
  - `LedgerDataContext.jsx`: Persists and hydrates user-scoped `tt_budget_last_synced_at:${uid}` (validating `tt_budget_cloud_version:${uid}` strictly as epoch-ms `> 1e12` before hydrating), updates `lastSyncedAt` on all `200` reconcile branches, clears `tt_budget_last_synced_at:${uid}` on logout, exports `hydrateLastSyncedAt` consumed by `CloudSyncSubPanel.jsx`, gates `reconcile` on `loadedForUserId === currentUserId`, resets reconcile guards on `dbLoadAttempt`, and handles HTTP `404` cleanly in both `reconcile` and `pullCloudRestore`.
  - `AuthContext.jsx`, `AuthPage.jsx`, `AuthModal.jsx`, `functions/api/auth/register.js`: `rememberMe` defaults to `false`; explicit `logout()` clears `techtrek_saved_email`; `switchMode('register')` clears email/password/name/securityAnswer; inputs include explicit `id`, `name`, `htmlFor`, and mode-accurate `autoComplete`; Decision 4 Option A returns privacy-safe `409` copy and sets `accountMayExist = true` on `409` to surface inline `Sign in instead` and `Reset password` recovery links.
  - `LedgerView.jsx`: `isFiltered` (`searchQuery` or `filterStatus !== 'all'`) guards `IntersectionObserver`, scroll month/year syncing, and scroll year auto-expansion; `preFilterAnchorRef` captures `(selectedYear, selectedMonth, rowKey)` before filtering starts and `useLayoutEffect` synchronously restores `container.scrollTop` (with rAF settle + unified `startProgrammaticScrollLock`) before `IntersectionObserver` re-observes on `isFiltered: true -> false`.
  - `formatters.js` & `InlineEdit.jsx`: `formatSafeLabel` and `formatErrorMessage` prevent `[object Object]` coercion across `InlineEdit` `aria-label`s, `api.js` error details, `SpreadsheetImporter` preview cells, `LedgerView` `other_desc`, and error banners.
  - `ConfirmDialog.jsx`: Reusable accessible dark-mode `role="alertdialog"` (with `Escape` close and focus return) replaces all native `window.confirm`/`window.alert` calls and guards all unconfirmed destructive deletes across accounts, scheduled bills (`BillsSplitsPanel.jsx`), earners, funding goals, loans, backup snapshots, JSON restore, ledger shares/invites, admin actions, and local DB reset.
  - `SettingsView.jsx`, `SettingsModal.jsx`, `SyncQueueSubPanel.jsx`: Debugging tab, `<DebugConsolePanel />`, and Debug Console shortcuts are strictly gated to `isAdmin` with automatic non-admin redirect out of `settingsTab === 'debug'`.
  - Verified with `npm test` (`591/591` passing across `127` suites, including `17` new tests in `tests/fix-p1-trust-safety-and-hygiene.test.js`), `npm run test:unit` (`103/103` passing across `15` files), `npm run build` (exit 0), 1920px desktop + 390px mobile browser preview checks, and deployed `techtrek-budget` version `099a88b4-19d0-47e4-a50e-e076a71641ef` (`techtrekgt.com/finance`, `techtrekgt.com/finance/*`; health checks `GET /finance/api/health` -> `200`, `GET /finance/` -> `200`); zero D1 migrations.
- **P1 Follow-Up (P1-6 Ledger Search Restore + P1-8 BillsSplitsPanel ConfirmDialog, 2026-12-23, Deployed):**
  - `LedgerView.jsx`: Captures pre-filter anchor (`year`, `month`, `rowKey`) and restores scroll synchronously via `useLayoutEffect` + rAF settle before `IntersectionObserver` re-observes on `isFiltered: true -> false`, with `isProgrammaticScrollRef` guarded in `handleScroll`.
  - `BillsSplitsPanel.jsx`: Replaced the inline delete portal modal with shared `ConfirmDialog.jsx` (`role="alertdialog"`, `aria-modal="true"`, `Escape` close, focus return).
  - Verified with `node --test tests/fix-p1-trust-safety-and-hygiene.test.js` (`18/18`), `npm test` (`592/592`), `npm run test:unit` (`103/103`), `npm run build` (exit 0), and deployed `techtrek-budget` version `193aaf0e-9e3c-49c6-9348-74fe2909c036` (`techtrekgt.com/finance`, `techtrekgt.com/finance/*`); zero D1 migrations.
- **Historical Invariants Preserved from Consolidated `_4` Docs (`FIX-28`, `FIX-GRID-CC`, Test Harness):**
  - `FIX-28` (Column Header Hover Tooltip Parity): `tooltipCutoffDate` clamps `asOfDate` to viewed month-end for past months, generic alias matches verify `dailyMatrix` ownership, and displayed amounts align with non-zero matrix overrides (`tests/fix-tooltip-ledger-sync.test.js`).
  - `FIX-GRID-CC` (Cross-Column Earner Credit Drag): `matrixCollisionDetection` groups `credit_*` containers by earner field with +/-20px horizontal tolerance so cross-column earner drags never snap back to adjacent rows of the source column.
  - Test harness coverage includes Vitest edge/unit suites (`unit-financial-precision.test.js`, `unit-input-sanitization.test.js`, `unit-user-scoping.test.js`, `unit-esm-syntax.test.js`, `edge-cas-concurrency.test.js`, `edge-cas-vault-retention.test.js`, `edge-auth-invalidation.test.js`, `edge-d1-parameterization.test.js`, `edge-admin-stats.test.js`) and Playwright specs (`e2e/ui-reachability.spec.js`, `e2e/network-resilience.spec.js`, `e2e/importer-lifecycle.spec.js`, `e2e/session-security.spec.js`).
- **P2 Math Conventions, Spillover Visibility & Backlog State (2026-12-24, Deployed):**
  - `src/utils/paydayUtils.js`: Exported `getBaselinePeriodsPerMonth`, `toMonthlyBudgetAmount`, and `toPerPaycheckBudgetAmount` grounded in `MONTHLY_DISPLAY_PERIODS` (`weekly: 4`, `bi-weekly: 2`, `semi-monthly: 2`, `monthly: 1`, plus `biweekly`/`semimonthly` aliases). `getAmountPerPaycheck` uses `48` periods/yr for weekly and `24` for bi-weekly; `getPersonBillPerPaycheckPortionForAccount` and `getAccountSaveExtraPersonPortion` delegate to the shared baseline helpers.
  - `BudgetMetadataContext.jsx` / `DashboardView.jsx` / `AccountTransferSummary.jsx` / `MainBudgetView.jsx`: `getMonthlyNetIncome` stays annualized (`26/12`, `52/12`) with `(avg)` label and tooltip on `DashboardView.jsx`; all budget targets, bill splits, funding goals, and deposit displays use baseline helpers with `round2()`. `AccountTransferSummary.jsx` fixes the `monthly` earner `/ 2` bug in paycheck mode. `MainBudgetView.jsx` adds baseline tooltip on `Bi-Weekly (Per Pay)` and replaces 2 literal em dashes with `'-'`.
  - `src/utils/ledgerEngine.js` / `LedgerView.jsx`: Exported `applyBucketRoutingAndSpillover` (`spilloverToReg`, `spilloverToExtra`) consumed by both `calculateRunningBalanceAsOf` and `LedgerView.jsx`, preserving bidirectional spillover (`Extra-to-Reg` and `Reg-to-Extra`), Interest -> Reg, and Other -> Extra (Reg fallback when Extra disabled). Added `Other $` header tooltip and `Reg End` / `Extra End` spillover hover titles. Exported `buildAccountStartingBalancePatch` shared by `LedgerView.handleStartBalanceCommit` and `AccountsPeoplePanel.handleAccountTotalBalanceChange`.
  - `src/migrations/budgetMigrations.js` & `src/worker.js`: Removed dead `currentVersion = 11;` and unused `= null` initializer on `dbUser`.
  - `src/components/TurnstileWidget.jsx` & `src/components/InviteClaim.jsx`: `TurnstileWidget` clears its 5s script-load timeout on successful load/render and unmount, handles `error` events, and invokes `onError` cleanly; `InviteClaim` mounts `<TurnstileWidget />` when enabled and forwards `turnstileToken` to `register` / `login`.
  - Removed stale duplicate files `docs/03_features_4.md` and `docs/04_state_4.md`.
  - Verified locally with `npm run lint` (`0` errors, `227` warnings), `npm test` (`610/610` passing across `130` suites, including `18` new tests in `tests/fix-p2-math-spillover-and-backlog.test.js`), `npm run test:unit` (`103/103` passing across `15` files), and `npm run build` (exit `0`). Zero D1 migrations. Deployed `techtrek-budget` version `ae3471e1-bb3a-4ae4-b93e-73608f395e84` (`techtrekgt.com/finance`, `techtrekgt.com/finance/*`; live checks `GET /finance/api/health` -> `200`, `GET /finance/` -> `200`).
- **Finance OS MUSE API v1 Phase 1 Hardening State (2026-12-24, Deployed):**
  - `functions/utils/auth.js` / `functions/api/muse/auth.js` / `functions/api/muse/index.js`: Single canonical `museAuthPayloads` WeakMap bridge (`getMuseAuthPayload` exported from `functions/utils/auth.js`, re-exported by `muse/auth.js`), `toPublicUser(user, { id: user.userId })` serialization (passes `check-safe-serialization.js`), case-insensitive `users.status` enforcement, and `version` propagated from `loadBudget` into `ctx.version`.
  - `functions/utils/structuredBudgetStore.js` / `src/worker.js`: Added `async readExistingTransactionVersions(db, ledgerId)` and `{ existingTxMap }` option on `buildStructuredWriteStatements` (wired in `handleSyncBackup`, `handleSyncRestoreVersion`, and `muse/handlers.js` `commitBudgetWrite`). Fixes the unawaited `.all()` bug that dropped `updated_at_ms` tokens on full-snapshot writes.
  - `functions/api/muse/handlers.js`: Two-step CAS claim on `user_backups` executes before structured/audit writes (`UPDATE ... WHERE id = ? AND updated_at_ms = ?` for `expected > 0`; `INSERT ... ON CONFLICT(id) DO UPDATE ... WHERE updated_at_ms IS NULL OR updated_at_ms = 0` for `expected === 0` / brand-new budget). Stale writes return `409 SYNC_CONFLICT` with zero writes to `finance_transactions` or `finance_api_audit`. Full `response_json` replay across all 5 write handlers, monotonic `rowid` cursor pagination on `GET /audit`, locked-row `403` guard (unlock + reason audited) on `POST /accounts/:id/ledger/entries`, zero `other_desc` writes on `interest_amount`, strict integer `amount_cents` / `account_id` validation on `PATCH /transactions/:id`, `404` + `?today=` on `GET /reconcile`, and `lineItems` actuals on `GET /bills?month=`.
  - `src/utils/ledgerRows.js`: Single-pass simulation using `allocateEarnerCredit`, `effectiveDueDay`, `isBillDueInMonth`, and post-P2 `applyBucketRoutingAndSpillover` with pre-`simulationStartDate` fallback, emitting additive `spillover_to_reg_cents` and `spillover_to_extra_cents` on daily rows and `monthly_totals`.
  - `finance-schema.sql` & `migrations/0014_finance_muse_api.sql`: Additive-only migration (`finance_api_audit`, `idx_finance_api_audit_ledger`, `idx_finance_api_audit_idem`, `finance_transactions.updated_at_ms INTEGER NOT NULL DEFAULT 0`). Synced into `finance-schema.sql`; duplicate `finance/docs/_plans/finance-muse-api-v1.md` removed (canonical plan at `e:/TechTrekGT/docs/_plans/finance-muse-api-v1.md`).
  - Remote D1 `finance-os-db` migrated (`24` tables): pre-0014 check found `finance_api_audit` present and `finance_transactions.updated_at_ms` missing; captured bookmark `00000047-00000000-0000514b-a4f0ba6f0fd48f98e0673b96232acfbc`, applied `0014_finance_muse_api.sql` (`4` queries, post-0014 bookmark `00000047-00000006-0000514b-96e91e1c1355597eb892b39079c4b0ac`), verified `PRAGMA foreign_key_check` empty, `updated_at_ms` (`cid: 15`, `INTEGER NOT NULL DEFAULT 0`), and all 3 `finance_api_audit` indexes.
  - Local gates: `npm run lint` (`0` errors, `227` warnings), `npm test` (`610/610` across `130` suites), `npm run test:unit` (`103/103` across `15` files), `node --test tests/muse-api-*.test.js` (`40/40`), `npm run build` (exit `0`).
  - Deployed `techtrek-budget` version `0ca602b3-34f6-474f-b468-1ebd203f1b39` (`techtrekgt.com/finance`, `techtrekgt.com/finance/*`). Production smoke checks passed: `GET /finance/api/health` -> `200` (`schema_version: "V11"`), `GET /finance/` -> `200`, unauthenticated `GET /finance/api/accounts` -> `401`.
- **3-Item Hygiene Pass (2026-12-24, Deployed):**
  - `package.json`: Added all 4 MUSE API test files (`muse-api-auth.test.js`, `muse-api-key.test.js`, `muse-api-ledger.test.js`, `muse-api-writes.test.js`) explicitly to the default `npm test` script (unified count: `650/650` passing across `130` suites).
  - `src/components/LedgerView.jsx`: Verified `Reg End` and `Extra End` spillover hover `title` strings already match the symmetric wording for both directions (`spilloverToExtra` and `spilloverToReg`) alongside `tests/fix-p2-math-spillover-and-backlog.test.js`; zero `"spilled to"` matches in `finance/src`; zero edits required.
  - `src/components/AuthPage.jsx`: Raised footer wrapper color from `text-slate-500` to `text-slate-400` so both footer spans (`"TechTrekGT Cloud Platform"` and copyright line) reach **7.87:1** WCAG contrast on `rgb(2, 6, 23)` (`1920x1080` and `390x844`, zero overflow, zero console errors).
  - Local gates: `npm run lint` (`0` errors, `227` warnings), `npm test` (`650/650` across `130` suites), `npm run test:unit` (`103/103` across `15` files), `npm run build` (exit `0`). Deployed `techtrek-budget` version `96e5b86b-8477-4f21-921d-523157b5bb43` (`techtrekgt.com/finance`, `techtrekgt.com/finance/*`; live checks `GET /finance/api/health` -> `200` `V11`, `GET /finance/` -> `200`).
- **Locked-Date Unpaid Bill Projection, Cross-View Parity & Credit Drag/DOM Hardening State (2026-12-29, Local Only / Not Deployed):**
  - `src/utils/ledgerEngine.js` & `src/utils/ledgerRows.js`: Added `resolveBillMonthState`, `resolveBillDayValue`, and `summarizeAccountBillsForMonth`. Tier 1 explicit `dailyMatrix` actuals always win on locked historical dates; Tier 3 locked dates in the current month (`monthKey === todayMonthKey`) project unpaid scheduled bills as `unpaid_planned` until an actual is entered in the month, then replace planned once with zero double count. Closed past months and already-paid bills remain duplicate-free. `calculateRunningBalanceAsOf` and `buildAccountLedgerRows` share the exact same resolver.
  - `src/context/LedgerDataContext.jsx`, `src/components/DashboardView.jsx`, `src/components/MainBudgetView.jsx`: Exposed `getBillMonthStatus`, routed actual/effective expense totals through `resolveBillMonthState`, added `matrixVersion` reactivity to Dashboard `projActualData` and `upcoming_bills`, and added current-month paid/unpaid summaries and status badges to Bills.
  - `src/components/LedgerView.jsx` & `src/components/InlineEdit.jsx`: Removed hover clear buttons from matrix cells, added `undoClearState` / `handleUndoClear` non-blocking Undo banner on in-editor clears, added `autoStartEditing` + `onClose` to `InlineEdit` for lazy zero cells (`data-zero-cell="true"`), tightened active month window to `+/- 2` months, reduced drag activation distance to `3px`, enlarged drag handles (`w-5 h-5`, `tabIndex={0}`), added `matrixKeyboardCoordinateGetter`, set `dropAnimation={null}`, and added `isDraggingRef` scroll/month/observer guards.
  - Verification: `tests/fix-locked-unpaid-bill-and-credit-drag.test.js` (7 tests) + updated `tests/fix-09-consistent-credit-rule.test.js` helpers. Deterministic 24-month Mortgage ledger DOM model: day rows `274 -> 152` (-44.5%), draggable cells `162 -> 90` (-44.4%), zero editable `InlineEdit` mounts `2578 -> 0` (-100%), element refs `2902 -> 180` (-93.8%). Local gates: `npm test` (`657/657` across `132` suites), `npm run build` (pass). Not deployed.



