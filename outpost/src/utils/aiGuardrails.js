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
 * Classifies and removes polluted Sport/Team aspects on music/entertainment items
 * when Outpost emits Genre and/or Band/Franchise.
 * Sports items are untouched. Items where Outpost does NOT emit Genre/Band/Franchise
 * are also left untouched so validateAspectSemantics still emits blocking warnings.
 */
export function classifySemanticAspectRemovals({
  liveAspects = {},
  outpostAspects = {},
  item = {},
  attrs = {}
} = {}) {
  const safeLive = liveAspects && typeof liveAspects === 'object' && !Array.isArray(liveAspects) ? liveAspects : {};
  const safeOutpost = outpostAspects && typeof outpostAspects === 'object' && !Array.isArray(outpostAspects) ? outpostAspects : {};
  const domain = classifyItemDomain(item, attrs);
  if (domain !== 'music' && domain !== 'entertainment') {
    return { semantic_removals: [], cleanedAspects: { ...safeLive }, infoNotices: [] };
  }

  const hasGenre = Object.keys(safeOutpost).some(k => normalizeLower(k) === 'genre');
  const hasEntity = Object.keys(safeOutpost).some(k => {
    const kl = normalizeLower(k);
    return kl === 'band' || kl === 'franchise';
  });

  const cleanedAspects = { ...safeLive };
  const removedSport = [];
  const removedTeam = [];
  const infoNotices = [];

  for (const [rawKey, rawVal] of Object.entries(safeLive)) {
    const key = normalizeStr(rawKey);
    const keyLower = normalizeLower(key);
    const values = (Array.isArray(rawVal) ? rawVal : [rawVal])
      .map(v => normalizeStr(v))
      .filter(Boolean);

    if (hasGenre && keyLower === 'sport') {
      const hasNonSport = values.some(v => !isControlledSport(v) || isEntertainmentGenre(v));
      if (hasNonSport) {
        delete cleanedAspects[rawKey];
        if (!removedSport.includes(key)) removedSport.push(key);
        infoNotices.push({
          code: 'SEMANTIC_POLLUTION_REMOVED',
          severity: 'info',
          field: 'aspects',
          aspect: key,
          value: values.join(', '),
          suggested_aspect: 'Genre',
          message: `Removed polluted ${key} aspect ("${values.join(', ')}") on ${domain} item because Genre is emitted.`
        });
      }
      continue;
    }

    if (hasEntity && (keyLower === 'team' || keyLower === 'sports team')) {
      delete cleanedAspects[rawKey];
      if (!removedTeam.includes(key)) removedTeam.push(key);
      infoNotices.push({
        code: 'SEMANTIC_POLLUTION_REMOVED',
        severity: 'info',
        field: 'aspects',
        aspect: key,
        value: values.join(', '),
        suggested_aspect: domain === 'music' ? 'Band' : 'Franchise',
        message: `Removed polluted ${key} aspect ("${values.join(', ')}") on ${domain} item because ${domain === 'music' ? 'Band' : 'Franchise'} is emitted.`
      });
    }
  }

  return {
    semantic_removals: [...removedSport, ...removedTeam],
    cleanedAspects,
    infoNotices
  };
}

export const BLANK_OVERWRITE_GUARDED_FIELDS = Object.freeze([
  'title',
  'description',
  'condition_description',
  'aspects'
]);

/**
 * Returns true when a sync field value is considered blank/empty.
 */
export function isBlankSyncFieldValue(field, val) {
  if (field === 'aspects') {
    return val == null || typeof val !== 'object' || Array.isArray(val) || Object.keys(val).length === 0;
  }
  if (Array.isArray(val)) return val.length === 0;
  return String(val ?? '').trim().length === 0;
}

const VAGUE_DIMENSION_SET = new Set([
  'custom',
  'custom display',
  'custom size',
  'custom frame',
  'n/a',
  'na',
  'not applicable',
  'unknown',
  'unmeasured',
  'varies',
  'standard',
  'assorted',
  'none',
  'tbd',
  'see photos'
]);

/**
 * Returns true for vague/non-measurement dimension placeholders (e.g. Custom, N/A, Unknown).
 */
export function isVagueDimensionValue(raw) {
  const clean = normalizeLower(raw);
  if (!clean) return false;
  return VAGUE_DIMENSION_SET.has(clean);
}

/**
 * Cleans a dimension value, returning '' when blank or vague/unmeasured.
 */
