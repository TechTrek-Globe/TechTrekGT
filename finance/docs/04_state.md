# Finance OS - State Management & Persistence Architecture

Compacted 2026-12-31 (Tranche 1 cleanup). This file records the current architecture, active state-side invariants, and the latest deployment state. Superseded deploy logs, historical test counts, and verbose FIX / P0-P2 / HOLD / Tranche narratives are archived in [docs/archive/history-state-2026.md](archive/history-state-2026.md). Feature and calculation invariants have their canonical home in [docs/03_features.md](03_features.md); this file intentionally keeps only the condensed state and persistence view.

## 1. Overview & Context

Finance OS uses an offline-first state architecture with cloud synchronization. Client state lives in React Contexts backed by IndexedDB, while the cloud backend uses Cloudflare D1 (SQLite) with optimistic concurrency control (Compare-And-Swap) and version history.

## 2. Client-Side State Hierarchy

```
<AuthProvider>
  |__ <BudgetMetadataProvider>
        |__ <LedgerDataProvider>
              |__ <MainContent />
```

- **AuthProvider (`src/context/AuthContext.jsx`):** Session state, authentication claims, and CSRF tokens, backed by HttpOnly `SameSite=Strict` cookies (`auth_token` and `csrf_token`).
- **BudgetMetadataProvider (`src/context/BudgetMetadataContext.jsx`):** Accounts, people/earners, bills, funding goals, loans, and categories.
- **LedgerDataProvider (`src/context/LedgerDataContext.jsx`):** Historical transactions, imported ledger rows, daily matrix balances, and cash-flow projections. `dailyMatrixRef.current` is synchronized on render to prevent stale matrix reads after database seeding.
- **useBudget() hook:** Memoized composition of metadata and ledger data for consumer components.
- **Daily Matrix & Credit Resolution:** `allocateEarnerCredit` supports account-scoped resolution and multi-account aggregation for the 'all' accounts view; stored non-zero credits display their exact values while stored zeros display "$ -".
- Engine-level calculation invariants (FIX-08 through FIX-32) are canonical in [docs/03_features.md](03_features.md) section 4; the condensed state-side subset lives in section 7 below.

## 3. Storage & Offline-First Strategy

- **IndexedDB Client Cache:** Primary local data store; full budget documents keyed by user ID to isolate multi-account client state.
- **Offline Mutation Queue:** Optimistic local application; updates queue locally until the network reconnects.

## 4. Cloud Sync & Concurrency Control (CAS)

- **Endpoint:** `POST /api/sync/backup` with `baseVersion` optimistic locking; stale writes are rejected with HTTP 409 `SYNC_CONFLICT`.
- **Payload Enforcement:** `validateBudgetPayloadDetailed` rejects unknown keys, enforces string length limits, and caps array counts (25,000 transactions, 10,000 line items).
- **Suspicious Shrink Defense:** Payloads under 10% of the stored backup size are rejected with HTTP 409 `SYNC_SUSPICIOUS` unless `force: true`; `isAllowedSchemaMigrationShrink` (FIX-32) permits legitimate forward schema upgrades that preserve core entity counts.
- **Byte-Accurate Tracking:** `TextEncoder` UTF-8 byte measurement (`data_byte_length`) avoids multi-byte drift.
- **Sync Reconcile & Classification (FIX-29):** Cloud-wins policy at login (single-flight per user, content-fingerprint silent adoption, conflict dedupe within a 10s window, all refs purged on logout); the conflict dialog remains only for mid-session 409s on non-auto pushes.
- **Version Snapshot History (FIX-27):** `user_backups` holds the single ongoing sync; `user_backup_versions` holds up to 10 manual snapshots (pruned automatically).
- **Write-Storm Prevention & Idempotency (FIX-30):** `isSeedHydratedRef` gates the 5-second auto-backup until IndexedDB hydration completes; a deterministic FNV-1a payload fingerprint skips identical automated pushes; the server short-circuits identical auto payloads (`is_identical` CASE check) with zero D1 writes; the offline queue purges `cf_pending_sync:<lid>` on 409 and permanent 4xx and never blind-flushes without a `baseVersion`.
- **Granular Delta Sync (FIX-31):** `POST /api/sync/delta` applies up to 50 typed matrix mutations (64KB cap) via `INSERT ... ON CONFLICT(ledger_id, field_key) DO UPDATE` against `finance_daily_matrix`, with key normalization shared with snapshot writes (`parseMatrixCompositeKey`), client-side `src/utils/deltaQueue.js` (400ms debounce, 2-second max wait, keepalive flushes on `visibilitychange` / `beforeunload`, reconnect auto-flush), and `matrixVersion` decoupled from the snapshot effect.
- **Delta Timestamp Bumping:** `handleSyncDelta` updates `user_backups.updated_at_ms` so subsequent restores receive a fresh ETag (no stale 304s).
- **Auth-Only Sync Enrollment:** All `/api/sync/*` endpoints authenticate via session cookies with `resolveLedgerAccess` tenant verification; no separate sync-passcode enrollment gate exists.

