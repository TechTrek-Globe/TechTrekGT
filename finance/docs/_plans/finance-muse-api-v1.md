# Finance OS MUSE API v1 - Implementation Plan (Phase 1: Research & Plan ONLY)

- Status: PLAN ONLY (no source code modified)
- App: TechTrekGT Finance OS (`e:/TechTrekGT/finance`)
- Contract reference: TechTrekGT Outpost Tracker (`e:/TechTrekGT/outpost`) - STRICT READ-ONLY
- Base path: `https://techtrekgt.com/finance/api`
- Schema version reported: `"V11"` (`CURRENT_BUDGET_SCHEMA_VERSION = 11`)

## 1. Objective

Design a machine-to-machine JSON API under `/finance/api` that mirrors Outpost's MUSE API
auth/guard/rate-limit/audit conventions and guarantees 100% cent-exact parity with the Finance OS
UI ledger math by reusing the existing pure calculation engine (`ledgerEngine.js`) and Schema V11
Interest-vs-Other classification.

This document is the implementation contract. No source, schema, or migration edits are made until
the owner approves this plan.

## 2. Outpost MUSE Pattern (read-only reference scan)

Authoritative modules inspected (Outpost, read-only):

- `outpost/src/worker.js` lines 572-673: `validateMuseApiKey`, `resolveMuseUser`
- `outpost/src/worker.js` lines 780-860: central route dispatch + `auth: 'session'` MUSE precedence
- `outpost/functions/utils/guard.js`: `setMuseAuthPayload` / `isMuseAuthRequest` WeakMap bridge
- `outpost/functions/utils/rateLimit.js`: Durable Object atomic rate limit with KV fallback
- `outpost/functions/utils/syncAudit.js`: append-only audit, `buildAuditStatement`, `findIdempotentAudit`, `resolveActor`, `extractIdempotencyKey`
- `outpost/docs/04_state.md` MUSE environment bindings section (lines 396-415)

Conventions to mirror exactly:

1. **Credential surface**: `X-Muse-Api-Key` header OR `Authorization: Bearer <MUSE_API_KEY>`.
2. **Owner-scoping**: `MUSE_API_KEY` + `MUSE_OWNER_USER_ID` secrets; a valid key resolves to exactly
   one owner user record in D1 (`SELECT id, email, status FROM users WHERE id = ?` bound to
   `MUSE_OWNER_USER_ID`). Not-found -> 403; `Suspended` -> 403; missing DB binding -> 500.
3. **Constant-time compare**: Finance already has `constantTimeStringEqual` in
   `functions/utils/auth.js` (SHA-256 hashes both sides before byte compare). Use that.
4. **Single-credential invariant**: reject Cookie `auth_token` + `X-Muse-Api-Key` (or Bearer) with
   HTTP 400. Message: "Multiple credentials provided. Provide either a session cookie or a Muse API
   key, not both."
5. **No cookie purge on key auth**: 401/403/500 on key-authenticated requests do NOT emit
   `Set-Cookie: auth_token=; Max-Age=0`. (Key auth has no cookie to purge.)
6. **Actor resolution from auth only**: `isMuseAuthRequest(request)` WeakMap -> audit `actor: 'muse_api'`
   (never read actor from request body).
7. **Audit**: append-only table; write intent/outcome rows or a single `single` phase row atomically
   inside `env.DB.batch([...])`; `idempotency_key` + `payload_hash` columns drive replay/mismatch
   detection (`same key + same payload` -> replay original response; `same key + different payload` -> 409).
8. **Rate limiting**: separate read vs write keys, Durable Object (`RATE_LIMITER` in Finance) atomic
   path with fail-closed behavior. No exemption for Muse requests.
9. **Error shape**: `{ "error": "<message>" }` plus structured `code`/`details` where applicable.
   `ok(data)` / `err(message, status)` helpers already exist in Finance's `functions/utils/guard.js`.

Key divergence (Finance-specific): Outpost stores `sync_audit` with eBay-oriented columns. Finance
needs a finance-oriented audit table but reuses the same idempotency lookup pattern.

## 3. Finance OS current-state map

### 3.1 Worker entry (`src/worker.js`, ~1313 lines)

