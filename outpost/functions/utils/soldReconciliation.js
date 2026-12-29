/**
 * soldReconciliation.js - Automatic read-only eBay Orders/Finances reconciliation
 * for sold auction_sales rows that carry an ebay_order_id.
 *
 * Guarantees:
 *   - NEVER touches manual sales (rows where ebay_order_id is NULL or empty).
 *   - Read-only eBay Orders/Finances pulls only; zero eBay writes.
 *   - Preserves listing_price_at_sale (display-only asking price at sale).
 *   - Overwrites fee/label estimates with eBay actuals when available and sets
 *     sale_price_source = 'ebay_order' and fee_reconciled_at = now.
 *   - Leaves shipping label pending when absent (no error, no warning under 7 days).
 *   - Idempotent re-runs write 0 sale mutations when stored values already match.
 *   - Emits exactly 1 summary sync_audit row (checked, updated, pending_label, errors)
 *     with zero buyer PII.
 */

import {
  getEbayUserToken,
  fetchEbayOrderFinances,
  reconcileAndSaveEbaySale
} from '../api/ebay/tokenHelper.js';
import { SYNC_OPERATIONS } from './syncModel.js';
import { createOperationId, writeSyncAuditSafe } from './syncAudit.js';
import { sanitizeAutoCheckReason } from './feeDiscrepancy.js';
import { normalizeListingStatusForSnapshot } from './syncSnapshot.js';

const PENDING_LABEL_WINDOW_DAYS = 30;
const MONEY_EPSILON = 0.005;

function round2(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.round((v + (v >= 0 ? 1e-9 : -1e-9)) * 100) / 100;
}

function moneyDiffers(a, b) {
  return Math.abs(round2(a) - round2(b)) >= MONEY_EPSILON;
}

function daysSinceSale(saleDateStr, nowMs) {
  if (!saleDateStr) return 0;
  const raw = String(saleDateStr).trim();
  const iso = raw.length === 10 ? `${raw}T00:00:00Z` : (raw.endsWith('Z') || raw.includes('+') ? raw : `${raw.replace(' ', 'T')}Z`);
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, (nowMs - t) / 86400000);
}

function findMatchingOrder(preloadedOrders, orderId) {
  if (!orderId || !Array.isArray(preloadedOrders)) return null;
  const target = String(orderId).trim();
  return preloadedOrders.find((o) => {
    const oid = String(o?.orderId || '').trim();
    const lid = String(o?.legacyOrderId || '').trim();
    return oid === target || lid === target;
  }) || null;
}

function extractOrderSummary(order, item) {
  if (!order) return null;
  const lineItems = Array.isArray(order.lineItems) ? order.lineItems : [];
  const cleanListingId = String(item?.ebay_listing_id || '').trim();
  const cleanSku = String(item?.sku || '').trim().toLowerCase();
  const matchedLine = lineItems.find((li) => {
    const lid = String(li?.legacyItemId || li?.itemId || '').trim();
    const lsku = String(li?.sku || '').trim().toLowerCase();
    return Boolean((cleanListingId && lid === cleanListingId) || (cleanSku && lsku === cleanSku));
  }) || (lineItems.length === 1 ? lineItems[0] : null);

  const lineItemCost = matchedLine?.lineItemCost?.value != null
    ? Number(matchedLine.lineItemCost.value)
    : (Number.isFinite(Number(order.lineItemCost)) ? Number(order.lineItemCost) : 0);
  const deliveryCost = order.pricingSummary?.deliveryCost?.value != null
    ? Number(order.pricingSummary.deliveryCost.value)
    : (order.deliveryCost != null ? Number(order.deliveryCost) : null);
  const saleDate = order.creationDate
    ? String(order.creationDate).slice(0, 10)
    : (order.saleDate || null);

  return {
    orderId: order.orderId || null,
    legacyOrderId: order.legacyOrderId || null,
    lineItemCost: Number.isFinite(lineItemCost) && lineItemCost > 0 ? lineItemCost : 0,
    deliveryCost: Number.isFinite(deliveryCost) ? deliveryCost : null,
    saleDate,
    buyerHandle: null,
    source: 'fulfillment_api'
  };
}

