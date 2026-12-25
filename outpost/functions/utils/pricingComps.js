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

/**
 * Rejects extreme outlier comps across all sample sizes (including n = 1..4 when
 * an anchorPrice is supplied) so listings like $8,585.85 or $3,554.83 vs a $79.99
 * list price cannot skew Avg/Median/Target.
 */
export function filterCompOutliers(values, options = {}) {
  const anchorRaw = Number(options?.anchorPrice);
  const anchorPrice = Number.isFinite(anchorRaw) && anchorRaw > 0 ? anchorRaw : null;

  const indexed = (Array.isArray(values) ? values : [])
    .map((v, idx) => ({ idx, val: Number(v) }))
    .filter(entry => Number.isFinite(entry.val) && entry.val > 0);

  if (indexed.length === 0) {
    return {
      validValues: [],
      excludedValues: [],
      validIndices: [],
      excludedIndices: [],
      avg: null,
      median: null
    };
  }

  const anchorExcludedSet = new Set();
  if (anchorPrice !== null) {
    const upperAnchorCap = anchorPrice * 5;
    for (const entry of indexed) {
      if (entry.val > upperAnchorCap) {
        anchorExcludedSet.add(entry.idx);
      }
    }
  }

  const withinAnchor = indexed.filter(e => !anchorExcludedSet.has(e.idx));
  const statExcludedSet = new Set();

  if (withinAnchor.length >= 2) {
    const sortedVals = withinAnchor.map(e => e.val).sort((a, b) => a - b);
    const fullMedian = computePercentile(sortedVals, 0.5);
    const minVal = sortedVals[0];
    const maxVal = sortedVals[sortedVals.length - 1];

    if (withinAnchor.length >= 5) {
      const q1 = computePercentile(sortedVals, 0.25);
      const q3 = computePercentile(sortedVals, 0.75);
      const iqr = q3 - q1;
      const lowFence = q1 - 1.5 * iqr;
      const highFence = q3 + 1.5 * iqr;
      for (const entry of withinAnchor) {
        const outsideIqr = entry.val < lowFence || entry.val > highFence;
        const outsideRatio = fullMedian > 0 && (entry.val > fullMedian * 5 || entry.val < fullMedian * 0.15);
        if (outsideIqr || outsideRatio) {
          statExcludedSet.add(entry.idx);
        }
      }
    } else if (withinAnchor.length === 3 || withinAnchor.length === 4) {
      // Use leave-one-out median: only flag values that are far above (>4x) or
      // far below (<0.2x when remaining spread is tight, never dropping the lower
      // anchor of a [25, 71.99, 8585.85] set because 8585.85 inflates the other median).
      for (const entry of withinAnchor) {
        const others = withinAnchor
          .filter(o => o.idx !== entry.idx)
          .map(o => o.val)
          .sort((a, b) => a - b);
        const otherMed = computePercentile(others, 0.5);
        if (otherMed > 0 && entry.val > otherMed * 4) {
          statExcludedSet.add(entry.idx);
        }
      }
      const remaining = withinAnchor.filter(e => !statExcludedSet.has(e.idx));
      if (remaining.length >= 3) {
        const remSorted = remaining.map(e => e.val).sort((a, b) => a - b);
        const remMed = computePercentile(remSorted, 0.5);
        for (const entry of remaining) {
          if (remMed > 0 && entry.val < remMed * 0.2) {
            statExcludedSet.add(entry.idx);
          }
        }
      }
    } else if (withinAnchor.length === 2) {
      if (minVal > 0 && (maxVal / minVal >= 10)) {
        const highEntry = withinAnchor[0].val >= withinAnchor[1].val ? withinAnchor[0] : withinAnchor[1];
        statExcludedSet.add(highEntry.idx);
      }
    }

    // Safety for relative statistical outliers only: never wipe out all within-anchor comps.
    // Anchor-mismatched comps (>5x anchorPrice) stay excluded.
    if (statExcludedSet.size >= withinAnchor.length) {
      let best = withinAnchor[0];
      let bestDist = Math.abs(withinAnchor[0].val - fullMedian);
      for (const entry of withinAnchor) {
        const d = Math.abs(entry.val - fullMedian);
        if (d < bestDist) {
          best = entry;
          bestDist = d;
        }
      }
      statExcludedSet.delete(best.idx);
    }
  }

  const excludedSet = new Set([...anchorExcludedSet, ...statExcludedSet]);
  const validEntries = indexed.filter(e => !excludedSet.has(e.idx));
  const excludedEntries = indexed.filter(e => excludedSet.has(e.idx));
  const validValues = validEntries.map(e => e.val);
  const sortedValid = [...validValues].sort((a, b) => a - b);
  const avg = validValues.length > 0
    ? round2(validValues.reduce((s, v) => s + v, 0) / validValues.length)
    : null;
  const median = sortedValid.length > 0 ? computePercentile(sortedValid, 0.5) : null;

  return {
    validValues,
    excludedValues: excludedEntries.map(e => e.val),
    validIndices: validEntries.map(e => e.idx),
    excludedIndices: excludedEntries.map(e => e.idx),
    avg,
    median
  };
}

/**
 * Evaluates whether applying a target/suggested list price violates the item floor,
 * produces negative net profit / margin, or is an extreme upward outlier relative
 * to current_list_price (>3x) or filtered soldAvg/median (>2.5x).
 * Shared between Worker API and React UI.
 */
