/**
 * syncSnapshot.js - Last-synced snapshot baseline normalization, per-field hashing,
 * three-way Reconcile compare, and baseline lifecycle helpers.
 *
 * Pure ESM (zero Node-only imports): shared between Cloudflare Workers and tests.
 *
 * Outpost-only fields (floor, cost, target net, notes, storage) are NEVER in the
 * snapshot compare and NEVER create push_available.
 */

import { canonicalizeJson, sha256Hex, canonicalizeSyncFieldName, valuesEqual } from './syncModel.js';
import { resolveInventoryConditionEnum } from './ebayConditionPolicy.js';
import { resolveOutpostComparableAspects, cleanAspectKeyDisplay } from './ebayAspects.js';

/**
 * Shared + eBay-authoritative fields tracked inside ebay_sync_snapshots.
 * Outpost-only fields (floor, cost, target_net, notes, storage_location, etc.) are excluded.
 */
export const SNAPSHOT_FIELDS = Object.freeze([
  'title',
  'description',
  'condition_description',
  'aspects',
  'category_id',
  'condition',
  'current_list_price',
  'quantity',
  'image_urls',
  'listing_status',
  'cert_number',
  'authenticator'
]);

/**
 * Fields where an Outpost-side change since baseline creates `push_available`.
 * `listing_status` is eBay-authoritative so local changes never create push_available.
 */
export const PUSHABLE_SNAPSHOT_FIELDS = new Set([
  'title',
  'description',
  'condition_description',
  'aspects',
  'category_id',
  'condition',
  'current_list_price',
  'quantity',
  'image_urls',
  'cert_number',
  'authenticator'
]);

/**
 * Subset of snapshot fields that buildPushPreview and executePushWrite can push directly.
 * Keeps Reconcile queue push_available routing aligned with Push Diff modal capabilities.
 */
export const PUSH_SUPPORTED_SNAPSHOT_FIELDS = new Set([
  'title',
  'description',
  'condition_description',
  'aspects',
  'condition',
  'current_list_price',
  'quantity',
  'image_urls'
]);

const NAMED_HTML_ENTITIES = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  rsquo: '\u2019',
  lsquo: '\u2018',
  rdquo: '\u201d',
  ldquo: '\u201c',
  ndash: '-',
  mdash: '-'
};

/** Decodes common HTML entities and normalizes whitespace so reflowed HTML stays equal. */
export function normalizeDescriptionForSnapshot(raw) {
  if (raw === null || raw === undefined) return '';
  let s = String(raw);
  if (!s.trim()) return '';
  // Decode numeric entities
  s = s.replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
    const code = parseInt(hex, 16);
    return Number.isFinite(code) ? String.fromCodePoint(code) : '';
  });
  s = s.replace(/&#(\d+);/g, (_, dec) => {
    const code = parseInt(dec, 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : '';
  });
  // Decode named entities
  s = s.replace(/&([a-zA-Z]+);/g, (m, name) => {
    const hit = NAMED_HTML_ENTITIES[name.toLowerCase()];
    return hit !== undefined ? hit : m;
  });
  // Remove whitespace strictly between tags so pretty-printed vs minified HTML match
  s = s.replace(/\r\n?/g, '\n');
  s = s.replace(/>\s+/g, '>').replace(/\s+</g, '<');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

/** Normalizes condition_description: collapse whitespace and trim (max 1000 chars enforced on push). */
export function normalizeConditionDescriptionForSnapshot(raw) {
  if (raw === null || raw === undefined) return '';
  return String(raw).replace(/\r\n?/g, '\n').replace(/\s+/g, ' ').trim();
}

/** Normalizes title: trim and collapse internal whitespace. Emoji and punctuation COUNT. */
export function normalizeTitleForSnapshot(raw) {
  if (raw === null || raw === undefined) return '';
  return String(raw).replace(/\s+/g, ' ').trim();
}

/** Normalizes authenticator provider aliases so Outpost shorthand and eBay labels match. */
export function normalizeAuthenticatorForSnapshot(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).replace(/\s+/g, ' ').trim();
  if (!s) return null;
  const lower = s.toLowerCase();
  if (
    lower === 'jsa' ||
    lower === 'jsa coa' ||
    lower === 'jsa certified' ||
    lower === 'james spence' ||
    lower === 'james spence coa' ||
    lower === 'james spence (jsa)' ||
    lower === 'james spence authentication' ||
    lower === 'james spence authentication (jsa)' ||
    lower === 'jsa - james spence authentication' ||
    lower === 'jsa authentication'
  ) {
    return 'JSA';
  }
  if (
    lower === 'bas' ||
    lower === 'bgs' ||
    lower === 'bvg' ||
    lower === 'beckett' ||
    lower === 'beckett coa' ||
    lower === 'beckett (bas)' ||
    lower === 'beckett authentication' ||
    lower === 'beckett authentication (bas)' ||
    lower === 'beckett authentication services' ||
    lower === 'beckett authentication services (bas)' ||
    lower === 'beckett witnessed' ||
    lower === 'beckett witnessing' ||
    lower === 'beckett grading' ||
    lower === 'beckett grading services'
  ) {
    return 'Beckett';
  }
  if (
    lower === 'psa' ||
    lower === 'psa coa' ||
    lower === 'psa/dna' ||
    lower === 'psa/dna coa' ||
    lower === 'psa dna' ||
    lower === 'psa/dna authentication' ||
    lower === 'psa/dna authentication services' ||
    lower === 'professional sports' ||
    lower === 'professional sports (psa)' ||
    lower === 'professional sports (psa/dna)' ||
    lower === 'professional sports authenticator' ||
    lower === 'professional sports authenticator (psa)' ||
    lower === 'professional sports authenticator (psa/dna)'
  ) {
    return 'PSA/DNA';
  }
  if (lower === 'fanatics' || lower === 'fanatics authentic') return 'Fanatics';
  if (lower === 'steiner' || lower === 'steiner sports') return 'Steiner';
  if (
    lower === 'schwartz' ||
    lower === 'schwartz sports' ||
    lower === 'schwartz sports memorabilia' ||
    lower === 'schwartz sports authentic' ||
    lower === 'schwartz sports authentics'
  ) {
    return 'Schwartz';
  }
  if (lower === 'leaf' || lower === 'leaf authentics') return 'Leaf';
  if (lower === 'tristar' || lower === 'tristar productions') return 'TriStar';
  if (
    lower === 'cojo' ||
    lower === 'cojo sports' ||
    lower === 'cojo sportscards' ||
    lower === 'cojo memorabilia' ||
    lower === 'cojo sport collectables' ||
    lower === 'cojo sports collectables' ||
    lower === 'cojo sport collectibles' ||
    lower === 'cojo sports collectibles' ||
    lower === 'cojo collectables' ||
    lower === 'cojo collectibles'
  ) {
    return 'COJO';
  }
  return s;
}