export function cleanDimensionValue(raw) {
  const clean = normalizeStr(raw);
  if (!clean || isVagueDimensionValue(clean)) return '';
  return clean;
}

const CONTAINER_CLAIM_RE = /\b(jewel\s*case|display\s*case|acrylic\s*case|original\s*box|retail\s*box|box|case)\b/i;
const CONTAINER_EVIDENCE_RE = /\b(jewel[_\s-]*case|display[_\s-]*case|acrylic[_\s-]*case|case|box|packaging)\b/i;

/**
 * Returns true when text claims a physical container (Jewel Case, Box, Case).
 */
export function isContainerClaim(raw) {
  return CONTAINER_CLAIM_RE.test(normalizeStr(raw));
}

/**
 * Returns true only when photo evidence or inspected photo types explicitly confirm a container.
 */
export function hasContainerPhotoEvidence(claimText = '', photoEvidence = {}, inspectedPhotoTypes = []) {
  const claim = normalizeLower(claimText);
  if (!claim) return false;
  const typesList = Array.isArray(inspectedPhotoTypes) ? inspectedPhotoTypes : [];
  for (const t of typesList) {
    if (CONTAINER_EVIDENCE_RE.test(normalizeStr(t))) return true;
  }
  const safeEv = photoEvidence && typeof photoEvidence === 'object' && !Array.isArray(photoEvidence)
    ? photoEvidence
    : {};
  for (const [k, v] of Object.entries(safeEv)) {
    const combined = `${k} ${typeof v === 'string' ? v : JSON.stringify(v || '')}`;
    if (CONTAINER_EVIDENCE_RE.test(combined)) return true;
  }
  return false;
}

/**
 * Derives canonical signature location from item type/specs context when an item is an insert.
 * Returns 'CD Insert' instead of 'Album Cover' (or blank) when context indicates a CD insert.
 */
