import { requireAuth, withAuth, ok, err, isValidPrefixedId } from '../../utils/guard.js';
import { getEbayUserToken, fetchCanonicalInventorySnapshots, fetchEbayRecentOrders } from './tokenHelper.js';
import { SYNC_OPERATIONS, canonicalizeSyncFieldName, checkDuplicateItemConflicts } from '../../utils/syncModel.js';
import { resolveActor, createOperationId, writeSyncAudit } from '../../utils/syncAudit.js';
import { stampPipelineFreshness } from '../../utils/syncLogger.js';
import {
  PULL_ALLOWED_DIRECT_FIELDS,
  parseAttributesObject,
  buildOutpostComparableState,
  buildEbayComparableState,
  buildPullPreview,
  fetchLiveEbayState
} from '../../utils/syncPreview.js';
import {
  SNAPSHOT_FIELDS,
  PUSH_SUPPORTED_SNAPSHOT_FIELDS,
  compareThreeWay,
  buildEstablishBaselineStatement,
  buildAdvanceBaselineStatement,
  isValidSnapshotField
} from '../../utils/syncSnapshot.js';
import { runAttentionDetection } from '../../utils/attentionEngine.js';
import { toIsoUtc, parseUtcDate } from '../../../src/utils/dateFormat.js';
import { validateAspectSemantics, classifySemanticAspectRemovals } from '../../../src/utils/aiGuardrails.js';
import {
  resolveEffectiveItemBrand,
  isBrandRequiredByCategory,
  stripPlaceholderBrandFromAspects
} from '../../utils/ebayAspects.js';

/**
 * AI-008 Issue 13: Splits push_available rows into safe additions, placeholder removals,
 * warnings, and known_non_persistence_only. Primary buckets are mutually exclusive and
 * sum strictly to total.
 */
export function computePushAvailableBreakdown(pushRows = []) {
  const rows = Array.isArray(pushRows) ? pushRows : [];
  let safeAdditionsFlagged = 0;
  let placeholderRemovalsFlagged = 0;
  let warningsFlagged = 0;
  let nonPersistentOnlyFlagged = 0;
  const primary = {
    safe_additions: 0,
    placeholder_removals: 0,
    warnings: 0,
    known_non_persistence_only: 0
  };
  for (const row of rows) {
    const fs = row?.field_summary || row?.diff?.field_summary || null;
    const cls = fs?.classification || row?.diff?.classification || {};
    const warnList = Array.isArray(cls.warnings) ? cls.warnings : [];
    const phRemovals = Array.isArray(cls.placeholder_removals) ? cls.placeholder_removals : [];
    const npList = Array.isArray(cls.known_non_persistence) ? cls.known_non_persistence : [];
    const pushFields = Array.isArray(fs?.push_fields) ? fs.push_fields : [];
    const hasPolluted = warnList.some(w =>
      w?.code === 'SEMANTIC_SPORT_POLLUTION' ||
      w?.code === 'SEMANTIC_TEAM_POLLUTION' ||
      w?.code === 'SEMANTIC_LEAGUE_AS_SPORT'
    );
    const hasWarnings = warnList.length > 0 || hasPolluted;
    const hasPlaceholder = phRemovals.length > 0;
    const isNonPersistentOnly = npList.length > 0 && pushFields.every(f => f === 'condition_description') && !hasPlaceholder && !hasWarnings;

    if (hasWarnings) warningsFlagged++;
    if (hasPlaceholder) placeholderRemovalsFlagged++;
    if (isNonPersistentOnly) nonPersistentOnlyFlagged++;
    if (!hasWarnings && !isNonPersistentOnly) safeAdditionsFlagged++;

    if (hasWarnings) primary.warnings++;
    else if (isNonPersistentOnly) primary.known_non_persistence_only++;
    else if (hasPlaceholder) primary.placeholder_removals++;
    else primary.safe_additions++;
  }
  return {
    total: rows.length,
    safe_additions: primary.safe_additions,
    placeholder_removals: primary.placeholder_removals,
    warnings: primary.warnings,
    known_non_persistence_only: primary.known_non_persistence_only,
    flagged_counts: {
      safe_additions: safeAdditionsFlagged,
      placeholder_removals: placeholderRemovalsFlagged,
      warnings: warningsFlagged,
      known_non_persistence_only: nonPersistentOnlyFlagged
    },
    primary_buckets: primary
  };
}

/**
 * Computes an exact, reconciled breakdown of Listed items, Reconcile-eligible items,
 * Push All SKUs eligible items, excluded items with reasons, and data warnings
 * (e.g. Raul Rosas Jr. glove Listed/Active at $0 without eBay IDs).
 */
export async function getListedCountsBreakdown(db, userId) {
  if (!db || !userId) return null;
  const rows = (await db.prepare(`
    SELECT id, sku, item_name, status, listing_status, current_list_price,
           ebay_listing_id, ebay_offer_id, ebay_inventory_sku, bundle_parent_id
    FROM auction_items
    WHERE user_id = ? AND status IN ('Listed', 'Available', 'Draft')
    ORDER BY sku ASC
  `).bind(userId).all())?.results || [];

  const listedRows = rows.filter(r => r.status === 'Listed');
  const withId = listedRows.filter(r => String(r.ebay_listing_id || '').trim() !== '');
  const withoutId = listedRows.filter(r => String(r.ebay_listing_id || '').trim() === '');
  const pushEligible = rows.filter(r => String(r.ebay_listing_id || '').trim() !== '');
  const excludedItems = withoutId.map(r => ({
    item_id: r.id,
    sku: r.sku || null,
    title: r.item_name || null,
    status: r.status,
    listing_status: r.listing_status || null,
    price: r.current_list_price != null ? Number(r.current_list_price) : 0,
    bundle_parent_id: r.bundle_parent_id || null,
    reason: r.bundle_parent_id
      ? 'Listed bundle child without eBay listing ID'
      : 'Listed without eBay listing ID'
  }));
  const zeroPriceListed = listedRows
    .filter(r => !(Number(r.current_list_price) > 0))
    .map(r => ({
      item_id: r.id,
      sku: r.sku || null,
      title: r.item_name || null,
      listing_status: r.listing_status || null,
      price: Number(r.current_list_price || 0),
      has_ebay_id: String(r.ebay_listing_id || '').trim() !== ''
    }));
  const dataWarnings = [];
  for (const r of withoutId) {
    const price = Number(r.current_list_price || 0);
    const bits = ['no eBay listing ID/offer/SKU'];
    if (r.bundle_parent_id) bits.push('bundle child');
    if (!(price > 0)) bits.push(`price $${price.toFixed(2)}`);
    dataWarnings.push({
      code: 'listed_without_ebay_id',
      item_id: r.id,
      sku: r.sku || null,
      title: r.item_name || null,
      bundle_parent_id: r.bundle_parent_id || null,
      message: `${r.sku || r.id} (${r.item_name || 'Untitled'}): status ${r.status}${r.listing_status ? ` / ${r.listing_status}` : ''} (${bits.join(', ')})`
    });
  }
  const pushIneligible = listedRows
    .filter(r => String(r.ebay_listing_id || '').trim() === '')
    .map(r => ({
      item_id: r.id,
      sku: r.sku || null,
      title: r.item_name || null,
      reason: r.bundle_parent_id ? 'Bundle child missing eBay listing ID' : 'Missing eBay listing ID'
    }));

  return {
    listed_total: listedRows.length,
    listed_with_ebay_id: withId.length,
    listed_without_ebay_id: withoutId.length,
    excluded_items: excludedItems,
    zero_price_listed: zeroPriceListed,
    push_sku_eligible: pushEligible.length,
    push_sku_ineligible: pushIneligible,
    data_warnings: dataWarnings
  };
}

function findCanonicalRecord(canonical, item) {
  if (!canonical) return null;
  const listingId = String(item.ebay_listing_id || '').trim();
  const invSkuKey = String(item.ebay_inventory_sku || '').trim().toLowerCase();
  const skuKey = String(item.sku || '').trim().toLowerCase();
  return (listingId && canonical.rawByListingId.get(listingId))
    || (invSkuKey && canonical.rawBySku.get(invSkuKey))
    || (skuKey && canonical.rawBySku.get(skuKey))
    || null;
}

const CONCURRENCY = 4;

const EMPTY_GROUPS = () => ({
  baseline_missing: [],
  conflict: [],
  pull_available: [],
  push_available: [],
  error: [],
  no_changes: []
});

function normalizeRunRow(run) {
  if (!run) return null;
  return {
    ...run,
    started_at: toIsoUtc(run.started_at),
    completed_at: toIsoUtc(run.completed_at),
    updated_at: toIsoUtc(run.updated_at),
    baseline_missing_count: Number(run.baseline_missing_count || 0),
    dismissed_count: Number(run.dismissed_count || 0),
    no_changes_count: Number(run.no_changes_count || 0),
    pull_count: Number(run.pull_count || 0),
    push_count: Number(run.push_count || 0),
    conflict_count: Number(run.conflict_count || 0),
    error_count: Number(run.error_count || 0),
    applied_count: Number(run.applied_count || 0),
    failed_count: Number(run.failed_count || 0)
  };
}

