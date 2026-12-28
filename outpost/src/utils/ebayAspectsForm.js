import { normalizeAspectKeyAlias } from '../../functions/utils/syncSnapshot.js';
import { cleanBrandValue } from './ebayTemplate.js';
import { cleanGenreValue } from './aiGuardrails.js';

/**
 * Pure helpers for the category-driven eBay Item Specifics (aspects) block in the
 * Multi-Channel Listing Creator. No React, DOM, or fetch access so the module is
 * importable from node:test directly.
 */

/**
 * Shared data-driven alias table between eBay aspect names and Outpost item fields.
 * Mirrors functions/utils/ebayAspects.js. Aliases compare via normalizeAspectKey().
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

export function normalizeAspectKey(name) {
  return String(name == null ? '' : name).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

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

/** Parses `Key: Value` text lines into a Map keyed by lowercase name. */
function parseSpecsMap(specsText) {
  const map = new Map();
  for (const line of String(specsText || '').split('\n')) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (key && val) map.set(key, val);
  }
  return map;
}

/**
 * Resolves a suggested aspect value from Outpost item state. Spec lines win, then
 * the alias table. Size is no longer gated on isWearable so populated sizes prefill.
 */
export function resolveAspectValueFromItem(aspectName, itemState = {}) {
  const key = normalizeAspectKey(aspectName);
  if (!key) return '';
  const state = itemState || {};
  const specMap = parseSpecsMap(state.specs || '');
  const direct = specMap.get(key) || specMap.get(String(aspectName || '').trim().toLowerCase());
  if (direct) return direct;

  const field = resolveAspectFieldForName(aspectName);
  if (field === 'brand') {
    if (state.isCustomJersey || state.isPickguardSignedGuitar) return '';
    const rawBrand = String(state.brand || '').trim();
    if (!rawBrand || ['unbranded', 'unknown', 'n/a', 'na', 'none', 'no brand'].includes(rawBrand.toLowerCase())) return '';
    return rawBrand;
  }
  if (field === 'athlete_person') {
    return String(state.athlete_person || state.athlete || '').trim();
  }
  if (field) {
    return String(state[field] || '').trim();
  }

  if (key === 'signed' || key === 'autographed') {
    return (state.athlete_person || state.athlete || state.authenticator) ? 'Yes' : '';
  }
  if (key === 'original reproduction' || key === 'original licensed reprint') {
    return (state.athlete_person || state.athlete || state.authenticator) ? 'Original' : '';
  }
  return '';
}

/** Flattens { required, recommended } taxonomy payloads into ordered defs. */
export function normalizeAspectDefs(required = [], recommended = []) {
  const defs = [];
  const seen = new Set();
  const push = (list, isRequired) => {
    for (const aspect of (Array.isArray(list) ? list : [])) {
      const name = String(aspect?.name || '').trim();
      if (!name) continue;
      const key = normalizeAspectKey(name);
      if (seen.has(key)) continue;
      seen.add(key);
      const values = (Array.isArray(aspect?.values) ? aspect.values : [])
        .map(v => String(v == null ? '' : v).trim())
        .filter(Boolean);
      defs.push({
        name,
        required: isRequired || aspect?.required === true,
        usage: String(aspect?.usage || '').trim().toUpperCase(),
        mode: String(aspect?.mode || 'FREE_TEXT').trim().toUpperCase(),
        dataType: String(aspect?.dataType || 'STRING_TEXT').trim().toUpperCase(),
        cardinality: String(aspect?.cardinality || 'SINGLE').trim().toUpperCase(),
        values
      });
    }
  };
  push(required, true);
  push(recommended, false);
  return defs;
}

export function isMultiSelectAspect(def) {
  return String(def?.cardinality || '').toUpperCase() === 'MULTI'
    || String(def?.dataType || '').toUpperCase() === 'STRING_ARRAY';
}

/** Coerces a raw input value for a def into a trimmed string or string array. */
export function coerceAspectValue(def, raw) {
  const multi = isMultiSelectAspect(def);
  if (Array.isArray(raw)) {
    const list = raw.map(v => String(v == null ? '' : v).trim()).filter(Boolean);
    return multi ? Array.from(new Set(list)) : (list[0] || '');
  }
  const text = String(raw == null ? '' : raw).trim();
  return multi ? (text ? [text] : []) : text;
}

