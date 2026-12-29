/**
 * Pure helpers for category-driven eBay Item Specifics (aspects) on the Worker side.
 * No env, DB, or network access so the module is trivially unit testable.
 */
import { cleanBrandValue } from '../../src/utils/ebayTemplate.js';
import { cleanGenreValue, resolveSemanticAspectTarget } from '../../src/utils/aiGuardrails.js';

const MAX_ASPECT_NAME_LENGTH = 65;
const MAX_ASPECT_VALUE_LENGTH = 65;
const MAX_VALUES_PER_ASPECT = 10;
const MAX_ASPECT_NAMES = 80;

/**
 * Shared data-driven alias table between eBay aspect names and Outpost item fields.
 * Mirrors src/utils/ebayAspectsForm.js so both directions (form autofill and live pull)
 * stay aligned. Aliases are compared after normalizeAspectKey().
 */
export const ASPECT_TO_ITEM_FIELD = Object.freeze([
  { field: 'athlete_person', aliases: ['player/athlete', 'player', 'athlete', 'signer', 'player name'] },
  { field: 'team_or_band', aliases: ['team', 'sports team', 'team/band', 'band', 'franchise'] },
  { field: 'sport_genre', aliases: ['sport', 'sport/genre', 'genre', 'sport or genre'] },
  { field: 'authenticator', aliases: ['autograph authentication', 'authentication', 'authenticator', 'professional grader'] },
  { field: 'cert_number', aliases: ['certification number', 'cert number', 'authentication number', 'certification'] },
  { field: 'size', aliases: ['size', 'apparel size'] },
  { field: 'color', aliases: ['color', 'colour'] },
  { field: 'brand', aliases: ['brand'] },
  { field: 'jersey_number', aliases: ['jersey number', 'player number', 'number'] },
  { field: 'card_set', aliases: ['card set', 'set'] },
  { field: 'card_year', aliases: ['season', 'card year', 'year'] },
  { field: 'card_number', aliases: ['card number', 'card #'] },
  { field: 'parallel_serial', aliases: ['parallel/variety', 'parallel', 'serial number', 'print run'] },
  { field: 'inscription', aliases: ['inscription', 'autograph inscription'] }
]);

export const CANONICAL_ASPECT_NAME_BY_FIELD = Object.freeze({
  athlete_person: 'Player/Athlete',
  team_or_band: 'Team',
  sport_genre: 'Sport',
  authenticator: 'Autograph Authentication',
  cert_number: 'Certification Number',
  size: 'Size',
  color: 'Color',
  brand: 'Brand',
  jersey_number: 'Jersey Number',
  card_set: 'Card Set',
  card_year: 'Season',
  card_number: 'Card Number',
  parallel_serial: 'Parallel/Variety',
  inscription: 'Inscription'
});

/**
 * Returns the effective real brand for an item, or '' when null, empty, placeholder,
 * or suppressed by custom-jersey / pickguard-guitar flags (e.g. OP-260727-ZD24).
 */
export function resolveEffectiveItemBrand(item = {}, attrs = {}) {
  const safeItem = item && typeof item === 'object' ? item : {};
  const safeAttrs = attrs && typeof attrs === 'object' ? attrs : {};
  if (
    safeAttrs.is_custom_jersey ||
    safeAttrs.is_pickguard_guitar ||
    safeItem.is_custom_jersey ||
    safeItem.is_pickguard_guitar
  ) {
    return '';
  }
  return cleanBrandValue(safeItem.brand ?? safeAttrs.brand ?? '');
}

/**
 * Returns true when the item's category explicitly requires the Brand aspect.
 */
export function isBrandRequiredByCategory(item = {}, attrs = {}) {
  const safeItem = item && typeof item === 'object' ? item : {};
  const safeAttrs = attrs && typeof attrs === 'object' ? attrs : {};
  const rawRequired = Array.isArray(safeAttrs.ebay_aspects_required)
    ? safeAttrs.ebay_aspects_required
    : (Array.isArray(safeItem.ebay_aspects_required) ? safeItem.ebay_aspects_required : []);
  return rawRequired.some(a => String(a || '').trim().toLowerCase() === 'brand');
}

