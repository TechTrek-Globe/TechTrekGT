/**
 * listingPrice.js - Pure helpers for channel listing price fallback,
 * source labeling, and single suggested-price resolution.
 * Pure ESM (zero React/DOM/Node imports).
 */

import { round2 } from '../../functions/utils/auction.js';

export const LISTING_PRICE_SOURCES = Object.freeze({
  PLATFORM_LISTING: 'platform_listing',
  BUY_IT_NOW_PRICE: 'buy_it_now_price',
  ORIGINAL_LIST_PRICE: 'original_list_price',
  CURRENT_LIST_PRICE: 'current_list_price',
  SUGGESTED_LIST_PRICE: 'suggested_list_price',
  NONE: 'none'
});

function toPositiveMoney(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  return round2(num);
}

/**
 * Resolves the active channel listing price with explicit source labeling.
 * Guarantees Listed items never render a blank price when platform_listings
 * is empty and buy_it_now_price / original_list_price are null by falling back
 * to current_list_price.
 *
 * @param {{
 *   item?: object|null,
 *   form?: object|null,
 *   platformListings?: Array<object>,
 *   platform?: string
 * }} params
 * @returns {{
 *   price: number|null,
 *   formatted: string,
 *   source: string,
 *   sourceLabel: string,
 *   isFallback: boolean
 * }}
 */
export function resolveListingPriceWithSource({
  item = null,
  form = null,
  platformListings = [],
  platform = 'eBay'
} = {}) {
  const targetPlatform = String(platform || item?.platform || form?.platform || 'eBay').trim().toLowerCase();
  const rows = Array.isArray(platformListings) ? platformListings : [];

  const matchedRow = rows.find((row) => {
    const name = String(row?.platform_name || row?.channel || '').trim().toLowerCase();
    return name && name === targetPlatform;
  });

  if (matchedRow) {
    const channelPrice = toPositiveMoney(
      matchedRow.price ?? matchedRow.list_price ?? matchedRow.channel_price
    );
    if (channelPrice !== null) {
      const displayChannel = matchedRow.platform_name || matchedRow.channel || platform || 'eBay';
      return {
        price: channelPrice,
        formatted: channelPrice.toFixed(2),
        source: LISTING_PRICE_SOURCES.PLATFORM_LISTING,
        sourceLabel: `Platform listing (${displayChannel})`,
        isFallback: false
      };
    }
  }

  const binPrice = toPositiveMoney(form?.buy_it_now_price) ?? toPositiveMoney(item?.buy_it_now_price);
  if (binPrice !== null) {
    return {
      price: binPrice,
      formatted: binPrice.toFixed(2),
      source: LISTING_PRICE_SOURCES.BUY_IT_NOW_PRICE,
      sourceLabel: 'Buy It Now price',
      isFallback: false
    };
  }

  const originalPrice = toPositiveMoney(form?.original_list_price) ?? toPositiveMoney(item?.original_list_price);
  if (originalPrice !== null) {
    return {
      price: originalPrice,
      formatted: originalPrice.toFixed(2),
      source: LISTING_PRICE_SOURCES.ORIGINAL_LIST_PRICE,
      sourceLabel: 'Original listing price',
      isFallback: true
    };
  }

  const currentPrice = toPositiveMoney(form?.current_list_price) ?? toPositiveMoney(item?.current_list_price);
  if (currentPrice !== null) {
    return {
      price: currentPrice,
      formatted: currentPrice.toFixed(2),
      source: LISTING_PRICE_SOURCES.CURRENT_LIST_PRICE,
      sourceLabel: 'Current listing price',
      isFallback: true
    };
  }

  const suggestedPrice = toPositiveMoney(form?.suggested_list_price) ?? toPositiveMoney(item?.suggested_list_price);
  if (suggestedPrice !== null) {
    return {
      price: suggestedPrice,
      formatted: suggestedPrice.toFixed(2),
      source: LISTING_PRICE_SOURCES.SUGGESTED_LIST_PRICE,
      sourceLabel: 'Suggested list price',
      isFallback: true
    };
  }

  return {
    price: null,
    formatted: '',
    source: LISTING_PRICE_SOURCES.NONE,
    sourceLabel: 'No price set',
    isFallback: true
  };
}

