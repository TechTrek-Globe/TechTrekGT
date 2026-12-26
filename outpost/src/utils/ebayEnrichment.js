import { stripInternalTrackingNotes } from './ebayTemplate.js';

/**
 * Resolves the highest-priority 12-digit eBay listing ID or REST ItemID for an item.
 * Always prioritizes item.ebay_listing_id before falling back to notes, invoice_ref,
 * manual lookup inputs, or item URLs.
 *
 * @param {object|null} item
 * @param {string} [manualOrAsinInput='']
 * @returns {string}
 */
export function resolveLiveEbayListingId(item, manualOrAsinInput = '') {
  const directId = String(item?.ebay_listing_id || '').trim();
  if (directId) {
    const directMatch = directId.match(/(\d{12})/);
    return directMatch ? directMatch[1] : directId;
  }

  const candidates = [
    manualOrAsinInput,
    item?.ebay_url,
    item?.notes,
    item?.invoice_ref
  ];
  for (const cand of candidates) {
    const text = String(cand || '').trim();
    if (!text) continue;
    const m = text.match(/(?:itm\/|item=|v1\||[/?&=]|^)(\d{12})(?:\||$|\b)/) || text.match(/\b(\d{12})\b/);
    if (m) return m[1];
  }
  return '';
}

/**
 * Resolves the listing status to display for an item. Live listing evidence (an eBay
 * listing id/url or status 'Listed') wins over a stale stored 'Draft' so already-live
 * rows show Active on load without a data repair.
 */
export function resolveDisplayedListingStatus(item) {
  const stored = String(item?.listing_status || '').trim();
  const lowerStored = stored.toLowerCase();
  if (lowerStored === 'sold' || lowerStored === 'unsold') return stored;

  const effective = String(item?.effective_listing_status || '').trim();
  const lowerEffective = effective.toLowerCase();
  if (lowerEffective === 'sold' || lowerEffective === 'unsold') return effective;
  if (lowerEffective === 'active') return 'Active';

  const hasLiveEvidence = Boolean(resolveLiveEbayListingId(item))
    || String(item?.status || '').trim().toLowerCase() === 'listed';
  if (hasLiveEvidence) return 'Active';
  return stored || 'Draft';
}

/**
 * Resolves an eBay category breadcrumb path for a leaf id from whichever source already holds
 * it: an explicit path, the active path for the same id, category-conditions, taxonomy aspects,
 * or a matching taxonomy suggestion. Returns '' when no source has a path for that id.
 */
export function resolveCategoryPathForId(categoryId, sources = {}) {
  const cleanId = String(categoryId || '').trim();
  if (!cleanId) return '';
  const options = sources && typeof sources === 'object' ? sources : {};
  const text = value => String(value == null ? '' : value).trim();
  const sameAsCurrent = text(options.currentCategoryId) === cleanId;
  const candidates = [
    text(options.categoryPath),
    sameAsCurrent ? text(options.currentCategoryPath) : '',
    text(options.conditions?.category_path),
    text(options.conditions?.categoryPath),
    text(options.aspects?.category_path),
    text(options.aspects?.categoryPath)
  ];
  const suggestions = Array.isArray(options.suggestions) ? options.suggestions : [];
  for (const suggestion of suggestions) {
    if (text(suggestion?.categoryId) !== cleanId) continue;
    candidates.push(text(suggestion?.path) || text(suggestion?.categoryName));
  }
  for (const candidate of candidates) {
    if (candidate) return candidate;
  }
  return '';
}

/**
 * Rounds a Target Net amount to 2 decimals so floating point artifacts never reach the listing
 * form input or the persisted payload. Returns '' for empty or non-numeric input.
 */
export function roundTargetNet(value) {
  if (value === null || value === undefined || value === '') return '';
  const num = Number(value);
  if (!Number.isFinite(num)) return '';
  return Math.round(num * 100) / 100;
}

/**
 * Formats Target Net for a controlled numeric <input> value prop: rounds numbers and any
 * string with 3+ decimal digits (floating-point artifacts) to 2 decimals while preserving
 * short in-progress user entries such as "38.0" or "38.60".
 */