/**
 * Strips placeholder Brand values (e.g. Unbranded, Does Not Apply, N/A) from an aspects map.
 * Preserves real Brand values and all non-Brand keys untouched.
 */
export function stripPlaceholderBrandFromAspects(aspects = {}) {
  const safe = aspects && typeof aspects === 'object' && !Array.isArray(aspects) ? aspects : {};
  const cleaned = {};
  const removedKeys = [];
  for (const [rawKey, rawVal] of Object.entries(safe)) {
    const key = String(rawKey || '').trim();
    if (!key) continue;
    if (key.toLowerCase() === 'brand') {
      const rawList = (Array.isArray(rawVal) ? rawVal : [rawVal])
        .map(v => String(v == null ? '' : v).trim())
        .filter(Boolean);
      const realVals = rawList.filter(v => Boolean(cleanBrandValue(v)));
      if (rawList.length > 0 && realVals.length < rawList.length) {
        if (!removedKeys.includes(key)) removedKeys.push(key);
      }
      if (realVals.length === 0) continue;
      cleaned[rawKey] = Array.isArray(rawVal) ? realVals : realVals[0];
      continue;
    }
    cleaned[rawKey] = Array.isArray(rawVal) ? [...rawVal] : rawVal;
  }
  return { aspects: cleaned, removedKeys };
}

/**
 * Resolves the structured Outpost profile value for an ASPECT_TO_ITEM_FIELD key.
 * Mirrors src/utils/ebayAspectsForm.js and create-listing.js precedence.
 */
export function getStructuredAspectFieldValue(field, item = {}, attrs = {}) {
  const safeItem = item && typeof item === 'object' ? item : {};
  const safeAttrs = attrs && typeof attrs === 'object' ? attrs : {};
  const pick = (...candidates) => {
    for (const c of candidates) {
      if (c === null || c === undefined) continue;
      const clean = String(c).trim();
      if (clean) return clean;
    }
    return '';
  };
  switch (field) {
    case 'athlete_person':
      return pick(safeItem.athlete_person, safeAttrs.athlete_person, safeAttrs.athlete);
    case 'team_or_band':
      return pick(safeAttrs.team_or_band, safeItem.team_or_band, safeAttrs.team);
    case 'sport_genre':
      return pick(safeItem.sport_genre, safeAttrs.sport_genre, safeAttrs.sport);
    case 'authenticator':
      return pick(safeItem.authenticator, safeAttrs.authenticator);
    case 'cert_number':
      return pick(safeItem.cert_number, safeAttrs.cert_number);
    case 'size':
      return pick(safeAttrs.size, safeItem.size);
    case 'color':
      return pick(safeAttrs.color, safeAttrs.colorway, safeAttrs.instrument_finish);
    case 'brand':
      return resolveEffectiveItemBrand(safeItem, safeAttrs);
    case 'jersey_number':
      return pick(safeAttrs.jersey_number);
    case 'card_set':
      return pick(safeAttrs.card_set);
    case 'card_year':
      return pick(safeAttrs.card_year);
    case 'card_number':
      return pick(safeAttrs.card_number);
    case 'parallel_serial':
      return pick(safeAttrs.parallel_serial);
    case 'inscription':
      return pick(safeItem.inscription, safeAttrs.inscription);
    default:
      return '';
  }
}

/**
 * Strips trailing colons/whitespace and collapses internal spaces on an aspect key
 * so display/storage variants like "Brand:" or " brand  " normalize to "Brand".
 */
export function cleanAspectKeyDisplay(rawKey) {
  return String(rawKey == null ? '' : rawKey)
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s*:+\s*$/, '')
    .trim();
}

const CANONICAL_DISPLAY_BY_ALIAS = new Map(
  Object.values(CANONICAL_ASPECT_NAME_BY_FIELD).map(label => [label.toLowerCase(), label])
);

