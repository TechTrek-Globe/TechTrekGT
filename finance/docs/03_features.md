# Finance OS - Features & API Specification

Compacted 2026-12-31 (Tranche 1 cleanup). This file records current features, API routes, and active contracts and invariants. Superseded deploy logs, historical test counts, and verbose FIX-08..FIX-32 / P0-P2 / HOLD narratives are archived in [docs/archive/history-features-2026.md](archive/history-features-2026.md). Feature-level math invariants in section 4 are the canonical record; [docs/04_state.md](04_state.md) keeps only the state and persistence view.

## 1. Feature Suite

Finance OS is the personal budget tracking and financial projection application in TechTrekGT:

- **Daily Matrix & Cash Flow Forecasting:** 365-day running balances, paycheck allocations, split earner credits, and overdraft prevention. Earner credit columns support cross-column drag reallocation between earners in the same account (zeroing the source cell and writing the target `credit_[personId]` key); Bill and Other $ columns stay vertical same-column drag-only. Locked-date unpaid scheduled bills project as `unpaid_planned` (subtle `Plan` badge plus legend) until an actual posts in the month, and explicit `dailyMatrix` actuals always win on locked dates.
- **Ledger Import & Reconciliation:** A dedicated Web Worker (`spreadsheet.worker.js`) offloads SheetJS parsing off the main thread. Import-time review (`REVIEW_ISSUES` stage in `SpreadsheetImporter.jsx`) lists, before commit: transactions routed to Other $, debits matched to a bill of another account (`importWarnings` from `processSpreadsheetImport`), and the first date where the projected ledger running balance differs from the file bank balance. The ledger grid no longer compares against bank data after import; checks happen at import time only.
- **Merge Realignment & Persistent Alias Learning (FIX-25) with Comment Preservation (FIX-26):** Merge reconciliation moves cells to the actual posting date, zeroes prior recorded/scheduled cells within a 35-day window, and defaults amount conflicts to imported actuals. Manual transaction-to-bill or transaction-to-earner mappings persist into `bankMatchNames` / `matchingKey` for future auto-matching. Interest credits route directly to `interest_amount` without conflict prompts. User-authored `other_desc` / `other_credit_desc` comments are strictly preserved across merge and override paths, multiple bank descriptions join with ` | `, and legacy `matrixNoteShifts` is removed so date-shifted bills never blank manual comments.
- **Budget Metadata Management:** Multi-account checking/savings management, bill scheduling with variable and fixed frequencies (including non-monthly `dueMonths` schedules and `bankMatchNames` aliases), funding goals, and amortized loans with 60-period interactive paginated schedules.
- **Cloud Vault & Multi-Version Backup (FIX-27):** Dual-tier cloud persistence: the ongoing single sync in `user_backups` maintained by automated background saves, plus up to 10 manual snapshots in `user_backup_versions`. `restoreFromBackup` restores the full budget and pins `schemaVersion` so destructive legacy migrations never re-run.
- **Granular Delta Sync (FIX-31):** Matrix cell edits enqueue typed mutations in `src/utils/deltaQueue.js` (400ms debounce, 2-second max wait) flushed to `POST /api/sync/delta`, executing targeted `ON CONFLICT(ledger_id, field_key) DO UPDATE` writes against `finance_daily_matrix` (unique index `idx_finance_daily_matrix_ledger_field`): exactly 1 D1 write per cell edit. Lifecycle events (`visibilitychange`, `beforeunload`) and reconnects flush pending deltas with keepalive fetch.
- **SSO Authentication & Session Management:** WebCrypto HS256 JWT sessions, PBKDF2-SHA256 password hashing (100,000 iterations; Cloudflare Workers edge limit), double-submit CSRF protection, HttpOnly `SameSite=Strict` cookies, Cloudflare Turnstile bot verification, the email-verification gate (`VerifyEmailGate.jsx`), and returning-user trusted-device login (`tt_trusted_device`, "Welcome Back" flow with password-only input).
- **Conflict Modal & Backup Classification (FIX-29):** Cloud-wins login reconcile; the conflict dialog appears at most once per login, identical local/cloud content never prompts, silent auto-push 409s are deduped, and only the explicit "Save Manual Backup Now" action creates version snapshots.
- **Auto Interest & V13 Interest Timing:** Per-account `interestSettings` (`enabled`, `apyPercent`, `rateBasis` of `apy_daily_compound` or `apr_linear`, `businessDayAdjustment` including `preceding_friday` weekend-only roll, `accrualResetMode`), a first-class Interest column routed to Reg, Settings APY previews with next credit date and estimate, interest tooltips, and Ledger / MUSE API parity through the canonical `estimateAccountInterestForCreditDate`.
- **Baseline Per-Pay Budgeting:** `getBaselinePeriodsPerMonth`, `toMonthlyBudgetAmount`, and `toPerPaycheckBudgetAmount` in `paydayUtils.js` (weekly 4/mo, bi-weekly 2/mo, semi-monthly 2/mo, monthly 1/mo; `getAmountPerPaycheck` uses 48/yr weekly and 24/yr bi-weekly). `getMonthlyNetIncome` stays annualized (26/12, 52/12) with subtle "(avg)" labels per owner guardrail.
- **Shared Ledger Collaboration & Tenant Isolation:** Multi-user ledger sharing ported from the Wayfinder standard. Access tiers `owner`, `admin`, `editor`, `viewer`, `none` (viewer mutations are blocked client-side and server-side; none fails closed with 403). SHA-256 hashed invite tokens with atomic claims, email dispatch, 3-tier onboarding (Case A authenticated, Case B unauthenticated existing, Case C new user), `NoAccessPanel` for unlinked users, and a top-bar multi-ledger selector with viewer badge.
- **Cross-App Account Isolation & Administration:** Accounts from other applications (Wayfinder, Outpost) are completely excluded from Finance OS APIs and UI. Administrators manage collaborator membership (`/api/admin/ledger-membership`) and can permanently delete accounts with atomic cascading cleanup (`/api/admin/user-delete`).
- **Import/Export Security:** Encrypted backup export and import (WebCrypto AES-GCM + PBKDF2 versioned envelope, ADR-0001), restore payload validation (rejects `__proto__`/`constructor`/`prototype`, caps depth at 20, rejects non-finite numbers), macro-enabled workbook rejection (`.xlsm`/`.xlsb`/`.xltm`/`.xlam`), external formula link rejection, 50-sheet cap, 30-second worker parse timeout, and formula-leading cell sanitization on import and export.
- **Zero-Dependency UX:** Active month windowing (+/- 2 months) with distant-month placeholders and "Scroll into view", instant text and status filters, `Ctrl+J`/`Cmd+J`/`T` Jump to Today, arrow-key and `Tab` cell navigation plus keyboard drag, `InlineEdit` two-click "Confirm clear?" with verifiable Undo banner, shared accessible `ConfirmDialog` (`role="alertdialog"`) for all deletes, admin-only Debugging tab, `Escape`-close modals with focus return, explicit table alignment and grid separators, and WCAG AA footer contrast.