/**
 * Reconciles sold eBay orders against read-only Orders/Finances data.
 *
 * @param {object} env - Worker env (DB, KV, etc.)
 * @param {string} userId - Owning user ID
 * @param {object} [options]
 * @param {string|null} [options.accessToken] - Reuse existing OAuth token
 * @param {Array|null} [options.preloadedOrders] - Reuse Fulfillment orders list
 * @param {number} [options.maxSubrequests=8] - Safety cap on outbound fetches
 * @param {number} [options.nowMs] - Current timestamp in ms
 * @param {string} [options.actor] - Audit actor
 * @param {Function} [options.fetchFinancesFn] - Test injection override
 * @param {Function} [options.reconcileSaveFn] - Test injection override
 * @param {Function} [options.getTokenFn] - Test injection override
 * @returns {Promise<object>}
 */
export async function reconcileSoldEbaySales(env, userId, options = {}) {
  const result = {
    status: 'success',
    checked: 0,
    updated: 0,
    pending_label: 0,
    errors: 0,
    subrequest_count: 0,
    reasons: {}
  };

  if (!env?.DB || !userId) {
    result.status = 'failed';
    result.errors = 1;
    return result;
  }

  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const maxSubrequests = Number.isFinite(options.maxSubrequests) ? Math.max(0, options.maxSubrequests) : 8;
  const actor = options.actor || 'system_job';
  const fetchFinancesFn = options.fetchFinancesFn || fetchEbayOrderFinances;
  const reconcileSaveFn = options.reconcileSaveFn || reconcileAndSaveEbaySale;
  const getTokenFn = options.getTokenFn || getEbayUserToken;
  const operationId = createOperationId('soldrecon');

  let rows = [];
  try {
    const queryRes = await env.DB.prepare(`
      SELECT
        s.id AS sale_id,
        s.item_id,
        s.sale_date,
        s.platform,
        s.ebay_order_id,
        s.gross_sale_price,
        s.buyer_shipping_paid,
        s.actual_shipping_cost,
        s.platform_fees_amt,
        s.promoted_listing_fee,
        s.payment_processing_amt,
        s.platform_fee_pct,
        s.platform_flat_fee,
        s.true_total_cost,
        s.fee_reconciled_at,
        s.listing_price_at_sale,
        s.sale_price_source,
        i.id AS item_pk,
        i.user_id,
        i.sku,
        i.ebay_listing_id,
        i.current_list_price,
        i.actual_sell_price,
        i.date_listed,
        i.date_acquired,
        i.date_sold,
        i.buyer_shipping_cost,
        i.est_shipping_cost,
        i.boost_pct,
        i.ebay_promoted_rate,
        i.platform_fee_pct AS item_platform_fee_pct,
        i.platform_flat_fee AS item_platform_flat_fee,
        i.true_total_cost AS item_true_total_cost,
        r.shipping_label_cost AS recon_shipping_label_cost,
        r.final_value_fee AS recon_final_value_fee,
        r.regulatory_fee AS recon_regulatory_fee
      FROM auction_sales s
      JOIN auction_items i ON i.id = s.item_id AND i.user_id = s.user_id
      LEFT JOIN ebay_fee_reconciliations r ON r.sale_id = s.id AND r.user_id = s.user_id
      WHERE s.user_id = ?
        AND s.ebay_order_id IS NOT NULL
        AND TRIM(s.ebay_order_id) != ''
        AND (
          s.fee_reconciled_at IS NULL
          OR (COALESCE(s.actual_shipping_cost, 0) <= 0 AND COALESCE(r.shipping_label_cost, 0) <= 0)
        )
      ORDER BY s.sale_date DESC
    `).bind(userId).all();
    rows = queryRes?.results || [];
  } catch (err) {
    result.status = 'failed';
    result.errors = 1;
    await writeSyncAuditSafe(env, {
      operation_id: operationId,
      phase: 'single',
      user_id: userId,
      item_id: null,
      actor,
      operation: SYNC_OPERATIONS.SOLD_RECONCILE,
      direction: 'ebay_to_outpost',
      route: 'internal:reconcileSoldEbaySales',
      changes: [{
        field: 'sold_reconciliation',
        before: null,
        after: {
          checked: 0,
          updated: 0,
          pending_label: 0,
          errors: 1,
          error: 'query_failed'
        }
      }],
      result: 'failed',
      reversible: false,
      irreversible_reason: 'Summary audit entry for automatic sold-item reconciliation.'
    });
    return result;
  }

  // Filter label-only re-checks to the recent window so ancient zero-label rows do not churn quota.
  const candidates = rows.filter((row) => {
    if (!row.fee_reconciled_at) return true;
    const ageDays = daysSinceSale(row.sale_date, nowMs);
    return ageDays <= PENDING_LABEL_WINDOW_DAYS;
  });

  if (candidates.length === 0) {
    await writeSyncAuditSafe(env, {
      operation_id: operationId,
      phase: 'single',
      user_id: userId,
      item_id: null,
      actor,
      operation: SYNC_OPERATIONS.SOLD_RECONCILE,
      direction: 'ebay_to_outpost',
      route: 'internal:reconcileSoldEbaySales',
      changes: [{
        field: 'sold_reconciliation',
        before: null,
        after: { checked: 0, updated: 0, pending_label: 0, errors: 0 }
      }],
      result: 'applied',
      reversible: false,
      irreversible_reason: 'Summary audit entry for automatic sold-item reconciliation.'
    });
    return result;
  }

  let accessToken = options.accessToken || null;
  if (!accessToken) {
    try {
      const tokenRes = await getTokenFn(env, userId);
      accessToken = tokenRes?.accessToken || tokenRes?.token || (typeof tokenRes === 'string' ? tokenRes : null);
    } catch (_) {
      accessToken = null;
    }
  }

  if (!accessToken) {
    result.status = 'skipped';
    await writeSyncAuditSafe(env, {
      operation_id: operationId,
      phase: 'single',
      user_id: userId,
      item_id: null,
      actor,
      operation: SYNC_OPERATIONS.SOLD_RECONCILE,
      direction: 'ebay_to_outpost',
      route: 'internal:reconcileSoldEbaySales',
      changes: [{
        field: 'sold_reconciliation',
        before: null,
        after: { checked: 0, updated: 0, pending_label: 0, errors: 0, skipped: 'no_ebay_token' }
      }],
      result: 'applied',
      reversible: false,
      irreversible_reason: 'Summary audit entry for automatic sold-item reconciliation.'
    });
    return result;
  }

  for (const row of candidates) {
    if (result.subrequest_count >= maxSubrequests) {
      break;
    }
    result.checked += 1;
    const orderId = String(row.ebay_order_id || '').trim();
    const item = {
      id: row.item_id,
      user_id: userId,
      sku: row.sku,
      ebay_listing_id: row.ebay_listing_id,
      current_list_price: row.current_list_price,
      actual_sell_price: row.actual_sell_price,
      date_listed: row.date_listed,
      date_acquired: row.date_acquired,
      date_sold: row.date_sold || row.sale_date,
      buyer_shipping_cost: row.buyer_shipping_cost,
      est_shipping_cost: row.est_shipping_cost,
      boost_pct: row.boost_pct,
      ebay_promoted_rate: row.ebay_promoted_rate,
      platform_fee_pct: row.item_platform_fee_pct ?? row.platform_fee_pct,
      platform_flat_fee: row.item_platform_flat_fee ?? row.platform_flat_fee,
      true_total_cost: row.true_total_cost ?? row.item_true_total_cost
    };

    try {
      const matchedOrder = findMatchingOrder(options.preloadedOrders, orderId);
      const orderData = extractOrderSummary(matchedOrder, item) || {
        orderId,
        legacyOrderId: null,
        lineItemCost: Number(row.gross_sale_price || 0) > 0 ? Number(row.gross_sale_price) : 0,
        deliveryCost: row.buyer_shipping_paid != null ? Number(row.buyer_shipping_paid) : null,
        saleDate: row.sale_date || null,
        buyerHandle: null,
        source: 'existing_sale'
      };

      let financeData = null;
      let financeErrReason = '';
      try {
        financeData = await fetchFinancesFn(env, accessToken, orderId);
        result.subrequest_count += 1;
      } catch (finErr) {
        result.subrequest_count += 1;
        financeData = null;
        financeErrReason = sanitizeAutoCheckReason(finErr?.isTimeout ? 'timeout' : (finErr?.message || 'eBay Finances lookup failed'));
      }

      if (!financeData || !financeData.finances_available) {
        if (Number(row.actual_shipping_cost || 0) <= 0 && Number(row.recon_shipping_label_cost || 0) <= 0) {
          result.pending_label += 1;
        }
        result.reasons[row.sale_id] = financeErrReason || sanitizeAutoCheckReason(financeData?.error || financeData?.message || 'no_finances_transactions');
        continue;
      }

      const labelCost = round2(financeData.shipping_label_cost || 0);
      const hasLabelTxns = Boolean(financeData.has_shipping_label_txns) || labelCost > 0;
      const labelMissing = !hasLabelTxns && labelCost <= 0;
      if (labelMissing) {
        result.pending_label += 1;
        if (Number(row.actual_shipping_cost || 0) <= 0) {
          result.reasons[row.sale_id] = 'eBay Finances has not posted a shipping label cost yet';
        }
      }

      const targetGross = orderData.lineItemCost > 0
        ? round2(orderData.lineItemCost)
        : round2(row.gross_sale_price || 0);
      const targetBuyerShip = orderData.deliveryCost != null
        ? round2(orderData.deliveryCost)
        : round2(row.buyer_shipping_paid || 0);
      const targetFvf = round2(financeData.final_value_fee || 0);
      const targetPromoted = round2(financeData.promoted_listing_fee || 0);
      const targetProcessing = round2(financeData.payment_processing_fee || 0);
      const targetReg = round2(financeData.regulatory_fee || 0);
      // Canonical split: platform_fees_amt stores FVF + regulatory ONLY.
      const targetPlatformFees = round2(targetFvf + targetReg);
      const targetLabel = hasLabelTxns ? labelCost : round2(row.actual_shipping_cost || 0);

      // Preserve existing shipping estimate/actual when Finances has not posted a label yet.
      const effectiveFinanceData = labelMissing
        ? { ...financeData, shipping_label_cost: targetLabel }
        : financeData;

      const hasChanged =
        !row.fee_reconciled_at ||
        row.sale_price_source !== 'ebay_order' ||
        moneyDiffers(row.gross_sale_price, targetGross) ||
        moneyDiffers(row.buyer_shipping_paid, targetBuyerShip) ||
        moneyDiffers(row.platform_fees_amt, targetPlatformFees) ||
        moneyDiffers(row.promoted_listing_fee, targetPromoted) ||
        moneyDiffers(row.payment_processing_amt, targetProcessing) ||
        (hasLabelTxns && moneyDiffers(row.actual_shipping_cost, targetLabel));

      if (!hasChanged) {
        // Idempotent no-op: 0 sale mutations.
        continue;
      }

      await reconcileSaveFn(env, userId, item, orderData, effectiveFinanceData);
      result.updated += 1;
    } catch (recErr) {
      result.errors += 1;
      result.reasons[row.sale_id] = sanitizeAutoCheckReason(recErr?.message || 'could not save updated eBay fee amounts');
    }
  }

  result.status = result.errors > 0
    ? (result.updated > 0 || result.checked > result.errors ? 'partial' : 'failed')
    : 'success';

  await writeSyncAuditSafe(env, {
    operation_id: operationId,
    phase: 'single',
    user_id: userId,
    item_id: null,
    actor,
    operation: SYNC_OPERATIONS.SOLD_RECONCILE,
    direction: 'ebay_to_outpost',
    route: 'internal:reconcileSoldEbaySales',
    changes: [{
      field: 'sold_reconciliation',
      before: null,
      after: {
        checked: result.checked,
        updated: result.updated,
        pending_label: result.pending_label,
        errors: result.errors,
        reasons: result.reasons
      }
    }],
    result: result.status === 'failed' ? 'failed' : 'applied',
    reversible: false,
    irreversible_reason: 'Summary audit entry for automatic sold-item reconciliation.'
  });

  return result;
}

