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
  'Mixed Martial Arts',
  'Wrestling',
  'Pro Wrestling',
  'Racing',
  'Auto Racing',
  'Motorsport',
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
  'Multi-Sport'
]);

export const CONTROLLED_LEAGUES = Object.freeze([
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
  'NWSL',
  'UFC',
  'WWE',
  'NASCAR',
  'Formula 1',
  'F1',
  'IndyCar',
  'Bellator',
  'PFL'
]);

export const LEAGUE_TO_SPORT_HINT = Object.freeze({
  nfl: 'Football',
  nba: 'Basketball',
  mlb: 'Baseball',
  nhl: 'Hockey',
  mls: 'Soccer',
  wnba: 'Basketball',
  cfl: 'Football',
  pga: 'Golf',
  lpga: 'Golf',
  atp: 'Tennis',
  wta: 'Tennis',
  nwsl: 'Soccer',
  ufc: 'MMA',
  bellator: 'MMA',
  pfl: 'MMA',
  wwe: 'Wrestling',
  nascar: 'Auto Racing',
  'formula 1': 'Auto Racing',
  f1: 'Auto Racing',
  indycar: 'Auto Racing'
});

const CONTROLLED_SPORT_SET = new Set(CONTROLLED_SPORTS.map(s => s.toLowerCase()));
const CONTROLLED_LEAGUE_SET = new Set(CONTROLLED_LEAGUES.map(s => s.toLowerCase()));

export const PLACEHOLDER_GENRE_SET = Object.freeze(new Set([
  'other',
  'n/a',
  'na',
  'not applicable',
  'does not apply',
  'unknown',
  'none',
  'various',
  'general',
  'misc',
  'miscellaneous'
]));

export const DEFAULT_EXCLUDED_PROPS_NOTE = 'Display props, stands, or frames shown in photos are not included unless explicitly listed under What Is Included.';

export const SIGNED_MEDIUM_LOCKED_FIELDS = Object.freeze([
  'signature_location',
  'signed_surface',
  'media_format',
  'item_subtype'
]);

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
 * Returns true if the string is a controlled league/promotion (NFL, NBA, MLB, UFC, WWE, etc.).
 * Leagues must not be written into the Sport aspect.
 */
export function isControlledLeague(raw) {
  const clean = normalizeLower(raw);
  if (!clean) return false;
  return CONTROLLED_LEAGUE_SET.has(clean);
}

/**
 * Returns true when a Genre value is a placeholder (Other, N/A, Unknown, etc.).
 */
export function isPlaceholderGenreValue(raw) {
  const clean = normalizeLower(raw);
  if (!clean) return true;
  return PLACEHOLDER_GENRE_SET.has(clean);
}

/**
 * Cleans a Genre value, returning '' when empty or placeholder.
 */
export function cleanGenreValue(raw) {
  const clean = normalizeStr(raw);
  if (!clean || isPlaceholderGenreValue(clean)) return '';
  return clean;
}

/**
 * Returns true if the string is in the controlled sports vocabulary.
 * Standalone leagues (NFL, NBA, MLB, NHL, UFC, WWE, etc.) return false.
 */