/**
 * Curated shorthand aliases for authenticator aspects. Keys are the normalized Outpost
 * shorthand; values are candidate allowed-value spellings and prefixes from eBay taxonomy.
 */
export const ASPECT_ALLOWED_VALUE_ALIASES = Object.freeze({
  beckett: ['beckett authentication services (bas)', 'beckett authentication services', 'beckett authentication'],
  bas: ['beckett authentication services (bas)', 'beckett authentication services'],
  psa: ['psa', 'psa/dna', 'psa dna'],
  'psa/dna': ['psa/dna', 'psa dna'],
  jsa: ['jsa', 'james spence authentication'],
  'james spence': ['james spence authentication'],
  fanatics: ['fanatics', 'fanatics authentic'],
  'fanatics authentic': ['fanatics authentic', 'fanatics'],
  steiner: ['steiner', 'steiner sports']
});

/**
 * Curated active-franchise aliases for pro-team nicknames that can collide with historical,
 * relocated, or minor-league entries in eBay taxonomy lists. Cross-sport ambiguous names
 * (such as Giants, Jets, Cardinals, Kings, Rangers, Panthers) are intentionally omitted.
 */
export const TEAM_SHORTHAND_ALIASES = Object.freeze({
  lakers: ['los angeles lakers'],
  celtics: ['boston celtics'],
  bulls: ['chicago bulls'],
  warriors: ['golden state warriors'],
  knicks: ['new york knicks'],
  nets: ['brooklyn nets'],
  heat: ['miami heat'],
  spurs: ['san antonio spurs'],
  mavericks: ['dallas mavericks'],
  mavs: ['dallas mavericks'],
  sixers: ['philadelphia 76ers'],
  '76ers': ['philadelphia 76ers'],
  thunder: ['oklahoma city thunder'],
  clippers: ['los angeles clippers'],
  nuggets: ['denver nuggets'],
  bucks: ['milwaukee bucks'],
  suns: ['phoenix suns'],
  rockets: ['houston rockets'],
  hawks: ['atlanta hawks'],
  pistons: ['detroit pistons'],
  pacers: ['indiana pacers'],
  cavaliers: ['cleveland cavaliers'],
  cavs: ['cleveland cavaliers'],
  raptors: ['toronto raptors'],
  grizzlies: ['memphis grizzlies'],
  pelicans: ['new orleans pelicans'],
  timberwolves: ['minnesota timberwolves'],
  wolves: ['minnesota timberwolves'],
  blazers: ['portland trail blazers'],
  'trail blazers': ['portland trail blazers'],
  jazz: ['utah jazz'],
  wizards: ['washington wizards'],
  magic: ['orlando magic'],
  hornets: ['charlotte hornets'],
  yankees: ['new york yankees'],
  dodgers: ['los angeles dodgers'],
  braves: ['atlanta braves'],
  'red sox': ['boston red sox'],
  cubs: ['chicago cubs'],
  'white sox': ['chicago white sox'],
  astros: ['houston astros'],
  phillies: ['philadelphia phillies'],
  mets: ['new york mets'],
  padres: ['san diego padres'],
  packers: ['green bay packers'],
  cowboys: ['dallas cowboys'],
  chiefs: ['kansas city chiefs'],
  patriots: ['new england patriots'],
  steelers: ['pittsburgh steelers'],
  '49ers': ['san francisco 49ers'],
  niners: ['san francisco 49ers'],
  eagles: ['philadelphia eagles'],
  bears: ['chicago bears'],
  raiders: ['las vegas raiders'],
  rams: ['los angeles rams'],
  chargers: ['los angeles chargers'],
  commanders: ['washington commanders'],
  ravens: ['baltimore ravens'],
  bengals: ['cincinnati bengals'],
  bills: ['buffalo bills'],
  broncos: ['denver broncos'],
  browns: ['cleveland browns'],
  buccaneers: ['tampa bay buccaneers'],
  bucs: ['tampa bay buccaneers'],
  colts: ['indianapolis colts'],
  dolphins: ['miami dolphins'],
  falcons: ['atlanta falcons'],
  jaguars: ['jacksonville jaguars'],
  jags: ['jacksonville jaguars'],
  lions: ['detroit lions'],
  saints: ['new orleans saints'],
  seahawks: ['seattle seahawks'],
  texans: ['houston texans'],
  titans: ['tennessee titans'],
  vikings: ['minnesota vikings']
});