## 5. Backend Transactional Integrity & Compensating Rollbacks (FIN-AUDIT-001)

All D1 interactions use strict `?` parameterization with zero template-literal interpolation. Compensating rollbacks: `handleSyncBackup` deletes orphaned version rows on failure; `register` removes the user and verification record if session issuance fails; `update-profile` rolls back unlinked email verification records.

## 6. Authentication, Authorization & Session Lifecycle Invariants (FIN-AUDIT-002)

- **HttpOnly Cookie Boundaries:** Auth relies exclusively on `HttpOnly; Secure; SameSite=Strict` cookies (`auth_token`, `csrf_token`) scoped to `/finance` and `/api`; zero client-side token storage.
- **Immediate Credential Purging:** Failed validations emit `Max-Age=0` cookie clears across `/finance`, `/api`, and `/` alongside explicit 401/403 responses.
- **Token Version Protocol:** Password resets, profile password/email changes, suspensions, and logouts atomically increment `token_version` in D1, invalidate the session cache (`invalidateCachedUser`), and deny stale JWTs with HTTP 401 `SESSION_EXPIRED`.
- **Multi-Cookie Resolution:** `getAllTokensFromRequest` evaluates all candidate `auth_token` cookies to prevent sub-path collision; mixed Cookie+Bearer requests are rejected with HTTP 400.
- **Route Guards:** Centralized `requireAuth` / `withAuth` reject unauthenticated and revoked states with standardized JSON errors without leaking driver details.
- **First-Time Sign-In Exemption:** Registration issues a session without upfront email verification (`sign_in_count = 1`); subsequent unverified logins are rejected with HTTP 403 `EMAIL_VERIFICATION_REQUIRED`; `verify-email` and `resend-verification` support unauthenticated callers with 8-digit OTPs; `/api/admin/user-verify` allows manual verification.
- **Workers Email Routing (SEND_EMAIL):** Transactional and invitation email dispatch via sender `noreply@techtrekgt.com` (`functions/utils/inviteEmail.js`) with automatic `RESEND_API_KEY` or dev-console fallback.
- **Fail-Closed Security Headers (FIX-12):** HSTS and CSP apply by default to every request unless `ENVIRONMENT` is explicitly `'development'` and the hostname is `localhost` or `127.0.0.1`; ports never imply localhost.

## 7. Financial Math Engine & State Calculation Invariants (FIN-AUDIT-003)

Canonical home for the full feature math invariant set: [docs/03_features.md](03_features.md) section 4. State-side subset:

- **Sanitization on Ingestion:** `cleanNum` and `parseMoney` strip formatting and convert accounting parentheses before any raw cell or CSV input enters the state tree; `NaN` and non-finite inputs coerce safely to zero.
- **Running Balance Precision:** `round2` at every accumulation step prevents sub-cent drift; `-0` normalizes to `0` for deterministic serialization.
- **Credit Allocation Conservation:** `allocateEarnerCredit` keeps total earner distributions equal to the earner's deposit.
- **Ending Balance Row Invariant (FIX-08):** Reg Beg + Extra Beg = Total Beg; Reg Beg - Bills and Deductions (except Other $) = Reg End; Extra Beg (+/-) Other = Extra End; Reg End + Extra End = Total End. Stored bank values never override row math.
- **Bank Import Separation (FIX-10):** Bank imports never write `reg_ending` keys; stated bank balances live only in `account.importedLedgerRows`.
- **Spreadsheet Ingestion Bounds (FIX-11):** Pinned SheetJS `xlsx` `0.20.3` official release; 15MB file cap and 50,000-row cap enforced before parsing in the Web Worker.
- **Zero Household Data (FIX-13):** No hardcoded accounts, earner IDs, or default balances exist in source code or default state.
- **Preserved Bill Amounts (FIX-14):** Stored bill amounts are immutable across reloads; silent rewrites are eliminated.
- **Archived Bills (FIN-LEDGER-002):** `isArchived` bills preserve historical ledger math and skip future scheduled projections.
- **Amortization Integrity:** Deterministic 2-decimal rounding per monthly period prevents total interest drift.
- **Zero Drift Storage Mandate:** Every balance stored in IndexedDB or pushed to D1 is a finite 2-decimal number.
- **Strict Currency Validation:** Multi-dot and multi-minus numeric strings are rejected by `round2()` and `isValidMoney()` with safe zero defaults.
- **Canonical Engine:** `calculateRunningBalanceAsOf` (`src/utils/ledgerEngine.js`) unifies projection with the `2024-01-01` baseline, line-item actuals, archived-bill filtering, and a `maxDays = 1826` iteration bound.

## 8. Frontend State Management & UI Synchronization Invariants (FIN-AUDIT-004)

- **Context Lifecycle & Isolation:** `techtrek:user-logout` resets budget metadata, `dailyMatrix`, line items, transactions, sync state, and all tracking refs; IndexedDB keys, pending queues, and cloud version markers are strictly user-scoped (and ledger-scoped for shared ledgers).
- **Rollback Safety:** Disk-save failures preserve pending-save state for retry; all network response parsing is JSON-safe against 502/504 HTML gateways; guarded conflict resolution prevents frozen sync modals.
- **Finally Block Mandate:** All asynchronous workflows (`isSubmitting`, `isProcessing`, `isVerifying`, and peers) reset in `finally` blocks; interactive elements never remain disabled after failures; `SpreadsheetImporter.processFile` always clears drag state and stage.
- **Chunk CSP Lifecycle (FIX-CHUNK-CSP):** `csp-nonce` meta injection plus `lazyWithRetry` and the `vite:preloadError` anti-loop session guard heal chunk hash drift on deployments.
- **Admin Route Synchronization:** `AdminView` targets `POST /api/admin/user-status` with structured `{ userId, status }` payloads, matching Worker routing.
- **Cookie-Authenticated Auto-Load/Auto-Save:** `cf_auto_backup_enabled` and `cf_sync_on_load_enabled` default to true when unset; HTTP 404 on `/api/sync/restore` unblocks brand-new accounts; `visibilitychange` / `beforeunload` / `pagehide` handlers flush pending auto-backups; `enqueueDelta` is gated on `isAuthenticated`.

## 9. Shared Ledger Collaboration & Tenant Isolation State

- **Schema:** `finance_ledgers`, `ledger_invites`, `ledger_shares` (canonical DDL lives in [finance-schema.sql](../finance-schema.sql)); roles are constrained to viewer / editor / admin; invite tokens are SHA-256-hashed at rest.
- **Backward Compatibility Invariant:** Every personal ledger ID equals the user ID (`user.id = ledger_id`), aligning with `user_backups.id = user.id`; zero migrations or restructuring for existing single-user records.
- **Dynamic Tenant Access Resolver:** `resolveLedgerAccess(env, ledgerId, user)` yields `owner` (matching `owner_id` or self), the share role from active `ledger_shares`, platform `admin`, or `none` (fails closed with HTTP 403). All `/api/sync/*` endpoints resolve access per `targetLedgerId` before executing queries.
- **Zero-Write Virtual Ledger Resolution (FIX-30):** Read paths (`GET /api/admin/stats`, `GET /api/finance/ledgers`, `resolveLedgerAccess`) synthesize default personal ledger metadata in memory; `ensureLedgerTables` and `INSERT OR IGNORE INTO finance_ledgers` are reserved for explicit mutation endpoints.
- **Client Collaboration State (`LedgerDataContext.jsx`):** `activeLedgerId` (from `sessionStorage` or the current user ID), `ledgerRole`, `ledgerPermissions { read, edit, manageShares, isOwner, role }`, `availableLedgers`, and share-modal state. Viewer role blocks all matrix mutations and cloud pushes; `role === 'none'` renders `NoAccessPanel`; logout resets ledger state and clears `finance_active_ledger_id`.