const ASPECT_KEY_ALIASES = Object.freeze({
  player: 'player/athlete',
  athlete: 'player/athlete',
  signer: 'player/athlete',
  'player name': 'player/athlete',
  'sports team': 'team',
  'certificate number': 'certification number',
  'cert number': 'certification number',
  'cert #': 'certification number',
  'authentication number': 'certification number',
  authentication: 'autograph authentication',
  authenticator: 'autograph authentication',
  'autograph inscription': 'inscription',
  'apparel size': 'size',
  colour: 'color',
  'card #': 'card number'
});

/** Normalizes aspect key aliases (strictly equivalent synonyms only). */
export function normalizeAspectKeyAlias(rawKey) {
  const lower = cleanAspectKeyDisplay(rawKey).toLowerCase();
  if (!lower) return '';
  return ASPECT_KEY_ALIASES[lower] || lower;
}

/** Normalizes listing_status vocabulary across Sell Inventory offers and active listings. */
export function normalizeListingStatusForSnapshot(raw) {
  if (raw === null || raw === undefined) return null;
  const lower = String(raw).replace(/\s+/g, ' ').trim().toLowerCase();
  if (!lower) return null;
  if (lower === 'active' || lower === 'published' || lower === 'listed') return 'active';
  if (lower === 'ended' || lower === 'completed' || lower === 'unsold') return 'ended';
  if (lower === 'out_of_stock' || lower === 'out of stock') return 'out_of_stock';
  if (lower === 'unpublished' || lower === 'draft') return 'draft';
  return lower;
}

/** Normalizes aspects map: canonical key aliases sorted, values trimmed/deduped/sorted. */
export function normalizeAspectsForSnapshot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const grouped = new Map();
  for (const [k, v] of Object.entries(raw)) {
    const keyLower = normalizeAspectKeyAlias(k);
    if (!keyLower) continue;
    const rawList = Array.isArray(v) ? v : [v];
    if (!grouped.has(keyLower)) grouped.set(keyLower, new Set());
    const set = grouped.get(keyLower);
    for (const entry of rawList) {
      if (entry === null || entry === undefined) continue;
      let clean = String(entry).replace(/\s+/g, ' ').trim();
      if (!clean) continue;
      if (keyLower === 'autograph authentication') {
        clean = normalizeAuthenticatorForSnapshot(clean) || clean;
      }
      set.add(clean);
    }
  }
  const out = {};
  for (const key of Array.from(grouped.keys()).sort()) {
    const vals = Array.from(grouped.get(key)).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()) || a.localeCompare(b));
    if (vals.length > 0) out[key] = vals;
  }
  return out;
}

/**
 * Extracts a stable image identity key ignoring size suffixes (s-l1600, s-l500, _SX500_, etc.)
 * and query parameters such as `set_id`.
 */
export function extractImageIdentity(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed.startsWith('//') ? `https:${trimmed}` : trimmed);
    const host = u.hostname.toLowerCase();
    let pathname = u.pathname.replace(/\/+$/, '');
    // eBay EPS image URLs: /images/g/<IMAGE_HASH>/s-l1600.jpg?set_id=...
    const ebayMatch = pathname.match(/^(\/images\/g\/[^/]+)\/s-l\d+\.(?:jpe?g|png|webp|gif)$/i);
    if (host.includes('ebayimg.com') && ebayMatch) {
      return `ebayimg:${ebayMatch[1]}`;
    }
    // Amazon media URLs: strip dynamic resize modifiers like ._AC_SL1500_
    if (host.includes('media-amazon.com') || host.includes('images-amazon.com')) {
      pathname = pathname.replace(/\._[A-Za-z0-9,_]+_(?=\.(?:jpe?g|png|webp|gif)$)/i, '');
      return `amazon:${pathname}`;
    }
    // Strip common resizing/set_id query params for generic hosts
    const keepParams = new URLSearchParams();
    for (const [k, v] of u.searchParams.entries()) {
      const kl = k.toLowerCase();
      if (['set_id', 'w', 'h', 'width', 'height', 'size', 'sz', 'quality', 'q', 'fit', 'fmt', 'format', 'impolicy'].includes(kl)) {
        continue;
      }
      keepParams.append(k, v);
    }
    const qs = keepParams.toString();
    return `${host}${pathname}${qs ? `?${qs}` : ''}`;
  } catch (_) {
    return trimmed.split('?')[0].replace(/\/s-l\d+\.(?:jpe?g|png|webp|gif)$/i, '').replace(/\/+$/, '').toLowerCase();
  }
}

/**
 * Normalizes photo URLs into both identity representation (for hash compare where order
 * only matters for cover photo) and full ordered identity list (to report reorder separately).
 */
export function normalizePhotosForSnapshot(rawUrls) {
  const arr = Array.isArray(rawUrls) ? rawUrls : [];
  const orderedIds = [];
  const seen = new Set();
  for (const raw of arr) {
    const id = extractImageIdentity(String(raw || ''));
    if (!id || seen.has(id)) continue;
    seen.add(id);
    orderedIds.push(id);
  }
  const sortedIds = [...orderedIds].sort();
  return {
    cover: orderedIds[0] || null,
    set: sortedIds,
    ordered: orderedIds
  };
}

/** Compares two normalized photo objects and reports add, remove, cover change, and reorder separately. */
export function describePhotoDiff(beforePhotos, afterPhotos) {
  const a = beforePhotos && typeof beforePhotos === 'object' ? beforePhotos : normalizePhotosForSnapshot([]);
  const b = afterPhotos && typeof afterPhotos === 'object' ? afterPhotos : normalizePhotosForSnapshot([]);
  const aSet = new Set(a.set || []);
  const bSet = new Set(b.set || []);
  const added = (b.set || []).filter(id => !aSet.has(id));
  const removed = (a.set || []).filter(id => !bSet.has(id));
  const coverChanged = (a.cover || null) !== (b.cover || null);
  const aOrdered = a.ordered || [];
  const bOrdered = b.ordered || [];
  const reordered = added.length === 0 && removed.length === 0 && aOrdered.length === bOrdered.length &&
    aOrdered.some((id, idx) => id !== bOrdered[idx]);
  return {
    added,
    removed,
    cover_changed: coverChanged,
    reordered,
    reordered_non_cover: reordered && !coverChanged,
    from_count: aOrdered.length,
    to_count: bOrdered.length
  };
}

