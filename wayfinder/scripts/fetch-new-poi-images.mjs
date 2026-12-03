// Fetch dual-verified coordinates (Geoapify + Google Places < 250m) and local JPEG images
// for new/updated Poland 2026 POI stops.
// Usage: node scripts/fetch-new-poi-images.mjs [--fetch-images]

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const CITY_CENTERS = {
  krakow: { name: 'Kraków', lat: 50.0614, lng: 19.9366 },
  wroclaw: { name: 'Wrocław', lat: 51.1097, lng: 17.0319 },
  poznan: { name: 'Poznań', lat: 52.4082, lng: 16.9335 },
  torun: { name: 'Toruń', lat: 53.0102, lng: 18.6048 },
  gdansk: { name: 'Gdańsk', lat: 54.3487, lng: 18.6531 },
};

const TARGET_STOPS = [
  // Kraków
  { cityId: 'krakow', id: 'town-hall-tower', name: 'Town Hall Tower Wieża Ratuszowa', addr: 'Rynek Główny 1', img: 'krakow/attractions/town-hall-tower.jpg' },
  { cityId: 'krakow', id: 'bar-mleczny-pod-temida', name: 'Bar mleczny Pod Temidą', addr: 'ul. Grodzka 43', img: null },
  { cityId: 'krakow', id: 'jadlodajnia-u-stasi', name: 'Jadłodajnia U Stasi', addr: 'ul. Mikołajska 16', img: 'krakow/food/jadlodajnia-u-stasi.jpg' },
  { cityId: 'krakow', id: 'restauracja-wrega', name: 'Restauracja Wręga', addr: 'ul. Józefa 17', img: 'krakow/food/restauracja-wrega.jpg' },
  { cityId: 'krakow', id: 'pod-aniolami', name: 'Pod Aniołami', addr: 'ul. Grodzka 35', img: 'krakow/food/pod-aniolami.jpg' },
  { cityId: 'krakow', id: 'bull-pub', name: 'Bull Pub', addr: 'ul. Mikołajska 2', img: 'krakow/food/bull-pub.jpg' },
  { cityId: 'krakow', id: 'dutchpoint-krakow', name: 'DutchPoint Kraków', addr: 'ul. Karmelicka 3', img: 'krakow/food/dutchpoint-krakow.jpg' },
  { cityId: 'krakow', id: 'lindo-bar', name: 'Lindo Bar', addr: 'ul. Sławkowska 23', img: null },
  { cityId: 'krakow', id: 'club-papuga', name: 'Club Papuga', addr: 'ul. Józefa Dietla 64', img: null },
  { cityId: 'krakow', id: 'club-cabaret', name: 'Teatr Cabaret Club Cabaret', addr: 'ul. Krakowska 5', img: null },
  { cityId: 'krakow', id: 'slay-space', name: 'Slay Space', addr: 'Bulwar Kurlandzki Podgórska 16', img: null },

  // Wrocław
  { cityId: 'wroclaw', id: 'szynkarnia', name: 'Szynkarnia', addr: 'ul. Świętego Antoniego 15', img: 'wroclaw/food/szynkarnia.jpg' },
  { cityId: 'wroclaw', id: 'big-fish-bistro', name: 'Big Fish Bistro', addr: 'Przejście Garncarskie 8', img: 'wroclaw/food/big-fish-bistro.jpg' },
  { cityId: 'wroclaw', id: 'pub-felicita', name: 'Pub Felicita', addr: 'Plac Solny 16', img: 'wroclaw/food/pub-felicita.jpg' },
  { cityId: 'wroclaw', id: 'sikalafa', name: 'Sikalafą', addr: 'Ruska 46C', img: null },
  { cityId: 'wroclaw', id: 'coffee-planet', name: 'Coffee Planet', addr: 'Księcia Witolda 60/3', img: null },
  { cityId: 'wroclaw', id: 'cactus-club', name: 'Cactus Club', addr: 'Aleksandra Zelwerowicza 18A', img: null },
  { cityId: 'wroclaw', id: 'rowne-miejsce', name: 'Równe Miejsce', addr: 'ul. Władysława Łokietka 2/1', img: null },

  // Poznań
  { cityId: 'poznan', id: 'poznan-mtp', name: 'Międzynarodowe Targi Poznańskie', addr: 'ul. Głogowska 10', img: null },
  { cityId: 'poznan', id: 'restauracja-rynek-95', name: 'Restauracja Rynek 95', addr: 'Stary Rynek 95', img: 'poznan/food/restauracja-rynek-95.jpg' },
  { cityId: 'poznan', id: 'royalpub-poznan', name: 'RoyalPub', addr: 'Święty Marcin 71', img: 'poznan/food/royalpub-poznan.jpg' },
  { cityId: 'poznan', id: 'fat-bob-burger', name: 'Fat Bob Burger', addr: 'Kramarska 21', img: 'poznan/food/fat-bob-burger.jpg' },

  // Toruń
  { cityId: 'torun', id: 'pod-modrym-fartuchem', name: 'Gospoda Pod Modrym Fartuchem', addr: 'Rynek Nowomiejski 8', img: 'torun/food/pod-modrym-fartuchem.jpg' },
  { cityId: 'torun', id: 'bar-malgoska', name: 'Bar Małgośka', addr: 'Szczytna 10/12', img: 'torun/food/bar-malgoska.jpg' },
  { cityId: 'torun', id: 'pub-mentzen-torun', name: 'Pub Mentzen Toruń', addr: 'Rynek Staromiejski 36/38', img: 'torun/food/pub-mentzen-torun.jpg' },
  { cityId: 'torun', id: 'smash-burger-torun', name: 'Smash Burger and Belgian Fries', addr: 'Szewska 25', img: 'torun/food/smash-burger-torun.jpg' },
  { cityId: 'torun', id: 'projekt-nano', name: 'Projekt Nano', addr: 'Podmurna 14', img: 'torun/attractions/lgbtq-torun.jpg' },
  { cityId: 'torun', id: 'centrum-rownik', name: 'Centrum Równik', addr: 'Mostowa 9/41', img: null },

  // Gdańsk
  { cityId: 'gdansk', id: 'gdansk-mariacka-street', name: 'Mariacka Street ul. Mariacka', addr: 'ul. Mariacka', img: 'gdansk/attractions/gdansk-mariacka-street.jpg' },
  { cityId: 'gdansk', id: 'restauracja-dominikanska', name: 'Restauracja Dominikańska', addr: 'Garbary 2/4', img: 'gdansk/food/restauracja-dominikanska.jpg' },
  { cityId: 'gdansk', id: 'bar-mleczny-stagiewna', name: 'Bar Mleczny Stągiewna', addr: 'Stągiewna 15', img: 'gdansk/food/bar-mleczny-stagiewna.jpg' },
  { cityId: 'gdansk', id: 'rybka-na-wartkiej', name: 'Rybka Na Wartkiej', addr: 'Wartka 5', img: 'gdansk/food/rybka-na-wartkiej.jpg' },
  { cityId: 'gdansk', id: 'surfburger-gdansk', name: 'SurfBurger', addr: 'Garncarska 30', img: 'gdansk/food/surfburger-gdansk.jpg' },
  { cityId: 'gdansk', id: '100cznia-gdansk', name: '100cznia', addr: 'ul. Księdza Jerzego Popiełuszki 5', img: null },
  { cityId: 'gdansk', id: 'cooltura-gdansk', name: 'Cooltura Okopowa 7', addr: 'ul. Okopowa 7', img: null },
  { cityId: 'gdansk', id: 'pub-red-light', name: 'Pub Red Light', addr: 'ul. Piwna 28/31', img: null },
  { cityId: 'gdansk', id: 'jozef-k-gdansk', name: 'Józef K.', addr: 'ul. Piwna 1/2', img: null },
];

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function loadDevVars() {
  const vars = {};
  const raw = await fs.readFile(path.join(ROOT, '.dev.vars'), 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#') || !t.includes('=')) continue;
    const eq = t.indexOf('=');
    vars[t.slice(0, eq).trim()] = t.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
  }
  return vars;
}

