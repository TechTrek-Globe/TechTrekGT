# Finance OS - Full File Audit and Cleanup Plan

- **Date:** 2026-12-31
- **Workspace:** `e:/TechTrekGT/finance`
- **Mode:** Strictly read-only audit. Zero deletions, zero source/config/doc edits outside this file, zero D1 commands, zero deploys.
- **Artifact:** `docs/_plans/finance-full-file-audit.md`
- **Read first:** `docs/04_state.md`, `docs/02_arch.md`, `package.json`, `wrangler.jsonc`
- **Git baseline:** branch `main`, clean working tree (`git status -s` returned empty output before this file was created).

## 0. Verification Method and Evidence Commands

All findings below are backed by read-only commands run from `e:/TechTrekGT/finance`:

- File inventory (excluding `node_modules/`, `dist/`, `.wrangler/`, `.git/`):
  `Get-ChildItem -Recurse -File -Force | Where-Object { $_.FullName -notmatch '\\(node_modules|dist|\.wrangler|\.git)(\\|$)' }`
  Result: `279` files, `4,621,963` bytes, `29` directories (including the root directory).
- Import graph: Node one-liner scanning all `src/`, `functions/`, `scripts/`, `tests/`, `e2e/` files for `from`, side-effect `import`, dynamic `import()`, and `require()` relative specifiers, resolving extensions `.js`, `.jsx`, `.mjs`, `/index.js`, `/index.jsx`.
- Static string reference scan: Node and PowerShell `Select-String` checks for component/module basenames, `new Worker(new URL(...))`, `readFileSync`/`existsSync` paths, `fetch`/route strings, `public/` asset names, and doc references.
- Duplicate check: SHA-256 over the contents of all 279 files, grouped by digest.
- Git status: `git status --porcelain --ignored` from the repo root (`e:/TechTrekGT`), `git ls-files` from `finance/`, `git check-ignore -v`.
- Lint evidence (read-only, no `--fix`):
  - `npx eslint src --format json` -> `0` errors, `224` warnings, `49` files with issues, exit code `0`.
  - `npx eslint src --quiet` -> exit code `0`.
  - `npx eslint functions scripts tests e2e --format json` -> `37` errors, `80` warnings, `52` files with issues, exit code `1`.
- Test scripts were NOT executed in this pass: `npm test` and `npm run test:unit` run `node scripts/generate-build-info.js` first, which writes `src/generated/buildInfo.js`, violating the strictly read-only constraint. Test coverage classification was done statically from `package.json`, `vitest.config.js`, and `playwright.config.js`.

Import graph entry points:

- `src/main.jsx` (loaded by `index.html:17` via `<script type="module" src="/src/main.jsx">`).
- `src/worker.js` (`wrangler.jsonc:4` `"main": "src/worker.js"`).
- `src/workers/spreadsheet.worker.js` (string URL: `new Worker(new URL('../workers/spreadsheet.worker.js', import.meta.url), { type: 'module' })` in `src/utils/spreadsheetWorkerClient.js:22-25`).
- `scripts/generate-build-info.js` and `scripts/check-safe-serialization.js` (`package.json:7-18`).
- `src/RateLimiter.js` (Durable Object class `RateLimiter`, `wrangler.jsonc:56-63`).
- Dynamic imports confirmed: 13 lazy component imports in `src/App.jsx:32-44`, `await import('./utils/spreadsheetParser.js')` in `src/worker.js:1598`, `await import('./importer.js')` and `await import('./spreadsheetParser.js')` in `src/utils/spreadsheetWorkerClient.js:76-88`, and `await import('xlsx')` in `src/components/settings/datasync/ImportExportSubPanel.jsx:137`.

## 1. Directory and File Count Breakdown

Excluded as instructed: `node_modules/`, `dist/`, `.wrangler/`, `.git/`.

| Directory | Files | Bytes |
|---|---:|---:|
| `.` (finance root) | 17 | 275,099 |
| `docs` | 15 | 434,626 |
| `docs/_plans` | 3 | 78,443 |
| `docs/adr` | 2 | 3,360 |
| `docs/incident` | 2 | 33,725 |
| `e2e` | 4 | 8,761 |
| `e2e/fixtures` | 2 | 3,102 |
| `functions/api/admin` | 6 | 22,898 |
| `functions/api/auth` | 15 | 59,749 |
| `functions/api/finance` | 1 | 16,767 |
| `functions/api/muse` | 4 | 55,377 |
| `functions/utils` | 8 | 141,880 |
| `migrations` | 15 | 16,197 |
| `public` | 2 | 2,549 |
| `public/.well-known` | 1 | 157 |
| `scripts` | 3 | 13,814 |
| `src` | 7 | 120,373 |
| `src/assets` | 2 | 702,100 |
| `src/components` | 23 | 696,061 |
| `src/components/settings` | 7 | 224,093 |
| `src/components/settings/datasync` | 4 | 95,157 |
| `src/context` | 4 | 178,111 |
| `src/generated` | 1 | 293 |
| `src/migrations` | 1 | 56,841 |
| `src/utils` | 25 | 393,239 |
| `src/workers` | 1 | 1,739 |
| `tests` | 99 | 975,996 |
| `tests/fixtures` | 1 | 4,834 |
| `tests/helpers` | 4 | 6,622 |
| **TOTAL** | **279** | **4,621,963** |