/** Normalizes price to integer cents (null if absent or non-finite). */
export function normalizePriceCents(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  return Math.round(num * 100);
}

/** Normalizes condition synonyms (e.g. "New with tags" vs "Brand New") to canonical Inventory enum. */
export function normalizeConditionForSnapshot(raw) {
  const s = raw == null ? '' : String(raw).trim();
  if (!s) return null;
  return resolveInventoryConditionEnum(null, s) || s.toUpperCase();
}

/** Normalizes a single snapshot field value to its canonical comparable representation. */
export function normalizeSnapshotFieldValue(field, value) {
  const canon = canonicalizeSyncFieldName(field);
  switch (canon) {
    case 'title':
      return normalizeTitleForSnapshot(value);
    case 'description':
      return normalizeDescriptionForSnapshot(value);
    case 'condition_description':
      return normalizeConditionDescriptionForSnapshot(value);
    case 'aspects':
      return normalizeAspectsForSnapshot(value);
    case 'category_id': {
      const s = value == null ? '' : String(value).trim();
      return s || null;
    }
    case 'condition':
      return normalizeConditionForSnapshot(value);
    case 'current_list_price':
      return normalizePriceCents(value);
    case 'quantity': {
      if (value === null || value === undefined || value === '') return null;
      const n = Number(value);
      return Number.isFinite(n) ? Math.trunc(n) : null;
    }
    case 'image_urls':
      return normalizePhotosForSnapshot(value);
    case 'listing_status':
      return normalizeListingStatusForSnapshot(value);
    case 'cert_number': {
      const s = value == null ? '' : String(value).replace(/\s+/g, ' ').trim().toUpperCase();
      return s || null;
    }
    case 'authenticator':
      return normalizeAuthenticatorForSnapshot(value);
    default:
      return value ?? null;
  }
}

/** Extracts the comparable hash payload for a normalized field (photos ignore non-cover order). */
export function getHashPayloadForField(field, normalizedValue) {
  if (field === 'image_urls' && normalizedValue && typeof normalizedValue === 'object') {
    return { cover: normalizedValue.cover || null, set: normalizedValue.set || [] };
  }
  return normalizedValue;
}

/**
 * Compares two values using snapshot normalization for SNAPSHOT_FIELDS so condition synonyms,
 * HTML whitespace/entities, aspect key aliases, authenticator aliases, EPS photo URL variants,
 * and listing_status vocabulary match identically across Reconcile and Pull/Push Diff modals.
 */
export function valuesEqualNormalized(field, a, b) {
  const canon = canonicalizeSyncFieldName(field);
  if (SNAPSHOT_FIELDS.includes(canon)) {
    const normA = getHashPayloadForField(canon, normalizeSnapshotFieldValue(canon, a));
    const normB = getHashPayloadForField(canon, normalizeSnapshotFieldValue(canon, b));
    return canonicalizeJson(normA) === canonicalizeJson(normB);
  }
  return valuesEqual(a, b);
}

export const BRAND_PLACEHOLDER_SET = new Set(['unbranded', 'unknown', 'n/a', 'na', 'none', 'no brand', 'does not apply', 'not applicable']);

/**
 * Returns true when a brand value is null, empty, or a known placeholder.
 */
export function isPlaceholderBrandValue(raw) {
  if (raw == null) return true;
  const trimmed = String(raw).trim().toLowerCase();
  return !trimmed || BRAND_PLACEHOLDER_SET.has(trimmed);
}

const PLACEHOLDER_BRAND_HTML_LI_RE = /[ \t]*<li\b[^>]*>\s*(?:<(?:strong|b)\b[^>]*>)?\s*Brand\s*:?\s*(?:<\/(?:strong|b)>)?\s*:?\s*(?:Unbranded|Unknown|N\/A|NA|None|No Brand|Does Not Apply|Not Applicable)\s*<\/li>[ \t]*\r?\n?/gi;
const PLACEHOLDER_BRAND_PLAIN_LINE_RE = /^[ \t]*(?:[-*\u2022]\s*)?Brand\s*:\s*(?:Unbranded|Unknown|N\/A|NA|None|No Brand|Does Not Apply|Not Applicable)[ \t]*\r?\n?/gmi;

/**
 * Strips placeholder Brand rows from stored HTML or plain-text description copy
 * when the item itself has no real brand (null/empty/placeholder).
 * Preserves all other bytes verbatim.
 */
export function stripPlaceholderBrandFromDescription(description, itemBrand = null) {
  const original = String(description ?? '');
  if (!original || !isPlaceholderBrandValue(itemBrand)) {
    return { cleaned: original, changed: false, removedCount: 0 };
  }
  let removedCount = 0;
  let cleaned = original.replace(PLACEHOLDER_BRAND_HTML_LI_RE, () => {
    removedCount += 1;
    return '';
  });
  cleaned = cleaned.replace(PLACEHOLDER_BRAND_PLAIN_LINE_RE, () => {
    removedCount += 1;
    return '';
  });
  return {
    cleaned,
    changed: cleaned !== original,
    removedCount
  };
}

/**
 * Computes read-only description sync state comparing Outpost attributes.ebay_description
 * (with placeholder Brand rows stripped when item brand is null/placeholder)
 * against the last-synced eBay baseline snapshot using normalized snapshot equality.
 */
export function computeDescriptionSyncStatus(item = {}, ebaySnapshot = null, baselineMeta = null) {
  const attrs = safeParseJson(item?.attributes, {});
  const rawOutpost = attrs.ebay_description != null
    ? String(attrs.ebay_description)
    : (item?.ebay_description != null ? String(item.ebay_description) : '');
  const itemBrand = item?.brand ?? attrs?.brand ?? null;
  const { cleaned: outpostRaw, changed: placeholderBrandRemoved } = stripPlaceholderBrandFromDescription(rawOutpost, itemBrand);
  const hasEbayLink = Boolean(String(item?.ebay_listing_id || '').trim());
  const hasSnapshot = Boolean(
    ebaySnapshot &&
    typeof ebaySnapshot === 'object' &&
    Object.prototype.hasOwnProperty.call(ebaySnapshot, 'description')
  );
  const snapMeta = ebaySnapshot?._meta && typeof ebaySnapshot._meta === 'object' ? ebaySnapshot._meta : null;
  const ebayRaw = hasSnapshot && ebaySnapshot.description != null ? String(ebaySnapshot.description) : '';
  const outpostLen = outpostRaw.length;
  const ebayLen = ebayRaw.length;
  const baselineAt = baselineMeta?.last_advanced_at || baselineMeta?.baseline_established_at || null;

  if (
    hasEbayLink &&
    hasSnapshot &&
    (snapMeta?.listing_description_present === false || (ebayLen === 0 && snapMeta?.listing_description_source === 'omitted_by_ebay_api'))
  ) {
    return {
      status: 'omitted_by_ebay_api',
      omitted_by_ebay_api: true,
      managed_status: snapMeta?.managed_status || 'partial_detached',
      outpost_length: outpostLen,
      ebay_length: null,
      ebay_display_label: 'Not returned by eBay API',
      baseline_at: baselineAt,
      placeholder_brand_drift: placeholderBrandRemoved
    };
  }

  if (!hasEbayLink || !hasSnapshot) {
    return {
      status: 'unknown',
      outpost_length: outpostLen,
      ebay_length: hasSnapshot ? ebayLen : null,
      baseline_at: baselineAt,
      placeholder_brand_drift: placeholderBrandRemoved
    };
  }
  const inSync = valuesEqualNormalized('description', outpostRaw, ebayRaw);
  return {
    status: inSync ? 'in_sync' : 'differs',
    outpost_length: outpostLen,
    ebay_length: ebayLen,
    baseline_at: baselineAt,
    placeholder_brand_drift: placeholderBrandRemoved
  };
}

