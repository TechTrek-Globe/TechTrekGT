# Finance OS Security Hardening Plan (MUSE Assessment 2026-12-30)

Status: Read-only verification complete. No source, migration, config, or deploy changes made in this pass.
Workspace: e:/TechTrekGT/finance
Verified against: src/worker.js, functions/api/*, functions/utils/*, wrangler.jsonc, migrations/*, src/components/*, src/context/*, src/utils/*, tests/*

Conventions enforced here:
- Zero em dashes. Hyphens and colons only.
- Pure JS (ESM/JSX), React 19, Vite 6, Tailwind 3.4, hand-rolled pushState/popstate router.
- D1 positional .bind() only. Schema changes only as versioned migrations with backup + rollback/forward-fix plan.
- Auth: opaque SSO JWTs ({ userId, exp, tv }, zero PII) in HttpOnly, Secure, SameSite=Strict, Path=/finance cookies.

## 1. Disposition Summary (12 findings)

| ID | Severity | Disposition |
| --- | --- | --- |
| FIN-SEC-01 | High (suspected) | FALSE POSITIVE (with minor hardening note) |
| FIN-SEC-02 | Medium | CONFIRMED (config + code) |
| FIN-SEC-03 | Medium | CONFIRMED |
| FIN-SEC-04 | Medium | CONFIRMED |
| FIN-SEC-05 | Medium (suspected) | CONFIRMED |
| FIN-SEC-06 | Low (suspected) | CONFIRMED (partial) |
| FIN-SEC-07 | Low | CONFIRMED |
| FIN-SEC-08 | Low | CONFIRMED |
| FIN-SEC-09 | Low | CONFIRMED |
| FIN-SEC-10 | Info | CONFIRMED (200 HTML, not file disclosure) |
| FIN-SEC-11 | Info | CONFIRMED (absent) |
| FIN-SEC-12 | Info | CONFIRMED (existing limits present, gaps remain) |

## 2. Code-Verified Findings Detail

### FIN-SEC-01 (High suspected): Settings Security Current Password pre-filled masked

Disposition: FALSE POSITIVE (with a minor hardening note).

Evidence:
- src/components/settings/SecuritySettingsPanel.jsx lines 17-24: profileForm initializes `currentPassword: ''` and `newPassword: ''`. State is empty, not pre-filled.
- src/components/settings/SecuritySettingsPanel.jsx lines 195-211: both inputs use `type="password"` with `value` bound to the (empty) state. The `placeholder="••••••••"` is cosmetic, not a populated value.
- functions/api/auth/me.js lines 29-43: returns `toPublicUser(user)` only. The allowlist (functions/utils/auth.js lines 83-120) returns exactly `id, email, name, isAdmin, emailVerified, pendingEmail, securityQuestion, hasSecurityQuestion`. No password, password_hash, or token_version.
- functions/api/auth/update-profile.js lines 81-92: password change requires `currentPassword` and verifies it via `verifyPassword` before hashing.

Minor hardening note (not a leak): the two password inputs in SecuritySettingsPanel.jsx (lines 195-211) lack `autoComplete="current-password"` / `autoComplete="new-password"` and `name`/`id`, whereas AuthPage.jsx and AuthModal.jsx carry mode-scoped autoComplete. Add explicit autoComplete so browser password managers do not mis-fill.

### FIN-SEC-02 (Medium): Turnstile disabled; fail-closed siteverify + action/hostname binding + D1 lockout backoff

Disposition: CONFIRMED.

Evidence:
- wrangler.jsonc line 25: TURNSTILE_SECRET_KEY is present only inside a comment block (not provisioned). TURNSTILE_SITE_KEY is not referenced in `vars`.
- functions/utils/auth.js lines 1076-1112: `verifyTurnstile` returns `{ success: true, skipped: true }` when `!env?.TURNSTILE_SECRET_KEY` (lines 1079-1081). FAIL-OPEN: bot verification is skipped when the secret is absent.
- functions/utils/auth.js lines 1088-1107: sends only `secret`, `response`, `remoteip`; reduces the siteverify response to `Boolean(data?.success)` (line 1107). No `action` and no `hostname` binding check.
- functions/api/auth/login.js line 23 and register.js line 27 call `verifyTurnstile`; functions/api/auth/turnstile-config.js line 10 reports `enabled` as `Boolean(env?.TURNSTILE_SECRET_KEY && siteKey)`.
- No D1-backed incremental lockout/backoff exists for repeated Turnstile failures (only generic login/register rate limits at login.js lines 12/42, register.js lines 16/43).

### FIN-SEC-03 (Medium): Local finance data persists after logout by default

Disposition: CONFIRMED.

Evidence:
- src/context/LedgerDataContext.jsx lines 240-258: IndexedDB deletion requires `reason === 'logout'` (explicit logout) AND the opt-in flag `tt_remove_data_on_logout === 'true'`. Default is false (line 246 comment, line 247 `return stored === 'true'`). `budget:<userId>` and `budget:<userId>:<ledgerId>` records survive logout.
- src/components/settings/datasync/StorageResetSubPanel.jsx lines 48-52: toggle also defaults to false (opt-in).
- src/utils/indexedDB.js lines 37-43, 114-148: budget records are user-scoped but never removed on logout.
- src/context/LedgerDataContext.jsx lines 260-269: logout removes `tt_budget_cloud_version`, `tt_budget_last_modified`, `tt_budget_last_synced_at`, `tt_signed_in_user_id`, but NOT `cf_pending_sync:<userId>`.
- src/utils/api.js lines 141-153 and 162-208: `cf_pending_sync:<userId>` persists a full plaintext budget JSON in localStorage and is cleared only on sync success/409/4xx, not on logout. A queued offline payload survives logout.

### FIN-SEC-04 (Medium): Plaintext JSON/Excel exports

Disposition: CONFIRMED.

Evidence:
- src/context/LedgerDataContext.jsx lines 941-959: `exportBackupJson` runs `JSON.stringify(budgetRef.current, null, 2)` and downloads via Blob with no encryption. No WebCrypto AES-GCM + PBKDF2 envelope.
- src/components/settings/datasync/ImportExportSubPanel.jsx lines 81-121: `handleExportExcel` builds xlsx via `XLSX.utils.json_to_sheet` and `XLSX.writeFile` with no plaintext warning, no metadata stripping, and no formula-injection sanitization of string cells.

### FIN-SEC-05 (Medium suspected): Admin destructive controls without step-up re-auth, confirmation payload, or D1 admin audit logging

Disposition: CONFIRMED.

Evidence:
- src/components/AdminView.jsx lines 116-208: suspend/reactivate and permanent delete use client-side ConfirmDialog only. No step-up re-authentication and no confirmation payload/token sent to the server.
- functions/api/admin/user-status.js lines 10-65: admin role + CSRF, but no step-up, no confirmation token, no audit row.
- functions/api/admin/user-delete.js lines 5-66: same; the only Set-Cookie is for self-delete (lines 47-49). No audit.
- functions/api/admin/user-verify.js lines 4-55: same; no audit.
- finance_api_audit (migrations/0014_finance_muse_api.sql lines 7-24) is written only by the MUSE write path (functions/api/muse/handlers.js commitBudgetWrite line 541; functions/api/muse/audit.js). No /api/admin/* handler writes finance_api_audit or any admin audit table.

### FIN-SEC-06 (Low suspected): Rate-limit + 429 + Retry-After on invalid X-Muse-Api-Key and /finance/api/auth/*, and constant-time key comparison

Disposition: CONFIRMED (partial).

Evidence:
- Constant-time key comparison: PRESENT. src/worker.js lines 1307 and 1317, and functions/api/muse/auth.js line 87, use `constantTimeStringEqual`.
- Auth endpoint rate limiting: PRESENT with 429 + Retry-After. login.js (10/60 IP line 12, 10/300 account line 42), register.js (5/60 line 16, 5/300 line 43), forgot-password.js (5/600 lines 15/29), reset-password.js (10/60 line 13), update-profile.js (20/60 line 13). `enforceRateLimit` returns 429 with Retry-After (functions/utils/rateLimit.js lines 142-155).
- Invalid MUSE API key rate limiting: ABSENT. src/worker.js validateMuseApiKey (lines 1277-1333) returns 401 for an invalid key with no rate limit and no Retry-After. functions/api/muse/index.js runs `enforceRateLimit` only AFTER key validation (line 74), so key brute-force is never throttled. Same gap in functions/api/muse/auth.js lines 64-96.

### FIN-SEC-07 (Low): Public GET /finance/api/health discloses build/schema/version details

Disposition: CONFIRMED.

Evidence:
- src/worker.js lines 594-605: `handleHealth` returns `version`, `schema_version`, `deployed_version`, `worker_version_id`, `build_id`, `build_sha`, `build_time`, `client_schema_version`.
- src/worker.js line 1159: `'GET /api/health': handleHealth` is registered with no authentication; it is not in isMuseEligibleFinanceRoute and is reachable unauthenticated.

### FIN-SEC-08 (Low): CSP style-src unsafe-inline and blob: in frame-src/child-src

Disposition: CONFIRMED.

Evidence:
- src/worker.js buildCsp lines 75-92:
  - line 78: `style-src 'self' 'unsafe-inline' https://fonts.googleapis.com`
  - line 82: `img-src 'self' data: blob: https://challenges.cloudflare.com`
  - line 84: `frame-src 'self' https://challenges.cloudflare.com blob:`
  - line 85: `child-src 'self' https://challenges.cloudflare.com blob:`
- style-src 'unsafe-inline' is very likely required for the inline `style={{...}}` attributes across JSX (style attributes are governed by style-src and need 'unsafe-inline' absent nonce/hash coverage). Confirm, do not assume.
- blob: in frame-src/child-src has no obvious consumer. The Blob usage (src/context/LedgerDataContext.jsx lines 944-945) is an `<a download>` object URL, not a frame. blob: should be removable from frame-src/child-src after verification.

### FIN-SEC-09 (Low): techtrek_saved_email, tt_signed_in_user_id, JS-readable tt_user_id cookie

Disposition: CONFIRMED.

Evidence:
- techtrek_saved_email (plaintext email in localStorage): src/components/AuthPage.jsx lines 53, 148, 162; src/components/AuthModal.jsx line 176. Removed on logout (src/context/AuthContext.jsx lines 51 and 443). PII (email) in JS-readable localStorage, persisted when Remember me is checked.
- tt_signed_in_user_id (sessionStorage): src/context/AuthContext.jsx lines 41, 79, 285, 384. Removed on logout (lines 50, 442). Stable user id, not a credential.
- tt_user_id (JS-readable cookie): read as fallback in src/utils/indexedDB.js line 55. Not HttpOnly, but the app does not currently set it (legacy fallback only).
- Invariant upheld: no auth token, password, or secret is stored in localStorage/sessionStorage. These are low-severity identifier/email leaks only.

### FIN-SEC-10 (Info): SPA fallback 200 HTML for dotfiles/.env/.dev.vars/wrangler.toml/package.json/.git/*.map

Disposition: CONFIRMED (200 HTML shell, not file-content disclosure).

Evidence:
- src/worker.js lines 1459-1460: `else if (url.pathname === '/finance' || url.pathname.startsWith('/finance/')) { response = await fetchAsset(env, request, '/'); }` returns SPA index.html for any unmatched /finance/* path, including /finance/.env, /finance/.dev.vars, /finance/wrangler.toml, /finance/package.json, /finance/.git/config, /finance/assets/*.map.
- wrangler.jsonc line 32: `"not_found_handling": "single-page-application"`.
- Note: those files live at the repo root, not in ./dist/client, so their contents are NOT served; the 200 is the SPA shell. Risk is scanner confusion and 200-vs-404 disclosure, not leakage. Recommend an explicit 404 denylist.

### FIN-SEC-11 (Info): Missing /.well-known/security.txt

Disposition: CONFIRMED (absent).

Evidence:
- finance/public contains only favicon.svg and manifest.webmanifest (no security.txt). No `.well-known/` directory exists. No security.txt is emitted into dist/client by the Vite build.

### FIN-SEC-12 (Info): SheetJS import limits, formula injection, recursive JSON restore validation + prototype-pollution guard

Disposition: CONFIRMED (existing limits present, gaps remain).

Existing controls:
- File size cap: MAX_SPREADSHEET_FILE_SIZE = 15MB (src/utils/importerHelpers.js, enforced in src/utils/importer.js lines 81-83 and src/utils/spreadsheetParser.js lines 110-113).
- Row cap: MAX_SPREADSHEET_ROW_COUNT = 50,000 (src/utils/spreadsheetParser.js lines 126-128 and 778-780; src/utils/importer.js lines 91-93).
- Server deep validation: src/worker.js validateBudgetPayloadDetailed (lines 300-564) rejects unknown top-level keys against ALLOWED_BUDGET_KEYS and validates types/lengths.

Gaps:
- No sheet-count cap (MAX_SPREADSHEET_SHEET does not exist).
- No worker timeout or termination in src/workers/spreadsheet.worker.js (lines 10-41).
- No macro/external-link rejection: XLSX reads with `cellFormula: true` (src/utils/spreadsheetParser.js lines 116-117) and does not strip external links or reject macros.
- No formula-injection sanitization: cleanText (src/utils/spreadsheetParser.js lines 16-19) strips only CR/LF. Leading `=`, `+`, `-`, `@`, and tab are not escaped on import or on Excel export (src/components/settings/datasync/ImportExportSubPanel.jsx lines 94-114).
- No client-side recursive restore validation: src/components/settings/datasync/ImportExportSubPanel.jsx lines 48-61 validates only top-level keys; restoreFromBackup (src/context/LedgerDataContext.jsx) sets schemaVersion but performs no deep validation.
- No client-side prototype-pollution guard: server rejects `__proto__`/`constructor` as unknown top-level keys (tested in tests/helpers/hostilePayloads.js), but the client restore path does not guard nested `__proto__`/`constructor`.

## 3. Section 6 Unverified Controls: Code-Verified Disposition

### 3.1 Set-Cookie flags (auth_token, csrf_token, rotation, token-version logout invalidation)

Disposition: CONFIRMED present.

Evidence:
- functions/utils/auth.js sessionCookies (lines 514-523): emits four cookies. `auth_token` is HttpOnly; `csrf_token` is NOT HttpOnly (by design, double-submit requires JS read). Both are `Secure; SameSite=Strict`, scoped to `Path=/finance` and `Path=/api`, with `Max-Age`.
- functions/utils/auth.js clearedCookies (lines 525-537): Max-Age=0 purge for /finance, /api, and legacy /.
- Rotation: functions/api/auth/refresh.js (lines 19-58) issues a new access token + csrf within the same session window; functions/api/auth/me.js (lines 35-61) rotates when expiring, claims diverge, or csrf cookie is missing.
- Token-version logout invalidation: functions/api/auth/logout.js (lines 14-27) bumps `token_version` and calls `invalidateCachedUser`; authenticate() (functions/utils/auth.js lines 737-742) rejects `tv !== token_version`.

### 3.2 Viewer server-side write enforcement

Disposition: CONFIRMED present.

Evidence:
- functions/utils/ledgerAccess.js lines 82-157: resolveLedgerAccess returns owner/admin/editor/viewer/none; canEdit (line 155) excludes viewer.
- src/worker.js handleSyncBackup (lines 622-625) and handleSyncDelta (lines 864-867) enforce canEdit; handleSyncRestoreVersion (lines 1068-1071) enforces canEdit; handleSyncDeleteVersion (lines 1134-1137) enforces canManageShares.
- functions/api/finance/ledger-shares.js line 261: share management requires canManageShares.

### 3.3 Ledger IDOR checks

Disposition: CONFIRMED present.

Evidence:
- Every sync endpoint resolves targetLedgerId and calls resolveLedgerAccess before querying: src/worker.js lines 622, 864, 936, 997, 1068, 1134. functions/api/finance/ledger-shares.js line 244 resolves the ledger for /api/ledgers/:id/*. Unaffiliated callers fail closed with 403 (ledgerAccess.js lines 151-152).

### 3.4 Sync passcode bypass/enrollment

Disposition: CONFIRMED present for /api/verify-sync-code, but the passcode is not enforced on the sync write/restore endpoints.

Evidence:
- src/worker.js handleVerifySyncCode (lines 206-240): requires authenticated session + CSRF + IP rate limit + per-account rate limit; constant-time compare; fails closed when SYNC_UNLOCK_CODE is unset (no 123456 fallback). Pre-login invocation is not permitted (comment lines 1155-1157).
- Client: src/context/LedgerDataContext.jsx line 108 `isSyncUnlocked = isAuthenticated || isSyncUnlockedManual`, so authenticated users are auto-unlocked.
- Gap: the token returned by /api/verify-sync-code (`token: 'vault-unlocked'`, line 235) is never validated on subsequent sync calls. handleSyncBackup (lines 607-848), handleSyncRestore (927-986), and handleSyncDelta (850-925) only require auth + CSRF; they never check X-Sync-Passcode. The cloud vault passcode is therefore a client-side gate, not a server-side enforcement point. For authenticated sessions, sync enrollment is effectively auth-only.

### 3.5 CSRF validation on authenticated POST/PATCH

Disposition: CONFIRMED present.

Evidence:
- functions/utils/auth.js csrfOk (lines 500-508): double-submit check required for cookie-source non-GET requests; returns true for non-cookie (MUSE/Bearer) sources.
- authenticate() (functions/utils/auth.js lines 686-752) honors requireCsrf; handlers pass requireCsrf: true (worker.js lines 611, 853, 1050, 1116; admin handlers; update-profile.js line 22; refresh.js line 19).
- functions/api/finance/ledger-shares.js line 126: `requireCsrf: method !== 'GET'`.
- Origin allowlist guard: src/worker.js lines 1431-1436 rejects non-GET requests from non-allowlisted origins before dispatch.

## 4. Phased Remediation Plan

### Tranche 1: Auth, Admin Step-Up, Rate Limits, Cookies, and Access-Control Guards

Scope: FIN-SEC-01 (autoComplete), FIN-SEC-02 (Turnstile fail-closed + binding), FIN-SEC-05 (admin step-up + audit), FIN-SEC-06 (MUSE key rate limit), FIN-SEC-09 (identifier hygiene), Section 3.4 (sync passcode enforcement).

File scope:
- functions/utils/auth.js: change verifyTurnstile to fail closed when TURNSTILE_SECRET_KEY is configured but a token is missing/invalid, and to validate siteverify `action` + `hostname` (add optional params). Add `verifyAdminStepUp(env, user, currentPassword)` reusing verifyPassword against a fresh D1 read.
- functions/api/auth/login.js and register.js: pass action + hostname into verifyTurnstile; keep existing rate limits.
- functions/api/muse/index.js, functions/api/muse/auth.js, src/worker.js validateMuseApiKey: add an IP-keyed enforceRateLimit on invalid-key attempts returning 429 + Retry-After before the constant-time compare.
- functions/api/admin/user-status.js, user-delete.js, user-verify.js: require admin step-up (current password + short-lived signed confirmation token) and write an append-only finance_admin_audit row (new migration).
- src/components/AdminView.jsx: add step-up re-auth prompt (current password) before suspend/delete; send confirmation token in the body.
- src/components/settings/SecuritySettingsPanel.jsx: add autoComplete attributes to password inputs.
- src/worker.js handleSyncBackup/handleSyncRestore/handleSyncDelta: validate the sync passcode server-side for cookie sessions (reuse constant-time SYNC_UNLOCK_CODE check) when a passcode policy is enabled, or deprecate the passcode contract and document auth-only enrollment.
- New migration: 0016_admin_audit.sql (finance_admin_audit) with backup + forward-fix plan.

Acceptance criteria:
- Turnstile never silently skips when TURNSTILE_SECRET_KEY is set; siteverify validates action + hostname; unconfigured behavior is explicit (fail-open only in non-production, fail-closed in production).
- Invalid X-Muse-Api-Key returns 429 with Retry-After after N attempts per IP window.
- Admin suspend/delete/verify require step-up re-auth and write finance_admin_audit rows with actor resolved from the session.
- Sync passcode is either enforced server-side or the passcode contract is removed and documented.
- SecuritySettingsPanel password inputs expose correct autoComplete.

Automated test cases:
- tests/phase2-turnstile-verification.test.js: add action/hostname mismatch and fail-closed cases.
- tests/muse-api-key.test.js: add invalid-key 429 + Retry-After assertions.
- New tests/admin-step-up-audit.test.js: step-up required, audit row written, actor from session.
- tests/security-hardening.test.js: extend sync passcode enforcement assertions.
- tests/fix-p1-trust-safety-and-hygiene.test.js: extend autoComplete assertions to SecuritySettingsPanel.

### Tranche 2: Local Storage Hygiene, Encrypted Exports, and Import/Restore Hardening

Scope: FIN-SEC-03 (logout cleanup + cf_pending_sync), FIN-SEC-04 (WebCrypto encrypted JSON export), FIN-SEC-12 (import limits + formula injection + recursive restore validation + prototype pollution).

File scope:
- src/context/LedgerDataContext.jsx: clear cf_pending_sync:<uid> on logout; keep opt-in IndexedDB wipe default but add a clear, user-visible setting.
- src/utils/api.js: expose clearPendingSync in the logout path.
- src/components/settings/datasync/ImportExportSubPanel.jsx: add an encrypted JSON export option (WebCrypto AES-GCM + PBKDF2, passphrase-derived) alongside the plaintext option; add a plaintext warning on Excel export.
- src/utils/importerHelpers.js and src/utils/spreadsheetParser.js: add MAX_SPREADSHEET_SHEET cap; add formula-injection sanitization (prefix a single quote to cells starting with `=`, `+`, `-`, `@`, or containing tab/CR) on import and export.
- src/workers/spreadsheet.worker.js: add a parse timeout that posts a failure result rather than hanging.
- src/utils/spreadsheetParser.js / src/utils/importer.js: reject macros/external links where detectable; strip leading formula characters.
- src/components/settings/datasync/ImportExportSubPanel.jsx and src/context/LedgerDataContext.jsx restoreFromBackup: add a recursive schema validation + prototype-pollution guard (reject `__proto__`/`constructor` keys at every nesting level) before applying restored data.

Acceptance criteria:
- Logout removes cf_pending_sync:<userId>; IndexedDB wipe behavior is explicit and opt-in.
- Encrypted JSON export round-trips through the existing restore path after decryption.
- Excel export warns on plaintext and sanitizes formula-leading cells.
- Import rejects oversized sheet counts, times out workers, and sanitizes formula-leading cells.
- Restore rejects nested __proto__/constructor and invalid field types before state application.

Automated test cases:
- tests/fix-01-logout-data-safety.test.js: add cf_pending_sync cleanup assertion.
- New tests/encrypted-export.test.js: AES-GCM + PBKDF2 round-trip and tamper rejection.
- tests/fix-11-spreadsheet-parser-upgrade.test.js: add sheet-count, worker-timeout, and formula-injection cases.
- tests/unit-input-sanitization.test.js: extend formula-injection + prototype-pollution coverage to the restore path.

### Tranche 3: Edge, Health Endpoint, CSP Tightening, Sensitive-Path 404s, security.txt

Scope: FIN-SEC-07 (health gating), FIN-SEC-08 (CSP tightening), FIN-SEC-10 (404 denylist), FIN-SEC-11 (security.txt).

File scope:
- src/worker.js: gate the detailed /api/health fields behind auth/admin (return a minimal liveness JSON publicly); tighten buildCsp by removing blob: from frame-src/child-src and, after verification, scope style-src; add an explicit 404 denylist before the SPA fallback for dotfiles/.env/.dev.vars/wrangler.toml/package.json/.git/*/*.map.
- public/.well-known/security.txt: add a security.txt and confirm it is copied to dist/client (adjust Vite publicDir handling if needed).