export function deriveSignatureLocationFromItemType(rawSigLoc = '', context = {}) {
  const current = normalizeStr(rawSigLoc);
  const ctx = context && typeof context === 'object' ? context : {};
  let specsText = '';
  if (typeof ctx.specs === 'string') {
    specsText = ctx.specs;
  } else if (ctx.specs && typeof ctx.specs === 'object' && !Array.isArray(ctx.specs)) {
    specsText = Object.entries(ctx.specs).map(([k, v]) => `${k}: ${v}`).join(' ');
  }
  const combined = [
    specsText,
    ctx.item_subtype,
    ctx.category,
    ctx.title,
    ctx.item_name,
    ctx.media_format
  ].map(v => normalizeStr(v)).filter(Boolean).join(' ');

  if (/\bcd\s+insert\b|\binsert\b/i.test(combined)) {
    if (!current || /^album\s*cover$/i.test(current)) {
      return 'CD Insert';
    }
  }
  return current;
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
  photoEvidence = {},
  inspectedPhotoTypes = []
} = {}) {
  const safeRecord = record && typeof record === 'object' ? record : {};
  const safeExtracted = extracted && typeof extracted === 'object' ? extracted : {};
  const safeConf = fieldConfidence && typeof fieldConfidence === 'object' ? fieldConfidence : {};
  const safeEvidence = photoEvidence && typeof photoEvidence === 'object' ? photoEvidence : {};
  const safePhotoTypes = Array.isArray(inspectedPhotoTypes) ? inspectedPhotoTypes : [];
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
    ['media_format', 'media_format'],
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
  const unmeasuredFields = [];
  const semanticFlaggedConflicts = [];

  for (const [extKey, recKey] of COMPARE_KEYS) {
    let propVal = normalizeStr(safeExtracted[extKey] ?? safeExtracted[recKey]);
    if (extKey === 'brand') {
      propVal = cleanBrandValue(propVal);
    }
    if (!propVal) continue;

    // Vague dimension values (Custom, Custom Display, N/A, Unknown) do not count as fills
    if (recKey === 'dimensions' || recKey === 'frame_dimensions') {
      if (isVagueDimensionValue(propVal)) {
        const entry = {
          field: recKey,
          status: 'unmeasured',
          raw_value: propVal,
          can_override: false,
          can_fill_blank: false,
          reason: `Unmeasured: vague dimension "${propVal}" omitted.`
        };
        entries[recKey] = entry;
        unmeasuredFields.push(entry);
        continue;
      }
    }

    // Container claims (Jewel Case, Box, Case) require explicit photo evidence
    if (recKey === 'media_format' && isContainerClaim(propVal)) {
      if (!hasContainerPhotoEvidence(propVal, safeEvidence, safePhotoTypes)) {
        continue;
      }
    }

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
    const semanticFlags = [];
    if (recKey === 'brand') {
      const entityCandidates = [
        safeRecord.team_or_band,
        safeRecord.athlete_person,
        safeRecord.athlete,
        safeExtracted.team_or_band,
        safeExtracted.athlete_person,
        safeExtracted.athlete
      ].map(v => normalizeLower(v)).filter(Boolean);
      if (entityCandidates.includes(normalizeLower(propVal))) {
        semanticFlags.push({
          code: 'SEMANTIC_BRAND_IS_ARTIST',
          severity: 'warning',
          current_value: recVal,
          proposed_value: propVal,
          message: `SEMANTIC_BRAND_IS_ARTIST: Proposed Brand "${propVal}" matches the artist/band/franchise instead of a label or manufacturer (current: "${recVal}").`
        });
      }
    } else if (recKey === 'sport_genre') {
      const recDomain = classifyItemDomain(safeRecord, safeRecord);
      const extDomain = classifyItemDomain(safeExtracted, safeExtracted);
      const isEnt = recDomain === 'music' || recDomain === 'entertainment' ||
        extDomain === 'music' || extDomain === 'entertainment' ||
        isEntertainmentGenre(recVal) || isEntertainmentGenre(propVal);
      if (isEnt) {
        semanticFlags.push({
          code: 'SEMANTIC_GENRE_CHANGE',
          severity: 'warning',
          current_value: recVal,
          proposed_value: propVal,
          message: `SEMANTIC_GENRE_CHANGE: Genre change on entertainment item ("${recVal}" -> "${propVal}"). Verify before overriding.`
        });
      }
    }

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
      semantic_flags: semanticFlags,
      reason: semanticFlags.length > 0
        ? semanticFlags.map(f => f.message).join(' ')
        : (isVerifiedField
          ? `Verified record field "${recKey}" ("${recVal}") differs from AI proposal ("${propVal}"). Explicit per-field selection required to override.`
          : `Record "${recKey}" ("${recVal}") differs from AI proposal ("${propVal}").`)
    };
    entries[recKey] = entry;
    conflicts.push(entry);
    if (semanticFlags.length > 0) {
      semanticFlaggedConflicts.push(entry);
    }
  }

  return {
    entries,
    conflicts,
    blockedFields,
    blankFills,
    lowConfidence,
    unmeasuredFields,
    semanticFlaggedConflicts,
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
  'shadow box',
  'display case',
  'cd insert',
  'album flat',
  'signed',
  'autographed',
  'inscribed',
  'framed',
  'matted',
  'display',
  'insert',
  'booklet',
  'coa',
  'loa',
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

const TITLE_STOPWORDS = new Set([
  'a', 'an', 'the', 'of', 'in', 'on', 'with', 'for', 'to', 'and', 'or', 'by', 'w', 'at', 'from', 'is', 'as'
]);

const SIGNED_MEDIUM_PATTERNS = Object.freeze([
  ['insert', /\b(?:cd\s+)?insert\b|\bbooklet\b|\balbum\s+flat\b|\bart\s+card\b/i],
  ['cd', /\bcd\b|\bcompact\s+disc\b|\bdisc\b/i],
  ['vinyl', /\bvinyl\b|\blp\b|\brecord\b/i],
  ['photo', /\bphoto\b|\bphotograph\b|\b8x10\b|\b11x14\b|\b16x20\b|\bposter\b|\bprint\b/i],
  ['ball', /\b(?:base|foot|basket|soccer|volley|soft)?ball\b/i],
  ['jersey', /\bjersey\b/i],
  ['mini_helmet', /\bmini\s+helmet\b/i],
  ['helmet', /\bhelmet\b/i],
  ['bat', /\bbat\b/i],
  ['puck', /\bpuck\b/i],
  ['glove', /\bglove\b/i],
  ['pickguard', /\bpick\s*guard\b/i],
  ['guitar', /\bguitar\b/i],
  ['card', /\b(?:trading\s+|sports\s+)?card\b/i],
  ['funko', /\bfunko(?:\s+pop)?\b/i],
  ['hat', /\bhat\b|\bcap\b/i]
]);

/**
 * Detects the signed physical medium from title text and/or record fields.
 * Ordered specific-before-generic so "CD Insert" resolves to "insert", never "cd".
 */
export function detectSignedMedium(text = '', record = {}) {
  const safeRec = record && typeof record === 'object' ? record : {};
  let specsText = '';
  if (typeof safeRec.specs === 'string') {
    specsText = safeRec.specs;
  } else if (safeRec.specs && typeof safeRec.specs === 'object' && !Array.isArray(safeRec.specs)) {
    specsText = Object.entries(safeRec.specs).map(([k, v]) => `${k}: ${v}`).join(' ');
  }
  const sources = [
    safeRec.signature_location,
    safeRec.signed_surface,
    safeRec.item_subtype,
    safeRec.media_format,
    specsText,
    safeRec.category,
    text
  ].map(v => normalizeStr(v)).filter(Boolean);

  const combined = sources.join(' ');
  if (!combined) return '';
  for (const [medium, re] of SIGNED_MEDIUM_PATTERNS) {
    if (re.test(combined)) return medium;
  }
  return '';
}

/**
 * Analyzes title changes between current title and AI-proposed title.
 * Exhaustively flags every dropped meaningful token, preserves dropped Title-Case phrases
 * (e.g. "Moon Music"), and flags signed-medium changes as a hard warning requiring acknowledgement.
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
  const coveredWordsLower = new Set();

  const addDropped = (token, code = 'TITLE_TOKEN_DROPPED', field = null, message = null) => {
    const clean = normalizeStr(token);
    if (!clean) return;
    if (droppedTokens.some(t => t.toLowerCase() === clean.toLowerCase())) return;
    droppedTokens.push(clean);
    for (const w of clean.toLowerCase().split(/\s+/)) {
      const stripped = w.replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, '');
      if (stripped) coveredWordsLower.add(stripped);
    }
    const entry = {
      code,
      severity: 'warning',
      token: clean,
      message: message || `Proposed title dropped verified attribute "${clean}".`
    };
    if (field) entry.field = field;
    warnings.push(entry);
  };

  if (!newTitle || oldTitle === newTitle) {
    return {
      changed: false,
      dropped_tokens: droppedTokens,
      added_tokens: addedTokens,
      warnings,
      blocking_conflicts: blockingConflicts,
      signed_medium_changed: false,
      requires_acknowledgement: false,
      has_warnings: false
    };
  }

  // 1. Check canonical record tokens first (multi-word phrases like album_title stay intact)
  const recordChecks = [
    { key: 'cert_number', label: 'cert number', val: normalizeStr(safeRecord.cert_number).replace(/^#/, '') },
    { key: 'authenticator', label: 'authenticator', val: normalizeStr(safeRecord.authenticator) },
    { key: 'auth_type', label: 'auth type', val: normalizeStr(safeRecord.auth_type) },
    { key: 'size', label: 'size', val: normalizeStr(safeRecord.size) },
    { key: 'inscription', label: 'inscription', val: normalizeStr(safeRecord.inscription) },
    { key: 'framing_status', label: 'framing/display type', val: normalizeStr(safeRecord.framing_status) },
    { key: 'album_title', label: 'album title', val: normalizeStr(safeRecord.album_title) },
    { key: 'card_set', label: 'card set', val: normalizeStr(safeRecord.card_set) },
    { key: 'model', label: 'model', val: normalizeStr(safeRecord.model) },
    { key: 'equipment_model', label: 'equipment model', val: normalizeStr(safeRecord.equipment_model) },
    { key: 'item_subtype', label: 'item subtype', val: normalizeStr(safeRecord.item_subtype) },
    { key: 'category', label: 'category', val: normalizeStr(safeRecord.category) },
    { key: 'signature_location', label: 'signature location', val: normalizeStr(safeRecord.signature_location) },
    { key: 'signed_surface', label: 'signed surface', val: normalizeStr(safeRecord.signed_surface) },
    { key: 'media_format', label: 'media format', val: normalizeStr(safeRecord.media_format) },
    { key: 'jersey_style', label: 'jersey style', val: normalizeStr(safeRecord.jersey_style) },
    { key: 'athlete_person', label: 'athlete/signer', val: normalizeStr(safeRecord.athlete_person) },
    { key: 'team_or_band', label: 'team/band', val: normalizeStr(safeRecord.team_or_band) }
  ];
  for (const chk of recordChecks) {
    if (!chk.val) continue;
    const escaped = chk.val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = chk.key === 'size'
      ? new RegExp(`(?:\\bsize\\s+)?\\b${escaped}\\b`, 'i')
      : new RegExp(escaped, 'i');
    if (re.test(oldTitle) && !re.test(newTitle)) {
      addDropped(
        chk.val,
        'TITLE_VERIFIED_TOKEN_DROPPED',
        chk.key,
        `Proposed title dropped verified ${chk.label} "${chk.val}".`
      );
    }
  }

  // 2. Check verified attribute phrases (skip single words already covered by a dropped phrase)
  for (const phrase of VERIFIED_TITLE_PHRASES) {
    const re = new RegExp(`\\b${phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    const inOld = re.test(oldLower);
    const inNew = re.test(newLower);
    if (inOld && !inNew) {
      const phraseWords = phrase.toLowerCase().split(/\s+/).filter(Boolean);
      const alreadyCovered = phraseWords.length === 1 && coveredWordsLower.has(phraseWords[0]);
      if (!alreadyCovered) {
        addDropped(phrase, 'TITLE_TOKEN_DROPPED');
      }
    } else if (!inOld && inNew) {
      addedTokens.push(phrase);
    }
  }

  // 3. Exhaustive remaining-token check, preserving dropped consecutive Title-Case phrases (e.g. "Moon Music")
  const oldRawWords = oldTitle.split(/\s+/).filter(Boolean);
  const newWordSet = new Set(
    newTitle
      .toLowerCase()
      .split(/\s+/)
      .map(w => w.replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, ''))
      .filter(Boolean)
  );
  const isTitleCaseWord = (w) => /^[A-Z][a-z0-9]+$/.test(w);
  const cleanWord = (w) => w.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, '');

  for (let i = 0; i < oldRawWords.length; i++) {
    const rawW = cleanWord(oldRawWords[i]);
    if (!rawW || rawW.length < 2) continue;
    const wl = rawW.toLowerCase();
    if (TITLE_STOPWORDS.has(wl) || newWordSet.has(wl) || coveredWordsLower.has(wl)) continue;

    // Group consecutive dropped Title-Case words into a single phrase (e.g., "Moon Music")
    if (isTitleCaseWord(rawW)) {
      const phraseParts = [rawW];
      let j = i + 1;
      while (j < oldRawWords.length) {
        const nextW = cleanWord(oldRawWords[j]);
        const nextL = nextW.toLowerCase();
        if (!nextW || !isTitleCaseWord(nextW) || TITLE_STOPWORDS.has(nextL) || newWordSet.has(nextL) || coveredWordsLower.has(nextL)) {
          break;
        }
        phraseParts.push(nextW);
        j++;
      }
      const phrase = phraseParts.join(' ');
      addDropped(phrase, 'TITLE_TOKEN_DROPPED');
      i = j - 1;
      continue;
    }

    addDropped(rawW, 'TITLE_TOKEN_DROPPED');
  }

  // 4. Detect conflicting cert number introduced in new title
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

  // 5. Hard warning: signed medium changed (e.g. insert -> cd, photo -> ball, jersey -> helmet)
  const oldMedium = detectSignedMedium(oldTitle, safeRecord);
  const newMedium = detectSignedMedium(newTitle, {});
  const signedMediumChanged = Boolean(oldMedium && newMedium && oldMedium !== newMedium);
  if (signedMediumChanged) {
    const medMsg = `Proposed title changes signed medium from "${oldMedium}" to "${newMedium}". Explicit acknowledgement required before applying.`;
    const medWarn = {
      code: 'TITLE_SIGNED_MEDIUM_CHANGED',
      severity: 'hard_warning',
      from_medium: oldMedium,
      to_medium: newMedium,
      requires_acknowledgement: true,
      message: medMsg
    };
    blockingConflicts.push(medWarn);
    warnings.push(medWarn);
  }

  return {
    changed: true,
    dropped_tokens: Array.from(new Set(droppedTokens)),
    added_tokens: Array.from(new Set(addedTokens)),
    warnings,
    blocking_conflicts: blockingConflicts,
    signed_medium_changed: signedMediumChanged,
    requires_acknowledgement: Boolean(signedMediumChanged || blockingConflicts.length > 0),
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