function normalizeItemRow(row) {
  let diff = null;
  let fieldSummary = null;
  try { diff = row.diff_json ? JSON.parse(row.diff_json) : null; } catch (_) {}
  try { fieldSummary = row.field_summary_json ? JSON.parse(row.field_summary_json) : null; } catch (_) {}
  return {
    ...row,
    diff,
    field_summary: fieldSummary || diff?.field_summary || null,
    baseline_reason: diff?.baseline_reason || null,
    applied_at: toIsoUtc(row.applied_at),
    updated_at: toIsoUtc(row.updated_at)
  };
}

/** Runs an async mapper with bounded concurrency so Cloudflare subrequest timing stays fast and controlled. */
async function mapWithConcurrency(list, limit, fn) {
  const results = new Array(list.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < list.length) {
      const idx = cursor++;
      results[idx] = await fn(list[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, list.length || 1) }, () => worker()));
  return results;
}

async function loadSnapshotsMap(db, userId) {
  const map = new Map();
  try {
    const res = await db.prepare('SELECT * FROM ebay_sync_snapshots WHERE user_id = ?').bind(userId).all();
    for (const row of (res?.results || [])) {
      map.set(String(row.item_id), row);
    }
  } catch (e) {
    if (!/no such table/i.test(String(e?.message || ''))) throw e;
  }
  return map;
}

/**
 * Loads the most recent verified EBAY_WRITE_NOT_PERSISTED condition_description record
 * per item from append-only sync_audit so pre-existing items classify cleanly on Reconcile.
 */
async function loadVerifiedNonPersistentAuditMap(db, userId) {
  const map = new Map();
  try {
    const res = await db.prepare(`
      SELECT item_id, ebay_error_json, created_at
      FROM sync_audit
      WHERE user_id = ?
        AND item_id IS NOT NULL
        AND ebay_error_json LIKE '%EBAY_WRITE_NOT_PERSISTED%'
      ORDER BY created_at DESC, rowid DESC
      LIMIT 200
    `).bind(userId).all();
    for (const row of (res?.results || [])) {
      const itemId = String(row?.item_id || '');
      if (!itemId || map.has(itemId)) continue;
      try {
        const parsed = JSON.parse(row.ebay_error_json || '{}');
        const hit = Array.isArray(parsed?.unpersisted_fields)
          ? parsed.unpersisted_fields.find(f => f?.field === 'condition_description')
          : null;
        if (hit) {
          map.set(itemId, {
            condition_description: {
              proposed_value: hit.proposed ?? '',
              read_back_value: hit.read_back ?? '',
              created_at: row.created_at || null
            }
          });
        }
      } catch (_) {}
    }
  } catch (e) {
    if (!/no such table/i.test(String(e?.message || ''))) {
      console.warn('[reconcile] non-persistence audit lookup skipped:', e?.message || e);
    }
  }
  return map;
}

const COMPACT_VALUE_KEEP_FIELDS = new Set(['cert_number', 'authenticator']);

function truncateConflictValue(val, maxLen = 200) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'number' || typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const clean = val.trim();
    return clean.length > maxLen ? `${clean.slice(0, maxLen)}...` : clean;
  }
  if (Array.isArray(val)) {
    const preview = val.slice(0, 5).map(v => truncateConflictValue(v, 60));
    return val.length > 5 ? [...preview, `+${val.length - 5} more`] : preview;
  }
  if (typeof val === 'object') {
    try {
      const s = JSON.stringify(val);
      return s.length > maxLen ? `${s.slice(0, maxLen)}...` : val;
    } catch (_) {
      return '[object]';
    }
  }
  return String(val);
}

function compactValueLength(val) {
  if (val === null || val === undefined) return 0;
  if (typeof val === 'string') return val.length;
  if (Array.isArray(val)) return val.length;
  if (typeof val === 'object') return Object.keys(val).length;
  return String(val).length;
}

/**
 * Strips duplicated field arrays and large HTML/object payloads from diff_json before
 * persisting to sync_reconcile_items (keeps row size ~3-5 KB instead of ~100 KB).
 * Retains cert_number/authenticator values required by attentionEngine d1_only checks.
 */
export function compactReconcileDiffPayload(diffPayload) {
  if (!diffPayload || typeof diffPayload !== 'object') return diffPayload;
  const compactThreeWay = Array.isArray(diffPayload.three_way_fields)
    ? diffPayload.three_way_fields.map((f) => {
        const entry = {
          field: f.field,
          outcome: f.outcome,
          outpost_moved: Boolean(f.outpost_moved),
          ebay_moved: Boolean(f.ebay_moved),
          converged: Boolean(f.converged),
          pushable: Boolean(f.pushable),
          outpost_hash: f.outpost_hash || null,
          outpost_baseline_hash: f.outpost_baseline_hash || null,
          ebay_hash: f.ebay_hash || null,
          ebay_baseline_hash: f.ebay_baseline_hash || null
        };
        if (f.baseline_unknown) entry.baseline_unknown = true;
        if (f.known_non_persistence) {
          entry.known_non_persistence = true;
          entry.non_persistence_reason = f.non_persistence_reason || null;
          entry.non_persistence_source = f.non_persistence_source || null;
        }
        if (f.photo_diff) entry.photo_diff = f.photo_diff;
        if (COMPACT_VALUE_KEEP_FIELDS.has(f.field)) {
          entry.outpost_value = f.outpost_value ?? null;
          entry.ebay_value = f.ebay_value ?? null;
        } else if (f.outcome === 'conflict') {
          entry.outpost_value = truncateConflictValue(f.outpost_value);
          entry.ebay_value = truncateConflictValue(f.ebay_value);
          entry.winner = f.winner || 'none';
          entry.reason = f.reason || 'Both Outpost and eBay changed since the last sync.';
        } else {
          entry.outpost_len = compactValueLength(f.outpost_value);
          entry.ebay_len = compactValueLength(f.ebay_value);
        }
        return entry;
      })
    : undefined;

  const compactChanged = Array.isArray(diffPayload.changed_fields)
    ? diffPayload.changed_fields.map((f) => ({
        field: f.field,
        label: f.label || f.field,
        ownership: f.ownership || null,
        changed: Boolean(f.changed),
        default_selected: Boolean(f.default_selected),
        conflict: Boolean(f.conflict),
        risk_flags: Array.isArray(f.risk_flags) ? f.risk_flags : []
      }))
    : undefined;

  return {
    outcome: diffPayload.outcome || null,
    baseline_reason: diffPayload.baseline_reason || null,
    ebay_listing_id: diffPayload.ebay_listing_id || null,
    ebay_inventory_sku: diffPayload.ebay_inventory_sku || null,
    ebay_offer_id: diffPayload.ebay_offer_id || null,
    item_id: diffPayload.item_id || null,
    sku: diffPayload.sku || null,
    title: diffPayload.title || null,
    blocked_by_duplicate: Boolean(diffPayload.blocked_by_duplicate),
    duplicate_conflicts: Array.isArray(diffPayload.duplicate_conflicts) ? diffPayload.duplicate_conflicts : [],
    sale_conflict: diffPayload.sale_conflict || null,
    conflicts: Array.isArray(diffPayload.conflicts) ? diffPayload.conflicts : [],
    warnings: Array.isArray(diffPayload.warnings) ? diffPayload.warnings : [],
    risk_flags: Array.isArray(diffPayload.risk_flags) ? diffPayload.risk_flags : [],
    classification: diffPayload.classification || null,
    field_summary: diffPayload.field_summary || null,
    has_converged_fields: Boolean(diffPayload.has_converged_fields),
    selected_fields_default: Array.isArray(diffPayload.selected_fields_default) ? diffPayload.selected_fields_default : [],
    changed_count: Number(diffPayload.changed_count || 0),
    selected_count: Number(diffPayload.selected_count || 0),
    no_changes: Boolean(diffPayload.no_changes),
    baseline_established_at: diffPayload.baseline_established_at || null,
    baseline_last_advanced_at: diffPayload.baseline_last_advanced_at || null,
    _fetch_meta: diffPayload._fetch_meta || null,
    ...(compactThreeWay ? { three_way_fields: compactThreeWay } : {}),
    ...(compactChanged ? { changed_fields: compactChanged } : {})
  };
}

/**
 * POST /api/ebay/reconcile-inventory
 *
 * Three-way read-only Reconcile across all listed Outpost items vs live eBay using the
 * persisted last-synced baseline (ebay_sync_snapshots).
 *   - Writes NOTHING to eBay, auction_items, or auction_sales.
 *   - NEVER silently seeds missing baselines: items without a baseline (or whose listing ID
 *     or inventory SKU changed) group as `baseline_missing` with an explicit reason.
 *   - Persists the review queue snapshot in sync_reconcile_runs / sync_reconcile_items.
 */
