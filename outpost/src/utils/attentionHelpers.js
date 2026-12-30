/**
 * attentionHelpers.js - Pure formatting and matching helpers for Attention Queue cards
 * and the Unmatched Paid eBay Order fix modal.
 * Pure ESM (zero React/DOM imports) so Node unit tests can import directly.
 */

import { DISPLAY_TIMEZONE, formatEasternDateTime, parseUtcDate } from './dateFormat.js';
import { fmtCurrency } from './formulaPreview.js';
import { resolveGuidedFixTarget } from './completenessFixMap.js';
import { resolveDefaultItemCondition } from './itemCategories.js';
import { mapReconcileFieldToSection, SECTION_BY_KEY } from './listingSections.js';

export const EVIDENCE_SKIP_KEYS = new Set([
  'items', 'pair', 'clears_when', 'grouped', 'bulk_edit_supported',
  'candidate_only', 'never_auto_merge', 'dismiss_snapshot',
  'last_member_cleared', 'source', 'safeguard', 'mode', 'image_url', 'deep_link',
  'tab', 'summary', 'count', 'threshold_days', 'item_landed', 'buyer_handle',
  'conflict_details', 'conflict_signature', 'first_conflict_sku'
]);

export const EVIDENCE_HUMAN_ORDER = [
  'title_snapshot',
  'item_name',
  'ebay_title',
  'sku',
  'gross_sale_price',
  'gross_item_amount',
  'buyer_shipping_amount',
  'claim_amount',
  'refund_amount',
  'offer_price',
  'price',
  'buyer_total_price',
  'landed_cost',
  'item_landed',
  'current_list_price',
  'ebay_price',
  'outpost_price',
  'fb_list_price',
  'fb_floor_price',
  'fb_sold_price',
  'floor',
  'floor_price',
  'suggested_price',
  'recorded_platform_fees',
  'ebay_final_value_fee',
  'recorded_shipping_cost',
  'ebay_shipping_label_cost',
  'platform',
  'sale_platform',
  'sale_date',
  'order_created_at',
  'ship_by_date',
  'response_due_at',
  'expires_at'
];

export const EVIDENCE_ID_KEYS = new Set([
  'ebay_listing_id',
  'ebay_order_id',
  'sale_id',
  'case_id',
  'offer_id',
  'run_id',
  'last_run_id',
  'snapshot_id',
  'item_id'
]);

export const EVIDENCE_CURRENCY_KEYS = new Set([
  'gross_sale_price',
  'gross_item_amount',
  'buyer_shipping_amount',
  'claim_amount',
  'refund_amount',
  'offer_price',
  'price',
  'buyer_total_price',
  'landed_cost',
  'item_landed',
  'current_list_price',
  'ebay_price',
  'outpost_price',
  'fb_list_price',
  'fb_floor_price',
  'fb_sold_price',
  'floor',
  'floor_price',
  'suggested_price',
  'recorded_platform_fees',
  'ebay_final_value_fee',
  'recorded_shipping_cost',
  'ebay_shipping_label_cost',
  'benchmark',
  'net_profit_now',
  'net_profit_at_suggested',
  'shortfall'
]);

export const EVIDENCE_LABEL_OVERRIDES = Object.freeze({
  title_snapshot: 'Item',
  item_name: 'Item Name',
  ebay_title: 'eBay Title',
  sku: 'SKU',
  gross_item_amount: 'Item Price',
  gross_sale_price: 'Sale Price',
  buyer_shipping_amount: 'Buyer Shipping',
  order_created_at: 'Order Date',
  ebay_listing_id: 'eBay Listing ID',
  ebay_order_id: 'eBay Order ID',
  sale_id: 'Sale ID',
  sale_date: 'Sale Date',
  ship_by_date: 'Ship By',
  recorded_platform_fees: 'Recorded Fees',
  ebay_final_value_fee: 'eBay Fees',
  recorded_shipping_cost: 'Recorded Shipping',
  ebay_shipping_label_cost: 'eBay Label Cost',
  price: 'List Price',
  buyer_total_price: 'Buyer Total (List + Ship)',
  landed_cost: 'Landed Cost (COGS)',
  floor: 'Break-Even Floor'
});