## 10. Cross-App Account Isolation & Administration State

- **Dedicated D1 Database:** `finance-os-db` (ID `1746a2c8-2653-4136-8301-d217748621fa`) bound via `env.DB`, decoupled from `personal-budget-db`; initialized via [finance-schema.sql](../finance-schema.sql) plus migrations `0012_deep_relational_normalization.sql`, `0014_finance_muse_api.sql` (`finance_api_audit`), and `0016_admin_audit.sql` (`finance_admin_audit`).
- **Finance User Recognition:** A user counts as a Finance user only with active rows in `user_backups`, `user_backup_versions`, `finance_ledgers`, or `ledger_shares`, or when `users.created_app` is `'finance'` or the role is admin; accounts belonging exclusively to other platforms are never returned or rendered.
- **Deep Relational Normalization:** `functions/utils/structuredBudgetStore.js` decomposes snapshots into normalized tables (statement rows compound-keyed by `(ledger_id, account_id, date_key)`, junction tables for splits and allocations, scalar column promotions on `finance_accounts`, `finance_bills`, `finance_transactions`, `finance_funding_goals`), shrinking `finance_accounts.extra_json` by up to 99.6%, and reconstructs client payloads losslessly with delta-only `_p` present-key tracking and strict positional bindings (FIN-AUDIT-001).
- **Collaborator Membership Governance:** `/api/admin/ledger-membership` and `/api/admin/ledger-membership/remove` manage viewer / editor / admin roles on Finance household ledgers.
- **Universal Cascading Deletion:** `deleteUserAccount` checks `sqlite_master` and atomically cleans `ledger_shares`, `ledger_invites`, `user_backups`, `user_backup_versions`, `finance_ledgers`, `email_verifications`, `password_resets`, `wayfinder_*` / `auction_*` tables (if present), and `users`; self-deletes clear session cookies.

## 11. Multi-Tenant IndexedDB Partitioning & Performance

- Storage keys are partitioned by `(userId, ledgerId)` via `budgetRecordKey`; reset operations use targeted single-key deletions; `budgetData.owner_id` stays immutable during saves.
- Connection lifecycle: cached connection with explicit `closeDB()` and `onversionchange` (prevents `deleteDatabase` lockups); `dbLoadError` surfaces actionable recovery (Retry, Restore from Cloud, Export Diagnostics, Reset Local Database); `switchLedger` aborts in-flight requests via `AbortController` and verifies data before switching.
- Viewer guards span context mutators and mutating UI controls; deleting an account cascades to dependent `fundingGoals`, `loans`, `saveExtraSplits`, and `overflowSplits`; deleting a person cascades to `fundingGoals`, `bills.splits`, `saveExtraSplits`, and `overflowSplits`.
- SheetJS loads dynamically outside the entry chunk; backup imports are validated against the `ALLOWED_BUDGET_KEYS` whitelist; ETag caching (`If-None-Match`) optimizes restore and version reads.

## 12. Current Deployment, Database & Test State