/**
 * Safely auto-repairs stale local listing_status='Active' on items that have:
 *   - a recorded sale in auction_sales
 *   - status = 'Sold'
 *   - listing_status = 'Active'
 *   - canonical eBay listings loaded AND live_ebay_active === false for ebay_listing_id
 *
 * Strictly local-only (zero eBay writes, zero buyer PII in audit rows).
 * If live_ebay_active is true or unknown (canonical missing or no listing ID), skips repair.
 */
export async function repairStaleSoldListingStatus(env, userId, options = {}) {
  const db = env?.DB;
  const actor = options.actor || 'system_job';
  const preloadedCanonical = options.preloadedCanonical || null;
  const route = options.route || 'internal:repairStaleSoldListingStatus';

  const result = {
    status: 'success',
    repaired: 0,
    skipped_live: 0,
    skipped_unknown: 0,
    repaired_item_ids: [],
    repaired_skus: [],
    errors: 0
  };

  if (!db || !userId) {
    result.status = 'skipped';
    return result;
  }

  if (!preloadedCanonical || !Array.isArray(preloadedCanonical.activeListings)) {
    result.status = 'skipped';
    result.reason = 'canonical_listings_unavailable';
    return result;
  }

  const liveActiveByListingId = new Set();
  for (const listing of preloadedCanonical.activeListings) {
    const lid = String(listing?.listing_id || listing?.ebay_listing_id || '').trim();
    if (!lid) continue;
    const normStatus = normalizeListingStatusForSnapshot(listing?.status);
    if (normStatus === 'active') {
      liveActiveByListingId.add(lid);
    }
  }

  const candRes = await db.prepare(`
    SELECT
      i.id, i.sku, i.item_name, i.status, i.listing_status, i.ebay_listing_id,
      s.id AS sale_id, s.ebay_order_id
    FROM auction_items i
    INNER JOIN auction_sales s ON s.item_id = i.id AND s.user_id = i.user_id
    WHERE i.user_id = ?
      AND i.status = 'Sold'
      AND LOWER(TRIM(COALESCE(i.listing_status, ''))) = 'active'
  `).bind(userId).all();

  const seenItemIds = new Set();
  for (const row of (candRes?.results || [])) {
    if (!row?.id || seenItemIds.has(row.id)) continue;
    seenItemIds.add(row.id);

    const lid = String(row.ebay_listing_id || '').trim();
    if (!lid) {
      result.skipped_unknown += 1;
      continue;
    }
    if (liveActiveByListingId.has(lid)) {
      result.skipped_live += 1;
      continue;
    }

    try {
      const updRes = await db.prepare(`
        UPDATE auction_items
        SET listing_status = 'Sold',
            updated_at = datetime('now')
        WHERE id = ? AND user_id = ?
          AND status = 'Sold'
          AND LOWER(TRIM(COALESCE(listing_status, ''))) = 'active'
      `).bind(row.id, userId).run();

      const changesCount = Number(updRes?.meta?.changes ?? updRes?.changes ?? 0);
      if (changesCount === 0) continue;

      const opId = createOperationId('autorep');
      await writeSyncAuditSafe(env, {
        operation_id: opId,
        phase: 'single',
        user_id: userId,
        item_id: row.id,
        sku_snapshot: row.sku || null,
        title_snapshot: row.item_name || null,
        actor,
        operation: SYNC_OPERATIONS.AUTO_REPAIR_LISTING_STATUS,
        direction: 'local_only',
        route,
        changes: [
          { field: 'listing_status', before: row.listing_status || 'Active', after: 'Sold' },
          { field: 'ebay_order_id', before: row.ebay_order_id || null, after: row.ebay_order_id || null }
        ],
        result: 'applied',
        reversible: true,
        notes: `auto-repaired: Sold item with recorded sale${row.ebay_order_id ? ` (order ${row.ebay_order_id})` : ''} and listing ${lid} not live on eBay.`
      });

      result.repaired += 1;
      result.repaired_item_ids.push(row.id);
      result.repaired_skus.push(row.sku || row.id);
    } catch (_) {
      result.errors += 1;
    }
  }

  result.status = result.errors > 0
    ? (result.repaired > 0 ? 'partial' : 'failed')
    : 'success';
  return result;
}
