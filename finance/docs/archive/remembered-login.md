# Finance OS: Banking-Style Returning-User Login Plan (`remembered-login`)

Status: Draft for review (plan-only; no source code, migrations, or `wrangler.jsonc` changes in this turn).
Project: Finance OS (`e:/TechTrekGT/finance`)
Scope: Server-signed trusted-device cookie (`tt_trusted_device`), in-app Turnstile skip rules, and returning-user Welcome Back login UI.

---

## 1. Current Auth and Cloudflare Gate Inventory

### 1.1 Worker Routing and Auth Endpoints (`src/worker.js`)

All `/api/auth/*` routes execute in the `techtrek-budget` Cloudflare Worker (`src/worker.js`) backed by handlers in `functions/api/auth/*`:

- `POST /api/auth/register` (`functions/api/auth/register.js`)
- `POST /api/auth/login` (`functions/api/auth/login.js`)
- `GET /api/auth/turnstile-config` (`functions/api/auth/turnstile-config.js`)
- `GET /api/auth/me` (`functions/api/auth/me.js`)
- `POST /api/auth/refresh` (`functions/api/auth/refresh.js`)
- `POST /api/auth/logout` (`functions/api/auth/logout.js`)
- `POST /api/auth/forgot-password` (`functions/api/auth/forgot-password.js`)
- `POST /api/auth/reset-password` (`functions/api/auth/reset-password.js`)
- `POST /api/auth/verify-email` (`functions/api/auth/verify-email.js`)
- `POST /api/auth/resend-verification` (`functions/api/auth/resend-verification.js`)
- `POST /api/auth/update-profile` (`functions/api/auth/update-profile.js`)
- `POST /api/auth/confirm-email-change` (`functions/api/auth/confirm-email-change.js`)
- `GET /api/auth/security-question` (`functions/api/auth/security-question.js`)

### 1.2 Session Cookies and Token Lifecycle (`functions/utils/auth.js`)

- Cookies:
  - `auth_token`: `HttpOnly; Secure; SameSite=Strict; Max-Age=<maxAge>` scoped to `Path=/finance` and `Path=/api`.
  - `csrf_token`: `Secure; SameSite=Strict; Max-Age=<maxAge>` scoped to `Path=/finance` and `Path=/api` (double-submit CSRF token).
- Clearing: `clearedCookies()` emits `Max-Age=0` for `auth_token` and `csrf_token` across `Path=/finance`, `Path=/api`, and legacy `Path=/`.
- Signing: HS256 JWT signed with `env.JWT_SECRET`.
- TTLs:
  - `ACCESS_TOKEN_TTL = 2 * 60 * 60` (2 hours)
  - `SESSION_TTL_DEFAULT = 2 * 60 * 60` (2 hours when `rememberMe` is false)
  - `SESSION_TTL_REMEMBER = 30 * 24 * 60 * 60` (30 days when `rememberMe` is true)
- Revocation: Every authenticated request checks JWT claim `tv` against `users.token_version` (cached up to 60s via `USER_CACHE_TTL_SEC` / in-memory map, invalidated on logout, password reset, email change, and suspension).
- Multi-credential rejection: `getAllTokensFromRequest()` rejects requests carrying both an `auth_token` cookie and an `Authorization: Bearer` header with HTTP 400.

### 1.3 MUSE API Auth Guards (`src/worker.js`, `functions/api/muse/auth.js`)

- `isMuseEligibleFinanceRoute(method, apiPath)` in `src/worker.js` explicitly returns `false` for all paths starting with `/api/auth/` or `/api/admin/`.
- Consequently, all `/api/auth/*` endpoints (including the new endpoints proposed below) remain strictly cookie-only and cannot be called with `X-Muse-Api-Key` or `Authorization: Bearer <MUSE_API_KEY>`.
- Mixed credentials (`auth_token` cookie + `X-Muse-Api-Key` or `Authorization: Bearer`) are rejected with HTTP 400 in `validateMuseApiKey()`.

### 1.4 Rate Limiting (`functions/utils/rateLimit.js`)

- Production uses the atomic Durable Object binding `RATE_LIMITER` (`wrangler.jsonc`); KV (`RATE_LIMIT_KV`) is a dev fallback and production fails closed if no limiter is bound.
- `POST /api/auth/login` enforces:
  - Per-IP limit: `enforceRateLimit(context, 'login', 10, 60)` (10 requests per 60 seconds).
  - Per-account limit: `enforceRateLimit(context, 'login-account', 10, 300, cleanEmail)` (10 requests per 300 seconds).