export async function executeReconcileInventory(env, userId, options = {}) {
  if (!env?.DB) return { httpStatus: 500, body: { error: 'Database not available' } };
  if (!userId) return { httpStatus: 400, body: { error: 'Missing userId' } };

  const actor = options.actor || 'jon_ui';
  const itemIdFilter = Array.isArray(options.itemIdFilter) && options.itemIdFilter.length > 0
    ? options.itemIdFilter
    : null;
  const deepCheck = options.deep !== false;

  let accessToken = options.accessToken || null;
  let tokenSubreq = 0;
  if (!accessToken && (!options.preloadedCanonical || !options.preloadedOrders)) {
    try {
      tokenSubreq = 1;
      accessToken = await getEbayUserToken(env, userId);
    } catch (e) {
      if (e?.statusCode === 503) return { httpStatus: 503, body: { error: e.message } };
      return { httpStatus: 401, body: { error: 'eBay authentication failed. Please reconnect your eBay account.' } };
    }
  }

  let query = `
    SELECT * FROM auction_items
    WHERE user_id = ? AND status = 'Listed' AND ebay_listing_id IS NOT NULL AND ebay_listing_id != ''
  `;
  const binds = [userId];
  if (itemIdFilter && itemIdFilter.length > 0) {
    query += ` AND id IN (${itemIdFilter.map(() => '?').join(',')})`;
    binds.push(...itemIdFilter);
  }
  query += ' ORDER BY updated_at DESC, id ASC LIMIT 200';

  const items = (await env.DB.prepare(query).bind(...binds).all())?.results || [];
  const runId = `rec_${crypto.randomUUID()}`;
  const operationId = createOperationId('reconcile');

  const canonicalPromise = options.preloadedCanonical
    ? Promise.resolve({ status: 'fulfilled', value: options.preloadedCanonical })
    : fetchCanonicalInventorySnapshots(env, accessToken, {
      strict: true,
      legacyFallbackCandidates: items,
      userId
    }).then(
      v => ({ status: 'fulfilled', value: v }),
      r => ({ status: 'rejected', reason: r })
    );
  const ordersPromise = options.preloadedOrders
    ? Promise.resolve({ status: 'fulfilled', value: options.preloadedOrders })
    : fetchEbayRecentOrders(env, accessToken, 100).then(
      v => ({ status: 'fulfilled', value: v || [] }),
      r => ({ status: 'rejected', reason: r })
    );

  const [canonicalRes, ordersRes, snapshotsMap, nonPersistentAuditMap, listedCounts, recordedSalesRes] = await Promise.all([
    canonicalPromise,
    ordersPromise,
    loadSnapshotsMap(env.DB, userId),
    loadVerifiedNonPersistentAuditMap(env.DB, userId),
    getListedCountsBreakdown(env.DB, userId).catch(() => null),
    env.DB.prepare(
      'SELECT ebay_order_id FROM auction_sales WHERE user_id = ? AND ebay_order_id IS NOT NULL'
    ).bind(userId).all().catch(() => ({ results: [] }))
  ]);

  const canonical = canonicalRes.status === 'fulfilled' ? canonicalRes.value : null;
  const recentOrders = ordersRes.status === 'fulfilled' ? ordersRes.value : [];
  const ordersFetchError = ordersRes.status === 'rejected'
    ? (ordersRes.reason?.message || 'Failed to read recent eBay orders')
    : null;
  const recordedOrderIds = new Set(
    (recordedSalesRes?.results || [])
      .map(r => String(r?.ebay_order_id || '').trim())
      .filter(Boolean)
  );
  const subrequestCount = (options.preloadedCanonical ? 0 : (tokenSubreq + Number(canonical?.stats?.subrequests || 28)))
    + (options.preloadedOrders ? 0 : 1);
    const orderByListingId = new Map();
    for (const o of recentOrders) {
      const orderIdStr = String(o?.orderId || '').trim();
      const cancelState = String(o?.cancelStatus?.cancelState || o?.cancelState || '').trim().toUpperCase();
      if (cancelState && cancelState !== 'NONE_REQUESTED') continue;
      if (orderIdStr && recordedOrderIds.has(orderIdStr)) continue;
      for (const li of (o.lineItems || [])) {
        if (li.legacyItemId) orderByListingId.set(String(li.legacyItemId).trim(), o);
        if (li.itemId) orderByListingId.set(String(li.itemId).trim(), o);
      }
    }

    const groups = EMPTY_GROUPS();

    const evaluated = await mapWithConcurrency(items, CONCURRENCY, async (item) => {
      const listingId = String(item.ebay_listing_id || '').trim();
      let outcome = 'no_changes';
      let diffPayload = null;
      let fieldSummary = null;
      let previewToken = null;
      let errorMsg = null;

      try {
        const dupCheck = await checkDuplicateItemConflicts(env.DB, userId, item);
        const rawRecord = findCanonicalRecord(canonical, item);
        const activeMatch = rawRecord?.activeListing || null;
        const soldOrder = orderByListingId.get(listingId) || null;
        const snapshotRow = snapshotsMap.get(String(item.id)) || null;

        if (dupCheck.blocked) {
          outcome = 'conflict';
          diffPayload = {
            conflicts: dupCheck.conflicts,
            sale_conflict: null,
            fields: []
          };
        } else if (soldOrder) {
          // Safeguard: NEVER create a sale during reconcile!
          outcome = 'conflict';
          diffPayload = {
            conflicts: [{
              type: 'status_conflict',
              field: 'status',
              message: `eBay order ${soldOrder.orderId || 'found'} exists for listing ${listingId}, Outpost says Listed. Confirm real sale data (price, shipping, date, order ID) before marking Sold.`
            }],
            sale_conflict: {
              requires_confirmation: true,
              requires_real_sale_data: true,
              ebay_order_id: soldOrder.orderId || null,
              ebay_sale_date: soldOrder.creationDate ? soldOrder.creationDate.split('T')[0] : null,
              message: 'eBay order found, Outpost says Listed. Confirm Mark Sold with real sale data?'
            },
            fields: []
          };
        } else if (canonicalRes.status === 'rejected') {
          outcome = 'error';
          errorMsg = canonicalRes.reason?.message || 'Failed to read canonical eBay inventory snapshots';
        } else if (rawRecord?.offerError) {
          outcome = 'error';
          errorMsg = `eBay offer fetch failed for SKU ${item.ebay_inventory_sku || item.sku}: ${rawRecord.offerError}`;
        } else {
          const liveInv = rawRecord?.liveInventory || null;
          const liveOffer = rawRecord?.liveOffer || null;

          if (!activeMatch && !liveInv && !liveOffer) {
            outcome = 'conflict';
            diffPayload = {
              conflicts: [{
                type: 'status_conflict',
                field: 'listing_status',
                message: `Listing ${listingId} not found in active eBay listings (ended or sold?). Review before changing status.`
              }],
              sale_conflict: {
                requires_confirmation: true,
                requires_real_sale_data: false,
                message: 'eBay listing not active, Outpost says Listed. Mark Sold (with real sale data) or Unsold?'
              },
              fields: []
            };
          } else {
            const attrsParsed = parseAttributesObject(item.attributes);
            const outpostState = buildOutpostComparableState(item, attrsParsed.value);
            const ebayState = buildEbayComparableState(liveInv, liveOffer, activeMatch);
            const fetchMeta = {
              ...(ebayState._fetch_meta || {}),
              fetch_source: rawRecord?.fetchSource || ebayState._fetch_meta?.fetch_source || 'sell_inventory_item_and_offer',
              fetched_at: rawRecord?.fetchedAt || ebayState._fetch_meta?.fetched_at || canonical?.fetchedAt || new Date().toISOString().replace(/\.000Z$/, 'Z'),
              has_inventory: Boolean(liveInv),
              has_offer: Boolean(liveOffer)
            };

            const itemAuditNp = nonPersistentAuditMap.get(String(item.id)) || null;
            const threeWay = await compareThreeWay(snapshotRow, item, outpostState, ebayState, {
              verifiedNonPersistentAudit: itemAuditNp
            });
            fieldSummary = threeWay.field_summary;

            if (threeWay.outcome === 'baseline_missing') {
              outcome = 'baseline_missing';
              diffPayload = {
                outcome: 'baseline_missing',
                baseline_reason: threeWay.baseline_reason,
                ebay_listing_id: ebayState.ebay_listing_id || listingId,
                ebay_inventory_sku: ebayState.ebay_inventory_sku || item.ebay_inventory_sku || null,
                fields: [],
                field_summary: fieldSummary,
                _fetch_meta: fetchMeta
              };
            } else {
              const preview = await buildPullPreview({
                env,
                userId,
                actor,
                item,
                liveInventory: liveInv,
                liveOffer: liveOffer,
                fallbackListing: activeMatch
              });
              previewToken = preview.preview_token;

              // Check sale conflict (Outpost says Listed, eBay ended/sold) even with baseline
              const hasSaleConflict = Boolean(preview.sale_conflict);
              if (hasSaleConflict) {
                outcome = 'conflict';
              } else {
                outcome = threeWay.outcome;

                // Keep queue classification in lockstep with SyncDiffModal / buildPullPreview:
                // Use the exact same PULL_ALLOWED_DIRECT_FIELDS set and preview.changed_fields
                // (computed with valuesEqualNormalized) so queue "Pull: <fields>" never lists
                // a field that Pull Diff reports as unchanged or omitted.
                const previewChangedSet = new Set(
                  Array.isArray(preview.changed_fields)
                    ? preview.changed_fields.map(f => f.field).filter(Boolean)
                    : []
                );
                const isPullFieldInPreview = (f) => PULL_ALLOWED_DIRECT_FIELDS.has(f) && previewChangedSet.has(f);

                if (fieldSummary && Array.isArray(fieldSummary.pull_fields)) {
                  fieldSummary.pull_fields = fieldSummary.pull_fields.filter(isPullFieldInPreview);
                }

                // 1. If threeWay says push_available ONLY due to non-pushable fields (e.g. condition, category_id,
                //    cert_number, authenticator), route them to pull_fields ONLY if buildPullPreview
                //    actually reports a normalized diff for that field.
                if (fieldSummary && Array.isArray(fieldSummary.push_fields) && fieldSummary.push_fields.length > 0) {
                  const keptPush = [];
                  const reroutedToPull = [];
                  for (const pf of fieldSummary.push_fields) {
                    if (PUSH_SUPPORTED_SNAPSHOT_FIELDS.has(pf)) keptPush.push(pf);
                    else reroutedToPull.push(pf);
                  }
                  if (reroutedToPull.length > 0) {
                    fieldSummary.push_fields = keptPush;
                    for (const rf of reroutedToPull) {
                      if (isPullFieldInPreview(rf) && !fieldSummary.pull_fields.includes(rf)) {
                        fieldSummary.pull_fields.push(rf);
                      }
                    }
                    if (outcome === 'push_available' && keptPush.length === 0) {
                      outcome = fieldSummary.pull_fields.length > 0 ? 'pull_available' : 'no_changes';
                    }
                  }
                }

                if (outcome === 'pull_available' && fieldSummary && fieldSummary.pull_fields.length === 0) {
                  outcome = (Array.isArray(fieldSummary.push_fields) && fieldSummary.push_fields.length > 0)
                    ? 'push_available'
                    : 'no_changes';
                }

                // 2. Promote undismissed normalized live diffs out of no_changes ONLY when
                //    `compareThreeWay` did NOT intentionally keep them unchanged due to an
                //    established baseline with zero movement on either side.
                //    Only promote when `preview.changed_fields` has an actionable pushable
                //    or pullable diff AND the item has no baseline hash recorded for it, OR
                //    when `live_diff_fields` specifically flags a non-empty Outpost value on
                //    a push-supported field (like Photos / image_urls) that differs from eBay.
                if (outcome === 'no_changes' && fieldSummary) {
                  const obParsed = (() => {
                    try {
                      const p = JSON.parse(snapshotRow?.outpost_snapshot_json || '{}');
                      return p && typeof p === 'object' ? p : {};
                    } catch (_) { return {}; }
                  })();
                  const dismissedMap = (obParsed._dismissed_fields && typeof obParsed._dismissed_fields === 'object' && !Array.isArray(obParsed._dismissed_fields))
                    ? obParsed._dismissed_fields
                    : {};
                  const threeWayByField = new Map((threeWay.fields || []).map(f => [f.field, f]));
                  const candidateDiffs = new Set(
                    Array.isArray(fieldSummary.live_diff_fields) ? fieldSummary.live_diff_fields : []
                  );

                  const hasOutpostValue = (fName) => {
                    const v = outpostState?.[fName];
                    if (v === null || v === undefined || v === '') return false;
                    if (Array.isArray(v)) return v.length > 0;
                    if (typeof v === 'object') return Object.keys(v).length > 0;
                    return true;
                  };

                  for (const fName of candidateDiffs) {
                    if (fieldSummary.conflict_fields.includes(fName) ||
                        fieldSummary.pull_fields.includes(fName) ||
                        fieldSummary.push_fields.includes(fName)) {
                      continue;
                    }
                    const tRow = threeWayByField.get(fName);
                    const dm = dismissedMap[fName];
                    if (dm && tRow && dm.outpost_hash === tRow.outpost_hash && dm.ebay_hash === tRow.ebay_hash) {
                      continue;
                    }
                    // Preserve legitimate baseline-acknowledged representation differences on
                    // title/description/aspects/category_id/cert_number/authenticator; promote
                    // actionable photo diffs (image_urls) when Outpost has non-empty local photos.
                    if (fName === 'image_urls' && hasOutpostValue('image_urls')) {
                      fieldSummary.push_fields.push(fName);
                    } else if (fName === 'current_list_price' || fName === 'quantity') {
                      if (PUSH_SUPPORTED_SNAPSHOT_FIELDS.has(fName) && hasOutpostValue(fName)) {
                        fieldSummary.push_fields.push(fName);
                      } else if (isPullFieldInPreview(fName)) {
                        fieldSummary.pull_fields.push(fName);
                      }
                    }
                  }
                  if (fieldSummary.pull_fields.length > 0) outcome = 'pull_available';
                  else if (fieldSummary.push_fields.length > 0) outcome = 'push_available';
                }
              }

              // AI-004 / AI-004b / AI-005: classify aspects semantics & placeholder Brand drift for Reconcile queue safety
              const attrsObj = attrsParsed.value || {};
              const semRemovalRes = classifySemanticAspectRemovals({
                liveAspects: ebayState.aspects || {},
                outpostAspects: outpostState.aspects || {},
                item,
                attrs: attrsObj
              });
              const semanticCheck = validateAspectSemantics(semRemovalRes.cleanedAspects, item, attrsObj);
              const effectiveBrand = resolveEffectiveItemBrand(item, attrsObj);
              const brandRequiredByCategory = isBrandRequiredByCategory(item, attrsObj);
              const liveBrandStrip = stripPlaceholderBrandFromAspects(ebayState.aspects || {});
              const storedPlaceholderKeys = stripPlaceholderBrandFromAspects(
                attrsObj.ebay_aspects && typeof attrsObj.ebay_aspects === 'object' && !Array.isArray(attrsObj.ebay_aspects)
                  ? attrsObj.ebay_aspects
                  : {}
              ).removedKeys;
              const allPlaceholderBrandKeys = Array.from(new Set([
                ...(Array.isArray(semanticCheck.placeholderBrands) ? semanticCheck.placeholderBrands : []),
                ...liveBrandStrip.removedKeys,
                ...storedPlaceholderKeys
              ]));
              const placeholderRemovals = (!effectiveBrand && !brandRequiredByCategory)
                ? allPlaceholderBrandKeys
                : [];
              const extraWarnings = [];
              const hasRealBrandLive = Object.keys(liveBrandStrip.aspects).some(
                k => String(k || '').trim().toLowerCase() === 'brand'
              );
              const hasAnyBrandPlaceholder = liveBrandStrip.removedKeys.length > 0 || storedPlaceholderKeys.length > 0;
              if (brandRequiredByCategory && !hasRealBrandLive && (hasAnyBrandPlaceholder || !effectiveBrand)) {
                extraWarnings.push({
                  code: 'BRAND_REQUIRED_BY_CATEGORY',
                  severity: 'warning',
                  field: 'aspects',
                  aspect: 'Brand',
                  value: hasAnyBrandPlaceholder ? 'placeholder' : '',
                  message: 'Category requires Brand aspect, but item only has a placeholder or empty Brand. Verify category or real brand before pushing.'
                });
              }
              const semanticWarnings = Array.isArray(semanticCheck.warnings) ? semanticCheck.warnings : [];
              const reviewWarnings = [
                ...semanticWarnings.filter(w => w.severity === 'warning'),
                ...extraWarnings
              ];
              const safeAdditions = Array.isArray(fieldSummary?.pull_fields)
                ? fieldSummary.pull_fields.filter(f => f !== 'aspects' || reviewWarnings.length === 0)
                : [];
              const knownNonPersistence = Array.isArray(fieldSummary?.known_non_persistence)
                ? fieldSummary.known_non_persistence
                : [];
              if (fieldSummary) {
                fieldSummary.classification = {
                  safe_additions: safeAdditions,
                  placeholder_removals: placeholderRemovals,
                  semantic_removals: semRemovalRes.semantic_removals,
                  known_non_persistence: knownNonPersistence,
                  warnings: reviewWarnings
                };
              }
              // Known non-persistence fields (e.g. condition_description) never trigger a conflict on their own.
              const knownNonPersistenceFields = new Set(
                knownNonPersistence.map(np => (typeof np === 'string' ? np : np?.field)).filter(Boolean)
              );
              const actionablePullFields = safeAdditions.filter(f => !knownNonPersistenceFields.has(f));
              if (reviewWarnings.length > 0 && outcome === 'pull_available' && actionablePullFields.length > 0) {
                // Keep polluted entertainment/sport items flagged as conflict/review rather than safe bulk pull
                outcome = 'conflict';
              }

              diffPayload = {
                ...preview,
                outcome,
                warnings: [
                  ...(Array.isArray(preview.warnings) ? preview.warnings : []),
                  ...semRemovalRes.infoNotices,
                  ...semanticWarnings,
                  ...extraWarnings
                ],
                classification: fieldSummary?.classification || {
                  safe_additions: [],
                  placeholder_removals: [],
                  semantic_removals: semRemovalRes.semantic_removals,
                  known_non_persistence: knownNonPersistence,
                  warnings: []
                },
                three_way_fields: threeWay.fields,
                field_summary: fieldSummary,
                has_converged_fields: threeWay.has_converged_fields,
                baseline_established_at: toIsoUtc(snapshotRow?.baseline_established_at),
                baseline_last_advanced_at: toIsoUtc(snapshotRow?.last_advanced_at),
                _fetch_meta: fetchMeta
              };
            }
          }
        }
      } catch (itemErr) {
        outcome = 'error';
        errorMsg = itemErr?.message || 'Reconcile error';
      }

      return {
        id: `reci_${crypto.randomUUID()}`,
        run_id: runId,
        user_id: userId,
        item_id: item.id,
        sku_snapshot: item.sku || null,
        title_snapshot: item.item_name || null,
        ebay_listing_id: listingId || null,
        outcome,
        diff: diffPayload,
        field_summary: fieldSummary,
        baseline_reason: diffPayload?.baseline_reason || null,
        preview_token: previewToken,
        error_message: errorMsg,
        apply_status: outcome === 'no_changes' ? 'no_changes' : 'pending'
      };
    });

    const itemStmts = [];
    for (const rowObj of evaluated) {
      if (!groups[rowObj.outcome]) groups[rowObj.outcome] = [];
      groups[rowObj.outcome].push(rowObj);
      itemStmts.push(
        env.DB.prepare(`
          INSERT INTO sync_reconcile_items (
            id, run_id, user_id, item_id, sku_snapshot, title_snapshot, ebay_listing_id,
            outcome, diff_json, field_summary_json, preview_token, error_message, apply_status, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
        `).bind(
          rowObj.id,
          runId,
          userId,
          rowObj.item_id,
          rowObj.sku_snapshot,
          rowObj.title_snapshot,
          rowObj.ebay_listing_id,
          rowObj.outcome,
          rowObj.diff ? JSON.stringify(compactReconcileDiffPayload(rowObj.diff)) : null,
          rowObj.field_summary ? JSON.stringify(rowObj.field_summary) : null,
          rowObj.preview_token,
          rowObj.error_message,
          rowObj.apply_status
        )
      );
    }

    const pushAvailableBreakdown = computePushAvailableBreakdown(groups.push_available);

    const runInsert = env.DB.prepare(`
      INSERT INTO sync_reconcile_runs (
        id, user_id, actor, status, total_items,
        no_changes_count, pull_count, push_count, conflict_count,
        baseline_missing_count, dismissed_count, error_count,
        applied_count, failed_count, summary_json, started_at, completed_at, updated_at
      ) VALUES (?, ?, ?, 'reviewed', ?, ?, ?, ?, ?, ?, 0, ?, 0, 0, ?, datetime('now'), datetime('now'), datetime('now'))
    `).bind(
      runId,
      userId,
      actor,
      items.length,
      groups.no_changes.length,
      groups.pull_available.length,
      groups.push_available.length,
      groups.conflict.length,
      groups.baseline_missing.length,
      groups.error.length,
      JSON.stringify({
        operation_id: operationId,
        deep: deepCheck,
        fetch_stats: canonical?.stats || null,
        fetched_at: canonical?.fetchedAt || null,
        push_available_breakdown: pushAvailableBreakdown,
        ...(ordersFetchError ? { orders_fetch_error: ordersFetchError } : {})
      })
    );

    await env.DB.batch([runInsert, ...itemStmts]);

    const reconcileStatus = groups.error.length > 0 ? 'partial' : (groups.conflict.length > 0 ? 'conflict' : 'applied');
    await stampPipelineFreshness(env, userId, 'reconcile', reconcileStatus === 'partial' ? 'partial' : 'success').catch(() => {});

    // Trigger zero-subrequest d1_only Attention refresh so cleared reconcile_conflict_or_error
    // and reconcile_stale alerts auto-resolve immediately after a clean Reconcile run.
    await runAttentionDetection(env, userId, {
      trigger: 'post_reconcile',
      mode: 'd1_only'
    }).catch(() => {});

    await writeSyncAudit(env, {
      operation_id: operationId,
      phase: 'single',
      user_id: userId,
      actor,
      operation: SYNC_OPERATIONS.RECONCILE,
      direction: 'read_only',
      route: '/api/ebay/reconcile-inventory',
      result: reconcileStatus,
      changes: [{
        field: 'reconcile_summary',
        before: null,
        after: {
          run_id: runId,
          total: items.length,
          baseline_missing: groups.baseline_missing.length,
          no_changes: groups.no_changes.length,
          pull_available: groups.pull_available.length,
          push_available: groups.push_available.length,
          conflict: groups.conflict.length,
          error: groups.error.length
        }
      }],
      reversible: false,
      irreversible_reason: 'Read-only reconcile writes nothing to items, sales, or eBay.'
    });

    const nowIso = new Date().toISOString();
    return {
      httpStatus: 200,
      body: {
        success: true,
        read_only: true,
        run_id: runId,
        operation_id: operationId,
        subrequest_count: subrequestCount,
        run: {
          id: runId,
          status: 'reviewed',
          total_items: items.length,
          baseline_missing_count: groups.baseline_missing.length,
          dismissed_count: 0,
          no_changes_count: groups.no_changes.length,
          pull_count: groups.pull_available.length,
          push_count: groups.push_available.length,
          conflict_count: groups.conflict.length,
          error_count: groups.error.length,
          applied_count: 0,
          failed_count: 0,
          started_at: nowIso,
          completed_at: nowIso,
          updated_at: nowIso
        },
        run_age_seconds: 0,
        stale: false,
        counts: {
          total: items.length,
          baseline_missing: groups.baseline_missing.length,
          no_changes: groups.no_changes.length,
          pull_available: groups.pull_available.length,
          push_available: groups.push_available.length,
          conflict: groups.conflict.length,
          error: groups.error.length,
          dismissed: 0
        },
        listed_counts: listedCounts,
        push_available_breakdown: pushAvailableBreakdown,
        fetch_stats: canonical?.stats || null,
        groups,
        message: `Reconcile complete (read-only): ${groups.no_changes.length} unchanged, ${groups.pull_available.length} pull available, ${groups.push_available.length} push available (safe: ${pushAvailableBreakdown.safe_additions}, placeholder removals: ${pushAvailableBreakdown.placeholder_removals}, warnings: ${pushAvailableBreakdown.warnings}), ${groups.conflict.length} conflict(s), ${groups.baseline_missing.length} missing baseline, ${groups.error.length} error(s).`
      }
    };
}