## 2. Serverless API Routes

All serverless API routes execute in Cloudflare Workers ESM format (`src/worker.js` and `functions/api/*`):

| Endpoint | Method | Auth Required | Description |
|---|---|---|---|
| `/api/sync/delta` | POST | Yes (CSRF) | Targeted atomic delta sync executing up to 50 granular mutations against `finance_daily_matrix` via `ON CONFLICT(ledger_id, field_key)` (FIX-31) |
| `/api/sync/backup` | POST | Yes (CSRF) | CAS cloud backup save: auto-sync updates single ongoing sync; manual saves record up to 10 historical rollback snapshots (hardened with `resolveLedgerAccess` tenant verification) |
| `/api/sync/restore` | GET | Yes | Retrieves current user backup with conditional 304 ETag support (hardened with `resolveLedgerAccess`) |
| `/api/sync/versions` | GET | Yes | Lists up to 10 stored manual backup versions for the user plus metadata for ongoing single sync (hardened with `resolveLedgerAccess`) |
| `/api/sync/restore-version` | POST | Yes (CSRF) | Restores a specific historical backup version with full ledger state (requires editor or higher) |
| `/api/sync/delete-version` | POST | Yes (CSRF) | Deletes a specific historical manual backup version (requires share admin or owner) |
| `/api/finance/ledgers` | GET | Yes | Lists caller personal budget and all shared ledgers with active roles |
| `/api/finance/ledgers/:id/access` | GET | Yes | Returns caller role and permission matrix for targeted ledger |
| `/api/finance/ledgers/:id/invites` | GET | Yes | Lists pending invitations and active collaborator shares (owner/admin only) |
| `/api/finance/ledgers/:id/invites` | POST | Yes (CSRF) | Generates cryptographically secure invite token, persists SHA-256 hash, and sends invitation email |
| `/api/finance/ledgers/:id/invites/:inviteId` | DELETE | Yes (CSRF) | Revokes a pending invitation |
| `/api/finance/ledgers/:id/shares/:userId` | PUT | Yes (CSRF) | Updates collaborator role (viewer/editor/admin) |
| `/api/finance/ledgers/:id/shares/:userId` | DELETE | Yes (CSRF) | Removes a collaborator share membership |
| `/api/finance/invites/verify` | GET | No | Public token verification returning ledger metadata and invitation state |
| `/api/finance/invites/claim` | POST | Yes (CSRF) | Atomically claims invitation and inserts `ledger_shares` record |
| `/api/verify-sync-code` | POST | Yes (CSRF) | Constant-time validation of cloud vault passcode |
| `/api/auth/register` | POST | No | User registration with Turnstile verification and compensating rollback |
| `/api/auth/login` | POST | No | User login with Turnstile verification (or valid `tt_trusted_device` cookie skipping in-app Turnstile only), transparent password rehashing, and fail-closed cookie clear on wrong password |
| `/api/auth/remembered-user` | GET | No (cookie-only) | Validates `tt_trusted_device` cookie and returns `{ remembered, displayName, maskedEmail }`; rejects `X-Muse-Api-Key` with 403 and clears invalid/expired cookies |
| `/api/auth/forget-device` | POST | No (cookie-only) | Clears `tt_trusted_device` cookie across all emitted paths (`Max-Age=0`); rejects `X-Muse-Api-Key` with 403 |
| `/api/auth/turnstile-config` | GET | No | Returns Turnstile active state and public site key |
| `/api/auth/me` | GET | Yes | Restores user session state without cookie clobbering |
| `/api/auth/refresh` | POST | Yes (CSRF) | Renews access tokens within the existing session expiration window |
| `/api/auth/logout` | POST | No | Revokes sessions by bumping `token_version` and clearing cookies |
| `/api/auth/forgot-password` | POST | No | Sends one-time password reset code via email |
| `/api/auth/reset-password` | POST | No | Atomic multi-statement password update and token version revocation |
| `/api/auth/verify-email` | POST | Optional | Verifies email address via 8-digit OTP (supports unauthenticated login verification with auto-session issuance) |
| `/api/auth/resend-verification`| POST | Optional | Resends 8-digit email verification code (supports unauthenticated requests by email) |
| `/api/auth/update-profile` | POST | Yes (CSRF) | Updates profile and handles email change requests with compensating rollback |
| `/api/auth/confirm-email-change`| POST | Yes (CSRF) | Confirms pending email change with OTP |
| `/api/auth/security-question` | GET | Yes | Authenticated retrieval of security question |
| `/api/admin/stats` | GET | Yes (Admin) | Administrative statistics query classifying Finance accounts vs other platform accounts, and returning active ledgers and collaborators |
| `/api/admin/audit` | GET | Yes (Admin, cookie-only) | Read-only endpoint returning the latest 50 rows from `finance_admin_audit` (`id`, `actor_user_id`, `target_user_id`, `action`, `reason`, `request_id`, `created_at`); rejects MUSE API key with 403 and mixed cookie+key with 400 |
| `/api/admin/user-status` | POST | Yes (Admin) | Updates user active/suspended status with session revocation |
| `/api/admin/user-verify` | POST | Yes (Admin) | Manually verifies user email (`email_verified = 1`) with session cache invalidation |
| `/api/admin/user-delete` | POST | Yes (Admin) | Permanently deletes a user account with complete atomic cascading cleanup across all domain tables |
| `/api/admin/ledger-membership` | POST | Yes (Admin) | Associates an unaffiliated account into a Finance ledger with specified role (viewer, editor, admin) |
| `/api/admin/ledger-membership/remove` | POST | Yes (Admin) | Disconnects a collaborator from a Finance ledger |

