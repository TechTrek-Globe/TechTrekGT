# Wayfinder Poland 2026 Verified Stops Sync Plan

> Status: Draft implementation plan awaiting approval. No source code modified.
> Scope: `e:/TechTrekGT/wayfinder/` (Pure JS/JSX/ESM, React 19, Vite 6, Tailwind 3.4, custom `pushState` router, React Context + hooks).

## 1. Pre-Flight Audit Summary & Target Files

### Mandatory Documentation Reviewed
- `e:/TechTrekGT/docs/02_arch.md` and `e:/TechTrekGT/docs/04_state.md`
- `e:/TechTrekGT/wayfinder/docs/01_identity.md`, `02_arch.md`, `03_features.md`, and `04_state.md`

### Target Files for Stage 2 Implementation
- `e:/TechTrekGT/wayfinder/src/data/poland-2026.js`: Primary static POI catalog (`polandJourney.route[]` for `krakow`, `wroclaw`, `poznan`, `torun`, `gdansk`).
- `e:/TechTrekGT/wayfinder/src/components/city/CityFoodTab.jsx`: Renders `restaurantsDetailed`, `drinksDetailed`, and `cafesDetailed`. Needs optional rendering of `tripStatus`, `tripStatusLabel`, `hours`, and `tripNotes`.
- `e:/TechTrekGT/wayfinder/src/components/city/CityLgbtqTab.jsx`: Renders `city.lgbtq` (`barsAndClubs`, `cafesAndDining`, `communityAndCulture`). Needs optional rendering of `tripStatus` badges (critical for `CLOSED` venues Sikalafą and Cactus Club and `PARTIAL` venues), `hours`, `tripNotes`, and `address`/Directions links on `communityAndCulture` cards.
- `e:/TechTrekGT/wayfinder/src/components/city/CityMarketsTab.jsx`: Renders `city.markets`. Add optional `tripStatus` pill next to `vibe` and support `tripNotes` alongside existing `hours`/`tips`.
- `e:/TechTrekGT/wayfinder/src/components/MustSeeCard.jsx`: Renders `city.mustSee`. Add optional `tripStatus` badge when set on `sight`.
- `e:/TechTrekGT/wayfinder/src/components/CityPage.jsx`: Update quick city switcher (`L456-L465`) to preserve `/lgbtq` sub-page when switching cities (all 5 cities will have `city.lgbtq` once Toruń is added).
- `e:/TechTrekGT/wayfinder/src/utils/cityImages.js`: Register `town-hall-tower.jpg` and `gdansk-mariacka-street.jpg` in `attractionImages` and `getAttractionImage()`.
- `e:/TechTrekGT/wayfinder/scripts/verify-pois-dual-geo.mjs`: Extend `collectCityPois()` to also audit `city.lgbtq.barsAndClubs`, `city.lgbtq.cafesAndDining`, and `city.lgbtq.communityAndCulture` entries with coordinates/addresses.
- `e:/TechTrekGT/wayfinder/scripts/fetch-new-poi-images.mjs` (new helper script): Download and optimize local `.jpg` assets for the 21 net-new `mustSee` / `food` stops into `public/Poland-2026/images/[city]/[category]/`.
- Post-Flight Docs (Stage 2): `e:/TechTrekGT/wayfinder/docs/03_features.md` and `e:/TechTrekGT/wayfinder/docs/04_state.md`.