function normalizeAllowedValue(value) {
  return String(value == null ? '' : value).toLowerCase().replace(/\s+/g, ' ').trim();
}

function findExactAllowedValue(values, needle) {
  const target = normalizeAllowedValue(needle);
  if (!target) return '';
  return values.find(value => normalizeAllowedValue(value) === target) || '';
}

/**
 * Matches one raw Outpost value against taxonomy allowed values: exact case-insensitive,
 * then curated authenticator and active pro-team aliases, then a single unambiguous token or
 * suffix match. Returns '' when no allowed value can be confidently selected.
 */
export function matchAllowedAspectValue(allowedValues = [], rawValue = '') {
  const values = (Array.isArray(allowedValues) ? allowedValues : [])
    .map(v => String(v == null ? '' : v).trim())
    .filter(Boolean);
  const raw = String(rawValue == null ? '' : rawValue).trim();
  if (values.length === 0 || !raw) return raw;

  const exact = findExactAllowedValue(values, raw);
  if (exact) return exact;

  const rawKey = normalizeAllowedValue(raw);
  const aliases = ASPECT_ALLOWED_VALUE_ALIASES[rawKey] || TEAM_SHORTHAND_ALIASES[rawKey] || [];
  for (const alias of aliases) {
    const aliasExact = findExactAllowedValue(values, alias);
    if (aliasExact) return aliasExact;
  }
  for (const alias of aliases) {
    const prefixMatches = values.filter(value => normalizeAllowedValue(value).startsWith(alias));
    if (prefixMatches.length === 1) return prefixMatches[0];
  }

  const tokenMatches = values.filter(value => {
    const normalized = normalizeAllowedValue(value);
    return normalized === rawKey || normalized.endsWith(` ${rawKey}`) || normalized.startsWith(`${rawKey} `);
  });
  return tokenMatches.length === 1 ? tokenMatches[0] : '';
}

/**
 * Maps an aspect prefill value (string or list) onto taxonomy allowed values.
 * SELECTION_ONLY drops unmatched/ambiguous values; FREE_TEXT normalizes confident matches
 * while preserving custom text so values missing from suggested lists are never dropped.
 */
export function matchAspectAllowedValue(def, rawValue) {
  const allowedValues = (Array.isArray(def?.values) ? def.values : [])
    .map(v => String(v == null ? '' : v).trim())
    .filter(Boolean);
  if (allowedValues.length === 0) return coerceAspectValue(def, rawValue);
  const isSelectionOnly = String(def?.mode || 'FREE_TEXT').trim().toUpperCase() === 'SELECTION_ONLY';
  if (Array.isArray(rawValue)) {
    const matched = rawValue
      .map(v => {
        const hit = matchAllowedAspectValue(allowedValues, v);
        if (hit) return hit;
        return isSelectionOnly ? '' : String(v == null ? '' : v).trim();
      })
      .filter(Boolean);
    if (isMultiSelectAspect(def)) return Array.from(new Set(matched));
    return matched[0] || '';
  }
  const hit = matchAllowedAspectValue(allowedValues, rawValue);
  if (hit) return hit;
  return isSelectionOnly ? '' : coerceAspectValue(def, rawValue);
}

/** Keeps only known def names with non-empty values. */
export function sanitizeAspectValues(defs = [], values = {}) {
  const out = {};
  const defByName = new Map();
  for (const def of (Array.isArray(defs) ? defs : [])) {
    if (def?.name) defByName.set(def.name, def);
  }
  for (const [name, raw] of Object.entries(values || {})) {
    const def = defByName.get(name);
    if (!def) continue;
    const coerced = coerceAspectValue(def, raw);
    const empty = Array.isArray(coerced) ? coerced.length === 0 : !coerced;
    if (!empty) out[name] = coerced;
  }
  return out;
}