export function formatTargetNetInput(value) {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'number') {
    const rounded = roundTargetNet(value);
    return rounded === '' ? '' : String(rounded);
  }
  const text = String(value);
  if (/^-?\d+\.\d{3,}$/.test(text.trim())) {
    const rounded = roundTargetNet(text);
    return rounded === '' ? '' : String(rounded);
  }
  return text;
}

/**
 * Parses `Key: Value` text lines into a normalized array while preserving order.
 */
export function parseSpecsLines(specsText) {
  const lines = String(specsText || '').split('\n');
  const entries = [];
  for (const line of lines) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key) {
      entries.push({ key, val });
    }
  }
  return entries;
}

/**
 * Updates or appends a `Key: Value` line inside the Item Specifications text block
 * without duplicating keys (case-insensitive match).
 */
export function upsertSpecLine(specsText, key, value) {
  const cleanKey = String(key || '').trim();
  const cleanVal = String(value || '').trim();
  if (!cleanKey || !cleanVal) return String(specsText || '');

  const lines = String(specsText || '').split('\n').filter(l => l.trim() !== '');
  const targetLower = cleanKey.toLowerCase();
  let replaced = false;
  const nextLines = lines.map(line => {
    const idx = line.indexOf(':');
    if (idx !== -1 && line.slice(0, idx).trim().toLowerCase() === targetLower) {
      replaced = true;
      return `${cleanKey}: ${cleanVal}`;
    }
    return line;
  });
  if (!replaced) {
    nextLines.push(`${cleanKey}: ${cleanVal}`);
  }
  return nextLines.join('\n');
}

/**
 * Merges eBay localizedAspects into `Key: Value` specs text cleanly.
 */
export function mergeAspectsIntoSpecs(specsText, localizedAspects = []) {
  let next = String(specsText || '');
  for (const asp of (Array.isArray(localizedAspects) ? localizedAspects : [])) {
    if (!asp?.name || !asp?.value) continue;
    next = upsertSpecLine(next, asp.name, asp.value);
  }
  return next;
}

/**
 * Maps Outpost listing form fields + existing `Key: Value` specs onto eBay Commerce
 * Taxonomy required & recommended aspects, identifying satisfied vs. missing specifics.
 *
 * @param {Array} requiredAspects
 * @param {Array} recommendedAspects
 * @param {object} itemState
 * @returns {{ mappedRequired: Array, missingRequired: Array, mappedRecommended: Array }}
 */
export function mapOutpostItemToTaxonomyAspects(requiredAspects = [], recommendedAspects = [], itemState = {}) {
  const specMap = new Map();
  for (const { key, val } of parseSpecsLines(itemState.specs || '')) {
    if (key && val) specMap.set(key.toLowerCase(), val);
  }

  const rawEffectiveBrand = (itemState.isCustomJersey || itemState.isPickguardSignedGuitar)
    ? ''
    : String(itemState.brand || '').trim();
  const effectiveBrand = (rawEffectiveBrand && !['unbranded', 'unknown', 'n/a', 'na', 'none', 'no brand'].includes(rawEffectiveBrand.toLowerCase()))
    ? rawEffectiveBrand
    : '';

  const resolveValueForAspect = (aspectName) => {
    const lower = String(aspectName || '').toLowerCase().trim();
    if (!lower) return '';

    if (specMap.has(lower)) return specMap.get(lower);

    if (lower === 'player' || lower === 'athlete' || lower === 'player/athlete' || lower === 'signer') {
      return String(itemState.athlete || '').trim();
    }
    if (lower === 'autograph authentication' || lower === 'authentication' || lower === 'authenticator' || lower === 'professional grader') {
      return String(itemState.authenticator || '').trim();
    }
    if (lower === 'authentication number' || lower === 'cert number' || lower === 'certification number') {
      return String(itemState.certNumber || '').trim();
    }
    if (lower === 'team' || lower === 'sports team' || lower === 'band' || lower === 'franchise') {
      return String(itemState.teamOrBand || '').trim();
    }
    if (lower === 'sport') {
      return String(itemState.sportOrGenre || '').trim();
    }
    if (lower === 'brand') {
      return effectiveBrand;
    }
    if (lower === 'size' || lower === 'apparel size') {
      return itemState.isWearable ? String(itemState.size || '').trim() : '';
    }
    if (lower === 'inscription') {
      return String(itemState.inscription || '').trim();
    }
    if (lower === 'signed' || lower === 'autographed') {
      return (itemState.athlete || itemState.authenticator) ? 'Yes' : '';
    }
    if (lower === 'original/reproduction' || lower === 'original/licensed reprint') {
      return (itemState.athlete || itemState.authenticator) ? 'Original' : '';
    }
    if (lower === 'country/region of manufacture') {
      return specMap.get('country/region of manufacture') || '';
    }
    return '';
  };

  const evaluateList = (list) => (Array.isArray(list) ? list : []).map(a => {
    const suggestedValue = resolveValueForAspect(a.name);
    return {
      ...a,
      mappedValue: suggestedValue,
      isSatisfied: Boolean(suggestedValue)
    };
  });

  const mappedRequired = evaluateList(requiredAspects);
  const mappedRecommended = evaluateList(recommendedAspects);
  const missingRequired = mappedRequired.filter(a => !a.isSatisfied);

  return {
    mappedRequired,
    missingRequired,
    mappedRecommended
  };
}