/**
 * Computes read-only condition description sync state comparing Outpost condition_notes
 * (falling back to attributes.condition_subheader) against the last-synced eBay baseline snapshot.
 * Old baselines missing `condition_description` report status `'unknown'`.
 */
export function computeConditionDescriptionSyncStatus(item = {}, ebaySnapshot = null, baselineMeta = null) {
  const attrs = safeParseJson(item?.attributes, {});
  const outpostRaw = String(item?.condition_notes || attrs.condition_subheader || '').trim();
  const hasEbayLink = Boolean(String(item?.ebay_listing_id || '').trim());
  const hasSnapshot = Boolean(
    ebaySnapshot &&
    typeof ebaySnapshot === 'object' &&
    Object.prototype.hasOwnProperty.call(ebaySnapshot, 'condition_description')
  );
  const ebayRaw = hasSnapshot && ebaySnapshot.condition_description != null
    ? String(ebaySnapshot.condition_description)
    : '';
  const baselineAt = baselineMeta?.last_advanced_at || baselineMeta?.baseline_established_at || null;

  if (!hasEbayLink || !hasSnapshot) {
    return {
      status: 'unknown',
      outpost_length: outpostRaw.length,
      ebay_length: hasSnapshot ? ebayRaw.length : null,
      over_limit: outpostRaw.length > 1000,
      baseline_at: baselineAt
    };
  }

  const inSync = valuesEqualNormalized('condition_description', outpostRaw, ebayRaw);
  return {
    status: inSync ? 'in_sync' : 'differs',
    outpost_length: outpostRaw.length,
    ebay_length: ebayRaw.length,
    over_limit: outpostRaw.length > 1000,
    baseline_at: baselineAt
  };
}

/**
 * Computes read-only Item Specifics (aspects) sync state comparing canonical Outpost aspects
 * (attributes.ebay_aspects merged over structured profile fields via resolveOutpostComparableAspects)
 * against the last-synced eBay baseline snapshot using normalized snapshot equality.
 */
export function computeAspectsSyncStatus(item = {}, ebaySnapshot = null, baselineMeta = null) {
  const attrs = safeParseJson(item?.attributes, {});
  const outpostRaw = resolveOutpostComparableAspects(item, attrs);
  const normOutpost = normalizeAspectsForSnapshot(outpostRaw);
  const hasEbayLink = Boolean(String(item?.ebay_listing_id || '').trim());
  const hasSnapshot = Boolean(
    ebaySnapshot &&
    typeof ebaySnapshot === 'object' &&
    Object.prototype.hasOwnProperty.call(ebaySnapshot, 'aspects')
  );
  const ebayRaw = hasSnapshot && ebaySnapshot.aspects && typeof ebaySnapshot.aspects === 'object'
    ? ebaySnapshot.aspects
    : {};
  const normEbay = normalizeAspectsForSnapshot(ebayRaw);
  const baselineAt = baselineMeta?.last_advanced_at || baselineMeta?.baseline_established_at || null;

  if (!hasEbayLink || !hasSnapshot) {
    return {
      status: 'unknown',
      outpost_count: Object.keys(normOutpost).length,
      ebay_count: hasSnapshot ? Object.keys(normEbay).length : null,
      diff_keys: [],
      baseline_at: baselineAt
    };
  }

  const allKeys = Array.from(new Set([...Object.keys(normOutpost), ...Object.keys(normEbay)])).sort();
  const diffKeys = allKeys.filter(k => canonicalizeJson(normOutpost[k] || null) !== canonicalizeJson(normEbay[k] || null));
  const inSync = diffKeys.length === 0;
  return {
    status: inSync ? 'in_sync' : 'differs',
    outpost_count: Object.keys(normOutpost).length,
    ebay_count: Object.keys(normEbay).length,
    diff_keys: diffKeys,
    baseline_at: baselineAt
  };
}

/** Computes normalized snapshot values and per-field SHA-256 hashes for one side. */
export async function buildSideSnapshot(stateObj = {}) {
  const snapshot = {};
  const fieldHashes = {};
  for (const field of SNAPSHOT_FIELDS) {
    const norm = normalizeSnapshotFieldValue(field, stateObj?.[field]);
    snapshot[field] = norm;
    fieldHashes[field] = await sha256Hex(getHashPayloadForField(field, norm));
  }
  const sideHash = await sha256Hex(fieldHashes);
  return { snapshot, fieldHashes, sideHash };
}

/** Builds both Outpost and eBay normalized snapshots + field hashes for storage. */
export async function buildSnapshotPair(outpostState = {}, ebayState = {}) {
  const [outpost, ebay] = await Promise.all([
    buildSideSnapshot(outpostState),
    buildSideSnapshot(ebayState)
  ]);
  return {
    outpost_snapshot: outpost.snapshot,
    ebay_snapshot: ebay.snapshot,
    outpost_field_hashes: outpost.fieldHashes,
    ebay_field_hashes: ebay.fieldHashes,
    outpost_hash: outpost.sideHash,
    ebay_hash: ebay.sideHash
  };
}

function safeParseJson(raw, fallback = {}) {
  if (raw && typeof raw === 'object') return raw;
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch (_) {
    return fallback;
  }
}

/**
 * Checks whether a stored baseline row is missing or invalidated by listing ID / SKU change.
 * @returns {{ valid: boolean, reason: string|null }}
 */