Acceptance criteria:
- GET /finance/api/health returns only liveness publicly; detailed build/schema/version fields require auth/admin.
- CSP no longer lists blob: in frame-src/child-src; style-src tightened or documented as required.
- Sensitive-looking paths return 404, not the 200 SPA shell.
- /.well-known/security.txt serves 200 with contact + acknowledgment policy.

Automated test cases:
- tests/security-hardening.test.js: extend for health gating and sensitive-path 404.
- New tests/edge-csp-and-wellknown.test.js: CSP directive assertions and security.txt presence.

## 5. Manual Cloudflare / Env Prerequisites

- Provision TURNSTILE_SECRET_KEY and TURNSTILE_SITE_KEY via wrangler secret (currently only a comment in wrangler.jsonc line 25). Configure the Turnstile widget action name to match the value validated server-side.
- Optionally add Cloudflare WAF custom rules to rate-limit /finance/api/auth/* and /finance/api/health at the edge as a defense-in-depth complement to the in-Worker rate limiter.
- If sync passcode enforcement is retained, keep SYNC_UNLOCK_CODE provisioned and confirm it matches the client expectation.

## 6. ADR Decision Needed

- ADR for encrypted backup format: YES. The AES-GCM + PBKDF2 envelope (salt/IV/iteration count/version header, key derivation, and the interaction with the existing plaintext restore path) changes the on-disk backup contract. Record it under docs/adr/ (directory does not currently exist; create docs/adr/0001-encrypted-backup-format.md).
- ADR for logout storage defaults: YES (lightweight). The current opt-in `tt_remove_data_on_logout` default (false = persist) is a product/safety tradeoff that was previously mis-documented in docs/incident/DIAGNOSIS-2.md as default-true. Record the canonical default and rationale under docs/adr/0002-logout-storage-defaults.md to prevent regression confusion.

## 7. Verification Gate

Before any implementation pass:
- cd e:/TechTrekGT/finance; git status --short (expect only docs/_plans/finance-security-hardening.md as untracked in this pass).
- Zero source files modified in this pass.

End of plan. Awaiting approval before any source, migration, config, or deploy change.