export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const actor = resolveActor(request);
    const body = await request.json().catch(() => ({}));
    const itemIdFilter = Array.isArray(body?.item_ids)
      ? body.item_ids.map(id => String(id || '').trim()).filter(Boolean)
      : null;
    const deepCheck = body?.deep !== false;

    const result = await executeReconcileInventory(env, payload.userId, {
      actor,
      itemIdFilter,
      deep: deepCheck
    });
    if (result.httpStatus !== 200) {
      return err(result.body?.error || 'Reconcile failed', result.httpStatus);
    }
    return ok(result.body);
  });
}

/**
 * POST /api/ebay/reconcile-baseline
 *
 * Explicitly establishes (or refreshes) last-synced snapshot baselines for one item
 * or all listed items with ebay_listing_id.
 * Changes NO item field and NOTHING on eBay. Writes an immutable sync_audit row
 * with operation = 'baseline_established'.
 */
export async function onRequestEstablishBaseline(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const actor = resolveActor(request);

    const body = await request.json().catch(() => ({}));
    const singleItemId = typeof body?.item_id === 'string' ? body.item_id.trim() : '';
    const itemIds = Array.isArray(body?.item_ids)
      ? body.item_ids.map(id => String(id || '').trim()).filter(Boolean)
      : (singleItemId ? [singleItemId] : null);
    const allListed = body?.all === true || (!itemIds || itemIds.length === 0);

    if (singleItemId && !isValidPrefixedId(singleItemId, 'item')) return err('Item not found', 404);

    let accessToken;
    try {
      accessToken = await getEbayUserToken(env, payload.userId);
    } catch (e) {
      if (e?.statusCode === 503) return err(e.message, 503);
      return err('eBay authentication failed. Please reconnect your eBay account.', 401);
    }

    let query = `
      SELECT * FROM auction_items
      WHERE user_id = ? AND status = 'Listed' AND ebay_listing_id IS NOT NULL AND ebay_listing_id != ''
    `;
    const binds = [payload.userId];
    if (!allListed && itemIds && itemIds.length > 0) {
      query += ` AND id IN (${itemIds.map(() => '?').join(',')})`;
      binds.push(...itemIds);
    }
    query += ' ORDER BY updated_at DESC LIMIT 200';

    const items = (await env.DB.prepare(query).bind(...binds).all())?.results || [];
    if (singleItemId && items.length === 0) {
      return err('Listed item with ebay_listing_id not found', 404);
    }

    let canonical;
    try {
      canonical = await fetchCanonicalInventorySnapshots(env, accessToken, { strict: true });
    } catch (e) {
      return err(`Failed to read canonical eBay inventory snapshots: ${e?.message || 'eBay error'}`, e?.statusCode === 429 ? 429 : 502);
    }

    const operationId = createOperationId('base');
    const established = [];
    const skipped = [];
    const titleSeedStmts = [];

    const fetched = await mapWithConcurrency(items, CONCURRENCY, async (item) => {
      try {
        const listingId = String(item.ebay_listing_id || '').trim();
        const rawRecord = findCanonicalRecord(canonical, item);
        if (!rawRecord || (!rawRecord.liveInventory && !rawRecord.liveOffer)) {
          return { ok: false, item_id: item.id, sku: item.sku || null, ebay_listing_id: listingId, reason: 'Live eBay inventory item/offer not found' };
        }
        if (rawRecord.offerError) {
          return { ok: false, item_id: item.id, sku: item.sku || null, ebay_listing_id: listingId, reason: `eBay offer fetch failed: ${rawRecord.offerError}` };
        }
        const attrsParsed = parseAttributesObject(item.attributes);
        const nextAttrs = { ...attrsParsed.value };
        let seededEbayTitle = false;
        const ebayState = buildEbayComparableState(rawRecord.liveInventory, rawRecord.liveOffer, rawRecord.activeListing);
        if (!String(nextAttrs.ebay_title || '').trim() && ebayState.title) {
          nextAttrs.ebay_title = ebayState.title;
          seededEbayTitle = true;
        }
        const outpostState = buildOutpostComparableState(item, nextAttrs);
        const fetchMeta = {
          fetch_source: rawRecord.fetchSource,
          fetched_at: rawRecord.fetchedAt || canonical.fetchedAt,
          has_inventory: Boolean(rawRecord.liveInventory),
          has_offer: Boolean(rawRecord.liveOffer)
        };
        const stmt = await buildEstablishBaselineStatement(env.DB, payload.userId, item, outpostState, ebayState, operationId, fetchMeta);
        const titleStmt = seededEbayTitle
          ? env.DB.prepare('UPDATE auction_items SET attributes = ?, updated_at = updated_at WHERE id = ? AND user_id = ?')
              .bind(JSON.stringify(nextAttrs), item.id, payload.userId)
          : null;
        return {
          ok: true,
          item_id: item.id,
          sku: item.sku || null,
          ebay_listing_id: listingId,
          seededEbayTitle,
          fetchSource: rawRecord.fetchSource,
          stmt,
          titleStmt
        };
      } catch (e) {
        return { ok: false, item_id: item.id, sku: item.sku || null, ebay_listing_id: item.ebay_listing_id || null, reason: e?.message || 'Fetch failed' };
      }
    });

    const stmts = [];
    let ebayTitleSeededCount = 0;
    for (const res of fetched) {
      if (res.ok) {
        stmts.push(res.stmt);
        if (res.titleStmt) {
          titleSeedStmts.push(res.titleStmt);
          ebayTitleSeededCount++;
        }
        established.push({
          item_id: res.item_id,
          sku: res.sku,
          ebay_listing_id: res.ebay_listing_id,
          fetch_source: res.fetchSource,
          ebay_title_seeded: res.seededEbayTitle
        });
      } else {
        skipped.push({ item_id: res.item_id, sku: res.sku, ebay_listing_id: res.ebay_listing_id, reason: res.reason });
      }
    }

    if (stmts.length > 0 || titleSeedStmts.length > 0) {
      await env.DB.batch([...stmts, ...titleSeedStmts]);
    }

    const auditResult = established.length === 0 && skipped.length > 0
      ? 'failed'
      : (skipped.length > 0 ? 'partial' : 'applied');

    await writeSyncAudit(env, {
      operation_id: operationId,
      phase: 'single',
      user_id: payload.userId,
      item_id: established.length === 1 ? established[0].item_id : null,
      sku_snapshot: established.length === 1 ? established[0].sku : null,
      title_snapshot: established.length === 1 ? items.find(i => i.id === established[0].item_id)?.item_name || null : `${established.length} listed item(s)`,
      ebay_listing_id: established.length === 1 ? established[0].ebay_listing_id : null,
      actor,
      operation: SYNC_OPERATIONS.BASELINE_ESTABLISHED,
      direction: 'local_only',
      route: '/api/ebay/reconcile-baseline',
      result: auditResult,
      changes: [{
        field: 'baseline_established',
        before: null,
        after: {
          item_count: established.length,
          skipped_count: skipped.length,
          total_candidates: items.length,
          ebay_title_seeded_count: ebayTitleSeededCount,
          fetch_stats: canonical.stats,
          actor
        }
      }],
      reversible: false,
      irreversible_reason: 'Establishing a baseline writes snapshot metadata (plus attributes.ebay_title when empty) without changing item_name or eBay.'
    });

    return ok({
      success: true,
      operation: SYNC_OPERATIONS.BASELINE_ESTABLISHED,
      operation_id: operationId,
      actor,
      total_candidates: items.length,
      established_count: established.length,
      skipped_count: skipped.length,
      ebay_title_seeded_count: ebayTitleSeededCount,
      fetch_stats: canonical.stats,
      established,
      skipped,
      established_at: canonical.fetchedAt,
      message: `Baseline established for ${established.length} of ${items.length} listed item(s)${ebayTitleSeededCount > 0 ? ` (${ebayTitleSeededCount} eBay title(s) seeded)` : ''}. No eBay listings or internal item names changed.`
    });
  });
}