export function validateSnapshotIdentity(snapshotRow, item, ebayState = null) {
  if (!snapshotRow) {
    return { valid: false, reason: 'No baseline established yet for this item.' };
  }
  const baseListingId = String(snapshotRow.ebay_listing_id || '').trim();
  const curListingId = String(ebayState?.ebay_listing_id || item?.ebay_listing_id || '').trim();
  if (baseListingId !== curListingId) {
    return {
      valid: false,
      reason: `Listing ID changed (${baseListingId || 'none'} -> ${curListingId || 'none'}); baseline invalidated.`
    };
  }
  const baseSku = String(snapshotRow.ebay_inventory_sku || '').trim();
  const curSku = String(ebayState?.ebay_inventory_sku || item?.ebay_inventory_sku || '').trim();
  if (baseSku && curSku && baseSku !== curSku) {
    return {
      valid: false,
      reason: `eBay Inventory SKU changed (${baseSku} -> ${curSku}); baseline invalidated.`
    };
  }
  return { valid: true, reason: null };
}

export const NEW_CONDITION_ENUMS = new Set(['NEW', 'NEW_OTHER', 'NEW_WITH_TAGS', 'NEW_WITHOUT_TAGS', 'BRAND_NEW']);

/**
 * Returns true when eBay Sell Inventory API is known not to persist conditionDescription
 * for the given inventory condition enum (missing/empty or NEW* enum).
 */
export function isConditionDescriptionUnsupported(liveCondUpper) {
  const norm = String(liveCondUpper || '').trim().toUpperCase();
  return !norm || NEW_CONDITION_ENUMS.has(norm);
}

/**
 * Classifies whether an Outpost vs eBay condition_description mismatch is known
 * non-persistence rather than an actionable push/pull/conflict diff.
 *
 * Persistence rules:
 *   1. Explicit snapshot _non_persistent_fields entry (e.g. verified EBAY_WRITE_NOT_PERSISTED)
 *      applies while the normalized Outpost condition_description hash matches.
 *   2. Explicit snapshot _dismissed_fields entry persists across runs and baseline
 *      re-establishments until the Outpost value hash changes.
 *   3. Verified EBAY_WRITE_NOT_PERSISTED audit entry matching the current normalized Outpost
 *      value applies when eBay read-back is blank.
 *   4. Missing/blank or NEW* condition enum on live eBay with blank eBay condition_description
 *      is classified as known non-persistence by eBay category/condition policy.
 */
export function evaluateConditionDescriptionNonPersistence({
  outpostValue,
  ebayValue,
  ebayCondition,
  outpostHash = null,
  nonPersistentMeta = null,
  dismissedMeta = null,
  verifiedNonPersistentAudit = null
} = {}) {
  const normOutpost = normalizeConditionDescriptionForSnapshot(outpostValue);
  const normEbay = normalizeConditionDescriptionForSnapshot(ebayValue);
  if (!normOutpost || normOutpost === normEbay) {
    return { isNonPersistent: false, reason: null, source: null };
  }

  if (
    nonPersistentMeta &&
    typeof nonPersistentMeta === 'object' &&
    outpostHash &&
    nonPersistentMeta.outpost_hash === outpostHash
  ) {
    return {
      isNonPersistent: true,
      reason: nonPersistentMeta.reason || 'verified_ebay_write_not_persisted',
      source: nonPersistentMeta.source || 'snapshot',
      non_persistence_reported_once: true,
      requires_owner_decision: 'O5'
    };
  }

  if (
    dismissedMeta &&
    typeof dismissedMeta === 'object' &&
    outpostHash &&
    dismissedMeta.outpost_hash === outpostHash
  ) {
    return {
      isNonPersistent: true,
      reason: 'dismissed_until_outpost_change',
      source: 'dismissed',
      non_persistence_reported_once: true,
      requires_owner_decision: 'O5'
    };
  }

  if (!normEbay && verifiedNonPersistentAudit && typeof verifiedNonPersistentAudit === 'object') {
    const auditProposed = normalizeConditionDescriptionForSnapshot(verifiedNonPersistentAudit.proposed_value);
    const auditReadBack = normalizeConditionDescriptionForSnapshot(verifiedNonPersistentAudit.read_back_value);
    if (auditProposed && auditProposed === normOutpost && !auditReadBack) {
      return {
        isNonPersistent: true,
        reason: 'verified_ebay_write_not_persisted',
        source: 'sync_audit',
        non_persistence_reported_once: true,
        requires_owner_decision: 'O5'
      };
    }
  }

  if (!normEbay && isConditionDescriptionUnsupported(ebayCondition)) {
    const condNorm = String(ebayCondition || '').trim().toUpperCase();
    return {
      isNonPersistent: true,
      reason: condNorm ? 'unsupported_condition_enum' : 'missing_condition_enum',
      source: 'condition_policy',
      non_persistence_reported_once: true,
      requires_owner_decision: 'O5'
    };
  }

  return { isNonPersistent: false, reason: null, source: null };
}

/**
 * Performs the exact three-way compare per field:
 *   O = current Outpost, OB = Outpost baseline
 *   E = current eBay,    EB = eBay baseline
 *
 * Returns { outcome, fields, field_summary, has_converged_fields }.
 */