Tracked vs untracked:

- `275` files tracked by git (`git ls-files` from `finance/`).
- `4` files untracked and ignored:
  - `.dev.vars` (223 bytes, local secret config, never commit)
  - `.env` (35 bytes, local config, never commit)
  - `finance-schema.sql` (18,343 bytes, ignored by root `.gitignore` rule `*.sql`)
  - `src/generated/buildInfo.js` (293 bytes, generated, ignored by `finance/.gitignore` line 1)

## 2. Group 1 - Safe to Delete (0 References Repo-Wide)

Strict bar applied: no import, no dynamic import, no `require`, no script reference, no config reference, no test reference, and no doc mention. Only one file meets that bar.

| # | Path | Size | Last modified | Proof |
|---|---|---:|---|---|
| 1 | `tests/fix_fixture.py` | 532 bytes | 2026-09-30 | Repo-wide `Select-String -Pattern "fix_fixture"` in `tests/` returned zero matches (filename only, no importer or script reference). Not matched by `npm test` (`tests/*.test.js` patterns), `vitest.config.js` (`tests/unit-*.test.js`, `tests/edge-*.test.js`), `playwright.config.js` (`./e2e`), or `eslint.config.js`. File content is a one-off Python patch script that edits `tests/calculation-engine.test.js` in place to add `netPerPay: 1378.00`. |

No `src/`, `functions/`, `scripts/`, `migrations/`, `public/`, or `e2e/` file has zero references. The next closest candidates are in Group 2 because they are referenced by tests or docs.

## 3. Group 2 - Needs Owner Decision

### 3.1 Dead Code Coupled to Tests or Docs

| # | Path | Size | Last modified | Evidence | Decision needed |
|---|---|---:|---|---|---|
| 1 | `functions/utils/guard.js` | 4,323 bytes | 2026-12-23 | Zero production importers. The only importer is `tests/audit-003-calculation-engine-safety.test.js:29-38` (imports `round2`, `parseMoney`, `isValidMoney`, `safeAdd`, `safeSub`, `safeMul`, `safeDiv`, `validateNonNegativeMoney`). The module re-exports `requireAuth`, `withAuth`, `authenticate`, `verifyToken`, `getTokenFromRequest`, `getAllTokensFromRequest`, `setMuseAuthPayload`, `isMuseAuthRequest` from `./auth.js` (lines 1-3); no finance function imports those through `guard.js`. `docs/03_features.md:235` mentions `guard.js` only as a re-export path for `setMuseAuthPayload`/`isMuseAuthRequest`. Its math helpers duplicate `src/utils/formatters.js` (`round2`, `parseMoney`) and extend them. | Keep as the canonical edge-side money helper, or delete and repoint the test to `src/utils/formatters.js`. |
| 2 | `src/components/NoYearCalendarPicker.jsx` | 17,260 bytes | 2026-08-27 | Zero code importers. Resolved import graph (static, dynamic, `require`) shows no `from`/`import()` target. Repo-wide text search finds only its own export (`line 17`) and one inventory mention in `docs/PLAN_FINANCE_OS_COMPREHENSIVE_AUDIT_2026.md:39`. Imports `../utils/paydayUtils` (`MONTH_SHORT_NAMES`, `getBillDueMonths`). | Delete as dead component, or retain as an unused reusable picker. |
| 3 | `scripts/backfill-deep-normalization.mjs` | 7,495 bytes | 2026-11-08 | Zero importers; not referenced by any `package.json` script (scripts are `generate-build-info.js`, `check-safe-serialization.js`, and the explicit `node`/`npx` commands at `package.json:7-22`). Only referenced by `docs/PLAN_FINANCE_OS_COMPREHENSIVE_AUDIT_2026.md:47,70,84` (lines 69-84 flag `P1-6` SQL string interpolation at lines 81, 94, 103, 111, 128, 146). Not covered by ESLint because `eslint.config.js:38` targets `scripts/**/*.js` and this file is `.mjs` (ad hoc `npx eslint scripts/backfill-deep-normalization.mjs` reports 9 errors: `process`/`console` `no-undef` and unused `STMT_ROW_KNOWN_KEYS`). | Keep as a manual D1 backfill tool (needs security fix), or delete/archive. |
| 4 | `src/utils/debugLogger.js` | 573 bytes | 2026-09-30 | Pure backward-compatibility re-export bridge to `./logger.js` (no logic). Four importers still use it: `src/components/SpreadsheetImporter.jsx:25`, `src/utils/importer.js:9`, `src/utils/spreadsheet.js:4`, `src/utils/spreadsheetParser.js:2`. Other modules import `./logger.js` directly. | Consolidate those 4 imports onto `src/utils/logger.js` and delete the bridge, or keep as compatibility shim. |

