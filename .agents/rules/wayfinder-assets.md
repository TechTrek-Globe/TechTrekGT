---
trigger: model_decision
description: Wayfinder image hierarchy, asset sourcing, and Things to Do data validation. Load for any Wayfinder POI, image, or asset work.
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
