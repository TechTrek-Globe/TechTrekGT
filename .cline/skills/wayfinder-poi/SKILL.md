---
name: wayfinder-poi
description: Wayfinder POI work in TechTrekGT. Use when adding or modifying Wayfinder points of interest, city guide data, venue images, Things to Do, or Google Places and Geoapify data ingestion.
---

# Wayfinder POI

## Asset hierarchy
- Images live locally at public/Poland-2026/images/[city_name]/[category]/. Valid categories: attractions, food, markets. Commercial hotel directories are deprecated; booked hotels live in private user data.
- Before referencing any local image path, inspect the asset folder to confirm the file exists on disk.
- If a POI image is missing, write and execute a Node.js utility using Google Places or Geoapify to download a high-quality venue photo into the strict folder. Never leave external image URLs in the data source.
- Images found in legacy or root directories (e.g. public/images/) get moved to the correct city/category folder and all references updated.

## Dual verification (mandatory)
- All external POI data (coordinates, addresses, venue existence, metadata) must be dual-verified across Google Places API and Geoapify API. No single-provider data committed without cross-validation; coordinate delta must be under 250 meters.
- Google Places: key GOOGLE_MAPS_API_KEY / VITE_GOOGLE_MAPS_API_KEY in .dev.vars; query https://places.googleapis.com/v1/places:searchText for venue data and photos.
- Geoapify: key GEOAPIFY_API_KEY in .dev.vars; Places API https://api.geoapify.com/v2/places or Geocoding API. Categories: tourism.sights, catering.restaurant, leisure.
- Save dual-verified names, addresses, star ratings, and coordinates into the central data file (wayfinder/src/data/poland-2026.js).
- Never print API key values to output, logs, or docs.

## Things to Do validation
Before activating Things to Do:
1. Audit all image URLs: valid local resources in the strict directory structure.
2. Verify required fields populated (venue, date/time, location); remove or replace incomplete entries.
3. No debugging, placeholder code, or dead external image links.
4. If validation fails, fix before marking the task complete.