/** Returns names of required defs that have no non-empty value. */
export function findMissingRequiredAspects(defs = [], values = {}) {
  const missing = [];
  for (const def of (Array.isArray(defs) ? defs : [])) {
    if (!def?.required) continue;
    const raw = values?.[def.name];
    const hasValue = Array.isArray(raw)
      ? raw.some(v => String(v == null ? '' : v).trim())
      : Boolean(String(raw == null ? '' : raw).trim());
    if (!hasValue) missing.push(def.name);
  }
  return missing;
}


/** Parses `Name: Value` specs text into aspect values for known def names only. */
export function specsLinesToAspectValues(defs = [], specsText = '') {
  const values = {};
  const defByKey = new Map();
  for (const def of (Array.isArray(defs) ? defs : [])) {
    if (def?.name) defByKey.set(normalizeAspectKey(def.name), def);
  }
  for (const line of String(specsText || '').split('\n')) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const def = defByKey.get(normalizeAspectKey(line.slice(0, idx)));
    if (!def) continue;
    const val = line.slice(idx + 1).trim();
    if (!val) continue;
    if (isMultiSelectAspect(def)) {
      const matchSingle = val.trim();
      const allowedList = Array.isArray(def?.values) ? def.values : [];
      const exactAllowed = allowedList.find(av => String(av || '').trim().toLowerCase() === matchSingle.toLowerCase());
      if (exactAllowed) {
        values[def.name] = [exactAllowed];
      } else {
        const delim = val.includes(';') ? ';' : (val.includes('|') ? '|' : (/,/.test(val) ? ',' : (/\s&\s/.test(val) ? ' & ' : null)));
        values[def.name] = delim
          ? val.split(delim).map(s => s.trim()).filter(Boolean)
          : [matchSingle];
      }
    } else {
      values[def.name] = val;
    }
  }
  return values;
}

function sameAspectValues(left, right) {
  const a = left && typeof left === 'object' ? left : {};
  const b = right && typeof right === 'object' ? right : {};
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    const av = a[key];
    const bv = b[key];
    if (Array.isArray(av) || Array.isArray(bv)) {
      const al = Array.isArray(av) ? av : [av];
      const bl = Array.isArray(bv) ? bv : [bv];
      if (al.length !== bl.length) return false;
      for (let i = 0; i < al.length; i += 1) {
        if (String(al[i]) !== String(bl[i])) return false;
      }
      continue;
    }
    if (String(av) !== String(bv)) return false;
  }
  return true;
}

/**
 * Builds the next aspect value map for the loaded taxonomy defs. Existing values always win,
 * touched names are skipped, and the rest prefill from specs lines then Outpost item fields,
 * matched against taxonomy allowed values. Returns the input map when nothing changed.
 */
export function mergeAspectPrefill(defs = [], options = {}) {
  const existing = options.existing && typeof options.existing === 'object' ? options.existing : {};
  const isTouched = typeof options.isTouched === 'function'
    ? options.isTouched
    : (name => Boolean(options.touched && typeof options.touched.has === 'function' && options.touched.has(name)));
  const clearedSet = new Set();
  if (options.clearedKeys && typeof options.clearedKeys[Symbol.iterator] === 'function') {
    for (const ck of options.clearedKeys) {
      const k = normalizeAspectKey(ck);
      if (k) clearedSet.add(k);
    }
  }
  const fromSpecs = specsLinesToAspectValues(defs, options.specs || '');
  const itemState = options.itemState || {};
  const next = {};
  for (const def of (Array.isArray(defs) ? defs : [])) {
    const name = def?.name;
    if (!name) continue;
    if (clearedSet.has(normalizeAspectKey(name))) continue;
    const current = existing[name];
    const hasExisting = Array.isArray(current)
      ? current.some(v => String(v || '').trim())
      : Boolean(String(current == null ? '' : current).trim());
    if (hasExisting) {
      next[name] = current;
      continue;
    }
    if (isTouched(name)) continue;
    const prefill = fromSpecs[name] || resolveAspectValueFromItem(name, itemState);
    const matched = matchAspectAllowedValue(def, prefill);
    const empty = Array.isArray(matched)
      ? matched.length === 0
      : !String(matched == null ? '' : matched).trim();
    if (!empty) next[name] = matched;
  }
  return sameAspectValues(existing, next) ? existing : next;
}

