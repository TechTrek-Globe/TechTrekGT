/**
 * Pure helpers for category-driven eBay Item Specifics (aspects) on the Worker side.
 * No env, DB, or network access so the module is trivially unit testable.
 */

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

/** Normalizes an aspect or field name for alias comparison. */
export function normalizeAspectKey(name) {
  return String(name == null ? '' : name).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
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
export function normalizeExplicitAspects(raw) {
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

  for (const [rawName, rawValue] of entries) {
    const name = String(rawName == null ? '' : rawName).trim();
    if (!name || name.length > MAX_ASPECT_NAME_LENGTH) continue;
    if (Object.keys(out).length >= MAX_ASPECT_NAMES && !out[name]) continue;
    const list = (Array.isArray(rawValue) ? rawValue : [rawValue])
      .map(v => String(v == null ? '' : v).trim())
      .filter(Boolean)
      .map(v => v.slice(0, MAX_ASPECT_VALUE_LENGTH))
      .slice(0, MAX_VALUES_PER_ASPECT);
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
