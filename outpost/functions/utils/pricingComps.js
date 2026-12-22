/**
 * pricingComps.js - Pure pricing comp parsing, filtering, stats, and floor-safe guidance.
 * Zero Node-only imports, zero eBay subrequests, zero scraping.
 * Shared between Cloudflare Workers and React UI.
 */

import { computeFeeBreakdown } from '../../src/utils/feeEngine.js';
import { resolveItemEffectiveFloor } from './syncModel.js';
import { round2 } from './auction.js';
import {
  COMP_EXCLUDED_KEYWORDS,
  COMP_ABOVE_MARKET_PCT,
  COMP_BELOW_MARKET_PCT,
  COMP_MIN_DOLLAR_DELTA,
  COMP_AGING_DAYS,
  COMP_STALE_DAYS,
  COMP_SOLD_WINDOW_DAYS,
  COMP_MIN_SOLD_BENCHMARK_COUNT,
  COMP_MIN_ACTIVE_BENCHMARK_COUNT,
  COMP_MIN_RELEVANCE_OVERLAP
} from './constants.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export function buildTerapeakSoldUrl(query) {
  const q = String(query || '').trim();
  if (!q) return 'https://www.ebay.com/sh/research?marketplace=EBAY-US&tabName=SOLD';
  return `https://www.ebay.com/sh/research?marketplace=EBAY-US&keywords=${encodeURIComponent(q)}&dayRange=90&tabName=SOLD`;
}

export function buildEbaySoldSearchUrl(query) {
  const q = String(query || '').trim();
  if (!q) return 'https://www.ebay.com/sch/i.html?LH_Sold=1&LH_Complete=1&_sop=13';
  return `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(q)}&LH_Sold=1&LH_Complete=1&_sop=13`;
}

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length > 2);
}

export function computeTitleRelevance(compTitle, query) {
  const qTokens = Array.from(new Set(tokenize(query)));
  if (qTokens.length === 0) return 1;
  const titleSet = new Set(tokenize(compTitle));
  let matched = 0;
  for (const t of qTokens) {
    if (titleSet.has(t)) matched += 1;
  }
  return matched / qTokens.length;
}

export function computePercentile(sortedValues, p) {
  if (!Array.isArray(sortedValues) || sortedValues.length === 0) return null;
  if (sortedValues.length === 1) return round2(sortedValues[0]);
  const pos = (sortedValues.length - 1) * p;
  const lower = Math.floor(pos);
  const upper = Math.ceil(pos);
  if (lower === upper) return round2(sortedValues[lower]);
  const frac = pos - lower;
  return round2(sortedValues[lower] + (sortedValues[upper] - sortedValues[lower]) * frac);
}

export function computeCompStats(values) {
  const nums = (values || [])
    .map(v => Number(v))
    .filter(v => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);

  if (nums.length === 0) {
    return {
      min_landed: null,
      p25_landed: null,
      median_landed: null,
      p75_landed: null,
      max_landed: null
    };
  }

  return {
    min_landed: round2(nums[0]),
    p25_landed: computePercentile(nums, 0.25),
    median_landed: computePercentile(nums, 0.5),
    p75_landed: computePercentile(nums, 0.75),
    max_landed: round2(nums[nums.length - 1])
  };
}

export function computeConfidence(validCount) {
  const n = Number(validCount) || 0;
  if (n >= 10) return 'high';
  if (n >= 5) return 'medium';
  if (n >= 1) return 'low';
  return 'none';
}

export function computeFreshness(fetchedAtIso, nowMs = Date.now()) {
  if (!fetchedAtIso) return 'none';
  const raw = String(fetchedAtIso).trim();
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;
  const parsedMs = Date.parse(normalized);
  if (!Number.isFinite(parsedMs)) return 'none';
  const ageDays = Math.max(0, (nowMs - parsedMs) / DAY_MS);
  if (ageDays <= COMP_AGING_DAYS) return 'fresh';
  if (ageDays <= COMP_STALE_DAYS) return 'aging';
  return 'stale';
}

function extractLegacyId(item) {
  if (item?.legacyItemId) return String(item.legacyItemId).trim();
  const rawId = String(item?.itemId || '').trim();
  // REST itemId format: v1|123456789012|0
  const m = rawId.match(/^v\d+\|(\d+)\|\d+$/);
  if (m) return m[1];
  return rawId || null;
}