export async function compareThreeWay(snapshotRow, item, outpostState, ebayState, options = {}) {
  const identity = validateSnapshotIdentity(snapshotRow, item, ebayState);
  if (!identity.valid) {
    return {
      outcome: 'baseline_missing',
      baseline_reason: identity.reason,
      fields: [],
      field_summary: {
        pull_fields: [],
        push_fields: [],
        conflict_fields: [],
        unchanged_fields: [],
        converged_fields: [],
        reordered_only_fields: [],
        live_diff_fields: [],
        known_non_persistence: []
      },
      has_converged_fields: false
    };
  }

  const obSnap = safeParseJson(snapshotRow.outpost_snapshot_json, {});
  const ebSnap = safeParseJson(snapshotRow.ebay_snapshot_json, {});
  const obHashes = safeParseJson(snapshotRow.outpost_field_hashes_json, {});
  const ebHashes = safeParseJson(snapshotRow.ebay_field_hashes_json, {});
  const dismissedMap = (obSnap._dismissed_fields && typeof obSnap._dismissed_fields === 'object' && !Array.isArray(obSnap._dismissed_fields))
    ? obSnap._dismissed_fields
    : {};
  const nonPersistentMap = (obSnap._non_persistent_fields && typeof obSnap._non_persistent_fields === 'object' && !Array.isArray(obSnap._non_persistent_fields))
    ? obSnap._non_persistent_fields
    : {};
  const verifiedNonPersistentAudit = options?.verifiedNonPersistentAudit || null;

  const [curOutpost, curEbay] = await Promise.all([
    buildSideSnapshot(outpostState),
    buildSideSnapshot(ebayState)
  ]);

  const fields = [];
  const pullFields = [];
  const pushFields = [];
  const conflictFields = [];
  const unchangedFields = [];
  const convergedFields = [];
  const reorderedOnlyFields = [];
  const liveDiffFields = [];
  const knownNonPersistence = [];

  for (const field of SNAPSHOT_FIELDS) {
    const oHash = curOutpost.fieldHashes[field];
    const eHash = curEbay.fieldHashes[field];

    // Omitted description from Sell Inventory API is NOT an empty/blank eBay description.
    if (
      field === 'description' &&
      ebayState?._description_omitted === true &&
      ebayState?._description_source === 'omitted_by_ebay_api'
    ) {
      unchangedFields.push(field);
      fields.push({
        field,
        outcome: 'no_changes',
        outpost_moved: false,
        ebay_moved: false,
        converged: false,
        pushable: false,
        omitted_by_ebay_api: true,
        ebay_source: 'omitted_by_ebay_api',
        ebay_display_label: 'Not returned by eBay API',
        outpost_hash: oHash,
        outpost_baseline_hash: obHashes[field] || null,
        ebay_hash: eHash,
        ebay_baseline_hash: ebHashes[field] || null,
        outpost_baseline: obSnap[field] ?? null,
        ebay_baseline: ebSnap[field] ?? null,
        outpost_value: outpostState?.[field] ?? null,
        ebay_value: null
      });
      continue;
    }

    // Known non-persistence for condition_description: never conflict, never push, never pull,
    // persists across runs and baseline re-establishments until Outpost value changes.
    if (field === 'condition_description') {
      const np = evaluateConditionDescriptionNonPersistence({
        outpostValue: outpostState?.condition_description,
        ebayValue: ebayState?.condition_description,
        ebayCondition: ebayState?.condition,
        outpostHash: oHash,
        nonPersistentMeta: nonPersistentMap.condition_description || null,
        dismissedMeta: dismissedMap.condition_description || null,
        verifiedNonPersistentAudit: verifiedNonPersistentAudit?.condition_description || null
      });
      if (np.isNonPersistent) {
        unchangedFields.push(field);
        knownNonPersistence.push({
          field,
          reason: np.reason,
          source: np.source,
          ebay_condition: ebayState?.condition || null
        });
        fields.push({
          field,
          outcome: 'no_changes',
          outpost_moved: false,
          ebay_moved: false,
          converged: false,
          pushable: false,
          known_non_persistence: true,
          non_persistence_reason: np.reason,
          non_persistence_source: np.source,
          outpost_hash: oHash,
          outpost_baseline_hash: obHashes[field] || null,
          ebay_hash: eHash,
          ebay_baseline_hash: ebHashes[field] || null,
          outpost_baseline: obSnap[field] ?? null,
          ebay_baseline: ebSnap[field] ?? null,
          outpost_value: outpostState?.[field] ?? null,
          ebay_value: ebayState?.[field] ?? null
        });
        continue;
      }
    }
    // Old baseline tolerance: if a newly introduced field (like condition_description) is absent
    // from an existing baseline row, treat it as unknown (no_changes) until the next baseline advance.
    const obHasKey = Object.prototype.hasOwnProperty.call(obHashes, field) || Object.prototype.hasOwnProperty.call(obSnap, field);
    const ebHasKey = Object.prototype.hasOwnProperty.call(ebHashes, field) || Object.prototype.hasOwnProperty.call(ebSnap, field);
    if (field === 'condition_description' && (!obHasKey || !ebHasKey)) {
      unchangedFields.push(field);
      fields.push({
        field,
        outcome: 'no_changes',
        outpost_moved: false,
        ebay_moved: false,
        converged: false,
        pushable: PUSHABLE_SNAPSHOT_FIELDS.has(field),
        outpost_hash: oHash,
        outpost_baseline_hash: null,
        ebay_hash: eHash,
        ebay_baseline_hash: null,
        outpost_baseline: null,
        ebay_baseline: null,
        outpost_value: outpostState?.[field] ?? null,
        ebay_value: ebayState?.[field] ?? null,
        baseline_unknown: true
      });
      continue;
    }
    const obHash = obHashes[field] || await sha256Hex(getHashPayloadForField(field, normalizeSnapshotFieldValue(field, obSnap[field])));
    const ebHash = ebHashes[field] || await sha256Hex(getHashPayloadForField(field, normalizeSnapshotFieldValue(field, ebSnap[field])));

    const oMoved = oHash !== obHash;
    const eMoved = eHash !== ebHash;
    let fieldOutcome = 'no_changes';
    let converged = false;
    let meta = null;

    if (!oMoved && !eMoved && oHash !== eHash) {
      const dm = dismissedMap[field];
      const isDismissedMatch = Boolean(dm && dm.outpost_hash === oHash && dm.ebay_hash === eHash);
      if (!isDismissedMatch) {
        liveDiffFields.push(field);
      }
    }

    if (field === 'image_urls') {
      const oPhotoMeta = describePhotoDiff(obSnap[field], curOutpost.snapshot[field]);
      const ePhotoMeta = describePhotoDiff(ebSnap[field], curEbay.snapshot[field]);
      const crossPhotoMeta = describePhotoDiff(curOutpost.snapshot[field], curEbay.snapshot[field]);
      meta = {
        outpost_vs_baseline: oPhotoMeta,
        ebay_vs_baseline: ePhotoMeta,
        outpost_vs_ebay: crossPhotoMeta
      };
      if (!oMoved && !eMoved && (oPhotoMeta.reordered_non_cover || ePhotoMeta.reordered_non_cover)) {
        reorderedOnlyFields.push(field);
      }
    }

    if (!oMoved && !eMoved) {
      fieldOutcome = 'no_changes';
    } else if (oHash === eHash) {
      // One side backfilled/updated to match the other, or both moved to the same value
      fieldOutcome = 'no_changes';
      converged = true;
    } else if (eMoved && !oMoved) {
      fieldOutcome = 'pull_available';
    } else if (oMoved && !eMoved) {
      fieldOutcome = PUSHABLE_SNAPSHOT_FIELDS.has(field) ? 'push_available' : 'no_changes';
    } else {
      fieldOutcome = 'conflict';
    }

    if (fieldOutcome === 'pull_available') pullFields.push(field);
    else if (fieldOutcome === 'push_available') pushFields.push(field);
    else if (fieldOutcome === 'conflict') conflictFields.push(field);
    else unchangedFields.push(field);
    if (converged) convergedFields.push(field);

    fields.push({
      field,
      outcome: fieldOutcome,
      outpost_moved: oMoved,
      ebay_moved: eMoved,
      converged,
      pushable: PUSHABLE_SNAPSHOT_FIELDS.has(field),
      outpost_hash: oHash,
      outpost_baseline_hash: obHash,
      ebay_hash: eHash,
      ebay_baseline_hash: ebHash,
      outpost_baseline: obSnap[field] ?? null,
      ebay_baseline: ebSnap[field] ?? null,
      outpost_value: outpostState?.[field] ?? null,
      ebay_value: ebayState?.[field] ?? null,
      ...(meta ? { photo_diff: meta } : {})
    });
  }

  // Highest-severity item outcome: conflict > pull_available / push_available > no_changes
  let outcome = 'no_changes';
  if (conflictFields.length > 0) outcome = 'conflict';
  else if (pullFields.length > 0) outcome = 'pull_available';
  else if (pushFields.length > 0) outcome = 'push_available';

  return {
    outcome,
    baseline_reason: null,
    fields,
    field_summary: {
      pull_fields: pullFields,
      push_fields: pushFields,
      conflict_fields: conflictFields,
      unchanged_fields: unchangedFields,
      converged_fields: convergedFields,
      reordered_only_fields: reorderedOnlyFields,
      live_diff_fields: liveDiffFields,
      known_non_persistence: knownNonPersistence
    },
    has_converged_fields: convergedFields.length > 0
  };
}