### 1.5 Frontend Login UI (`src/components/AuthPage.jsx`, `src/components/AuthModal.jsx`, `src/context/AuthContext.jsx`)

- `AuthContext.jsx` fetches `GET /api/auth/turnstile-config` and `GET /api/auth/me` on mount, and exposes `login`, `register`, `logout`, `turnstileConfig`, and recovery helpers.
- `AuthPage.jsx` and `AuthModal.jsx` currently:
  - Persist `techtrek_saved_email` in `localStorage` when `rememberMe` is checked (to be removed in favor of the server-signed HttpOnly cookie).
  - Default `rememberMe` to unchecked (`false`, P1-4).
  - Render `type="password"` inputs with no Show/Hide toggle.
  - Have no returning-user Welcome Back state or "This is not me" action.

### 1.6 Cloudflare Gate Classification (Explicit Invariant)

- The current Cloudflare bot gate is **in-app Cloudflare Turnstile**:
  - Public site key: `TURNSTILE_SITE_KEY` in `wrangler.jsonc` (`vars`).
  - Secret key: `TURNSTILE_SECRET_KEY` (Worker secret).
  - Config endpoint: `GET /api/auth/turnstile-config`.
  - Frontend widget: `src/components/TurnstileWidget.jsx` bound to `action="login"` / `action="register"`.
  - Backend verification: `verifyTurnstile()` in `functions/utils/auth.js` invoked inside `POST /api/auth/login` and `POST /api/auth/register`.
- **Scope boundary:** An application-issued trusted-device cookie (`tt_trusted_device`) can **only** skip the in-app Turnstile verification inside `POST /api/auth/login`. It **cannot** bypass edge-level **Cloudflare Access (Zero Trust)** policies or **Cloudflare WAF / Bot Fight Mode / Managed Challenge** rules, because those execute at the Cloudflare edge before the Worker receives the request.

---

## 2. Trusted-Device Cookie Contract

### 2.1 Cookie Name and Attributes

- Name: `tt_trusted_device`
- Flags: `HttpOnly; Secure; SameSite=Strict; Max-Age=2592000` (30 days)
- Path scoping:
  - Minimum-exposure target is `Path=/api/auth` so the cookie is sent only to auth endpoints.
  - Implementation check: confirm whether production frontend requests hit `/api/auth/*` directly or `/finance/api/auth/*` routed to the Worker. If both prefixes are used, emit matching `Path=/finance/api/auth` and `Path=/api/auth` (or align with `sessionCookies()` paths `Path=/finance` and `Path=/api` and clear all emitted paths on forget/invalidation).
- Never readable from JavaScript (`HttpOnly`). Never store passwords, password hashes, or raw auth secrets in `localStorage`, `sessionStorage`, or JS-readable cookies.

### 2.2 Signing and Key Separation

- Format: HS256 JWT (or compact versioned token `v1.<base64url(payload)>.<base64url(sig)>`) with header `{ alg: "HS256", typ: "TDV" }`.
- Signing key: Domain-separated HMAC-SHA256 derived key `HMAC-SHA256(env.JWT_SECRET, "finance:trusted-device:v1")` (or dedicated Worker secret `env.TRUSTED_DEVICE_SECRET` if later provisioned).
- Token confusion defense:
  - `verifyToken()` (used for `auth_token` sessions) requires `typ === 'JWT'` and rejects `typ === 'TDV'` / `purpose === 'trusted_device'`.
  - `verifyTrustedDeviceToken()` requires `typ === 'TDV'`, `purpose === 'trusted_device'`, valid signature, and `exp > now`.
  - A `tt_trusted_device` cookie can never authenticate `/api/auth/me`, `/api/sync/*`, or `/api/admin/*`.

### 2.3 Payload Schema (Minimal, Zero Secrets)

```json
{
  "v": 1,
  "purpose": "trusted_device",
  "sub": "<user.id>",
  "email": "<normalized lowercase user.email>",
  "name": "<user.name>",
  "tv": 0,
  "iat": 1767117600,
  "exp": 1769709600
}
```

- Zero passwords, zero hashes, zero raw session tokens, zero CSRF tokens.
- `name` provides the display name for `"Welcome Back, <name>"`.
- `email` is used server-side during password-only login so the client never needs to store or transmit the raw email in `localStorage` or DOM inputs.

### 2.4 Issuance Rules

- Issued on `POST /api/auth/login` (and `POST /api/auth/verify-email` when completing login) **only when**:
  - `rememberMe === true` (or explicit `trustDevice: true`), AND
  - password verification succeeds, AND
  - `user.status === 'Active'`, AND
  - `user.force_password_reset !== 1`, AND
  - email verification check passes.