/**
 * POST /api/ebay/reconcile-runs/dismiss
 *
 * Dismisses one or more field diffs (or all changed fields on an item) by advancing
 * the field baseline on both sides to the current normalized Outpost & eBay values.
 * Audited with operation = 'reconcile_dismissed'.
 */
export async function onRequestDismissFields(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const actor = resolveActor(request);

    const body = await request.json().catch(() => ({}));
    const runId = typeof body?.run_id === 'string' ? body.run_id.trim() : '';
    const itemId = typeof body?.item_id === 'string' ? body.item_id.trim() : '';
    const requestedFields = Array.isArray(body?.fields)
      ? Array.from(new Set(body.fields.map(f => String(f || '').trim()).filter(Boolean)))
      : null;

    if (!itemId || !isValidPrefixedId(itemId, 'item')) return err('Valid item_id is required', 400);
    if (requestedFields) {
      const invalid = requestedFields.filter(f => !isValidSnapshotField(f));
      if (invalid.length > 0) return err(`Invalid snapshot field(s): ${invalid.join(', ')}`, 400);
    }

    const item = await env.DB.prepare(
      'SELECT * FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(itemId, payload.userId).first();
    if (!item) return err('Item not found', 404);

    const snapshotRow = await env.DB.prepare(
      'SELECT * FROM ebay_sync_snapshots WHERE user_id = ? AND item_id = ?'
    ).bind(payload.userId, itemId).first();
    if (!snapshotRow) {
      return ok({
        success: false,
        code: 'BASELINE_MISSING',
        error: 'No baseline exists for this item. Establish a baseline before dismissing fields.'
      }, 409);
    }

    let accessToken;
    try {
      accessToken = await getEbayUserToken(env, payload.userId);
    } catch (e) {
      if (e?.statusCode === 503) return err(e.message, 503);
      return err('eBay authentication failed. Please reconnect your eBay account.', 401);
    }

    const liveState = await fetchLiveEbayState(env, accessToken, item);
    if (!liveState.liveInventory && !liveState.liveOffer) {
      return ok({
        success: false,
        code: 'EBAY_INVENTORY_ITEM_NOT_FOUND',
        error: 'Live eBay state could not be read; nothing dismissed.'
      }, 409);
    }

    const attrsParsed = parseAttributesObject(item.attributes);
    const outpostState = buildOutpostComparableState(item, attrsParsed.value);
    const ebayState = buildEbayComparableState(liveState.liveInventory, liveState.liveOffer);
    const threeWay = await compareThreeWay(snapshotRow, item, outpostState, ebayState);

    if (threeWay.outcome === 'baseline_missing') {
      return ok({
        success: false,
        code: 'BASELINE_MISSING',
        error: threeWay.baseline_reason || 'Baseline invalidated; re-establish baseline first.'
      }, 409);
    }

    const targetFields = requestedFields && requestedFields.length > 0
      ? requestedFields
      : threeWay.fields.filter(f => f.outcome !== 'no_changes').map(f => f.field);

    if (targetFields.length === 0) {
      if (runId) {
        await env.DB.prepare(`
          UPDATE sync_reconcile_items
          SET outcome = 'no_changes',
              field_summary_json = ?,
              apply_status = 'no_changes',
              updated_at = datetime('now')
          WHERE run_id = ? AND item_id = ? AND user_id = ?
        `).bind(
          JSON.stringify(threeWay.field_summary),
          runId,
          itemId,
          payload.userId
        ).run();
        await recalcRunCounts(env.DB, payload.userId, runId);
      }
      return ok({
        success: true,
        no_changes: true,
        dismissed_fields: [],
        remaining_outcome: threeWay.outcome,
        message: 'Already in sync: stale reconcile row cleared.'
      });
    }

    const operationId = createOperationId('dismiss');
    const updates = targetFields.map(field => ({
      field,
      outpostValue: outpostState[field],
      ebayValue: ebayState[field]
    }));

    const advanceStmt = await buildAdvanceBaselineStatement(
      env.DB,
      payload.userId,
      item,
      updates,
      operationId,
      null,
      { markDismissed: true }
    );
    if (!advanceStmt) {
      return ok({ success: false, code: 'BASELINE_MISSING', error: 'Baseline could not be advanced.' }, 409);
    }

    const auditChanges = targetFields.map(field => {
      const fRow = threeWay.fields.find(f => f.field === field);
      return {
        field,
        before: { outpost: fRow?.outpost_baseline ?? null, ebay: fRow?.ebay_baseline ?? null },
        after: { outpost: outpostState[field] ?? null, ebay: ebayState[field] ?? null }
      };
    });

    await env.DB.batch([advanceStmt]);
    await writeSyncAudit(env, {
      operation_id: operationId,
      phase: 'single',
      user_id: payload.userId,
      item,
      actor,
      operation: SYNC_OPERATIONS.RECONCILE_DISMISSED,
      direction: 'local_only',
      route: '/api/ebay/reconcile-runs/dismiss',
      changes: auditChanges,
      result: 'applied',
      reversible: false,
      irreversible_reason: 'Dismissing advances the baseline snapshot to current values on both sides; establish baseline or edit to revisit.'
    });

    // Update queue row if run_id supplied
    let updatedOutcome = null;
    if (runId) {
      const refreshedSnap = await env.DB.prepare(
        'SELECT * FROM ebay_sync_snapshots WHERE user_id = ? AND item_id = ?'
      ).bind(payload.userId, itemId).first();
      const postThreeWay = await compareThreeWay(refreshedSnap, item, outpostState, ebayState);
      updatedOutcome = postThreeWay.outcome;
      const allDismissed = postThreeWay.outcome === 'no_changes';

      await env.DB.prepare(`
        UPDATE sync_reconcile_items
        SET outcome = ?,
            field_summary_json = ?,
            apply_status = CASE WHEN ? = 1 THEN 'dismissed' ELSE apply_status END,
            apply_operation_id = ?,
            updated_at = datetime('now')
        WHERE run_id = ? AND item_id = ? AND user_id = ?
      `).bind(
        updatedOutcome,
        JSON.stringify(postThreeWay.field_summary),
        allDismissed ? 1 : 0,
        operationId,
        runId,
        itemId,
        payload.userId
      ).run();

      await recalcRunCounts(env.DB, payload.userId, runId);
    }

    return ok({
      success: true,
      operation: SYNC_OPERATIONS.RECONCILE_DISMISSED,
      operation_id: operationId,
      item_id: itemId,
      dismissed_fields: targetFields,
      remaining_outcome: updatedOutcome,
      message: `Dismissed ${targetFields.length} field(s): baseline advanced to current values on both sides.`
    });
  });
}