## 3. MUSE API v1 Contract

- MUSE API v1 (`/finance/api/*`, Schema V11): 10 read endpoints (health, dashboard, accounts, ledger, transactions, transaction detail, bills, loan amortization, reconcile, audit) and 5 idempotent CAS write endpoints (create/patch/void transactions, create/patch ledger entries), authenticated via `MUSE_API_KEY` (header or Bearer) through the single canonical `museAuthPayloads` WeakMap bridge. Writes use a two-step CAS claim on `user_backups` before any structured or audit write; `GET /audit` replays full `response_json` with monotonic `rowid` cursor pagination.
- `/api/admin/*` and `/api/auth/*` are strictly cookie-only; mixed cookie+key requests return HTTP 400; repeated invalid keys rate-limit to 429 with `Retry-After` via the `RATE_LIMITER` Durable Object (`muse-invalid-key`, max 10 per 60s).
- `GET /api/health` returns minimal liveness (`{ ok: true, status: "ok" }`) to anonymous and non-admin cookie callers; the full build/schema/version payload (including `deployed_version` and `client_schema_version`) is gated behind authenticated admin cookies or a valid MUSE API key.

## 4. Financial Math & Calculation Invariants (FIN-AUDIT-003): Canonical Home

This section is the single canonical record for calculation invariants. [docs/04_state.md](04_state.md) intentionally keeps only the condensed state-side subset.

