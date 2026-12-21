---
trigger: always_on
---

# TechTrekGT Workspace Rules

## 0. MANDATORY PRE-FLIGHT AND POST-FLIGHT DOCUMENTATION MANDATE
FORBIDDEN: Do not search for, read, or generate ARCHITECTURE.md files. The architectural source of truth is strictly distributed across the docs/01_identity.md, docs/02_arch.md, docs/03_features.md, and docs/04_state.md files.

Universal Pre-Flight Documentation Rule (All Apps):
Before writing, editing, or generating any code, data, components, or migrations across any of the six applications (landing, finance, outpost, bourbon, wayfinder, bigworm) or root:
1. Read State and Architecture First: You MUST read root docs/04_state.md AND the target app's docs/04_state.md, docs/01_identity.md, docs/02_arch.md, and docs/03_features.md to confirm active state, runtime parameters, technical constraints, and implemented feature contracts.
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

## 5. Wayfinder Asset Management & Directory Standardization
* Strict Image Hierarchy: All images for the Wayfinder application MUST be stored locally following this exact path convention: public/Poland-2026/images/[city_name]/[category]/. Valid categories are limited to attractions, food, and markets (commercial hotel directories are deprecated; booked hotels live in private user data).
* Asset Sourcing via Google Places & Geoapify: When adding or modifying a POI, verify that a local image exists. If missing, write and execute a Node.js utility script that uses the Google Places API or Geoapify to download a high-quality venue photo and save it to the strict hierarchical folder. Never leave external image URLs in the data source.
* Global Image Migration Mandate: If you detect any images stored in legacy or root directories (e.g., public/images/), autonomously move the files to their correct city/category folders using Node.js file system commands, then update all data files and React components to reference the new paths.
* Critical: Validate Data Integrity for "Things to Do" Functionality
   Before activating the "Things to Do" feature, you MUST:
   1. Image URL Validation: Audit all image URLs to confirm they point to valid, local resources within the strict directory structure.
   2. Data Sanitization & Completeness: Verify that all required fields are populated (venue, date/time, location). Remove or replace incomplete entries.
   3. Production Safety Check: Ensure no debugging, placeholder code, or dead external image links remain.
   4. Action Mandate: If validation fails, fix the issue before marking the task complete.

---

## 6. External API Integration Rules & Mandatory Dual Verification (Google Places & Geoapify)
* Mandatory Dual-Verification Standard: All external API data ingestion for POIs (coordinates, addresses, venue existence, and metadata) MUST use dual verification across both Google Places API and Geoapify API. No single provider data may be committed without cross-provider validation.
* Google Places & Maps API (Primary Photos, Venue Details & Navigation):
  - API Keys: The Google Maps API key is stored as GOOGLE_MAPS_API_KEY / VITE_GOOGLE_MAPS_API_KEY in .dev.vars.
  - Fetching Data: Pass the key via headers/URL parameters when querying https://places.googleapis.com/v1/places:searchText (for venue data/photos) or Google Maps URL scheme for navigation.
* Geoapify API (Primary POI Generation & Geocoding):
  - API Keys: Access the Geoapify API key via GEOAPIFY_API_KEY in .dev.vars.
  - Zero Hallucination POI Generation: Whenever populating attractions, dining, or Christmas market locations for a city (e.g., Wrocław, Poznań, Kraków):
    1. Use Geoapify Places API (https://api.geoapify.com/v2/places) or Geocoding API to query real venues for the target city.
    2. Categories to query: tourism.sights, catering.restaurant, leisure.
    3. Cross-verify coordinates and address metadata against Google Places API results (calculating delta threshold < 250 meters).
    4. Save the dual-verified venue names, addresses, star ratings, and coordinates directly into the central data file (wayfinder/src/data/poland-2026.js).

---

## 7. eBay Sell API Protocol & Reference Mandate
* Mandatory Reference First: Whenever investigating, implementing, modifying, or troubleshooting any eBay API integration or issue in Outpost or Landing, you MUST ALWAYS consult outpost/docs/03_features.md (or docs/archive/ebay-apis-reference.md) FIRST before proposing or writing code.
* Core 6 eBay Sell API Areas:
  1. Inventory API: Listings and stock. Pull current stock levels, create item records, push custom HTML listing templates, and publish items as live fixed-price or auction offers.
  2. Fulfillment API: Post-sale logistics. Pull detailed buyer order information, process shipments, and upload tracking numbers.
  3. Finances API: Revenue and costs. Pull seller payout statuses, detailed breakdowns of order earnings, listing fees, buyer refunds, and shipping label costs.
  4. Analytics API: Performance metrics. Pull traffic reports on how often buyers view listings (filter=marketplace_ids:{EBAY_US},listing_ids:{...},date_range:[YYYYMMDD..YYYYMMDD] in Pacific Time T-1), track customer service metrics, and monitor seller standard profiles.
  5. Account API: Store foundation. Pull and configure overarching business policies for payments, returns, and fulfillment rules.
  6. Marketing API: Promoted listings. Pull data on ad campaigns and manage promotions/ad fees to increase item visibility.
* OAuth Scopes & Validation: Cross-reference requested endpoints with user permissions in ebay_oauth_tokens to ensure the required scope (e.g. sell.analytics.readonly, sell.inventory, sell.finances, sell.fulfillment) is granted.