### Closed Venues & Mislabeled Entries Audit
All 4 permanently closed venues and 3 mislabeled/hijacked records were searched across `src/` and `functions/`:
- `LaF` (Plac Wolnica 7, Kazimierz, Kraków): **Absent** (0 removals; do not add).
- `Oberża Pod Dzwonkiem` (Garbary 54, Poznań): **Absent** (0 removals; do not add).
- `Bruderschaft` / `Bruderszaft` (ul. Długa 81, Main Town, Gdańsk): **Absent** (0 removals; do not add).
- `HAH Gdańsk` (ul. Malarzy 86B, Gdańsk): **Absent** (0 removals; do not add. Note: Wrocław's live `Beyond Music & Club (formerly HAH)` at Łaciarska 61 is distinct and kept/updated).
- `"Art Cafe"` in Toruń: **Absent** (replace cleanly with net-new `Projekt Nano`).
- Old address `Chmielna 101` for Cooltura: **Absent** (add Cooltura directly at `ul. Okopowa 7, Main Town, Gdańsk`).
- Hijacked URL `barstagiewna.pl` for Bar Mleczny Stągiewna: **Absent** (add Bar Mleczny Stągiewna with `websiteUrl: ""` so `CityFoodTab` falls back to Google Search and never links the hijacked domain).

### Stale Data Found in Existing `poland-2026.js` Entries (Fix In Place)
- Kraków `bar-mleczny-pod-temida`: Address is `ul. Grodzka 27` -> fix to `ul. Grodzka 43, Old Town, Kraków` and re-verify coordinates.
- Kraków `lgbtq.barsAndClubs` (`Lindo Bar`): Address is `ul. Sławkowska 11` -> fix to `ul. Sławkowska 23, Old Town, Kraków` and verify coordinates.
- Kraków `rynek-glowny` + `krakow.dates` + `krakow.quickReference.dates`: Market start date is `Nov 28` -> fix to `Nov 27, 2026 - Jan 1, 2027`.
- Kraków `maly-rynek`: Hours say `Late Nov - Dec 26 | Daily 11:00 AM - 9:00 PM` -> fix to `Nov 30, 2026 - Jan 3, 2027 | Fri-Sat 10:00-23:00, Sun-Mon 10:00-22:00 (craft stalls may close at 20:00)`.
- Wrocław `wroclaw-rynek` + `wroclaw.dates` + `wroclaw.quickReference.dates`: Market start is `Nov 21` and copy says `over 150 chalets` -> fix to `Nov 20, 2026 - Jan 7, 2027` and `~250 stalls`; populate missing `address` fields on all 3 Wrocław markets.
- Wrocław `setka-bar`: Labeled `24/7 PRL Retro Polish Vodka` -> fix to `Mon-Wed 13:00-00:00`, note main entrance `Kazimierza Wielkiego 50` (Leszczyńskiego 4 is back/corporate) and automatic 10% service charge for groups of 6+.
- Wrocław `lgbtq.communityAndCulture` (`Równe Miejsce`): Description cites old `ul. Kniaziewicza 28` -> fix to `ul. Władysława Łokietka 2/1, Wrocław (relocated Sept 2026)` with Mon/Wed drop-in and Tue event-only schedule.
- Poznań `poznan-plac-wolnosci` + `poznan.dates` + `poznan.quickReference.dates`: Start date is `Nov 21` -> fix to `Nov 20, 2026 - Jan 6, 2027`.
- Poznań `poznan-mtp`: Address is `Pawilon 12, Głogowska 14` and hours say `12:00 PM - 8:00 PM daily` -> fix to `ul. Głogowska 10, Poznań` and `Nov 14 - Dec 20, 2026 | Wed-Thu 15:00-21:00 (closed Mondays; no morning access Dec 9-10)`.
- Toruń `torun-rynek-staromiejski` + `torun.dates` + `torun.hours` + `torun.quickReference.dates`: Says `Nov 21 - Dec 21` and `Mon-Thu 12pm-9pm` -> fix to `Nov 20, 2026 - Jan 6, 2027` and `Thu 12:30-20:30` (plan after midday).
- Gdańsk `gdansk-tkacka`: Update title/details to `Great Armoury (Wielka Zbrojownia) & ul. Tkacka`, Thu & Sun 12:00-20:00, Fri-Sat 12:00-21:00, 19 indoor craft/art stalls, Zbrojownia na Święta après-ski (Smaki Pomorza was Nov 20-22 only). Preserve `id: "gdansk-tkacka"` for `marketImages` and deep-link integrity.
- Gdańsk `lgbtq.barsAndClubs` (`Red Light Pub`): Update address `ul. Piwna 28` -> `ul. Piwna 28/31, Main Town, Gdańsk` and add verified hours.

---

## 2. Schema & Category Mapping Decisions

### City Key Mapping (`polandJourney.route[].id`)
All 5 cities already exist in `polandJourney.route` with matching trip dates (`itineraryDates`, `startDate`, `endDate`):
- `krakow`: `Dec 4 - Dec 7, 2026` (Fri-Mon)
- `wroclaw`: `Dec 7 - Dec 9, 2026` (Mon-Wed)
- `poznan`: `Dec 9 - Dec 10, 2026` (Wed-Thu)
- `torun`: `Dec 10, 2026` (Thu Day Stop)
- `gdansk`: `Dec 10 - Dec 13, 2026` (Thu-Sun)

### Category Mapping to Existing Collections & `DrillDownFilters.jsx` Keys
`CityFoodTab.jsx` merges `restaurantsDetailed`, `drinksDetailed`, and `cafesDetailed` and filters strictly by `item.category` (`must-haves`, `local`, `cheap`, `expensive`, `steak`, `coffee-breakfast`, `pub-bars`, `vodka-house`, `brewery`). Do NOT invent new top-level filter categories so `DrillDownFilters.jsx` stays clean and backward-compatible:

| Dataset Category | Target Array in `poland-2026.js` | `category` Key (when applicable) | Notes |
|---|---|---|---|
| Christmas Markets & Sights (markets) | `city.markets[]` | N/A | Preserve existing `id`s so `marketImages` and `#hash` deep links remain intact. |
| Christmas Markets & Sights (sights) | `city.mustSee[]` | Descriptive string (e.g., `Panoramic Viewpoint`, `Historic Amber Street`) | Town Hall Tower (Kraków), Mariacka Street (Gdańsk). |
| Tavern Style (sit-down taverns) | `city.restaurantsDetailed[]` | `local` (or `must-haves` for existing `bamberka`, `karczma-spichrz`, `gdanski-bowke`; `expensive` for existing `piwnica-swidnicka`) | Keep existing items in their current array/id (`setka-bar` and `brovarnia-gdansk` stay in `drinksDetailed` to preserve bookmarks). |
| Tavern Style (milk bars / canteens) | `city.restaurantsDetailed[]` | `cheap` | Bar mleczny Pod Temidą, Jadłodajnia U Stasi, Bar Małgośka, Bar Mleczny Stągiewna. |
| Pub Style (bars / sports & British pubs) | `city.drinksDetailed[]` | `pub-bars` | Bull Pub, DutchPoint Kraków, Pub Felicita, RoyalPub, Pub Mentzen Toruń. |
| Pub Style (burgers / fish & chips bistros) | `city.restaurantsDetailed[]` | `local` or `cheap` (`categoryLabel: "Pub-Style Eats • ..."`) | Big Fish Bistro (`local`), Fat Bob Burger (`local`), Smash Burger and Belgian Fries (`cheap`), Rybka Na Wartkiej (`local`), SurfBurger (`local`). |
| LGBTQ+ & Nightlife / Cafes (clubs & bars) | `city.lgbtq.barsAndClubs[]` | `type` string | Includes Sikalafą and Cactus Club flagged `tripStatus: "closed"`, plus 100cznia, Cooltura, Pub Red Light, Józef K., etc. |
| LGBTQ+ & Nightlife / Cafes (cafes) | `city.lgbtq.cafesAndDining[]` | `type` string | Coffee Planet (Wrocław), Projekt Nano (Toruń). |
| LGBTQ+ & Nightlife / Cafes (community hubs) | `city.lgbtq.communityAndCulture[]` | `type` string | Równe Miejsce (Wrocław), Centrum Równik (Toruń). |

### Trip Status, Hours & Watchout Schema Extensions (Optional & Backward-Compatible)
Add 4 optional fields across POI entries (`markets`, `mustSee`, `restaurantsDetailed`, `drinksDetailed`, `cafesDetailed`, `lgbtq.*`):
- `tripStatus`: `'open' | 'partial' | 'closed'`
- `tripStatusLabel`: Short stay-specific label (e.g., `'Open all 4 days'`, `'Partial: Fri Dec 4 & Mon Dec 7 ONLY'`, `'CLOSED Dec 7-9 (Open Fri-Sat only)'`)
- `hours`: Verified stay hours (e.g., `'Fri-Sat 10:00-23:00, Sun-Mon 10:00-22:00'`)
- `tripNotes`: Practical watchouts (e.g., `'No restroom on site; dishes sell out early'`, `'Automatic 10% service charge for groups of 6+'`, `'Walk from Old Town: ul. Karmelicka tram reconstruction through Mar 2027'`).

UI Badge Styling Conventions (dark-mode Tailwind 3.4):
- `open`: `bg-emerald-500/15 text-emerald-300 border-emerald-400/35`
- `partial`: `bg-amber-500/15 text-amber-300 border-amber-400/40`
- `closed`: `bg-rose-500/20 text-rose-300 border-rose-400/50` plus dimmed card header/border styling on Sikalafą and Cactus Club so travelers immediately see they are closed during Mon-Wed Dec 7-9.
- Existing cards without these fields render identically with zero visual regression.

---

## 3. Per-City Add / Update / Remove Matrix

| City (Trip Dates) | Updates | Additions | Removals | Total Verified Stops |
|---|---:|---:|---:|---:|
| **Kraków** (Dec 4-7 · Fri-Mon) | 4 | 9 | 0 | 13 |
| **Wrocław** (Dec 7-9 · Mon-Wed) | 8 | 6 | 0 | 14 |
| **Poznań** (Dec 9-10 · Wed-Thu) | 4 | 3 | 0 | 7 |
| **Toruń** (Dec 10 · Thu Day Stop) | 2 | 5 | 0 | 7 |
| **Gdańsk** (Dec 10-13 · Thu-Sun) | 5 | 8 | 0 | 13 |
| **TOTAL** | **23** | **31** | **0** | **54** |

### Detailed Breakdown by City

#### 1. Kraków (4 Updates, 9 Additions, 0 Removals)
- **Update (4):**
  1. `markets` -> `rynek-glowny` (Nov 27 - Jan 1, Daily 10:00-20:00, ~100 stalls, best 17:00-20:00, St. Nicholas Dec 5-6; sync `krakow.dates` & `quickReference.dates`).
  2. `markets` -> `maly-rynek` (Nov 30 - Jan 3, Fri-Sat 10:00-23:00, Sun-Mon 10:00-22:00, craft stalls ~20:00, 64 stalls).
  3. `restaurantsDetailed` -> `bar-mleczny-pod-temida` (fix address `ul. Grodzka 27` -> `ul. Grodzka 43`, Daily 09:00-20:00, since 1992, pierogi ruskie 31 PLN).
  4. `lgbtq.barsAndClubs` -> `Lindo Bar` (add `id: "lindo-bar"`, fix address `ul. Sławkowska 11` -> `ul. Sławkowska 23`, Fri-Sat 16:00-04:00, Sun 16:00-01:00, Mon 16:00-02:00).
- **Add (9):**
  1. `mustSee` -> `town-hall-tower`: Town Hall Tower (Wieża Ratuszowa), `Rynek Główny 1`.
  2. `restaurantsDetailed` (`cheap`) -> `jadlodajnia-u-stasi`: Jadłodajnia U Stasi, `ul. Mikołajska 16` (`tripStatus: "partial"`, Fri Dec 4 & Mon Dec 7 ONLY).
  3. `restaurantsDetailed` (`local`) -> `restauracja-wrega`: Restauracja Wręga, `ul. Józefa 17`.
  4. `restaurantsDetailed` (`local`) -> `pod-aniolami`: Pod Aniołami, `ul. Grodzka 35`.
  5. `drinksDetailed` (`pub-bars`) -> `bull-pub`: Bull Pub, `ul. Mikołajska 2`.
  6. `drinksDetailed` (`pub-bars`) -> `dutchpoint-krakow`: DutchPoint Kraków, `ul. Karmelicka 3` (`tripStatus: "partial"`, Fri-Sun Dec 4-6 ONLY; tram construction note).
  7. `lgbtq.barsAndClubs` -> `club-papuga`: Club Papuga, `ul. Józefa Dietla 64` (`tripStatus: "partial"`, Fri-Sat Dec 4-5 ONLY).
  8. `lgbtq.barsAndClubs` -> `club-cabaret`: Club Cabaret (Teatr Cabaret), `ul. Krakowska 5` (`tripStatus: "partial"`, Fri-Sun Dec 4-6; ticketed dinner-theater; Fri sold out).
  9. `lgbtq.barsAndClubs` -> `slay-space`: Slay Space, `Bulwar Kurlandzki (vis-à-vis ul. Podgórska 16)` (`tripStatus: "partial"`, Fri-Sat Dec 4-5 ONLY).

#### 2. Wrocław (8 Updates, 6 Additions, 0 Removals)
- **Update (8):**
  1. `markets` -> `wroclaw-rynek` (Nov 20 - Jan 7, Daily 10:00-21:00, ~250 stalls, cash-only stall note, add `address`; sync `wroclaw.dates` & `quickReference.dates`).
  2. `markets` -> `wroclaw-plac-solny` (Daily 10:00-21:00, add `address`).
  3. `markets` -> `wroclaw-swidnicka` (Daily 10:00-21:00, add `address`).
  4. `restaurantsDetailed` -> `piwnica-swidnicka` (Mon-Wed 12:00-24:00, dating to 1273, on-site brewery).
  5. `drinksDetailed` -> `setka-bar` (remove stale `24/7` label; Mon-Wed 13:00-00:00, main entrance `Kazimierza Wielkiego 50`, 10% service charge 6+).
  6. `lgbtq.barsAndClubs` -> `Surowiec` (add `id: "surowiec"`, `tripStatus: "partial"`, Tue 19:00-23:00, Wed 19:00-00:00, Mon likely closed, not wheelchair accessible).
  7. `lgbtq.barsAndClubs` -> `Beyond Music Club` (add `id: "beyond-music-club"`, `tripStatus: "partial"`, Mon Dec 7 ONLY 23:00-04:00/05:30, YOEO MONDAY party).
  8. `lgbtq.communityAndCulture` -> `Równe Miejsce` (add `id: "rowne-miejsce"`, fix address to `ul. Władysława Łokietka 2/1` relocated Sept 2026, `tripStatus: "partial"`, Mon & Wed 15:00-19:00 drop-in, Tue event only).
- **Add (6):**
  1. `restaurantsDetailed` (`local`) -> `szynkarnia`: Szynkarnia, `ul. Świętego Antoniego 15` (17 taps + bistro, podpłomyki/schabowy/ribs; does NOT serve pierogi or golonka).
  2. `restaurantsDetailed` (`local`) -> `big-fish-bistro`: Big Fish Bistro, `Przejście Garncarskie 8` (also runs market stall Domek 465).
  3. `drinksDetailed` (`pub-bars`) -> `pub-felicita`: Pub Felicita, `Plac Solny 16`.
  4. `lgbtq.barsAndClubs` -> `sikalafa`: Sikalafą, `Ruska 46C` (`tripStatus: "closed"`, Fri-Sat only 19:00-03:00).
  5. `lgbtq.cafesAndDining` -> `coffee-planet`: Coffee Planet, `Księcia Witolda 60/3` (reopened Aug 2026, wheelchair accessible, Tue Karaoke, Wed Quiz).
  6. `lgbtq.barsAndClubs` -> `cactus-club`: Cactus Club, `Aleksandra Zelwerowicza 18A` (`tripStatus: "closed"`, Thu-Sun only from 21:00).

#### 3. Poznań (4 Updates, 3 Additions, 0 Removals)
- **Update (4):**
  1. `markets` -> `poznan-stary-rynek` (Nov 21 - Jan 6, Daily 11:00-21:00, ice rink + 19th-century carousel, clarify Ferris wheel is at Plac Wolności & MTP, Thu Dec 10 Silent Disco on Ice 17:00-21:00, add `address`).
  2. `markets` -> `poznan-plac-wolnosci` (Nov 20 - Jan 6, Daily 11:00-21:00, 33m Ferris wheel 30 PLN/ride + rollercoaster, add `address`; sync `poznan.dates` & `quickReference.dates`).
  3. `markets` -> `poznan-mtp` (fix address to `ul. Głogowska 10`, Nov 14 - Dec 20, Wed-Thu 15:00-21:00, closed Mon, no morning access Dec 9-10, second Ferris wheel, Booster ride, 16 m tree, Thu karaoke).
  4. `restaurantsDetailed` -> `bamberka` (12:00-21:00 Google / 10:00-23:00 website, confirm past 21:00, since 1972).
- **Add (3):**
  1. `restaurantsDetailed` (`local`) -> `restauracja-rynek-95`: Restauracja Rynek 95, `Stary Rynek 95` (30-90 min wait warning, reserve ahead; pork knuckle in beer not on May 2026 menu).
  2. `drinksDetailed` (`pub-bars`) -> `royalpub-poznan`: RoyalPub, `Święty Marcin 71`.
  3. `restaurantsDetailed` (`local`) -> `fat-bob-burger`: Fat Bob Burger, `Kramarska 21`.

#### 4. Toruń (2 Updates, 5 Additions, 0 Removals)
- **Update (2):**
  1. `markets` -> `torun-rynek-staromiejski` (Nov 20 - Jan 6, Thu 12:30-20:30, ~100 exhibitors, plan after midday; sync `torun.dates`, `torun.hours`, `quickReference.dates`).
  2. `restaurantsDetailed` -> `karczma-spichrz` (preserve `id: "karczma-spichrz"` for `#karczma-spichrz` deep-link; update title to `Restauracja Spichrz`, Thu 13:00-22:00 à la carte, Żur Kujawski, handmade pierogi, roast duck).
- **Add (5 + new `torun.lgbtq` section):**
  1. `restaurantsDetailed` (`local`) -> `pod-modrym-fartuchem`: Gospoda Pod Modrym Fartuchem, `Rynek Nowomiejski 8`.
  2. `restaurantsDetailed` (`cheap`) -> `bar-malgoska`: Bar Małgośka, `Szczytna 10/12` (closes 17:00; soups 11 PLN, schabowy dinner 36 PLN).
  3. `drinksDetailed` (`pub-bars`) -> `pub-mentzen-torun`: Pub Mentzen Toruń, `Rynek Staromiejski 36/38` (`tripStatus: "partial"`, Thu 16:00-23:00, closed for lunch).
  4. `restaurantsDetailed` (`cheap`) -> `smash-burger-torun`: Smash Burger and Belgian Fries, `Szewska 25` (no restroom or table service).
  5. `torun.lgbtq` (new object matching existing city `lgbtq` schema; lights up Safe Spaces tab in `CityPage.jsx`):
     - `cafesAndDining` -> `projekt-nano`: Projekt Nano, `Podmurna 14` (Daily 10:00-19:30, 4.9/5).
     - `communityAndCulture` -> `centrum-rownik`: Centrum Równik, `Mostowa 9/41` (local LGBTQ+ community hub; overview explicitly notes Toruń has 0 dedicated gay bars).

#### 5. Gdańsk (5 Updates, 8 Additions, 0 Removals)
- **Update (5 + `lgbtq.overview` note):**
  1. `markets` -> `gdansk-targ-weglowy` (Thu & Sun 12:00-20:00, Fri-Sat 12:00-21:00, Nov 20 - Dec 23, free entry, 30 PLN refundable mug deposit, add `address`).
  2. `markets` -> `gdansk-tkacka` (preserve `id: "gdansk-tkacka"`; title `Great Armoury (Wielka Zbrojownia) & ul. Tkacka`, Thu & Sun 12:00-20:00, Fri-Sat 12:00-21:00, 19 indoor craft/art stalls, Zbrojownia na Święta après-ski; Smaki Pomorza was Nov 20-22 only).
  3. `restaurantsDetailed` -> `gdanski-bowke` (Thu & Sun 12:00-21:30, Fri-Sat 12:00-22:00).
  4. `drinksDetailed` -> `brovarnia-gdansk` (Thu 13:00-22:00, Fri-Sat 13:00-23:00, Sun 13:00-21:30, weekend reservations by phone only).
  5. `lgbtq.barsAndClubs` -> `Pub Red Light` (add `id: "pub-red-light"`, fix address `ul. Piwna 28` -> `ul. Piwna 28/31`, Thu & Sun 14:00-02:00, Fri-Sat 14:00-02:50).
  - Also update `gdansk.lgbtq.overview` with the city note: HAH Gdańsk is permanently closed with no in-city successor; closest dedicated LGBTQ+ club is Joy Club Sopot (`ul. Armii Krajowej 111, Sopot`, open Fri-Sat from 22:00 via 20-min SKM train).
- **Add (8):**
  1. `mustSee` -> `gdansk-mariacka-street`: Mariacka Street, `ul. Mariacka, Main Town, Gdańsk` (24/7 public street).
  2. `restaurantsDetailed` (`local`) -> `restauracja-dominikanska`: Restauracja Dominikańska, `Garbary 2/4`.
  3. `restaurantsDetailed` (`cheap`) -> `bar-mleczny-stagiewna`: Bar Mleczny Stągiewna, `Stągiewna 15` (closes 18:00; `websiteUrl: ""` - NEVER link `barstagiewna.pl`).
  4. `restaurantsDetailed` (`local`) -> `rybka-na-wartkiej`: Rybka Na Wartkiej, `Wartka 5`.
  5. `restaurantsDetailed` (`local`) -> `surfburger-gdansk`: SurfBurger (SurfBurger & OMG SMASSSH), `Garncarska 30`.
  6. `lgbtq.barsAndClubs` -> `100cznia-gdansk`: 100cznia, `ul. Księdza Jerzego Popiełuszki 5 (winter: 100cznia Inside at Malarzy 86 & Building 31B)` (ice rink opens Dec 5; Gdańsk Queer Carnival at nearby Plenum, Elektryków 1/4).
  7. `lgbtq.barsAndClubs` -> `cooltura-gdansk`: Cooltura Chmielna 101 (Cooltura Okopowa 7), `ul. Okopowa 7, Main Town, Gdańsk (relocated from Chmielna 101)`.
  8. `lgbtq.barsAndClubs` -> `jozef-k-gdansk`: Józef K., `ul. Piwna 1/2`.

---

## 4. Coordinate Dual-Verification & Local Image Gaps

### Coordinate Dual-Verification Gap (`< 250m` Geoapify + Google Places)
- **Total venues requiring coordinate lookup/re-verification:** **36** (31 net-new stops + `Centrum Równik` + 4 existing address/coord fixes: `bar-mleczny-pod-temida`, `Lindo Bar`, `Równe Miejsce`, `Pub Red Light`; plus re-check `poznan-mtp` at Głogowska 10).
- **Current Blocker:** `wayfinder/.dev.vars` contains `GEOAPIFY_API_KEY`, `GOOGLE_MAPS_API_KEY`, and `VITE_GOOGLE_MAPS_API_KEY`, but **no** `GOOGLE_PLACES_SERVER_KEY`. Per `wayfinder/docs/04_state.md` Section 16.22, `GOOGLE_MAPS_API_KEY` has HTTP Referer restrictions that return `HTTP 403 PERMISSION_DENIED` from Node.js CLI runs of `scripts/verify-pois-dual-geo.mjs`.
- **Stage 2 Action:** Before committing new coordinates to `poland-2026.js`, provision an IP-scoped/unrestricted `GOOGLE_PLACES_SERVER_KEY` in `wayfinder/.dev.vars` so `node scripts/verify-pois-dual-geo.mjs --write` passes dual Geoapify + Google Places `< 250m` verification on all new and updated venues (including `city.lgbtq` venues after extending `collectCityPois()`).

### Local Image Gaps (`public/Poland-2026/images/[city]/[category]/`)
- **21 local `.jpg` files must be downloaded and saved** (no external URLs permitted in `poland-2026.js`):
  - **Kraków (6):** `krakow/attractions/town-hall-tower.jpg`, `krakow/food/jadlodajnia-u-stasi.jpg`, `krakow/food/restauracja-wrega.jpg`, `krakow/food/pod-aniolami.jpg`, `krakow/food/bull-pub.jpg`, `krakow/food/dutchpoint-krakow.jpg`.
  - **Wrocław (3):** `wroclaw/food/szynkarnia.jpg`, `wroclaw/food/big-fish-bistro.jpg`, `wroclaw/food/pub-felicita.jpg`.
  - **Poznań (3):** `poznan/food/restauracja-rynek-95.jpg`, `poznan/food/royalpub-poznan.jpg`, `poznan/food/fat-bob-burger.jpg`.
  - **Toruń (4):** `torun/food/pod-modrym-fartuchem.jpg`, `torun/food/bar-malgoska.jpg`, `torun/food/pub-mentzen-torun.jpg`, `torun/food/smash-burger-torun.jpg`.
  - **Gdańsk (5):** `gdansk/attractions/gdansk-mariacka-street.jpg`, `gdansk/food/restauracja-dominikanska.jpg`, `gdansk/food/bar-mleczny-stagiewna.jpg`, `gdansk/food/rybka-na-wartkiej.jpg`, `gdansk/food/surfburger-gdansk.jpg`.
- **LGBTQ+ Cards:** `CityLgbtqTab.jsx` renders text cards (no per-card `<img>`), so the 10 net-new LGBTQ+ venue cards do not require individual image files. For `torun.lgbtq.imageUrl`, either reuse `/wayfinder/Poland-2026/images/torun/attractions/torun-ratusz-staromiejski.jpg` or fetch `torun/attractions/lgbtq-torun.jpg`.
- **Acquisition Strategy:** Execute `scripts/fetch-new-poi-images.mjs` using Google Places Photos v1 (with `GOOGLE_PLACES_SERVER_KEY`), converting to compressed `.jpg` files within the strict directory hierarchy, and add graceful image `onError` fallback handling in `CityFoodTab.jsx`.

---

## 5. Stage 2 Execution & Verification Steps (After Approval)

1. Confirm `GOOGLE_PLACES_SERVER_KEY` is present in `e:/TechTrekGT/wayfinder/.dev.vars`.
2. Extend `scripts/verify-pois-dual-geo.mjs` to include `city.lgbtq` venue arrays and run `fetch-new-poi-images.mjs` to populate the 21 local `.jpg` files.
3. Update `src/data/poland-2026.js` with all 23 in-place updates, 31 net-new additions, `torun.lgbtq`, and `gdansk.lgbtq.overview` note; run `node scripts/verify-pois-dual-geo.mjs --write` to confirm `< 250m` dual-verification and `0` image path issues.
4. Update `src/utils/cityImages.js`, `src/components/CityPage.jsx`, `src/components/city/CityFoodTab.jsx`, `src/components/city/CityLgbtqTab.jsx`, `src/components/city/CityMarketsTab.jsx`, and `src/components/MustSeeCard.jsx` to surface `tripStatus` badges, `hours`, and `tripNotes`.
5. Run data-integrity audit confirming:
   - 0 occurrences of `LaF`, `Oberża Pod Dzwonkiem`, `Bruderschaft`, `Bruderszaft`, `HAH Gdańsk`, `Art Cafe`, `Chmielna 101`, or `barstagiewna.pl`.
   - 0 external `http(s)://` image paths and 0 missing local image files.
   - All existing `#hash` deep-link targets (`#karczma-spichrz`, `#gdansk-tkacka`, `#rynek-glowny`, etc.) intact.
6. Update post-flight docs: `e:/TechTrekGT/wayfinder/docs/03_features.md` and `e:/TechTrekGT/wayfinder/docs/04_state.md`.
7. Build and deploy from `e:/TechTrekGT/wayfinder/` in PowerShell:
   - `npm run build` (must succeed with zero errors).
   - `npm run deploy` (must deploy cleanly to Cloudflare Workers and verify live URL).