function evidenceSortRank(key) {
  const humanIdx = EVIDENCE_HUMAN_ORDER.indexOf(key);
  if (humanIdx !== -1) return humanIdx;
  if (EVIDENCE_ID_KEYS.has(key)) return 1000 + Array.from(EVIDENCE_ID_KEYS).indexOf(key);
  return 500;
}

const READINESS_RULE_DEFAULTS = Object.freeze({
  listing_specifics_incomplete: [],
  missing_ebay_title: ['missing_ebay_title', 'title_too_long', 'title_short'],
  outpost_description_empty_ebay_present: ['description_empty', 'description_short'],
  missing_package_weight_dims: ['missing_weight_oz', 'missing_package_dims'],
  missing_storage_location: ['storage_location'],
  missing_cert_on_signed: ['missing_cert_number', 'coa_unconfirmed'],
  cert_unverified_aged: ['cert_unverified', 'coa_unconfirmed']
});

const DETAILS_GUIDED_FIX_RULES = new Set([
  'listed_photos_under_4',
  'photo_url_broken',
  'photo_duplicate_across_items',
  'photo_ebay_parity_drift',
  'photo_hologram_mismatch',
  'cert_or_auth_reconcile_mismatch'
]);

const COMPS_DIRECT_RULES = new Set([
  'price_above_market',
  'price_below_market',
  'comp_snapshot_stale',
  'aging_listed_180d',
  'aging_listed_90d'
]);

const FINANCIAL_GUIDED_FIX_RULES = new Set([
  'price_below_floor',
  'price_zero_or_missing'
]);

const SALE_VIEW_RULES = new Set([
  'sale_fee_discrepancy'
]);

const LISTING_DIRECT_RULES = new Set([
  'listed_without_ebay_id',
  'sold_outpost_active_ebay',
  'ebay_active_zero_qty',
  'outpost_listed_missing_on_ebay'
]);

function isListingDirectRule(key) {
  return (
    LISTING_DIRECT_RULES.has(key) ||
    key.startsWith('status_mismatch_') ||
    key.startsWith('cross_list_') ||
    key.startsWith('fb_listing_') ||
    key.startsWith('duplicate_')
  );
}

/**
 * Maps an Attention Queue rule key + affected row/item evidence to an Item Modal
 * deep-link target (tab, highlighted completeness deduction codes, optional initial fix guide).
 * @param {string} rule
 * @param {object} [rowOrItem]
 * @returns {{ tab: string, highlightDeductionCodes: string[], initialFixGuide: object|null }}
 */