### 3.2 Duplicate Assets and Duplicate Content

Full-repo SHA-256 scan over all 279 files found exactly one byte-identical duplicate pair:

| # | Files | Size | Last modified | SHA-256 | Usage evidence | Decision needed |
|---|---|---:|---|---|---|---|
| 1 | `functions/utils/errorCodes.js` and `src/utils/errorCodes.js` | 844 bytes each | 2026-11-08 | `d58b0c111ce034e1837a8ecc15a63996fb37b061c9f7ab8cc9ca11d3756ea19f` | Both active: `src/utils/api.js` imports `src/utils/errorCodes.js`; `functions/utils/auth.js` and `functions/utils/rateLimit.js` import `functions/utils/errorCodes.js`. | Deduplicate into one shared module, or keep the client/edge copies deliberately separated. |

Near-duplicate / overlapping artifacts (not byte-identical, both currently used):

| # | Files | Size | Last modified | Evidence | Decision needed |
|---|---|---:|---|---|---|
| 2 | `schema.sql` (tracked) vs `finance-schema.sql` (untracked, ignored) | 20,227 bytes vs 18,343 bytes | 2026-12-22 vs 2026-12-24 | `schema.sql` defines 33 `CREATE TABLE` statements (24 finance tables plus legacy `_bak_households`, `_bak_household_members`, `_bak_people`, `_bak_bill_splits`, `accounts`, `bills`, `line_items`, `loans`, `household_settings`). `finance-schema.sql` defines 24 `CREATE TABLE` statements. `schema.sql` is read by 25 test files and `tests/helpers/mockD1.js:8`. `finance-schema.sql` is read by `package.json:21-22` (`db:migrate`, `db:migrate:local`) and documented in `docs/02_arch.md:102`, `docs/03_features.md:157`, `docs/04_state.md:244`. | Neither is safe to delete. Decide which is canonical and whether to sync them. |
| 3 | `src/utils/formatters.js` vs `functions/utils/guard.js` | 8,514 vs 4,323 bytes | 2026-12-23 | Both implement `round2`/`parseMoney` with the same `Number.EPSILON` and `-0` guard; `guard.js` adds `isValidMoney`, `safeAdd`, `safeSub`, `safeMul`, `safeDiv`, `validateNonNegativeMoney`. | Decide whether edge math should reuse `src/utils/formatters.js` or stay separate. |
| 4 | `src/components/SettingsModal.jsx` vs `src/components/SettingsView.jsx` | 12,868 vs 9,949 bytes | 2026-12-23 | Both import and render the same 5 settings panels (`AccountsPeoplePanel`, `BillsSplitsPanel`, `DashboardSettingsPanel`, `SecuritySettingsPanel`, `DebugConsolePanel`); `SettingsModal` renders when `isSettingsOpen` (`src/App.jsx:286`), `SettingsView` renders on the settings route (`src/App.jsx:257`). `DataSyncPanel` is separate and imported only by `BackupSyncView.jsx:4`. | Keep both (active), or plan a shared component to remove duplicated markup. |
| 5 | `docs/03_features.md` vs `docs/04_state.md` | 107,426 vs 113,419 bytes | 2026-12-30 | Both are protected canonical docs and both repeat FIX-08 through FIX-31 invariants, test counts, deploy version IDs, and verification logs. 72 lines in `03_features.md` and 51 lines in `04_state.md` exceed 500 characters. | Compaction only (see section 5); never delete. |

Asset check details:

- `src/assets/header-logo-dark.png` (355,600 bytes, SHA-256 `fa029525...`) and `src/assets/header-logo-light.png` (346,500 bytes, SHA-256 `5a741769...`) are distinct and both used: `src/components/AppLayout.jsx:36-37,51`; dark logo also used at `src/components/AuthPage.jsx:21` and `src/components/VerifyEmailGate.jsx:4`.
- `public/favicon.svg` (2,104 bytes), `public/manifest.webmanifest` (445 bytes), and `public/.well-known/security.txt` (157 bytes) are all referenced: `index.html:5-7`, `public/manifest.webmanifest:12`, `src/worker.js:664,1566-1569`. No duplicate or unreferenced public asset.

### 3.3 Old Docs and Audits