- **Deterministic Rounding (`round2`) and Sanitization:** `Number.EPSILON` boundary preservation, `-0` normalization, multi-dot and multi-minus rejection, accounting-parentheses parsing, and `NaN` / `Infinity` coercion to zero across client and edge (`src/utils/formatters.js`, `functions/utils/guard.js`).
- **Safe Arithmetic:** `safeAdd`, `safeSub`, `safeMul`, `safeDiv` with zero-division protection (`safeDiv(val, 0) === 0`); backend endpoints share the same validators so client and D1 math stay identical.
- **Ending Balance Invariance (FIX-08):** Every ledger row maintains Reg Beg + Extra Beg = Total Beg; Reg Beg - Bills and Deductions (except Other $) = Reg End; Extra Beg (+/-) Other = Extra End; Reg End + Extra End = Total End; Extra = Extra Payment Goal for account +/- Other $. Stored bank endings (`reg_ending`, `extra_ending`, `importedLedgerRows`) never override calculated row math; bank variance strictly relates to Total End.
- **Unified Credit Lock & Pay Period Deduplication (FIX-09):** One lock boundary across all three engines (`LedgerView`, `getCalculatedBalanceAsOf`, `getLedgerRunningBalanceAsOfDate`): `lock end = min(last imported date, today)`. Past locked dates show only stored/imported credits, and an imported credit within an earner's pay period suppresses the scheduled payday projection.
- **Bank Import Ending Balance Separation (FIX-10):** `processSpreadsheetImport` never writes or overwrites `reg_ending` keys in `dailyMatrix`; bank running balances live exclusively in `account.importedLedgerRows`.
- **Spreadsheet Ingestion Bounds (FIX-11):** `xlsx` is pinned to the official SheetJS release `0.20.3` (`https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz`); strict limits of 15MB file size (`MAX_SPREADSHEET_FILE_SIZE`) and 50,000 worksheet rows (`MAX_SPREADSHEET_ROW_COUNT`) are enforced before parsing in the dedicated Web Worker; main-thread fallbacks and XLSX exports load via dynamic `import('xlsx')`.
- **Fail-Closed Security Headers (FIX-12):** CSP and HSTS apply by default to every request unless `ENVIRONMENT` is explicitly `'development'` and the hostname is `localhost` or `127.0.0.1`; ports never imply localhost and the unencrypted HTTP origin is not accepted.
- **Zero Household Data & Generic Ingestion (FIX-13):** No hardcoded account names, digits, earner IDs, default balances, or heuristic keyword matching anywhere in source or default state; generic CSV imports create zero hardcoded accounts or people; goals-versus-bills coverage is fully generic and dynamic.
- **Preserved Bill Amounts (FIX-14):** Bill amounts are immutable across reloads; silent magic-number rewrites are eliminated.
- **Independent Earner Credit Offsets (FIX-15) & Deficit Transfer (FIX-16):** Negative extra savings overrides never inflate the regular credit portion; unbudgeted Other $ routes into `regEnding` with bidirectional Reg/Extra deficit spillover balancing via `applyBucketRoutingAndSpillover` (`src/utils/ledgerEngine.js`).
- **Merge Matching & Full-Clear Override (FIX-17):** `isSameLogicalTransaction` pairs incoming bank rows to ledger entries (exact date+amount dedupe, description match within 31 days auto-merges with payment-date update, amount disagreements become review conflicts); `strategies.transactions === 'override'` rebuilds transactions, `dailyMatrix`, and line items solely from imported Credits/Debits.
- **Faithful Actuals (FIX-18, FIX-19, FIX-21, FIX-22, FIX-23):** No runtime or import-time bill clamping; tiered bill matching (`findMatchingBill`) prioritizes exact names and aliases over loose substring matches; the historical lock boundary includes the max transaction date (`maxDataDate`); override imports purge stale phantom `importedLedgerRows`; target-account binding is explicit across dry-run and commit paths. Fixture-specific migrations (V7, V8) are gated to the fixture ledger or explicit recovery opt-in.
- **Forward-Only Lock Boundary (FIX-32):** `computeEffectiveLockBoundary` (`src/utils/ledgerEngine.js`) is the single source of truth for import-mode locking (all past dates locked, `todayStr` onward projects cleanly); Migration V9 purges only stale future workbook statement rows; `isAllowedSchemaMigrationShrink` permits legitimate schema-upgrade shrink while blocking real data-loss wipes; Mortgage sheet recognition and account-scoped `findMatchingBill` prevent single-account debits from misrouting into another account's matrix.
- **Bucket Routing:** Interest (positive or negative) routes strictly to Reg; Other routes to Extra when enabled (Reg fallback when `enableExtraSavings === false`); bidirectional spillover covers deficits; `columnTotals` tracks interest inflows and outflows via `round2`.
- **Client Budget Schema Version 13:** `CURRENT_BUDGET_SCHEMA_VERSION = 13` in `src/migrations/budgetMigrations.js`: V10/V11 `migratePureInterestEntries` moves pure "interest" / "interest credit" / "interest earned" cells into `interest_amount`; V12 adds earner schedule fields (`anchorDate`, `payWeekday`, `businessDayAdjustment`, `postingOffsetBusinessDays`, `isActive`) and per-account interest defaults; V13 `migrateInterestTimingV13` upgrades timing defaults to `preceding_friday`, `apy_daily_compound`, and `actual_or_scheduled` without overwriting owner overrides. All migrations are idempotent.
- **Archived Bills (FIN-LEDGER-002):** `isArchived` bills keep imported actuals and manual overrides but bypass future scheduled projections (`expectedBillAmt`).
- **Per-Paycheck Round-Trip (FIX-24):** `getPersonPerPaycheckTotal` inverts the same `MONTHLY_DISPLAY_PERIODS` divisors used by `getPersonMonthlyTotal`, with `round2` on both sides.
- **Amortization Integrity:** Deterministic 2-decimal rounding per monthly period prevents amortized total interest drift.
- **Canonical Running Balance Engine:** `calculateRunningBalanceAsOf` (`src/utils/ledgerEngine.js`) unifies balance projection across `LedgerDataContext.jsx` and `spreadsheet.js` with a `2024-01-01` baseline date, line-item actuals, archived-bill filtering, and a bounded iteration cap (`maxDays = 1826`).