export function resolveAttentionOpenTarget(rule, rowOrItem = {}) {
  const key = String(rule || '').trim();
  const row = rowOrItem && typeof rowOrItem === 'object' ? rowOrItem : {};

  if (Object.prototype.hasOwnProperty.call(READINESS_RULE_DEFAULTS, key)) {
    const highlightDeductionCodes = key === 'listing_specifics_incomplete'
      ? (Array.isArray(row.missing_codes)
        ? Array.from(new Set(row.missing_codes.map(c => String(c || '').trim()).filter(Boolean)))
        : [])
      : [...READINESS_RULE_DEFAULTS[key]];
    return {
      tab: 'readiness',
      highlightDeductionCodes,
      initialFixGuide: null
    };
  }

  if (DETAILS_GUIDED_FIX_RULES.has(key)) {
    const isUnder4 = key === 'listed_photos_under_4';
    return {
      tab: 'details',
      highlightDeductionCodes: isUnder4 ? ['photos_under_4', 'missing_photos'] : [],
      initialFixGuide: resolveGuidedFixTarget(isUnder4 ? 'photos_under_4' : key)
    };
  }

  if (isListingDirectRule(key)) {
    return {
      tab: 'listing',
      highlightDeductionCodes: [],
      initialFixGuide: null
    };
  }

  if (COMPS_DIRECT_RULES.has(key)) {
    return {
      tab: 'listing',
      highlightDeductionCodes: [],
      initialFixGuide: null
    };
  }

  if (FINANCIAL_GUIDED_FIX_RULES.has(key)) {
    return {
      tab: 'listing',
      highlightDeductionCodes: [],
      initialFixGuide: resolveGuidedFixTarget(key)
    };
  }

  if (SALE_VIEW_RULES.has(key)) {
    return {
      tab: 'listing',
      highlightDeductionCodes: [],
      initialFixGuide: null
    };
  }

  if (key === 'reconcile_conflict_or_error') {
    const conflictField = String(row.field || '').toLowerCase();
    if (['cert_number', 'authenticator'].includes(conflictField)) {
      return {
        tab: 'details',
        highlightDeductionCodes: [],
        initialFixGuide: null
      };
    }
    const sectionKey = mapReconcileFieldToSection(conflictField);
    const sectionMeta = sectionKey ? SECTION_BY_KEY[sectionKey] : null;
    return {
      tab: 'listing',
      highlightDeductionCodes: [],
      initialFixGuide: sectionMeta
        ? {
            code: `reconcile_conflict_${sectionKey}`,
            tab: 'listing',
            anchorId: sectionMeta.anchorId,
            title: `Resolve ${sectionMeta.title} conflict`,
            instructions: 'Compare Outpost copy vs live eBay copy and choose Use Outpost, Use eBay, Pull section, or Push section.',
            actionType: 'focus_input'
          }
        : null
    };
  }

  return {
    tab: 'pricing',
    highlightDeductionCodes: [],
    initialFixGuide: null
  };
}

/**
 * Extracts normalized actionable card display fields (item name, SKU, reason,
 * current vs target value, retained dismiss/snooze reason, and in-app Fix now label).
 */
export function resolveActionableCardMeta(item = {}) {
  const ev = item?.evidence && typeof item.evidence === 'object' ? item.evidence : {};
  const rule = String(item?.rule || '');
  const sku = ev.sku || item?.sku || null;
  const itemName = ev.item_name || item?.item_name || null;
  let reason = ev.reason || ev.summary || null;
  let currentValue = ev.current_value || null;
  let targetValue = ev.target_value || null;

  if (!reason) {
    if (rule === 'listed_photos_under_4') {
      const cnt = Number(ev.photo_count ?? 0);
      reason = cnt === 0
        ? 'No photos attached to this active listing.'
        : `Only ${cnt} photo(s) attached (4+ recommended for buyer trust and search rank).`;
    } else if (rule === 'aging_listed_180d' || rule === 'aging_listed_90d') {
      reason = ev.clears_when || 'Listed item is aging without selling; review price or refresh listing.';
    } else if (rule === 'price_above_market' || rule === 'price_below_market') {
      reason = ev.delta_pct != null
        ? `Priced ${Number(ev.delta_pct) > 0 ? '+' : ''}${ev.delta_pct}% vs recent market comps.`
        : 'Listed price is outside recent market comp band.';
    } else if (rule === 'listing_specifics_incomplete') {
      reason = ev.clears_when || 'Add missing category, required item specifics, or photos.';
    } else if (rule === 'comp_snapshot_stale') {
      reason = ev.clears_when || 'Refresh pricing comps for $25+ listed items.';
    }
  }

  if (!currentValue) {
    if (rule === 'listed_photos_under_4') currentValue = `${Number(ev.photo_count ?? 0)} photo(s)`;
    else if (ev.price != null && (rule === 'price_above_market' || rule === 'price_below_market')) currentValue = fmtCurrency(Number(ev.price));
    else if (ev.days_listed != null) currentValue = `${ev.days_listed}d listed`;
    else if (ev.count != null) currentValue = `${ev.count} item(s)`;
  }

  if (!targetValue) {
    if (rule === 'listed_photos_under_4') targetValue = '4+ photos';
    else if (ev.suggested_price != null && (rule === 'price_above_market' || rule === 'price_below_market')) targetValue = fmtCurrency(Number(ev.suggested_price));
    else if (rule === 'aging_listed_180d') targetValue = 'Reprice or relist (<=180d)';
    else if (rule === 'aging_listed_90d') targetValue = 'Reprice or refresh (<=90d)';
    else if (rule === 'listing_specifics_incomplete') targetValue = 'Complete specifics';
    else if (rule === 'comp_snapshot_stale') targetValue = 'Fresh comps (<=30d)';
  }

  const retainedReason = item?.dismissed_reason || ev.snooze_reason || ev.last_dismiss_reason || ev.last_snooze_reason || null;

  let fixLabel = 'Fix now';
  if (rule === 'listed_photos_under_4') fixLabel = 'Fix now: Add photos';
  else if (rule === 'listing_specifics_incomplete') fixLabel = 'Fix now: Edit specifics';
  else if (rule === 'comp_snapshot_stale') fixLabel = 'Fix now: Refresh comps';
  else if (rule === 'price_above_market' || rule === 'price_below_market' || rule === 'aging_listed_90d' || rule === 'aging_listed_180d') {
    fixLabel = 'Fix now: Review price';
  }

  return {
    itemName,
    sku,
    reason,
    currentValue,
    targetValue,
    retainedReason,
    fixLabel
  };
}