async function recalcRunCounts(db, userId, runId) {
  const stats = await db.prepare(`
    SELECT
      SUM(CASE WHEN outcome = 'no_changes' THEN 1 ELSE 0 END) AS no_changes_count,
      SUM(CASE WHEN outcome = 'pull_available' THEN 1 ELSE 0 END) AS pull_count,
      SUM(CASE WHEN outcome = 'push_available' THEN 1 ELSE 0 END) AS push_count,
      SUM(CASE WHEN outcome = 'conflict' THEN 1 ELSE 0 END) AS conflict_count,
      SUM(CASE WHEN outcome = 'baseline_missing' THEN 1 ELSE 0 END) AS baseline_missing_count,
      SUM(CASE WHEN outcome = 'error' THEN 1 ELSE 0 END) AS error_count,
      SUM(CASE WHEN apply_status = 'dismissed' THEN 1 ELSE 0 END) AS dismissed_count,
      SUM(CASE WHEN apply_status = 'applied' THEN 1 ELSE 0 END) AS applied_count,
      SUM(CASE WHEN apply_status = 'failed' THEN 1 ELSE 0 END) AS failed_count,
      SUM(CASE WHEN apply_status = 'pending' THEN 1 ELSE 0 END) AS pending_count
    FROM sync_reconcile_items
    WHERE run_id = ? AND user_id = ?
  `).bind(runId, userId).first();

  const appliedCount = Number(stats?.applied_count || 0);
  const failedCount = Number(stats?.failed_count || 0);
  const pendingCount = Number(stats?.pending_count || 0);
  const runStatus = failedCount > 0 ? 'partial' : (pendingCount === 0 ? 'completed' : 'reviewed');

  await db.prepare(`
    UPDATE sync_reconcile_runs
    SET no_changes_count = ?,
        pull_count = ?,
        push_count = ?,
        conflict_count = ?,
        baseline_missing_count = ?,
        error_count = ?,
        dismissed_count = ?,
        applied_count = ?,
        failed_count = ?,
        status = ?,
        updated_at = datetime('now')
    WHERE id = ? AND user_id = ?
  `).bind(
    Number(stats?.no_changes_count || 0),
    Number(stats?.pull_count || 0),
    Number(stats?.push_count || 0),
    Number(stats?.conflict_count || 0),
    Number(stats?.baseline_missing_count || 0),
    Number(stats?.error_count || 0),
    Number(stats?.dismissed_count || 0),
    appliedCount,
    failedCount,
    runStatus,
    runId,
    userId
  ).run();

  return runStatus;
}