## 5. Authentication & Security Contracts (FIN-AUDIT-002)

- **HttpOnly Cookie Standard:** `auth_token` and `csrf_token` are `HttpOnly; Secure; SameSite=Strict`, scoped to `/finance` and `/api`; no tokens are exposed to client JavaScript or `localStorage`.
- **Atomic Session Invalidation:** Password resets, profile password updates, email change confirmations, suspensions, and logouts increment `token_version` in D1 and invalidate the session cache.
- **Multi-Cookie Resolution & Mixed Credential Rejection:** `getAllTokensFromRequest` evaluates all candidate `auth_token` cookies; mixed Cookie+Bearer requests return HTTP 400.
- **Route Guards:** Shared `requireAuth` / `withAuth` reject unauthenticated and revoked states with standardized error payloads.
- **First-Time Sign-In Exemption:** Registration grants a session without upfront email verification (`sign_in_count = 1`); subsequent unverified logins return 403 `EMAIL_VERIFICATION_REQUIRED`; verification and resend support unauthenticated callers with 8-digit OTPs (60s resend cooldown); admins can manually verify via `/api/admin/user-verify`.
- **Turnstile:** Fail-closed `verifyTurnstile` with action and hostname binding plus structured `turnstile_reject` logs without secrets; `TurnstileWidget` (with script load/error listeners and timeout cleanup) mounts in `AuthPage`, `AuthModal`, and `InviteClaim` with mode-accurate actions.
- **Returning-User Trusted-Device Login:** Server-signed `tt_trusted_device` cookie (`typ: "TDV"`, domain-separated HMAC key from `JWT_SECRET`, `HttpOnly; Secure; SameSite=Strict; Max-Age=2592000` on `/finance/api/auth` and `/api/auth`), exposed through `GET /api/auth/remembered-user` and `POST /api/auth/forget-device` (cookie-only; API keys rejected with 403). Skips in-app Turnstile only (never Cloudflare Access/WAF); fails closed and clears on any failed password attempt (`trustedDeviceCleared: true`, `requireTurnstile: true`), "This is not me", suspension, forced reset, password reset, and profile password/email changes. Zero `techtrek_saved_email` usage.
- **Email Delivery:** Cloudflare Workers Email Routing (`SEND_EMAIL` binding, sender `noreply@techtrekgt.com`) dispatches responsive HTML cards with automatic `RESEND_API_KEY` or dev-console fallback; all external fetches carry timeouts (Resend 8s, Turnstile 5s, RateLimiter RPC 2s).
- **Admin Step-Up & Audit:** `user-status`, `user-verify`, and `user-delete` require `confirmation: true` plus a fresh D1-verified current password and append `finance_admin_audit` rows (Migration `0016_admin_audit.sql`); `GET /api/admin/audit` is cookie-only.
- **Auth-Only Sync Enrollment:** All `/api/sync/*` endpoints authenticate via session cookies with `resolveLedgerAccess` tenant checks; the legacy `tt_user_id` cookie fallback and the dead sync-passcode enrollment gate are removed.
- **Edge Security:** Sensitive-path 404 denylist (dotfiles, configs such as `wrangler.jsonc` / `package.json`, `/src` and `/src/*`, `*.map`) answers 404 plain text before the SPA fallback; CSP uses `script-src 'self' 'nonce-...' 'strict-dynamic' https://challenges.cloudflare.com` with HTMLRewriter nonce injection and `csp-nonce` meta propagation; `blob:` is removed from `frame-src` / `child-src`; `style-src 'unsafe-inline'` is retained and documented; RFC 9116 `security.txt` is served at both root and `/finance` paths.
- **Client Restore Validation:** `validateRestorePayload` rejects prototype-pollution keys at every nesting level, caps depth at 20, and rejects non-finite numbers before state is applied.