/**
 * Builds the deep link URL path for Sales Log > Fees & Payouts with optional sale_id focus.
 * @param {string|null|undefined} saleId
 * @returns {string}
 */
export function buildFeesDeepLink(saleId) {
  const clean = String(saleId || '').trim();
  return clean ? `sales?tab=fees&sale_id=${encodeURIComponent(clean)}` : 'sales?tab=fees';
}

/**
 * Returns true when an item object is a partial deep-link stub (e.g. { id, sku })
 * that lacks hydrated core record fields.
 * @param {object|null|undefined} item
 * @returns {boolean}
 */
export function isPartialItemStub(item) {
  if (!item || typeof item !== 'object') return true;
  return (
    !String(item.item_name || '').trim() &&
    !String(item.status || '').trim() &&
    !String(item.created_at || '').trim()
  );
}

/**
 * Unwraps a getItem() response (wrapped { item, sale, reconciliation } or raw item)
 * and normalizes unpacked attributes and derived flags to match Inventory rows.
 * Returns null if no valid item record with an id is present.
 * @param {object|null|undefined} res
 * @returns {object|null}
 */
export function unwrapHydratedItemResponse(res) {
  if (!res || typeof res !== 'object') return null;
  const raw = (res.item && typeof res.item === 'object' && !Array.isArray(res.item))
    ? res.item
    : (res.id ? res : null);
  if (!raw || !raw.id) return null;

  let parsedAttrs = {};
  if (typeof raw.attributes === 'string') {
    try {
      const parsed = JSON.parse(raw.attributes);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        parsedAttrs = parsed;
      }
    } catch (_) {}
  } else if (raw.attributes && typeof raw.attributes === 'object' && !Array.isArray(raw.attributes)) {
    parsedAttrs = raw.attributes;
  }

  let imageUrl = raw.image_url || null;
  if (!imageUrl) {
    if (parsedAttrs.ebay_image_url) {
      imageUrl = parsedAttrs.ebay_image_url;
    } else if (parsedAttrs.image_url) {
      imageUrl = parsedAttrs.image_url;
    } else if (parsedAttrs.image_urls) {
      const imgs = Array.isArray(parsedAttrs.image_urls)
        ? parsedAttrs.image_urls
        : (() => { try { return JSON.parse(parsedAttrs.image_urls); } catch (_) { return []; } })();
      if (Array.isArray(imgs) && imgs[0]) imageUrl = imgs[0];
    }
  }

  const isAmazon = Boolean(
    raw.is_amazon ||
    (typeof raw.invoice_ref === 'string' && raw.invoice_ref.startsWith('AMAZON-'))
  );
  const asin = raw.asin || parsedAttrs.asin || null;
  const orderId = raw.order_id || parsedAttrs.order_id || null;
  let isVineScout = Boolean(
    raw.is_vinescout ||
    parsedAttrs.is_vinescout ||
    parsedAttrs.source === 'amazon_vinescout'
  );
  if (isAmazon || ((asin || orderId) && parsedAttrs.is_vinescout !== false && raw.is_vinescout !== false)) {
    isVineScout = true;
  }

  const resolvedCondition =
    raw.item_condition ||
    raw.condition ||
    parsedAttrs.condition ||
    resolveDefaultItemCondition({ ...raw, invoice_ref: raw.invoice_ref }) ||
    null;

  const sale = res.sale ?? raw.sale ?? null;
  const reconciliation = res.reconciliation ?? raw.reconciliation ?? null;

  return {
    ...parsedAttrs,
    ...raw,
    asin,
    order_id: orderId,
    image_url: imageUrl,
    item_condition: resolvedCondition,
    condition: resolvedCondition,
    cert_verified: Boolean(raw.cert_verified || parsedAttrs.cert_verified),
    cert_verified_at: raw.cert_verified_at || parsedAttrs.cert_verified_at || null,
    is_amazon: isAmazon,
    is_vinescout: isVineScout,
    ...(sale ? { sale } : {}),
    ...(reconciliation ? { reconciliation } : {})
  };
}

