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
        sourceLabel: `platform_listings (${displayChannel})`,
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
      sourceLabel: 'buy_it_now_price',
      isFallback: false
    };
  }

  const originalPrice = toPositiveMoney(form?.original_list_price) ?? toPositiveMoney(item?.original_list_price);
  if (originalPrice !== null) {
    return {
      price: originalPrice,
      formatted: originalPrice.toFixed(2),
      source: LISTING_PRICE_SOURCES.ORIGINAL_LIST_PRICE,
      sourceLabel: 'original_list_price',
      isFallback: true
    };
  }

  const currentPrice = toPositiveMoney(form?.current_list_price) ?? toPositiveMoney(item?.current_list_price);
  if (currentPrice !== null) {
    return {
      price: currentPrice,
      formatted: currentPrice.toFixed(2),
      source: LISTING_PRICE_SOURCES.CURRENT_LIST_PRICE,
      sourceLabel: 'current_list_price',
      isFallback: true
    };
  }

  const suggestedPrice = toPositiveMoney(form?.suggested_list_price) ?? toPositiveMoney(item?.suggested_list_price);
  if (suggestedPrice !== null) {
    return {
      price: suggestedPrice,
      formatted: suggestedPrice.toFixed(2),
      source: LISTING_PRICE_SOURCES.SUGGESTED_LIST_PRICE,
      sourceLabel: 'suggested_list_price',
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

/**
 * Computes one canonical suggested price with a plain-language basis label.
 * Precedence: Market comps recommendation -> Cost-plus target margin -> Stored suggested price.
 *
 * @param {{
 *   compsRecommended?: number|string|null,
 *   targetAskingPrice?: number|string|null,
 *   storedSuggestedPrice?: number|string|null,
 *   soldCount?: number,
 *   targetMarginPct?: number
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
  targetMarginPct = 15
} = {}) {
  const compsVal = toPositiveMoney(compsRecommended);
  if (compsVal !== null) {
    return {
      price: compsVal,
      source: 'comps',
      basis: soldCount > 0
        ? `Based on ${soldCount} sold comp${soldCount === 1 ? '' : 's'}`
        : 'Based on market comps recommendation'
    };
  }

  const costPlusVal = toPositiveMoney(targetAskingPrice);
  if (costPlusVal !== null) {
    const pctLabel = Number.isFinite(Number(targetMarginPct)) ? Math.round(Number(targetMarginPct)) : 15;
    return {
      price: costPlusVal,
      source: 'cost_plus',
      basis: `Cost-plus model (${pctLabel}% target net margin)`
    };
  }

  const storedVal = toPositiveMoney(storedSuggestedPrice);
  if (storedVal !== null) {
    return {
      price: storedVal,
      source: 'stored',
      basis: 'Stored suggested_list_price'
    };
  }

  return {
    price: 0,
    source: 'none',
    basis: 'Add comps or landed cost basis to calculate a suggestion'
  };
}