## 6. Frontend State & UI Synchronization (FIN-AUDIT-004)

- **Global Sign-Out Reset:** `techtrek:user-logout` purges all budget, matrix, ledger, and sync state; storage keys, pending queues, and cloud version markers are strictly user-scoped.
- **Guaranteed Loading Resets:** Every asynchronous mutation resolves in `finally`; disk-save failures preserve retry state; all network parsing is JSON-safe against HTML error gateways.
- **Truthful Sync State:** `isCloudSyncing`, `cloudSyncError`, `lastSyncedAt`, and `retryCloudSync` with distinct labels (`Not backed up yet`, `Syncing...`, `Backed up at [time]`, `Queued`, `Sync failed`); the seed hydration gate, deterministic payload fingerprint, and server-side no-op guard eliminate false-dirty auto pushes (FIX-30).
- **Chunk CSP Auto-Recovery (FIX-CHUNK-CSP):** `lazyWithRetry` and the `vite:preloadError` handler heal chunk hash drift with an anti-loop session guard.
- **Grid Interaction (FIX-GRID, FIX-GRID-CC):** `MatrixPointerSensor` (primary left-click, 3px drag distance, post-drag click suppression), pre-mutation snapshots with atomic rollback, `round2` on every cell mutation, earner-family collision detection with +/-20px tolerance for cross-column credit drags, keyboard drag via `matrixKeyboardCoordinateGetter`, portaled `DragOverlay` (`dropAnimation={null}`), and lazy droppable targets plus static-cell bypass for account-switch performance (FIX-PERF-ACCOUNT-SWITCH).
- **Ledger Authority (FIX-RECENT-STALE, FIX-28):** `dailyMatrix` outranks stale `personId` / `billId` stamps for header tooltips; `tooltipCutoffDate` clamps past months; displayed amounts align with non-zero matrix overrides.