/** Builds the three attributes keys persisted inside auction_items.attributes. */
export function normalizeAspectsForPayload(values = {}, requiredNames = []) {
  const clean = {};
  for (const [name, raw] of Object.entries(values || {})) {
    const cleanName = String(name || '').trim();
    if (!cleanName) continue;
    const list = (Array.isArray(raw) ? raw : [raw])
      .map(v => String(v == null ? '' : v).trim())
      .filter(Boolean);
    if (list.length === 0) continue;
    clean[cleanName] = list.length === 1 ? list[0] : list;
  }
  const required = (Array.isArray(requiredNames) ? requiredNames : [])
    .map(n => String(n == null ? '' : n).trim())
    .filter(Boolean);
  return {
    ebay_aspects: Object.keys(clean).length > 0 ? clean : null,
    ebay_aspects_schema_v: 1,
    ebay_aspects_required: required.length > 0 ? required : null
  };
}

/**
 * Builds the Push to eBay aspects patch starting from canonical stored Outpost aspects
 * (attributes.ebay_aspects merged with structured profile fields) and layering Creator
 * form edits on top. Untouched stored keys (e.g. Color) not present in taxonomy defs are
 * preserved; alias keys collide cleanly via normalizeAspectKeyAlias.
 */
export function buildPushAspectsPatch(storedAspects = {}, formAspects = {}, touchedNames = null) {
  const out = {};
  const keyByAlias = new Map();
  const touchedAliases = new Set();
  if (touchedNames && typeof touchedNames[Symbol.iterator] === 'function') {
    for (const t of touchedNames) {
      const a = normalizeAspectKeyAlias(t);
      if (a) touchedAliases.add(a);
    }
  }

  const normalizeVals = (raw) => {
    const list = Array.isArray(raw) ? raw : [raw];
    const clean = [];
    for (const entry of list) {
      if (entry === null || entry === undefined) continue;
      const s = String(entry).replace(/\s+/g, ' ').trim();
      if (s && !clean.includes(s)) clean.push(s);
    }
    return clean.slice(0, 10);
  };

  const upsert = (rawName, rawVal) => {
    const name = String(rawName || '').trim();
    if (!name) return;
    let vals = normalizeVals(rawVal);
    if (name.toLowerCase() === 'brand') {
      vals = vals.filter(v => Boolean(cleanBrandValue(v)));
    } else if (name.toLowerCase() === 'genre') {
      vals = vals.filter(v => Boolean(cleanGenreValue(v)));
    }
    if (vals.length === 0) return;
    const alias = normalizeAspectKeyAlias(name) || name.toLowerCase();
    const existingKey = keyByAlias.get(alias);
    if (existingKey && existingKey !== name) {
      delete out[existingKey];
    }
    out[name] = vals;
    keyByAlias.set(alias, name);
  };

  if (storedAspects && typeof storedAspects === 'object' && !Array.isArray(storedAspects)) {
    for (const [k, v] of Object.entries(storedAspects)) {
      upsert(k, v);
    }
  }

  const safeForm = formAspects && typeof formAspects === 'object' && !Array.isArray(formAspects)
    ? formAspects
    : {};

  // Respect explicit user clears for touched fields without dropping untouched stored aspects
  if (touchedAliases.size > 0) {
    const presentFormAliases = new Set();
    for (const [k, v] of Object.entries(safeForm)) {
      if (normalizeVals(v).length === 0) continue;
      const a = normalizeAspectKeyAlias(k) || k.toLowerCase();
      presentFormAliases.add(a);
    }
    for (const a of touchedAliases) {
      if (!presentFormAliases.has(a)) {
        const existingKey = keyByAlias.get(a);
        if (existingKey) {
          delete out[existingKey];
          keyByAlias.delete(a);
        }
      }
    }
  }

  for (const [k, v] of Object.entries(safeForm)) {
    upsert(k, v);
  }

  return out;
}