- Never issued on failed login, suspended account, `force_password_reset`, or unverified login rejection.

### 2.5 Logout and `token_version` Trade-Off

- Standard `POST /api/auth/logout` clears `auth_token` and `csrf_token` via `clearedCookies()` and increments `users.token_version` to revoke all active SSO sessions.
- **Design decision required before implementation:**
  - If `verifyTrustedDeviceToken` strictly requires `payload.tv === user.token_version`, then clicking "Sign Out" will also invalidate `tt_trusted_device` and the banking-style `"Welcome Back"` screen will only appear after natural session expiration (not after an explicit Sign Out).
  - **Recommended approach:** Keep `tt_trusted_device` across voluntary logout so returning users see `"Welcome Back"` after signing out. Still invalidate and clear `tt_trusted_device` on:
    - Explicit `"This is not me"` (`POST /api/auth/forget-device`).
    - Any failed password attempt on a trusted-device login.
    - Account suspension (`status !== 'Active'`) or `force_password_reset === 1`.
    - Password reset, profile password change, or email change (track via optional `password_updated_at` check or clear cookie in those handlers and omit strict `tv` mismatch on voluntary logout).
  - If strict revocation on logout is preferred over post-logout `"Welcome Back"`, bind `tv` directly to `users.token_version`.

### 2.6 Read Endpoint: `GET /api/auth/remembered-user`

- Auth: Public/unauthenticated, **strictly cookie-only** (covered by `isMuseEligibleFinanceRoute` returning `false` for `/api/auth/*`).
- Rate limit: Per-IP `enforceRateLimit(context, 'remembered-user', 30, 60)`.
- Behavior:
  1. Read `tt_trusted_device` cookie. If missing, return `{ remembered: false }` (HTTP 200).
  2. Verify signature, `typ === 'TDV'`, `purpose === 'trusted_device'`, and `exp > now`.
  3. Read-only D1 lookup on `users` by `id` (`SELECT id, email, name, status, force_password_reset, token_version FROM users WHERE id = ?`).
  4. If invalid, expired, user missing, `status !== 'Active'`, or `force_password_reset === 1`: fail closed, return `{ remembered: false }`, and emit `Set-Cookie: tt_trusted_device=; HttpOnly; Secure; SameSite=Strict; Max-Age=0` on all emitted paths.
  5. Otherwise return HTTP 200:
     ```json
     {
       "remembered": true,
       "displayName": "<user.name>",
       "maskedEmail": "j***@example.com"
     }
     ```
  - Never returns `user.id`, raw `email`, `password_hash`, or `auth_token`.

### 2.7 Clear Endpoint: `POST /api/auth/forget-device`

- Auth: Public/unauthenticated (user is on the login screen without an active `auth_token` or CSRF session); strictly cookie-only (MUSE API key blocked by `/api/auth/*` guard).
- Rate limit: Per-IP `enforceRateLimit(context, 'forget-device', 20, 60)`.
- Behavior:
  - Emits `Set-Cookie: tt_trusted_device=; HttpOnly; Secure; SameSite=Strict; Max-Age=0` across all emitted paths (matching `clearedCookies()` pattern).
  - Returns HTTP 200 `{ success: true }`.

---

## 3. Turnstile Bypass and Rate-Limit Fallback Rules

### 3.1 When In-App Turnstile Can Be Skipped (`POST /api/auth/login`)

In-app `verifyTurnstile()` may be skipped on `POST /api/auth/login` **only when all** of the following hold:

1. A valid, unexpired `tt_trusted_device` cookie is present and passes `verifyTrustedDeviceToken()`.
2. The target account matches the cookie:
   - Either `body.email` is omitted (`useTrustedDevice: true` password-only mode) and `cleanEmail` is derived server-side from the verified cookie's `email`, OR
   - `body.email` normalized matches the cookie's `email`.
3. Per-IP (`login`, 10 / 60s) and per-account (`login-account`, 10 / 300s) rate limits pass unconditionally before password verification.
4. No forced reset, suspension, or unverified-login block applies.

### 3.2 Fail-Closed Fallback Rules (Always Require Full Form + Turnstile)

The server fails closed to full email + password + Turnstile on any of the following:

- **Invalid, malformed, expired, or missing `tt_trusted_device` cookie:** Emit `Max-Age=0` to purge stale cookie and require Turnstile.
- **Any failed password attempt in trusted-device mode (strict immediate fail-closed):**
  - Clear `tt_trusted_device` (`Max-Age=0`).
  - Return HTTP 401 with:
    ```json
    {
      "error": "Invalid password. Please sign in with your email and password.",
      "code": "INVALID_CREDENTIALS",
      "trustedDeviceCleared": true,
      "requireTurnstile": true
    }
    ```
  - Note: An optional per-account failure counter (`trusted-login-fail:<userId>`, e.g., 3 failures / 15 min) can additionally prevent rapid re-trusting, but clearing on the first failed password attempt strictly guarantees immediate fail-closed behavior.
- **User clicks "This is not me":** `POST /api/auth/forget-device` clears `tt_trusted_device` and switches to full login with Turnstile.
- **Account status exceptions:** `Suspended` (`ACCOUNT_SUSPENDED`), `force_password_reset === 1` (`PASSWORD_RESET_REQUIRED`), or `EMAIL_VERIFICATION_REQUIRED` all clear `tt_trusted_device` and require Turnstile on retry.
- **Rate limit exceeded:** Returns HTTP 429; never skips rate limits even with a valid trusted-device cookie.
- **Registration:** `POST /api/auth/register` **never** skips Turnstile under any circumstance.

### 3.3 Observability (No Secret/Token Logging)

Emit structured JSON metrics via `emitMetric()` (never log raw cookies, tokens, passwords, or raw emails):

- `auth.login.trusted_device_used`
- `auth.login.turnstile_skipped_trusted_device`
- `auth.login.trusted_device_cleared` (with coarse reason: `invalid_password`, `invalid_cookie`, `forget_device`, `account_blocked`)

---

## 4. Frontend Login UI States

Affected components (implementation phase): `src/context/AuthContext.jsx`, `src/components/AuthPage.jsx`, `src/components/AuthModal.jsx`.

### 4.1 Bootstrap (`AuthContext.jsx`)

- On mount, when not authenticated, call `GET /api/auth/remembered-user` alongside `/api/auth/turnstile-config` and `/api/auth/me`.
- Expose from `AuthContext`:
  - `rememberedUser`: `{ displayName, maskedEmail } | null`
  - `forgetDevice()`: calls `POST /api/auth/forget-device` and resets `rememberedUser` to `null`
  - `clearRememberedUser()`: clears local state immediately on server `trustedDeviceCleared: true`
- Remove `localStorage` persistence of `techtrek_saved_email` in `AuthPage.jsx`, `AuthModal.jsx`, and `AuthContext.jsx`.

### 4.2 State A: Returning User (`mode === 'signin' && rememberedUser !== null`)

- Heading: `"Welcome Back"` with prominent display name (`rememberedUser.displayName`) and subtle masked email hint (`rememberedUser.maskedEmail`).
- Identity reset control: `"This is not me"` button/link directly under the greeting:
  - Calls `forgetDevice()` (`POST /api/auth/forget-device`).
  - Clears password input and any error banner.
  - Transitions immediately to State B (full email + password + Turnstile).
- Inputs:
  - **Password-only** input (`type={showPassword ? 'text' : 'password'}`, `autoComplete="current-password"`).
  - **Show/Hide toggle** button inside the input container using `Eye` / `EyeOff` from `lucide-react` with `type="button"`, `aria-label={showPassword ? 'Hide password' : 'Show password'}`, and `aria-pressed={showPassword}`.
  - `"Forgot Password?"` link (switching to `mode === 'forgot'` pre-requires email entry if not in State B).
- Turnstile widget: **not mounted** in State A.
- Submit: calls `login(null, password, true, null, { useTrustedDevice: true })`.
- Error handling:
  - If response includes `trustedDeviceCleared: true` or `requireTurnstile: true`, call `clearRememberedUser()`, clear password field, display error message, and transition immediately to State B with `TurnstileWidget` mounted.

### 4.3 State B: Standard Full Login (`mode === 'signin' && rememberedUser === null`)

- Inputs:
  - Email Address (`autoComplete="email"`).
  - Password with **Show/Hide toggle** (`Eye` / `EyeOff`, accessible `aria-label` and `aria-pressed`).
  - `"Remember this device"` checkbox (defaults to unchecked, preserving P1-4).
  - `TurnstileWidget` with `action="login"` (when `turnstileConfig.enabled`).
- Submit: standard `POST /api/auth/login` with `{ email, password, rememberMe, turnstileToken }`.

### 4.4 Other Modes (`register`, `forgot`, `reset`, `verify`)

- Unchanged behavior.
- Password fields in `register` and `reset` may reuse the same Show/Hide toggle for consistency.
- Switching to `register` never prefills `rememberedUser`.