All 12 files are tracked by git and none is referenced by any test or script (repo-wide search in `tests/` for these filenames returned zero matches). Status strings are stale: several say `PENDING REVIEW` or `PLANNED` although the corresponding features are documented as deployed in `docs/04_state.md`. Recommendation: archive into `docs/archive/` (protected location) or keep as history; do not delete without owner approval.

| # | Path | Size | Last modified | Status / note |
|---|---|---:|---|---|
| 1 | `docs/FINANCE_OS_AUDIT_AND_ACTION_PLAN.md` | 19,951 bytes | 2026-10-19 | Audit plan against old `personal-budget-db`; verdict "CONDITIONAL PASS / PRODUCTION BLOCKERS IDENTIFIED" |
| 2 | `docs/NOVEMBER_AUTOLOAD_INVESTIGATION_AND_PLAN.md` | 10,089 bytes | 2026-11-19 | Investigation plan; status "Investigation Complete - Plan Awaiting User Review" |
| 3 | `docs/PLAN_account_separation_and_management.md` | 7,522 bytes | 2026-11-07 | Plan; written when apps shared `personal-budget-db` |
| 4 | `docs/PLAN_budget_shortfall_audit.md` | 15,218 bytes | 2026-10-12 | Status "Approved & Implemented" |
| 5 | `docs/PLAN_FINANCE_OS_COMPREHENSIVE_AUDIT_2026.md` | 27,702 bytes | 2026-11-13 | Audit plan; references pre-cleanup file counts (13 migrations, 2 scripts, 16 docs) that no longer match the tree |
| 6 | `docs/PLAN_shared_ledger_collaboration.md` | 19,553 bytes | 2026-11-07 | Status "PENDING REVIEW"; shared ledger tables are in `schema.sql`/`finance-schema.sql` and `functions/api/finance/ledger-shares.js` |
| 7 | `docs/PLAN_sync_conflict_and_backup_classification.md` | 11,641 bytes | 2026-11-02 | Status "PLANNED"; FIX-29 documented in `docs/04_state.md:49` |
| 8 | `docs/TEST_SUITE_IMPLEMENTATION_PLAN.md` | 20,231 bytes | 2026-10-19 | Test suite plan; still points at `tests/helpers/mockWorkerContext.js` |
| 9 | `docs/TRANSACTIONS_GRID_INTERACTION_PLAN.md` | 27,608 bytes | 2026-10-20 | Grid interaction plan; superseded by later FIX-GRID / FIX-PERF entries in `docs/04_state.md` |
| 10 | `docs/plan-dedicated-finance-d1.md` | 33,566 bytes | 2026-11-08 | Dedicated D1 plan; completed (`finance-os-db` is live in `wrangler.jsonc:50-54`) |
| 11 | `docs/incident/DIAGNOSIS-2.md` | 13,939 bytes | 2026-10-12 | Historical incident diagnosis; `docs/adr/0002-logout-storage-defaults.md` states its EV-01 default-`true` claim is stale/superseded |
| 12 | `docs/incident/plan_ledger_import_audit.md` | 19,786 bytes | 2026-10-12 | Status "DRAFT (Awaiting User Review)"; references old `schema.sql` tables |

### 3.4 `docs/_plans/*`

All 3 files are tracked by git. The repo root `.gitignore` contains `docs/_plans/`, but that pattern is relative to the repo root and only ignores `e:/TechTrekGT/docs/_plans/`; `finance/docs/_plans/` is not ignored (`git check-ignore -v finance/docs/_plans/finance-full-file-audit.md` exits 1). Each plan appears implemented in code and/or deployed, but the Status line was never updated.

| # | Path | Size | Last modified | Status line / evidence |
|---|---|---:|---|---|
| 1 | `docs/_plans/fix-mortgage-ledger-population.md` | 22,797 bytes | 2026-12-14 | Status "Proposed (Awaiting User Approval)"; `tests/fix-mortgage-ledger-population.test.js` exists and is run by `npm test` (`tests/fix-*.test.js`) |
| 2 | `docs/_plans/interest-calculation-timing.md` | 35,117 bytes | 2026-12-30 | Status "Plan-first (read-only diagnosis complete)"; V13 interest implementation documented as deployed in `docs/04_state.md:484-487` |
| 3 | `docs/_plans/remembered-login.md` | 20,529 bytes | 2026-12-30 | Status "Draft for review"; trusted-device login shipped per `docs/04_state.md:145` and ADR-0002 |

Decision needed: keep as historical plans, fold unique content into `03_features.md`/`04_state.md` and archive, or delete. Note: because `finance/docs/_plans/` is not ignored, this audit file appears as an untracked file (`?? finance/docs/_plans/finance-full-file-audit.md`).

### 3.5 Lint and Test Bloat / Cleanup Candidates

Test suite shape (static, 98 `.test.js` files plus 1 non-test scratch file):