- Flat `ROUTES` object keyed by `"METHOD /api/path"`. No general dynamic-param matcher. Dynamic paths
  are handled by two ad-hoc regex branches (`POST /api/admin/user/:id/status` and the
  `/api/ledgers|/api/finance/ledgers|/api/invites|/api/finance/invites` prefix branch).
- Path normalization: `/finance/api/*` is stripped to `/api/*` (lines 1247-1251), so `/finance/api/health`
  dispatches as `GET /api/health`.
- Security headers: `addSecurityHeaders` sets `Access-Control-Allow-Methods: GET, POST, OPTIONS` and
  `Access-Control-Allow-Headers: Content-Type, Authorization, X-CSRF-Token, X-Sync-Passcode`.
- Existing sync handlers (`handleSyncBackup`, `handleSyncDelta`, `handleSyncRestore`,
  `handleSyncVersions`, `handleSyncRestoreVersion`, `handleSyncDeleteVersion`) demonstrate the CAS
  `user_backups.updated_at_ms` model and `env.DB.batch()` atomic persistence.

### 3.2 Structured store (`functions/utils/structuredBudgetStore.js`)

- `ensureStructuredFinanceTables(db)`: isolate-scoped `WeakSet` guard, `CREATE TABLE IF NOT EXISTS` only.
- `buildStructuredWriteStatements(db, ledgerId, payload, dataByteLength, nowMs)`: full ledger-scoped
  `DELETE FROM finance_<table> WHERE ledger_id = ?` + parameterized `INSERT` for all normalized tables.
- `readStructuredBudget(db, ledgerId, fallbackJsonStr)`: reconstructs the canonical budget object from
  structured tables, falling back to the JSON blob if structured rows are absent.
- `parseMatrixCompositeKey(rawKey)`: matrix key parser (falls back to `default`/`0000-00`/`0` for
  underscore-delimited client keys; full identity lives in `field_key`).

### 3.3 Data model columns (from `schema.sql` + `structuredBudgetStore.js` DDL)

- `finance_accounts`: `ledger_id, id, name, type, save_extra_monthly, enable_extra_savings, color,
  notes, starting_balance, extra_starting_balance, balance_as_of_date, start_date, ledger_mode,
  is_archived, sort_order, extra_json`.
  - NOTE: no native `institution` or `account_number`/`last4` column. These, if present, live in
    `extra_json` (unknown/custom keys preserved losslessly). API must return `null`/omit when absent,
    never invent. Redact any account number to last 4.
- `finance_transactions`: `ledger_id, id, account_id, date, description, amount, type, category,
  status, matched_bill_id, person_id, is_other, notes, sort_order, extra_json`.
  - NOTE: no `updated_at` column exists. Optimistic concurrency must be added (migration 0014) or use
    the ledger CAS `user_backups.updated_at_ms` as the concurrency token. Plan adds the column.
- `finance_line_items`: has `updated_at INTEGER`.
- `finance_loans`: `principal, annual_interest_rate, term_months, monthly_payment, extra_payment,
  start_date, interest_compounding, payment_frequency, payment_type, ...` (amortization inputs).
- `finance_daily_matrix`: `ledger_id, account_id, month_key, day_num, field_key, num_value, str_value`
  with unique index `idx_finance_daily_matrix_ledger_field (ledger_id, field_key)`.
- `finance_account_statement_rows`: `ledger_id, account_id, date_key, reg_beg, extra_beg, total_beg,
  reg_end, extra_end, total_end, bank_balance, extra_json` (bank statement comparison rows).

### 3.4 Math engine (`src/utils/ledgerEngine.js`, 422 lines)

- Pure ESM. Imports only `./paydayUtils.js` and `./formatters.js` (both pure, no xlsx/DOM).
- `calculateRunningBalanceAsOf({ targetAccountId, targetDate, metadataState, dailyMatrix,
  transactions, lineItems, detailed, todayStr, maxDays })` returns exact reg/extra/total beg/end.
- `computeEffectiveLockBoundary(...)` - single source of truth for `isImportMode` / `effectiveLockEnd`.
- `allocateEarnerCredit(...)` - exact earner reg/extra split with conservation invariant.
- Verdict: CAN be imported directly into the Worker. This is the parity anchor.

### 3.5 Schema V11 classification (`src/migrations/budgetMigrations.js`)