const LEGIT_CAMEL_TOKENS = new Set([
  'ebay', 'iphone', 'ipad', 'macbook', 'playstation', 'youtube', 'proline',
  'devonta', 'laporta', 'mccaffrey', 'derozan', 'lebron', 'dimaggio', 'vandam',
  'powershot', 'aerofit', 'mcdonald', 'mcmahon', 'macjones', 'derwin', 'mcbride',
  'delacruz', 'vanfleet', 'o\'neal', 'mclaurin', 'maclaurin', 'bottlebuddies'
]);

/**
 * AI-008 Issue 7: Detects combobox-corrupted aspect values (e.g. collapsed CamelCase
 * spaces like MikeSingletary, MoisesBallesteros, TumblerHugger, or mangled hyphenated
 * values like Black-Raven when canonical value is Black - Raven).
 * Preserves legitimate multi-word and hyphenated values untouched.
 */
export function detectAspectValueCorruption(name = '', rawValue = '', { def = null, recordValue = '' } = {}) {
  const aspectName = String(name || '').trim();
  const values = (Array.isArray(rawValue) ? rawValue : [rawValue])
    .map(v => String(v == null ? '' : v).trim())
    .filter(Boolean);
  const allowed = Array.isArray(def?.values) ? def.values.map(v => String(v || '').trim()).filter(Boolean) : [];
  const allowedExactSet = new Set(allowed.map(v => v.toLowerCase()));
  const allowedNoSpaceMap = new Map();
  for (const av of allowed) {
    const collapsed = av.replace(/\s+/g, '').toLowerCase();
    if (collapsed && av.includes(' ')) allowedNoSpaceMap.set(collapsed, av);
  }
  const recStr = String(recordValue || '').trim();
  const recCollapsed = recStr.replace(/\s+/g, '').toLowerCase();

  const corrupt = [];
  for (const val of values) {
    if (allowedExactSet.has(val.toLowerCase())) continue;
    const valLower = val.toLowerCase();
    if (recStr && valLower === recStr.toLowerCase()) continue;
    const valCollapsed = val.replace(/\s+/g, '').toLowerCase();

    // 1. Check hyphen-spacing corruption when canonical/record has " - " (e.g. Black - Raven)
    if (recStr && /\s-\s/.test(recStr) && val.replace(/\s*-\s*/g, '-').toLowerCase() === recStr.replace(/\s*-\s*/g, '-').toLowerCase() && val !== recStr) {
      corrupt.push({
        aspect: aspectName,
        value: val,
        reason: 'mangled_hyphen',
        suggested_fix: recStr,
        message: `Aspect "${aspectName}" value "${val}" altered hyphen spacing (expected "${recStr}").`
      });
      continue;
    }

    // 2. Exact match to a space-stripped canonical record or allowed value (e.g. MikeSingletary -> Mike Singletary)
    if (recStr && recStr.includes(' ') && val !== recStr && valCollapsed === recCollapsed) {
      corrupt.push({
        aspect: aspectName,
        value: val,
        reason: 'collapsed_spaces',
        suggested_fix: recStr,
        message: `Aspect "${aspectName}" value "${val}" lost spaces (expected "${recStr}").`
      });
      continue;
    }
    if (allowedNoSpaceMap.has(valCollapsed)) {
      const target = allowedNoSpaceMap.get(valCollapsed);
      if (target !== val) {
        corrupt.push({
          aspect: aspectName,
          value: val,
          reason: 'collapsed_spaces',
          suggested_fix: target,
          message: `Aspect "${aspectName}" value "${val}" lost spaces (expected "${target}").`
        });
        continue;
      }
    }

    // 3. Generic internal CamelCase word-join detection (MikeSingletary, MoisesBallesteros, TumblerHugger)
    if (!val.includes(' ') && /[a-z]{2,}[A-Z][a-z]{2,}/.test(val) && !LEGIT_CAMEL_TOKENS.has(valLower)) {
      const isPrefixMc = /^(Mc|Mac)[A-Z][a-z]+$/.test(val);
      if (!isPrefixMc) {
        const spaced = val.replace(/([a-z])([A-Z])/g, '$1 $2');
        corrupt.push({
          aspect: aspectName,
          value: val,
          reason: 'collapsed_camelcase',
          suggested_fix: spaced,
          message: `Aspect "${aspectName}" value "${val}" appears to have collapsed spaces (did you mean "${spaced}"?).`
        });
      }
    }
  }
  return corrupt;
}