/**
 * GET /api/ebay/reconcile-runs/latest
 * Loads the most recent reconcile review queue (survives page reload) without starting a scan.
 * Includes run_age_seconds, stale flag (vs last applied change), and baseline_missing counts.
 */
export async function onRequestGetLatest(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const url = new URL(request.url);
    const requestedRunId = String(url.searchParams.get('run_id') || '').trim();
    if (requestedRunId && !/^rec_[a-zA-Z0-9_-]{3,80}$/.test(requestedRunId)) {
      return err('Invalid run_id format', 400);
    }

    const latestRun = await env.DB.prepare(`
      SELECT * FROM sync_reconcile_runs
      WHERE user_id = ?
      ORDER BY started_at DESC, rowid DESC
      LIMIT 1
    `).bind(payload.userId).first();

    let run = latestRun;
    if (requestedRunId) {
      if (latestRun && latestRun.id === requestedRunId) {
        run = latestRun;
      } else {
        run = await env.DB.prepare(`
          SELECT * FROM sync_reconcile_runs
          WHERE id = ? AND user_id = ?
          LIMIT 1
        `).bind(requestedRunId, payload.userId).first();
        if (!run) {
          return err('Reconcile run not found', 404);
        }
      }
    }

    const isHistoricalRun = Boolean(latestRun && run && latestRun.id !== run.id);
    const supersededBy = isHistoricalRun ? {
      id: latestRun.id,
      completed_at: toIsoUtc(latestRun.completed_at || latestRun.started_at),
      conflict_count: Number(latestRun.conflict_count || 0),
      error_count: Number(latestRun.error_count || 0),
      conflicts_resolved: Number(latestRun.conflict_count || 0) === 0 && Number(latestRun.error_count || 0) === 0
    } : null;

    const listedCounts = await getListedCountsBreakdown(env.DB, payload.userId).catch(() => null);

    if (!run) {
      return ok({
        success: true,
        run: null,
        is_historical_run: false,
        latest_run_id: null,
        superseded_by: null,
        run_age_seconds: null,
        stale: false,
        last_applied_at: null,
        last_applied_operation_id: null,
        listed_counts: listedCounts,
        counts: { total: 0, baseline_missing: 0, conflict: 0, pull_available: 0, push_available: 0, error: 0, no_changes: 0, dismissed: 0 },
        groups: EMPTY_GROUPS()
      });
    }

    const rows = (await env.DB.prepare(`
      SELECT * FROM sync_reconcile_items
      WHERE run_id = ? AND user_id = ?
      ORDER BY outcome ASC, sku_snapshot ASC
    `).bind(run.id, payload.userId).all())?.results || [];

    const groups = EMPTY_GROUPS();
    for (const r of rows) {
      const entry = normalizeItemRow(r);
      if (!groups[r.outcome]) groups[r.outcome] = [];
      groups[r.outcome].push(entry);
    }

    const lastApplied = await env.DB.prepare(`
      SELECT operation_id, operation, created_at
      FROM sync_audit
      WHERE user_id = ?
        AND phase IN ('outcome', 'single')
        AND result IN ('applied', 'partial')
        AND operation IN (
          'pull_from_ebay', 'push_to_ebay', 'publish_to_ebay', 'undo',
          'local_edit', 'bulk_update', 'reprice_apply',
          'baseline_established', 'reconcile_dismissed'
        )
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    `).bind(payload.userId).first().catch(() => null);

    const normRun = normalizeRunRow(run);
    const runTime = parseUtcDate(normRun.completed_at || normRun.started_at);
    const lastAppliedIso = lastApplied ? toIsoUtc(lastApplied.created_at) : null;
    const lastAppliedDate = lastAppliedIso ? parseUtcDate(lastAppliedIso) : null;
    const stale = Boolean(runTime && lastAppliedDate && lastAppliedDate.getTime() > runTime.getTime());
    const runAgeSeconds = runTime ? Math.max(0, Math.floor((Date.now() - runTime.getTime()) / 1000)) : null;

    return ok({
      success: true,
      run: normRun,
      is_historical_run: isHistoricalRun,
      latest_run_id: latestRun?.id || normRun.id,
      superseded_by: supersededBy,
      run_age_seconds: runAgeSeconds,
      stale: isHistoricalRun ? false : stale,
      last_applied_at: lastAppliedIso,
      last_applied_operation_id: lastApplied?.operation_id || null,
      last_applied_operation: lastApplied?.operation || null,
      listed_counts: listedCounts,
      push_available_breakdown: computePushAvailableBreakdown(groups.push_available),
      counts: {
        total: normRun.total_items,
        baseline_missing: groups.baseline_missing.length,
        conflict: groups.conflict.length,
        pull_available: groups.pull_available.length,
        push_available: groups.push_available.length,
        error: groups.error.length,
        no_changes: groups.no_changes.length,
        dismissed: normRun.dismissed_count
      },
      groups
    });
  });
}