export function getEbayItemUrl(ebayListingId) {
  const id = String(ebayListingId ?? '').trim();
  if (!/^\d{8,15}$/.test(id)) return null;
  return `https://www.ebay.com/itm/${id}`;
}

export function formatEvidenceEntries(evidence, options = {}) {
  if (!evidence || typeof evidence !== 'object') return [];
  const skipHeaderDuplicates = Boolean(options?.skipHeaderDuplicates);
  return Object.entries(evidence)
    .filter(([k, v]) => {
      if (EVIDENCE_SKIP_KEYS.has(k)) return false;
      if (skipHeaderDuplicates && (k === 'sku' || k === 'item_name')) return false;
      return v !== null && v !== undefined && v !== '' && typeof v !== 'object';
    })
    .sort(([a], [b]) => evidenceSortRank(a) - evidenceSortRank(b))
    .slice(0, 14)
    .map(([k, v]) => {
      let value;
      if (EVIDENCE_CURRENCY_KEYS.has(k) && Number.isFinite(Number(v))) {
        value = fmtCurrency(Number(v));
      } else if (k.endsWith('_at') || k === 'refresh_token_exp' || k === 'resets_at' || k === 'ship_by_date') {
        value = formatEasternDateTime(String(v));
      } else if (typeof v === 'boolean') {
        value = v ? 'Yes' : 'No';
      } else {
        value = String(v);
      }
      return {
        key: k,
        label: EVIDENCE_LABEL_OVERRIDES[k] || k.replace(/_/g, ' '),
        value
      };
    });
}

/**
 * Formats an ISO/SQLite UTC timestamp into a YYYY-MM-DD value in America/New_York
 * for HTML <input type="date"> fields.
 */