function pickPreferredAspectDisplayKey(candidates = []) {
  if (candidates.length === 0) return '';
  if (candidates.length === 1) {
    const only = candidates[0];
    const clean = cleanAspectKeyDisplay(only.rawKey);
    if (!clean) return '';
    // If the sole variant was all-lowercase or had a trailing colon, upgrade known canonical keys (e.g. "brand:" -> "Brand")
    if (clean === clean.toLowerCase() || only.rawKey.trim() !== clean) {
      const canonical = CANONICAL_DISPLAY_BY_ALIAS.get(clean.toLowerCase());
      if (canonical) return canonical;
    }
    return clean;
  }
  const scored = candidates.map(c => {
    const trimmed = String(c.rawKey || '').trim();
    const clean = cleanAspectKeyDisplay(trimmed);
    const hasTrailingColon = trimmed !== clean;
    const isMixedOrTitle = clean !== clean.toLowerCase();
    const matchesCanonical = CANONICAL_DISPLAY_BY_ALIAS.get(clean.toLowerCase()) === clean;
    const score = (hasTrailingColon ? 0 : 4) + (matchesCanonical ? 2 : 0) + (isMixedOrTitle ? 1 : 0);
    return { clean, score, order: c.order };
  });
  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  const best = scored[0]?.clean || '';
  if (best && best === best.toLowerCase()) {
    return CANONICAL_DISPLAY_BY_ALIAS.get(best.toLowerCase()) || best;
  }
  return best;
}

/**
 * Dedupes aspect map keys that differ only by trailing colons, whitespace, or casing
 * (for example "Brand:" + "Brand" -> single "Brand" key).
 * Values are trimmed and deduped case-insensitively while preserving order.
 * @param {object|null|undefined} raw
 * @param {{ alwaysArray?: boolean, preserveArrayShape?: boolean }} [options]
 * @returns {object}
 */
export function dedupeAspectMapKeys(raw, { alwaysArray = false, preserveArrayShape = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const groups = new Map();
  let order = 0;
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    const cleanKey = cleanAspectKeyDisplay(rawKey);
    if (!cleanKey) continue;
    const groupKey = normalizeAspectKey(cleanKey) || cleanKey.toLowerCase();
    if (!groups.has(groupKey)) {
      groups.set(groupKey, { candidates: [], values: [], seenLower: new Set(), hadArray: false });
    }
    const group = groups.get(groupKey);
    group.candidates.push({ rawKey: String(rawKey), order: order++ });
    if (Array.isArray(rawVal)) group.hadArray = true;
    const list = Array.isArray(rawVal) ? rawVal : [rawVal];
    for (const entry of list) {
      if (entry === null || entry === undefined) continue;
      const cleanVal = String(entry).replace(/\s+/g, ' ').trim();
      if (!cleanVal) continue;
      const lower = cleanVal.toLowerCase();
      if (!group.seenLower.has(lower)) {
        group.seenLower.add(lower);
        group.values.push(cleanVal);
      }
    }
  }
  const out = {};
  for (const group of groups.values()) {
    if (group.values.length === 0) continue;
    const displayKey = pickPreferredAspectDisplayKey(group.candidates);
    if (!displayKey) continue;
    if (alwaysArray || (preserveArrayShape && group.hadArray)) {
      out[displayKey] = group.values;
    } else {
      out[displayKey] = group.values.length === 1 ? group.values[0] : group.values;
    }
  }
  return out;
}

/**
 * Builds the canonical Outpost aspects map by merging explicit attrs.ebay_aspects
 * over structured Outpost profile fields (inscription, player/signer, team, sport, etc.).
 * Explicit ebay_aspects keys always win (including alias matches like Player -> Player/Athlete),
 * avoiding duplicate aliased keys.
 */
