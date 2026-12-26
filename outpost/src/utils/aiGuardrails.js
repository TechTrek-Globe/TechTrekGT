/**
 * Shared pure-ESM AI Correctness & Sync Guardrails for TechTrek Outpost.
 *
 * Enforces:
 * 1. Verified record precedence over AI proposals
 * 2. Exact match + OCR near-miss blocking (edit distance 1-2, O/0, Q/0, I/1, etc.)
 * 3. Canonical specs consistency against record cert/team/player/brand/condition
 * 4. Placeholder Brand omission everywhere
 * 5. Semantic vocabulary validation (Sport vs Genre/Franchise, Team vs Band/Franchise)
 * 6. Photo interpretation coverage & prioritization (auth sticker/COA, size tag, sig, front, back)
 * 7. Title token-drop transparency & conflicting token guard
 * 8. Push preview safety classification (safe_additions, placeholder_removals, warnings)
 *
 * Zero DOM/Node/env dependencies: imported by both Cloudflare Workers and Vite React UI.
 * No em dashes anywhere.
 */
import { cleanBrandValue } from './ebayTemplate.js';

export const PHOTO_INTERPRETATION_CAP = 12;

export const CONTROLLED_SPORTS = Object.freeze([
  'Baseball',
  'Basketball',
  'Football',
  'Hockey',
  'Soccer',
  'Golf',
  'Tennis',
  'Boxing',
  'MMA',
  'UFC',
  'Wrestling',
  'Pro Wrestling',
  'WWE',
  'Racing',
  'Auto Racing',
  'NASCAR',
  'Formula 1',
  'F1',
  'IndyCar',
  'Track & Field',
  'Track and Field',
  'Olympics',
  'Olympic',
  'Swimming',
  'Gymnastics',
  'Lacrosse',
  'Volleyball',
  'Softball',
  'Rugby',
  'Cricket',
  'Bowling',
  'Skateboarding',
  'Snowboarding',
  'Surfing',
  'Cycling',
  'Horse Racing',
  'Pickleball',
  'ESports',
  'Esports',
  'Multi-Sport',
  'NFL',
  'NBA',
  'MLB',
  'NHL',
  'MLS',
  'WNBA',
  'NCAA',
  'CFL',
  'PGA',
  'LPGA',
  'ATP',
  'WTA',
  'NWSL'
]);

const CONTROLLED_SPORT_SET = new Set(CONTROLLED_SPORTS.map(s => s.toLowerCase()));

export const ENTERTAINMENT_GENRE_TOKENS = Object.freeze([
  'music',
  'rock',
  'pop',
  'hip-hop',
  'hip hop',
  'rap',
  'country',
  'jazz',
  'blues',
  'metal',
  'heavy metal',
  'punk',
  'alternative',
  'alt rock',
  'indie',
  'folk',
  'r&b',
  'soul',
  'reggae',
  'electronic',
  'edm',
  'classical',
  'grunge',
  'emo',
  'movie',
  'movies',
  'film',
  'cinema',
  'tv',
  'television',
  'tv show',
  'series',
  'animation',
  'animated',
  'anime',
  'cartoon',
  'horror',
  'sci-fi',
  'science fiction',
  'fantasy',
  'comedy',
  'drama',
  'thriller',
  'action',
  'documentary',
  'comic',
  'comics',
  'superhero',
  'video game',
  'gaming',
  'entertainment',
  'pop culture',
  'celebrity',
  'broadway',
  'theater',
  'theatre',
  'podcast'
]);

const ENTERTAINMENT_GENRE_SET = new Set(ENTERTAINMENT_GENRE_TOKENS.map(s => s.toLowerCase()));

const ENTERTAINMENT_FRANCHISE_PATTERNS = [
  /\bcoldplay\b/i,
  /\bfriday\s+the\s+13th\b/i,
  /\b(?:the\s+)?simpsons\b/i,
  /\bstar\s+wars\b/i,
  /\bharry\s+potter\b/i,
  /\bmarvel\b/i,
  /\bdc\s+comics\b/i,
  /\bbatman\b/i,
  /\bspider-?man\b/i,
  /\bhalloween\b/i,
  /\bnightmare\s+on\s+elm\s+street\b/i,
  /\bghostbusters\b/i,
  /\bstranger\s+things\b/i,
  /\bbreaking\s+bad\b/i,
  /\bthe\s+office\b/i,
  /\bfriends\b/i,
  /\bseinfeld\b/i,
  /\bmetallica\b/i,
  /\bnirvana\b/i,
  /\bbeatles\b/i,
  /\brolling\s+stones\b/i,
  /\bpink\s+floyd\b/i,
  /\bled\s+zeppelin\b/i,
  /\btaylor\s+swift\b/i,
  /\bdisney\b/i,
  /\bpixar\b/i,
  /\bpokemon\b/i,
  /\blord\s+of\s+the\s+rings\b/i,
  /\bjurassic\s+park\b/i,
  /\bback\s+to\s+the\s+future\b/i,
  /\bstar\s+trek\b/i
];

const MUSIC_ITEM_TYPE_RE = /music|vinyl|album|cd|guitar|pickguard|drum|band|concert/i;
const ENTERTAINMENT_ITEM_TYPE_RE = /entertainment|movie|film|tv|pop\s*culture|funko|comic|poster|music|vinyl|album|guitar|pickguard|drum/i;