| Runner | Count | Coverage |
|---|---:|---|
| `npm test` (`node --test`, `package.json:15`) | 79 | `tests/crit-*.test.js`, `tests/phase2-*.test.js`, explicit `security-hardening`, `calculation-engine`, `auth-offline-rejection`, `user-scoping`, `restore-round-trip`, `effective-dueday`, `tier-b-characterization`, `tier-c-fixes`, `tests/med-*.test.js`, `tests/low-*.test.js`, `tests/audit-*.test.js`, `tests/admin-*.test.js`, `tests/fix-*.test.js`, `encrypted-export`, `muse-api-*`, `trusted-device-*` |
| `npm run test:unit` (`vitest run`, `vitest.config.js:7`) | 17 | `tests/unit-*.test.js` (7) and `tests/edge-*.test.js` (10) |
| `npm run test:e2e` (`node --test tests/live-e2e.test.js`) | 1 | `tests/live-e2e.test.js` |
| Unwired | 1 | `tests/finance-interest-other-formatter.test.js` |
| Playwright (`npm run test:playwright`) | 4 specs + 2 fixtures | `e2e/importer-lifecycle.spec.js`, `e2e/network-resilience.spec.js`, `e2e/session-security.spec.js`, `e2e/ui-reachability.spec.js`; fixtures `e2e/fixtures/auth.fixture.js`, `e2e/fixtures/test-budgets.js` |

| # | Candidate | Path | Size | Last modified | Evidence | Decision needed |
|---|---|---:|---|---|---|---|
| 1 | Unwired test | `tests/finance-interest-other-formatter.test.js` | 23,376 bytes | 2026-12-30 | Script expansion showed it is matched by no `package.json` script and not by `vitest.config.js` include. It is a full `node:test` suite importing `src/utils/ledgerEngine.js`, `src/utils/formatters.js`, `src/utils/spreadsheet.js`, `src/migrations/budgetMigrations.js`, `src/utils/interestClassifier.js`. `docs/04_state.md:487` says it was updated for V13 but it silently never runs in `npm test`. | Wire into `npm test`, convert to Vitest, or archive. |
| 2 | Unused test helper | `tests/helpers/mockWorkerContext.js` | 1,300 bytes | 2026-10-19 | Exports `createMockWorkerContext`; zero imports across `tests/`, `e2e/`, `src/`, `functions/`, `scripts/`. Only mention is `docs/TEST_SUITE_IMPLEMENTATION_PLAN.md`. | Delete or keep for future mock tests. |
| 3 | Duplicate test coverage | `tests/unit-phase3-phase4-remediation.test.js:20` and `tests/unit-user-scoping.test.js:34` | 5,466 and 2,284 bytes | 2026-11-13 | Both contain an `it('falls back to legacy key when no user id is provided', ...)` test (identical title, duplicate coverage). | Consolidate or keep both if assertions differ. |
| 4 | Overlapping financial-math tests | `tests/audit-003-calculation-engine-safety.test.js` | 10,249 bytes | 2026-10-03 | Overlaps `tests/calculation-engine.test.js` and `tests/unit-financial-precision.test.js`; it is the only importer of `functions/utils/guard.js:29-38`. | Decide together with `guard.js` (section 3.1 item 1). |
| 5 | Scratch file | `tests/fix_fixture.py` | 532 bytes | 2026-09-30 | See Group 1. | Delete (recommended). |
| 6 | Source-string assertion tests | 11 files | see list | mixed | Tests that read `src/` text via `readFileSync` rather than executing behavior: `crit-002-httponly-cookies.test.js`, `edge-csp-and-wellknown.test.js`, `fix-05-desc-preservation.test.js`, `fix-14-no-magic-number-bill-rewrites.test.js`, `fix-gym-schedule-and-interest.test.js`, `fix-hold-reverification.test.js`, `fix-locked-unpaid-bill-and-credit-drag.test.js`, `fix-v12-persistence-and-parity.test.js`, `phase2-turnstile-verification.test.js`, `trusted-device-ui.test.js`, `unit-residual-hold-fixes.test.js`. | Keep (they guard invariants), but note they are brittle to refactors. |

Lint backlog (read-only `eslint` runs):