export function resolveOutpostComparableAspects(item = {}, attrs = {}) {
  const safeAttrs = attrs && typeof attrs === 'object' ? attrs : {};
  const explicit = safeAttrs.ebay_aspects && typeof safeAttrs.ebay_aspects === 'object' && !Array.isArray(safeAttrs.ebay_aspects)
    ? dedupeAspectMapKeys(safeAttrs.ebay_aspects, { alwaysArray: true })
    : {};

  const out = {};
  const coveredFields = new Set();
  const clearedSet = new Set(
    (Array.isArray(safeAttrs.ebay_aspects_cleared) ? safeAttrs.ebay_aspects_cleared : [])
      .map(k => normalizeAspectKey(k))
      .filter(Boolean)
  );
  const effectiveBrand = resolveEffectiveItemBrand(item, safeAttrs);
  for (const [rawKey, rawVal] of Object.entries(explicit)) {
    const key = String(rawKey || '').trim();
    if (!key) continue;
    if (clearedSet.has(normalizeAspectKey(key))) continue;
    const keyLower = key.toLowerCase();
    // AI-004 / SYNC-019: always omit placeholder Brand values from Outpost comparable aspects
    if (keyLower === 'brand') {
      const vals = (Array.isArray(rawVal) ? rawVal : [rawVal])
        .map(v => String(v == null ? '' : v).trim())
        .filter(v => Boolean(cleanBrandValue(v)));
      if (vals.length === 0) continue;
      // Suppress conflicting manufacturer Brand on custom jerseys / pickguard guitars
      if (!effectiveBrand && (safeAttrs.is_custom_jersey || safeAttrs.is_pickguard_guitar)) continue;
      out[key] = vals;
      coveredFields.add('brand');
      continue;
    }
    // AI-008 Issue 9: never emit placeholder Genre values (Other, N/A, Unknown, etc.)
    if (keyLower === 'genre') {
      const vals = (Array.isArray(rawVal) ? rawVal : [rawVal])
        .map(v => String(v == null ? '' : v).trim())
        .filter(v => Boolean(cleanGenreValue(v)));
      if (vals.length === 0) continue;
      out[key] = vals;
      coveredFields.add('sport_genre');
      continue;
    }
    out[key] = Array.isArray(rawVal) ? [...rawVal] : rawVal;
    const mappedField = resolveAspectFieldForName(key);
    if (mappedField) coveredFields.add(mappedField);
  }

  for (const entry of ASPECT_TO_ITEM_FIELD) {
    if (coveredFields.has(entry.field)) continue;
    const val = getStructuredAspectFieldValue(entry.field, item, safeAttrs);
    if (!val) continue;
    let canonicalName = CANONICAL_ASPECT_NAME_BY_FIELD[entry.field];
    if (entry.field === 'sport_genre' || entry.field === 'team_or_band') {
      const target = resolveSemanticAspectTarget(entry.field, item, safeAttrs);
      canonicalName = target.key;
      if (canonicalName === 'Genre' && !cleanGenreValue(val)) continue;
    }
    if (!canonicalName) continue;
    if (clearedSet.has(normalizeAspectKey(canonicalName))) continue;
    // Do not duplicate if canonical semantic key was already explicitly provided
    if (Object.keys(out).some(k => k.toLowerCase() === canonicalName.toLowerCase())) continue;
    out[canonicalName] = [val];
  }

  return out;
}