export const VERIFIED_RECORD_FIELDS = Object.freeze([
  'cert_number',
  'authenticator',
  'team_or_band',
  'item_condition',
  'condition',
  'unit_price',
  'true_total_cost',
  'addon_cost',
  'floor_price',
  'min_sell_price',
  'current_list_price',
  'sku',
  'ebay_listing_id',
  'ebay_offer_id',
  'ebay_inventory_sku'
]);

const VERIFIED_RECORD_FIELD_SET = new Set(VERIFIED_RECORD_FIELDS);

export const STRICT_OCR_FIELDS = Object.freeze([
  'cert_number',
  'jersey_number',
  'size',
  'card_year',
  'inscription'
]);

const STRICT_OCR_FIELD_SET = new Set(STRICT_OCR_FIELDS);

const OCR_CONFUSION_PAIRS = Object.freeze([
  ['o', '0'],
  ['q', '0'],
  ['i', '1'],
  ['l', '1'],
  ['s', '5'],
  ['b', '8'],
  ['z', '2'],
  ['g', '6']
]);

function normalizeStr(val) {
  return String(val == null ? '' : val).replace(/\s+/g, ' ').trim();
}

function normalizeLower(val) {
  return normalizeStr(val).toLowerCase();
}

/**
 * Standard Levenshtein edit distance between two short strings.
 */
export function editDistance(aRaw, bRaw) {
  const a = String(aRaw ?? '');
  const b = String(bRaw ?? '');
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  const dp = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) dp[j] = j;

  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const temp = dp[j];
      if (a[i - 1] === b[j - 1]) {
        dp[j] = prev;
      } else {
        dp[j] = Math.min(prev, dp[j], dp[j - 1]) + 1;
      }
      prev = temp;
    }
  }
  return dp[b.length];
}

/**
 * Canonicalizes visually confusable OCR characters (O->0, Q->0, I->1, L->1, S->5, B->8, Z->2, G->6)
 * so near-miss cert reads like B043036 vs BQ43036 are detected deterministically.
 */
export function normalizeOcrSkeleton(raw) {
  let s = normalizeLower(raw).replace(/[^a-z0-9]/g, '');
  for (const [from, to] of OCR_CONFUSION_PAIRS) {
    s = s.replaceAll(from, to);
  }
  return s;
}

/**
 * Detects whether a proposed value is a probable OCR misread of the canonical record value.
 * Triggers when strings differ exactly AND either:
 * - OCR skeletons match (e.g. BQ43036 vs B043036, O/0, Q/0, I/1 confusion), OR
 * - Edit distance is 1 or 2 for fields with length >= 3 (or edit distance 1 for shorter codes).
 */