export function isControlledSport(raw) {
  const clean = normalizeLower(raw);
  if (!clean) return false;
  if (CONTROLLED_SPORT_SET.has(clean)) return true;
  if (CONTROLLED_LEAGUE_SET.has(clean)) return false;
  // Support compound eBay sport strings like "Hockey-NHL", "Basketball-NBA", "Baseball-MLB"
  const parts = clean.split(/[-/|,]+/).map(p => p.trim()).filter(Boolean);
  if (
    parts.length >= 2 &&
    parts.some(p => CONTROLLED_SPORT_SET.has(p)) &&
    parts.every(p => CONTROLLED_SPORT_SET.has(p) || CONTROLLED_LEAGUE_SET.has(p))
  ) {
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
  const raw = String(val ?? '').trim();
  if (raw.length === 0) return true;
  if (field === 'description') {
    const stripped = raw
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return stripped.length === 0;
  }
  return false;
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

const MEASURED_DIMENSION_RE = /^\s*\d+(?:\.\d+)?\s*(?:x|\u00d7|by)\s*\d+(?:\.\d+)?(?:\s*(?:x|\u00d7|by)\s*\d+(?:\.\d+)?)?\s*(?:in|inch|inches|"|cm|mm|ft)?\s*$/i;
const VAGUE_DIMENSION_PHRASE_RE = /\b(custom|standard|regular|full\s*size|approx|approximately|varies|n\/a|unknown|tbd|see\s*photos?|not\s*measured|unmeasured|oversize|large\s*frame|medium\s*frame|small\s*frame)\b/i;

/**
 * Returns true for vague/non-measurement dimension placeholders (e.g. Custom, Standard, Approx 8x10, N/A, Unknown).
 * AI-008 Issue 14: requires measured numeric values or blank + unmeasured flag.
 */
export function isVagueDimensionValue(raw) {
  const clean = normalizeLower(raw);
  if (!clean) return false;
  if (VAGUE_DIMENSION_SET.has(clean)) return true;
  if (VAGUE_DIMENSION_PHRASE_RE.test(clean)) return true;
  if (!MEASURED_DIMENSION_RE.test(clean)) return true;
  return false;
}

/**
 * Cleans a dimension value, returning '' when blank or vague/unmeasured.
 */
export function cleanDimensionValue(raw) {
  const clean = normalizeStr(raw);
  if (!clean || isVagueDimensionValue(clean)) return '';
  return clean;
}

const CONTAINER_CLAIM_RE = /\b(jewel\s*case|display\s*case|acrylic\s*case|uv\s*case|shadow\s*box|original\s*box|retail\s*box|presentation\s*box|bat\s*stand|ball\s*stand|helmet\s*stand|display\s*stand|easel|ready\s*to\s*hang|hanging\s*hardware|box|case)\b/i;
const CONTAINER_EVIDENCE_RE = /\b(jewel[_\s-]*case|display[_\s-]*case|acrylic[_\s-]*case|case|box|packaging)\b/i;

export const TYPED_ITEM_CLAIM_PATTERNS = Object.freeze([
  { type: 'jewel_case', re: /\bjewel\s*case\b/i, evidenceRe: /\bjewel[_\s-]*case\b/i, code: 'CONTAINER_CLAIM_WITHOUT_EVIDENCE', label: 'Jewel Case' },
  { type: 'display_case', re: /\b(display\s*case|acrylic\s*case|uv\s*case|shadow\s*box)\b/i, evidenceRe: /\b(display[_\s-]*case|acrylic[_\s-]*case|uv[_\s-]*case|shadow[_\s-]*box)\b/i, code: 'CONTAINER_CLAIM_WITHOUT_EVIDENCE', label: 'Display Case' },
  { type: 'stand', re: /\b(bat\s*stand|ball\s*stand|helmet\s*stand|display\s*stand|easel)\b/i, evidenceRe: /\b(bat[_\s-]*stand|ball[_\s-]*stand|helmet[_\s-]*stand|display[_\s-]*stand|stand|easel)\b/i, code: 'CONTAINER_CLAIM_WITHOUT_EVIDENCE', label: 'Display Stand' },
  { type: 'box', re: /\b(original\s*box|retail\s*box|presentation\s*box|box\s+included)\b/i, evidenceRe: /\b(original[_\s-]*box|retail[_\s-]*box|presentation[_\s-]*box|box)\b/i, code: 'CONTAINER_CLAIM_WITHOUT_EVIDENCE', label: 'Box' },
  { type: 'ready_to_hang', re: /\b(ready\s*to\s*hang|wall[- ]?mount(?:ed|ing)?\s*(?:hardware|ready)|hanging\s*hardware\s*included)\b/i, evidenceRe: /\b(hanging[_\s-]*hardware|sawtooth|d[- ]?ring|wall[_\s-]*mount|wire[_\s-]*hanger|ready[_\s-]*to[_\s-]*hang|frame[_\s-]*back)\b/i, code: 'READY_TO_HANG_UNVERIFIED', label: 'Ready to hang' },
  { type: 'pair_or_set', re: /\b(matching\s*pair|pair|set\s*of\s*[2-9]\d*|lot\s*of\s*[2-9]\d*)\b/i, evidenceRe: /\b(pair|matching[_\s-]*pair|item[_\s-]*count|quantity[_\s-]*[2-9]|both|two|set[_\s-]*of[_\s-]*[2-9])\b/i, code: 'PAIR_OR_QTY_UNVERIFIED', label: 'Pair / Multi-unit' }
]);

const BAT_ITEM_RE = /\bbat\b/i;
const BAT_STAND_RE = /\bbat\s*stand\b/i;

/**
 * Returns true when text claims a physical container/prop/framing inclusion (Jewel Case, Box, Case, Stand, Ready to hang).
 */
export function isContainerClaim(raw) {
  return CONTAINER_CLAIM_RE.test(normalizeStr(raw));
}

/**
 * Returns true only when photo evidence or inspected photo types explicitly confirm a container/prop claim.
 */
export function hasContainerPhotoEvidence(claimText = '', photoEvidence = {}, inspectedPhotoTypes = []) {
  const claim = normalizeLower(claimText);
  if (!claim) return false;
  const typesList = Array.isArray(inspectedPhotoTypes) ? inspectedPhotoTypes : [];
  const safeEv = photoEvidence && typeof photoEvidence === 'object' && !Array.isArray(photoEvidence)
    ? photoEvidence
    : {};
  const evText = Object.entries(safeEv)
    .map(([k, v]) => `${k} ${typeof v === 'string' ? v : JSON.stringify(v || '')}`)
    .join(' ');
  const combinedEvidence = `${typesList.map(t => normalizeStr(t)).join(' ')} ${evText}`.trim();
  if (!combinedEvidence) return false;

  // Typed claim check: require specific matching evidence for typed claims (stand, jewel_case, ready_to_hang, pair_or_set)
  for (const spec of TYPED_ITEM_CLAIM_PATTERNS) {
    if (spec.re.test(claim)) {
      return spec.evidenceRe.test(combinedEvidence);
    }
  }
  return CONTAINER_EVIDENCE_RE.test(combinedEvidence);
}

/**
 * Checks text/fields for unsupported container, framing, stand mismatch, ready-to-hang, and pair/set claims.
 * Bat stands are always rejected for non-bat items.
 */
export function detectUnsupportedContainerOrPropClaims(text = '', { item = {}, attrs = {}, photoEvidence = {}, inspectedPhotoTypes = [] } = {}) {
  const raw = normalizeStr(text);
  if (!raw) return { ok: true, violations: [], cleanedText: raw };
  const itemText = [
    item?.item_type, attrs?.item_type,
    item?.item_subtype, attrs?.item_subtype,
    item?.category, attrs?.product_type,
    item?.item_name, item?.title
  ].map(v => normalizeStr(v)).filter(Boolean).join(' ');
  const subtypeLower = normalizeLower(item?.item_subtype || attrs?.item_subtype || '');
  const isBat = (/\bbaseball\s+bat\b|\bmini\s+bat\b|\bbat\b(?!\s*(?:man|ter))/i.test(itemText)) &&
    !/\b(baseball|football|basketball|helmet|card|photo|jersey|cd|vinyl)\b/i.test(subtypeLower);
  const includedText = normalizeStr(item?.included_in_sale || attrs?.included_in_sale || '');
  const violations = [];
  let cleaned = raw;

  if (BAT_STAND_RE.test(raw) && !isBat) {
    violations.push({
      code: 'PROP_STAND_TYPE_MISMATCH',
      claim_type: 'stand',
      match: 'bat stand',
      message: 'Bat stand cannot be claimed for a non-bat item.'
    });
    cleaned = cleaned.replace(/\b(?:includes?\s+|with\s+)?(?:a\s+)?bat\s*stand\b/gi, '').replace(/\s{2,}/g, ' ').trim();
  }

  for (const spec of TYPED_ITEM_CLAIM_PATTERNS) {
    const m = raw.match(spec.re);
    if (!m) continue;
    if (spec.type === 'stand' && BAT_STAND_RE.test(m[0]) && !isBat) continue;
    // Allow Pair only when item_subtype itself is explicitly paired (e.g. Drum Stick Pair) and photo-evidenced
    const hasFlag = (spec.type === 'jewel_case' || spec.type === 'display_case' || spec.type === 'box')
      ? Boolean(item?.case_included || attrs?.case_included)
      : (spec.type === 'stand'
        ? Boolean(item?.stand_included || attrs?.stand_included)
        : (spec.type === 'ready_to_hang'
          ? Boolean(item?.hardware_included || attrs?.hardware_included)
          : false));
    const explicitlyIncluded = hasFlag && spec.re.test(includedText);
    const hasPhoto = hasContainerPhotoEvidence(m[0], photoEvidence, inspectedPhotoTypes);
    if (explicitlyIncluded || hasPhoto) continue;
    // For ready_to_hang, also allow explicit hanger-ready frame flag in framing_status
    if (spec.type === 'ready_to_hang' && /\bhanger[- ]?ready|ready\s*to\s*hang\b/i.test(normalizeStr(item?.framing_status || attrs?.framing_status))) {
      continue;
    }
    violations.push({
      code: spec.code,
      claim_type: spec.type,
      match: m[0],
      message: `${spec.label} claim ("${m[0]}") lacks matching photo or explicit included evidence.`
    });
    cleaned = cleaned.replace(new RegExp(`\\b(?:includes?\\s+|with\\s+|comes?\\s+with\\s+)?(?:a\\s+|an\\s+)?${spec.re.source}\\b`, 'gi'), '')
      .replace(/\s{2,}/g, ' ')
      .replace(/^[,;.\s-]+|[,;.\s-]+$/g, '')
      .trim();
  }

  return { ok: violations.length === 0, violations, cleanedText: cleaned };
}

/**
 * Derives evidenced quantity (defaults to 1 unless photo evidence confirms count >= 2).
 */
export function deriveEvidencedQuantity({ proposedQty = 1, photoEvidence = {}, inspectedPhotoTypes = [], itemType = '', title = '' } = {}) {
  const num = Number(proposedQty);
  const wantQty = Number.isFinite(num) && num >= 1 ? Math.floor(num) : 1;
  if (wantQty <= 1) return { quantity: 1, verified: true, warning: null };
  const safeEv = photoEvidence && typeof photoEvidence === 'object' && !Array.isArray(photoEvidence) ? photoEvidence : {};
  const evCount = Number(safeEv.item_count ?? safeEv.quantity ?? safeEv.count ?? 0);
  const hasPhotoCount = (Number.isFinite(evCount) && evCount >= wantQty) ||
    hasContainerPhotoEvidence('pair', safeEv, inspectedPhotoTypes);
  const isIntrinsicPair = /\bdrum\s*stick\s*pair\b/i.test(`${itemType} ${title}`);
  if (hasPhotoCount || (isIntrinsicPair && wantQty === 2 && hasContainerPhotoEvidence('pair', safeEv, inspectedPhotoTypes))) {
    return { quantity: wantQty, verified: true, warning: null };
  }
  return {
    quantity: 1,
    verified: false,
    warning: {
      code: 'PAIR_OR_QTY_UNVERIFIED',
      proposed_qty: wantQty,
      message: `Quantity ${wantQty} lacks photo count evidence; defaulted to 1.`
    }
  };
}

/**
 * Validates that a signature location belongs to the item's category vocabulary.
 * Strictly blocks bat-only "Barrel" from leaking onto balls, helmets, hats, media, or cards.
 */
export function validateSignatureLocationForCategory(sigLoc = '', { itemType = '', category = '', itemSubtype = '' } = {}) {
  const loc = normalizeStr(sigLoc);
  if (!loc) return { ok: true, code: null, message: null };
  const ctx = `${itemType} ${category} ${itemSubtype}`.toLowerCase();
  const subLow = normalizeLower(itemSubtype);
  const isBat = (/\bbaseball\s+bat\b|\bmini\s+bat\b|\bbat\b(?!\s*(?:man|ter))/.test(ctx)) &&
    !/\b(baseball|football|basketball|helmet|mini\s*helmet|hat|cap|cd|vinyl|card|jersey|photo)\b/.test(subLow);
  if (/\bbarrel\b/i.test(loc) && !isBat) {
    return {
      ok: false,
      code: 'SIGNATURE_LOCATION_CATEGORY_MISMATCH',
      message: `Signature location "${loc}" is bat-only and cannot be used for "${category || itemSubtype || itemType || 'non-bat item'}".`
    };
  }
  if (/\bon[- ]?card|sticker\s*auto\b/i.test(loc) && !/\bcard\b/.test(ctx)) {
    return {
      ok: false,
      code: 'SIGNATURE_LOCATION_CATEGORY_MISMATCH',
      message: `Signature location "${loc}" is trading-card-only and does not match "${category || itemSubtype || itemType}".`
    };
  }
  if (/\b(pickguard|guitar\s*body|headstock)\b/i.test(loc) && !/\b(guitar|pickguard|instrument|bass)\b/.test(ctx)) {
    return {
      ok: false,
      code: 'SIGNATURE_LOCATION_CATEGORY_MISMATCH',
      message: `Signature location "${loc}" is guitar/instrument-only and does not match "${category || itemSubtype || itemType}".`
    };
  }
  return { ok: true, code: null, message: null };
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

    // 2. Semantic Sport check (leagues like NFL/NBA/UFC rejected as Sport; MMA accepted as Sport)
    if (keyLower === 'sport') {
      const leagueSports = values.filter(v => isControlledLeague(v) && !CONTROLLED_SPORT_SET.has(normalizeLower(v)));
      const nonLeagueBadSports = values.filter(v => !leagueSports.includes(v) && (!isControlledSport(v) || isEntertainmentGenre(v)));
      if (leagueSports.length > 0) {
        pollutedKeys.push(key);
        const hint = LEAGUE_TO_SPORT_HINT[normalizeLower(leagueSports[0])] || '';
        warnings.push({
          code: 'SEMANTIC_LEAGUE_AS_SPORT',
          severity: 'warning',
          field: 'aspects',
          aspect: key,
          value: leagueSports.join(', '),
          suggested_aspect: 'League',
          suggested_sport: hint || null,
          message: `League/promotion "${leagueSports.join(', ')}" cannot be assigned to Sport aspect. Use League instead${hint ? ` (Sport: ${hint})` : ''}.`
        });
      }
      if (nonLeagueBadSports.length > 0) {
        pollutedKeys.push(key);
        warnings.push({
          code: 'SEMANTIC_SPORT_POLLUTION',
          severity: 'warning',
          field: 'aspects',
          aspect: key,
          value: nonLeagueBadSports.join(', '),
          suggested_aspect: 'Genre',
          message: `Non-sport value "${nonLeagueBadSports.join(', ')}" assigned to Sport aspect. Entertainment items must use Genre instead of Sport.`
        });
        if (!Object.keys(sanitizedAspects).some(k => k.toLowerCase() === 'genre')) {
          sanitizedAspects.Genre = Array.isArray(rawVal) ? nonLeagueBadSports : nonLeagueBadSports[0];
        }
      }
      if (leagueSports.length > 0 || nonLeagueBadSports.length > 0) {
        const validSports = values.filter(v => isControlledSport(v) && !isEntertainmentGenre(v));
        if (validSports.length > 0) {
          sanitizedAspects[key] = Array.isArray(rawVal) ? validSports : validSports[0];
        }
        continue;
      }
    }

    // 2b. Placeholder Genre check (never retain Other, N/A, Unknown, etc.)
    if (keyLower === 'genre') {
      const cleanedGenres = values.filter(v => !isPlaceholderGenreValue(v));
      if (cleanedGenres.length === 0) {
        warnings.push({
          code: 'PLACEHOLDER_GENRE_OMITTED',
          severity: 'info',
          field: 'aspects',
          aspect: key,
          value: values.join(', '),
          message: `Placeholder Genre "${values.join(', ')}" omitted.`
        });
        continue;
      }
      sanitizedAspects[key] = Array.isArray(rawVal) ? cleanedGenres : cleanedGenres[0];
      continue;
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
  const duplicates = [];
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

  // AI-008 Issue 2: enforce strictly one value per canonical key
  const seenCanonicalKeys = new Map();
  for (const entry of entries) {
    const canonKey = normalizeSpecKeyCanonical(entry.key) || entry.key.toLowerCase();
    if (seenCanonicalKeys.has(canonKey)) {
      const prev = seenCanonicalKeys.get(canonKey);
      const dup = {
        code: 'SPECS_DUPLICATE_KEY',
        field: canonKey,
        spec_key: entry.key,
        previous_value: prev.value,
        spec_value: entry.value,
        message: `Duplicate canonical spec key "${entry.key}" ("${prev.value}" and "${entry.value}"). Only one value per key is allowed.`
      };
      duplicates.push(dup);
      conflicts.push(dup);
    } else {
      seenCanonicalKeys.set(canonKey, entry);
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
    conflicts,
    duplicates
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
 * Returns true only when at least one inspected photo type represents an
 * authentication sticker, COA, cert card, or hologram (excluding negated tags).
 */
export function hasInspectedAuthPhotoType(photoTypes = []) {
  const safeTypes = Array.isArray(photoTypes)
    ? photoTypes.map(t => normalizeStr(t)).filter(Boolean)
    : [];
  return safeTypes.some(t => {
    const low = t.toLowerCase();
    if (/\b(?:no|un|non|missing|without)[_\s-]?(?:auth|coa|cert|sticker|hologram|holo)/i.test(low)) {
      return false;
    }
    return /(auth|coa|cert|sticker|hologram|holo)/i.test(low);
  });
}

/**
 * Builds normalized photo coverage summary reported by extractItemDetailsFromPhotos.
 * Server-side gate: never allows auth_photo_inspected=true unless an inspected photo
 * type actually confirms an authentication photo/COA/sticker/hologram.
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
  const inspectedNum = Math.max(0, Number(inspectedCount) || 0);
  const effectiveTypes = inspectedNum > 0 ? safeTypes.slice(0, inspectedNum) : safeTypes;
  const detectedAuth = hasInspectedAuthPhotoType(effectiveTypes);
  const resolvedAuth = detectedAuth && authPhotoInspected !== false;
  const authPhotoClaimRejected = authPhotoInspected === true && !detectedAuth;
  return {
    total_available: Math.max(inspectedNum, Number(totalAvailable) || 0),
    inspected_count: inspectedNum,
    uninspected_count: Math.max(0, (Number(totalAvailable) || 0) - inspectedNum),
    cap,
    inspected_photo_types: effectiveTypes,
    auth_photo_inspected: resolvedAuth,
    auth_photo_claim_rejected: authPhotoClaimRejected,
    summary_label: `${inspectedNum} of ${Math.max(inspectedNum, Number(totalAvailable) || 0)} photos inspected`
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

// =========================================================================
// AI-008 Tranche 1 (Critical Issues 1-6) Shared Deterministic Guardrails
// =========================================================================

export const AUTH_IMMUTABLE_FIELDS = Object.freeze(['authenticator', 'auth_type']);

const CERT_PLACEHOLDER_RE = /^(?:n\/?a|tbd|pending|unknown|none|null|placeholder|x{3,}|\[.*cert.*\]|-+)$/i;

export function isPlaceholderCertValue(raw) {
  const s = normalizeStr(raw).replace(/^#/, '').trim();
  if (!s) return true;
  return CERT_PLACEHOLDER_RE.test(s);
}

/**
 * Returns true when an authentication tier represents hologram/sticker-only
 * (must never be escalated to "COA", "Certificate of Authenticity", or "LOA").
 */
export function isHologramOnlyTier(authType = '') {
  const clean = normalizeLower(authType);
  if (!clean) return false;
  if (/\b(?:coa|loa|certificate\s+of\s+authenticity|letter\s+of\s+authenticity|full\s+loa|basic\s+cert)\b/.test(clean)) {
    return false;
  }
  return /\b(?:hologram(?:\s+only)?|sticker(?:\s+only)?|holo|team\s*\/?\s*league\s*holo)\b/.test(clean);
}

const CANONICAL_SPEC_ALIAS_MAP = Object.freeze({
  'cert': 'Certification Number',
  'cert #': 'Certification Number',
  'cert number': 'Certification Number',
  'certificate number': 'Certification Number',
  'certification number': 'Certification Number',
  'coa #': 'Certification Number',
  'authentication number': 'Certification Number',
  'authenticator': 'Autograph Authentication',
  'authentication': 'Autograph Authentication',
  'autograph authentication': 'Autograph Authentication',
  'auth type': 'Auth Type',
  'authentication tier': 'Auth Type',
  'brand': 'Brand',
  'team': 'Team',
  'sports team': 'Team',
  'band': 'Band',
  'franchise': 'Franchise',
  'player': 'Player/Athlete',
  'athlete': 'Player/Athlete',
  'player/athlete': 'Player/Athlete',
  'player name': 'Player/Athlete',
  'signer': 'Player/Athlete',
  'sport': 'Sport',
  'genre': 'Genre',
  'condition': 'Condition',
  'color': 'Color',
  'colour': 'Color',
  'colorway': 'Colorway',
  'size': 'Size',
  'apparel size': 'Size',
  'dimensions': 'Dimensions',
  'frame dimensions': 'Frame Dimensions',
  'inscription': 'Inscription',
  'autograph inscription': 'Inscription',
  'ink color': 'Ink Color',
  'pen color': 'Ink Color',
  'signature location': 'Signature Location',
  'signed surface': 'Signature Location',
  'autograph location': 'Signature Location',
  'jersey style': 'Jersey Style',
  'jersey number': 'Jersey Number',
  'media format': 'Media Format',
  'album title': 'Album Title',
  'framing': 'Display / Framing',
  'framing status': 'Display / Framing',
  'display / framing': 'Display / Framing',
  'equipment model': 'Equipment Model',
  'guitar type': 'Guitar Type',
  'instrument finish': 'Material / Finish',
  'photo finish': 'Photo Finish',
  'material': 'Material / Finish',
  'material / finish': 'Material / Finish',
  'model': 'Model',
  'upc': 'UPC',
  'ean': 'EAN',
  'card year': 'Card Year',
  'card set': 'Card Set',
  'card number': 'Card Number',
  'card #': 'Card Number',
  'parallel / serial': 'Parallel / Serial',
  'parallel': 'Parallel / Serial',
  'serial': 'Parallel / Serial',
  'card grade': 'Card Grade',
  'auto grade': 'Auto Grade',
  'item type': 'Item Type',
  'subtype': 'Item Subtype'
});

export const CANONICAL_SPEC_KEYS = Object.freeze(Array.from(new Set(Object.values(CANONICAL_SPEC_ALIAS_MAP))));

export function normalizeSpecKeyCanonical(rawKey) {
  const clean = normalizeLower(rawKey).replace(/:+$/, '').trim();
  if (!clean) return '';
  return CANONICAL_SPEC_ALIAS_MAP[clean] || '';
}

/**
 * Enforces canonical keys and strictly one value per key for free-text/object specs.
 * Duplicate canonical keys and non-canonical arbitrary keys are quarantined instead
 * of silently overwritten or merged.
 */
export function canonicalizeSpecsSingleValue(specsInput, canonical = {}) {
  const rawEntries = [];
  if (typeof specsInput === 'string') {
    for (const rawLine of specsInput.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      rawEntries.push({ key: line.slice(0, idx).trim(), value: line.slice(idx + 1).trim() });
    }
  } else if (specsInput && typeof specsInput === 'object' && !Array.isArray(specsInput)) {
    for (const [k, v] of Object.entries(specsInput)) {
      const val = normalizeStr(v);
      if (k && val) rawEntries.push({ key: normalizeStr(k), value: val });
    }
  }

  const byCanon = new Map();
  const duplicates = [];
  const nonCanonicalKeys = [];
  const quarantined = [];

  for (const entry of rawEntries) {
    if (!entry.value || /^(?:n\/a|none|null|undefined)$/i.test(entry.value)) continue;
    const canonKey = normalizeSpecKeyCanonical(entry.key);
    if (!canonKey) {
      nonCanonicalKeys.push(entry);
      quarantined.push({
        field: `specs.${entry.key}`,
        proposed_value: entry.value,
        record_value: '',
        reason_code: 'SPECS_NON_CANONICAL_KEY',
        severity: 'warning',
        message: `Non-canonical spec key "${entry.key}" quarantined for manual review.`,
        requires_manual_review: true
      });
      continue;
    }
    if (byCanon.has(canonKey)) {
      const prev = byCanon.get(canonKey);
      const dup = {
        code: 'SPECS_DUPLICATE_KEY',
        field: canonKey,
        spec_key: entry.key,
        previous_value: prev,
        spec_value: entry.value,
        message: `Duplicate canonical spec key "${canonKey}" ("${prev}" vs "${entry.value}").`
      };
      duplicates.push(dup);
      quarantined.push({
        field: `specs.${canonKey}`,
        proposed_value: entry.value,
        record_value: prev,
        reason_code: 'SPECS_DUPLICATE_KEY',
        severity: 'warning',
        message: dup.message,
        requires_manual_review: true
      });
      continue;
    }
    byCanon.set(canonKey, entry.value);
  }

  const canonicalObj = Object.fromEntries(byCanon.entries());
  const sanitized = sanitizeSpecsWithCanonical(canonicalObj, canonical);
  const canonValidation = validateSpecsAgainstCanonical(canonicalObj, canonical);
  const allConflicts = [...duplicates, ...canonValidation.conflicts];

  return {
    ok: allConflicts.length === 0,
    specs: sanitized.specs,
    entries: canonicalObj,
    duplicates,
    nonCanonicalKeys,
    conflicts: allConflicts,
    notices: sanitized.notices,
    quarantined
  };
}

/**
 * Strips unverified cert-like tokens, carrier tracking IDs, and internal lot refs
 * from free-text copy unless they exactly match an allowlisted verified cert.
 */
export function stripUnverifiedCertAndTrackingTokens(text, allowedCerts = []) {
  if (!text || typeof text !== 'string') return '';
  const allowSet = new Set(
    (Array.isArray(allowedCerts) ? allowedCerts : [allowedCerts])
      .map(c => normalizeStr(c).replace(/^#/, '').toUpperCase())
      .filter(c => c && !isPlaceholderCertValue(c))
  );

  let out = text;
  // 1. Strip UPS/USPS/FedEx-style tracking numbers
  out = out.replace(/\b1Z[0-9A-Z]{16}\b/gi, '');
  out = out.replace(/\b(?:9[0-9]{19,21}|[0-9]{20,22})\b/g, '');
  // 2. Strip explicit "Cert #XYZ123" / "Certification Number: XYZ123" when unverified
  out = out.replace(/\b(cert(?:ification|ificate)?\s*(?:#|no\.?|num(?:ber)?)?\s*[:#-]?\s*)([A-Z]{0,3}\d[A-Z0-9-]{4,14})\b/gi, (match, prefix, token) => {
    const cleanTok = token.replace(/^#/, '').toUpperCase();
    if (allowSet.has(cleanTok)) return match;
    return '';
  });
  // 3. Strip standalone cert-like alphanumeric tokens (1-3 letters + 5-9 digits) if not allowlisted
  out = out.replace(/\b([A-Z]{1,3}\d{5,9})\b/g, (match, token) => {
    const cleanTok = token.toUpperCase();
    if (allowSet.has(cleanTok)) return match;
    return '';
  });
  // Clean leftover dangling separators and double spaces
  return out
    .replace(/\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.,;:!?])/g, '$1')
    .trim();
}

/**
 * Strips authentication/verification assertions when verification is not eligible.
 */
export function stripVerificationClaims(text) {
  if (!text || typeof text !== 'string') return '';
  return text
    .replace(/\b(?:verify|verified|check)\s+(?:serial\s+number\s+\S+\s+)?(?:directly\s+)?in\s+the\s+[^.<]+?online\s+(?:certification\s+)?database\.?/gi, '')
    .replace(/\bthis\s+item\s+has\s+been\s+professionally\s+authenticated\.?/gi, '')
    .replace(/\b100%\s+guaranteed\s+authentic\b/gi, '')
    .replace(/\b(?:verified\s+authentic|externally\s+verified|cert(?:ified)?\s+verified)\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Determines whether verification claims are allowed: requires inspected auth photo,
 * no cert/name mismatch withholding, AND non-placeholder cert matching the canonical
 * record cert (if present).
 */
export function isCertVerificationEligible({
  record = {},
  coverage = null,
  extractedCert = '',
  certWithheld = false,
  nameMismatch = false
} = {}) {
  if (certWithheld || nameMismatch) return false;
  const authPhotoInspected = Boolean(coverage?.auth_photo_inspected === true);
  if (!authPhotoInspected) return false;
  if (Array.isArray(coverage?.inspected_photo_types) && coverage.inspected_photo_types.length > 0) {
    if (!hasInspectedAuthPhotoType(coverage.inspected_photo_types)) return false;
  }
  const recCert = normalizeStr(record?.cert_number).replace(/^#/, '').toUpperCase();
  const extCert = normalizeStr(extractedCert).replace(/^#/, '').toUpperCase();
  if (!extCert || isPlaceholderCertValue(extCert)) return false;
  if (recCert && !isPlaceholderCertValue(recCert)) {
    return recCert === extCert;
  }
  return true;
}

/**
 * Formats secondary/child certs strictly for `included_in_sale` without replacing primary cert.
 * Never emits COA for hologram-only tiers.
 */
export function formatChildCertsForIncluded(childCerts = [], primaryCert = '') {
  if (!Array.isArray(childCerts) || childCerts.length === 0) return '';
  const primaryNorm = normalizeStr(primaryCert).replace(/^#/, '').toUpperCase();
  const lines = [];
  const seen = new Set();
  for (const entry of childCerts) {
    const isObj = entry && typeof entry === 'object';
    const rawCert = isObj ? (entry.cert_number || entry.certNumber || entry.cert || '') : entry;
    const cert = normalizeStr(rawCert).replace(/^#/, '');
    if (!cert || isPlaceholderCertValue(cert)) continue;
    const certUpper = cert.toUpperCase();
    if (primaryNorm && certUpper === primaryNorm) continue;
    if (seen.has(certUpper)) continue;
    seen.add(certUpper);
    const provider = isObj ? normalizeStr(entry.provider || entry.authenticator || '') : '';
    const tier = isObj ? normalizeStr(entry.auth_type || entry.authType || '') : '';
    const label = tier && isHologramOnlyTier(tier)
      ? `${provider ? `${provider} ` : ''}hologram #${cert}`
      : `${provider ? `${provider} ` : ''}#${cert}`;
    lines.push(`Additional cert included: ${label}`);
  }
  return lines.join('; ');
}

/**
 * Collects required verified title tokens from canonical record fields and oldTitle.
 * Covers cert, tier, inscription, Custom Stitched, medium/subtype, team, color, and edition.
 */
export function collectVerifiedTitleTokens(record = {}, oldTitle = '') {
  const safeRec = record && typeof record === 'object' ? record : {};
  const oldStr = normalizeStr(oldTitle);
  const tokens = [];
  const pushToken = (key, label, value) => {
    const clean = normalizeStr(value).replace(/^#/, '').trim();
    if (!clean || isPlaceholderCertValue(clean) && key === 'cert_number') return;
    if (key === 'auth_type' && isHologramOnlyTier(clean)) return;
    if (tokens.some(t => t.key === key && t.value.toLowerCase() === clean.toLowerCase())) return;
    tokens.push({ key, label, value: clean });
  };

  pushToken('cert_number', 'cert number', safeRec.cert_number);
  pushToken('auth_type', 'authentication tier', safeRec.auth_type);
  pushToken('inscription', 'inscription', safeRec.inscription);
  if (safeRec.is_custom_jersey || /\bcustom\s+stitched\b/i.test(normalizeStr(safeRec.jersey_style)) || /\bcustom\s+stitched\b/i.test(oldStr)) {
    pushToken('jersey_style', 'jersey style', 'Custom Stitched');
  }
  pushToken('item_subtype', 'medium/subtype', safeRec.item_subtype);
  pushToken('media_format', 'medium', safeRec.media_format);
  pushToken('team_or_band', 'team/band', safeRec.team_or_band);
  pushToken('color', 'color', safeRec.color);
  pushToken('parallel_serial', 'edition', safeRec.parallel_serial);

  // Also preserve explicit edition markers present in verified oldTitle
  const editionMatch = oldStr.match(/\b(?:LE\s*\/?\s*\d+|#\d+\/\d+|\/\d+|1\/1|SP|SSP|RC|Rookie|Limited\s+Edition)\b/i);
  if (editionMatch && !safeRec.parallel_serial) {
    pushToken('edition', 'edition', editionMatch[0]);
  }
  return tokens;
}

const INVENTED_SIZE_EXPLICIT_RE = /\b(XXXL|4XL|3XL|2XL|XXL|XL|XS|8["']?\s*x\s*10["']?|11["']?\s*x\s*14["']?|16["']?\s*x\s*20["']?|18["']?\s*x\s*24["']?|24["']?\s*x\s*36["']?)\b/gi;
const INVENTED_SIZE_LABELED_RE = /\b(?:size|sz)\s*[:#-]?\s*(XS|S|M|L|XL|2XL|3XL|4XL|XXL|XXXL|\d{1,2})\b/gi;

export function detectInventedSizeTokens(oldTitle = '', candidateTitle = '', record = {}) {
  const safeRec = record && typeof record === 'object' ? record : {};
  if (normalizeStr(safeRec.size) || normalizeStr(safeRec.dimensions)) return [];
  const oldLower = normalizeLower(oldTitle);
  const cand = normalizeStr(candidateTitle);
  const invented = [];

  for (const m of cand.matchAll(INVENTED_SIZE_EXPLICIT_RE)) {
    const tok = m[1].trim();
    const esc = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!new RegExp(`\\b${esc}\\b`, 'i').test(oldLower)) {
      if (!invented.some(v => v.toLowerCase() === tok.toLowerCase())) invented.push(tok);
    }
  }
  for (const m of cand.matchAll(INVENTED_SIZE_LABELED_RE)) {
    const tok = m[1].trim();
    const esc = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!new RegExp(`\\b${esc}\\b`, 'i').test(oldLower)) {
      if (!invented.some(v => v.toLowerCase() === tok.toLowerCase())) invented.push(tok);
    }
  }
  return invented;
}

/**
 * Hard server-side validator for Full Optimizer and title_suggestions candidates.
 * Rejects missing verified tokens, invented sizes, and generic COA insertions.
 */
export function validateOptimizerTitle(oldTitle = '', candidateTitle = '', record = {}) {
  const safeRec = record && typeof record === 'object' ? record : {};
  const cand = normalizeStr(candidateTitle);
  const candLower = cand.toLowerCase();
  const candNorm = normalizeTitleForTokenCompare(cand);
  const requiredTokens = collectVerifiedTitleTokens(safeRec, oldTitle);
  const missingTokens = [];

  for (const tok of requiredTokens) {
    const valNorm = tok.value.replace(/^#/, '').trim();
    const valTokenNorm = normalizeTitleForTokenCompare(valNorm);
    const esc = valNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (tok.key === 'cert_number') {
      if (!new RegExp(esc, 'i').test(cand)) missingTokens.push(tok);
    } else if (tok.key === 'auth_type') {
      const words = valNorm.split(/\s+/).filter(w => w.length >= 2);
      const present = new RegExp(`\\b${esc}\\b`, 'i').test(cand) ||
        (words.length > 0 && words.every(w => new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(cand)));
      if (!present) missingTokens.push(tok);
    } else if (tok.key === 'parallel_serial' || tok.key === 'edition') {
      const slashMatch = valNorm.match(/\/\s*\d+/);
      const present = new RegExp(esc, 'i').test(cand) ||
        (slashMatch && cand.includes(slashMatch[0].replace(/\s+/g, '')));
      if (!present) missingTokens.push(tok);
    } else if (tok.key === 'team_or_band') {
      const words = valNorm.split(/\s+/).filter(Boolean);
      const mascot = words.length > 1 ? words[words.length - 1] : '';
      const mascotEsc = mascot ? mascot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '';
      const present = new RegExp(`\\b${esc}\\b`, 'i').test(cand) ||
        candLower.includes(valNorm.toLowerCase()) ||
        (valTokenNorm && candNorm.includes(valTokenNorm)) ||
        (mascot.length >= 4 && new RegExp(`\\b${mascotEsc}\\b`, 'i').test(cand));
      if (!present) missingTokens.push(tok);
    } else if (
      !new RegExp(`\\b${esc}\\b`, 'i').test(cand) &&
      !candLower.includes(valNorm.toLowerCase()) &&
      !(valTokenNorm && candNorm.includes(valTokenNorm))
    ) {
      missingTokens.push(tok);
    }
  }

  const inventedSizes = detectInventedSizeTokens(oldTitle, cand, safeRec);

  const authType = normalizeStr(safeRec.auth_type);
  const hasExplicitCoaTier = Boolean(authType && /\b(?:coa|loa|certificate\s+of\s+authenticity|letter\s+of\s+authenticity|basic\s+cert)\b/i.test(authType));
  const candHasCoa = /\b(?:coa|loa|certificate\s+of\s+authenticity)\b/i.test(cand);
  const oldHasCoa = /\b(?:coa|loa|certificate\s+of\s+authenticity)\b/i.test(normalizeStr(oldTitle));
  const genericCoaInserted = candHasCoa && !hasExplicitCoaTier && (isHologramOnlyTier(authType) || !authType || !oldHasCoa);

  if (missingTokens.length > 0) {
    return {
      ok: false,
      code: 'TITLE_VERIFIED_TOKEN_MISSING',
      error: `Proposed title dropped required verified token(s): ${missingTokens.map(t => `${t.label} "${t.value}"`).join(', ')}.`,
      dropped_tokens: missingTokens.map(t => t.value),
      missing_details: missingTokens,
      invented_tokens: inventedSizes,
      generic_coa_inserted: genericCoaInserted
    };
  }
  if (inventedSizes.length > 0) {
    return {
      ok: false,
      code: 'TITLE_INVENTED_SIZE',
      error: `Proposed title invented size token(s) not on record: ${inventedSizes.join(', ')}.`,
      dropped_tokens: [],
      missing_details: [],
      invented_tokens: inventedSizes,
      generic_coa_inserted: genericCoaInserted
    };
  }
  if (genericCoaInserted) {
    return {
      ok: false,
      code: 'TITLE_GENERIC_COA_FORBIDDEN',
      error: `Proposed title inserted generic COA/LOA claim without explicit COA/LOA tier evidence (auth_type: "${authType || 'empty'}").`,
      dropped_tokens: [],
      missing_details: [],
      invented_tokens: [],
      generic_coa_inserted: true
    };
  }

  return {
    ok: true,
    code: null,
    error: null,
    dropped_tokens: [],
    missing_details: [],
    invented_tokens: [],
    generic_coa_inserted: false
  };
}

// Issue 5: Sealed / New overclaim gating
export const SEALED_CLAIM_RE = /\b(?:factory\s*sealed|brand\s*new\s*sealed|mint\s*sealed|sealed\s*box|sealed\s*pack|unopened\s*sealed|shrink[- ]?wrapped|still\s*sealed|new\s*in\s*sealed|sealed)\b/i;
const PACKAGING_ONLY_SEAL_CONTEXT_RE = /\b(?:poly[- ]?bagged\s+and\s+sealed\s+(?:in|inside)|heat[- ]?sealed\s+(?:in|inside)|sealed\s+(?:in|inside)\s+(?:a\s+)?(?:sturdy|rigid|weather|protective|poly|plastic|shipping|box|mailer|sleeve|carton|parcel))/gi;
const SEALED_EVIDENCE_RE = /\b(?:factory[_\s-]*seal(?:ed)?|shrink[_\s-]*wrap(?:ped)?|unbroken[_\s-]*seal|tamper[_\s-]*seal|sealed[_\s-]*packaging|sealed[_\s-]*box|cellophane[_\s-]*wrap)\b/i;

export function isCanonicalNewCondition(rawCondition = '') {
  const clean = normalizeLower(rawCondition);
  if (!clean) return false;
  if (/like\s*new|used|pre[- ]?owned|open\s*box|refurbished|acceptable|good|very\s*good|excellent|for\s*parts/.test(clean)) {
    return false;
  }
  return /^(?:new|new\s*\/?\s*unopened|brand\s*new|new_with_tags|new_other|new\s+in\s+box|nib|bnib)$/.test(clean) || /^new\b/.test(clean);
}

export function hasSealedPackagingEvidence({
  item = {},
  attrs = {},
  photoEvidence = {},
  inspectedPhotoTypes = [],
  condition = ''
} = {}) {
  const resolvedCond = condition || item?.item_condition || item?.condition || attrs?.condition || '';
  if (!isCanonicalNewCondition(resolvedCond)) return false;
  if (item?.sealed_evidence_confirmed === true || attrs?.sealed_evidence_confirmed === true) {
    return true;
  }
  const types = Array.isArray(inspectedPhotoTypes) ? inspectedPhotoTypes : [];
  for (const t of types) {
    if (SEALED_EVIDENCE_RE.test(normalizeStr(t))) return true;
  }
  const safeEv = photoEvidence && typeof photoEvidence === 'object' && !Array.isArray(photoEvidence)
    ? photoEvidence
    : {};
  for (const [k, v] of Object.entries(safeEv)) {
    const combined = `${k} ${typeof v === 'string' ? v : JSON.stringify(v || '')}`;
    // Packaging-only bags/boxes/sleeves never count as factory sealed evidence
    if (/poly[\s_-]*bag|shipping[\s_-]*box|mailer|sleeve/i.test(combined) && !SEALED_EVIDENCE_RE.test(combined)) {
      continue;
    }
    if (SEALED_EVIDENCE_RE.test(combined)) return true;
  }
  return false;
}

export function containsUnsupportedSealedClaim(text = '', evidenceCtx = {}) {
  const raw = normalizeStr(text);
  if (!raw) return false;
  if (hasSealedPackagingEvidence(evidenceCtx)) return false;
  const withoutPackagingOnly = raw.replace(PACKAGING_ONLY_SEAL_CONTEXT_RE, '');
  return SEALED_CLAIM_RE.test(withoutPackagingOnly);
}

export function stripSealedClaims(text = '') {
  if (!text || typeof text !== 'string') return '';
  return text
    .replace(/\bBRAND\s+NEW\s+SEALED\b/gi, 'NEW IN BOX')
    .replace(/\b(?:factory\s*sealed|brand\s*new\s*sealed|mint\s*sealed|unopened\s*sealed|still\s*sealed|new\s*in\s*sealed)\b/gi, '')
    .replace(/\bshrink[- ]?wrapped\b/gi, '')
    .replace(/\bsealed\s+(?:box|pack)\b/gi, '')
    .replace(/\bpoly[- ]?bagged\s+and\s+sealed\s+inside\b/gi, 'poly-bagged and packed inside')
    .replace(/\bpoly[- ]?bagged\s+jersey\s+sealed\s+inside\b/gi, 'poly-bagged jersey packed inside')
    .replace(/\bsealed\b/gi, (m, offset, full) => {
      const ctx = full.slice(Math.max(0, offset - 20), Math.min(full.length, offset + 25));
      if (/inside\s+(?:a\s+)?(?:sturdy|rigid|weather|shipping|box)/i.test(ctx)) return 'packed';
      return '';
    })
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.,;:!?])/g, '$1')
    .trim();
}

// Issue 6: Store policy evidence, cert-with-placeholder push block, and live copy downgrade guard
export function resolveStorePolicyEvidence(item = {}, attrs = {}, options = {}) {
  const policies = options?.storePolicies && typeof options.storePolicies === 'object' ? options.storePolicies : {};
  const smokeFreeVerified = Boolean(
    policies.smokeFreeVerified === true ||
    item?.smoke_free_verified === true ||
    attrs?.smoke_free_verified === true
  );
  const climateControlledVerified = Boolean(
    policies.climateControlledVerified === true ||
    item?.climate_controlled_verified === true ||
    attrs?.climate_controlled_verified === true
  );
  return { smokeFreeVerified, climateControlledVerified };
}

const TEMPLATE_PLACEHOLDER_PATTERNS = [
  /\bcert(?:ification|ificate)?\s*(?:#|no\.?|num(?:ber)?)?\s*[:#-]?\s*(?:n\/a|tbd|pending|unknown|none|not\s+recorded|not\s+on\s+file|not\s+provided|not\s+available|unrecorded|xxxx+|\[\s*cert[^\]]*\]|placeholder)\b/i,
  /\bno\s+cert(?:ification|ificate)?\s*(?:#|no\.?|num(?:ber)?)?\s*(?:recorded|on\s+file|provided|available|listed)\b/i,
  /<li[^>]*>\s*(?:<strong>)?\s*Cert(?:ification|ificate)?(?:\s+(?:Number|No\.?|#))?\s*:?\s*(?:<\/strong>)?\s*(?:N\/A|TBD|Pending|Unknown|None|Not\s+recorded|Not\s+on\s+file|Not\s+provided|Not\s+available|Unrecorded|Placeholder|\[[^\]]*\])?\s*<\/li>/i,
  /\b(?:TODO|TBD|PLACEHOLDER|LOREM\s+IPSUM)\b/i,
  /\[\s*CERT(?:_?NUMBER|#)?\s*\]/i
];

export function detectPlaceholderInCopyWhenCertExists(item = {}, attrs = {}, outboundText = '') {
  const cert = normalizeStr(item?.cert_number || attrs?.cert_number || '').replace(/^#/, '').trim();
  if (!cert || isPlaceholderCertValue(cert)) {
    return { blocked: false, code: null, matches: [], message: null };
  }
  const text = String(outboundText || '');
  if (!text.trim()) {
    return { blocked: false, code: null, matches: [], message: null };
  }
  const plain = htmlToPlainLength(text);
  const matches = [];
  for (const re of TEMPLATE_PLACEHOLDER_PATTERNS) {
    const m = text.match(re) || (plain ? plain.match(re) : null);
    if (m && !matches.includes(m[0])) matches.push(m[0]);
  }
  // Empty scaffold marker with no content between delimiters
  if (/ADD\s+LISTING\s+INFO\s+HERE[\s=-]*END\s+LISTING\s+INFO\s+HERE/i.test(text.replace(/<!--|-->/g, ''))) {
    matches.push('Empty listing scaffold');
  }
  if (matches.length > 0) {
    return {
      blocked: true,
      code: 'CERT_PRESENT_PLACEHOLDER_COPY',
      matches,
      message: `Push blocked: item has canonical cert #${cert} but outbound description contains placeholder text (${matches.join(', ')}).`
    };
  }
  return { blocked: false, code: null, matches: [], message: null };
}

function htmlToPlainLength(html = '') {
  const plain = String(html || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return plain;
}

export function evaluateDescriptionDowngrade(liveHtml = '', nextHtml = '', { item = {}, attrs = {} } = {}) {
  const livePlain = htmlToPlainLength(liveHtml);
  const nextPlain = htmlToPlainLength(nextHtml);
  const liveLen = livePlain.length;
  const nextLen = nextPlain.length;
  const liveBullets = (String(liveHtml || '').match(/<li\b/gi) || []).length;
  const nextBullets = (String(nextHtml || '').match(/<li\b/gi) || []).length;
  const charLoss = Math.max(0, liveLen - nextLen);
  const charLossPct = liveLen > 0 ? Math.round((charLoss / liveLen) * 100) : 0;

  const droppedLiveTokens = [];
  const checkTokens = [
    item?.cert_number || attrs?.cert_number,
    item?.authenticator || attrs?.authenticator,
    item?.inscription || attrs?.inscription
  ]
    .map(v => normalizeStr(v).replace(/^#/, ''))
    .filter(v => v && !isPlaceholderCertValue(v));

  for (const tok of checkTokens) {
    const esc = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(esc, 'i');
    if (re.test(livePlain) && !re.test(nextPlain)) {
      droppedLiveTokens.push(tok);
    }
  }

  const significantCharLoss = liveLen >= 300 && charLoss >= 200 && charLossPct >= 35;
  const lostBullets = liveBullets >= 4 && (liveBullets - nextBullets) >= 2 && nextLen < liveLen;
  const downgradeDetected = significantCharLoss || droppedLiveTokens.length > 0 || lostBullets;

  let message = null;
  if (downgradeDetected) {
    const reasons = [];
    if (significantCharLoss) {
      reasons.push(`plain-text length drops ${charLossPct}% (${liveLen} -> ${nextLen} chars)`);
    }
    if (droppedLiveTokens.length > 0) {
      reasons.push(`drops live verified token(s): ${droppedLiveTokens.join(', ')}`);
    }
    if (lostBullets) {
      reasons.push(`bullet rows drop from ${liveBullets} to ${nextBullets}`);
    }
    message = `Materially richer live copy detected: outbound description ${reasons.join('; ')}. Defaulted unchecked; review before pushing.`;
  }

  return {
    downgrade_detected: downgradeDetected,
    code: downgradeDetected ? 'DESCRIPTION_MATERIAL_DOWNGRADE' : null,
    live_plain_len: liveLen,
    next_plain_len: nextLen,
    char_loss_pct: charLossPct,
    live_bullet_count: liveBullets,
    next_bullet_count: nextBullets,
    dropped_live_tokens: droppedLiveTokens,
    message
  };
}

/**
 * AI-008 Issue 9: Shared write-time semantic aspect guard for POST/PUT /api/items,
 * create-listing, revise-item, and sync-apply.
 * Strips placeholder Brand (unless category-required) and placeholder Genre silently;
 * reports blocking semantic errors for Sport/Team/League pollution.
 */
export function enforceWriteTimeAspectSemantics({ item = {}, attrs = {}, aspects = {}, brandRequired = false } = {}) {
  const safeAspects = aspects && typeof aspects === 'object' && !Array.isArray(aspects) ? aspects : {};
  const check = validateAspectSemantics(safeAspects, item, attrs);
  const cleanedAspects = {};
  const omittedPlaceholders = [];
  for (const [k, v] of Object.entries(safeAspects)) {
    const kl = normalizeLower(k);
    const list = (Array.isArray(v) ? v : [v]).map(x => normalizeStr(x)).filter(Boolean);
    if (list.length === 0) continue;
    if (kl === 'brand') {
      const realVals = list.filter(x => Boolean(cleanBrandValue(x)));
      if (realVals.length === 0) {
        omittedPlaceholders.push(k);
        if (!brandRequired) continue;
      } else {
        cleanedAspects[k] = Array.isArray(v) ? realVals : realVals[0];
      }
      continue;
    }
    if (kl === 'genre') {
      const realGenres = list.filter(x => !isPlaceholderGenreValue(x));
      if (realGenres.length === 0) {
        omittedPlaceholders.push(k);
        continue;
      }
      cleanedAspects[k] = Array.isArray(v) ? realGenres : realGenres[0];
      continue;
    }
    cleanedAspects[k] = Array.isArray(v) ? list : list[0];
  }
  const blockingErrors = (check.warnings || []).filter(w =>
    w.code === 'SEMANTIC_SPORT_POLLUTION' ||
    w.code === 'SEMANTIC_TEAM_POLLUTION' ||
    w.code === 'SEMANTIC_LEAGUE_AS_SPORT'
  );
  return {
    ok: blockingErrors.length === 0,
    code: blockingErrors.length > 0 ? 'SEMANTIC_ASPECT_POLLUTION' : null,
    cleanedAspects,
    omittedPlaceholders,
    warnings: check.warnings || [],
    blockingErrors,
    suggestedAspects: check.sanitizedAspects
  };
}

/**
 * AI-008 Issue 15: Ink brand/color locking and no-inference guard.
 */
export const INK_LOCKED_FIELDS = Object.freeze(['ink_color', 'ink_brand']);

export function isInkBrandInferredWithoutEvidence(proposedInkBrand, photoEvidence = {}, signaturePhotoInspected = false) {
  const brand = normalizeStr(proposedInkBrand);
  if (!brand) return false;
  if (signaturePhotoInspected && photoEvidence && normalizeStr(photoEvidence.ink_brand)) {
    return false;
  }
  return true;
}

export function isInkColorInferredWithoutEvidence(proposedInkColor, photoEvidence = {}, signaturePhotoInspected = false) {
  const color = normalizeStr(proposedInkColor);
  if (!color) return false;
  if (signaturePhotoInspected && photoEvidence && normalizeStr(photoEvidence.ink_color)) {
    return false;
  }
  return true;
}

export function isInkChangeCaseOnly(existingValue, proposedValue) {
  const a = normalizeStr(existingValue);
  const b = normalizeStr(proposedValue);
  if (!a || !b) return false;
  return a !== b && a.toLowerCase() === b.toLowerCase();
}

/**
 * AI-008 Issue 16: Advisory category-family mismatch check (never auto-mutates eBay category_id).
 */
export const CATEGORY_FAMILY_RULES = Object.freeze([
  { family: 'music_entertainment', re: /\b(music|cd|vinyl|lp|album|concert|guitar|pickguard|drum|poster|movie|film|tv|television|entertainment)\b/i },
  { family: 'trading_cards', re: /\b(trading\s*cards?|sports\s*cards?|card\s*singles?|baseball\s*cards?|football\s*cards?|basketball\s*cards?)\b/i },
  { family: 'apparel_jerseys', re: /\b(jersey|jerseys|apparel|shirt|hoodie|jacket)\b/i },
  { family: 'sports_memorabilia', re: /\b(sports\s*mem|autographs?|helmet|bat|baseball|football|basketball|puck|glove|ball)\b/i }
]);

export function checkCategoryFamilyMismatch({ item = {}, attrs = {}, categoryId = '', categoryName = '' } = {}) {
  const catText = normalizeStr(categoryName || attrs.category_name || item.category_name || '');
  const domainInfo = classifyItemDomain(item, attrs);
  const itemTypeText = normalizeStr(`${item.item_subtype || attrs.item_subtype || ''} ${item.item_type || attrs.item_type || ''} ${item.media_format || attrs.media_format || ''} ${item.category || ''}`);

  let currentFamily = 'collectibles_general';
  if (catText) {
    for (const rule of CATEGORY_FAMILY_RULES) {
      if (rule.re.test(catText)) {
        currentFamily = rule.family;
        break;
      }
    }
  }

  let expectedFamily = currentFamily;
  if (domainInfo.domain === 'entertainment' || domainInfo.domain === 'music') {
    expectedFamily = 'music_entertainment';
  } else if (/\b(cd\s*insert|vinyl|album\s*cover|concert\s*poster|pickguard)\b/i.test(itemTypeText)) {
    expectedFamily = 'music_entertainment';
  } else if (/\b(helmet|mini\s*helmet|hat|cap|bat|baseball|football|jersey)\b/i.test(itemTypeText) && currentFamily === 'trading_cards') {
    expectedFamily = 'sports_memorabilia';
  }

  const mismatch = Boolean(catText && currentFamily !== 'collectibles_general' && expectedFamily !== currentFamily);
  return {
    mismatch,
    category_id: normalizeStr(categoryId || item.category_id || ''),
    current_family: currentFamily,
    expected_family: expectedFamily,
    code: mismatch ? 'CATEGORY_FAMILY_MISMATCH' : null,
    suggestion: mismatch
      ? `Category "${catText}" (${currentFamily}) may not match item family "${expectedFamily}". Review category before pushing.`
      : null
  };
}

/**
 * AI-008 Issue 17: Internal/Pristine lot reference denylist for buyer-facing generation.
 */
export const INTERNAL_FIELD_DENYLIST = Object.freeze([
  'lot',
  'lot_number',
  'pristine_lot',
  'pristine_item',
  'item_number',
  'invoice_id',
  'order_id',
  'asin',
  'sku',
  'storage_bin',
  'bin',
  'location',
  'cost',
  'cogs',
  'landed_cost',
  'internal_notes',
  'warehouse_ref',
  'acquisition_notes',
  'supplier'
]);

export function stripInternalRefsForBuyer(text) {
  if (!text || typeof text !== 'string') return '';
  let out = text;
  out = out.replace(/\bPristine\s+(?:Auction\s+)?Lot\s*#?\s*[A-Z0-9-]+/gi, '');
  out = out.replace(/\bLot\s*#?\s*\d+(?:\s*[\u00b7\u2022,;&|/-]?\s*Item\s*#?\s*\d+)?/gi, '');
  out = out.replace(/\bItem\s*#\s*\d+/gi, '');
  out = out.replace(/\bInv(?:oice)?\s*#?\s*[A-Z0-9-]+/gi, '');
  out = out.replace(/\bOrder\s*(?:ID|#)\s*:?\s*[\d-]+/gi, '');
  out = out.replace(/\bASIN\s*:?\s*B0[A-Z0-9]{8}\b/gi, '');
  out = out.replace(/\bBin\s*:?\s*[A-Z0-9-]+\b/gi, '');
  out = out.replace(/\bSKU\s*:?\s*OP-[A-Z0-9-]+\b/gi, '');
  out = out
    .split('\n')
    .map(line => line.replace(/^[\s|\u00b7\u2022,;:/-]+|[\s|\u00b7\u2022,;:/-]+$/g, '').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
  return out;
}

/**
 * AI-008 Issue 19: Title token normalization (& <-> and, filler vs verified tokens, COA derivation).
 */
export const TITLE_FILLER_TOKENS = Object.freeze(new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'for', 'with', 'in', 'on', 'at', 'to', 'by', 'from',
  'great', 'rare', 'nice', 'vintage', 'authentic', 'signed', 'auto', 'autographed'
]));

export function normalizeTitleToken(token) {
  let clean = normalizeLower(token).replace(/&amp;/g, 'and').replace(/&/g, 'and');
  clean = clean.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
  return clean;
}

export function normalizeTitleForTokenCompare(title) {
  return normalizeStr(title)
    .replace(/&amp;/gi, ' and ')
    .replace(/&/g, ' and ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function shouldRequireCoaToken(record = {}) {
  const authType = normalizeLower(record.auth_type || '');
  if (!authType) return false;
  if (isHologramOnlyTier(authType)) return false;
  return /\b(coa|loa|certificate\s+of\s+authenticity|full\s+loa|basic\s+cert|witnessed)\b/i.test(authType);
}

/**
 * AI-008 Issue 20: Pending review guard helper (including BottleBuddies OP-261023-JMXA).
 */
export const PULL_PENDING_REVIEW_SKUS = Object.freeze(new Set([
  'OP-261023-JMXA'
]));

export function isPullPendingReviewRequired(item = {}, attrs = {}) {
  const sku = normalizeStr(item.sku || attrs.sku || '').toUpperCase();
  if (sku && PULL_PENDING_REVIEW_SKUS.has(sku)) return true;
  if (item.pending_review === true || item.pending_review === 1) return true;
  if (attrs.pending_review === true || attrs.pending_review === 1) return true;
  if (item.pull_review_required === true || attrs.pull_review_required === true) return true;
  return false;
}