/**
 * Builds selective diff candidates from an eBay item snapshot so users can review
 * and check individual fields before applying live/ended eBay data into their draft.
 *
 * @param {object} snapshot
 * @param {object} currentState
 * @returns {object}
 */
export function buildLiveEbayDiffFields(snapshot, currentState = {}) {
  if (!snapshot) return null;

  const currentSpecsCount = parseSpecsLines(currentState.specs || '').length;
  const incomingAspects = Array.isArray(snapshot.localizedAspects) ? snapshot.localizedAspects : [];
  const cleanSnapDesc = stripInternalTrackingNotes(snapshot.conditionDescription || snapshot.shortDescription || '');

  return {
    source: snapshot.source || 'browse',
    itemId: snapshot.legacyItemId || snapshot.itemId || '',
    itemUrl: snapshot.item_url || null,
    status: snapshot.status || null,
    rawStatus: snapshot.raw_status || null,
    fields: {
      title: {
        label: 'Listing Title',
        incoming: String(snapshot.title || '').trim(),
        current: String(currentState.title || '').trim(),
        hasValue: Boolean(snapshot.title && String(snapshot.title).trim()),
        changed: Boolean(snapshot.title && String(snapshot.title).trim() !== String(currentState.title || '').trim())
      },
      price: {
        label: 'List / Target Price',
        incoming: snapshot.price != null && Number.isFinite(Number(snapshot.price)) ? Number(snapshot.price).toFixed(2) : '',
        current: currentState.targetNet ? String(currentState.targetNet) : '',
        hasValue: snapshot.price != null && Number(snapshot.price) > 0,
        changed: snapshot.price != null && Number(snapshot.price) > 0 && Number(snapshot.price) !== Number(currentState.targetNet || 0)
      },
      condition: {
        label: 'Condition & Details',
        incoming: [snapshot.condition, cleanSnapDesc].filter(Boolean).join(' - '),
        conditionName: snapshot.condition || '',
        conditionDescription: cleanSnapDesc,
        current: String(currentState.conditionHeader || currentState.condition || '').trim(),
        hasValue: Boolean(snapshot.condition || cleanSnapDesc),
        changed: Boolean(snapshot.condition || cleanSnapDesc)
      },
      category: {
        label: 'eBay Category ID',
        incoming: snapshot.categoryId ? `${snapshot.categoryId}${snapshot.categoryPath ? ` (${snapshot.categoryPath})` : ''}` : '',
        categoryId: snapshot.categoryId ? String(snapshot.categoryId) : '',
        categoryPath: snapshot.categoryPath || '',
        current: String(currentState.categoryId || '').trim(),
        hasValue: Boolean(snapshot.categoryId),
        changed: Boolean(snapshot.categoryId && String(snapshot.categoryId) !== String(currentState.categoryId || '').trim())
      },
      aspects: {
        label: 'Item Specifics',
        incomingCount: incomingAspects.length,
        incomingPreview: incomingAspects.slice(0, 6).map(a => `${a.name}: ${a.value}`).join(' | '),
        aspects: incomingAspects,
        currentCount: currentSpecsCount,
        hasValue: incomingAspects.length > 0,
        changed: incomingAspects.length > 0
      },
      images: {
        label: 'Gallery Photos',
        incomingCount: Array.isArray(snapshot.images) ? snapshot.images.length : (snapshot.image_url ? 1 : 0),
        imageUrl: snapshot.image_url || (Array.isArray(snapshot.images) ? snapshot.images[0] : null) || '',
        images: Array.isArray(snapshot.images) ? snapshot.images : (snapshot.image_url ? [snapshot.image_url] : []),
        hasValue: Boolean(snapshot.image_url || (Array.isArray(snapshot.images) && snapshot.images.length > 0)),
        changed: Boolean(snapshot.image_url)
      }
    }
  };
}