- `CURRENT_BUDGET_SCHEMA_VERSION = 11` (line 11).
- `migratePureInterestEntries(budget)` (line 1160): pure function; strictly matches trimmed,
  case-insensitive `other_desc` equal to `"interest"`, `"interest credit"`, or `"interest earned"`
  (full-string only, never `|`-merged or extended); parses via `parseMoney` + `round2`; merges into
  `${prefix}_interest_amount`; deletes migrated `other_amount`/`other_desc`; routes Interest to Reg.
- Verdict: the FUNCTION is pure, but the MODULE top-level imports `../utils/spreadsheet.js` ->
  `./importer.js` -> `import * as XLSX from 'xlsx'`. Importing `budgetMigrations.js` into the Worker
  statically bundles SheetJS. This must NOT be imported wholesale into the Worker.

## 4. Key verification findings

| Question | Finding |
|---|---|
| Import `ledgerEngine.js` into Worker? | YES. Pure ESM (paydayUtils + formatters). Cent-exact anchor. |
| Import V11 `migratePureInterestEntries` into Worker? | NO directly. Pulls xlsx via spreadsheet.js/importer.js/spreadsheetParser.js. Extract classification to a shared dependency-free module. |
| `principal_cents` / `escrow_cents` columns exist? | NO native columns. Only for loan/mortgage-linked accounts via `extra_json` / bill splits. Return only when present, else omit. |
| Account `institution` / `account_number`? | NO native columns. Derive from `extra_json` if present; redact number to last 4; omit/null otherwise. |
| Transaction optimistic-concurrency token? | No `updated_at` on `finance_transactions`. Add `updated_at_ms` via migration 0014 (or reuse ledger `updated_at_ms`). Plan adds the column. |
| CAS integration point? | `user_backups.updated_at_ms` is the ledger version. API writes must advance it atomically. |
| CORS gap? | `Allow-Methods` lacks PATCH; `Allow-Headers` lacks `X-Muse-Api-Key` and `Idempotency-Key`. Must add. |

## 5. Proposed architecture

### 5.1 New files (all under `finance/`)

- `functions/api/muse/router.js` - dynamic route matcher (`compileRoute`/`matchRoute` mirroring
  Outpost `src/worker.js` lines 430-570) scoped to MUSE paths. No shadowing of existing `ROUTES`.
- `functions/api/muse/auth.js` - `validateMuseApiKey(request, env)`, `resolveMuseUser(env)`,
  `setMuseAuthPayload`, `isMuseAuthRequest`, and `apiKeyFingerprint(key)` (SHA-256, truncated, never
  raw key). Mirrors Outpost exactly.
- `functions/api/muse/ledgerMath.js` - pure reconciliation row builder. Imports `calculateRunningBalanceAsOf`,
  `computeEffectiveLockBoundary`, `allocateEarnerCredit` from `src/utils/ledgerEngine.js` and the
  shared classifier (section 5.3). Produces daily rows + monthly totals + per-row `reg_plus_extra_equals_total_end`
  check + cent differences.
- `functions/api/muse/handlers/*.js` - one module per endpoint family (dashboard, accounts, ledger,
  transactions, bills, loans, reconcile, audit, health, writes).
- `functions/api/muse/audit.js` - append-only `finance_api_audit` writer + `findIdempotentAudit`
  + `resolveActor` + `extractIdempotencyKey` (mirrors Outpost `syncAudit.js`).
- `src/utils/interestClassifier.js` - dependency-free V11 classifier (section 5.3).
- `src/utils/ledgerRows.js` - (recommended) extracted pure per-row breakdown from `LedgerView.jsx`
  `matrixData`, consumed by both UI and `ledgerMath.js`.

### 5.2 Modified files (finance/ only)

- `src/worker.js`: add `X-Muse-Api-Key`, `Idempotency-Key` to `Access-Control-Allow-Headers`; add
  `PATCH` to `Access-Control-Allow-Methods`; register a MUSE dispatch branch before the generic 404
  (`if (apiPath is a MUSE path) response = await museRouter.handle(...)`). Keep existing `ROUTES` untouched.
- `src/migrations/budgetMigrations.js`: refactor `migratePureInterestEntries` to delegate the
  classification rule to `src/utils/interestClassifier.js` (single source of truth, no behavior change).
