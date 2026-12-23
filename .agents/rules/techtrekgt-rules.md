---
trigger: always_on
---

# TechTrekGT Workspace Rules

Global GEMINI.md covers surgical edits, whitespace, edit recovery, missing context, typography, secret redaction, ignore list. Domain rules load on demand from this folder: wayfinder-assets.md, places-dual-verification.md, ebay-sell-api.md.

Context discipline: one goal per conversation, compact at milestones, targeted file and line-range reads, search over whole-directory reads, never read node_modules/dist/build/.wrangler/lockfiles/minified output, targeted tests and tailed logs.

## Documentation
Source of truth is docs/01_identity.md, 02_arch.md, 03_features.md, 04_state.md per app. Never ARCHITECTURE.md. Six apps: landing, finance, outpost, bourbon, wayfinder, bigworm.
Before code, data, components, or migrations:
1. Read target app docs/04_state.md (required). Root 04_state only for cross-app work; 01/02/03 only when the task touches what they govern or 04_state points there. No re-reading docs already in context unless changed.
2. Outpost/Landing eBay: Core eBay Sell APIs Reference in outpost/docs/03_features.md. Wayfinder POIs: dual-verification rules in this folder.
3. Inspect asset folder (public/ or src/assets/) before referencing local paths.
4. Modify data at its source: centralized data files versus components.
After modifications: update target app 03_features.md and 04_state.md; shared D1, gateway, SSO, or cross-app contracts also root docs. No silent drift; task incomplete until docs sync done.
Structural changes: read root and target app docs/02_arch.md first.

## Architecture
Standalone apps, no root package.json: cd into app before npm/Vite/Wrangler. Pure JS/JSX, React 19, Vite 6, Tailwind 3.4, never TypeScript or tsc. Hand-rolled pushState/popstate router, no react-router-dom. React Context and hooks only, no Redux/Zustand. Keep each app in its base path (/finance/, /outpost/, /wayfinder/, /bourbon/), never redirect subpath to root /.

## Backend and D1
API in src/worker.js (Workers ESM) and functions/api/. D1: finance-os-db, outpost-db, wayfinder-db, shared personal-budget-db, env.DB per wrangler.jsonc. Migrations in project schema file; mind single-writer SQLite limits. Shared SSO JWT, HttpOnly cookies only, never localStorage tokens. Secrets in .dev.vars, never committed or printed.

## Build and deploy
Implementation turns only: cd <app>; npm run build; if ($LASTEXITCODE -eq 0) { npm run deploy }. Build failure means task incomplete. Never deploy on read-only/audit/plan turns or with pending remote D1 migration (remote execute needs explicit approval). Verify live after deploy; log status and Worker version/URL.

## Auth, D1, and tenant invariants (added 2026-12-23)
JWT payload userId/exp/tv only, never PII. Every authed request checks tv = users.token_version; password reset/change, email change, suspension, global logout increment token_version. Cookies HttpOnly/Secure/SameSite=Strict/Path=/, csrf_token double-submit, multi-cookie resolution via getAllTokensFromRequest, cookie plus Authorization header = 400, 401 purges stale cookie. First sign-in exempt from email verification; later unverified logins 403 EMAIL_VERIFICATION_REQUIRED.
D1: positional ? bindings only. Short writes, no fetches inside transactions, env.DB.batch for multi-row, no interactive transactions. GETs read-only: no DDL/writes on GET hot paths, isolate-scoped schema guards. Differential upserts, never INSERT OR REPLACE on indexed tables. Idempotency keys/cooldowns on sync/webhook paths. Migrations numbered, Time Travel bookmark before remote apply, PRAGMA foreign_key_check after, git add -f migration files.
Tenant isolation: resolveLedgerAccess/agenda roles, unaffiliated = role none, cross-app admin isolation, deletion only via deleteUserAccount cascade.
Test gate: run app test suite before deploy, report exact counts. Landing has no tests: build plus live check.
Exceptions: Bourbon zero D1 (Sheet CSV, 300s edge cache). Bigworm Docker/Guacamole. Landing gateway owns eBay OAuth scopes. Finance/Wayfinder SEND_EMAIL from noreply@techtrekgt.com.