- `npm run lint` (`npx eslint src`) exits `0` with `0` errors and `224` warnings across `49` files:
  - `no-unused-vars`: 202
  - `react-hooks/exhaustive-deps`: 22
  - Highest-warning files: `src/components/LedgerView.jsx` (31: 24 unused vars, 7 deps), `src/components/SpreadsheetImporter.jsx` (20), `src/components/DashboardView.jsx` (18: 15 unused vars, 3 deps), `src/context/LedgerDataContext.jsx` (17: 12 unused vars, 5 deps), `src/components/settings/AccountsPeoplePanel.jsx` (9), `src/components/DebugPayloadInspector.jsx` (9), `src/utils/spreadsheet.js` (9), `src/components/AppLayout.jsx` (8), `src/context/AuthContext.jsx` (6), `src/context/BudgetMetadataContext.jsx` (6), `src/utils/importer.js` (6), `src/components/LandingPage.jsx` (6), `src/components/AmortizationView.jsx` (5), `src/components/settings/BillsSplitsPanel.jsx` (5), `src/utils/logger.js` (5), `src/components/AuthPage.jsx` (4), `src/components/InviteClaim.jsx` (4), `src/components/ShareLedgerModal.jsx` (4), `src/components/settings/DataSyncPanel.jsx` (4), `src/components/settings/datasync/CloudSyncSubPanel.jsx` (4), `src/components/settings/datasync/StorageResetSubPanel.jsx` (4), plus 1-3 warnings in 28 other files.
- `npx eslint src --quiet` exits `0` (no errors to gate on).
- `npx eslint functions scripts tests e2e` exits `1` with `37` errors and `80` warnings across `52` files. This is not part of `npm run lint`, so it is currently ungated:
  - `e2e/*.spec.js`: 16 errors: 13 `no-undef` (`Buffer`, `localStorage`, `sessionStorage`, `window`, `CustomEvent`, `fetch`), 1 `no-useless-assignment`, 2 `no-unused-vars`. Root cause: `eslint.config.js:38` does not include `e2e/**`, so browser/Node globals are not declared.
  - `scripts/backfill-deep-normalization.mjs`: 9 errors: 8 `no-undef` (`process`, `console`), 1 `no-unused-vars`. Root cause: `eslint.config.js:38` matches `scripts/**/*.js`, not `.mjs`.
  - `functions/`: 10 errors: `no-useless-assignment` x6 (`api/finance/ledger-shares.js:134,298,404`, `api/muse/audit.js:96`, `api/muse/auth.js:43`, `utils/auth.js:813`) and `no-useless-escape` x4 (`utils/auth.js:1061,1108`), plus warnings.
  - `tests/unit-residual-hold-fixes.test.js`: `no-useless-assignment` x2 (lines 82, 121).
- `package.json:15` `test` script is a single long explicit list (79 test files), which is why a new test file can be missed (see candidate 1). Consider pattern-based inclusion (with an explicit exclusion for `live-e2e.test.js`) as a separate refactor.

## 4. Group 3 - Keep (Active or Protected) and Untracked Migrations Backup List

### 4.1 Protected and Active Root Files (keep, never delete)

| Path | Category | Evidence |
|---|---|---|
| `package.json` | Protected | Required by task invariants; defines all scripts |
| `package-lock.json` | Protected | Dependency lock |
| `wrangler.jsonc` | Protected | Worker entry `src/worker.js`, D1 binding `DB` (`finance-os-db`), Durable Object `RATE_LIMITER` |
| `vite.config.js`, `vitest.config.js`, `playwright.config.js`, `eslint.config.js`, `jsconfig.json`, `tailwind.config.js`, `postcss.config.js` | Protected | Build/test/lint/typecheck configuration |
| `index.html` | Protected | Loads `/src/main.jsx`, `favicon.svg`, `manifest.webmanifest` |
| `.gitignore` | Protected | `src/generated/buildInfo.js`, `!migrations/*.sql` |
| `.dev.vars.example` | Keep | Tracked example; note it is stale versus `wrangler.jsonc:21-28` (missing `TURNSTILE_SECRET_KEY`, `MUSE_API_KEY`, `MUSE_OWNER_USER_ID`; `RESEND_API_KEY` and `MAIL_FROM` are commented) |
| `.dev.vars` | Keep, local only | Untracked, ignored local secrets. Never commit, never print values |
| `.env` | Keep, local only | Untracked, ignored local config. Never commit, never print values |
| `finance-schema.sql` | Protected (keep) | Untracked and ignored by root `.gitignore` (`*.sql`) but required by `package.json:21-22` (`db:migrate`, `db:migrate:local`); 24 tables |
| `schema.sql` | Keep | Tracked; read by 25 test files and `tests/helpers/mockD1.js:8`; 33 tables |
| `src/generated/buildInfo.js` | Keep (generated) | Ignored by `finance/.gitignore:1`; produced by `scripts/generate-build-info.js` |

### 4.2 Active Source Directories (all keep)