- `src/components/LedgerView.jsx`: (recommended) consume `src/utils/ledgerRows.js` for `matrixData`
  so UI and API share the exact row builder. Surgical; only if approved as part of this plan.
- `wrangler.jsonc`: no new bindings required (`RATE_LIMITER` DO already bound). Optionally add
  `MUSE_API_KEY`, `MUSE_OWNER_USER_ID`, `MUSE_API_KEY_ID` comments to the secrets comment block.

### 5.3 Math parity strategy (guaranteed cent-exact)

- Import `calculateRunningBalanceAsOf` / `computeEffectiveLockBoundary` / `allocateEarnerCredit`
  directly from `src/utils/ledgerEngine.js` into `ledgerMath.js`.
- Create `src/utils/interestClassifier.js` exposing:
  - `PURE_INTEREST_DESC = new Set(['interest', 'interest credit', 'interest earned'])`
  - `isPureInterestDescription(desc)` (trim + lowercase full-string match, never `|`/extended)
  - `classifyEntry({ other_desc, other_amount, interest_amount })` -> `{ kind: 'interest' | 'other', interest_cents, other_cents }`
    using `parseMoney` + `round2` from `formatters.js`.
- Refactor `migratePureInterestEntries` in `budgetMigrations.js` to call `isPureInterestDescription`
  from the shared module (keeps UI migration and API classification identical, zero drift).
- For per-row columns (interest/other/principal/escrow, `is_locked_historical`, `notes`,
  `reg_plus_extra_equals_total_end`), extract the canonical row builder from `LedgerView.jsx`
  `matrixData` into `src/utils/ledgerRows.js` and consume it from both sides. Fallback (if extraction
  is deferred): reimplement the documented formulas (FIX-08/FIX-09/FIX-16/FIX-18) in `ledgerMath.js`
  using the same `ledgerEngine` primitives, with a parity test asserting UI vs API totals across a
  fixed Mortgage Dec 2026 fixture.

## 6. Endpoint contracts

Common envelope/rules:

- JSON only. All monetary fields are integer cents in `*_cents` fields (optional `*_display` string only
  where a human label is useful). Dates are ISO `yyyy-mm-dd`. Every response includes `schema_version: "V11"`.
- Separate read/write rate limits (section 7).
- `Idempotency-Key` header (or body `idempotency_key`) REQUIRED on all writes. Same key + same payload
  -> replay the original stored response; same key + different payload -> HTTP 409.
- Redact account numbers to last 4 max; never return full account numbers, raw keys, tokens, or cookies.

### 6.1 Read endpoints

- `GET /dashboard` - month summary + account list (id, name, type, institution label if present,
  active = `is_archived === 0`, sort order). No full account numbers.
- `GET /accounts` - list: `id, name, type, institution, active, sort_order, last4` (last4 null when absent).
- `GET /accounts/{id}/ledger?month=yyyy-mm` - daily rows: `date, day, total_beg_cents, reg_beg_cents,
  extra_beg_cents, interest_cents, other_cents, principal_cents (if present), escrow_cents (if present),
  total_end_cents, reg_end_cents, extra_end_cents, is_locked_historical, notes`; plus `monthly_totals`
  for every UI column; per-row `reg_plus_extra_equals_total_end` boolean + `cent_diff`.
- `GET /transactions?account_id=&from=&to=&limit=&cursor=&order=newest_first` - paginated, opaque
  cursor. `GET /transactions/{id}` - single record (no full account numbers).
- `GET /bills?month=yyyy-mm` - bill list + per-bill monthly actuals.
- `GET /loans/{id}/amortization` - amortization schedule computed with deterministic 2-decimal rounding.
- `GET /reconcile?account_id=&month=yyyy-mm` - server-side checks: row math, next-day beg continuity,
  monthly totals vs row sums, locked-row violations; returns pass/fail + cent diffs.
  `redact_balances=true` hides full balances (returns only pass/fail + diffs).
- `GET /audit?limit=&cursor=` - newest-first, opaque cursor.
- `GET /health` - `{ version, schema_version, deployed_version (if available) }`, zero secrets.

### 6.2 Write endpoints (guarded)

- `POST /transactions` - single create. `?dry_run=true` previews with zero writes.
- `PATCH /transactions/{id}` - allowed fields only; optimistic concurrency via `expected_updated_at`
  (or `version`) -> 409 on stale. `?dry_run=true` supported.