function extractShippingCost(item) {
  const opts = Array.isArray(item?.shippingOptions) ? item.shippingOptions : [];
  if (opts.length === 0) return { shippingFee: 0, shippingUnknown: true };
  const costObj = opts[0]?.shippingCost;
  if (!costObj || costObj.value === undefined || costObj.value === null || costObj.value === '') {
    // shippingCostType === 'FIXED' without value means free shipping; otherwise unknown
    if (String(opts[0]?.shippingCostType || '').toUpperCase() === 'FREE') {
      return { shippingFee: 0, shippingUnknown: false };
    }
    return { shippingFee: 0, shippingUnknown: true };
  }
  const val = Number(costObj.value);
  if (!Number.isFinite(val) || val < 0) return { shippingFee: 0, shippingUnknown: true };
  return { shippingFee: round2(val), shippingUnknown: false };
}

function findExcludedKeyword(title) {
  const lower = ` ${String(title || '').toLowerCase()} `;
  for (const kw of COMP_EXCLUDED_KEYWORDS) {
    if (kw === 'rp ') {
      if (/\brp\b/i.test(lower)) return 'rp';
      continue;
    }
    if (lower.includes(kw)) return kw.trim();
  }
  return null;
}

/**
 * Parses Browse API item_summary/search results into normalized comp rows with
 * deterministic exclusion flags and IQR outlier filtering.
 */
export function parseBrowseSummaryItems(rawItems, options = {}) {
  const list = Array.isArray(rawItems) ? rawItems : [];
  const query = String(options.query || '').trim();
  const ownUsername = String(options.ownUsername || '').trim().toLowerCase();
  const ownListingId = String(options.ownListingId || '').trim();
  const upstreamTotal = Number(options.upstreamTotal ?? list.length) || 0;

  let excludedOwnCount = 0;
  let shippingUnknownCount = 0;

  const entries = list.map((raw) => {
    const ebayItemId = extractLegacyId(raw);
    const title = String(raw?.title || '').trim();
    const listPrice = Number(raw?.price?.value ?? NaN);
    const currency = String(raw?.price?.currency || '').trim().toUpperCase();
    const { shippingFee, shippingUnknown } = extractShippingCost(raw);
    if (shippingUnknown) shippingUnknownCount += 1;

    const landedCost = Number.isFinite(listPrice) && listPrice > 0
      ? round2(listPrice + shippingFee)
      : null;

    const sellerUsername = String(raw?.seller?.username || '').trim();
    const conditionId = raw?.conditionId != null ? String(raw.conditionId).trim() : null;
    const conditionLabel = raw?.condition != null ? String(raw.condition).trim() : null;
    const compUrl = raw?.itemWebUrl || (ebayItemId ? `https://www.ebay.com/itm/${ebayItemId}` : null);
    const imageUrl = raw?.image?.imageUrl || raw?.thumbnailImages?.[0]?.imageUrl || null;

    let exclusionReason = null;
    if (
      (ownUsername && sellerUsername && sellerUsername.toLowerCase() === ownUsername) ||
      (ownListingId && ebayItemId && ebayItemId === ownListingId)
    ) {
      exclusionReason = 'own_listing';
      excludedOwnCount += 1;
    } else if (conditionId === '7000') {
      exclusionReason = 'for_parts';
    } else if (!Number.isFinite(listPrice) || listPrice <= 0 || currency !== 'USD') {
      exclusionReason = 'invalid_price';
    } else if (findExcludedKeyword(title)) {
      exclusionReason = 'excluded_keyword';
    } else if (query && computeTitleRelevance(title, query) < COMP_MIN_RELEVANCE_OVERLAP) {
      exclusionReason = 'low_relevance';
    }

    return {
      source: 'ebay_browse',
      comp_title: title || null,
      list_price: Number.isFinite(listPrice) ? round2(listPrice) : null,
      shipping_fee: shippingFee,
      landed_cost: landedCost,
      condition_id: conditionId,
      condition_label: conditionLabel,
      ebay_item_id: ebayItemId,
      comp_url: compUrl,
      image_url: imageUrl,
      seller_username: sellerUsername || null,
      shipping_unknown: shippingUnknown,
      is_valid: exclusionReason ? 0 : 1,
      exclusion_reason: exclusionReason,
      notes: exclusionReason ? `excluded:${exclusionReason}` : null
    };
  });

  // IQR outlier post-pass on currently valid comps (requires >= 5 valid rows)
  const preValid = entries.filter(e => e.is_valid === 1 && e.landed_cost > 0);
  if (preValid.length >= 5) {
    const sortedLanded = preValid.map(e => e.landed_cost).sort((a, b) => a - b);
    const q1 = computePercentile(sortedLanded, 0.25);
    const q3 = computePercentile(sortedLanded, 0.75);
    const iqr = q3 - q1;
    const lowFence = q1 - 1.5 * iqr;
    const highFence = q3 + 1.5 * iqr;
    for (const e of preValid) {
      if (e.landed_cost < lowFence || e.landed_cost > highFence) {
        e.is_valid = 0;
        e.exclusion_reason = 'outlier';
        e.notes = 'excluded:outlier';
      }
    }
  }

  const finalValidLanded = entries
    .filter(e => e.is_valid === 1 && e.landed_cost > 0)
    .map(e => e.landed_cost);
  const priceStats = computeCompStats(finalValidLanded);

  return {
    entries,
    stats: {
      upstream_total: upstreamTotal,
      entries_count: entries.length,
      valid_count: finalValidLanded.length,
      excluded_own_count: excludedOwnCount,
      shipping_unknown_count: shippingUnknownCount,
      ...priceStats
    }
  };
}