- `src/` (75 files): all active/reachable from `src/main.jsx` and `src/worker.js` except `src/components/NoYearCalendarPicker.jsx` (Group 2, item 3.1.2).
  - `src/App.jsx` lazy-loads: `SettingsModal`, `SettingsView`, `DashboardView`, `MainBudgetView`, `LedgerView`, `AmortizationView`, `AuthPage`, `AuthModal`, `AdminView`, `BackupSyncView`, `InviteClaim`, `ShareLedgerModal`, `VerifyEmailGate` (`src/App.jsx:32-44`).
  - `src/context/`: `AuthContext.jsx`, `BudgetContext.jsx`, `BudgetMetadataContext.jsx`, `LedgerDataContext.jsx` all imported.
  - `src/migrations/budgetMigrations.js`, `src/RateLimiter.js`, `src/initialData.js`, `src/demoPresetData.js`, `src/index.css`, `src/workers/spreadsheet.worker.js` all referenced.
  - `src/utils/`: 25 files, all imported (including `businessDays.js`, `columnTooltipUtils.js`, `debugLogger.js`, `deltaQueue.js`, `encryptedBackup.js`, `interestClassifier.js`, `interestEngine.js`, `interestTooltipController.js`, `ledgerEngine.js`, `ledgerRows.js`, `networkError.js`, `restoreValidation.js`, `spreadsheetWorkerClient.js`, `syncStatus.js`).
- `functions/` (34 files): all active/reachable from `src/worker.js` (routes and imports) except `functions/utils/guard.js` (Group 2, item 3.1.1).
  - `functions/api/auth/` 15 endpoints, `functions/api/admin/` 6 endpoints, `functions/api/finance/ledger-shares.js`, `functions/api/muse/` 4 files.
  - `functions/utils/`: `auth.js`, `deleteAccount.js`, `errorCodes.js`, `inviteEmail.js`, `ledgerAccess.js`, `rateLimit.js`, `structuredBudgetStore.js` active; `guard.js` test-only.
- `public/` (3 files): `favicon.svg`, `manifest.webmanifest`, `.well-known/security.txt`, all referenced.
- `src/assets/` (2 files): `header-logo-dark.png`, `header-logo-light.png`, both referenced and SHA-256 distinct.
- `e2e/` (6 files): 4 Playwright specs + 2 fixtures, all used.
- `tests/` (104 files): 98 `.test.js` files plus `fix_fixture.py`, `fixtures/incident-household.json` (used by 7 tests: `fix-02`, `fix-05`, `fix-07`, `fix-08`, `fix-09`, `fix-10`, `tier-b-characterization`), and `helpers/mockD1.js` (15 importers), `helpers/mockKV.js` (11 importers), `helpers/hostilePayloads.js` (1 importer), `helpers/mockWorkerContext.js` (0 importers, Group 2).
- `docs/` canonical/protected: `01_identity.md`, `02_arch.md`, `03_features.md`, `04_state.md`, `adr/0001-encrypted-backup-format.md`, `adr/0002-logout-storage-defaults.md`, `agent-failures.md`. Keep.
- This audit file: `docs/_plans/finance-full-file-audit.md` (new untracked file, not ignored; `git status -s` shows `?? docs/_plans/finance-full-file-audit.md`).

### 4.3 Migrations Inventory and Untracked Backup List

All migrations are tracked. `git ls-files migrations` lists 15 files; `git status --porcelain --ignored -- migrations` returned empty. There are zero untracked migration files.

| Migration | Size | Last modified |
|---|---:|---|
| `migrations/0001_add_user_status.sql` | 92 bytes | 2026-09-24 |
| `migrations/0002_security_hardening.sql` | 2,672 bytes | 2026-11-08 |
| `migrations/0003_backup_versioning.sql` | 934 bytes | 2026-09-25 |
| `migrations/0004_drop_households.sql` | 493 bytes | 2026-09-25 |
| `migrations/0005_backfill_user_created_at.sql` | 258 bytes | 2026-09-25 |
| `migrations/0006_email_verification.sql` | 1,040 bytes | 2026-09-25 |
| `migrations/0007_backup_data_byte_length.sql` | 450 bytes | 2026-09-25 |
| `migrations/0008_add_is_admin.sql` | 179 bytes | 2026-09-27 |
| `migrations/0009_add_amazon_api_token_hash.sql` | 202 bytes | 2026-09-27 |
| `migrations/0010_add_force_password_reset.sql` | 216 bytes | 2026-09-27 |
| `migrations/0011_add_email_verified_at.sql` | 203 bytes | 2026-09-27 |
| `migrations/0012_deep_relational_normalization.sql` | 5,960 bytes | 2026-11-08 |
| `migrations/0013_delta_sync_constraints.sql` | 430 bytes | 2026-11-09 |
| `migrations/0014_finance_muse_api.sql` | 1,423 bytes | 2026-12-22 |
| `migrations/0016_admin_audit.sql` | 1,645 bytes | 2026-12-30 |

Notes:

- Numbering gap: there is no `migrations/0015_*.sql` in Finance OS history (only `outpost/migrations/0015_pristine_default_condition_backfill.sql` exists in the repo). `finance/.gitignore` has `!migrations/*.sql` so new migrations are trackable, but `finance-schema.sql` itself remains ignored by the root `.gitignore` `*.sql` rule.
- Untracked migrations requiring `git add -f` backup: NONE.
- Untracked non-migration local files (4): `.dev.vars`, `.env`, `finance-schema.sql`, `src/generated/buildInfo.js`.
  - Recommended backup for untracked but required files: `git add -f finance-schema.sql` if the owner wants the live schema under version control (currently only exists on disk and is ignored). Never commit `.dev.vars` or `.env`; `buildInfo.js` is regenerated.

## 5. docs/01_identity.md - docs/04_state.md Line Counts and Compaction Readiness

Line counts measured with newline count (wc -l style) and byte size:

| Doc | Lines | Bytes | Notes | Compaction readiness |
|---|---:|---:|---|---|
| `docs/01_identity.md` | 107 | 6,166 | Product identity, palette, tokens | Compact, no action |
| `docs/02_arch.md` | 118 | 11,974 | Stack, routing, Worker, API, D1, build | Compact, no action |
| `docs/03_features.md` | 338 | 107,426 | 8 sections, 72 lines over 500 chars, append-only FIX/release log | Long; compaction recommended (owner-approved rewrite/summary), zero deletion in this pass |
| `docs/04_state.md` | 490 | 113,419 | 13 sections, 51 lines over 500 chars, duplicate invariant listings and repeated test/deploy verification lines | Long; compaction recommended (owner-approved rewrite/summary), zero deletion in this pass |

Compaction observations:

- Both large docs carry repeated "Verified with npm test (NNN/NNN ...)" counts and superseded deployment versions (e.g., `04_state.md:383,387,399,407,413,419,426,433,439,445,469,479,483,487`), which is the main source of size.
- `03_features.md` and `04_state.md` repeat the same invariants (FIX-08 through FIX-31 appear in both), so compaction should decide one canonical home per invariant.
- Do not delete or rename any of the four files: they are protected and `tests/fix-15-tests-and-docs-match-reality.test.js` reads `02_arch.md`, `03_features.md`, and `04_state.md` and asserts specific strings (`0.20.3`, `FIX-11` through `FIX-14`, `Fail-Closed Security Headers`, absence of `http://techtrekgt.com` and `^0.18.5`).
- `tests/fix-p2-math-spillover-and-backlog.test.js:247-249` asserts that `docs/03_features_4.md` and `docs/04_state_4.md` do not exist; those were already removed historically.

## 6. Risks and Constraints

1. Standard string checks must precede deletion of any Group 2 item: 11 test files read source files through `readFileSync` and assert on exact strings; deleting or refactoring a source file without updating those tests can fail `npm test` even when the module is dead in production.
2. Deleting `functions/utils/guard.js` breaks `tests/audit-003-calculation-engine-safety.test.js` (the only importer) unless the test is repointed.
3. `finance-schema.sql` is untracked and ignored by the repo root `.gitignore` (`*.sql`), yet it is the target of `npm run db:migrate` and `npm run db:migrate:local`. A clean checkout or `git clean -fdx` would lose it. It must never be deleted, and an explicit `git add -f` backup decision is recommended.
4. `schema.sql` is tracked and read by 25 test files plus `tests/helpers/mockD1.js`; it is not dead even though `finance-schema.sql` is the documented live schema. Their table sets differ (33 vs 24 `CREATE TABLE` statements).
5. The repo root `.gitignore` line `docs/_plans/` applies only to `e:/TechTrekGT/docs/_plans/`, not `finance/docs/_plans/`; this audit file therefore appears as an untracked file in `git status` and can be staged normally.
6. `npm test`, `npm run test:unit`, and `npm run dev` execute `node scripts/generate-build-info.js`, which writes `src/generated/buildInfo.js`. No tests were run in this pass to preserve the strictly read-only constraint; test pass counts are static classifications, not fresh test runs.
7. The `eslint` errors outside `src` are mostly configuration gaps (missing `e2e/**` block and `.mjs` glob), not confirmed runtime defects; fixing them requires a separate config change.
8. No D1 commands, migrations, deployments, commits, or pushes were run in this pass.

## 7. Recommended Order of Owner Decisions

1. Approve Group 1 deletion: `tests/fix_fixture.py`.
2. Decide on dead code items in 3.1 (`NoYearCalendarPicker.jsx`, `guard.js`, `backfill-deep-normalization.mjs`, `debugLogger.js`).
3. Decide on duplicate `errorCodes.js` and `schema.sql`/`finance-schema.sql` canonicalization.
4. Decide whether to wire `tests/finance-interest-other-formatter.test.js` into a runner or archive it.
5. Decide whether to archive the 12 old docs and the 3 `docs/_plans/*` files after folding unique content into the canonical docs.
6. Approve doc compaction for `docs/03_features.md` and `docs/04_state.md`.
7. Approve `git add -f finance-schema.sql` backup if the live schema should be version-controlled.

Plan created. Waiting for user review.
