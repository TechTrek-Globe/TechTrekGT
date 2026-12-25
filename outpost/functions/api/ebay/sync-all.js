import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import {
  getEbayUserToken,
  fetchCanonicalInventorySnapshots,
  fetchEbayRecentOrders,
  fetchEbayOrderFinances,
  reconcileAndSaveEbaySale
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

export const MAX_AUTO_SALE_RECORDS_PER_PULL = 5;

function findMatchedOrderLine(matchedOrder, cleanListingId, cleanSku, cleanInvSku) {
  const lineItems = Array.isArray(matchedOrder?.lineItems) ? matchedOrder.lineItems : [];
  return lineItems.find((li) => {
    const lid = String(li?.legacyItemId || li?.itemId || '').trim();
    const lsku = String(li?.sku || '').trim().toLowerCase();
    return Boolean(
      (cleanListingId && lid && lid === cleanListingId) ||
      (cleanSku && lsku && lsku === cleanSku) ||
      (cleanInvSku && lsku && lsku === cleanInvSku)
    );
  }) || null;
}

function canAutoRecordEbayOrder(item, matchedOrder, matchedLine) {
  if (!matchedOrder || !matchedLine) {
    return { ok: false, reason: 'order_match_incomplete' };
  }
  if (matchedOrder.isExactMatch === false) {
    return { ok: false, reason: 'order_fuzzy_match' };
  }
  const paymentStatus = String(matchedOrder.orderPaymentStatus || '').trim().toUpperCase();
  if (paymentStatus !== 'PAID') {
    return { ok: false, reason: 'order_not_paid' };
  }
  const cancelState = String(matchedOrder.cancelStatus?.cancelState || 'NONE_REQUESTED').trim().toUpperCase();
  if (cancelState !== 'NONE_REQUESTED') {
    return { ok: false, reason: 'order_canceled_or_pending_cancel' };
  }
  const lineItemCost = parseFloat(matchedLine?.lineItemCost?.value || '0');
  if (!Number.isFinite(lineItemCost) || lineItemCost <= 0) {
    return { ok: false, reason: 'order_invalid_price' };
  }
  const lineQty = Number(matchedLine?.quantity || 1);
  const itemQty = Number(item?.quantity || 1);
  if (Number.isFinite(itemQty) && itemQty > 1 && (!Number.isFinite(lineQty) || lineQty < itemQty)) {
    return { ok: false, reason: 'order_partial_multi_quantity' };
  }
  return { ok: true, lineItemCost };
}

function isNoSuchTableError(errObj) {
  const msg = String(errObj?.message || errObj || '').toLowerCase();
  return msg.includes('no such table');
}

/**
 * POST /api/ebay/sync-all (deprecated batch pull alias)
 *
 * Direction: eBay -> Outpost (Pull from eBay, eBay-authoritative fields only).
 * Safeguards enforced:
 *   - NEVER overwrites Outpost-only fields (min_sell_price, suggested_list_price, est_shipping_cost,
 *     platform_fee_pct, platform_flat_fee, cost, floor, target_net, notes, storage).
 *   - NEVER overwrites shared fields (cert_number, authenticator, title, current_list_price, aspects).
 *   - Auto-records sales ONLY for unambiguous exact-match, PAID, non-canceled eBay orders with
 *     positive lineItemCost and sufficient sold quantity (capped at MAX_AUTO_SALE_RECORDS_PER_PULL).
 *   - NEVER silently marks Listed items Unsold, NEVER invents price/date, and keeps fuzzy, unpaid,
 *     canceled, partial multi-quantity, duplicate, and Unsold-without-order conflicts parked as
 *     PENDING_SALE_MATCH for explicit user confirmation.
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
  const skipPostPullAttention = Boolean(options.skipPostPullAttention);
  const cooldownMs = Number.isFinite(options.cooldownMs) ? options.cooldownMs : 3 * 60 * 1000;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  let subrequestCount = 0;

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
    subrequestCount += 1;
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
    fetchCanonicalInventorySnapshots(env, accessToken, {
      strict: false,
      legacyFallbackCandidates: items,
      userId
    }),
    fetchEbayRecentOrders(env, accessToken, 100)
  ]);

  if (listingsResult.status === 'fulfilled') {
    liveListings = listingsResult.value?.activeListings || [];
    rawByListingId = listingsResult.value?.rawByListingId || new Map();
    rawBySku = listingsResult.value?.rawBySku || new Map();
    subrequestCount += Number(listingsResult.value?.stats?.subrequests || 28);
  } else {
    subrequestCount += 2;
    console.error('[sync-all] Active listings fetch error:', listingsResult.reason);
    fetchErrors.push(`Active listings: ${listingsResult.reason?.message || 'fetch failed'}`);
  }

  if (ordersResult.status === 'fulfilled') {
    recentOrders = ordersResult.value || [];
    subrequestCount += 1;
  } else {
    subrequestCount += 1;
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
  let soldRecordedCount = 0;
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
      const cleanInvSku = item.ebay_inventory_sku ? String(item.ebay_inventory_sku).trim().toLowerCase() : null;

      // Duplicate record guard: block writes and park conflict
      const dupCheck = await checkDuplicateItemConflicts(env.DB, userId, item);
      if (dupCheck.blocked) {
        conflictCount++;
        conflicts.push({ item_id: item.id, reason: 'duplicate_record', details: dupCheck.conflicts });
        continue;
      }

      // Order found while Outpost is not Sold
      const matchedOrder = (cleanListingId && ordersByListingId.get(cleanListingId)) ||
                           (cleanSku && ordersBySku.get(cleanSku)) ||
                           (cleanInvSku && ordersBySku.get(cleanInvSku)) || null;
      if (matchedOrder && item.status !== 'Sold') {
        const line = findMatchedOrderLine(matchedOrder, cleanListingId, cleanSku, cleanInvSku);
        const realPrice = parseFloat(line?.lineItemCost?.value || '0') || 0;
        const orderId = matchedOrder.orderId ? String(matchedOrder.orderId).trim() : null;
        const legacyOrderId = matchedOrder.legacyOrderId ? String(matchedOrder.legacyOrderId).trim() : null;

        // Idempotency check: skip creating a duplicate sale if one already exists
        let existingSale = null;
        if (orderId) {
          existingSale = await env.DB.prepare(
            'SELECT id FROM auction_sales WHERE user_id = ? AND (item_id = ? OR ebay_order_id = ?) LIMIT 1'
          ).bind(userId, item.id, orderId).first().catch(() => null);
        } else {
          existingSale = await env.DB.prepare(
            'SELECT id FROM auction_sales WHERE user_id = ? AND item_id = ? LIMIT 1'
          ).bind(userId, item.id).first().catch(() => null);
        }

        if (existingSale?.id) {
          // Backfill ebay_orders.sale_id and clear stale PENDING_SALE_MATCH alert if present
          try {
            await env.DB.prepare(
              `UPDATE auction_market_alerts SET is_read = 1 WHERE user_id = ? AND item_id = ? AND alert_type = 'PENDING_SALE_MATCH' AND is_read = 0`
            ).bind(userId, item.id).run();
          } catch (_) {}
          if (orderId) {
            try {
              await env.DB.prepare(
                `UPDATE ebay_orders SET sale_id = ?, item_id = COALESCE(item_id, ?), updated_at = datetime('now') WHERE user_id = ? AND (ebay_order_id = ? OR legacy_order_id = ?)`
              ).bind(existingSale.id, item.id, userId, orderId, legacyOrderId || orderId).run();
            } catch (backfillErr) {
              if (!isNoSuchTableError(backfillErr)) {
                console.warn('[sync-all] ebay_orders backfill skipped:', backfillErr?.message || backfillErr);
              }
            }
          }
          continue;
        }

        const eligibility = canAutoRecordEbayOrder(item, matchedOrder, line);
        if (!eligibility.ok) {
          await parkConflictAlert(item, realPrice);
          conflictCount++;
          conflicts.push({
            item_id: item.id,
            ebay_listing_id: cleanListingId,
            reason: eligibility.reason,
            order_id: orderId
          });
          continue;
        }

        if (soldRecordedCount >= MAX_AUTO_SALE_RECORDS_PER_PULL) {
          await parkConflictAlert(item, realPrice);
          conflictCount++;
          conflicts.push({
            item_id: item.id,
            ebay_listing_id: cleanListingId,
            reason: 'auto_record_deferred_budget',
            order_id: orderId
          });
          continue;
        }

        const deliveryCost = parseFloat(
          line?.deliveryCost?.shippingCost?.value ?? matchedOrder?.pricingSummary?.deliveryCost?.value ?? '0'
        ) || 0;
        const orderData = {
          orderId,
          legacyOrderId,
          creationDate: matchedOrder.creationDate || null,
          saleDate: matchedOrder.creationDate
            ? String(matchedOrder.creationDate).split('T')[0]
            : new Date().toISOString().split('T')[0],
          buyerHandle: matchedOrder.buyer?.username || '',
          orderStatus: 'PAID',
          salePrice: eligibility.lineItemCost,
          lineItemCost: eligibility.lineItemCost,
          deliveryCost,
          matchedLine: line,
          rawOrder: matchedOrder,
          source: 'fulfillment_api',
          isExactMatch: true
        };

        let financeData = null;
        if (orderId) {
          try {
            const fRes = await fetchEbayOrderFinances(env, accessToken, orderId);
            financeData = fRes?.finances_available ? fRes : null;
          } catch (finErr) {
            console.warn(`[sync-all] Finances fetch fallback for order ${orderId}:`, finErr?.message || finErr);
            financeData = null;
          }
        }

        const saved = await reconcileAndSaveEbaySale(env, userId, item, orderData, financeData);
        const newSaleId = saved?.sale?.id || null;
        const invSkuToKeep = line?.sku ? String(line.sku).trim() : (item.ebay_inventory_sku || null);

        // Main atomic batch: update auction_items listing_status/quantity and resolve PENDING_SALE_MATCH alerts
        try {
          const postSaleStmts = [
            env.DB.prepare(`
              UPDATE auction_items SET
                listing_status = 'Sold',
                quantity = 0,
                ebay_inventory_sku = COALESCE(?, ebay_inventory_sku),
                updated_at = datetime('now')
              WHERE id = ? AND user_id = ?
            `).bind(invSkuToKeep, item.id, userId),
            env.DB.prepare(`
              UPDATE auction_market_alerts SET
                is_read = 1
              WHERE user_id = ? AND item_id = ? AND alert_type = 'PENDING_SALE_MATCH' AND is_read = 0
            `).bind(userId, item.id)
          ];
          if (typeof env.DB.batch === 'function') {
            await env.DB.batch(postSaleStmts);
          } else {
            for (const stmt of postSaleStmts) await stmt.run();
          }
        } catch (postBatchErr) {
          console.warn(`[sync-all] Post-sale batch note for item ${item.id}:`, postBatchErr?.message || postBatchErr);
          failedItems.push({
            id: item.id,
            sku: item.sku,
            listing_id: item.ebay_listing_id,
            error: postBatchErr?.message || 'Post-sale item/alert update failed'
          });
        }

        // Isolated ebay_orders backfill so legacy test schemas without Migration 0025 never abort auction_items updates
        if (orderId && newSaleId) {
          try {
            await env.DB.prepare(`
              UPDATE ebay_orders SET
                sale_id = ?,
                item_id = COALESCE(item_id, ?),
                updated_at = datetime('now')
              WHERE user_id = ? AND (ebay_order_id = ? OR legacy_order_id = ?)
            `).bind(newSaleId, item.id, userId, orderId, legacyOrderId || orderId).run();
          } catch (orderBackfillErr) {
            if (!isNoSuchTableError(orderBackfillErr)) {
              console.warn(`[sync-all] ebay_orders backfill note for order ${orderId}:`, orderBackfillErr?.message || orderBackfillErr);
            }
          }
        }

        await writeSyncAudit(env, {
          operation_id: createOperationId('sale'),
          phase: 'single',
          user_id: userId,
          item,
          actor,
          operation: SYNC_OPERATIONS.SALE_CREATE,
          direction: 'ebay_to_outpost',
          route: '/api/ebay/sync-all',
          changes: [
            { field: 'status', before: item.status, after: 'Sold' },
            { field: 'listing_status', before: item.listing_status, after: 'Sold' },
            { field: 'quantity', before: item.quantity ?? 1, after: 0 },
            { field: 'ebay_order_id', before: null, after: orderId },
            { field: 'sale_id', before: null, after: newSaleId },
            { field: 'gross_sale_price', before: null, after: eligibility.lineItemCost },
            { field: 'fee_reconciled', before: false, after: Boolean(financeData?.finances_available) }
          ],
          result: 'applied',
          reversible: false
        }).catch(() => {});

        soldRecordedCount++;
        updatedCount++;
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
      subrequestCount += 1;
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
  const preloadedCanonical = listingsResult.status === 'fulfilled' ? listingsResult.value : null;
  if (!skipPostPullAttention) {
    try {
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
  }

  return {
    httpStatus: 200,
    _pipelineContext: {
      accessToken,
      preloadedCanonical,
      recentOrders,
      subrequestCount
    },
    body: {
      success: syncStatus !== 'failed',
      operation: SYNC_OPERATIONS.PULL_FROM_EBAY,
      direction: 'pull',
      status: syncStatus,
      subrequest_count: subrequestCount,
      message: (conflictCount > 0 || soldRecordedCount > 0)
        ? `Pull from eBay complete: ${updatedCount} updated, ${soldRecordedCount} sale(s) recorded, ${conflictCount} conflict(s) parked for review.`
        : `Pull from eBay complete: ${updatedCount} of ${totalItems} linked items updated.`,
      total_linked: totalItems,
      updated_count: updatedCount,
      conflict_count: conflictCount,
      failed_count: failedCount,
      sold_recorded_count: soldRecordedCount,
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
