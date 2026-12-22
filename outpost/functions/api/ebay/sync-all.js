import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import {
  getEbayUserToken,
  fetchCanonicalInventorySnapshots,
  fetchEbayRecentOrders
} from './tokenHelper.js';
import { ANALYTICS_CACHE_TTL_HOURS, CHUNK_SIZE } from '../../utils/constants.js';
import { setCachedEbayListings } from './listingsCache.js';
import { recordSyncRun } from '../../utils/syncLogger.js';
import { ingestListingTraffic } from './analytics.js';
import { SYNC_OPERATIONS, checkDuplicateItemConflicts } from '../../utils/syncModel.js';
import { resolveActor, createOperationId, writeSyncAudit } from '../../utils/syncAudit.js';
import { buildEbayComparableState } from '../../utils/syncPreview.js';
import { advanceBaselineSafe } from '../../utils/syncSnapshot.js';
import { runAttentionDetection } from '../../utils/attentionEngine.js';

/**
 * POST /api/ebay/sync-all (deprecated batch pull alias)
 *
 * Direction: eBay -> Outpost (Pull from eBay, eBay-authoritative fields only).
 * Safeguards enforced:
 *   - NEVER overwrites Outpost-only fields (min_sell_price, suggested_list_price, est_shipping_cost,
 *     platform_fee_pct, platform_flat_fee, cost, floor, target_net, notes, storage).
 *   - NEVER overwrites shared fields (cert_number, authenticator, title, current_list_price, aspects).
 *   - NEVER auto-marks items Sold, NEVER creates/deletes sales, NEVER invents price/date, and
 *     NEVER silently marks Listed items Unsold. Ended/sold discrepancies create PENDING_SALE_MATCH
 *     review conflicts for explicit user confirmation.
 *   - Records append-only sync_audit entries alongside run-level outpost_sync_history.
 */