- **Latest deployed Worker version:** `techtrek-budget` @ `d3a476c6-0aa1-48aa-8937-fdc56b2fdaa1` (2027-01-01, runtime-reachability cleanup passes 1-3b, commit `419aaf68`). Previous version: `53765889-1ca3-463d-8ade-48a28acd97ac` (2026-12-30, returning-user trusted-device login). All prior release IDs, migration bookmarks, and per-release verification logs: [docs/archive/history-state-2026.md](archive/history-state-2026.md).
- **D1 database:** `finance-os-db` holds 25 tables, including `finance_api_audit` (Migration 0014) and `finance_admin_audit` (Migration 0016, applied to remote D1 on 2026-12-30 with a verified Time Travel bookmark). `finance-schema.sql` now canonically defines all 25 live D1 tables (`finance_admin_audit` and its indexes folded in from Migration 0016).
- **Schema versions:** Client budget document schema V13 (`CURRENT_BUDGET_SCHEMA_VERSION = 13`); MUSE API V11; admin audit DDL in Migration 0016 and `finance-schema.sql`.
- **Test state (Pass 3 runtime-reachability cleanup, 2027-01-01):** `npm test` 755/755 passing (node:test, 156 suites, 0 failures, 0 skips), `npm run test:unit` 129/129 passing (vitest, 17 files), `npx eslint src functions scripts tests e2e --quiet` exit 0, `npm run build` exit 0, `npx wrangler deploy --dry-run` exit 0 (1160.80 KiB / gzip 250.55 KiB). Deployed 2027-01-01 as `d3a476c6-0aa1-48aa-8937-fdc56b2fdaa1` (upload 1160.80 KiB / gzip 250.55 KiB, worker startup 1 ms).
- **Runtime-reachability cleanup Pass 3 (2027-01-01):** Consolidated `SettingsModal.jsx` into `SettingsView.jsx` (`DashboardView.jsx` routes "Customize Layout" and "Manage Bills" to `/finance/settings`; removed `isSettingsOpen` / `setIsSettingsOpen` from `BudgetMetadataContext.jsx`, `AppLayout.jsx`, `DashboardView.jsx`, and `App.jsx`; updated the 3 `readFileSync` test files). Folded `finance_admin_audit` and its indexes from `migrations/0016_admin_audit.sql` into `finance-schema.sql` (sole canonical 25-table schema). Migrated `tests/helpers/mockD1.js` and all 25 test files from legacy `schema.sql` to `finance-schema.sql` (`tests/edge-admin-account-management.test.js` updated with explicit `created_app` values; `tests/phase2-stage3.test.js` inlines minimal `_bak_households`, `_bak_household_members`, and `_bak_people` DDL so `S3T1` and `S3T7` run unmodified). Deleted legacy `schema.sql`, `docs/_plans/finance-runtime-reachability-audit.md`, and empty `docs/_plans/`.
- **Runtime-reachability cleanup Pass 2 (2027-01-01):** Fixed the 2027-01-01 date-rollover assertion in `tests/tier-b-characterization.test.js:502` to use the current calendar year dynamically; removed 5 uncalled Worker routes (`DELETE /api/admin/user`, `DELETE /api/admin/ledger-membership`, regex alias `POST /api/admin/user/:id/status`, `POST /api/verify-sync-code` / `handleVerifySyncCode`, and `POST /api/auth/refresh`); deleted `functions/api/auth/refresh.js` (`GET /api/auth/me` sliding renewal retained); updated `tests/phase2-stage4.test.js`, `tests/phase2-stage8-9.test.js`, `tests/security-hardening.test.js`, `tests/phase2-csrf-refresh.test.js`, `tests/audit-002-auth-security-state-lifecycle.test.js`, and the stale comment in `functions/utils/auth.js`.
- **Runtime-reachability cleanup Pass 1 (2027-01-01):** Deleted 14 unreferenced `docs/archive/*.md` files (kept `history-state-2026.md`, `history-features-2026.md`, and `DIAGNOSIS-2.md`), deleted test-only `functions/utils/guard.js`, extracted `PRESET_SECURITY_QUESTIONS` into `src/utils/securityQuestions.js`, and deleted runtime-dead `src/components/AuthModal.jsx` (plus `isAuthModalOpen` / `setIsAuthModalOpen` in `AuthContext.jsx` and its mount in `App.jsx`). Updated `tests/audit-003-calculation-engine-safety.test.js`, `tests/fix-p1-trust-safety-and-hygiene.test.js`, `tests/phase2-turnstile-verification.test.js`, and `tests/trusted-device-ui.test.js`.
- **Tranche 2 cleanup (2026-12-31):** Deleted `tests/fix_fixture.py`, `src/components/NoYearCalendarPicker.jsx`, `tests/helpers/mockWorkerContext.js`, `scripts/backfill-deep-normalization.mjs`, and the `src/utils/debugLogger.js` compatibility bridge (its 4 importers, `SpreadsheetImporter.jsx`, `importer.js`, `spreadsheet.js`, `spreadsheetParser.js`, now import `logger.js` directly). `tests/finance-interest-other-formatter.test.js` (16 tests) is wired into the `npm test` script. Its V13 `Interest Paid` migration test was fixed (pre-migration baseline computed with interest auto-estimation off; the non-pure `Interest Paid | Fee` cell moved from Oct 30 to Nov 15 because Oct 30 precedes the account `startDate` of 2026-11-01 and the engine never counted it, which made the `extraEnding === 195.00` assertion unreachable); the test failed identically at its original commit 5374d3cb, so it was a latent stale-fixture bug, not a regression; no assertion value was weakened. The duplicate `budgetRecordKey` "falls back to legacy key when no user id is provided" test was removed from `tests/unit-phase3-phase4-remediation.test.js` (assertions identical to `tests/unit-user-scoping.test.js`); the same-titled `pendingSyncKey` test in `tests/unit-user-scoping.test.js` asserts a different function and is kept. Empty `docs/incident/` removed.
- **Tranche 3 lint cleanup (2026-12-31):** `npx eslint src functions scripts tests e2e --quiet` exits 0 (0 errors; was 28 errors: 16 in `e2e/`, 10 in `functions/`, 2 in `tests/`). `eslint.config.js` now declares browser + Node + ES2021 globals for `e2e/**/*.js`. Workspace-wide lint warnings: 102 (was 303 in the same scope): 22 `react-hooks/exhaustive-deps` in `src/` (intentional timer/refetch guards in `LedgerDataContext.jsx`, `LedgerView.jsx`, `DashboardView.jsx`, and peers, untouched) plus 80 `no-unused-vars` in `functions/` and `tests/` (out of scope). `npx eslint src` is 0 errors, 0 `no-unused-vars`, 22 warnings. `src/components/InlineEdit.jsx` keeps `import React` under an `eslint-disable-next-line no-unused-vars` comment because vitest has no React plugin and uses the classic JSX runtime. `docs/_plans/finance-full-file-audit.md` deleted (`docs/_plans/` still holds 3 older plans). Test state unchanged: `npm test` 766/766, `npm run test:unit` 129/129, `npm run build` exit 0. Not deployed.
- **Live surface:** `techtrekgt.com/finance` (health 200; unauthenticated API reads 401; sensitive paths 404).
- **Post-deploy live smoke checks (2027-01-01, read-only, unauthenticated, worker @ `d3a476c6-0aa1-48aa-8937-fdc56b2fdaa1`):** `GET https://techtrekgt.com/finance/` 200; `GET /finance/api/health` 200 with minimal liveness body `{"ok":true,"status":"ok"}`; `GET /finance/api/accounts` 401; all 5 removed routes 404: `POST /finance/api/verify-sync-code`, `POST /finance/api/auth/refresh`, `POST /finance/api/admin/user/test-id/status`, `DELETE /finance/api/admin/user`, `DELETE /finance/api/admin/ledger-membership`.