export function evaluateApplyPriceGuard({ targetPrice, item = {}, minSellPrice = null, soldAvg = null, median = null } = {}) {
  const price = Number(targetPrice);
  const validPrice = Number.isFinite(price) && price > 0;
  const breakdown = validPrice ? computeFeeBreakdown({ ...(item || {}), sellPrice: price }) : null;
  const explicitFloor = resolveItemEffectiveFloor(item) || 0;
  const paramFloor = Number(minSellPrice);
  const safeParamFloor = Number.isFinite(paramFloor) && paramFloor > 0 ? paramFloor : 0;
  const computedFloor = Number(breakdown?.breakEvenFloor || 0);
  const effectiveFloor = round2(Math.max(explicitFloor, safeParamFloor, Number.isFinite(computedFloor) && computedFloor > 0 ? computedFloor : 0));

  const netProfit = breakdown ? round2(Number(breakdown.netProfit || 0)) : null;
  const marginPct = breakdown ? round2(Number(breakdown.marginPct || 0)) : null;
  const belowFloor = validPrice && effectiveFloor > 0 && price < effectiveFloor;
  const negativeMargin = Boolean(breakdown && (netProfit < 0 || marginPct < 0));

  const currentListPrice = Number(item?.current_list_price);
  const safeListPrice = Number.isFinite(currentListPrice) && currentListPrice > 0 ? currentListPrice : 0;
  const aboveListAnchor = validPrice && safeListPrice > 0 && price > safeListPrice * 3;

  const soldAvgNum = Number(soldAvg);
  const medianNum = Number(median);
  const hasSoldAvg = Number.isFinite(soldAvgNum) && soldAvgNum > 0;
  const hasMedian = Number.isFinite(medianNum) && medianNum > 0;
  const soldRef = hasSoldAvg && hasMedian
    ? Math.min(soldAvgNum, medianNum)
    : (hasSoldAvg ? soldAvgNum : (hasMedian ? medianNum : 0));
  const aboveSoldAnchor = validPrice && soldRef > 0 && price > soldRef * 2.5;
  const outlierBlocked = aboveListAnchor || aboveSoldAnchor;

  const blocked = !validPrice || belowFloor || negativeMargin || outlierBlocked;
  const code = outlierBlocked
    ? 'PRICE_OUTLIER_GUARD'
    : (belowFloor || negativeMargin ? 'PRICE_BELOW_FLOOR_OR_NEGATIVE_MARGIN' : null);

  let warningMessage = null;
  if (!validPrice) {
    warningMessage = 'Enter a valid price greater than $0.00 before applying.';
  } else if (outlierBlocked) {
    const reasons = [];
    if (aboveListAnchor) {
      reasons.push(`>3x current list price ($${safeListPrice.toFixed(2)})`);
    }
    if (aboveSoldAnchor) {
      reasons.push(`>2.5x filtered sold benchmark ($${soldRef.toFixed(2)})`);
    }
    warningMessage = `Blocked: $${price.toFixed(2)} is an extreme upward outlier (${reasons.join(' and ')}). Verify comps before applying.`;
  } else if (belowFloor && negativeMargin) {
    warningMessage = `Blocked: $${price.toFixed(2)} is below item floor ($${effectiveFloor.toFixed(2)}) and projects negative profit ($${netProfit.toFixed(2)}, ${marginPct.toFixed(1)}% margin).`;
  } else if (belowFloor) {
    warningMessage = `Blocked: $${price.toFixed(2)} is below item floor ($${effectiveFloor.toFixed(2)}). Projected profit: $${(netProfit ?? 0).toFixed(2)} (${(marginPct ?? 0).toFixed(1)}% margin).`;
  } else if (negativeMargin) {
    warningMessage = `Blocked: $${price.toFixed(2)} projects negative profit ($${netProfit.toFixed(2)}, ${marginPct.toFixed(1)}% margin).`;
  }

  return {
    allowed: !blocked,
    blocked,
    belowFloor,
    negativeMargin,
    outlierBlocked,
    aboveListAnchor,
    aboveSoldAnchor,
    code,
    effectiveFloor: effectiveFloor > 0 ? effectiveFloor : null,
    netProfit,
    marginPct,
    warningMessage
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

  // Outlier post-pass on currently valid comps (runs for n >= 1 when anchorPrice is supplied)
  const anchorRaw = Number(options.anchorPrice);
  const anchorPrice = Number.isFinite(anchorRaw) && anchorRaw > 0 ? anchorRaw : null;
  const preValid = entries.filter(e => e.is_valid === 1 && e.landed_cost > 0);
  if (preValid.length >= 2 || (anchorPrice !== null && preValid.length >= 1)) {
    const filtered = filterCompOutliers(preValid.map(e => e.landed_cost), { anchorPrice });
    const excludedSet = new Set(filtered.excludedIndices);
    preValid.forEach((e, idx) => {
      if (excludedSet.has(idx)) {
        e.is_valid = 0;
        e.exclusion_reason = 'outlier';
        e.notes = 'excluded:outlier';
      }
    });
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

  const suggestedGuard = suggestedPrice != null && suggestedPrice > 0
    ? evaluateApplyPriceGuard({ targetPrice: suggestedPrice, item: { ...item, buyer_shipping_cost: buyerShipping }, minSellPrice: floor })
    : null;
  const canReprice = Boolean(
    !repriceLocked &&
    item?.status === 'Listed' &&
    suggestedPrice != null &&
    itemPrice > 0 &&
    Math.abs(suggestedPrice - itemPrice) >= 0.01 &&
    (!suggestedGuard || !suggestedGuard.blocked)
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