- `POST /accounts/{id}/ledger/entries` - single entry create; auto-classifies Interest vs Other per
  V11 rules; `?dry_run=true` returns resulting row, next-day Reg Beg / Extra Beg impact, and monthly
  total impact.
- `PATCH /ledger/entries/{id}` - reclassify or adjust amount. Reject locked historical rows with
  403/422 unless explicit `unlock` flag + `reason` provided and audited.
- `POST /transactions/{id}/void` - soft-void with reason, audited. No hard DELETE in v1.

### 6.3 Write safety & audit contract

- Validate: owner scope (MUSE owner user id vs ledger `owner_id`), account ownership (`account_id`
  belongs to ledger), date range (ISO, within bounds), integer `*_cents`, column classification
  (V11), locked-row status.
- Return: before/after row snapshot(s), monthly totals before/after, reconciliation result
  (`pass` / `fail` + cent diffs).
- Write audit record: `timestamp, api_key_id (fingerprint, never raw), endpoint, operation,
  record_ids_json, before_json, after_json, reason, idempotency_key, payload_hash, actor, result`.
- Commit path: read-modify-write via full structured snapshot (reuse `buildStructuredWriteStatements`
  + `user_backups` CAS update in `env.DB.batch([...])`), advancing `user_backups.updated_at_ms`
  atomically. Reconciliation failures return HTTP 422 with cent diffs and ZERO writes.

## 7. Auth, rate limits, idempotency

- Auth: `validateMuseApiKey` mirrors Outpost. Missing key/bearer on a MUSE route -> 401 (no cookie purge).
  Cookie + key -> 400. Invalid key -> 401. Owner user missing/suspended -> 403. Unconfigured -> 500.
- Rate limits (Durable Object `RATE_LIMITER`, keyed on `MUSE_OWNER_USER_ID` + key fingerprint):
  - read: `muse:read:<fingerprint>` e.g. 300 req / 60s (tunable).
  - write: `muse:write:<fingerprint>` e.g. 60 req / 60s (tunable).
  - Fail-closed on limiter error in production.
- Idempotency: `finance_api_audit` stores `idempotency_key` + `payload_hash` + `response_json`.
  `findIdempotentAudit` returns `replay` (200 original response), `mismatch` (409), or `none`.

## 8. D1 migration plan (local-first, approval-gated)

New file `finance/migrations/0014_finance_muse_api.sql`:

- `CREATE TABLE IF NOT EXISTS finance_api_audit (...)` - append-only:
  `id, ledger_id, user_id, api_key_id, actor, operation, endpoint, record_ids_json,
  before_json, after_json, reason, idempotency_key, payload_hash, response_json, result,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))`.
  - Indexes: `idx_finance_api_audit_ledger (ledger_id, created_at DESC)`,
    `idx_finance_api_audit_idem (ledger_id, operation, idempotency_key)`.
- `ALTER TABLE finance_transactions ADD COLUMN updated_at_ms INTEGER NOT NULL DEFAULT 0;`
  (optimistic concurrency token for PATCH).

Validation gates (post-approval, implementation turns only):

1. `cd e:/TechTrekGT/finance; npx wrangler d1 execute finance-os-db --local --file=./migrations/0014_finance_muse_api.sql`
2. Verify no errors, index creation, column add.
3. Remote `npx wrangler d1 execute finance-os-db --remote --file=...` requires SEPARATE explicit owner
   approval. Never run remote D1 execute or destructive DDL autonomously.

## 9. Secrets configuration

- `MUSE_API_KEY` - Worker secret (`wrangler secret put MUSE_API_KEY`) in production; `.dev.vars` in
  local dev. Never in repo or chat.
- `MUSE_OWNER_USER_ID` - Worker secret; owner user id that scopes the key to one ledger owner.
- `MUSE_API_KEY_ID` (optional) - stable label for audit `api_key_id`. If absent, derive
  `api_key_id` from a truncated SHA-256 fingerprint of the key (never the raw key).
- `.dev.vars` and `.env` remain gitignored. No secret values are logged, echoed, or returned.

## 10. Acceptance test mapping (10 tests)