---

## 5. Test / Smoke Plan and Rollout / Rollback Steps

### 5.1 Unit and Integration Tests (Vitest)

1. **Token signing and isolation:**
   - Valid `tt_trusted_device` token verifies via `verifyTrustedDeviceToken()`.
   - Tampered signature, expired `exp`, malformed string, or wrong `purpose` fails closed.
   - `tt_trusted_device` is rejected by `verifyToken()` and cannot authenticate `/api/auth/me` or `/api/sync/*`.
2. **`GET /api/auth/remembered-user`:**
   - Valid cookie returns `{ remembered: true, displayName, maskedEmail }` without leaking `id`, raw `email`, or hashes.
   - Invalid/expired/suspended cookie returns `{ remembered: false }` and `Set-Cookie` with `Max-Age=0`.
   - Requests with `X-Muse-Api-Key` or `Authorization: Bearer` are rejected by the `/api/auth/*` cookie-only guard.
3. **`POST /api/auth/forget-device`:**
   - Clears `tt_trusted_device` (`Max-Age=0`) and returns `{ success: true }`.
   - Rejects MUSE API key credentials.
4. **`POST /api/auth/login`:**
   - Valid `tt_trusted_device` skips `verifyTurnstile()` in both password-only mode and matching-email mode.
   - Wrong password in trusted-device mode clears `tt_trusted_device` (`Max-Age=0`) and returns 401 with `trustedDeviceCleared: true` and `requireTurnstile: true`.
   - Per-IP (`login`) and per-account (`login-account`) rate limits still enforce HTTP 429 even with a valid cookie.
   - `POST /api/auth/register` still fails closed without a valid Turnstile token.
5. **Frontend component tests (`AuthPage` / `AuthModal`):**
   - State A renders `"Welcome Back"`, `displayName`, `"This is not me"`, password-only input, Show/Hide toggle toggling `type="password"` <-> `type="text"`, and no `TurnstileWidget`.
   - Clicking `"This is not me"` invokes `POST /api/auth/forget-device` and transitions to State B with email + password + `TurnstileWidget`.
   - 401 with `trustedDeviceCleared: true` transitions to State B with error message and mounted `TurnstileWidget`.

### 5.2 Live Smoke Plan (Post-Deploy)

1. Sign in on `https://techtrekgt.com/finance` with `"Remember this device"` checked and Turnstile solved. Confirm `tt_trusted_device` is set with `HttpOnly`, `Secure`, `SameSite=Strict`.
2. Sign out and reload `/finance`. Confirm `"Welcome Back"` + display name, password-only input, Show/Hide toggle, and no Turnstile widget.
3. Submit an incorrect password. Confirm `tt_trusted_device` is cleared and UI immediately switches to full email + password + Turnstile.
4. Sign in again with `"Remember this device"` checked, sign out, reload, and click `"This is not me"`. Confirm cookie cleared and full login form rendered.
5. Verify a request to `/api/auth/remembered-user` or `/api/auth/forget-device` with `X-Muse-Api-Key` is rejected (cookie-only invariant preserved).
6. Check Worker logs for `auth.login.trusted_device_used`, `auth.login.turnstile_skipped_trusted_device`, and `auth.login.trusted_device_cleared` with zero secret/token leakage.

### 5.3 Rollout and Rollback Steps

- **Database migrations:** None required (stateless signed cookie + existing `users` table).
- **Optional feature flag:** Gate issuance and Turnstile-skip logic behind `env.TRUSTED_DEVICE_ENABLED` (unset or `'true'` enabled; `'false'` disabled) so the behavior can be disabled via config without reverting code.
- **Rollout order:**
  1. Implement backend helpers (`createTrustedDeviceToken`, `verifyTrustedDeviceToken`, `trustedDeviceCookie`, `clearTrustedDeviceCookies`), routes (`/api/auth/remembered-user`, `/api/auth/forget-device`), and `POST /api/auth/login` updates.
  2. Implement frontend `AuthContext`, `AuthPage`, and `AuthModal` changes and remove `techtrek_saved_email` from `localStorage`.
  3. Run targeted Vitest suite, `npm run build`, deploy `techtrek-budget`, and execute the live smoke plan.
- **Rollback:**
  - Set `TRUSTED_DEVICE_ENABLED=false` (if flagged) or execute Cloudflare Workers Versions rollback to the prior deployed version.
  - Existing `auth_token` / `csrf_token` SSO sessions and standard Turnstile login continue unaffected. Any stale `tt_trusted_device` cookie left in browsers is ignored by prior Worker code and harmless.