## 13. Security Hardening State (Tranche 1-3, shipped with the 2026-12-30 releases)

- Turnstile fail-closed verification with action/hostname binding and structured reject logs.
- Admin step-up confirmation plus `finance_admin_audit` rows; `GET /api/admin/audit` is cookie-only.
- MUSE invalid-key throttling: the `RATE_LIMITER` Durable Object enforces `muse-invalid-key` (max 10 per 60s per IP) with 429 + `Retry-After`.
- Auth-only sync enrollment (legacy sync-passcode enrollment gate removed; `tt_user_id` cookie fallback removed).
- Logout hygiene: pending sync queues are cleared on logout; IndexedDB deletion happens only on the explicit `tt_remove_data_on_logout` opt-in (ADR-0002 supersedes the DIAGNOSIS-2 EV-01 claim; the archived diagnosis lives in [docs/archive/DIAGNOSIS-2.md](archive/DIAGNOSIS-2.md)).
- Encrypted backup envelope (ADR-0001); import hardening (macro rejection, external-link rejection, 30s parse timeout, 50-sheet cap, formula sanitization); restore validation.
- Health endpoint gating; CSP tightening; sensitive-path 404 denylist; RFC 9116 `security.txt`.

## 14. History

Superseded deploy logs, historical test counts, and verbose FIX / P0-P2 / HOLD / Tranche narratives: [docs/archive/history-state-2026.md](archive/history-state-2026.md) and [docs/archive/history-features-2026.md](archive/history-features-2026.md). Archived plans and incident reports: [docs/archive/](archive/).