| # | Acceptance test | Test file (new) | Assertions |
|---|---|---|---|
| 1 | Auth 401 / 400 / owner-scope | `tests/muse-api-auth.test.js` | missing key 401 (no Set-Cookie purge); cookie+key 400; invalid key 401; foreign/missing owner 403; suspended owner 403 |
| 2 | Mortgage Dec 2026 Dec 21 interest_cents = 3 + Reg Beg continuity | `tests/muse-api-ledger-parity.test.js` | `calculateRunningBalanceAsOf` + `ledgerRows` produce Dec 21 `interest_cents` matching fixture and next-day Reg Beg == prior Reg End |
| 3 | `/reconcile` + `redact_balances=true` | `tests/muse-api-reconcile.test.js` | pass/fail + diffs; redacted response omits full balances |
| 4 | dry-run zero-write proof | `tests/muse-api-write-safety.test.js` | `?dry_run=true` returns before/after but D1 row count unchanged |
| 5 | idempotency replay + 409 conflict | `tests/muse-api-idempotency.test.js` | same key+payload replay; same key+different payload 409 |
| 6 | PATCH Other -> Interest reclassification | `tests/muse-api-reclassify.test.js` | classifier moves `other_amount` -> `interest_amount`, routes to Reg, Total End preserved to the cent |
| 7 | locked historical row rejection + unlock-with-reason audit | `tests/muse-api-locked-rows.test.js` | 403/422 on locked; `unlock`+`reason` succeeds and writes audit |
| 8 | soft-void exclusion from totals | `tests/muse-api-void.test.js` | voided transaction excluded from totals; audit recorded; no hard delete |
| 9 | redaction checks | `tests/muse-api-redaction.test.js` | account numbers <= last 4; no raw key/token in any response |
| 10 | existing Finance UI regression parity | existing `tests/fix-*.test.js`, `tests/finance-interest-other-formatter.test.js` | `npm test` + `npm run test:unit` green; `migratePureInterestEntries` behavior unchanged after classifier refactor |

## 11. File change inventory (strictly finance/)

- NEW: `functions/api/muse/{router,auth,ledgerMath,audit}.js`, `functions/api/muse/handlers/*.js`,
  `src/utils/interestClassifier.js`, `src/utils/ledgerRows.js`, `tests/muse-api-*.test.js`,
  `migrations/0014_finance_muse_api.sql`.
- MODIFY: `src/worker.js` (CORS + MUSE dispatch), `src/migrations/budgetMigrations.js`
  (classifier delegation), `src/components/LedgerView.jsx` (row-builder extraction, recommended).
- DOCS (post-flight): `finance/docs/03_features.md`, `finance/docs/04_state.md`, and root
  `docs/04_state.md` (shared D1 schema note for `finance_api_audit`).

## 12. Verification & post-flight (only after plan approval)

1. Local D1 migration validation (section 8).
2. `npm test` (node --test), `npm run test:unit` (vitest), plus targeted `node --test tests/muse-api-*.test.js`.
3. `cd e:/TechTrekGT/finance; npm run build` (exit 0).
4. `git diff --name-only` -> strictly `finance/` paths only.
5. Update `finance/docs/03_features.md` and `finance/docs/04_state.md` (+ root `docs/04_state.md`).
6. Deploy gate (PowerShell 5.1, owner approval only):
   `cd e:/TechTrekGT/finance; npm run build; if ($LASTEXITCODE -eq 0) { npm run deploy }`
   - Do NOT run remote `wrangler d1 execute --remote` or deploy without separate explicit approval.

## 13. Out of scope (v1)

- backup/restore endpoints, bulk import/export, settings writes, user management, Plaid sync triggers,
  payment initiation, account credential storage, and hard deletes (soft-void only).

## 14. Risks & open questions

- Row-builder extraction from `LedgerView.jsx` is the highest-fidelity parity path but the largest
  diff. Deferring it (fallback reimplementation) trades drift risk. Recommend extraction.
- Full-snapshot read-modify-write per API mutation is heavy vs the FIX-31 delta path, but MUSE writes
  are low-frequency machine actions; acceptable for v1. Granular delta reuse is a future optimization.
- `principal_cents`/`escrow_cents` have no native columns; define their derivation (loan-linked bills
  + `extra_json`) precisely during implementation, return `null`/omit when absent.