/**
 * Prepares an UPSERT statement to explicitly establish or refresh a baseline snapshot row.
 * Preserves matching `_dismissed_fields` and `_non_persistent_fields` metadata while the
 * Outpost field value hash remains unchanged.
 * NEVER modifies auction_items or eBay.
 */
export async function buildEstablishBaselineStatement(db, userId, item, outpostState, ebayState, operationId = null, fetchMeta = null) {
  const pair = await buildSnapshotPair(outpostState, ebayState);
  const outpostSnapshotStored = { ...pair.outpost_snapshot };

  try {
    const existing = await db.prepare(
      'SELECT outpost_snapshot_json FROM ebay_sync_snapshots WHERE user_id = ? AND item_id = ?'
    ).bind(String(userId), String(item.id)).first();
    if (existing?.outpost_snapshot_json) {
      const prevOb = safeParseJson(existing.outpost_snapshot_json, {});
      if (prevOb._dismissed_fields && typeof prevOb._dismissed_fields === 'object' && !Array.isArray(prevOb._dismissed_fields)) {
        const preservedDismissed = {};
        for (const [f, meta] of Object.entries(prevOb._dismissed_fields)) {
          if (meta && typeof meta === 'object' && meta.outpost_hash && meta.outpost_hash === pair.outpost_field_hashes[f]) {
            preservedDismissed[f] = meta;
          }
        }
        if (Object.keys(preservedDismissed).length > 0) {
          outpostSnapshotStored._dismissed_fields = preservedDismissed;
        }
      }
      if (prevOb._non_persistent_fields && typeof prevOb._non_persistent_fields === 'object' && !Array.isArray(prevOb._non_persistent_fields)) {
        const preservedNp = {};
        for (const [f, meta] of Object.entries(prevOb._non_persistent_fields)) {
          if (meta && typeof meta === 'object' && meta.outpost_hash && meta.outpost_hash === pair.outpost_field_hashes[f]) {
            preservedNp[f] = meta;
          }
        }
        if (Object.keys(preservedNp).length > 0) {
          outpostSnapshotStored._non_persistent_fields = preservedNp;
        }
      }
    }
  } catch (e) {
    if (!/no such table/i.test(String(e?.message || ''))) throw e;
  }

  const ebaySnapshotStored = fetchMeta
    ? { ...pair.ebay_snapshot, _meta: fetchMeta }
    : (ebayState?._fetch_meta ? { ...pair.ebay_snapshot, _meta: ebayState._fetch_meta } : pair.ebay_snapshot);
  const id = `snap_${crypto.randomUUID()}`;
  const listingId = String(ebayState?.ebay_listing_id || item?.ebay_listing_id || '').trim() || null;
  const offerId = String(ebayState?.ebay_offer_id || item?.ebay_offer_id || '').trim() || null;
  const invSku = String(ebayState?.ebay_inventory_sku || item?.ebay_inventory_sku || '').trim() || null;

  return db.prepare(`
    INSERT INTO ebay_sync_snapshots (
      id, user_id, item_id, ebay_listing_id, ebay_offer_id, ebay_inventory_sku,
      sku_snapshot, title_snapshot,
      outpost_snapshot_json, ebay_snapshot_json,
      outpost_field_hashes_json, ebay_field_hashes_json,
      outpost_hash, ebay_hash,
      baseline_established_at, last_advanced_at, last_operation_id,
      created_at, updated_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?,
      ?, ?,
      ?, ?,
      ?, ?,
      ?, ?,
      datetime('now'), datetime('now'), ?,
      datetime('now'), datetime('now')
    )
    ON CONFLICT(user_id, item_id) DO UPDATE SET
      ebay_listing_id = excluded.ebay_listing_id,
      ebay_offer_id = excluded.ebay_offer_id,
      ebay_inventory_sku = excluded.ebay_inventory_sku,
      sku_snapshot = excluded.sku_snapshot,
      title_snapshot = excluded.title_snapshot,
      outpost_snapshot_json = excluded.outpost_snapshot_json,
      ebay_snapshot_json = excluded.ebay_snapshot_json,
      outpost_field_hashes_json = excluded.outpost_field_hashes_json,
      ebay_field_hashes_json = excluded.ebay_field_hashes_json,
      outpost_hash = excluded.outpost_hash,
      ebay_hash = excluded.ebay_hash,
      baseline_established_at = datetime('now'),
      last_advanced_at = datetime('now'),
      last_operation_id = excluded.last_operation_id,
      updated_at = datetime('now')
  `).bind(
    id,
    String(userId),
    String(item.id),
    listingId,
    offerId,
    invSku,
    item.sku || null,
    item.item_name || null,
    JSON.stringify(outpostSnapshotStored),
    JSON.stringify(ebaySnapshotStored),
    JSON.stringify(pair.outpost_field_hashes),
    JSON.stringify(pair.ebay_field_hashes),
    pair.outpost_hash,
    pair.ebay_hash,
    operationId || null
  );
}