## 7. Data Integrity & SQL Parameterization (FIN-AUDIT-001)

All queries use `?` placeholders with `.bind(...)`; zero template-literal interpolation anywhere. Multi-step mutations run compensating rollbacks (`handleSyncBackup`, `register`, `update-profile`), and CAS verification executes before relational statement generation so a failed CAS never orphans relational writes.

## 8. Multi-Tenant Isolation, Viewer Enforcement & Performance

- IndexedDB partitioning by `(userId, ledgerId)` via `budgetRecordKey`; targeted single-key clears; connection lifecycle with `closeDB()` and `onversionchange`; `AbortController` cancels in-flight ledger switches; `dbLoadError` recovery UI (Retry, Restore from Cloud, Export Diagnostics, Reset Local Database).
- Viewer enforcement across context mutators (`upsertLineItem`, `clearFutureMatrixCredits`, `pruneGhostMatrixDayKeys`, `clearAccountTransactions`, `importSpreadsheetSelective`, `resetToDefaults`, `clearAllData`, `restoreFromBackup`) and disabled UI controls; cascading deletes for accounts and people; `addLoan` returns the new loan ID for immediate selection.
- SheetJS stays out of the entry chunk via dynamic `import('xlsx')`; parser helpers are isolated in `importerHelpers.js`; backup imports are validated against the `ALLOWED_BUDGET_KEYS` whitelist; ETag caching (`If-None-Match`, 304 handling) optimizes `/api/sync/restore` and `/api/sync/versions`.

## 9. History

Tranche 2 cleanup (2026-12-31): removed dead files (`NoYearCalendarPicker.jsx`, `debugLogger.js` bridge, `mockWorkerContext.js`, `backfill-deep-normalization.mjs`, `fix_fixture.py`); logging imports go directly to `src/utils/logger.js`; `tests/finance-interest-other-formatter.test.js` now runs under `npm test` (766 tests, was 750); `npm run test:unit` is 129 tests (was 130 after removing one duplicate).

Superseded deploy logs, per-release verification lines, historical test counts, and the verbose FIX narratives are archived in [docs/archive/history-features-2026.md](archive/history-features-2026.md). Archived plans and incident reports live in [docs/archive/](archive/).