/**
 * AI-008 Issue 7: Resolves the preferred canonical aspect name from loaded taxonomy defs
 * so Bears helmets (or any category defining "Player" instead of "Player/Athlete") emit
 * the exact taxonomy name without duplicate alias keys.
 */
export function resolveCanonicalAspectKey(field = '', defs = [], fallback = '') {
  const entry = ASPECT_TO_ITEM_FIELD.find(e => e.field === field);
  if (entry && Array.isArray(defs) && defs.length > 0) {
    for (const alias of entry.aliases) {
      const hit = defs.find(d => normalizeAspectKey(d?.name) === normalizeAspectKey(alias));
      if (hit?.name) return hit.name;
    }
  }
  return fallback || (entry ? entry.aliases[0] : field);
}

/**
 * Splits multi-signer / multi-value text safely without breaking single allowed values
 * or hyphenated/multi-word names.
 */
export function splitMultiAspectValues(rawValue = '', allowedValues = []) {
  if (Array.isArray(rawValue)) {
    return Array.from(new Set(rawValue.map(v => String(v == null ? '' : v).trim()).filter(Boolean)));
  }
  const text = String(rawValue == null ? '' : rawValue).trim();
  if (!text) return [];
  const allowedSet = new Set((Array.isArray(allowedValues) ? allowedValues : []).map(v => String(v || '').trim().toLowerCase()));
  if (allowedSet.has(text.toLowerCase())) return [text];
  const delim = text.includes(';') ? ';' : (text.includes('|') ? '|' : (/,/.test(text) ? ',' : (/\s&\s/.test(text) ? ' & ' : null)));
  if (!delim) return [text];
  return Array.from(new Set(text.split(delim).map(s => s.trim()).filter(Boolean)));
}

/**
 * Formats an eBay publish failure into verbatim UI lines: errorId, message,
 * failing aspect name, and missing aspect/descriptor lists when present.
 */
export function formatEbayPublishError(err, fallback = 'Failed to publish listing to eBay') {
  const lines = [];
  const details = err?.details || null;
  const ebayErrors = Array.isArray(details?.ebayErrors) ? details.ebayErrors : [];
  for (const entry of ebayErrors.slice(0, 5)) {
    if (!entry) continue;
    const id = entry.errorId != null && entry.errorId !== '' ? String(entry.errorId) : '';
    const msg = String(entry.longMessage || entry.message || '').trim();
    if (!msg && !id) continue;
    const aspect = entry.aspectName ? ` (Aspect: ${entry.aspectName})` : '';
    lines.push(id ? `errorId ${id}: ${msg}${aspect}` : `${msg}${aspect}`);
  }
  const code = String(err?.code || '').trim();
  const missing = Array.isArray(err?.missing) ? err.missing : [];
  if (missing.length > 0) {
    lines.push(`${code === 'EBAY_ASPECTS_REQUIRED' ? 'Missing required eBay item specifics' : 'Missing required values'}: ${missing.join(', ')}`);
  }
  const missingDescriptors = Array.isArray(err?.missing_descriptor_ids) ? err.missing_descriptor_ids : [];
  if (missingDescriptors.length > 0) {
    lines.push(`Missing descriptor ids: ${missingDescriptors.join(', ')}`);
  }
  const message = String(err?.message || '').trim();
  if (lines.length === 0) return [message || fallback];
  if (message && !lines.some(line => line.includes(message))) {
    lines.unshift(message);
  }
  return lines;
}