export function isNearMissOcr(recordVal, proposedVal, field = 'cert_number') {
  const rec = normalizeStr(recordVal);
  const prop = normalizeStr(proposedVal);
  if (!rec || !prop) return { nearMiss: false, reason: null, distance: null };
  const recClean = rec.replace(/^#/, '').trim();
  const propClean = prop.replace(/^#/, '').trim();
  if (recClean.toUpperCase() === propClean.toUpperCase()) {
    return { nearMiss: false, reason: null, distance: 0 };
  }

  const recLower = recClean.toLowerCase();
  const propLower = propClean.toLowerCase();
  const dist = editDistance(recLower, propLower);
  const recSkel = normalizeOcrSkeleton(recLower);
  const propSkel = normalizeOcrSkeleton(propLower);

  if (recSkel && propSkel && recSkel === propSkel) {
    return {
      nearMiss: true,
      reason: `Probable OCR confusion on ${field} ("${propClean}" vs "${recClean}", e.g. O/0, Q/0, I/1)`,
      distance: dist,
      confusionType: 'ocr_glyph_confusion'
    };
  }

  const maxDist = field === 'jersey_number' || field === 'size'
    ? 1
    : (Math.min(recLower.length, propLower.length) >= 4 ? 2 : 1);

  if (dist > 0 && dist <= maxDist) {
    return {
      nearMiss: true,
      reason: `Probable OCR near-miss on ${field} ("${propClean}" vs "${recClean}", edit distance ${dist})`,
      distance: dist,
      confusionType: 'edit_distance'
    };
  }

  return { nearMiss: false, reason: null, distance: dist };
}

/**
 * Returns true if the string is in the controlled sports vocabulary.
 */
export function isControlledSport(raw) {
  const clean = normalizeLower(raw);
  if (!clean) return false;
  if (CONTROLLED_SPORT_SET.has(clean)) return true;
  // Support compound eBay sport strings like "Hockey-NHL", "Basketball-NBA", "Baseball-MLB"
  const parts = clean.split(/[-/|,]+/).map(p => p.trim()).filter(Boolean);
  if (parts.length >= 2 && parts.every(p => CONTROLLED_SPORT_SET.has(p))) {
    return true;
  }
  return false;
}

/**
 * Returns true if the string looks like an entertainment genre (Movie, Music, Alternative, etc.).
 */
export function isEntertainmentGenre(raw) {
  const clean = normalizeLower(raw);
  if (!clean) return false;
  if (ENTERTAINMENT_GENRE_SET.has(clean)) return true;
  const tokens = clean.split(/[-/|,]+/).map(p => p.trim()).filter(Boolean);
  return tokens.length > 0 && tokens.some(t => ENTERTAINMENT_GENRE_SET.has(t));
}

/**
 * Classifies an item as sports, music, entertainment, or general based on
 * item_type, category, sport_genre, team_or_band, and title.
 */
export function classifyItemDomain(item = {}, attrs = {}) {
  const safeItem = item && typeof item === 'object' ? item : {};
  const safeAttrs = attrs && typeof attrs === 'object' ? attrs : {};
  const itemType = normalizeStr(safeItem.item_type || safeAttrs.item_type);
  const category = normalizeStr(safeItem.category || safeAttrs.product_type);
  const sportGenre = normalizeStr(safeItem.sport_genre || safeAttrs.sport_genre || safeAttrs.sport);
  const teamOrBand = normalizeStr(safeAttrs.team_or_band || safeItem.team_or_band || safeAttrs.team);
  const title = normalizeStr(safeItem.item_name || safeItem.title || safeAttrs.ebay_title);
  const combinedText = `${category} ${itemType} ${sportGenre} ${teamOrBand} ${title}`;

  if (sportGenre && isControlledSport(sportGenre) && !isEntertainmentGenre(sportGenre)) {
    return 'sports';
  }
  if (MUSIC_ITEM_TYPE_RE.test(itemType) || MUSIC_ITEM_TYPE_RE.test(category)) {
    return 'music';
  }
  if (sportGenre && isEntertainmentGenre(sportGenre)) {
    if (/\b(music|rock|pop|rap|hip[- ]?hop|country|jazz|metal|punk|alternative|indie|grunge|album|vinyl|guitar|band)\b/i.test(sportGenre)) {
      return 'music';
    }
    return 'entertainment';
  }
  if (ENTERTAINMENT_FRANCHISE_PATTERNS.some(re => re.test(teamOrBand)) || ENTERTAINMENT_FRANCHISE_PATTERNS.some(re => re.test(title))) {
    if (/\b(coldplay|metallica|nirvana|beatles|rolling stones|pink floyd|led zeppelin|taylor swift)\b/i.test(combinedText)) {
      return 'music';
    }
    return 'entertainment';
  }
  if (ENTERTAINMENT_ITEM_TYPE_RE.test(itemType)) {
    return 'entertainment';
  }
  if (sportGenre && !isControlledSport(sportGenre)) {
    return 'entertainment';
  }
  return 'general';
}

/**
 * Resolves the canonical semantic aspect key for sport_genre and team_or_band.
 * Sports items emit Sport / Team; music items emit Genre / Band; entertainment items emit Genre / Franchise.
 */
export function resolveSemanticAspectTarget(field, item = {}, attrs = {}) {
  const domain = classifyItemDomain(item, attrs);
  const rawVal = field === 'sport_genre'
    ? normalizeStr(item?.sport_genre || attrs?.sport_genre || attrs?.sport)
    : normalizeStr(attrs?.team_or_band || item?.team_or_band || attrs?.team);

  if (field === 'sport_genre') {
    if (!rawVal) return { key: 'Sport', value: '', domain };
    if (isControlledSport(rawVal) && !isEntertainmentGenre(rawVal)) {
      return { key: 'Sport', value: rawVal, domain: 'sports' };
    }
    return { key: 'Genre', value: rawVal, domain: domain === 'sports' ? 'entertainment' : domain };
  }

  if (field === 'team_or_band') {
    if (!rawVal) return { key: 'Team', value: '', domain };
    if (domain === 'music') {
      return { key: 'Band', value: rawVal, domain };
    }
    if (domain === 'entertainment' || ENTERTAINMENT_FRANCHISE_PATTERNS.some(re => re.test(rawVal))) {
      return { key: 'Franchise', value: rawVal, domain: 'entertainment' };
    }
    return { key: 'Team', value: rawVal, domain };
  }

  return { key: field, value: rawVal, domain };
}

/**
 * Validates an aspects map for placeholder Brands and semantic pollution
 * (e.g., Sport=Movie/Music/Alternative, Team=Coldplay/Simpsons/Friday the 13th).
 *
 * @param {object} aspects
 * @param {object} item
 * @param {object} attrs
 * @returns {{ warnings: Array, placeholderBrands: string[], pollutedKeys: string[], sanitizedAspects: object }}
 */
export function validateAspectSemantics(aspects = {}, item = {}, attrs = {}) {
  const safeAspects = aspects && typeof aspects === 'object' && !Array.isArray(aspects) ? aspects : {};
  const warnings = [];
  const placeholderBrands = [];
  const pollutedKeys = [];
  const sanitizedAspects = {};
  const isSuppressedBrand = Boolean(
    attrs?.is_custom_jersey || attrs?.is_pickguard_guitar || item?.is_custom_jersey || item?.is_pickguard_guitar
  );
  const itemBrand = isSuppressedBrand ? '' : cleanBrandValue(item?.brand ?? attrs?.brand ?? '');
  const domain = classifyItemDomain(item, attrs);

  for (const [rawKey, rawVal] of Object.entries(safeAspects)) {
    const key = normalizeStr(rawKey);
    if (!key) continue;
    const keyLower = key.toLowerCase();
    const values = (Array.isArray(rawVal) ? rawVal : [rawVal])
      .map(v => normalizeStr(v))
      .filter(Boolean);
    if (values.length === 0) continue;

    // 1. Placeholder Brand check: never retain placeholder Brand values regardless of attrs.brand
    if (keyLower === 'brand') {
      const cleanedValues = values.filter(v => Boolean(cleanBrandValue(v)));
      if (cleanedValues.length === 0) {
        placeholderBrands.push(key);
        warnings.push({
          code: 'PLACEHOLDER_BRAND_ASPECT',
          severity: 'info',
          field: 'aspects',
          aspect: key,
          value: values.join(', '),
          message: `Placeholder Brand "${values.join(', ')}" should be omitted when no real manufacturer brand applies${itemBrand ? ` (record brand: "${itemBrand}")` : ''}.`
        });
        continue;
      }
      sanitizedAspects[key] = Array.isArray(rawVal) ? cleanedValues : cleanedValues[0];
      continue;
    }

    // 2. Semantic Sport check
    if (keyLower === 'sport') {
      const badSports = values.filter(v => !isControlledSport(v) || isEntertainmentGenre(v));
      if (badSports.length > 0) {
        pollutedKeys.push(key);
        warnings.push({
          code: 'SEMANTIC_SPORT_POLLUTION',
          severity: 'warning',
          field: 'aspects',
          aspect: key,
          value: badSports.join(', '),
          suggested_aspect: 'Genre',
          message: `Non-sport value "${badSports.join(', ')}" assigned to Sport aspect. Entertainment items must use Genre instead of Sport.`
        });
        // Route into Genre in sanitized output without duplicating existing Genre
        if (!Object.keys(sanitizedAspects).some(k => k.toLowerCase() === 'genre')) {
          sanitizedAspects.Genre = Array.isArray(rawVal) ? badSports : badSports[0];
        }
        const validSports = values.filter(v => isControlledSport(v) && !isEntertainmentGenre(v));
        if (validSports.length > 0) {
          sanitizedAspects[key] = Array.isArray(rawVal) ? validSports : validSports[0];
        }
        continue;
      }
    }

    // 3. Semantic Team check on entertainment/music items
    if (keyLower === 'team' || keyLower === 'sports team') {
      const isEntItem = domain === 'music' || domain === 'entertainment';
      const badTeams = values.filter(v => isEntItem || ENTERTAINMENT_FRANCHISE_PATTERNS.some(re => re.test(v)));
      if (badTeams.length > 0) {
        const targetKey = domain === 'music' ? 'Band' : 'Franchise';
        pollutedKeys.push(key);
        warnings.push({
          code: 'SEMANTIC_TEAM_POLLUTION',
          severity: 'warning',
          field: 'aspects',
          aspect: key,
          value: badTeams.join(', '),
          suggested_aspect: targetKey,
          message: `Entertainment/music entity "${badTeams.join(', ')}" assigned to Team aspect. Use ${targetKey} instead of Team.`
        });
        if (!Object.keys(sanitizedAspects).some(k => k.toLowerCase() === targetKey.toLowerCase())) {
          sanitizedAspects[targetKey] = Array.isArray(rawVal) ? badTeams : badTeams[0];
        }
        continue;
      }
    }

    sanitizedAspects[key] = Array.isArray(rawVal) ? values : values[0];
  }

  return {
    warnings,
    placeholderBrands,
    pollutedKeys,
    sanitizedAspects,
    hasWarnings: warnings.some(w => w.severity === 'warning')
  };
}

/**
 * Validates free-text `specs` lines against canonical item record fields
 * (cert_number, team_or_band, athlete_person, brand, condition).
 *
 * Returns named conflicts so save handlers can block divergence or auto-correct with notice.
 */
export function validateSpecsAgainstCanonical(specsInput, canonical = {}) {
  const conflicts = [];
  const entries = [];

  if (typeof specsInput === 'string') {
    for (const rawLine of specsInput.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      entries.push({ key: line.slice(0, idx).trim(), value: line.slice(idx + 1).trim(), raw: line });
    }
  } else if (specsInput && typeof specsInput === 'object' && !Array.isArray(specsInput)) {
    for (const [k, v] of Object.entries(specsInput)) {
      const val = normalizeStr(v);
      if (k && val) entries.push({ key: normalizeStr(k), value: val, raw: `${k}: ${val}` });
    }
  }

  const safeCanon = canonical && typeof canonical === 'object' ? canonical : {};
  const canonCert = normalizeStr(safeCanon.cert_number).replace(/^#/, '');
  const canonTeam = normalizeStr(safeCanon.team_or_band);
  const canonAthlete = normalizeStr(safeCanon.athlete_person || safeCanon.athlete);
  const canonBrand = cleanBrandValue(safeCanon.brand);
  const canonCond = normalizeStr(safeCanon.item_condition || safeCanon.condition);

  for (const entry of entries) {
    const kl = entry.key.toLowerCase();
    const val = entry.value;
    if (!val) continue;

    if (/^(cert|cert\s*#|cert\s*number|certification\s*number|coa\s*#|authentication\s*number)$/i.test(kl)) {
      const specCert = val.replace(/^#/, '').trim();
      if (canonCert && specCert.toUpperCase() !== canonCert.toUpperCase()) {
        const ocr = isNearMissOcr(canonCert, specCert, 'cert_number');
        conflicts.push({
          field: 'cert_number',
          spec_key: entry.key,
          spec_value: specCert,
          canonical_value: canonCert,
          near_miss: ocr.nearMiss,
          message: `Specs "${entry.key}: ${specCert}" conflicts with record Cert # "${canonCert}"${ocr.nearMiss ? ' (probable OCR misread)' : ''}.`
        });
      }
    } else if (/^(team|sports\s*team)$/i.test(kl)) {
      if (canonTeam && val.toLowerCase() !== canonTeam.toLowerCase()) {
        conflicts.push({
          field: 'team_or_band',
          spec_key: entry.key,
          spec_value: val,
          canonical_value: canonTeam,
          near_miss: false,
          message: `Specs "${entry.key}: ${val}" conflicts with record Team "${canonTeam}".`
        });
      }
    } else if (/^(player|athlete|player\/athlete|signer|player\s*name)$/i.test(kl)) {
      if (canonAthlete && val.toLowerCase() !== canonAthlete.toLowerCase()) {
        conflicts.push({
          field: 'athlete_person',
          spec_key: entry.key,
          spec_value: val,
          canonical_value: canonAthlete,
          near_miss: false,
          message: `Specs "${entry.key}: ${val}" conflicts with record Player/Signer "${canonAthlete}".`
        });
      }
    } else if (/^brand$/i.test(kl)) {
      const specBrandClean = cleanBrandValue(val);
      if (!canonBrand && !specBrandClean) {
        conflicts.push({
          field: 'brand',
          spec_key: entry.key,
          spec_value: val,
          canonical_value: '',
          near_miss: false,
          placeholder: true,
          message: `Specs contains placeholder "Brand: ${val}" while record brand is empty. Remove placeholder Brand.`
        });
      } else if (canonBrand && specBrandClean && specBrandClean.toLowerCase() !== canonBrand.toLowerCase()) {
        conflicts.push({
          field: 'brand',
          spec_key: entry.key,
          spec_value: val,
          canonical_value: canonBrand,
          near_miss: false,
          message: `Specs "Brand: ${val}" conflicts with record Brand "${canonBrand}".`
        });
      }
    } else if (/^condition$/i.test(kl)) {
      if (canonCond && val.toLowerCase() !== canonCond.toLowerCase()) {
        conflicts.push({
          field: 'item_condition',
          spec_key: entry.key,
          spec_value: val,
          canonical_value: canonCond,
          near_miss: false,
          message: `Specs "Condition: ${val}" conflicts with record Condition "${canonCond}".`
        });
      }
    }
  }

  return {
    ok: conflicts.length === 0,
    conflicts
  };
}

/**
 * Auto-corrects free-text `specs` lines against canonical record values and removes
 * placeholder Brand rows, returning notices for every adjustment.
 */
export function sanitizeSpecsWithCanonical(specsInput, canonical = {}) {
  const notices = [];
  const safeCanon = canonical && typeof canonical === 'object' ? canonical : {};
  const canonCert = normalizeStr(safeCanon.cert_number).replace(/^#/, '');
  const canonTeam = normalizeStr(safeCanon.team_or_band);
  const canonAthlete = normalizeStr(safeCanon.athlete_person || safeCanon.athlete);
  const canonBrand = cleanBrandValue(safeCanon.brand);
  const canonCond = normalizeStr(safeCanon.item_condition || safeCanon.condition);

  const isString = typeof specsInput === 'string';
  const lines = isString
    ? specsInput.split(/\r?\n/)
    : (specsInput && typeof specsInput === 'object' && !Array.isArray(specsInput)
      ? Object.entries(specsInput).map(([k, v]) => `${k}: ${normalizeStr(v)}`)
      : []);

  const kept = [];
  for (const rawLine of lines) {
    const line = String(rawLine || '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx <= 0) {
      kept.push(line);
      continue;
    }
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    const kl = key.toLowerCase();

    if (/^(cert|cert\s*#|cert\s*number|certification\s*number|coa\s*#|authentication\s*number)$/i.test(kl) && canonCert) {
      if (val.replace(/^#/, '').toUpperCase() !== canonCert.toUpperCase()) {
        notices.push(`Corrected specs ${key} from "${val}" to canonical "${canonCert}".`);
        kept.push(`${key}: ${canonCert}`);
        continue;
      }
    }
    if (/^(team|sports\s*team)$/i.test(kl) && canonTeam && val.toLowerCase() !== canonTeam.toLowerCase()) {
      notices.push(`Corrected specs ${key} from "${val}" to canonical "${canonTeam}".`);
      kept.push(`${key}: ${canonTeam}`);
      continue;
    }
    if (/^(player|athlete|player\/athlete|signer|player\s*name)$/i.test(kl) && canonAthlete && val.toLowerCase() !== canonAthlete.toLowerCase()) {
      notices.push(`Corrected specs ${key} from "${val}" to canonical "${canonAthlete}".`);
      kept.push(`${key}: ${canonAthlete}`);
      continue;
    }
    if (/^brand$/i.test(kl)) {
      if (!cleanBrandValue(val) && !canonBrand) {
        notices.push(`Removed placeholder specs "Brand: ${val}".`);
        continue;
      }
      if (canonBrand && val.toLowerCase() !== canonBrand.toLowerCase()) {
        notices.push(`Corrected specs Brand from "${val}" to canonical "${canonBrand}".`);
        kept.push(`${key}: ${canonBrand}`);
        continue;
      }
    }
    if (/^condition$/i.test(kl) && canonCond && val.toLowerCase() !== canonCond.toLowerCase()) {
      notices.push(`Corrected specs Condition from "${val}" to canonical "${canonCond}".`);
      kept.push(`${key}: ${canonCond}`);
      continue;
    }
    kept.push(`${key}: ${val}`);
  }

  return {
    specs: kept.join('\n'),
    notices,
    changed: notices.length > 0
  };
}

/**
 * Classifies AI-extracted fields against the current Outpost record before apply.
 * Enforces:
 * - Verified record fields always beat AI output
 * - Near-miss OCR errors on cert/jersey_number/size/year/inscription are hard-blocked
 * - cert_number is blocked when auth photo was not inspected
 * - Low-confidence extracted fields are suggestion-only (never auto-fill)
 * - Placeholder Brand values are never applied
 */
export function evaluateExtractionConflicts({
  record = {},
  extracted = {},
  fieldConfidence = {},
  authPhotoInspected = true,
  certVerified = false,
  photoEvidence = {}
} = {}) {
  const safeRecord = record && typeof record === 'object' ? record : {};
  const safeExtracted = extracted && typeof extracted === 'object' ? extracted : {};
  const safeConf = fieldConfidence && typeof fieldConfidence === 'object' ? fieldConfidence : {};
  const safeEvidence = photoEvidence && typeof photoEvidence === 'object' ? photoEvidence : {};
  const isCertVerified = Boolean(certVerified || safeRecord.cert_verified);

  const COMPARE_KEYS = [
    ['title', 'item_name'],
    ['category', 'category'],
    ['item_subtype', 'item_subtype'],
    ['sport_genre', 'sport_genre'],
    ['athlete_person', 'athlete_person'],
    ['team_or_band', 'team_or_band'],
    ['inscription', 'inscription'],
    ['ink_color', 'ink_color'],
    ['signature_location', 'signature_location'],
    ['signed_surface', 'signed_surface'],
    ['color', 'color'],
    ['brand', 'brand'],
    ['size', 'size'],
    ['jersey_style', 'jersey_style'],
    ['jersey_number', 'jersey_number'],
    ['authenticator', 'authenticator'],
    ['auth_type', 'auth_type'],
    ['cert_number', 'cert_number'],
    ['item_condition', 'item_condition'],
    ['dimensions', 'dimensions'],
    ['card_year', 'card_year'],
    ['card_set', 'card_set'],
    ['card_number', 'card_number'],
    ['upc', 'upc'],
    ['framing_status', 'framing_status'],
    ['frame_dimensions', 'frame_dimensions'],
    ['included_in_sale', 'included_in_sale']
  ];

  const entries = {};
  const conflicts = [];
  const blockedFields = [];
  const blankFills = [];
  const lowConfidence = [];

  for (const [extKey, recKey] of COMPARE_KEYS) {
    let propVal = normalizeStr(safeExtracted[extKey] ?? safeExtracted[recKey]);
    if (extKey === 'brand') {
      propVal = cleanBrandValue(propVal);
    }
    if (!propVal) continue;

    const recVal = normalizeStr(safeRecord[recKey]);
    const confRaw = normalizeLower(safeConf[extKey] || safeConf[recKey] || 'high');
    const confidence = ['high', 'medium', 'low'].includes(confRaw) ? confRaw : 'high';
    const evidence = safeEvidence[extKey] || safeEvidence[recKey] || null;
    const isVerifiedField = VERIFIED_RECORD_FIELD_SET.has(recKey) || (recKey === 'cert_number' && isCertVerified);

    // Block cert_number when auth photo was not inspected
    if (recKey === 'cert_number' && !authPhotoInspected) {
      const entry = {
        field: recKey,
        status: 'blocked_uninspected_auth',
        record_value: recVal,
        ai_value: propVal,
        confidence,
        evidence,
        can_override: false,
        can_fill_blank: false,
        reason: 'Auth sticker / COA photo was not inspected; cert number cannot be filled by AI.'
      };
      entries[recKey] = entry;
      blockedFields.push(entry);
      continue;
    }

    // Low confidence fills nothing: suggestion only
    if (confidence === 'low' && !recVal) {
      const entry = {
        field: recKey,
        status: 'low_confidence',
        record_value: recVal,
        ai_value: propVal,
        confidence,
        evidence,
        can_override: false,
        can_fill_blank: false,
        reason: `Low confidence AI proposal for ${recKey}; review manually before entering.`
      };
      entries[recKey] = entry;
      lowConfidence.push(entry);
      continue;
    }

    if (!recVal) {
      const entry = {
        field: recKey,
        status: 'fill_blank',
        record_value: '',
        ai_value: propVal,
        confidence,
        evidence,
        can_override: false,
        can_fill_blank: true,
        reason: null
      };
      entries[recKey] = entry;
      blankFills.push(entry);
      continue;
    }

    // Exact match (case-insensitive for non-strict, strict case-insensitive alphanumeric for cert)
    const exactMatch = recKey === 'cert_number'
      ? recVal.replace(/^#/, '').trim().toUpperCase() === propVal.replace(/^#/, '').trim().toUpperCase()
      : recVal.toLowerCase() === propVal.toLowerCase();

    if (exactMatch) {
      entries[recKey] = {
        field: recKey,
        status: 'match',
        record_value: recVal,
        ai_value: propVal,
        confidence,
        evidence,
        can_override: false,
        can_fill_blank: false,
        reason: null
      };
      continue;
    }

    // Mismatch on verified cert_number is always hard-blocked
    if (recKey === 'cert_number' && isCertVerified) {
      const ocr = isNearMissOcr(recVal, propVal, recKey);
      const entry = {
        field: recKey,
        status: 'blocked_verified_cert',
        record_value: recVal,
        ai_value: propVal,
        confidence,
        evidence,
        near_miss: ocr.nearMiss,
        can_override: false,
        can_fill_blank: false,
        reason: ocr.nearMiss
          ? `Verified cert blocked: ${ocr.reason}. Record value retained.`
          : `Verified cert "${recVal}" cannot be overwritten by AI value "${propVal}".`
      };
      entries[recKey] = entry;
      conflicts.push(entry);
      blockedFields.push(entry);
      continue;
    }

    // Near-miss OCR blocking on strict fields
    if (STRICT_OCR_FIELD_SET.has(recKey)) {
      const ocr = isNearMissOcr(recVal, propVal, recKey);
      if (ocr.nearMiss) {
        const entry = {
          field: recKey,
          status: 'blocked_ocr',
          record_value: recVal,
          ai_value: propVal,
          confidence,
          evidence,
          near_miss: true,
          edit_distance: ocr.distance,
          can_override: false,
          can_fill_blank: false,
          reason: `${ocr.reason}. AI value blocked; record value retained.`
        };
        entries[recKey] = entry;
        conflicts.push(entry);
        blockedFields.push(entry);
        continue;
      }
    }

    // General conflict: record wins by default; override requires explicit per-field selection
    const entry = {
      field: recKey,
      status: 'conflict',
      record_value: recVal,
      ai_value: propVal,
      confidence,
      evidence,
      verified_field: isVerifiedField,
      near_miss: false,
      can_override: true,
      can_fill_blank: false,
      reason: isVerifiedField
        ? `Verified record field "${recKey}" ("${recVal}") differs from AI proposal ("${propVal}"). Explicit per-field selection required to override.`
        : `Record "${recKey}" ("${recVal}") differs from AI proposal ("${propVal}").`
    };
    entries[recKey] = entry;
    conflicts.push(entry);
  }

  return {
    entries,
    conflicts,
    blockedFields,
    blankFills,
    lowConfidence,
    hasConflicts: conflicts.length > 0,
    hasBlocked: blockedFields.length > 0
  };
}

/**
 * Prioritizes gallery photo URLs up to PHOTO_INTERPRETATION_CAP, ordering:
 * auth sticker/COA -> size tag -> signature close-up -> front -> back -> other.
 */
export function prioritizeGalleryPhotos(rawItems = [], cap = PHOTO_INTERPRETATION_CAP) {
  const list = Array.isArray(rawItems) ? rawItems : [];
  const rankOf = (entry) => {
    const label = normalizeLower(
      typeof entry === 'string'
        ? entry
        : `${entry?.type || ''} ${entry?.label || ''} ${entry?.name || ''} ${entry?.url || ''}`
    );
    if (/(auth|coa|cert|sticker|hologram|holo|psa|jsa|beckett|bas|bgs|acoa|fanatics)/.test(label)) return 1;
    if (/(size|tag|label|upc|barcode|care)/.test(label)) return 2;
    if (/(sig|signature|auto|autograph|inscription|close[-_ ]?up|ink|pen)/.test(label)) return 3;
    if (/(front|cover|main|hero|primary)/.test(label)) return 4;
    if (/(back|rear|reverse|number)/.test(label)) return 5;
    return 6;
  };

  const indexed = list.map((item, originalIndex) => ({
    item,
    originalIndex,
    rank: rankOf(item)
  }));
  indexed.sort((a, b) => a.rank - b.rank || a.originalIndex - b.originalIndex);

  const selected = indexed.slice(0, cap).map(x => x.item);
  const dropped = indexed.slice(cap).map(x => x.item);
  return {
    selected,
    dropped,
    total_available: list.length,
    inspected_count: selected.length,
    uninspected_count: dropped.length,
    cap
  };
}

/**
 * Builds normalized photo coverage summary reported by extractItemDetailsFromPhotos.
 */
export function summarizePhotoCoverage({
  totalAvailable = 0,
  inspectedCount = 0,
  cap = PHOTO_INTERPRETATION_CAP,
  photoTypes = [],
  authPhotoInspected = null
} = {}) {
  const safeTypes = Array.isArray(photoTypes)
    ? photoTypes.map(t => normalizeStr(t)).filter(Boolean)
    : [];
  const detectedAuth = safeTypes.some(t => /(auth|coa|cert|sticker|hologram)/i.test(t));
  const resolvedAuth = typeof authPhotoInspected === 'boolean' ? authPhotoInspected : detectedAuth;
  return {
    total_available: Math.max(inspectedCount, Number(totalAvailable) || 0),
    inspected_count: Number(inspectedCount) || 0,
    uninspected_count: Math.max(0, (Number(totalAvailable) || 0) - (Number(inspectedCount) || 0)),
    cap,
    inspected_photo_types: safeTypes,
    auth_photo_inspected: resolvedAuth,
    summary_label: `${Number(inspectedCount) || 0} of ${Math.max(inspectedCount, Number(totalAvailable) || 0)} photos inspected`
  };
}

const VERIFIED_TITLE_PHRASES = [
  'custom stitched',
  'game-used',
  'game used',
  'team issued',
  'match worn',
  'signed',
  'autographed',
  'inscribed',
  'framed',
  'psa/dna',
  'psa dna',
  'beckett',
  'jsa',
  'psa',
  'acoa',
  'fanatics',
  'steiner',
  'upper deck',
  'schwartz',
  'sgc',
  'cgc',
  'tristar'
];

/**
 * Analyzes title changes between current title and AI-proposed title.
 * Highlights dropped/added meaningful tokens and flags dropped verified attribute
 * tokens (Custom Stitched, cert, authenticator, size, inscription) or conflicting values.
 */
export function analyzeTitleTokenChanges(oldTitleRaw = '', newTitleRaw = '', record = {}) {
  const oldTitle = normalizeStr(oldTitleRaw);
  const newTitle = normalizeStr(newTitleRaw);
  const oldLower = oldTitle.toLowerCase();
  const newLower = newTitle.toLowerCase();
  const safeRecord = record && typeof record === 'object' ? record : {};

  const droppedTokens = [];
  const addedTokens = [];
  const warnings = [];
  const blockingConflicts = [];

  if (!newTitle || oldTitle === newTitle) {
    return {
      changed: false,
      dropped_tokens: droppedTokens,
      added_tokens: addedTokens,
      warnings,
      blocking_conflicts: blockingConflicts,
      has_warnings: false
    };
  }

  // 1. Check verified attribute phrases (e.g., "Custom Stitched")
  for (const phrase of VERIFIED_TITLE_PHRASES) {
    const re = new RegExp(`\\b${phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    const inOld = re.test(oldLower);
    const inNew = re.test(newLower);
    if (inOld && !inNew) {
      droppedTokens.push(phrase);
      warnings.push({
        code: 'TITLE_TOKEN_DROPPED',
        severity: 'warning',
        token: phrase,
        message: `Proposed title dropped verified attribute "${phrase}".`
      });
    } else if (!inOld && inNew) {
      addedTokens.push(phrase);
    }
  }

  // 2. Check canonical record tokens (cert, authenticator, size, inscription)
  const recordChecks = [
    { key: 'cert_number', label: 'cert number', val: normalizeStr(safeRecord.cert_number).replace(/^#/, '') },
    { key: 'authenticator', label: 'authenticator', val: normalizeStr(safeRecord.authenticator) },
    { key: 'size', label: 'size', val: normalizeStr(safeRecord.size) },
    { key: 'inscription', label: 'inscription', val: normalizeStr(safeRecord.inscription) }
  ];
  for (const chk of recordChecks) {
    if (!chk.val) continue;
    const escaped = chk.val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = chk.key === 'size'
      ? new RegExp(`(?:\\bsize\\s+)?\\b${escaped}\\b`, 'i')
      : new RegExp(escaped, 'i');
    const inOld = re.test(oldTitle);
    const inNew = re.test(newTitle);
    if (inOld && !inNew && !droppedTokens.some(t => t.toLowerCase() === chk.val.toLowerCase())) {
      droppedTokens.push(chk.val);
      warnings.push({
        code: 'TITLE_VERIFIED_TOKEN_DROPPED',
        severity: 'warning',
        field: chk.key,
        token: chk.val,
        message: `Proposed title dropped verified ${chk.label} "${chk.val}".`
      });
    }
  }

  // 3. Detect conflicting cert number introduced in new title
  const canonCert = normalizeStr(safeRecord.cert_number).replace(/^#/, '').toUpperCase();
  if (canonCert) {
    const certMatches = newTitle.match(/\b[A-Z]{1,3}\d{5,9}\b/g) || [];
    for (const candidate of certMatches) {
      const candUpper = candidate.toUpperCase();
      if (candUpper !== canonCert) {
        const ocr = isNearMissOcr(canonCert, candUpper, 'cert_number');
        const msg = ocr.nearMiss
          ? `Proposed title contains probable OCR misread cert "${candUpper}" (record cert is "${canonCert}").`
          : `Proposed title introduces conflicting cert "${candUpper}" (record cert is "${canonCert}").`;
        blockingConflicts.push({ code: 'TITLE_CERT_CONFLICT', token: candUpper, canonical: canonCert, message: msg });
        warnings.push({ code: 'TITLE_CERT_CONFLICT', severity: 'warning', field: 'cert_number', token: candUpper, message: msg });
      }
    }
  }

  return {
    changed: true,
    dropped_tokens: Array.from(new Set(droppedTokens)),
    added_tokens: Array.from(new Set(addedTokens)),
    warnings,
    blocking_conflicts: blockingConflicts,
    has_warnings: warnings.length > 0
  };
}

/**
 * Computes a lightweight deterministic hex fingerprint for AI model output auditing
 * (sync pure JS so it works identically in Workers and client without async crypto).
 */
export function hashAiOutput(raw) {
  const str = typeof raw === 'string' ? raw : JSON.stringify(raw ?? {});
  let h1 = 0xdeadbeef ^ str.length;
  let h2 = 0x41c6ce57 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * Builds an audit payload for AI apply actions.
 */
export function buildAiApplyAuditSummary({
  scope = 'photo_interpret',
  fieldsFilled = [],
  conflictsBlocked = [],
  overriddenFields = [],
  modelOutputHash = '',
  coverage = null
} = {}) {
  return {
    scope: normalizeStr(scope) || 'photo_interpret',
    fields_filled: Array.isArray(fieldsFilled) ? fieldsFilled.filter(Boolean) : [],
    conflicts_blocked: Array.isArray(conflictsBlocked) ? conflictsBlocked.filter(Boolean) : [],
    overridden_fields: Array.isArray(overriddenFields) ? overriddenFields.filter(Boolean) : [],
    model_output_hash: modelOutputHash || hashAiOutput({ scope, fieldsFilled, conflictsBlocked }),
    ...(coverage ? { coverage } : {}),
    applied_at: new Date().toISOString()
  };
}