/**
 * Evaluates market position and floor-safe reprice guidance from cached D1 data.
 * Zero eBay subrequests. Never fabricates benchmarks.
 */
export function evaluatePricingGuidance({
  item = {},
  activeSnapshot = null,
  soldComps = [],
  nowMs = Date.now()
}) {
  const cutoffMs = nowMs - COMP_SOLD_WINDOW_DAYS * DAY_MS;
  const recentSold = (soldComps || []).filter((c) => {
    if (!c || c.source !== 'ebay_sold' || Number(c.is_valid) !== 1) return false;
    const landed = Number(c.landed_cost);
    if (!Number.isFinite(landed) || landed <= 0) return false;
    const tsRaw = String(c.observed_at || c.created_at || '').trim();
    if (!tsRaw) return false;
    const norm = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(tsRaw) ? `${tsRaw.replace(' ', 'T')}Z` : tsRaw;
    const ms = Date.parse(norm);
    return Number.isFinite(ms) && ms >= cutoffMs;
  });

  let benchmark = null;
  let benchmarkSource = 'none';
  let benchmarkLabel = 'Not enough comps';
  let validCount = 0;
  let fetchedAt = activeSnapshot?.fetched_at || null;
  let p25 = activeSnapshot?.p25_landed ?? null;
  let p75 = activeSnapshot?.p75_landed ?? null;
  let minLanded = activeSnapshot?.min_landed ?? null;
  let maxLanded = activeSnapshot?.max_landed ?? null;

  if (recentSold.length >= COMP_MIN_SOLD_BENCHMARK_COUNT) {
    const soldStats = computeCompStats(recentSold.map(c => Number(c.landed_cost)));
    benchmark = soldStats.median_landed;
    benchmarkSource = recentSold.some(c => c.snapshot_id) ? 'sold_insights' : 'sold_logged';
    benchmarkLabel = benchmarkSource === 'sold_insights' ? 'Sold (Marketplace Insights)' : 'Sold (logged)';
    validCount = recentSold.length;
    p25 = soldStats.p25_landed;
    p75 = soldStats.p75_landed;
    minLanded = soldStats.min_landed;
    maxLanded = soldStats.max_landed;
    const latestSoldTs = recentSold
      .map(c => c.observed_at || c.created_at)
      .filter(Boolean)
      .sort()
      .pop();
    if (latestSoldTs) fetchedAt = latestSoldTs;
  } else if (
    activeSnapshot &&
    activeSnapshot.status === 'success' &&
    Number(activeSnapshot.valid_count) >= COMP_MIN_ACTIVE_BENCHMARK_COUNT &&
    Number(activeSnapshot.median_landed) > 0
  ) {
    benchmark = round2(Number(activeSnapshot.median_landed));
    benchmarkSource = 'active_browse';
    benchmarkLabel = 'Active listings (Browse API)';
    validCount = Number(activeSnapshot.valid_count);
  } else if (activeSnapshot && activeSnapshot.status === 'success') {
    validCount = Number(activeSnapshot.valid_count || 0);
  }

  const confidence = computeConfidence(validCount);
  const freshness = computeFreshness(fetchedAt, nowMs);

  const itemPrice = Number(item?.current_list_price || 0);
  const buyerShipping = Math.max(0, Number(item?.buyer_shipping_cost || 0));
  const itemLanded = itemPrice > 0 ? round2(itemPrice + buyerShipping) : 0;
  const floor = resolveItemEffectiveFloor(item);
  const repriceLocked = Boolean(Number(item?.reprice_locked || 0));

  let position = 'insufficient_data';
  let deltaDollars = null;
  let deltaPct = null;

  if (benchmark != null && benchmark > 0 && itemPrice > 0) {
    deltaDollars = round2(itemLanded - benchmark);
    deltaPct = round2(((itemLanded - benchmark) / benchmark) * 100);
    if (itemLanded > benchmark * (1 + COMP_ABOVE_MARKET_PCT) && deltaDollars >= COMP_MIN_DOLLAR_DELTA) {
      position = 'above_market';
    } else if (
      itemLanded < benchmark * (1 - COMP_BELOW_MARKET_PCT) &&
      Math.abs(deltaDollars) >= COMP_MIN_DOLLAR_DELTA &&
      (floor == null || itemPrice >= floor)
    ) {
      position = 'below_market';
    } else {
      position = 'competitive';
    }
  }

  let suggestedPrice = null;
  let floorLimited = false;
  let floorLimitedMessage = null;
  if (benchmark != null && benchmark > 0) {
    const rawSuggested = round2(benchmark - buyerShipping);
    if (floor != null && floor > 0 && rawSuggested < floor) {
      suggestedPrice = round2(floor);
      floorLimited = true;
      floorLimitedMessage = 'Market median is below your floor. No change below floor is recommended; consider holding, accepting offers at or above floor, or another channel.';
    } else {
      suggestedPrice = Math.max(0.01, rawSuggested);
    }
  }

  const econNow = itemPrice > 0
    ? computeFeeBreakdown({ ...item, sellPrice: itemPrice, buyer_shipping_cost: buyerShipping })
    : null;
  const econSuggested = suggestedPrice != null && suggestedPrice > 0
    ? computeFeeBreakdown({ ...item, sellPrice: suggestedPrice, buyer_shipping_cost: buyerShipping })
    : null;

  const canReprice = Boolean(
    !repriceLocked &&
    item?.status === 'Listed' &&
    suggestedPrice != null &&
    itemPrice > 0 &&
    Math.abs(suggestedPrice - itemPrice) >= 0.01
  );

  return {
    benchmark,
    benchmark_source: benchmarkSource,
    benchmark_label: benchmarkLabel,
    valid_count: validCount,
    sold_count: recentSold.length,
    active_valid_count: Number(activeSnapshot?.valid_count || 0),
    confidence,
    freshness,
    fetched_at: fetchedAt,
    min_landed: minLanded,
    p25_landed: p25,
    median_landed: benchmark,
    p75_landed: p75,
    max_landed: maxLanded,
    item_price: itemPrice > 0 ? round2(itemPrice) : null,
    buyer_shipping_cost: buyerShipping,
    item_landed: itemPrice > 0 ? itemLanded : null,
    floor_price: floor,
    position,
    delta_dollars: deltaDollars,
    delta_pct: deltaPct,
    suggested_price: suggestedPrice,
    floor_limited: floorLimited,
    floor_limited_message: floorLimitedMessage,
    net_profit_now: econNow ? econNow.netProfit : null,
    margin_pct_now: econNow ? econNow.marginPct : null,
    margin_health_now: econNow ? econNow.marginHealth : null,
    net_profit_at_suggested: econSuggested ? econSuggested.netProfit : null,
    margin_pct_at_suggested: econSuggested ? econSuggested.marginPct : null,
    margin_health_at_suggested: econSuggested ? econSuggested.marginHealth : null,
    reprice_locked: repriceLocked,
    can_reprice: canReprice,
    snapshot_id: activeSnapshot?.id || null
  };
}

