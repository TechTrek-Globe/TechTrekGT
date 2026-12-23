# TechTrekGT Workspace Rules

Global rules already cover: pure JS/no TypeScript, custom pushState router, no react-router/Redux/Zustand, cd into app before npm/Vite/Wrangler, deploy gate, PowerShell 5.1, no ARCHITECTURE.md, secret redaction. This file adds TechTrekGT specifics only. Wayfinder POI and Places/Geoapify rules live in the wayfinder-poi skill; eBay sync rules in the ebay-api-change skill.

## Context discipline (added 2026-12-23)
* One goal per task. When the goal changes or context passes roughly 80k tokens, compact (/smol) or hand off with /newtask instead of riding a huge context for hundreds of requests.
* Read targeted files and line ranges. Do not re-read a file already in context unless it changed on disk.
* Prefer search/grep to locate code over reading whole directories. Never read node_modules, dist, build, .wrangler, lockfiles, or minified output.
* Keep command output small: run targeted tests, tail long logs, and summarize results instead of dumping full output into context.

## 0. Pre-flight and post-flight documentation
Architectural source of truth is docs/01_identity.md, docs/02_arch.md, docs/03_features.md, docs/04_state.md per app. Six apps: landing, finance, outpost, bourbon, wayfinder, bigworm.

Before writing code, data, components, or migrations:
1. Read the target app's docs/04_state.md (required). Root docs/04_state.md only for cross-app work. docs/01_identity.md, 02_arch.md, 03_features.md only when the task touches what they govern or 04_state points to them. Do not re-read docs already in context unless changed on disk.
2. Outpost/Landing eBay work: review the Core eBay Sell APIs Reference in outpost/docs/03_features.md. Wayfinder POIs: use the wayfinder-poi skill.
3. Inspect the asset folder (public/ or src/assets/) before referencing any local file path.
4. Locate data at its source: centralized data files versus component files, modify at the source.

After source modifications:
1. Update the target app's docs/03_features.md and docs/04_state.md for new features, UI, state, database, or API changes.
2. Shared D1 schema, Central Gateway routes, SSO auth, or cross-app contracts: also update root docs/03_features.md and docs/04_state.md.
3. A task is not complete until documentation sync is done. No silent drift.

## 1. Architecture specifics
* Standalone apps, no root package.json. React 19, Vite 6, Tailwind 3.4. State: React Context and hooks only.
* Keep each app inside its base path (/finance/, /outpost/, /wayfinder/, /bourbon/): never pushState or redirect a subpath to root /.
* Structural changes (new directories, state providers, tables, routing): read root docs/02_arch.md and target app docs/02_arch.md first.

## 2. Backend, database, Cloudflare Workers
* API logic in each app's src/worker.js (Workers ESM) and functions/api/ (Pages-Functions style).
* D1: finance-os-db, outpost-db, wayfinder-db, plus shared personal-budget-db, each bound as env.DB per app wrangler.jsonc (see docs/04_state.md). Migrations go in the project's schema file. Mind single-writer SQLite limits on imports. D1 changes follow the d1-migration skill.
* Auth: shared SSO JWT secret, HttpOnly cookies only (credentials: 'include'). Never store auth tokens in localStorage.
* Local secrets in .dev.vars, never committed, never printed.

## 3. Build and deploy loop
* After source changes: cd into the app, npm run build. Build failure means the task is not complete; fix surgically and rebuild.
* Deploy (npm run deploy) only on implementation turns, never on read-only/audit/plan turns, never with a pending remote D1 migration. PowerShell 5.1: cd <app>; npm run build; if ($LASTEXITCODE -eq 0) { npm run deploy }
* Verify live after deploy with a real request; a green build is not verification. Report deployment status and Worker version/URL in the summary. Detail in the deploy-verify skill.

## 4. Auth, D1, and tenant invariants (added 2026-12-23)
* JWT payload userId/exp/tv only, never PII. Every authed request checks tv = users.token_version; password reset/change, email change, suspension, global logout increment token_version. Cookies HttpOnly/Secure/SameSite=Strict/Path=/, csrf_token double-submit, multi-cookie resolution via getAllTokensFromRequest, cookie plus Authorization header = 400, 401 purges stale cookie. First sign-in exempt from email verification; later unverified logins 403 EMAIL_VERIFICATION_REQUIRED.
* D1: positional ? bindings only. Short writes, no fetches inside transactions, env.DB.batch for multi-row, no interactive transactions. GETs are read-only: no DDL or writes on GET hot paths, isolate-scoped schema guards. Differential upserts, never INSERT OR REPLACE on indexed tables. Idempotency keys/cooldowns on sync and webhook paths. Migrations numbered, Time Travel bookmark before remote apply, PRAGMA foreign_key_check after, git add -f migration files.
* Tenant isolation: resolveLedgerAccess/agenda roles, unaffiliated = role none, cross-app admin isolation, deletion only via deleteUserAccount cascade.
* Test gate: run app test suite before deploy, report exact counts. Landing has no tests: build plus live check.
* Exceptions: Bourbon zero D1 (Sheet CSV, 300s edge cache). Bigworm is Docker/Guacamole. Landing gateway owns eBay OAuth scopes. Finance/Wayfinder SEND_EMAIL from noreply@techtrekgt.com.