/**
 * Normalizes Gateway /api/ebay/comps output into summary metrics and samples
 * for the Live Comps & Margin drawer.
 */
import { filterCompOutliers, dedupeCompEntries } from '../../functions/utils/pricingComps.js';

export function computeCompsSummary(data) {
  if (!data || typeof data !== 'object') return null;

  const soldItems = dedupeCompEntries(Array.isArray(data.sold_comps) ? data.sold_comps : []);
  const activeItems = dedupeCompEntries(Array.isArray(data.active_comps) ? data.active_comps : []);

  const toNum = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  };

  const anchorPrice = toNum(data.anchor_price) ?? toNum(data.item_price) ?? toNum(data.current_list_price);
  const soldPricesRaw = soldItems.map(i => toNum(i?.price)).filter(Boolean);
  const activePricesRaw = activeItems.map(i => toNum(i?.price)).filter(Boolean);
  const soldFiltered = filterCompOutliers(soldPricesRaw, { anchorPrice });
  const activeFiltered = filterCompOutliers(activePricesRaw, { anchorPrice });

  const primaryFiltered = soldFiltered.validValues.length > 0 ? soldFiltered : activeFiltered;
  const sorted = [...primaryFiltered.validValues].sort((a, b) => a - b);
  const computedMedian = primaryFiltered.median;
  const computedAvg = primaryFiltered.avg;

  const soldAvg = soldFiltered.avg ?? toNum(data.sold_avg);
  const activeAvg = activeFiltered.avg ?? toNum(data.active_avg);
  const median = computedMedian ?? toNum(data.median);
  const recommended = toNum(data.recommended_list_price) ?? median ?? computedAvg ?? toNum(data.live_avg);
  const excludedOutlierCount = soldFiltered.excludedValues.length + activeFiltered.excludedValues.length;

  return {
    query: data.query || '',
    soldCount: Number(data.sold_count ?? soldItems.length ?? 0),
    activeCount: Number(data.active_count ?? activeItems.length ?? 0),
    soldAvg: soldAvg != null ? Math.round(soldAvg * 100) / 100 : null,
    activeAvg: activeAvg != null ? Math.round(activeAvg * 100) / 100 : null,
    median: median != null ? Math.round(median * 100) / 100 : null,
    recommendedPrice: recommended != null ? Math.round(recommended * 100) / 100 : null,
    minPrice: sorted.length > 0 ? sorted[0] : toNum(data.min_comp),
    maxPrice: sorted.length > 0 ? sorted[sorted.length - 1] : toNum(data.max_comp),
    excludedOutlierCount,
    ebaySearchUrl: data.ebay_search_url || null,
    sampleSold: soldItems.slice(0, 4),
    sampleActive: activeItems.slice(0, 4),
    notice: data.notice || null
  };
}
