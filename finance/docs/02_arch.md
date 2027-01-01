# Finance OS - Technical Architecture & Infrastructure

## 1. Frontend Technology Stack

Finance OS is architected as a pure JavaScript single-page application built on modern web standards with zero TypeScript overhead:

- Core Framework: React 19 (^19.0.0) with react-dom (^19.0.0). Built strictly with function components, custom hooks, and React Context. Class components are limited exclusively to error boundaries.
- Build Toolchain: Vite 6 (^6.0.7) configured via [finance/vite.config.js](file:///e:/TechTrekGT/finance/vite.config.js). Integrates @vitejs/plugin-react (^4.3.4) and @cloudflare/vite-plugin (^1.50.0). Base path is strictly scoped to /finance/.
- Styling Framework: Tailwind CSS 3.4 (^3.4.17) with PostCSS (^8.4.49) and Autoprefixer (^10.4.20). Utilizes dynamic CSS custom properties for runtime theme flexibility.
- Auxiliary Visualization & Processing Libraries:
  - Recharts (^2.15.0): Composable charting library utilized in DashboardView for 365-day balance trajectories and cash flow velocity charts.
  - dnd-kit (^6.3.1): Drag-and-drop toolkit (@dnd-kit/core, @dnd-kit/sortable, @dnd-kit/utilities) powering custom dashboard widget reordering.
  - SheetJS (xlsx 0.20.3 pinned via official distribution https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz): Spreadsheet parser executed in a dedicated Web Worker (spreadsheet.worker.js) to offload heavy CSV/XLSX parsing off the browser UI thread. Input constraints enforce a maximum file size of 15MB and a maximum sheet row count of 50,000. Main-thread fallbacks and XLSX exports load dynamically via dynamic import('xlsx') to prevent vendor bundle inflation. Pure importer helpers are isolated in src/utils/importerHelpers.js.
  - Lucide React (^0.469.0): Platform-wide SVG iconography system.

## 2. Client-Side Routing & Navigation Model

Finance OS operates without third-party routing libraries such as react-router-dom:

- Custom History Router: Built on window.history.pushState and popstate event listeners in [src/App.jsx](file:///e:/TechTrekGT/finance/src/App.jsx).
- URL Normalization: Automatically strips trailing slashes and routes incoming requests between the public landing view and authenticated finance workspace.
- View Hierarchy & Lazy Loading:
  - dashboard: Main financial summary and widget canvas (DashboardView.jsx)
  - main_budget: Matrix budget and paycheck scheduling view, mapped to /finance/main-budget (MainBudgetView.jsx)
  - ledger: Transaction registry and SheetJS import interface (LedgerView.jsx)
  - amortization: Loan payoff schedules and interest calculators (AmortizationView.jsx)
  - settings: Account definitions, bill intervals, and theme configuration (SettingsView.jsx)
  - admin: Administrative telemetry and account suspension tools (AdminView.jsx)
- Resilience & Error Boundaries: Wrapped in a top-level ErrorBoundary that traps uncaught runtime failures and provides cache-clearing reset mechanisms without crashing the host browser session.

## 3. Cloudflare Worker Entry Point (src/worker.js)

The serverless backend executes as an ECMAScript Module (ESM) Worker inside the Cloudflare edge runtime, defined in [src/worker.js](file:///e:/TechTrekGT/finance/src/worker.js) and configured by [wrangler.jsonc](file:///e:/TechTrekGT/finance/wrangler.jsonc):

- Worker Configuration:
  - Compatibility Date: 2026-08-01 with nodejs_compat flag enabled.
  - Observability: Edge logging enabled.
  - Environment Variables: ENVIRONMENT set to production, MAIL_FROM set to noreply@techtrekgt.com (with SEND_EMAIL Workers Email Routing binding).
  - Production Secrets: JWT_SECRET (shared SSO signing key), CODE_HMAC_SECRET (HMAC key for OTP verification), SYNC_UNLOCK_CODE (cloud vault passcode), RESEND_API_KEY (transactional email), TURNSTILE_SECRET_KEY (bot mitigation), MUSE_API_KEY (dedicated programmatic API key for Muse read/write access), and MUSE_OWNER_USER_ID (owner user ID in finance-os-db scoped to Muse API calls).
- Static Asset Pipeline:
  - Binding: ASSETS mapped to ./dist/client.
  - Asset Handling: run_worker_first: true ensures API requests and route guards are evaluated before serving static single-page assets.
  - Caching Invariants: Content-hashed assets receive immutable cache headers (Cache-Control: public, max-age=31536000, immutable), while HTML documents enforce no-store headers.
- Security Headers & Content Security Policy (CSP):
  - Injects per-request cryptographic nonces into script elements via Cloudflare HTMLRewriter.
  - Enforces Strict-Transport-Security (HSTS), X-Content-Type-Options: nosniff, X-Frame-Options: DENY, and strict Referrer-Policy.
  - Script source policy: script-src 'self' 'nonce-...' 'strict-dynamic' https://challenges.cloudflare.com.
- CORS Origin Gating:
  - Production Origins: https://techtrekgt.com, https://techtrek-budget.pages.dev.
  - Development Origins: localhost and 127.0.0.1 on ports 5173, 3000, and 8787.
  - Fail-Closed Security Headers: CSP and HSTS are applied by default across all requests unless ENVIRONMENT is explicitly 'development' and the request hostname is localhost or 127.0.0.1 (arbitrary port matching removed).
  - Emits Vary: Origin and rejects unauthorized cross-origin mutations with HTTP 403 Forbidden.

## 4. Serverless API Routing & Function Architecture

API routes are registered in a centralized dispatch table (ROUTES) mapping HTTP methods and paths to modular handlers residing in [functions/api/](file:///e:/TechTrekGT/finance/functions/api/):

### 4.1 Cloud Vault & Concurrency Sync Endpoints

- POST /api/verify-sync-code: Constant-time validation of SYNC_UNLOCK_CODE with dual IP and per-user rate limiting.
- POST /api/sync/backup: Compare-And-Swap (CAS) cloud backup persistence with JSON payload schema validation, byte tracking, and snapshot versioning.
- GET /api/sync/restore: Retrieves active user budget document with conditional HTTP 304 ETag support.
- GET /api/sync/versions: Lists up to 10 stored historical backup snapshots.
- POST /api/sync/delta: Targeted atomic matrix cell delta sync against finance_daily_matrix (FIX-31).
- POST /api/sync/restore-version: Atomic rollback to a selected historical snapshot.
- Sync Enrollment (auth-only): all /api/sync/* endpoints authenticate via session cookies with resolveLedgerAccess tenant verification; the legacy sync-passcode enrollment gate is removed.

### 4.2 Authentication & Session Lifecycle Endpoints

- POST /api/auth/register: User account creation with Turnstile verification, PBKDF2-SHA256 password hashing (100,000 iterations; Cloudflare Workers runtime limit), and compensating rollback.
- POST /api/auth/login: User authentication with Turnstile check, session issuance, and transparent password rehashing.
- GET /api/auth/me: Restores user session state without cookie clobbering.
- POST /api/auth/refresh: Access token renewal within the valid session window.
- POST /api/auth/logout: Revokes sessions by bumping token_version in D1 and invalidating cached session claims.
- POST /api/auth/forgot-password: Issues single-use OTP reset token via email.
- POST /api/auth/reset-password: Atomic password reset and token version invalidation.
- POST /api/auth/verify-email: Validates email address via 8-digit OTP code.
- POST /api/auth/resend-verification: Reissues email verification code.
- GET /api/auth/security-question: Authenticated security challenge retrieval.
- POST /api/auth/update-profile: Profile updates with compensating rollbacks on unlinked records.
- POST /api/auth/confirm-email-change: Finalizes email updates via OTP confirmation.

### 4.3 Administrative Endpoints

- GET /api/admin/stats: Administrative usage telemetry, user counts, and backup statistics with pagination guards.
- POST /api/admin/user-status: Updates user active or suspended status, automatically invalidating active sessions.
- POST /api/admin/user-verify: Manually verifies user email (email_verified = 1) with session cache invalidation.
- POST /api/admin/user-delete: Permanently deletes a user account with atomic cascading cleanup across domain tables.
- POST /api/admin/ledger-membership: Associates an unaffiliated account with a Finance ledger at a specified role (viewer, editor, admin).
- POST /api/admin/ledger-membership/remove: Disconnects a collaborator from a Finance ledger.
- POST /api/admin/user/:id/status: Parameterized endpoint updating targeted user account standing.

### 4.4 Shared Ledger Collaboration & MUSE API v1 Endpoints

- /api/finance/ledgers* and /api/finance/invites/*: Multi-user ledger listing, access checks, email invitations, SHA-256 token verification, atomic invite claims, and share role management.
- MUSE API v1 (/finance/api/*, Schema V11): 10 read endpoints (health, dashboard, accounts, ledger, transactions, transaction detail, bills, loan amortization, reconcile, audit) and 5 idempotent CAS write endpoints (create/patch/void transactions, create/patch ledger entries) authenticated via WeakMap MUSE_API_KEY bridge. /api/admin/* and /api/auth/* remain strictly cookie-only. Client budget documents persist at client schema V13 (CURRENT_BUDGET_SCHEMA_VERSION = 13) alongside MUSE API V11.

## 5. Database Infrastructure & Persistence Bindings

Finance OS connects to its dedicated Cloudflare D1 SQLite database (`finance-os-db`):

- D1 Binding: DB bound to dedicated database `finance-os-db` (ID: `1746a2c8-2653-4136-8301-d217748621fa`), decoupled from `personal-budget-db` to isolate single-writer SQLite lock contention and quota metrics.
- Structured Relational Schema (`finance/finance-schema.sql`, Migrations 0012, 0014, & 0016): Persists Finance OS domain entities across 25 discrete indexed SQLite tables in the live `finance-os-db` D1 (including `finance_api_audit` from Migration `0014_finance_muse_api.sql` and `finance_admin_audit` from Migration `0016_admin_audit.sql`):
  - Identity & Auth: `users`, `email_verifications`, `password_resets`
  - Collaboration & Tenant Isolation: `finance_ledgers`, `ledger_invites`, `ledger_shares`
  - Domain Core: `finance_ledger_settings`, `finance_accounts`, `finance_people`, `finance_bills`, `finance_transactions`, `finance_line_items`, `finance_funding_goals`, `finance_loans`, `finance_daily_matrix`
  - Deep Relational Normalization (Migration 0012): `finance_account_statement_rows` (normalized `importedLedgerRows` compound-keyed by `ledger_id, account_id, date_key`), `finance_bill_splits`, `finance_person_allocations`, `finance_account_splits`, `finance_dashboard_widgets`, and `finance_categories`
  - Snapshot & Version History: `user_backups`, `user_backup_versions`
  - Administrative Audit: `finance_admin_audit` (Migration `0016_admin_audit.sql`)
  - Scalar Column Promotions: Direct typed columns on `finance_accounts` (`starting_balance`, `extra_starting_balance`, `balance_as_of_date`, `start_date`, `ledger_mode`, `is_archived`), `finance_bills` (`bank_match_names`), `finance_transactions` (`person_id`, `is_other`), `finance_line_items` (`updated_at`), and `finance_funding_goals` (`contributor_id`, `frequency`, `amount_per_pay`), reducing `extra_json` payload sizes by up to 99.6%.
  - Decomposition & Reconstruction Service: `functions/utils/structuredBudgetStore.js` decomposes budget snapshots into normalized relational rows with delta-only `_p` (present keys) tracking, and reconstructs client payloads losslessly with strict positional parameter bindings (`FIN-AUDIT-001`).
- Durable Object Rate Limiting: Bound to RATE_LIMITER (class RateLimiter) with SQLite storage migration tag v1 for coordinated brute-force defense.
- Session Cache KV (`USER_CACHE`): Namespace `17a4f483c801496e92837c1b050c66e4` is currently commented out in `finance/wrangler.jsonc` (not bound live).
- Client Persistence: Local-first IndexedDB storage keying full budget snapshots per user ID, enabling immediate offline interaction and network reconnection syncing.

## 6. Build & Deployment Lifecycle

- Build Command: npm run build executes check-safe-serialization.js followed by vite build to verify payload safety and produce the static distribution in dist/client.
- Deploy Command: npm run deploy packages the bundle and deploys the Cloudflare Worker via wrangler deploy.
- Testing Suite: Comprehensive automated test runners validating calculation engines, security rules, and CAS restoration round-trips via node --test.
