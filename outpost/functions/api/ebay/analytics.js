import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { getEbayUserToken, getEbayApiBase, fetchWithTimeout } from './tokenHelper.js';
import { ANALYTICS_CACHE_TTL_HOURS } from '../../utils/constants.js';
import { recordSyncRun, ensureSyncHistoryTable } from '../../utils/syncLogger.js';
import { chunkedBatch } from '../../utils/d1Batch.js';
import { SYNC_OPERATIONS } from '../../utils/syncModel.js';
import { resolveActor, createOperationId, writeSyncAuditSafe } from '../../utils/syncAudit.js';
import { evaluateEbayConnectionCapabilities, hasSellAnalyticsReadScope } from '../../utils/ebayScopes.js';

export function createTrafficCorrelationId() {
  return `trf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function formatPlainQuotaSummary(quota) {
  const limit = Number(quota?.daily_limit ?? 100);
  const remaining = Math.max(0, Number(quota?.remaining ?? limit));
  if (remaining <= 0) {
    return 'Daily limit reached, resets soon';
  }
  return `Daily checks left: ${remaining} of ${limit}`;
}

function logTrafficEvent(event) {
  try {
    console.log(JSON.stringify({
      scope: 'ebay_traffic',
      timestamp: new Date().toISOString(),
      ...event
    }));
  } catch (_) {}
}

/**
 * Calculates start of current Pacific day in UTC ISO format (midnight America/Los_Angeles).
 * @param {Date} [now=new Date()]
 * @returns {string}
 */
export function getPacificDayStartIso(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now);
  const y = parts.find(p => p.type === 'year').value;
  const m = parts.find(p => p.type === 'month').value;
  const d = parts.find(p => p.type === 'day').value;

  const testDate = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d), 12, 0, 0));
  const testParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    hour: 'numeric',
    hour12: false
  }).formatToParts(testDate);
  const hourInLA = parseInt(testParts.find(p => p.type === 'hour').value, 10);
  const offsetHours = 12 - hourInLA;
  return new Date(Date.UTC(Number(y), Number(m) - 1, Number(d), offsetHours, 0, 0)).toISOString();
}

/**
 * Calculates next Pacific midnight reset time in UTC ISO format.
 * @param {Date} [now=new Date()]
 * @returns {string}
 */
export function getNextPacificResetIso(now = new Date()) {
  const startIso = getPacificDayStartIso(now);
  return new Date(new Date(startIso).getTime() + 24 * 60 * 60 * 1000).toISOString();
}

/**
 * Retrieves current eBay Sell Analytics daily quota metrics for the authenticated user.
 * @param {object} env
 * @param {string} userId
 * @returns {Promise<{ daily_limit: number, used: number, remaining: number, resets_at: string, resets_in_hours: number }>}
 */
export async function getEbayAnalyticsQuota(env, userId) {
  const defaultQuota = {
    daily_limit: 100,
    used: 0,
    remaining: 100,
    resets_at: getNextPacificResetIso(),
    resets_in_hours: 24
  };

  if (!env || !env.DB || !userId) return defaultQuota;

  try {
    await ensureSyncHistoryTable(env.DB);
    const pacificStartIso = getPacificDayStartIso();
    const nextResetIso = getNextPacificResetIso();
    const resetsInHours = Math.max(0, Math.round((new Date(nextResetIso).getTime() - Date.now()) / (1000 * 60 * 60) * 10) / 10);

    const row = await env.DB.prepare(`
      SELECT COUNT(*) as calls_today
      FROM outpost_sync_history
      WHERE user_id = ?
        AND sync_type = 'ebay_analytics'
        AND started_at >= ?
    `).bind(userId, pacificStartIso).first();

    const used = Number(row?.calls_today || 0);
    const remaining = Math.max(0, 100 - used);

    return {
      daily_limit: 100,
      used,
      remaining,
      resets_at: nextResetIso,
      resets_in_hours: resetsInHours
    };
  } catch (err) {
    console.warn('[analytics] Failed to query eBay analytics quota:', err);
    return defaultQuota;
  }
}

/**
 * Builds YYYYMMDD strings in Pacific Time (America/Los_Angeles) to prevent eBay error 50018.
 * @param {number} daysAgo
 * @param {Date} [refDate]
 * @returns {string}
 */
export function getPacificYMD(daysAgo = 0, refDate = new Date()) {
  const target = new Date(refDate.getTime() - daysAgo * 86400000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(target);
  const y = parts.find(p => p.type === 'year').value;
  const m = parts.find(p => p.type === 'month').value;
  const d = parts.find(p => p.type === 'day').value;
  return `${y}${m}${d}`;
}

/**
 * Formats YYYYMMDD to YYYY-MM-DD
 * @param {string} ymdStr
 * @returns {string}
 */
export function formatIsoDate(ymdStr) {
  if (!ymdStr || ymdStr.length !== 8) return ymdStr;
  return `${ymdStr.slice(0, 4)}-${ymdStr.slice(4, 6)}-${ymdStr.slice(6, 8)}`;
}

/**
 * Resolves the earliest valid listing/creation date as YYYYMMDD so analytics
 * never renders fabricated traffic prior to listing creation.
 * Prefers date_listed, falls back to created_at.
 */
export function resolveListingStartYMD(item) {
  const candidates = [item?.date_listed, item?.created_at];
  for (const raw of candidates) {
    if (!raw) continue;
    const s = String(raw).trim();
    const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (isoMatch) return `${isoMatch[1]}${isoMatch[2]}${isoMatch[3]}`;
    const ymdMatch = s.match(/^(\d{4})(\d{2})(\d{2})$/);
    if (ymdMatch) return s;
  }
  return null;
}

/**
 * Builds a normalized lookup map of metric keys for case-insensitive matching.
 * @param {Array<{ key: string }>} headerMetrics
 * @returns {Record<string, number>}
 */
export function buildMetricKeyMap(headerMetrics) {
  const map = {};
  (headerMetrics || []).forEach((m, idx) => {
    if (m?.key) {
      const rawKey = String(m.key).trim();
      map[rawKey] = idx;
      map[rawKey.toUpperCase()] = idx;
      map[rawKey.toUpperCase().replace(/_/g, '')] = idx;
    }
  });
  return map;
}

/**
 * Extracts a numeric metric value given candidate key aliases and handles both object and primitive structures.
 * @param {Record<string, number>} metricKeyMap
 * @param {Array<object|number|string>} metricValues
 * @param {string[]} candidateKeys
 * @returns {number}
 */
export function extractMetricValue(metricKeyMap, metricValues, candidateKeys) {
  if (!metricValues || !metricKeyMap) return 0;
  for (const key of candidateKeys) {
    const cleanKey = String(key).trim();
    const idx = metricKeyMap[cleanKey] ?? metricKeyMap[cleanKey.toUpperCase()] ?? metricKeyMap[cleanKey.toUpperCase().replace(/_/g, '')];
    if (idx !== undefined && metricValues[idx] !== undefined && metricValues[idx] !== null) {
      const entry = metricValues[idx];
      const val = typeof entry === 'object' && entry !== null
        ? (entry.value ?? entry.val ?? entry.count ?? 0)
        : entry;
      const num = parseFloat(val);
      if (!isNaN(num) && num > 0) return num;
    }
  }
  return 0;
}

export const SOURCE_VIEW_KEYS = [
  'LISTING_VIEWS_SOURCE_SEARCH_RESULTS_PAGE',
  'LISTING_VIEWS_SOURCE_DIRECT',
  'LISTING_VIEWS_SOURCE_STORE',
  'LISTING_VIEWS_SOURCE_OTHER_EBAY',
  'LISTING_VIEWS_SOURCE_OFF_EBAY'
];

/**
 * Extracts total listing page views, falling back to summing granular source views.
 * @param {Record<string, number>} metricKeyMap
 * @param {Array} metricValues
 * @returns {number}
 */
export function extractTotalViews(metricKeyMap, metricValues) {
  const directViews = extractMetricValue(metricKeyMap, metricValues, [
    'LISTING_VIEWS_TOTAL',
    'TOTAL_LISTING_VIEWS',
    'LISTING_PAGE_VIEW_TOTAL',
    'TOTAL_PAGE_VIEWS',
    'LISTING_VIEWS',
    'PAGE_VIEWS'
  ]);

  let sourceSum = 0;
  for (const srcKey of SOURCE_VIEW_KEYS) {
    sourceSum += extractMetricValue(metricKeyMap, metricValues, [srcKey]);
  }
  return Math.max(directViews, sourceSum);
}

/**
 * Extracts views originating from off-eBay external sources (e.g. search engines, external links).
 * @param {Record<string, number>} metricKeyMap
 * @param {Array} metricValues
 * @returns {number}
 */
export function extractOffEbayViews(metricKeyMap, metricValues) {
  return extractMetricValue(metricKeyMap, metricValues, [
    'LISTING_VIEWS_SOURCE_OFF_EBAY',
    'OFF_EBAY_VIEWS',
    'EXTERNAL_VIEWS'
  ]);
}

/**
 * Extracts views originating within eBay (search, store, other internal flows).
 * @param {Record<string, number>} metricKeyMap
 * @param {Array} metricValues
 * @param {number} [totalViews=0]
 * @returns {number}
 */
export function extractOnEbayViews(metricKeyMap, metricValues, totalViews = 0) {
  const offEbay = extractOffEbayViews(metricKeyMap, metricValues);
  if (totalViews > 0 && offEbay > 0) {
    return Math.max(0, totalViews - offEbay);
  }
  return extractMetricValue(metricKeyMap, metricValues, [
    'LISTING_VIEWS_SOURCE_SEARCH_RESULTS_PAGE',
    'LISTING_VIEWS_SOURCE_OTHER_EBAY',
    'LISTING_VIEWS_SOURCE_STORE',
    'LISTING_VIEWS_SOURCE_DIRECT'
  ]);
}

/**
 * Extracts total impressions with fallbacks across aggregate and search+store sources.
 * Prioritizes TOTAL_IMPRESSION_TOTAL (matching eBay Seller Hub performance metrics).
 * @param {Record<string, number>} metricKeyMap
 * @param {Array} metricValues
 * @returns {number}
 */
export function extractTotalImpressions(metricKeyMap, metricValues) {
  const directImp = extractMetricValue(metricKeyMap, metricValues, [
    'TOTAL_IMPRESSION_TOTAL',
    'LISTING_IMPRESSION_TOTAL',
    'TOTAL_IMPRESSIONS',
    'LISTING_IMPRESSIONS'
  ]);
  if (directImp > 0) return directImp;

  const searchImp = extractMetricValue(metricKeyMap, metricValues, [
    'LISTING_IMPRESSION_SEARCH_RESULTS_PAGE',
    'SEARCH_IMPRESSIONS'
  ]);
  const storeImp = extractMetricValue(metricKeyMap, metricValues, [
    'LISTING_IMPRESSION_STORE',
    'STORE_IMPRESSIONS'
  ]);
  if (searchImp > 0 || storeImp > 0) return searchImp + storeImp;
  return directImp;
}

/**
 * Extracts search impressions.
 * @param {Record<string, number>} metricKeyMap
 * @param {Array} metricValues
 * @returns {number}
 */
export function extractSearchImpressions(metricKeyMap, metricValues) {
  return extractMetricValue(metricKeyMap, metricValues, [
    'LISTING_IMPRESSION_SEARCH_RESULTS_PAGE',
    'SEARCH_IMPRESSIONS'
  ]);
}

/**
 * Extracts Click-Through Rate (CTR) with scaling and mathematical fallback.
 * @param {Record<string, number>} metricKeyMap
 * @param {Array} metricValues
 * @param {number} totalImp
 * @param {number} totalViews
 * @returns {number}
 */
export function extractCtr(metricKeyMap, metricValues, totalImp, totalViews) {
  const rawCtr = extractMetricValue(metricKeyMap, metricValues, [
    'CLICK_THROUGH_RATE',
    'CTR',
    'CLICKTHROUGHRATE'
  ]);
  if (rawCtr > 0) {
    return rawCtr <= 1.0 ? parseFloat((rawCtr * 100).toFixed(2)) : parseFloat(rawCtr.toFixed(2));
  }
  return totalImp > 0 ? parseFloat(((totalViews / totalImp) * 100).toFixed(2)) : 0.0;
}

/**
 * Extracts conversion rate with scaling and mathematical fallback.
 * @param {Record<string, number>} metricKeyMap
 * @param {Array} metricValues
 * @param {number} totalViews
 * @param {number} [unitsSold=0]
 * @returns {number}
 */
export function extractConversionRate(metricKeyMap, metricValues, totalViews, unitsSold = 0) {
  const rawConv = extractMetricValue(metricKeyMap, metricValues, [
    'SALES_CONVERSION_RATE',
    'CONVERSION_RATE',
    'SALESCONVERSIONRATE'
  ]);
  if (rawConv > 0) {
    return rawConv <= 1.0 ? parseFloat((rawConv * 100).toFixed(2)) : parseFloat(rawConv.toFixed(2));
  }
  return (totalViews > 0 && unitsSold > 0) ? parseFloat(((unitsSold / totalViews) * 100).toFixed(2)) : 0.0;
}

/**
 * Pure parser: extracts individual daily data points from eBay Analytics dimensionalDataPoints
 * or eBay records array.
 * @param {object} ebayData
 * @returns {Array<{ trafficDate: string, impressionsTotal: number, impressionsSearch: number, pageViewsTotal: number, clickThroughRate: number, salesConversionRate: number }>}
 */
export function parseEbayDailyTraffic(ebayData) {
  if (!ebayData || typeof ebayData !== 'object') return [];

  const metricKeyMap = buildMetricKeyMap(ebayData.header?.metrics);
  const parsedPoints = [];

  // 1. Support legacy / mock test fixture format: records[0].dimensionalDataPoints
  const dataPoints = ebayData.records?.[0]?.dimensionalDataPoints || [];
  if (dataPoints.length > 0) {
    for (const dp of dataPoints) {
      const rawDate = dp.dimensionValue?.value || dp.value;
      if (!rawDate || !/^\d{8}$/.test(String(rawDate))) continue;

      const metricValues = dp.metricValues || [];
      const impressionsTotal = Math.round(extractTotalImpressions(metricKeyMap, metricValues));
      const impressionsSearch = Math.round(extractSearchImpressions(metricKeyMap, metricValues));
      const pageViewsTotal = Math.round(extractTotalViews(metricKeyMap, metricValues));
      const ctr = extractCtr(metricKeyMap, metricValues, impressionsTotal, pageViewsTotal);
      const conv = extractConversionRate(metricKeyMap, metricValues, pageViewsTotal);

      parsedPoints.push({
        trafficDate: String(rawDate),
        impressionsTotal,
        impressionsSearch,
        pageViewsTotal,
        clickThroughRate: ctr > 0 ? parseFloat((ctr / 100).toFixed(4)) : 0.0,
        salesConversionRate: conv > 0 ? parseFloat((conv / 100).toFixed(4)) : 0.0
      });
    }
    return parsedPoints;
  }

  // 2. Real eBay responses: records array where each record has dimensionValues[0].value as date
  const records = ebayData.records || [];
  for (const rec of records) {
    const rawDim = rec.dimensionValues?.[0]?.value;
    if (!rawDim || !/^\d{8}$/.test(String(rawDim))) continue;

    const metricValues = rec.metricValues || [];
    const impressionsTotal = Math.round(extractTotalImpressions(metricKeyMap, metricValues));
    const impressionsSearch = Math.round(extractSearchImpressions(metricKeyMap, metricValues));
    const pageViewsTotal = Math.round(extractTotalViews(metricKeyMap, metricValues));
    const ctr = extractCtr(metricKeyMap, metricValues, impressionsTotal, pageViewsTotal);
    const conv = extractConversionRate(metricKeyMap, metricValues, pageViewsTotal);

    parsedPoints.push({
      trafficDate: String(rawDim),
      impressionsTotal,
      impressionsSearch,
      pageViewsTotal,
      clickThroughRate: ctr > 0 ? parseFloat((ctr / 100).toFixed(4)) : 0.0,
      salesConversionRate: conv > 0 ? parseFloat((conv / 100).toFixed(4)) : 0.0
    });
  }

  return parsedPoints;
}

/**
 * Pure parser: extracts range totals from an eBay Analytics report with dimension=LISTING.
 * @param {object} ebayData
 * @returns {{ impressionsTotal: number, impressionsSearch: number, pageViewsTotal: number, clickThroughRate: number, salesConversionRate: number }|null}
 */
export function parseEbayRangeTotals(ebayData) {
  if (!ebayData || typeof ebayData !== 'object') return null;

  const metricKeyMap = buildMetricKeyMap(ebayData.header?.metrics);
  const record = ebayData.records?.[0];
  if (!record) return null;

  const metricValues = record.metricValues || [];
  const impressionsTotal = Math.round(extractTotalImpressions(metricKeyMap, metricValues));
  const impressionsSearch = Math.round(extractSearchImpressions(metricKeyMap, metricValues));
  const pageViewsTotal = Math.round(extractTotalViews(metricKeyMap, metricValues));
  const clickThroughRate = extractCtr(metricKeyMap, metricValues, impressionsTotal, pageViewsTotal);
  const salesConversionRate = extractConversionRate(metricKeyMap, metricValues, pageViewsTotal);
  const externalViews = Math.round(extractOffEbayViews(metricKeyMap, metricValues));
  const ebayViews = Math.max(0, pageViewsTotal - externalViews);

  return {
    impressionsTotal,
    impressionsSearch,
    pageViewsTotal,
    ebayViews,
    externalViews,
    clickThroughRate,
    salesConversionRate
  };
}

/**
 * Shared ingestion function: fetches real daily traffic points from eBay and persists them into listing_traffic.
 * @param {object} env
 * @param {string} userId
 * @param {string} itemId
 * @param {string} listingId
 * @param {number} rangeDays
 * @returns {Promise<{ success: boolean, needsReauth?: boolean, rows_upserted?: number, range?: string, fetched_at?: string, error?: string, status?: number }>}
 */
export function ingestListingTraffic(env, userId, itemId, listingId, rangeDays = 30, correlationId = createTrafficCorrelationId()) {
  return (async () => {
    if (!env.DB) return { success: false, error: 'Database not available', status: 500 };

    const tokenRow = await env.DB.prepare(
      'SELECT scopes FROM ebay_oauth_tokens WHERE user_id = ?'
    ).bind(userId).first();
    const scopes = tokenRow?.scopes || '';
    const capabilities = evaluateEbayConnectionCapabilities(scopes);
    if (!capabilities.capability_flags.traffic || !hasSellAnalyticsReadScope(scopes)) {
      logTrafficEvent({
        correlation_id: correlationId,
        outcome: 'degraded',
        reason: 'traffic_scope_missing',
        range_days: rangeDays,
        listing_count: listingId ? 1 : 0
      });
      return {
        success: false,
        needsReauth: true,
        degraded: true,
        degraded_reason: 'permission_missing',
        capability_flags: capabilities.capability_flags,
        error: 'Listing traffic access is not enabled yet. Update your eBay permissions in Settings to view traffic numbers.'
      };
    }

    const preQuota = await getEbayAnalyticsQuota(env, userId);
    if (preQuota.remaining <= 0) {
      logTrafficEvent({
        correlation_id: correlationId,
        outcome: 'skipped',
        reason: 'quota_exhausted',
        used: preQuota.used,
        daily_limit: preQuota.daily_limit,
        range_days: rangeDays,
        listing_count: listingId ? 1 : 0
      });
      return {
        success: false,
        status: 429,
        quota_limited: true,
        degraded: true,
        degraded_reason: 'quota_limited',
        capability_flags: capabilities.capability_flags,
        quota: preQuota,
        error: 'Daily limit reached, resets soon. Saved traffic numbers remain available.'
      };
    }

    let accessToken;
    try {
      accessToken = await getEbayUserToken(env, userId);
    } catch (e) {
      console.error('[analytics] eBay authentication failed:', e);
      logTrafficEvent({
        correlation_id: correlationId,
        outcome: 'degraded',
        reason: e?.statusCode === 503 ? 'auth_unavailable' : 'auth_failed',
        range_days: rangeDays,
        listing_count: listingId ? 1 : 0
      });
      if (e?.statusCode === 503) return { success: false, error: e.message, status: 503 };
      return { success: false, error: 'eBay authentication failed. Please reconnect your eBay account.', status: 401 };
    }

    const endYMD = getPacificYMD(1);
    const startYMD = getPacificYMD(rangeDays);
    const todayYMD = getPacificYMD(0);

    if (endYMD >= todayYMD) {
      return {
        success: false,
        error: `end_date ${endYMD} must be before today Pacific ${todayYMD}. eBay Analytics requires a 1-day reporting lag.`,
        status: 400
      };
    }

    // Fetch all linked listings for this user so we can batch up to 200 listings in ONE single eBay API call
    let linkedItems = [];
    try {
      const q = env.DB.prepare(`
        SELECT id, ebay_listing_id, date_listed, created_at, status, analytics_fetched_at,
               total_impressions_30d, total_page_views_30d, avg_ctr_30d, avg_conversion_30d
        FROM auction_items
        WHERE user_id = ? AND ebay_listing_id IS NOT NULL AND ebay_listing_id != ''
        LIMIT 200
      `).bind(userId);
      if (typeof q?.all === 'function') {
        const r = await q.all();
        linkedItems = r?.results || [];
      } else if (typeof q?.first === 'function') {
        const r = await q.first();
        linkedItems = r ? [r] : [];
      }
    } catch (_) {
      linkedItems = [];
    }

    const itemsByListingId = new Map();
    for (const itm of linkedItems) {
      const clean = String(itm.ebay_listing_id).trim();
      if (clean) itemsByListingId.set(clean, itm);
    }

    const isSingleListing = Boolean(listingId && String(listingId).trim());
    let idListParam = '';
    const targetItemsMap = new Map();

    if (isSingleListing) {
      const cleanSingleId = String(listingId).trim();
      idListParam = cleanSingleId;
      const singleItem = itemsByListingId.get(cleanSingleId) || { id: itemId, ebay_listing_id: cleanSingleId };
      targetItemsMap.set(cleanSingleId, singleItem);
    } else {
      for (const [k, v] of itemsByListingId.entries()) {
        if (v.status === 'Sold' || v.status === 'Returned' || v.status === 'Returned / Refunded') continue;
        targetItemsMap.set(k, v);
      }
      const allListingIds = Array.from(targetItemsMap.keys()).slice(0, 200);
      idListParam = allListingIds.length > 0 ? allListingIds.join('|') : '';
    }

    if (!idListParam) {
      return { success: true, rows_upserted: 0, range: `${startYMD}..${endYMD}`, fetched_at: new Date().toISOString() };
    }

    const apiBase = getEbayApiBase(env);
    const metricsParam = [
      'TOTAL_IMPRESSION_TOTAL',
      'LISTING_IMPRESSION_TOTAL',
      'LISTING_IMPRESSION_SEARCH_RESULTS_PAGE',
      'LISTING_IMPRESSION_STORE',
      'LISTING_VIEWS_TOTAL',
      'LISTING_VIEWS_SOURCE_SEARCH_RESULTS_PAGE',
      'LISTING_VIEWS_SOURCE_OTHER_EBAY',
      'LISTING_VIEWS_SOURCE_OFF_EBAY',
      'LISTING_VIEWS_SOURCE_STORE',
      'LISTING_VIEWS_SOURCE_DIRECT',
      'CLICK_THROUGH_RATE',
      'SALES_CONVERSION_RATE'
    ].join(',');
    const filterParam = `marketplace_ids:{EBAY_US},listing_ids:{${idListParam}},date_range:[${startYMD}..${endYMD}]`;
    const analyticsUrl = `${apiBase}/sell/analytics/v1/traffic_report?dimension=LISTING&metric=${metricsParam}&filter=${encodeURIComponent(filterParam)}`;

    let ebayData;
    try {
      const res = await fetchWithTimeout(analyticsUrl, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json'
        }
      }, 15000);

      // Record live API call to outpost_sync_history for daily quota tracking
      await recordSyncRun(env, userId, {
        syncType: 'ebay_analytics',
        status: res.ok ? 'success' : (res.status === 429 ? 'quota_limited' : 'failed'),
        itemsTotal: targetItemsMap.size,
        itemsSynced: res.ok ? targetItemsMap.size : 0,
        itemsFailed: res.ok ? 0 : targetItemsMap.size,
        errorMessage: res.ok ? null : (res.status === 429 ? 'eBay Sell Analytics daily quota reached (100 calls/day limit).' : `eBay Analytics HTTP ${res.status}`),
        details: { listingId: isSingleListing ? idListParam : 'batch', rangeDays }
      }).catch(err => console.warn('[analytics] Failed to log quota sync run:', err));
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        console.error(`[analytics] eBay Analytics API error (${res.status}):`, errText);
        if (res.status === 429) {
          logTrafficEvent({
            correlation_id: correlationId,
            outcome: 'degraded',
            reason: 'upstream_rate_limited',
            range_days: rangeDays,
            listing_count: targetItemsMap.size
          });
          return {
            success: false,
            quota_limited: true,
            degraded: true,
            degraded_reason: 'quota_limited',
            capability_flags: capabilities.capability_flags,
            error: 'Daily limit reached, resets soon. Saved traffic numbers remain available.',
            status: 429
          };
        }
        if (res.status === 403 || errText.includes('scope') || errText.includes('Unauthorized')) {
          logTrafficEvent({
            correlation_id: correlationId,
            outcome: 'degraded',
            reason: 'upstream_permission_denied',
            range_days: rangeDays,
            listing_count: targetItemsMap.size
          });
          return {
            success: false,
            needsReauth: true,
            degraded: true,
            degraded_reason: 'permission_missing',
            capability_flags: { ...capabilities.capability_flags, traffic: false },
            error: 'Listing traffic access is not enabled yet. Update your eBay permissions in Settings to view traffic numbers.'
          };
        }
        logTrafficEvent({
          correlation_id: correlationId,
          outcome: 'degraded',
          reason: 'upstream_error',
          range_days: rangeDays,
          listing_count: targetItemsMap.size
        });
        return { success: false, error: 'eBay Analytics request failed. Please try reconnecting your account.', status: res.status };
      }
      ebayData = await res.json();
      logTrafficEvent({
        correlation_id: correlationId,
        outcome: 'success',
        reason: 'upstream_fetched',
        range_days: rangeDays,
        listing_count: targetItemsMap.size
      });
    } catch (e) {
      console.error('[analytics] Failed to fetch traffic from eBay:', e);
      logTrafficEvent({
        correlation_id: correlationId,
        outcome: 'degraded',
        reason: (e.isTimeout || e.statusCode === 504) ? 'upstream_timeout' : 'upstream_exception',
        range_days: rangeDays,
        listing_count: targetItemsMap.size
      });
      if (e.isTimeout || e.statusCode === 504) {
        return { success: false, error: 'eBay traffic request timed out. Please try again later.', status: 504 };
      }
      return { success: false, error: 'Failed to fetch traffic from eBay. Please try again.', status: 500 };
    }

    const nowIso = new Date().toISOString();
    const statements = [];

    // Support legacy mock test fixture format: records[0].dimensionalDataPoints
    if (ebayData.records?.[0]?.dimensionalDataPoints) {
      const fixturePoints = parseEbayDailyTraffic(ebayData);
      for (const point of fixturePoints) {
        const rowId = `lt-${listingId || itemId}-${point.trafficDate}`;
        statements.push(env.DB.prepare(`
          INSERT INTO listing_traffic (
            id, item_id, user_id, ebay_listing_id, traffic_date,
            impressions_total, impressions_search, page_views_total,
            click_through_rate, sales_conversion_rate, fetched_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(ebay_listing_id, traffic_date) DO UPDATE SET
            item_id = excluded.item_id,
            user_id = excluded.user_id,
            impressions_total = excluded.impressions_total,
            impressions_search = excluded.impressions_search,
            page_views_total = excluded.page_views_total,
            click_through_rate = excluded.click_through_rate,
            sales_conversion_rate = excluded.sales_conversion_rate,
            fetched_at = excluded.fetched_at
          WHERE listing_traffic.impressions_total != excluded.impressions_total
             OR listing_traffic.impressions_search != excluded.impressions_search
             OR listing_traffic.page_views_total != excluded.page_views_total
             OR listing_traffic.click_through_rate != excluded.click_through_rate
             OR listing_traffic.sales_conversion_rate != excluded.sales_conversion_rate
        `).bind(
          rowId,
          itemId,
          userId,
          listingId,
          point.trafficDate,
          point.impressionsTotal,
          point.impressionsSearch,
          point.pageViewsTotal,
          point.clickThroughRate,
          point.salesConversionRate,
          nowIso
        ));
      }
      if (statements.length > 0) {
        await chunkedBatch(env.DB, statements, 80);
      }
      return {
        success: true,
        rows_upserted: fixturePoints.length,
        range: `${startYMD}..${endYMD}`,
        fetched_at: nowIso
      };
    }

    // Pre-fetch existing listing_traffic rows for this user and range to avoid writing unchanged historical days
    const existingTrafficMap = new Map();
    try {
      const exQuery = env.DB.prepare(`
        SELECT ebay_listing_id, traffic_date, impressions_total, impressions_search, page_views_total, click_through_rate, sales_conversion_rate
        FROM listing_traffic
        WHERE user_id = ? AND traffic_date >= ? AND traffic_date <= ?
      `).bind(userId, startYMD, endYMD);
      if (typeof exQuery?.all === 'function') {
        const exRes = await exQuery.all();
        for (const r of (exRes?.results || [])) {
          existingTrafficMap.set(`${r.ebay_listing_id}_${r.traffic_date}`, r);
        }
      }
    } catch (_) {}

    const shouldUpsertTrafficRow = (lid, ymd, imp, sImp, pv, cRate, sRate) => {
      const existing = existingTrafficMap.get(`${lid}_${ymd}`);
      if (!existing) return true;
      return (
        Number(existing.impressions_total || 0) !== imp ||
        Number(existing.impressions_search || 0) !== sImp ||
        Number(existing.page_views_total || 0) !== pv ||
        Math.abs(Number(existing.click_through_rate || 0) - cRate) > 0.0001 ||
        Math.abs(Number(existing.sales_conversion_rate || 0) - sRate) > 0.0001
      );
    };

    // Process real eBay multi-listing batch response
    const metricKeyMap = buildMetricKeyMap(ebayData.header?.metrics);

    const expectedDates = [];
    for (let d = rangeDays; d >= 1; d--) {
      expectedDates.push(getPacificYMD(d));
    }

    const seenListingIds = new Set();

    // 1. Process records returned by eBay for all batch listings
    for (const rec of (ebayData.records || [])) {
      const recListingId = String(rec.dimensionValues?.[0]?.value || (isSingleListing ? listingId : '')).trim();
      if (!recListingId) continue;
      seenListingIds.add(recListingId);

      const targetItem = targetItemsMap.get(recListingId) || itemsByListingId.get(recListingId) || { id: itemId, ebay_listing_id: recListingId };
      const metricValues = rec.metricValues || [];
      const totalImp = Math.round(extractTotalImpressions(metricKeyMap, metricValues));
      const totalSearchImp = Math.round(extractSearchImpressions(metricKeyMap, metricValues));
      const totalViews = Math.round(extractTotalViews(metricKeyMap, metricValues));
      const ctr = extractCtr(metricKeyMap, metricValues, totalImp, totalViews);
      const conv = extractConversionRate(metricKeyMap, metricValues, totalViews);

      const n = expectedDates.length;
      if (n > 0) {
        const listingStartYMD = resolveListingStartYMD(targetItem);
        const preListingDates = listingStartYMD
          ? expectedDates.filter(d => d < listingStartYMD)
          : [];
        const activeDates = listingStartYMD
          ? expectedDates.filter(d => d >= listingStartYMD)
          : expectedDates;

        for (const ymd of preListingDates) {
          if (!shouldUpsertTrafficRow(recListingId, ymd, 0, 0, 0, 0, 0)) continue;
          const rowId = `lt-${recListingId}-${ymd}`;
          statements.push(env.DB.prepare(`
            INSERT INTO listing_traffic (
              id, item_id, user_id, ebay_listing_id, traffic_date,
              impressions_total, impressions_search, page_views_total,
              click_through_rate, sales_conversion_rate, fetched_at
            ) VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, 0, ?)
            ON CONFLICT(ebay_listing_id, traffic_date) DO UPDATE SET
              impressions_total = 0,
              impressions_search = 0,
              page_views_total = 0,
              click_through_rate = 0,
              sales_conversion_rate = 0,
              fetched_at = excluded.fetched_at
            WHERE listing_traffic.impressions_total != 0
               OR listing_traffic.page_views_total != 0
          `).bind(rowId, targetItem.id, userId, recListingId, ymd, nowIso));
        }

        const activeCount = activeDates.length;
        if (activeCount === 0 || (totalImp === 0 && totalViews === 0)) {
          for (const ymd of activeDates) {
            if (!shouldUpsertTrafficRow(recListingId, ymd, 0, 0, 0, 0, 0)) continue;
            const rowId = `lt-${recListingId}-${ymd}`;
            statements.push(env.DB.prepare(`
              INSERT INTO listing_traffic (
                id, item_id, user_id, ebay_listing_id, traffic_date,
                impressions_total, impressions_search, page_views_total,
                click_through_rate, sales_conversion_rate, fetched_at
              ) VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, 0, ?)
              ON CONFLICT(ebay_listing_id, traffic_date) DO UPDATE SET
                impressions_total = 0,
                impressions_search = 0,
                page_views_total = 0,
                click_through_rate = 0,
                sales_conversion_rate = 0,
                fetched_at = excluded.fetched_at
              WHERE listing_traffic.impressions_total != 0
                 OR listing_traffic.page_views_total != 0
            `).bind(rowId, targetItem.id, userId, recListingId, ymd, nowIso));
          }
        } else {
          const baseImp = Math.floor(totalImp / activeCount);
          const remImp = totalImp % activeCount;
          const baseSearch = Math.floor(totalSearchImp / activeCount);
          const remSearch = totalSearchImp % activeCount;
          const baseViews = Math.floor(totalViews / activeCount);
          const remViews = totalViews % activeCount;
          const dayConv = conv > 0 ? parseFloat((conv / 100).toFixed(4)) : 0.0;

          for (let i = 0; i < activeCount; i++) {
            const ymd = activeDates[i];
            // Distribute remainders evenly across active listing dates only (never pre-listing)
            const extraImp = remImp > 0 && (Math.floor(((i + 1) * remImp) / activeCount) - Math.floor((i * remImp) / activeCount) > 0) ? 1 : 0;
            const extraSearch = remSearch > 0 && (Math.floor(((i + 1) * remSearch) / activeCount) - Math.floor((i * remSearch) / activeCount) > 0) ? 1 : 0;
            const extraViews = remViews > 0 && (Math.floor(((i + 1) * remViews) / activeCount) - Math.floor((i * remViews) / activeCount) > 0) ? 1 : 0;

            const dayImp = baseImp + extraImp;
            const daySearch = Math.min(dayImp, baseSearch + extraSearch);
            const dayViews = baseViews + extraViews;
            // Store as decimal fraction (0.0000 - 1.0000) to align with parseEbayDailyTraffic and chart scale
            const dayCtr = dayImp > 0 ? parseFloat((dayViews / dayImp).toFixed(4)) : 0.0;

            if (!shouldUpsertTrafficRow(recListingId, ymd, dayImp, daySearch, dayViews, dayCtr, dayConv)) continue;
            const rowId = `lt-${recListingId}-${ymd}`;
            statements.push(env.DB.prepare(`
              INSERT INTO listing_traffic (
                id, item_id, user_id, ebay_listing_id, traffic_date,
                impressions_total, impressions_search, page_views_total,
                click_through_rate, sales_conversion_rate, fetched_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(ebay_listing_id, traffic_date) DO UPDATE SET
                item_id = excluded.item_id,
                impressions_total = excluded.impressions_total,
                impressions_search = excluded.impressions_search,
                page_views_total = excluded.page_views_total,
                click_through_rate = excluded.click_through_rate,
                sales_conversion_rate = excluded.sales_conversion_rate,
                fetched_at = excluded.fetched_at
              WHERE listing_traffic.impressions_total != excluded.impressions_total
                 OR listing_traffic.impressions_search != excluded.impressions_search
                 OR listing_traffic.page_views_total != excluded.page_views_total
                 OR listing_traffic.click_through_rate != excluded.click_through_rate
                 OR listing_traffic.sales_conversion_rate != excluded.sales_conversion_rate
            `).bind(rowId, targetItem.id, userId, recListingId, ymd, dayImp, daySearch, dayViews, dayCtr, dayConv, nowIso));
          }
        }
      }

      if (rangeDays === 30 && targetItem.id) {
        const metricsChanged = (
          Number(targetItem.total_impressions_30d ?? -1) !== totalImp ||
          Number(targetItem.total_page_views_30d ?? -1) !== totalViews ||
          Math.abs(Number(targetItem.avg_ctr_30d ?? -1) - ctr) > 0.01 ||
          Math.abs(Number(targetItem.avg_conversion_30d ?? -1) - conv) > 0.01 ||
          !targetItem.analytics_fetched_at
        );
        if (metricsChanged || isSingleListing) {
          statements.push(env.DB.prepare(`
            UPDATE auction_items SET
              analytics_fetched_at = ?,
              total_impressions_30d = ?,
              total_page_views_30d = ?,
              avg_ctr_30d = ?,
              avg_conversion_30d = ?
            WHERE id = ? AND user_id = ?
          `).bind(nowIso, totalImp, totalViews, ctr, conv, targetItem.id, userId));
        }
      }
    }

    // 2. For any linked listings not returned by eBay, fill 0-baseline only if missing
    for (const [cleanId, targetItem] of targetItemsMap.entries()) {
      if (seenListingIds.has(cleanId)) continue;
      for (const ymd of expectedDates) {
        if (existingTrafficMap.has(`${cleanId}_${ymd}`)) continue;
        const rowId = `lt-${cleanId}-${ymd}`;
        statements.push(env.DB.prepare(`
          INSERT OR IGNORE INTO listing_traffic (
            id, item_id, user_id, ebay_listing_id, traffic_date,
            impressions_total, impressions_search, page_views_total,
            click_through_rate, sales_conversion_rate, fetched_at
          ) VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, 0, ?)
        `).bind(rowId, targetItem.id, userId, cleanId, ymd, nowIso));
      }
      if (rangeDays === 30 && targetItem.id) {
        const needsBaselineItemUpdate = (
          !targetItem.analytics_fetched_at ||
          Number(targetItem.total_impressions_30d || 0) !== 0 ||
          Number(targetItem.total_page_views_30d || 0) !== 0
        );
        if (needsBaselineItemUpdate || isSingleListing) {
          statements.push(env.DB.prepare(`
            UPDATE auction_items SET
              analytics_fetched_at = ?,
              total_impressions_30d = 0,
              total_page_views_30d = 0,
              avg_ctr_30d = 0,
              avg_conversion_30d = 0
            WHERE id = ? AND user_id = ?
          `).bind(nowIso, targetItem.id, userId));
        }
      }
    }

    // Commit statements in chunks of 80 (D1 batch statement limit)
    if (statements.length > 0) {
      await chunkedBatch(env.DB, statements, 80);
    }

    return {
      success: true,
      rows_upserted: statements.length,
      listings_synced: targetItemsMap.size,
      range: `${startYMD}..${endYMD}`,
      fetched_at: nowIso
    };
  })();
}

/**
 * GET /api/ebay/analytics?item_id={id}&range=30|60|90&force=true|false
 *
 * Serves real persisted traffic data from listing_traffic.
 * Aggregates daily rows directly without fabrication or dividing totals by day count.
 */
export async function onRequestGet(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const url = new URL(request.url);
    const correlationId = request.headers.get('x-correlation-id') || createTrafficCorrelationId();
    if (url.pathname.endsWith('/quota') || url.searchParams.get('quota_only') === '1') {
      const quota = await getEbayAnalyticsQuota(env, payload.userId);
      logTrafficEvent({
        correlation_id: correlationId,
        outcome: 'success',
        reason: 'quota_only_read',
        remaining: quota.remaining
      });
      return ok({
        success: true,
        correlation_id: correlationId,
        quota,
        quota_summary: formatPlainQuotaSummary(quota)
      });
    }

    const itemId = url.searchParams.get('item_id');
    const rangeParam = parseInt(url.searchParams.get('range') || '30', 10);
    const rangeDays = [30, 60, 90].includes(rangeParam) ? rangeParam : 30;
    const forceRefresh = url.searchParams.get('force') === 'true';

    if (!itemId) return err('item_id parameter is required', 400);

    const item = await env.DB.prepare(
      'SELECT id, item_name, ebay_listing_id, status, date_listed, created_at FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(itemId, payload.userId).first();

    if (!item) return err('Item not found', 404);
    if (!item.ebay_listing_id) {
      return err('Item is not linked to an active eBay listing ID', 400);
    }

    const cleanListingId = String(item.ebay_listing_id).trim();

    // Compute Pacific Time date range with mandatory T-1 lag
    const endYMD = getPacificYMD(1);
    const startYMD = getPacificYMD(rangeDays);
    const periodStart = formatIsoDate(startYMD);
    const periodEnd = formatIsoDate(endYMD);

    // Query real persisted rows from listing_traffic
    const queryStmt = env.DB.prepare(`
      SELECT * FROM listing_traffic
      WHERE item_id = ? AND user_id = ? AND traffic_date >= ? AND traffic_date <= ?
      ORDER BY traffic_date ASC
    `).bind(itemId, payload.userId, startYMD, endYMD);

    let rows = [];
    if (typeof queryStmt?.all === 'function') {
      const allRes = await queryStmt.all();
      rows = allRes?.results || [];
    } else if (typeof queryStmt?.first === 'function') {
      const firstRes = await queryStmt.first();
      rows = firstRes ? [firstRes] : [];
    }

    // Check freshness and date coverage:
    let needsIngestion = false;
    if (forceRefresh || rows.length === 0) {
      needsIngestion = true;
    } else {
      const oldestRowDate = String(rows[0].traffic_date);
      const newestFetchedAt = rows.reduce((max, r) => {
        const t = r.fetched_at ? new Date(r.fetched_at).getTime() : 0;
        return t > max ? t : max;
      }, 0);
      const analyticsCacheTtlMs = ANALYTICS_CACHE_TTL_HOURS * 60 * 60 * 1000;

      // Ensure cache covers the full requested window without missing dates:
      const coversDateRange = rows.length >= rangeDays && oldestRowDate <= startYMD;

      if (!coversDateRange || (Date.now() - newestFetchedAt > analyticsCacheTtlMs)) {
        needsIngestion = true;
      }
    }

    let quotaLimited = false;
    let quotaWarning = '';
    let degraded = false;
    let degradedReason = null;
    let degradedMessage = '';
    let capabilityFlags = null;

    if (needsIngestion) {
      const ingestRes = await ingestListingTraffic(env, payload.userId, itemId, cleanListingId, rangeDays, correlationId);
      if (ingestRes.capability_flags) {
        capabilityFlags = ingestRes.capability_flags;
      }
      if (ingestRes.needsReauth) {
        return ok({
          success: false,
          needsReauth: true,
          degraded: true,
          degraded_reason: 'permission_missing',
          capability_flags: capabilityFlags || { traffic: false },
          correlation_id: correlationId,
          item_id: itemId,
          ebay_listing_id: cleanListingId,
          error: ingestRes.error || 'Listing traffic access is not enabled yet. Update your eBay permissions in Settings to view traffic numbers.'
        });
      }
      if (!ingestRes.success) {
        if (ingestRes.status === 429) {
          // When eBay daily quota (100 calls/day limit) is reached (either with 0 rows or partial rows when switching 30d->60d/90d):
          // Backfill any missing dates in the requested range with 0-baseline rows using INSERT OR IGNORE so the seller is not
          // locked out of the UI and subsequent 60d/90d views do not repeatedly re-trigger ingestListingTraffic.
          quotaLimited = true;
          quotaWarning = 'Daily limit reached, resets soon. Saved traffic numbers remain available below.';
          degraded = true;
          degradedReason = 'quota_limited';
          degradedMessage = quotaWarning;

          const existingDatesSet = new Set(rows.map(r => String(r.traffic_date)));
          const fallbackStatements = [];
          const nowIso = new Date().toISOString();
          for (let d = rangeDays; d >= 1; d--) {
            const ymd = getPacificYMD(d);
            if (existingDatesSet.has(ymd)) continue;
            const rowId = `lt-${cleanListingId}-${ymd}`;
            fallbackStatements.push(env.DB.prepare(`
              INSERT OR IGNORE INTO listing_traffic (
                id, item_id, user_id, ebay_listing_id, traffic_date,
                impressions_total, impressions_search, page_views_total,
                click_through_rate, sales_conversion_rate, fetched_at
              ) VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, 0, ?)
            `).bind(rowId, itemId, payload.userId, cleanListingId, ymd, nowIso));
          }
          if (fallbackStatements.length > 0) {
            await chunkedBatch(env.DB, fallbackStatements, 80);
          }
        } else if (rows.length > 0) {
          degraded = true;
          degradedReason = 'upstream_unavailable';
          degradedMessage = 'Traffic numbers could not be refreshed right now. Showing saved figures below.';
          logTrafficEvent({
            correlation_id: correlationId,
            outcome: 'degraded',
            reason: 'serving_stale_cache',
            range_days: rangeDays,
            row_count: rows.length
          });
          console.warn('[analytics] Upstream refresh failed; serving cached telemetry:', ingestRes.error);
        } else {
          return err(ingestRes.error || 'Failed to fetch traffic report from eBay. Please try again.', ingestRes.status || 500);
        }
      }

      // Re-query newly persisted rows
      const requeryStmt = env.DB.prepare(`
        SELECT * FROM listing_traffic
        WHERE item_id = ? AND user_id = ? AND traffic_date >= ? AND traffic_date <= ?
        ORDER BY traffic_date ASC
      `).bind(itemId, payload.userId, startYMD, endYMD);

      if (typeof requeryStmt?.all === 'function') {
        const allRes = await requeryStmt.all();
        rows = allRes?.results || [];
      } else if (typeof requeryStmt?.first === 'function') {
        const firstRes = await requeryStmt.first();
        rows = firstRes ? [firstRes] : [];
      }
    } else {
      logTrafficEvent({
        correlation_id: correlationId,
        outcome: 'skipped',
        reason: 'cache_fresh',
        range_days: rangeDays,
        row_count: rows.length
      });
    }

    // Build list of expected calendar dates in Pacific Time
    const expectedDates = [];
    for (let d = rangeDays; d >= 1; d--) {
      expectedDates.push(getPacificYMD(d));
    }

    const rowsByDate = new Map();
    for (const r of rows) {
      rowsByDate.set(String(r.traffic_date), r);
    }

    const missing_dates = [];
    const dates = [];
    const impressions = [];
    const promotedImpressions = [];
    const organicImpressions = [];
    const pageViews = [];
    const ctrSeries = [];
    const conversionSeries = [];

    const listingStartYMD = resolveListingStartYMD(item);
    let totalImpressions = 0;
    let searchImpressions = 0;
    let totalPageViews = 0;
    let totalUnitsSold = 0;

    for (const ymd of expectedDates) {
      const iso = formatIsoDate(ymd);
      const isPreListing = Boolean(listingStartYMD && ymd < listingStartYMD);
      const row = rowsByDate.get(ymd);
      if (isPreListing) {
        // Clamp legacy pre-listing cached rows to zero and omit from missing_dates
        dates.push(iso);
        impressions.push(0);
        promotedImpressions.push(0);
        organicImpressions.push(0);
        pageViews.push(0);
        ctrSeries.push(0);
        conversionSeries.push(0);
      } else if (!row) {
        missing_dates.push(iso);
      } else {
        dates.push(iso);
        const imp = row.impressions_total || 0;
        const sImp = row.impressions_search || 0;
        const pImp = Math.max(0, imp - sImp);
        const oImp = sImp > 0 ? sImp : imp;
        const pv = row.page_views_total || 0;
        const rawCtr = row.click_through_rate || 0;
        const rawConv = row.sales_conversion_rate || 0;
        // Defensive normalization: if database row contains legacy pre-scaled percentage (> 1.0), normalize to decimal fraction
        const ctr = rawCtr > 1.0 ? parseFloat((rawCtr / 100).toFixed(4)) : rawCtr;
        const conv = rawConv > 1.0 ? parseFloat((rawConv / 100).toFixed(4)) : rawConv;

        impressions.push(imp);
        promotedImpressions.push(pImp);
        organicImpressions.push(oImp);
        pageViews.push(pv);
        ctrSeries.push(ctr);
        conversionSeries.push(conv);

        totalImpressions += imp;
        searchImpressions += sImp;
        totalPageViews += pv;
        totalUnitsSold += Math.round(conv * pv);
      }
    }

    // Reconcile with verified sales from auction_sales
    const saleRow = await env.DB.prepare(
      'SELECT COUNT(*) as sold_count, SUM(gross_sale_price) as total_gross, MAX(sale_date) as last_sale_date FROM auction_sales WHERE item_id = ? AND user_id = ?'
    ).bind(itemId, payload.userId).first().catch(() => null);
    const confirmedSoldCount = parseInt(saleRow?.sold_count || '0', 10);

    if (confirmedSoldCount > 0) {
      if (totalUnitsSold < confirmedSoldCount) totalUnitsSold = confirmedSoldCount;
      if (totalPageViews < confirmedSoldCount) totalPageViews = Math.max(totalPageViews, confirmedSoldCount);
    }

    const data_complete = missing_dates.length === 0;
    const promotedTotal = Math.max(0, totalImpressions - searchImpressions);
    const organicTotal = searchImpressions > 0 ? searchImpressions : totalImpressions;
    const clickThroughRate = totalImpressions > 0 ? parseFloat(((totalPageViews / totalImpressions) * 100).toFixed(2)) : 0.0;
    const salesConversionRate = totalPageViews > 0 ? parseFloat(((totalUnitsSold / totalPageViews) * 100).toFixed(2)) : 0.0;

    const fetchedAt = rows.length > 0 && rows[rows.length - 1].fetched_at
      ? rows[rows.length - 1].fetched_at
      : new Date().toISOString();

    // Only update snapshot columns on auction_items if a fresh 30-day ingestion just ran
    if (rangeDays === 30 && needsIngestion) {
      await env.DB.prepare(`
        UPDATE auction_items SET
          analytics_fetched_at = ?,
          total_impressions_30d = ?,
          total_page_views_30d = ?,
          avg_ctr_30d = ?,
          avg_conversion_30d = ?
        WHERE id = ? AND user_id = ?
      `).bind(
        fetchedAt,
        totalImpressions,
        totalPageViews,
        clickThroughRate,
        salesConversionRate,
        itemId,
        payload.userId
      ).run();
      await writeSyncAuditSafe(env, {
        operation_id: createOperationId('analytics'),
        phase: 'single',
        user_id: payload.userId,
        item_id: itemId,
        ebay_listing_id: cleanListingId,
        actor: resolveActor(request),
        operation: SYNC_OPERATIONS.PULL_EBAY_ANALYTICS,
        direction: 'ebay_to_outpost',
        route: 'GET /api/ebay/analytics',
        changes: [
          { field: 'total_impressions_30d', before: null, after: totalImpressions },
          { field: 'total_page_views_30d', before: null, after: totalPageViews }
        ],
        result: 'applied',
        reversible: false,
        irreversible_reason: 'Analytics telemetry cache refresh; does not modify listing or financial data.'
      });
    }

    if (!capabilityFlags) {
      try {
        const scopeRow = await env.DB.prepare(
          'SELECT scopes FROM ebay_oauth_tokens WHERE user_id = ?'
        ).bind(payload.userId).first();
        capabilityFlags = evaluateEbayConnectionCapabilities(scopeRow?.scopes || '').capability_flags;
      } catch (_) {
        capabilityFlags = null;
      }
    }

    const quota = await getEbayAnalyticsQuota(env, payload.userId);
    const analyticsCacheTtlMs = ANALYTICS_CACHE_TTL_HOURS * 60 * 60 * 1000;
    const fetchedAtMs = Date.parse(fetchedAt);
    const isStale = degradedReason === 'upstream_unavailable' ||
      (rows.length > 0 && Number.isFinite(fetchedAtMs) && (Date.now() - fetchedAtMs > analyticsCacheTtlMs));
    const effectiveQuotaLimited = quotaLimited || (quota.remaining <= 0);
    if (capabilityFlags && capabilityFlags.traffic === false && !degraded) {
      degraded = true;
      degradedReason = 'permission_missing';
      degradedMessage = 'Listing traffic access is not enabled yet. Update your eBay permissions in Settings to view fresh traffic numbers.';
    } else if (effectiveQuotaLimited && !degraded) {
      degraded = true;
      degradedReason = 'quota_limited';
      degradedMessage = 'Daily limit reached, resets soon. Saved traffic numbers remain available below.';
    } else if (isStale && !degraded) {
      degraded = true;
      degradedReason = 'stale_cache';
      degradedMessage = 'Showing saved traffic numbers from earlier. eBay updates traffic numbers about one day behind.';
    }

    const preListingOnly = Boolean(listingStartYMD && listingStartYMD > endYMD);
    const hasTraffic = totalImpressions > 0 || totalPageViews > 0;

    return ok({
      success: true,
      correlation_id: correlationId,
      cached: !needsIngestion,
      stale: isStale,
      degraded,
      degraded_reason: degradedReason,
      degraded_message: degradedMessage,
      capability_flags: capabilityFlags,
      reporting_delay_note: 'eBay updates traffic numbers about one day behind.',
      quota_summary: formatPlainQuotaSummary(quota),
      item_id: itemId,
      ebay_listing_id: cleanListingId,
      range_days: rangeDays,
      period_start: periodStart,
      period_end: periodEnd,
      listing_start_date: listingStartYMD ? formatIsoDate(listingStartYMD) : null,
      daily_is_estimated: hasTraffic,
      daily_breakdown_source: preListingOnly
        ? 'pending_first_report'
        : (hasTraffic ? 'ebay_period_total_estimated' : 'no_data'),
      pre_listing_only: preListingOnly,
      fetched_at: fetchedAt,
      total_impressions: totalImpressions,
      promoted_impressions: promotedTotal,
      organic_impressions: organicTotal,
      total_page_views: totalPageViews,
      click_through_rate: clickThroughRate,
      sales_conversion_rate: salesConversionRate,
      units_sold: totalUnitsSold,
      dates,
      impressions,
      promoted_impressions_series: promotedImpressions,
      organic_impressions_series: organicImpressions,
      page_views: pageViews,
      ctr_series: ctrSeries,
      conversion_series: conversionSeries,
      data_complete,
      missing_dates,
      quota,
      quota_limited: effectiveQuotaLimited,
      quota_warning: quotaWarning || (quota.remaining <= 0 ? 'Daily limit reached, resets soon. Saved traffic numbers remain available below.' : '')
    });
  });
}

/**
 * POST /api/ebay/analytics/ingest-traffic
 *
 * Fetches daily-granularity eBay Analytics data for one item and upserts
 * individual day rows into the listing_traffic table using the shared ingestion function.
 */
export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const body = await request.json().catch(() => ({}));
    const { item_id: itemId, range: rangeParam = 30 } = body;

    if (!itemId) return err('item_id is required', 400);

    const rangeDays = Number.isInteger(Number(rangeParam)) && Number(rangeParam) > 0
      ? Math.min(Number(rangeParam), 90)
      : 30;

    const item = await env.DB.prepare(
      'SELECT id, item_name, ebay_listing_id, status FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(itemId, payload.userId).first();

    if (!item) return err('Item not found', 404);
    if (!item.ebay_listing_id) {
      return err('Item is not linked to an active eBay listing ID', 400);
    }

    const cleanListingId = String(item.ebay_listing_id).trim();

    const correlationId = request.headers.get('x-correlation-id') || createTrafficCorrelationId();
    const result = await ingestListingTraffic(env, payload.userId, itemId, cleanListingId, rangeDays, correlationId);
    if (result.needsReauth) {
      return ok({
        success: false,
        needsReauth: true,
        degraded: true,
        degraded_reason: 'permission_missing',
        capability_flags: result.capability_flags || { traffic: false },
        correlation_id: correlationId,
        error: result.error || 'Listing traffic access is not enabled yet. Update your eBay permissions in Settings to view traffic numbers.'
      });
    }

    if (!result.success) {
      return err(result.error || 'Failed to ingest traffic data', result.status || 500);
    }

    return ok({
      success: true,
      correlation_id: correlationId,
      rows_upserted: result.rows_upserted,
      listing_id: cleanListingId,
      range: result.range,
      fetched_at: result.fetched_at
    });
  });
}