async function queryGoogle(query, center, key) {
  const res = await fetch('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': key,
      'X-Goog-FieldMask': 'places.displayName,places.formattedAddress,places.location,places.photos,places.websiteUri,places.rating,places.userRatingCount',
    },
    body: JSON.stringify({
      textQuery: query,
      locationBias: {
        circle: { center: { latitude: center.lat, longitude: center.lng }, radius: 15000 },
      },
      maxResultCount: 3,
    }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Google ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return (data.places || []).filter((p) => p.location).map((p) => ({
    name: p.displayName?.text || '',
    address: p.formattedAddress || '',
    lat: p.location.latitude,
    lng: p.location.longitude,
    websiteUri: p.websiteUri || '',
    rating: p.rating || null,
    ratingCount: p.userRatingCount || null,
    photoName: p.photos?.[0]?.name || null,
  }));
}

async function queryGeoapify(stop, center, key) {
  const candidates = [];
  const pUrl = new URL('https://api.geoapify.com/v2/places');
  pUrl.searchParams.set('name', stop.name.split('(')[0].trim());
  pUrl.searchParams.set('filter', `circle:${center.lng},${center.lat},15000`);
  pUrl.searchParams.set('limit', '3');
  pUrl.searchParams.set('apiKey', key);
  const pRes = await fetch(pUrl, { signal: AbortSignal.timeout(8000) }).catch(() => null);
  if (pRes?.ok) {
    const pd = await pRes.json();
    for (const f of pd.features || []) {
      const c = f.geometry?.coordinates;
      if (c?.length >= 2) {
        candidates.push({ src: 'places', name: f.properties?.name || '', address: f.properties?.formatted || '', lat: c[1], lng: c[0] });
      }
    }
  }
  for (const text of [`${stop.addr}, ${center.name}, Poland`, `${stop.name}, ${center.name}, Poland`]) {
    const gUrl = new URL('https://api.geoapify.com/v1/geocode/search');
    gUrl.searchParams.set('text', text);
    gUrl.searchParams.set('filter', `circle:${center.lng},${center.lat},25000`);
    gUrl.searchParams.set('bias', `proximity:${center.lng},${center.lat}`);
    gUrl.searchParams.set('limit', '3');
    gUrl.searchParams.set('apiKey', key);
    const gRes = await fetch(gUrl, { signal: AbortSignal.timeout(8000) }).catch(() => null);
    if (gRes?.ok) {
      const gd = await gRes.json();
      for (const f of gd.features || []) {
        const c = f.geometry?.coordinates;
        if (c?.length >= 2) {
          candidates.push({ src: 'geocode', name: f.properties?.name || f.properties?.street || '', address: f.properties?.formatted || '', lat: c[1], lng: c[0] });
        }
      }
    }
  }
  return candidates;
}

async function downloadPhoto(photoName, destRel, key) {
  const dest = path.join(ROOT, 'public', 'Poland-2026', 'images', destRel);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  try {
    await fs.access(dest);
    return { status: 'exists', destRel };
  } catch {}
  const url = `https://places.googleapis.com/v1/${photoName}/media?maxWidthPx=800&key=${encodeURIComponent(key)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Photo HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(dest, buf);
  return { status: 'downloaded', destRel, kb: Math.round((buf.length / 1024) * 10) / 10 };
}

async function main() {
  const fetchImages = process.argv.includes('--fetch-images');
  const vars = await loadDevVars();
  const geoKey = vars.GEOAPIFY_API_KEY;
  const gKey = process.env.GOOGLE_PLACES_SERVER_KEY || vars.GOOGLE_PLACES_SERVER_KEY;
  if (!geoKey || !gKey) throw new Error('Missing GEOAPIFY_API_KEY or GOOGLE_PLACES_SERVER_KEY');

  const out = [];
  for (const stop of TARGET_STOPS) {
    const center = CITY_CENTERS[stop.cityId];
    const q = `${stop.name}, ${stop.addr}, ${center.name}, Poland`;
    const [gCands, aCands] = await Promise.all([
      queryGoogle(q, center, gKey).catch((e) => { console.error('G err', stop.id, e.message); return []; }),
      queryGeoapify(stop, center, geoKey),
    ]);

    let best = null;
    for (const g of gCands) {
      for (const a of aCands) {
        const d = haversineMeters(g.lat, g.lng, a.lat, a.lng);
        if (!best || d < best.deltaM) best = { g, a, deltaM: Math.round(d) };
      }
    }

    let imgResult = null;
    if (fetchImages && stop.img) {
      const photoCand = best?.g?.photoName || gCands.find((x) => x.photoName)?.photoName;
      if (photoCand) {
        imgResult = await downloadPhoto(photoCand, stop.img, gKey).catch((e) => ({ status: 'error', error: e.message }));
      } else {
        imgResult = { status: 'no_photo_found' };
      }
    }

    out.push({
      cityId: stop.cityId,
      id: stop.id,
      name: stop.name,
      lat: best ? Number(best.g.lat.toFixed(7)) : (gCands[0] ? Number(gCands[0].lat.toFixed(7)) : null),
      lng: best ? Number(best.g.lng.toFixed(7)) : (gCands[0] ? Number(gCands[0].lng.toFixed(7)) : null),
      deltaM: best ? best.deltaM : null,
      gName: best?.g?.name || gCands[0]?.name || '',
      gAddr: best?.g?.address || gCands[0]?.address || '',
      websiteUri: best?.g?.websiteUri || gCands[0]?.websiteUri || '',
      rating: best?.g?.rating || gCands[0]?.rating || null,
      ratingCount: best?.g?.ratingCount || gCands[0]?.ratingCount || null,
      img: imgResult,
    });
  }

  await fs.writeFile(path.join(ROOT, 'scripts', '.tmp-new-stops-geo.json'), JSON.stringify(out, null, 2), 'utf8');
  const ok250 = out.filter((x) => x.deltaM !== null && x.deltaM < 250).length;
  const over250 = out.filter((x) => x.deltaM === null || x.deltaM >= 250);
  console.log(`Checked ${out.length} stops: ${ok250} dual-verified <250m, ${over250.length} >=250m or missing.`);
  for (const x of over250) {
    console.log('  [ISSUE]', x.cityId, x.id, 'deltaM=', x.deltaM, 'gName=', x.gName, 'lat/lng=', x.lat, x.lng);
  }
  if (fetchImages) {
    for (const x of out.filter((i) => i.img)) {
      console.log('  [IMG]', x.id, JSON.stringify(x.img));
    }
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