function toCompTotal(value, fallback = 0) {
  if (Array.isArray(value)) return value.length;
  if (value !== null && value !== undefined && value !== '') {
    const num = Number(value);
    if (Number.isFinite(num) && num >= 0) return Math.floor(num);
  }
  return fallback;
}

function pluralizeCompCount(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function toPositiveOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function buildCompsBasis({ price, activeCount, soldCount, landedMedian }) {
  const parts = [];
  if (activeCount > 0 && soldCount > 0) {
    parts.push(`based on ${pluralizeCompCount(activeCount, 'active comp')} and ${pluralizeCompCount(soldCount, 'sold comp')}`);
  } else if (activeCount > 0) {
    parts.push(`based on ${pluralizeCompCount(activeCount, 'active comp')}`);
  } else if (soldCount > 0) {
    parts.push(`based on ${pluralizeCompCount(soldCount, 'sold comp')}`);
  } else {
    parts.push('based on market comps recommendation');
  }
  if (landedMedian != null && Number.isFinite(Number(landedMedian)) && Number(landedMedian) > 0) {
    parts.push(`landed median $${Number(landedMedian).toFixed(2)}`);
  }
  if (soldCount === 0) {
    parts.push('no sold comps');
  } else if (activeCount === 0) {
    parts.push('no active comps');
  }
  return `Suggested $${Number(price).toFixed(2)}, ${parts.join(', ')}`;
}

/**
 * Extracts normalized fetched comp counts, landed median, and market range
 * from compsDraft / snapshotData, falling back to manual comp slots only when
 * fetched comp lists are absent.
 */
export function extractMarketPriceContext({
  compsDraft = null,
  snapshotData = null,
  soldSlots = [],
  activeSlots = []
} = {}) {
  const g = snapshotData?.guidance || null;
  const latestSnap = snapshotData?.latest_successful_snapshot || snapshotData?.latest_snapshot || null;
  const fetchedActiveArr = Array.isArray(snapshotData?.entries) && snapshotData.entries.length > 0
    ? snapshotData.entries
    : (Array.isArray(compsDraft?.active_comps) ? compsDraft.active_comps : null);
  const fetchedSoldArr = Array.isArray(snapshotData?.sold_comps) && snapshotData.sold_comps.length > 0
    ? snapshotData.sold_comps
    : (Array.isArray(compsDraft?.sold_comps) ? compsDraft.sold_comps : null);

  const activeCount = fetchedActiveArr !== null
    ? fetchedActiveArr.length
    : (toCompTotal(compsDraft?.active_count, null) ?? toCompTotal(g?.valid_count, null) ?? toCompTotal(latestSnap?.valid_count, null) ?? toCompTotal(activeSlots));
  const soldCount = fetchedSoldArr !== null
    ? fetchedSoldArr.length
    : (toCompTotal(compsDraft?.sold_count, null) ?? toCompTotal(g?.sold_count, null) ?? toCompTotal(soldSlots));

  const landedMedian =
    toPositiveOrNull(g?.median_landed) ??
    toPositiveOrNull(g?.landed_median) ??
    toPositiveOrNull(g?.benchmark) ??
    toPositiveOrNull(latestSnap?.median_landed) ??
    toPositiveOrNull(compsDraft?.landed_median) ??
    toPositiveOrNull(compsDraft?.median_landed) ??
    null;

  const p25Landed = toPositiveOrNull(g?.p25_landed) ?? toPositiveOrNull(latestSnap?.p25_landed);
  const p75Landed = toPositiveOrNull(g?.p75_landed) ?? toPositiveOrNull(latestSnap?.p75_landed);
  const minLanded = toPositiveOrNull(g?.min_landed) ?? toPositiveOrNull(latestSnap?.min_landed);
  const maxLanded = toPositiveOrNull(g?.max_landed) ?? toPositiveOrNull(latestSnap?.max_landed);
  const minComp = toPositiveOrNull(compsDraft?.min_comp);
  const maxComp = toPositiveOrNull(compsDraft?.max_comp);

  const marketRange = (p25Landed != null && p75Landed != null)
    ? { min: p25Landed, max: p75Landed, basis: 'landed' }
    : (minLanded != null && maxLanded != null)
      ? { min: minLanded, max: maxLanded, basis: 'landed' }
      : (minComp != null && maxComp != null)
        ? { min: minComp, max: maxComp, basis: soldCount > 0 ? 'landed' : 'price-only' }
        : null;

  // Live snapshot guidance takes precedence over stale compsDraft.recommended_list_price
  // so every price surface renders the exact same single Suggested price.
  const compsRecommended =
    toPositiveOrNull(g?.suggested_price) ??
    toPositiveOrNull(compsDraft?.recommended_list_price) ??
    null;

  return {
    activeCount,
    soldCount,
    landedMedian,
    marketRange,
    compsRecommended
  };
}

/**
 * Computes one canonical suggested price with a plain-language basis label.
 * Precedence: Market comps recommendation -> Cost-plus target margin -> Stored suggested price.
 *
 * The basis is plain language and is rendered next to the Suggested price on
 * every surface. Comp counts (active and sold) and the landed median are part
 * of the basis so price-only and landed figures are never mixed.
 *
 * @param {{
 *   compsRecommended?: number|string|null,
 *   targetAskingPrice?: number|string|null,
 *   storedSuggestedPrice?: number|string|null,
 *   soldCount?: number,
 *   targetMarginPct?: number,
 *   soldComps?: Array<number>|number|null,
 *   activeComps?: Array<number>|number|null,
 *   activeCount?: number|null,
 *   landedMedian?: number|null
 * }} params
 * @returns {{
 *   price: number,
 *   source: 'comps'|'cost_plus'|'stored'|'none',
 *   basis: string
 * }}
 */
export function resolveSingleSuggestedPrice({
  compsRecommended = null,
  targetAskingPrice = null,
  storedSuggestedPrice = null,
  soldCount = 0,
  targetMarginPct = 15,
  soldComps = null,
  activeComps = null,
  activeCount = null,
  landedMedian = null
} = {}) {
  const compsVal = toPositiveMoney(compsRecommended);
  if (compsVal !== null) {
    const soldTotal = toCompTotal(soldComps, toCompTotal(soldCount));
    const activeTotal = toCompTotal(activeComps, toCompTotal(activeCount));
    return {
      price: compsVal,
      source: 'comps',
      basis: buildCompsBasis({ price: compsVal, activeCount: activeTotal, soldCount: soldTotal, landedMedian })
    };
  }

  const costPlusVal = toPositiveMoney(targetAskingPrice);
  if (costPlusVal !== null) {
    const pctLabel = Number.isFinite(Number(targetMarginPct)) ? Math.round(Number(targetMarginPct)) : 15;
    return {
      price: costPlusVal,
      source: 'cost_plus',
      basis: `Suggested $${costPlusVal.toFixed(2)}, based on Cost-plus target (${pctLabel}% target net margin)`
    };
  }

  const storedVal = toPositiveMoney(storedSuggestedPrice);
  if (storedVal !== null) {
    return {
      price: storedVal,
      source: 'stored',
      basis: `Suggested $${storedVal.toFixed(2)}, based on stored suggested list price`
    };
  }

  return {
    price: 0,
    source: 'none',
    basis: 'Add comps or landed cost basis to calculate a suggestion'
  };
}