/**
 * Adapts a native Browse snapshot + entries + optional sold comps into the
 * legacy response shape consumed by EditItemModal, PricingCard, and LiveCompsMarginDrawer.
 */
export function adaptSnapshotToLegacyCompsResponse({
  query = '',
  snapshot = null,
  entries = [],
  soldComps = [],
  guidance = null,
  subrequestCount = 0,
  subrequestCeiling = 4,
  cached = false
}) {
  const validActive = (entries || [])
    .filter(e => e.source === 'ebay_browse' && Number(e.is_valid) === 1 && Number(e.landed_cost) > 0)
    .sort((a, b) => Number(a.landed_cost) - Number(b.landed_cost))
    .map(e => ({
      type: 'active',
      title: e.comp_title,
      price: round2(Number(e.list_price || e.landed_cost)),
      shipping_fee: round2(Number(e.shipping_fee || 0)),
      landed_cost: round2(Number(e.landed_cost)),
      price_formatted: `$${round2(Number(e.landed_cost)).toFixed(2)}`,
      condition: e.condition_label || 'Active Listing',
      ebay_item_id: e.ebay_item_id || null,
      sold_date: null,
      image_url: e.image_url || null,
      item_url: e.comp_url || null
    }));

  const validSold = (soldComps || [])
    .filter(e => e.source === 'ebay_sold' && Number(e.is_valid) === 1 && Number(e.landed_cost) > 0)
    .sort((a, b) => Number(a.landed_cost) - Number(b.landed_cost))
    .map(e => ({
      type: 'sold',
      title: e.comp_title,
      price: round2(Number(e.list_price || e.landed_cost)),
      shipping_fee: round2(Number(e.shipping_fee || 0)),
      landed_cost: round2(Number(e.landed_cost)),
      price_formatted: `$${round2(Number(e.landed_cost)).toFixed(2)}`,
      condition: e.condition_label || 'Sold',
      ebay_item_id: e.ebay_item_id || null,
      sold_date: e.observed_at || null,
      image_url: e.image_url || null,
      item_url: e.comp_url || null
    }));

  const soldMid = validSold.length > 0 ? validSold[Math.floor(validSold.length / 2)] : null;
  const activeMid = validActive.length > 0 ? validActive[Math.floor(validActive.length / 2)] : null;

  const soldAvg = validSold.length > 0
    ? round2(validSold.reduce((s, r) => s + r.landed_cost, 0) / validSold.length)
    : null;
  const activeAvg = validActive.length > 0
    ? round2(validActive.reduce((s, r) => s + r.landed_cost, 0) / validActive.length)
    : null;

  const median = guidance?.benchmark ?? (soldMid?.landed_cost ?? activeMid?.landed_cost ?? null);

  return {
    success: true,
    query,
    count: validSold.length + validActive.length,
    sold_count: validSold.length,
    active_count: validActive.length,
    source: snapshot?.source || 'ebay_browse',
    cached,
    comp_1: validSold[0]?.landed_cost ?? null,
    comp_2: soldMid?.landed_cost ?? null,
    comp_3: validSold[validSold.length - 1]?.landed_cost ?? null,
    comp_1_item: validSold[0] || null,
    comp_2_item: soldMid || null,
    comp_3_item: validSold[validSold.length - 1] || null,
    active_comp_1: validActive[0]?.landed_cost ?? null,
    active_comp_2: activeMid?.landed_cost ?? null,
    active_comp_3: validActive[validActive.length - 1]?.landed_cost ?? null,
    active_comp_1_item: validActive[0] || null,
    active_comp_2_item: activeMid || null,
    active_comp_3_item: validActive[validActive.length - 1] || null,
    sold_comps: validSold,
    active_comps: validActive,
    items: [...validSold, ...validActive],
    live_avg: soldAvg ?? activeAvg,
    sold_avg: soldAvg,
    active_avg: activeAvg,
    median,
    recommended_list_price: guidance?.suggested_price ?? median,
    min_comp: validSold[0]?.landed_cost ?? validActive[0]?.landed_cost ?? null,
    max_comp: validSold[validSold.length - 1]?.landed_cost ?? validActive[validActive.length - 1]?.landed_cost ?? null,
    ebay_search_url: buildEbaySoldSearchUrl(query),
    terapeak_url: buildTerapeakSoldUrl(query),
    snapshot,
    entries,
    guidance,
    subrequest_count: subrequestCount,
    subrequest_ceiling: subrequestCeiling
  };
}