export function toEasternDateInputValue(rawTimestamp, nowMs = Date.now()) {
  const s = String(rawTimestamp || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const parsed = parseUtcDate(s) || new Date(nowMs);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: DISPLAY_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(parsed);
  const year = parts.find(p => p.type === 'year')?.value;
  const month = parts.find(p => p.type === 'month')?.value;
  const day = parts.find(p => p.type === 'day')?.value;
  if (year && month && day) return `${year}-${month}-${day}`;
  return new Date(nowMs).toISOString().split('T')[0];
}

function daysDiffYmd(ymdA, ymdB) {
  if (!ymdA || !ymdB) return Infinity;
  const a = new Date(`${String(ymdA).slice(0, 10)}T12:00:00Z`).getTime();
  const b = new Date(`${String(ymdB).slice(0, 10)}T12:00:00Z`).getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Infinity;
  return Math.abs(a - b) / (24 * 60 * 60 * 1000);
}

/**
 * Selects the smartest default tab for FixUnmatchedOrderModal:
 * 1. 'existing_item' if a non-Sold inventory item matches ebay_listing_id, item_id, or sku.
 * 2. 'link_sale' if an unlinked sale closely matches gross price (<= $0.05) and date (<= 7d).
 * 3. 'create_and_record' otherwise (e.g. item sold on eBay that was never entered in Outpost).
 */
export function selectDefaultUnmatchedOrderTab(evidence = {}, activeItems = [], sales = []) {
  const ev = evidence || {};
  const targetListingId = String(ev.ebay_listing_id || '').trim();
  const targetItemId = String(ev.item_id || '').trim();
  const targetSku = String(ev.sku || '').trim().toLowerCase();
  const targetGross = Number(ev.gross_item_amount);
  const targetDateYmd = ev.order_created_at ? toEasternDateInputValue(ev.order_created_at) : null;

  const nonSoldItems = (Array.isArray(activeItems) ? activeItems : []).filter(
    it => it && String(it.status || '').toLowerCase() !== 'sold'
  );

  let matchedItem = null;
  if (targetListingId) {
    matchedItem = nonSoldItems.find(it => String(it.ebay_listing_id || '').trim() === targetListingId) || null;
  }
  if (!matchedItem && targetItemId) {
    matchedItem = nonSoldItems.find(it => String(it.id || '').trim() === targetItemId) || null;
  }
  if (!matchedItem && targetSku) {
    matchedItem = nonSoldItems.find(it => String(it.sku || '').trim().toLowerCase() === targetSku) || null;
  }

  const allSales = Array.isArray(sales) ? sales : [];
  const listingIdTakenBySoldItem = Boolean(
    targetListingId &&
    allSales.some(s => String(s?.ebay_listing_id || '').trim() === targetListingId)
  );

  if (matchedItem) {
    return {
      defaultTab: 'existing_item',
      matchedItem,
      matchedSale: null,
      listingIdTakenBySoldItem
    };
  }

  const unlinkedSales = allSales.filter(s => s && !String(s.ebay_order_id || '').trim());
  let matchedSale = null;
  if (Number.isFinite(targetGross) && targetGross > 0 && unlinkedSales.length > 0) {
    const candidates = unlinkedSales
      .map(s => {
        const priceDiff = Math.abs(Number(s.gross_sale_price || 0) - targetGross);
        const dateDiff = targetDateYmd ? daysDiffYmd(s.sale_date, targetDateYmd) : 0;
        const isEbay = String(s.platform || '').toLowerCase().includes('ebay');
        return { sale: s, priceDiff, dateDiff, isEbay };
      })
      .filter(c => c.priceDiff <= 0.05 && c.dateDiff <= 7)
      .sort((a, b) => {
        if (a.isEbay !== b.isEbay) return a.isEbay ? -1 : 1;
        if (a.priceDiff !== b.priceDiff) return a.priceDiff - b.priceDiff;
        return a.dateDiff - b.dateDiff;
      });
    if (candidates.length > 0) {
      matchedSale = candidates[0].sale;
    }
  }

  if (matchedSale) {
    return {
      defaultTab: 'link_sale',
      matchedItem: null,
      matchedSale,
      listingIdTakenBySoldItem
    };
  }

  return {
    defaultTab: 'create_and_record',
    matchedItem: null,
    matchedSale: null,
    listingIdTakenBySoldItem
  };
}

/**
 * Extracts the remaining affected stale comp item count from an Attention Queue response.
 * Returns null if queueItems is not an array.
 */
export function extractStaleCompsCount(queueItems) {
  if (!Array.isArray(queueItems)) return null;
  const staleGroup = queueItems.find(
    it => it && it.rule === 'comp_snapshot_stale' && it.status !== 'resolved'
  );
  if (!staleGroup) return 0;
  const ev = staleGroup.evidence || {};
  if (Array.isArray(ev.items)) return ev.items.length;
  if (ev.count != null && Number.isFinite(Number(ev.count))) return Number(ev.count);
  return null;
}

/**
 * Orchestrates the "Refresh market comps" button workflow on the Attention Queue:
 *   1. Refreshes the stalest batch via POST /api/v1/comps/refresh-batch.
 *   2. Runs d1_only Attention detection when any items refreshed or returned cached.
 *   3. Reloads the Attention Queue and extracts the remaining stale count.
 *   4. Surfaces clear non-blocking status, partial, or error feedback (both inline and banner).
 */
export async function runCompRefreshFlow({
  refreshBatchComps,
  runAttentionDetection,
  loadQueue,
  setRefreshing,
  setBanner,
  setError,
  setFeedback
}) {
  setRefreshing?.(true);
  setError?.('');
  setBanner?.(null);
  setFeedback?.({
    type: 'progress',
    message: 'Refreshing up to 10 stalest items via eBay Browse API...'
  });

  try {
    const res = await refreshBatchComps({ mode: 'stalest' });
    const refreshed = Number(res?.refreshed ?? 0);
    const cached = Number(res?.cached ?? 0);
    const failed = Number(res?.failed ?? 0);
    const skippedCount = Array.isArray(res?.skipped_budget) ? res.skipped_budget.length : 0;
    const subrequests = Number(res?.subrequest_count ?? 0);

    // Every item in the batch failed (zero refreshed and zero cached)
    if (refreshed === 0 && cached === 0 && failed > 0) {
      const firstErr = Array.isArray(res?.results)
        ? res.results.find(r => r && !r.ok && r.error)?.error
        : '';
      const message = `Comp refresh failed for all ${failed} item(s) (${subrequests} subrequests).${firstErr ? ` ${firstErr}` : ''}`;
      setFeedback?.({ type: 'error', message });
      setError?.(message);
      return { ok: false, type: 'error', message, remainingCount: null };
    }

    let attentionWarning = '';
    if (refreshed > 0 || cached > 0) {
      try {
        await runAttentionDetection({ mode: 'd1_only' });
      } catch (attErr) {
        attentionWarning = attErr?.message || 'Attention re-run failed.';
      }
    }

    const reloaded = await loadQueue?.();
    const remainingCount = extractStaleCompsCount(reloaded?.items);

    const parts = [`Refreshed ${refreshed} item(s)`];
    if (cached > 0) parts.push(`${cached} already cached`);
    if (failed > 0) parts.push(`${failed} failed`);
    if (skippedCount > 0) parts.push(`${skippedCount} skipped (subrequest budget)`);

    let message = `${parts.join(', ')} via Browse API (${subrequests} subrequests).`;
    if (remainingCount === 0) {
      message += ' All stale pricing comps cleared.';
    } else if (remainingCount != null) {
      message += ` ${remainingCount} stale item(s) remaining.`;
    }
    if (attentionWarning) {
      message += ` Queue refresh failed: ${attentionWarning}`;
    }

    const isWarning = failed > 0 || skippedCount > 0 || Boolean(attentionWarning) || (refreshed === 0 && cached === 0);
    const type = isWarning ? 'warning' : 'success';
    setFeedback?.({ type, message });
    setBanner?.({ type, message });
    return { ok: true, type, message, remainingCount };
  } catch (e) {
    const message = e?.message || 'Batch comp refresh failed.';
    setFeedback?.({ type: 'error', message });
    setError?.(message);
    return { ok: false, type: 'error', message, remainingCount: null };
  } finally {
    setRefreshing?.(false);
  }
}