export async function executeEbayPull(env, userId, options = {}) {
  const startedAt = options.startedAt || new Date().toISOString();
  if (!env?.DB) {
    return { httpStatus: 500, body: { success: false, error: 'Database not available' } };
  }
  if (!userId) {
    return { httpStatus: 400, body: { success: false, error: 'Missing userId for eBay pull' } };
  }

  const isAutoPoll = options.isAutoPoll !== false;
  const actor = options.actor || (isAutoPoll ? 'system_job' : 'user');
  const forceAnalytics = Boolean(options.forceAnalytics);
  const cooldownMs = Number.isFinite(options.cooldownMs) ? options.cooldownMs : 3 * 60 * 1000;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();

  if (isAutoPoll && cooldownMs > 0) {
    try {
      const syncRow = await env.DB.prepare(
        'SELECT last_ebay_sync_at FROM outpost_sync_settings WHERE user_id = ?'
      ).bind(userId).first();
      if (syncRow?.last_ebay_sync_at) {
        const rawTs = String(syncRow.last_ebay_sync_at).trim();
        const isoTs = rawTs.endsWith('Z') || rawTs.includes('+') ? rawTs : (rawTs.replace(' ', 'T') + 'Z');
        const lastSyncMs = new Date(isoTs).getTime();
        if (!isNaN(lastSyncMs) && (nowMs - lastSyncMs) < cooldownMs) {
          return {
            httpStatus: 200,
            body: {
              success: true,
              skipped: true,
              reason: 'cooldown',
              message: 'Recent Pull from eBay completed within cooldown window.',
              total_linked: 0,
              updated_count: 0,
              conflict_count: 0,
              sold_recorded_count: 0
            }
          };
        }
      }
    } catch (_) {}
  }

  const rows = await env.DB.prepare(`
    SELECT * FROM auction_items
    WHERE user_id = ? AND ((ebay_listing_id IS NOT NULL AND ebay_listing_id != '') OR (sku IS NOT NULL AND sku != ''))
  `).bind(userId).all();

  const items = rows.results || [];
  if (items.length === 0) {
    await recordSyncRun(env, userId, {
      syncType: 'ebay',
      status: 'success',
      itemsTotal: 0,
      itemsSynced: 0,
      itemsFailed: 0,
      startedAt
    });
    return {
      httpStatus: 200,
      body: {
        success: true,
        message: 'No linked eBay items found in inventory.',
        total_linked: 0,
        updated_count: 0,
        conflict_count: 0,
        sold_recorded_count: 0
      }
    };
  }

  let accessToken;
  try {
    accessToken = await getEbayUserToken(env, userId);
  } catch (e) {
    console.error('[sync-all] eBay authentication failed:', e);
    const isTimeout = e?.isTimeout || e?.name === 'TimeoutError';
    const errMsg = isTimeout
      ? 'eBay token refresh timed out. Please try again.'
      : (e?.message || 'eBay authentication failed. Please reconnect your eBay account.');
    await recordSyncRun(env, userId, {
      syncType: 'ebay',
      status: 'failed',
      itemsTotal: items.length,
      itemsSynced: 0,
      itemsFailed: items.length,
      errorMessage: errMsg,
      startedAt
    });
    if (isTimeout) return { httpStatus: 504, body: { success: false, error: errMsg } };
    if (e?.statusCode === 503) return { httpStatus: 503, body: { success: false, error: e.message } };
    return { httpStatus: 401, body: { success: false, error: 'eBay authentication failed. Please reconnect your eBay account.' } };
  }

  let liveListings = [];
  let recentOrders = [];
  let rawByListingId = new Map();
  let rawBySku = new Map();
  const fetchErrors = [];

  const [listingsResult, ordersResult] = await Promise.allSettled([
    fetchCanonicalInventorySnapshots(env, accessToken, { strict: false }),
    fetchEbayRecentOrders(env, accessToken, 100)
  ]);

  if (listingsResult.status === 'fulfilled') {
    liveListings = listingsResult.value?.activeListings || [];
    rawByListingId = listingsResult.value?.rawByListingId || new Map();
    rawBySku = listingsResult.value?.rawBySku || new Map();
  } else {
    console.error('[sync-all] Active listings fetch error:', listingsResult.reason);
    fetchErrors.push(`Active listings: ${listingsResult.reason?.message || 'fetch failed'}`);
  }

  if (ordersResult.status === 'fulfilled') {
    recentOrders = ordersResult.value || [];
  } else {
    console.error('[sync-all] Recent orders fetch error:', ordersResult.reason);
    fetchErrors.push(`Recent orders: ${ordersResult.reason?.message || 'fetch failed'}`);
  }

  if (liveListings.length > 0) {
    await setCachedEbayListings(env.DB, userId, liveListings);
  }

  const listingMap = new Map();
  liveListings.forEach(l => {
    if (l.listing_id) listingMap.set(String(l.listing_id).trim(), l);
    if (l.sku) listingMap.set(String(l.sku).trim().toLowerCase(), l);
  });

  const ordersByListingId = new Map();
  const ordersBySku = new Map();
  for (const order of recentOrders) {
    for (const li of (order.lineItems || [])) {
      if (li.legacyItemId) ordersByListingId.set(String(li.legacyItemId).trim(), order);
      if (li.itemId) ordersByListingId.set(String(li.itemId).trim(), order);
      if (li.sku) ordersBySku.set(String(li.sku).trim().toLowerCase(), order);
    }
  }

  let updatedCount = 0;
  let conflictCount = 0;
  let failedCount = 0;
  const failedItems = [];
  const conflicts = [];
  const dirtyItemUpdates = [];
  const pendingBaselineAdvances = [];

  const parkConflictAlert = async (item, newVal = 0) => {
    const existing = await env.DB.prepare(
      `SELECT id FROM auction_market_alerts WHERE user_id = ? AND item_id = ? AND alert_type = 'PENDING_SALE_MATCH' AND is_read = 0 LIMIT 1`
    ).bind(userId, item.id).first().catch(() => null);
    if (existing?.id) return existing.id;
    const alertId = `alt_${crypto.randomUUID()}`;
    await env.DB.prepare(`
      INSERT INTO auction_market_alerts (id, user_id, item_id, alert_type, old_value, new_value, percentage_change, is_read, created_at)
      VALUES (?, ?, ?, 'PENDING_SALE_MATCH', ?, ?, 0, 0, datetime('now'))
    `).bind(alertId, userId, item.id, Number(item.current_list_price || 0), Number(newVal || 0)).run().catch(() => {});
    return alertId;
  };

  for (const item of items) {
    try {
      const cleanListingId = item.ebay_listing_id ? String(item.ebay_listing_id).trim() : null;
      const cleanSku = item.sku ? String(item.sku).trim().toLowerCase() : null;

      // Duplicate record guard: block writes and park conflict
      const dupCheck = await checkDuplicateItemConflicts(env.DB, userId, item);
      if (dupCheck.blocked) {
        conflictCount++;
        conflicts.push({ item_id: item.id, reason: 'duplicate_record', details: dupCheck.conflicts });
        continue;
      }

      // Order found while Outpost is not Sold => conflict ONLY (never auto-create sale)
      const matchedOrder = (cleanListingId && ordersByListingId.get(cleanListingId)) ||
                           (cleanSku && ordersBySku.get(cleanSku)) || null;
      if (matchedOrder && item.status !== 'Sold') {
        const line = (matchedOrder.lineItems || []).find(li =>
          String(li.legacyItemId || '') === cleanListingId || String(li.sku || '').toLowerCase() === cleanSku
        );
        const realPrice = parseFloat(line?.lineItemCost?.value || '0') || 0;
        await parkConflictAlert(item, realPrice);
        conflictCount++;
        conflicts.push({
          item_id: item.id,
          ebay_listing_id: cleanListingId,
          reason: 'order_found_awaiting_confirmation',
          order_id: matchedOrder.orderId || null
        });
        continue;
      }

      const match = (cleanListingId && listingMap.get(cleanListingId)) ||
                    (cleanSku && listingMap.get(cleanSku)) || null;
      if (!match) continue;

      const qtySold = Number(match.quantity_sold) || 0;
      const matchStatusUpper = String(match.status || '').toUpperCase();
      const isEndedOrSold = qtySold > 0 || ['UNSOLD', 'COMPLETED', 'ENDED', 'OUT_OF_STOCK'].includes(matchStatusUpper);

      if (isEndedOrSold && item.status === 'Listed') {
        // TUBR safeguard: never auto-change status to Sold/Unsold or invent a sale
        await parkConflictAlert(item, 0);
        conflictCount++;
        conflicts.push({
          item_id: item.id,
          ebay_listing_id: cleanListingId,
          reason: qtySold > 0 ? 'ebay_quantity_sold_conflict' : 'ebay_ended_conflict',
          ebay_status: match.status
        });
        continue;
      }

      // eBay-authoritative fields ONLY: listing_status, quantity, ebay_inventory_sku (never price/floor/cost/cert/title!)
      const nextListingStatus = isEndedOrSold ? 'Ended' : 'Active';
      const nextQty = match.quantity != null ? Number(match.quantity) : (item.quantity ?? 1);
      const nextInvSku = match.sku ? String(match.sku).trim() : (item.ebay_inventory_sku || null);

      const isDirty = (
        item.listing_status !== nextListingStatus ||
        Number(item.quantity ?? 1) !== Number(nextQty) ||
        (nextInvSku && item.ebay_inventory_sku !== nextInvSku)
      );

      if (isDirty) {
        const changes = [];
        if (item.listing_status !== nextListingStatus) changes.push({ field: 'listing_status', before: item.listing_status, after: nextListingStatus });
        if (Number(item.quantity ?? 1) !== Number(nextQty)) changes.push({ field: 'quantity', before: item.quantity, after: nextQty });
        if (nextInvSku && item.ebay_inventory_sku !== nextInvSku) changes.push({ field: 'ebay_inventory_sku', before: item.ebay_inventory_sku, after: nextInvSku });

        const pullOpId = createOperationId('pull');
        dirtyItemUpdates.push(
          env.DB.prepare(`
            UPDATE auction_items SET
              listing_status = ?,
              quantity = ?,
              ebay_inventory_sku = COALESCE(?, ebay_inventory_sku),
              updated_at = datetime('now')
            WHERE id = ? AND user_id = ?
          `).bind(nextListingStatus, nextQty, nextInvSku, item.id, userId)
        );
        await writeSyncAudit(env, {
          operation_id: pullOpId,
          phase: 'single',
          user_id: userId,
          item,
          actor,
          operation: SYNC_OPERATIONS.PULL_FROM_EBAY,
          direction: 'ebay_to_outpost',
          route: '/api/ebay/sync-all',
          changes,
          result: 'applied',
          reversible: true
        }).catch(() => {});

        // Advance snapshot baseline on applied pull fields using canonical eBay state
        // so the next Reconcile does not flag scheduled pull's own pull as drift.
        const rawEntry = (cleanListingId && rawByListingId.get(cleanListingId)) ||
                         (cleanSku && rawBySku.get(cleanSku)) || null;
        const canonEbay = rawEntry
          ? buildEbayComparableState(rawEntry.liveInventory, rawEntry.liveOffer, rawEntry.activeListing)
          : null;
        const baselineUpdates = [];
        if (item.listing_status !== nextListingStatus) {
          baselineUpdates.push({
            field: 'listing_status',
            outpostValue: nextListingStatus,
            ebayValue: canonEbay?.listing_status ?? nextListingStatus
          });
        }
        if (Number(item.quantity ?? 1) !== Number(nextQty)) {
          baselineUpdates.push({
            field: 'quantity',
            outpostValue: nextQty,
            ebayValue: canonEbay?.quantity ?? nextQty
          });
        }
        if (baselineUpdates.length > 0) {
          pendingBaselineAdvances.push({
            item: { ...item, ebay_inventory_sku: nextInvSku || item.ebay_inventory_sku },
            updates: baselineUpdates,
            operationId: pullOpId,
            fetchMeta: canonEbay?._fetch_meta || null
          });
        }
        updatedCount++;
      }
    } catch (itemErr) {
      failedCount++;
      failedItems.push({
        id: item.id,
        sku: item.sku,
        listing_id: item.ebay_listing_id,
        error: itemErr.message || 'Item pull error'
      });
    }
  }

  if (dirtyItemUpdates.length > 0) {
    if (typeof env.DB.batch === 'function') {
      for (let i = 0; i < dirtyItemUpdates.length; i += CHUNK_SIZE) {
        await env.DB.batch(dirtyItemUpdates.slice(i, i + CHUNK_SIZE));
      }
    } else {
      for (const stmt of dirtyItemUpdates) {
        await stmt.run();
      }
    }
    for (const adv of pendingBaselineAdvances) {
      await advanceBaselineSafe(env.DB, userId, adv.item, adv.updates, adv.operationId, adv.fetchMeta);
    }
  }

  try {
    const ttlMs = (ANALYTICS_CACHE_TTL_HOURS || 12) * 60 * 60 * 1000;
    const activeLinkedItems = items.filter(
      it => it.ebay_listing_id && String(it.ebay_listing_id).trim() &&
            it.status !== 'Sold' && it.status !== 'Returned' && it.status !== 'Returned / Refunded'
    );
    const needsStoreTrafficSync = forceAnalytics || activeLinkedItems.some(it => {
      if (!it.analytics_fetched_at) return true;
      const ts = new Date(it.analytics_fetched_at).getTime();
      return isNaN(ts) || (nowMs - ts > ttlMs);
    });
    if (needsStoreTrafficSync && activeLinkedItems.length > 0) {
      await ingestListingTraffic(env, userId, null, null, 30);
    }
  } catch (trafficErr) {
    console.warn('[sync-all] Batch traffic sync note:', trafficErr?.message || trafficErr);
  }

  const totalItems = items.length;
  let syncStatus = 'success';
  let syncErrorMsg = null;
  if (failedCount > 0 && updatedCount > 0) {
    syncStatus = 'partial';
    syncErrorMsg = `${failedCount} of ${totalItems} items encountered errors during pull.`;
  } else if ((failedCount > 0 || fetchErrors.length > 0) && updatedCount === 0) {
    syncStatus = failedCount > 0 ? 'failed' : (fetchErrors.length > 0 ? 'partial' : 'success');
    syncErrorMsg = fetchErrors.join('; ') || `Pull failed for ${failedCount} of ${totalItems} items.`;
  }

  await recordSyncRun(env, userId, {
    syncType: 'ebay',
    status: syncStatus,
    itemsTotal: totalItems,
    itemsSynced: updatedCount,
    itemsFailed: failedCount,
    errorMessage: syncErrorMsg,
    details: failedItems.length > 0 ? failedItems : (conflicts.length > 0 ? conflicts : null),
    startedAt
  });

  // Post-pull lightweight Attention evaluation reusing already-fetched canonical snapshots (0 extra eBay subrequests)
  try {
    const preloadedCanonical = listingsResult.status === 'fulfilled' ? listingsResult.value : null;
    await runAttentionDetection(env, userId, {
      trigger: 'post_pull',
      actor,
      mode: 'post_pull',
      preloadedCanonical,
      nowMs
    });
  } catch (attErr) {
    console.warn('[sync-all] post_pull attention detection skipped:', attErr?.message || attErr);
  }

  return {
    httpStatus: 200,
    body: {
      success: syncStatus !== 'failed',
      operation: SYNC_OPERATIONS.PULL_FROM_EBAY,
      direction: 'pull',
      status: syncStatus,
      message: conflictCount > 0
        ? `Pull from eBay complete: ${updatedCount} updated, ${conflictCount} conflict(s) parked for review (no sales created or deleted).`
        : `Pull from eBay complete: ${updatedCount} of ${totalItems} linked items updated.`,
      total_linked: totalItems,
      updated_count: updatedCount,
      conflict_count: conflictCount,
      failed_count: failedCount,
      sold_recorded_count: 0,
      conflicts: conflicts.length > 0 ? conflicts : undefined,
      errors: failedItems.length > 0 ? failedItems : undefined
    }
  };
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const startedAt = new Date().toISOString();
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const url = new URL(request.url);
    let reqBody = {};
    try {
      if (request.headers.get('content-type')?.includes('application/json')) {
        reqBody = await request.clone().json();
      }
    } catch (_) {}

    const isAutoPoll = reqBody?.manual === false || url.searchParams.get('manual') === 'false';
    const actor = isAutoPoll ? 'system_job' : resolveActor(request);
    const forceAnalytics = reqBody?.force_analytics === true || url.searchParams.get('force_analytics') === '1';

    const result = await executeEbayPull(env, payload.userId, {
      actor,
      isAutoPoll,
      forceAnalytics,
      startedAt
    });
    if (result.httpStatus !== 200) {
      return err(result.body?.error || 'Pull from eBay failed.', result.httpStatus);
    }
    return ok(result.body);
  });
}