/**
 * Advances specific fields on an EXISTING baseline snapshot row (pull, push, undo, or dismiss).
 * Leaves unselected fields untouched so declined changes continue to surface until resolved.
 * Never silently creates a baseline for an item that does not already have one.
 *
 * @param {object} db
 * @param {string} userId
 * @param {object} item
 * @param {Array<{ field: string, outpostValue: any, ebayValue: any }>} fieldUpdates
 * @param {string|null} operationId
 * @returns {Promise<object|null>} Prepared D1 statement or null if no existing valid row
 */
export async function buildAdvanceBaselineStatement(db, userId, item, fieldUpdates = [], operationId = null, fetchMeta = null, options = null) {
  if (!db || !userId || !item?.id || !Array.isArray(fieldUpdates) || fieldUpdates.length === 0) return null;
  let existing = null;
  try {
    existing = await db.prepare(
      'SELECT * FROM ebay_sync_snapshots WHERE user_id = ? AND item_id = ?'
    ).bind(userId, item.id).first();
  } catch (e) {
    if (/no such table/i.test(String(e?.message || ''))) return null;
    throw e;
  }
  if (!existing) return null;
  const identity = validateSnapshotIdentity(existing, item, null);
  if (!identity.valid) return null;

  const obSnap = safeParseJson(existing.outpost_snapshot_json, {});
  const ebSnap = safeParseJson(existing.ebay_snapshot_json, {});
  const obHashes = safeParseJson(existing.outpost_field_hashes_json, {});
  const ebHashes = safeParseJson(existing.ebay_field_hashes_json, {});
  const markDismissed = Boolean(options && options.markDismissed);
  const nonPersistentEntries = Array.isArray(options?.markNonPersistent) ? options.markNonPersistent : [];
  const nonPersistentByField = new Map();
  for (const entry of nonPersistentEntries) {
    const f = canonicalizeSyncFieldName(entry?.field);
    if (f) nonPersistentByField.set(f, entry);
  }
  if (markDismissed && (!obSnap._dismissed_fields || typeof obSnap._dismissed_fields !== 'object' || Array.isArray(obSnap._dismissed_fields))) {
    obSnap._dismissed_fields = {};
  }
  if (nonPersistentByField.size > 0 && (!obSnap._non_persistent_fields || typeof obSnap._non_persistent_fields !== 'object' || Array.isArray(obSnap._non_persistent_fields))) {
    obSnap._non_persistent_fields = {};
  }
  let touched = 0;

  for (const upd of fieldUpdates) {
    const field = canonicalizeSyncFieldName(upd?.field);
    if (!SNAPSHOT_FIELDS.includes(field)) continue;
    const advanceOutpost = upd?.advanceOutpost !== false;
    const advanceEbay = upd?.advanceEbay !== false;
    if (!advanceOutpost && !advanceEbay) continue;
    if (advanceOutpost) {
      const oNorm = normalizeSnapshotFieldValue(field, upd.outpostValue);
      obSnap[field] = oNorm;
      obHashes[field] = await sha256Hex(getHashPayloadForField(field, oNorm));
    }
    if (advanceEbay) {
      const eNorm = normalizeSnapshotFieldValue(field, upd.ebayValue);
      ebSnap[field] = eNorm;
      ebHashes[field] = await sha256Hex(getHashPayloadForField(field, eNorm));
    }
    if (nonPersistentByField.has(field)) {
      const meta = nonPersistentByField.get(field);
      obSnap._non_persistent_fields[field] = {
        outpost_hash: obHashes[field],
        ebay_hash: ebHashes[field],
        reason: meta.reason || 'verified_ebay_write_not_persisted',
        source: meta.source || 'ebay_readback',
        proposed_value: meta.proposed ?? null,
        read_back_value: meta.read_back ?? '',
        verified_at: new Date().toISOString()
      };
    } else if (markDismissed) {
      obSnap._dismissed_fields[field] = {
        outpost_hash: obHashes[field],
        ebay_hash: ebHashes[field]
      };
      if (field === 'condition_description' && obHashes[field] !== ebHashes[field]) {
        if (!obSnap._non_persistent_fields || typeof obSnap._non_persistent_fields !== 'object' || Array.isArray(obSnap._non_persistent_fields)) {
          obSnap._non_persistent_fields = {};
        }
        obSnap._non_persistent_fields[field] = {
          outpost_hash: obHashes[field],
          ebay_hash: ebHashes[field],
          reason: 'dismissed_until_outpost_change',
          source: 'dismissed',
          verified_at: new Date().toISOString()
        };
      }
    } else {
      if (obSnap._dismissed_fields && obSnap._dismissed_fields[field]) {
        delete obSnap._dismissed_fields[field];
      }
      if (obSnap._non_persistent_fields && obSnap._non_persistent_fields[field]) {
        delete obSnap._non_persistent_fields[field];
      }
    }
    touched++;
  }
  if (touched === 0) return null;
  if (fetchMeta) {
    ebSnap._meta = fetchMeta;
  }

  const [outpostHash, ebayHash] = await Promise.all([
    sha256Hex(obHashes),
    sha256Hex(ebHashes)
  ]);

  return db.prepare(`
    UPDATE ebay_sync_snapshots
    SET outpost_snapshot_json = ?,
        ebay_snapshot_json = ?,
        outpost_field_hashes_json = ?,
        ebay_field_hashes_json = ?,
        outpost_hash = ?,
        ebay_hash = ?,
        last_advanced_at = datetime('now'),
        last_operation_id = COALESCE(?, last_operation_id),
        updated_at = datetime('now')
    WHERE user_id = ? AND item_id = ?
  `).bind(
    JSON.stringify(obSnap),
    JSON.stringify(ebSnap),
    JSON.stringify(obHashes),
    JSON.stringify(ebHashes),
    outpostHash,
    ebayHash,
    operationId || null,
    userId,
    item.id
  );
}

/**
 * Convenience wrapper for advancing baseline safely (never fails the primary committed sync write
 * if the snapshot table isn't migrated yet in an older unit test fixture).
 */
export async function advanceBaselineSafe(db, userId, item, fieldUpdates, operationId, fetchMeta = null, options = null) {
  try {
    const stmt = await buildAdvanceBaselineStatement(db, userId, item, fieldUpdates, operationId, fetchMeta, options);
    if (stmt) await stmt.run();
  } catch (e) {
    console.warn('[syncSnapshot] advanceBaselineSafe skipped:', e?.message || e);
  }
}

export function isValidSnapshotField(field) {
  return SNAPSHOT_FIELDS.includes(canonicalizeSyncFieldName(field));
}

export function snapshotsEqualCanonical(a, b) {
  return canonicalizeJson(a) === canonicalizeJson(b);
}