/** Normalizes an aspect or field name for alias comparison. */
export function normalizeAspectKey(name) {
  return cleanAspectKeyDisplay(name).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Resolves the Outpost item field for an eBay aspect name, or '' when unmapped. */
export function resolveAspectFieldForName(name) {
  const key = normalizeAspectKey(name);
  if (!key) return '';
  for (const entry of ASPECT_TO_ITEM_FIELD) {
    for (const alias of entry.aliases) {
      if (normalizeAspectKey(alias) === key) return entry.field;
    }
  }
  return '';
}

/**
 * Normalizes explicit aspect input into { name: [values] }.
 * Accepts an object map ({ name: string | string[] }) or an array of { name, value }.
 * Drops empties, caps name and value lengths, caps values per name and total names.
 */
export function normalizeExplicitAspects(raw, options = {}) {
  const out = {};
  if (!raw) return out;
  const entries = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      entries.push([item.name, item.value]);
    }
  } else if (typeof raw === 'object') {
    for (const [name, value] of Object.entries(raw)) {
      entries.push([name, value]);
    }
  } else {
    return out;
  }

  const stripPlaceholders = options?.stripPlaceholders !== false;
  const dedupedEntries = Object.entries(
    dedupeAspectMapKeys(
      entries.reduce((acc, [rawName, rawValue]) => {
        const key = String(rawName == null ? '' : rawName);
        if (!key.trim()) return acc;
        if (acc[key] === undefined) {
          acc[key] = rawValue;
        } else {
          const prevList = Array.isArray(acc[key]) ? acc[key] : [acc[key]];
          const nextList = Array.isArray(rawValue) ? rawValue : [rawValue];
          acc[key] = [...prevList, ...nextList];
        }
        return acc;
      }, {}),
      { alwaysArray: true }
    )
  );
  for (const [rawName, rawValue] of dedupedEntries) {
    const name = cleanAspectKeyDisplay(rawName);
    if (!name || name.length > MAX_ASPECT_NAME_LENGTH) continue;
    if (Object.keys(out).length >= MAX_ASPECT_NAMES && !out[name]) continue;
    const keyLower = name.toLowerCase();
    let list = (Array.isArray(rawValue) ? rawValue : [rawValue])
      .map(v => String(v == null ? '' : v).trim())
      .filter(Boolean)
      .map(v => v.slice(0, MAX_ASPECT_VALUE_LENGTH))
      .slice(0, MAX_VALUES_PER_ASPECT);
    if (stripPlaceholders && keyLower === 'brand' && !options?.brandRequired) {
      list = list.filter(v => Boolean(cleanBrandValue(v)));
    } else if (stripPlaceholders && keyLower === 'genre') {
      list = list.filter(v => Boolean(cleanGenreValue(v)));
    }
    if (list.length === 0) continue;
    if (!out[name]) out[name] = [];
    for (const value of list) {
      if (!out[name].includes(value)) out[name].push(value);
    }
    if (out[name].length > MAX_VALUES_PER_ASPECT) {
      out[name] = out[name].slice(0, MAX_VALUES_PER_ASPECT);
    }
  }
  return out;
}

/**
 * AI-008 Issue 7: Resolves the preferred canonical aspect name from loaded taxonomy defs
 * (e.g. Bears helmets defining "Player" instead of "Player/Athlete").
 */
export function resolveCanonicalAspectKey(field = '', defs = [], fallback = '') {
  const entry = ASPECT_TO_ITEM_FIELD.find(e => e.field === field);
  if (entry && Array.isArray(defs) && defs.length > 0) {
    for (const def of defs) {
      const name = typeof def === 'string' ? def : def?.name;
      if (!name) continue;
      if (entry.aliases.some(a => normalizeAspectKey(a) === normalizeAspectKey(name))) {
        return name;
      }
    }
  }
  return fallback || CANONICAL_ASPECT_NAME_BY_FIELD[field] || field;
}

/**
 * Merges explicit aspects over derived heuristic aspects. Explicit always wins on a
 * case-insensitive name collision; derived-only names survive untouched.
 */
export function mergeAspectsWithDerived(derived = {}, explicit = {}) {
  const merged = {};
  for (const [name, values] of Object.entries(derived || {})) {
    const clean = (Array.isArray(values) ? values : [values])
      .map(v => String(v == null ? '' : v).trim())
      .filter(Boolean);
    if (clean.length > 0) merged[name] = clean;
  }
  for (const [name, values] of Object.entries(explicit || {})) {
    const clean = (Array.isArray(values) ? values : [values])
      .map(v => String(v == null ? '' : v).trim())
      .filter(Boolean);
    if (clean.length === 0) continue;
    const targetKey = normalizeAspectKey(name);
    for (const existing of Object.keys(merged)) {
      if (existing !== name && normalizeAspectKey(existing) === targetKey) {
        delete merged[existing];
      }
    }
    merged[name] = clean;
  }
  return merged;
}

/** Returns required aspect names that have no non-empty value in the aspects map. */
export function findMissingRequiredAspects(requiredNames = [], aspects = {}) {
  const list = Array.isArray(requiredNames) ? requiredNames : [];
  const present = new Set();
  for (const [name, values] of Object.entries(aspects || {})) {
    const hasValue = (Array.isArray(values) ? values : [values])
      .some(v => String(v == null ? '' : v).trim());
    if (hasValue) present.add(normalizeAspectKey(name));
  }
  const missing = [];
  for (const rawName of list) {
    const name = String(rawName == null ? '' : rawName).trim();
    if (!name) continue;
    if (!present.has(normalizeAspectKey(name)) && !missing.includes(name)) {
      missing.push(name);
    }
  }
  return missing;
}