export async function supersedeReconcileItemAfterApply(db, userId, {
  runId = null,
  itemId,
  appliedFields = null,
  applyStatus = 'applied',
  operationId = null,
  error = null
} = {}) {
  if (!db || !userId || !itemId) return null;

  let targetRunId = runId ? String(runId).trim() : '';
  try {
    if (!targetRunId) {
      const latestRun = await db.prepare(
        'SELECT id FROM sync_reconcile_runs WHERE user_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1'
      ).bind(userId).first();
      if (!latestRun?.id) return null;
      targetRunId = String(latestRun.id);
    }

    const row = await db.prepare(
      'SELECT id, outcome, field_summary_json, apply_status FROM sync_reconcile_items WHERE run_id = ? AND item_id = ? AND user_id = ?'
    ).bind(targetRunId, itemId, userId).first();
    if (!row) return null;

    if (applyStatus !== 'applied' && applyStatus !== 'no_changes') {
      await db.prepare(`
        UPDATE sync_reconcile_items
        SET apply_status = ?,
            apply_operation_id = COALESCE(?, apply_operation_id),
            apply_error = ?,
            updated_at = datetime('now')
        WHERE run_id = ? AND item_id = ? AND user_id = ?
      `).bind(applyStatus, operationId || null, error || null, targetRunId, itemId, userId).run();
      const runStatus = await recalcRunCounts(db, userId, targetRunId);
      return { run_id: targetRunId, item_id: itemId, outcome: row.outcome, apply_status: applyStatus, run_status: runStatus };
    }

    const fieldsToClear = new Set();
    if (Array.isArray(appliedFields) && appliedFields.length > 0) {
      for (const f of appliedFields) {
        const canon = canonicalizeSyncFieldName(f);
        if (canon) fieldsToClear.add(canon);
      }
    } else if (applyStatus === 'applied' && operationId) {
      const auditRow = await db.prepare(
        "SELECT changes_json FROM sync_audit WHERE user_id = ? AND operation_id = ? AND phase IN ('outcome', 'single') ORDER BY rowid DESC LIMIT 1"
      ).bind(userId, operationId).first().catch(() => null);
      if (auditRow?.changes_json) {
        try {
          const parsedChanges = JSON.parse(auditRow.changes_json);
          if (Array.isArray(parsedChanges)) {
            for (const ch of parsedChanges) {
              const canon = canonicalizeSyncFieldName(ch?.field);
              if (canon) fieldsToClear.add(canon);
            }
          }
        } catch (_) {}
      }
    }

    let summary = {
      pull_fields: [],
      push_fields: [],
      conflict_fields: [],
      unchanged_fields: [],
      converged_fields: [],
      reordered_only_fields: []
    };
    if (row.field_summary_json) {
      try {
        const parsedSummary = JSON.parse(row.field_summary_json);
        if (parsedSummary && typeof parsedSummary === 'object') {
          summary = {
            pull_fields: Array.isArray(parsedSummary.pull_fields) ? [...parsedSummary.pull_fields] : [],
            push_fields: Array.isArray(parsedSummary.push_fields) ? [...parsedSummary.push_fields] : [],
            conflict_fields: Array.isArray(parsedSummary.conflict_fields) ? [...parsedSummary.conflict_fields] : [],
            unchanged_fields: Array.isArray(parsedSummary.unchanged_fields) ? [...parsedSummary.unchanged_fields] : [],
            converged_fields: Array.isArray(parsedSummary.converged_fields) ? [...parsedSummary.converged_fields] : [],
            reordered_only_fields: Array.isArray(parsedSummary.reordered_only_fields) ? [...parsedSummary.reordered_only_fields] : []
          };
        }
      } catch (_) {}
    }

    let clearedAny = false;
    const clearAll = applyStatus === 'no_changes' && fieldsToClear.size === 0;
    const moveToUnchanged = (field) => {
      if (!summary.unchanged_fields.includes(field)) summary.unchanged_fields.push(field);
      clearedAny = true;
    };

    if (clearAll) {
      for (const f of summary.pull_fields) moveToUnchanged(f);
      for (const f of summary.push_fields) moveToUnchanged(f);
      for (const f of summary.conflict_fields) moveToUnchanged(f);
      summary.pull_fields = [];
      summary.push_fields = [];
      summary.conflict_fields = [];
    } else if (fieldsToClear.size > 0) {
      summary.pull_fields = summary.pull_fields.filter(f => {
        const hit = fieldsToClear.has(canonicalizeSyncFieldName(f));
        if (hit) moveToUnchanged(f);
        return !hit;
      });
      summary.push_fields = summary.push_fields.filter(f => {
        const hit = fieldsToClear.has(canonicalizeSyncFieldName(f));
        if (hit) moveToUnchanged(f);
        return !hit;
      });
      summary.conflict_fields = summary.conflict_fields.filter(f => {
        const hit = fieldsToClear.has(canonicalizeSyncFieldName(f));
        if (hit) moveToUnchanged(f);
        return !hit;
      });
    }

    let nextOutcome = row.outcome;
    if (['pull_available', 'push_available', 'conflict', 'no_changes'].includes(row.outcome) && (clearedAny || applyStatus === 'no_changes')) {
      if (summary.conflict_fields.length > 0) nextOutcome = 'conflict';
      else if (summary.pull_fields.length > 0) nextOutcome = 'pull_available';
      else if (summary.push_fields.length > 0) nextOutcome = 'push_available';
      else nextOutcome = 'no_changes';
    }

    const nextApplyStatus = nextOutcome === 'no_changes' ? applyStatus : 'pending';
    await db.prepare(`
      UPDATE sync_reconcile_items
      SET outcome = ?,
          field_summary_json = ?,
          apply_status = ?,
          apply_operation_id = COALESCE(?, apply_operation_id),
          apply_error = ?,
          applied_at = datetime('now'),
          updated_at = datetime('now')
      WHERE run_id = ? AND item_id = ? AND user_id = ?
    `).bind(
      nextOutcome,
      JSON.stringify(summary),
      nextApplyStatus,
      operationId || null,
      error || null,
      targetRunId,
      itemId,
      userId
    ).run();

    const runStatus = await recalcRunCounts(db, userId, targetRunId);
    return {
      run_id: targetRunId,
      item_id: itemId,
      outcome: nextOutcome,
      apply_status: nextApplyStatus,
      field_summary: summary,
      run_status: runStatus
    };
  } catch (e) {
    if (/no such table/i.test(String(e?.message || ''))) return null;
    throw e;
  }
}

/**
 * POST /api/ebay/reconcile-runs/item-status
 * Records per-item apply result (applied / no_changes / conflict / failed / dismissed) so reload keeps partial progress.
 */
export async function onRequestUpdateItemStatus(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const body = await request.json().catch(() => ({}));
    const runId = String(body.run_id || '').trim();
    const itemId = String(body.item_id || '').trim();
    const applyStatus = String(body.apply_status || '').trim();
    const allowed = new Set(['pending', 'applying', 'applied', 'no_changes', 'conflict', 'failed', 'skipped', 'dismissed']);
    if (!runId || !itemId || !allowed.has(applyStatus)) {
      return err('run_id, item_id, and valid apply_status are required', 400);
    }

    const updated = await supersedeReconcileItemAfterApply(env.DB, payload.userId, {
      runId,
      itemId,
      appliedFields: Array.isArray(body.applied_fields) ? body.applied_fields : null,
      applyStatus,
      operationId: body.operation_id || null,
      error: body.error || null
    });

    return ok({
      success: true,
      run_id: runId,
      item_id: itemId,
      apply_status: updated?.apply_status || applyStatus,
      outcome: updated?.outcome || null,
      run_status: updated?.run_status || 'reviewed'
    });
  });
}
