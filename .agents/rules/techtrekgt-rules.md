---
trigger: always_on
---

# TechTrekGT Workspace Rules

## 0. MANDATORY PRE-FLIGHT AND POST-FLIGHT DOCUMENTATION MANDATE
FORBIDDEN: Do not search for, read, or generate ARCHITECTURE.md files. The architectural source of truth is strictly distributed across the docs/01_identity.md, docs/02_arch.md, docs/03_features.md, and docs/04_state.md files.

Universal Pre-Flight Documentation Rule (All Apps):
Before writing, editing, or generating any code, data, components, or migrations across any of the six applications (landing, finance, outpost, bourbon, wayfinder, bigworm) or root:
1. Read State First, Rest On Demand (scoped 2026-12-23 for token cost): You MUST read the target app's docs/04_state.md. Read root docs/04_state.md only for cross-app work, and the target app's docs/01_identity.md, docs/02_arch.md, and docs/03_features.md only when the task touches identity, architecture, or feature contracts they govern, or when 04_state.md points to them. Do not re-read any doc already in context unless it changed on disk.
2. Consult Domain Integration Matrices: For Outpost and Landing eBay work, you MUST review the Core eBay Sell APIs Reference in outpost/docs/03_features.md. For Wayfinder POIs, verify dual-verification protocols in wayfinder/docs/03_features.md.
3. Inspect Asset Tree: You MUST inspect the workspace asset folder (public/ or src/assets/) to see which image files actually exist on disk before referencing any local file path.
4. Locate Data Files: Determine whether application data lives in centralized data files or inside component files, and modify data at its source.

Universal Post-Flight Documentation Rule (All Apps):
Immediately upon completing source code modifications across any application:
1. Update Local Features and State: You MUST update the target app's docs/03_features.md and docs/04_state.md to document all newly introduced features, UI components, state variables, database changes, or API endpoints.
2. Update Monorepo Root Docs: If changes touch shared D1 schema, Central Gateway routes, SSO auth, or cross-app contracts, you MUST also update root docs/03_features.md and root docs/04_state.md.
3. Zero Silent Drift: A task is NOT complete until documentation synchronization is fully executed.

---

## 1. Architecture & Navigation (Multi-App)
* No Root Manifest: The repository contains standalone apps (landing/, finance/, outpost/, bourbon/, wayfinder/, bigworm/). You MUST cd into the specific project directory before executing any npm, Vite, or Wrangler commands.
* Pure JavaScript (No TypeScript): The project uses pure JS/JSX (React 19, Vite 6, Tailwind 3.4). NEVER attempt to run tsc, enforce type-checking, or generate .ts/.tsx files.
* Custom SPA Routing: There is NO React Router. The apps use a hand-rolled client-side router (window.history.pushState + popstate). Do not import, install, or attempt to configure react-router-dom. Keep each app inside its own base path (/finance/, /outpost/, /wayfinder/, /bourbon/): never pushState or redirect a subpath to root /. There is no root package.json, so cd into the app directory before any npm, Vite, or Wrangler command.
* State Management: Use React Context and standard hooks (useState, useReducer) exclusively. Do not introduce Redux, Zustand, or other state libraries.

---

## 2. Backend, Database & Cloudflare Workers
* Worker Routing: API and request logic lives in each app's src/worker.js (Cloudflare Workers ESM format) and functions/api/ (Pages-Functions style endpoints).
* D1 Databases: Dedicated databases finance-os-db, outpost-db, and wayfinder-db plus the shared personal-budget-db, each bound as env.DB per app wrangler.jsonc (see docs/04_state.md). Write SQL migrations directly into the specific project's schema file. Be mindful of single-writer SQLite limits when designing data imports.
* Authentication: All React apps share a single SSO JWT secret. Sessions rely exclusively on HttpOnly cookies (credentials: 'include'). Never store auth tokens in localStorage.
* Local Secrets: Use .dev.vars for local environment variables during wrangler dev. Never commit .dev.vars to version control.

---

## 3. Mandatory Build & Deploy Loop

Automated Build Trigger (implementation turns only): Immediately upon completing source code modifications, cd into the target app directory and execute the production build (npm run build) using PowerShell.

Zero-Error Mandate: If the build fails (due to linting, unresolved imports, or bundle misconfigurations), the task is not complete. Surgically fix the regression and rebuild.

Deployment Execution (Gated): Run npm run deploy (wrangler deploy) ONLY on implementation turns. Never deploy on read-only diagnostic, scan, or audit turns, and NEVER deploy while a required remote D1 migration is still unapplied (wrangler d1 execute --remote requires explicit user approval first). Use PowerShell 5.1 gated syntax (no && chaining): cd <target-app-dir>; npm run build; if ($LASTEXITCODE -eq 0) { npm run deploy }

Verification: Confirm the deployment completes successfully. Log the deployment status or Cloudflare Worker URL in your final task summary.

---

## 4. Architectural Integrity & Documentation Sync

* Always Read First: Before proposing or executing any structural changes (new directories, state providers, database tables, or routing paths), you MUST read the root docs/02_arch.md and target app docs/02_arch.md to ensure your approach aligns with established system architecture.
* Mandatory Bidirectional Sync: Every code modification requires referencing docs before coding and updating docs immediately after coding across all six applications. Update local docs/03_features.md and docs/04_state.md for app-level changes, and root docs/ for platform infrastructure.
* No Silent Drift: Never leave documentation outdated. If a feature or state changes how the system works, document it immediately.

---

---

Domain rules live in separate model_decision files, loaded only when relevant: wayfinder-assets.md, places-dual-verification.md, ebay-sell-api.md (same folder). Context discipline: one goal per conversation, compact at milestones, targeted file and line-range reads, search over whole-directory reads, never read node_modules/dist/build/.wrangler/lockfiles/minified output, targeted tests and tailed logs.
