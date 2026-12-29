/**
 * ebayOperations.js - Recommendation #3 (Phase 3A) Operations Engine:
 *   - Shipping & Fulfillment order queue + bounded tracking cache
 *   - Returns, cancellations, refunds, and disputes (Fulfillment + Finances + Post-Order IAF probe)
 *   - Payouts, funds summary, and staged fee reconciliation + idempotent fee lines
 *   - Preview-first fee reconciliation & local return settlement (HMAC preview_token + env.DB.batch)
 *   - Manual / Muse Buyer Best Offer watchlist & floor check (ready for Phase 3B Negotiation API)
 *
 * Strictly zero Trading XML, zero automated eBay write actions (offers/labels/refunds),
 * zero em dashes, positional ? SQLite bindings only, and never touches
 * outpost_sync_settings.last_ebay_sync_at.
 */

import { computePricingFloors, computeSaleMetrics, isVineItem, resolveVineLandingCost, round2 } from './auction.js';
import { computeFeeBreakdown } from '../../src/utils/feeEngine.js';
import {
  evaluateEbayConnectionCapabilities,
  getStoredEbayScopes
} from './ebayScopes.js';
import {
  evaluateBuyerRequestCapabilities,
  resolveCaseFamily
} from './buyerRequestControl.js';
import {
  evaluateShippingCapabilities,
  buildShippingDegradedMessages,
  SHIPPING_PERMISSION_REQUIRED_MSG
} from './shippingControl.js';
import {
  evaluateOfferAdapterCapabilities,
  isOffersLiveGraphqlEnabled
} from './offerControl.js';
import {
  isOrderCancelled,
  isOrderCancelPending,
  isOrderFulfilled,
  formatShippingServiceLabel,
  formatFulfillmentStatusLabel,
  formatCancelStateLabel
} from '../../src/utils/orderFormatting.js';
import {
  SYNC_OPERATIONS,
  createPreviewToken,
  verifyPreviewToken,
  sha256Hex
} from './syncModel.js';
import {
  createOperationId,
  buildAuditStatement,
  writeSyncAuditSafe,
  findIdempotentAudit
} from './syncAudit.js';
import { stampPipelineFreshness } from './syncLogger.js';
import { toIsoUtc, parseUtcDate } from '../../src/utils/dateFormat.js';
import {
  isZeroTransactionOrEmptyRecon,
  classifySaleFeeDiscrepancy,
  loadSaleAuditDiscrepancyContext,
  sanitizeAutoCheckReason
} from './feeDiscrepancy.js';
import {
  getEbayUserToken,
  getEbayApiBase,
  fetchWithTimeout,
  scanFulfillmentOrders,
  fetchEbayOrderById,
  fetchEbayOrderShippingFulfillments,
  fetchEbayOrderFinances,
  fetchEbayFinancesTransactionsRange,
  fetchEbayPayouts,
  fetchEbaySellerFundsSummary,
  fetchEbayPostOrderReturnsProbe,
  summarizeOrderFinancesTransactions,
  extractFeeLinesFromTransactions,
  buildFinancesSummary,
  ebayOrderIdsEquivalent,
  normalizeEbayOrderId
} from '../api/ebay/tokenHelper.js';

export const MAX_TRACKING_FETCHES_PER_PULL = 6;
export const MAX_CANCEL_DETAIL_FETCHES_PER_PULL = 2;
export const MAX_TARGETED_FINANCES_FETCHES = 15;
export const MAX_TARGETED_FINANCES_FALLBACK = 6;
export const OPS_PULL_SUBREQUEST_HARD_CAP = 16;
export const MAX_BACKFILL_ORDER_PAGES = 6;
export const MAX_FINANCES_DATE_RANGE_PAGES = 4;
export const MAX_OPS_SINCE_DAYS = 730;
const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

const OPEN_CASE_STATUSES = new Set([
  'OPEN',
  'IN_PROGRESS',
  'WAITING_FOR_SELLER_RESPONSE',
  'WAITING_FOR_RETURN_LABEL',
  'WAITING_FOR_RMA',
  'ACTION_NEEDED',
  'PENDING',
  'RETURN_REQUESTED',
  'RETURN_WAITING_FOR_RMA',
  'RETURN_ITEM_DELIVERED',
  'ITEM_DELIVERED',
  'REPLACEMENT_REQUESTED',
  'DISPUTE_OPEN',
  'UNDER_REVIEW'
]);

const VALID_OFFER_STATUSES = new Set([
  'open', 'accepted', 'declined', 'countered', 'expired', 'withdrawn'
]);

function safeJsonParse(raw, fallback = {}) {
  if (raw && typeof raw === 'object') return raw;
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch (_) {
    return fallback;
  }
}

function normalizeAmount(val) {
  const n = Number(val);
  return Number.isFinite(n) ? round2(n) : 0;
}

function extractOrderFinancials(order) {
  const lineItems = Array.isArray(order?.lineItems) ? order.lineItems : [];
  let grossItem = 0;
  let shipByDate = null;
  let shippingService = null;
  let firstListingId = null;
  let firstSku = null;
  let firstTitle = null;

  for (const li of lineItems) {
    grossItem += parseFloat(li?.lineItemCost?.value || '0') || 0;
    const liShipBy = li?.lineItemFulfillmentInstructions?.shipByDate || null;
    if (liShipBy && (!shipByDate || liShipBy < shipByDate)) {
      shipByDate = liShipBy;
    }
    if (!firstListingId && (li?.legacyItemId || li?.itemId)) {
      firstListingId = String(li.legacyItemId || li.itemId).trim();
    }
    if (!firstSku && li?.sku) firstSku = String(li.sku).trim();
    if (!firstTitle && li?.title) firstTitle = String(li.title).trim();
  }

  const startInst = Array.isArray(order?.fulfillmentStartInstructions) ? order.fulfillmentStartInstructions[0] : null;
  const maxEstDelivery = startInst?.maxEstimatedDeliveryDate || null;
  shippingService = startInst?.shippingStep?.shippingServiceCode || null;

  const buyerShip = parseFloat(order?.pricingSummary?.deliveryCost?.value || '0') || 0;
  const refunds = Array.isArray(order?.paymentSummary?.refunds) ? order.paymentSummary.refunds : [];
  let refundTotal = 0;
  for (const r of refunds) {
    refundTotal += Math.abs(parseFloat(r?.amount?.value || '0') || 0);
  }

  return {
    grossItem: round2(grossItem),
    buyerShip: round2(buyerShip),
    refundTotal: round2(refundTotal),
    currency: order?.pricingSummary?.total?.currency || 'USD',
    lineItemCount: Math.max(1, lineItems.length),
    shipByDate,
    maxEstDelivery,
    shippingService,
    firstListingId,
    firstSku,
    firstTitle,
    refunds
  };
}

function matchSaleForOrder(order, sales, itemsByListingId, itemsBySku) {
  const orderId = normalizeEbayOrderId(order?.orderId);
  const legacyId = normalizeEbayOrderId(order?.legacyOrderId);
  for (const s of sales) {
    if (orderId && s.ebay_order_id && ebayOrderIdsEquivalent(s.ebay_order_id, orderId)) {
      return { sale: s, item_id: s.item_id || null };
    }
    if (legacyId && s.ebay_order_id && ebayOrderIdsEquivalent(s.ebay_order_id, legacyId)) {
      return { sale: s, item_id: s.item_id || null };
    }
  }
  const lineItems = Array.isArray(order?.lineItems) ? order.lineItems : [];
  for (const li of lineItems) {
    const lid = String(li?.legacyItemId || li?.itemId || '').trim();
    const sku = String(li?.sku || '').trim().toLowerCase();
    const item = (lid && itemsByListingId.get(lid)) || (sku && itemsBySku.get(sku)) || null;
    if (item) {
      const byItem = sales.find(s => s.item_id === item.id);
      return { sale: byItem || null, item_id: item.id };
    }
  }
  return { sale: null, item_id: null };
}

async function execBatchChunked(db, stmts, chunkSize = 75) {
  if (!stmts || stmts.length === 0) return;
  if (typeof db.batch !== 'function') {
    for (const stmt of stmts) await stmt.run();
    return;
  }
  for (let i = 0; i < stmts.length; i += chunkSize) {
    await db.batch(stmts.slice(i, i + chunkSize));
  }
}

function buildOrderAndCaseUpserts(db, userId, order, fin, sale, item_id) {
  const oid = normalizeEbayOrderId(order?.orderId);
  if (!oid) return { orderStmt: null, caseStmts: [] };

  const cancelState = String(order?.cancelStatus?.cancelState || 'NONE_REQUESTED').toUpperCase();
  const paymentStatus = String(order?.orderPaymentStatus || 'UNKNOWN').toUpperCase();
  const fulfillmentStatus = String(order?.orderFulfillmentStatus || 'UNKNOWN').toUpperCase();
  const buyerHandle = order?.buyer?.username || null;
  const orderCreatedAt = order?.creationDate || null;
  const orderLastMod = order?.lastModifiedDate || null;
  const rawSummary = JSON.stringify({
    cancelRequests: order?.cancelStatus?.cancelRequests || [],
    refunds: fin.refunds,
    fulfillmentStatus,
    paymentStatus
  });

  const orderStmt = db.prepare(`
    INSERT INTO ebay_orders (
      id, user_id, ebay_order_id, legacy_order_id, sale_id, item_id,
      ebay_listing_id, sku, title_snapshot, buyer_handle,
      order_created_at, order_last_modified_at,
      order_payment_status, order_fulfillment_status,
      ship_by_date, max_estimated_delivery_date,
      cancel_state, shipping_service_code,
      gross_item_amount, buyer_shipping_amount, refund_total_amount,
      currency, line_item_count, raw_summary_json, synced_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    ON CONFLICT(user_id, ebay_order_id) DO UPDATE SET
      legacy_order_id             = COALESCE(excluded.legacy_order_id, ebay_orders.legacy_order_id),
      sale_id                     = COALESCE(excluded.sale_id, ebay_orders.sale_id),
      item_id                     = COALESCE(excluded.item_id, ebay_orders.item_id),
      ebay_listing_id             = COALESCE(excluded.ebay_listing_id, ebay_orders.ebay_listing_id),
      sku                         = COALESCE(excluded.sku, ebay_orders.sku),
      title_snapshot              = COALESCE(excluded.title_snapshot, ebay_orders.title_snapshot),
      buyer_handle                = COALESCE(excluded.buyer_handle, ebay_orders.buyer_handle),
      order_last_modified_at      = excluded.order_last_modified_at,
      order_payment_status        = excluded.order_payment_status,
      order_fulfillment_status    = excluded.order_fulfillment_status,
      ship_by_date                = COALESCE(excluded.ship_by_date, ebay_orders.ship_by_date),
      max_estimated_delivery_date = COALESCE(excluded.max_estimated_delivery_date, ebay_orders.max_estimated_delivery_date),
      cancel_state                = excluded.cancel_state,
      shipping_service_code       = COALESCE(excluded.shipping_service_code, ebay_orders.shipping_service_code),
      gross_item_amount           = excluded.gross_item_amount,
      buyer_shipping_amount       = excluded.buyer_shipping_amount,
      refund_total_amount         = excluded.refund_total_amount,
      raw_summary_json            = excluded.raw_summary_json,
      synced_at                   = datetime('now'),
      updated_at                  = datetime('now')
  `).bind(
    `eord_${userId.slice(-6)}_${oid.replace(/[^a-zA-Z0-9_-]/g, '')}`,
    userId, oid, order?.legacyOrderId || null, sale?.id || null, item_id || null,
    fin.firstListingId, fin.firstSku, fin.firstTitle, buyerHandle,
    orderCreatedAt, orderLastMod,
    paymentStatus, fulfillmentStatus,
    fin.shipByDate, fin.maxEstDelivery,
    cancelState, fin.shippingService,
    fin.grossItem, fin.buyerShip, fin.refundTotal,
    fin.currency, fin.lineItemCount, rawSummary
  );

  const caseStmts = [];
  // Extract Fulfillment cancellation cases
  if (cancelState !== 'NONE_REQUESTED') {
    const reqInfo = order?.cancelStatus?.cancelRequests?.[0] || {};
    const reqAction = cancelState === 'IN_PROGRESS' ? 1 : 0;
    caseStmts.push(
      db.prepare(`
        INSERT INTO ebay_post_order_cases (
          id, user_id, case_source, external_case_id, case_type,
          ebay_order_id, sale_id, item_id, buyer_handle,
          case_status, requires_action, reason, claim_amount, refund_amount,
          currency, response_due_at, opened_at, closed_at, raw_summary_json, synced_at, updated_at
        ) VALUES (?, ?, 'fulfillment_cancel', ?, 'cancellation', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
        ON CONFLICT(user_id, case_source, external_case_id) DO UPDATE SET
          case_status      = excluded.case_status,
          requires_action  = excluded.requires_action,
          sale_id          = COALESCE(excluded.sale_id, ebay_post_order_cases.sale_id),
          item_id          = COALESCE(excluded.item_id, ebay_post_order_cases.item_id),
          reason           = COALESCE(excluded.reason, ebay_post_order_cases.reason),
          refund_amount    = MAX(ebay_post_order_cases.refund_amount, excluded.refund_amount),
          raw_summary_json = excluded.raw_summary_json,
          synced_at        = datetime('now'),
          updated_at       = datetime('now')
      `).bind(
        `case_fc_${oid.replace(/[^a-zA-Z0-9_-]/g, '')}`,
        userId, oid, oid, sale?.id || null, item_id || null, buyerHandle,
        cancelState, reqAction, reqInfo.cancelReason || 'Order cancellation',
        fin.grossItem, fin.refundTotal, fin.currency,
        reqInfo.responseDueDate || null, reqInfo.cancelRequestedDate || orderLastMod,
        cancelState === 'CANCELED' ? (reqInfo.cancelCompletedDate || orderLastMod) : null,
        JSON.stringify({ cancelState, cancelRequests: order?.cancelStatus?.cancelRequests || [] })
      )
    );
  }

  // Extract Fulfillment refund cases
  for (let rIdx = 0; rIdx < fin.refunds.length; rIdx++) {
    const ref = fin.refunds[rIdx];
    const refId = String(ref?.refundId || ref?.refundReferenceId || `${oid}-ref-${rIdx}`);
    const refAmt = Math.abs(parseFloat(ref?.amount?.value || '0') || 0);
    const refStatus = String(ref?.refundStatus || 'REFUNDED').toUpperCase();
    caseStmts.push(
      db.prepare(`
        INSERT INTO ebay_post_order_cases (
          id, user_id, case_source, external_case_id, case_type,
          ebay_order_id, sale_id, item_id, buyer_handle,
          case_status, requires_action, reason, claim_amount, refund_amount,
          currency, opened_at, raw_summary_json, synced_at, updated_at
        ) VALUES (?, ?, 'fulfillment_refund', ?, 'refund', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
        ON CONFLICT(user_id, case_source, external_case_id) DO UPDATE SET
          case_status      = excluded.case_status,
          requires_action  = excluded.requires_action,
          sale_id          = COALESCE(excluded.sale_id, ebay_post_order_cases.sale_id),
          item_id          = COALESCE(excluded.item_id, ebay_post_order_cases.item_id),
          refund_amount    = excluded.refund_amount,
          raw_summary_json = excluded.raw_summary_json,
          synced_at        = datetime('now'),
          updated_at       = datetime('now')
      `).bind(
        `case_fr_${refId.replace(/[^a-zA-Z0-9_-]/g, '')}`,
        userId, refId, oid, sale?.id || null, item_id || null, buyerHandle,
        refStatus, refStatus === 'PENDING' ? 1 : 0, ref?.reasonForRefund || 'Order refund',
        refAmt, refAmt, ref?.amount?.currency || fin.currency,
        ref?.refundDate || orderLastMod, JSON.stringify(ref)
      )
    );
  }

  return { orderStmt, caseStmts };
}

/**
 * Fetches historical Fulfillment API orders using creationdate:[from..to]
 * with bounded pagination (max 6 pages / up to 600 orders per call).
 */
export async function fetchFulfillmentOrdersByDateRange(env, accessToken, options = {}) {
  const fromDate = String(options.fromDate || '').trim();
  const toDate = String(options.toDate || '').trim();
  if (!ISO_DATE_ONLY_RE.test(fromDate)) {
    throw new Error('from date must use YYYY-MM-DD format');
  }
  const safeLimit = Math.min(Math.max(parseInt(options.limit || '100', 10) || 100, 1), 200);
  const maxPages = Math.min(Math.max(parseInt(options.maxPages || String(MAX_BACKFILL_ORDER_PAGES), 10) || MAX_BACKFILL_ORDER_PAGES, 1), MAX_BACKFILL_ORDER_PAGES);
  const fromIso = `${fromDate}T00:00:00.000Z`;
  const toIso = ISO_DATE_ONLY_RE.test(toDate) ? `${toDate}T23:59:59.999Z` : new Date().toISOString();
  if (fromIso > toIso) {
    return { orders: [], subrequests: 0 };
  }

  const base = getEbayApiBase(env);
  const filter = `creationdate:[${fromIso}..${toIso}]`;
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
    'Content-Type': 'application/json'
  };

  const orders = [];
  let offset = 0;
  let subrequests = 0;

  for (let page = 0; page < maxPages; page++) {
    const url = `${base}/sell/fulfillment/v1/order?limit=${safeLimit}&offset=${offset}&filter=${encodeURIComponent(filter)}`;
    const res = await fetchWithTimeout(url, { method: 'GET', headers }, 15000);
    subrequests++;
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const e = new Error(`Fulfillment API historical orders error (${res.status}): ${errText.slice(0, 200)}`);
      e.statusCode = res.status;
      throw e;
    }
    const data = await res.json().catch(() => ({}));
    const pageOrders = Array.isArray(data?.orders) ? data.orders : [];
    orders.push(...pageOrders);
    offset += pageOrders.length;
    if (!data?.next || pageOrders.length === 0 || (data?.total != null && offset >= Number(data.total))) {
      break;
    }
  }

  return { orders, subrequests };
}

export async function getOldestCachedOrderDate(db, userId) {
  const row = await db.prepare(
    'SELECT MIN(substr(order_created_at, 1, 10)) AS oldest_date, COUNT(*) AS cnt FROM ebay_orders WHERE user_id = ?'
  ).bind(userId).first();
  return {
    oldest_date: row?.oldest_date && ISO_DATE_ONLY_RE.test(String(row.oldest_date)) ? String(row.oldest_date) : null,
    count: Number(row?.cnt || 0)
  };
}

/**
 * Backfills historical Fulfillment API orders for a date range into D1
 * without modifying outpost_sync_settings.last_ebay_sync_at.
 */
export async function backfillHistoricalOrders(env, userId, options = {}) {
  const db = env?.DB;
  if (!db) throw new Error('Database binding unavailable');

  const fromDate = String(options.from || '').trim();
  const toDate = String(options.to || '').trim();
  if (!ISO_DATE_ONLY_RE.test(fromDate)) {
    throw new Error('from date must use YYYY-MM-DD format');
  }

  let subrequestCount = 0;
  let accessToken = options.accessToken || null;
  if (!accessToken) {
    subrequestCount++;
    accessToken = await getEbayUserToken(env, userId);
  }

  const fetched = await fetchFulfillmentOrdersByDateRange(env, accessToken, {
    fromDate,
    toDate,
    limit: options.limit || 100,
    maxPages: options.maxPages || MAX_BACKFILL_ORDER_PAGES
  });
  subrequestCount += fetched.subrequests;

  if (fetched.orders.length === 0) {
    return { backfilled_count: 0, subrequest_count: subrequestCount };
  }

  const [salesRes, itemsRes] = await db.batch([
    db.prepare('SELECT id, item_id, ebay_order_id, ebay_order_id_legacy FROM auction_sales WHERE user_id = ?').bind(userId),
    db.prepare('SELECT id, sku, ebay_listing_id, ebay_inventory_sku FROM auction_items WHERE user_id = ?').bind(userId)
  ]);

  const sales = salesRes?.results || [];
  const items = itemsRes?.results || [];
  const itemsByListingId = new Map();
  const itemsBySku = new Map();
  for (const it of items) {
    if (it.ebay_listing_id) itemsByListingId.set(String(it.ebay_listing_id).trim(), it);
    if (it.sku) itemsBySku.set(String(it.sku).trim().toLowerCase(), it);
    if (it.ebay_inventory_sku) itemsBySku.set(String(it.ebay_inventory_sku).trim().toLowerCase(), it);
  }

  const orderWriteStmts = [];
  const caseWriteStmts = [];
  for (const order of fetched.orders) {
    const fin = extractOrderFinancials(order);
    const { sale, item_id } = matchSaleForOrder(order, sales, itemsByListingId, itemsBySku);
    const built = buildOrderAndCaseUpserts(db, userId, order, fin, sale, item_id);
    if (built.orderStmt) orderWriteStmts.push(built.orderStmt);
    if (built.caseStmts.length > 0) caseWriteStmts.push(...built.caseStmts);
  }

  await execBatchChunked(db, [...orderWriteStmts, ...caseWriteStmts]);
  return {
    backfilled_count: orderWriteStmts.length,
    subrequest_count: subrequestCount
  };
}

/**
 * Resolves the eBay Finances API base URL matching the active environment.
 */
function getFinancesBaseForOps(env) {
  const apiBase = String(getEbayApiBase(env) || '');
  return apiBase.includes('sandbox') ? 'https://apiz.sandbox.ebay.com' : 'https://apiz.ebay.com';
}

/**
 * Fetches Finances API transactions for an explicit YYYY-MM-DD date range
 * with bounded pagination (max 4 pages) and AbortSignal.timeout(15000).
 */
export async function fetchFinancesTransactionsByDateRange(env, accessToken, options = {}) {
  const fromDate = String(options.fromDate || '').trim();
  const toDate = String(options.toDate || '').trim();
  if (!ISO_DATE_ONLY_RE.test(fromDate)) {
    return { ok: false, transactions: [], subrequests: 0, error: 'from date must use YYYY-MM-DD format' };
  }
  const safeLimit = Math.min(Math.max(parseInt(options.limit || '200', 10) || 200, 1), 200);
  const maxPages = Math.min(Math.max(parseInt(options.maxPages || String(MAX_FINANCES_DATE_RANGE_PAGES), 10) || MAX_FINANCES_DATE_RANGE_PAGES, 1), MAX_FINANCES_DATE_RANGE_PAGES);
  const fromIso = `${fromDate}T00:00:00.000Z`;
  const toIso = ISO_DATE_ONLY_RE.test(toDate) ? `${toDate}T23:59:59.999Z` : new Date().toISOString();
  if (fromIso > toIso) {
    return { ok: true, transactions: [], subrequests: 0, error: null };
  }

  const financesBase = getFinancesBaseForOps(env);
  const dateFilter = `transactionDate:[${fromIso}..${toIso}]`;
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US'
  };

  const transactions = [];
  let offset = 0;
  let subrequests = 0;
  for (let page = 0; page < maxPages; page++) {
    const qs = new URLSearchParams({ limit: String(safeLimit), offset: String(offset), filter: dateFilter });
    const url = `${financesBase}/sell/finances/v1/transaction?${qs.toString()}`;
    let res;
    try {
      subrequests++;
      res = await fetchWithTimeout(url, { headers }, 15000);
    } catch (e) {
      return { ok: page > 0, transactions, subrequests, error: e?.message || 'Finances range fetch failed' };
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return {
        ok: page > 0,
        transactions,
        subrequests,
        error: `Finances API range error (${res.status}): ${errText.slice(0, 160)}`
      };
    }
    const data = await res.json().catch(() => ({}));
    const pageTxns = Array.isArray(data?.transactions) ? data.transactions : [];
    transactions.push(...pageTxns);
    offset += pageTxns.length;
    if (!data?.next || pageTxns.length === 0 || (data?.total != null && offset >= Number(data.total))) {
      break;
    }
  }
  return { ok: true, transactions, subrequests, error: null };
}

/**
 * Builds idempotent upsert statements for ebay_fee_reconciliations and
 * ebay_reconciliation_fee_lines without modifying auction_sales.
 */
function buildReconUpsertStatements(db, userId, matchSale, oid, orderTxns, existingReconBySaleId) {
  const summary = summarizeOrderFinancesTransactions(oid, orderTxns);
  if (
    summary.final_value_fee === 0 &&
    summary.shipping_label_cost === 0 &&
    !summary.has_shipping_label_txns &&
    summary.promoted_listing_fee === 0 &&
    summary.regulatory_fee === 0 &&
    summary.payment_processing_fee === 0
  ) {
    return null;
  }

  const existingRecon = existingReconBySaleId.get(matchSale.id);
  const reconId = existingRecon?.id || `recon-${crypto.randomUUID()}`;
  const estimatedFees = round2(Number(matchSale.platform_fees_amt || 0));
  const actualPlatformFees = round2(
    summary.final_value_fee + summary.promoted_listing_fee + summary.payment_processing_fee + summary.regulatory_fee
  );
  const feeDelta = parseFloat((actualPlatformFees - estimatedFees).toFixed(4));
  const finSellerGross = summary.seller_gross_amount ?? summary.gross_sale_amount ?? 0;
  const gross = Number(matchSale.gross_sale_price || finSellerGross || 0);
  const buyerShip = Number(matchSale.buyer_shipping_paid || 0);
  const trueCost = Number(matchSale.true_total_cost || 0);
  const effectiveShipping = summary.has_shipping_label_txns
    ? summary.shipping_label_cost
    : (summary.shipping_label_cost > 0 ? summary.shipping_label_cost : Number(matchSale.actual_shipping_cost || 0));
  const netProceeds = round2(gross + buyerShip - actualPlatformFees - effectiveShipping);
  const metrics = computeSaleMetrics({
    gross_sale_price: gross,
    buyer_shipping_paid: buyerShip,
    actual_shipping_cost: effectiveShipping,
    platform_fee_pct: 0,
    platform_flat_fee: 0,
    payment_processing_amt: summary.payment_processing_fee,
    promoted_listing_fee: summary.promoted_listing_fee,
    net_proceeds: netProceeds,
    true_total_cost: trueCost
  });

  const stmts = [
    db.prepare(`
      INSERT INTO ebay_fee_reconciliations (
        id, sale_id, user_id, ebay_order_id,
        final_value_fee, promoted_listing_fee, shipping_label_cost,
        payment_processing_fee, regulatory_fee,
        total_ebay_fees, estimated_fees, fee_delta, reconciled_net_profit,
        promoted_listing_rate, promoted_listing_active, finances_api_raw, reconciled_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(sale_id) DO UPDATE SET
        ebay_order_id           = excluded.ebay_order_id,
        final_value_fee         = excluded.final_value_fee,
        promoted_listing_fee    = excluded.promoted_listing_fee,
        shipping_label_cost     = excluded.shipping_label_cost,
        payment_processing_fee  = excluded.payment_processing_fee,
        regulatory_fee          = excluded.regulatory_fee,
        total_ebay_fees         = excluded.total_ebay_fees,
        estimated_fees          = excluded.estimated_fees,
        fee_delta               = excluded.fee_delta,
        reconciled_net_profit   = excluded.reconciled_net_profit,
        promoted_listing_rate   = excluded.promoted_listing_rate,
        promoted_listing_active = excluded.promoted_listing_active,
        finances_api_raw        = excluded.finances_api_raw,
        reconciled_at           = datetime('now')
    `).bind(
      reconId, matchSale.id, userId, oid,
      summary.final_value_fee, summary.promoted_listing_fee, summary.shipping_label_cost,
      summary.payment_processing_fee, summary.regulatory_fee,
      summary.total_ebay_fees, estimatedFees, feeDelta, metrics.net_profit,
      summary.promoted_listing_rate, summary.promoted_listing_active ? 1 : 0,
      buildFinancesSummary(orderTxns)
    ),
    db.prepare('DELETE FROM ebay_reconciliation_fee_lines WHERE reconciliation_id = ? AND user_id = ?').bind(reconId, userId)
  ];

  const feeLines = extractFeeLinesFromTransactions(orderTxns, {
    reconciliationId: reconId,
    saleId: matchSale.id,
    userId,
    ebayOrderId: oid
  });
  for (const line of feeLines) {
    stmts.push(
      db.prepare(`
        INSERT INTO ebay_reconciliation_fee_lines (
          id, reconciliation_id, sale_id, user_id, ebay_order_id,
          transaction_type, fee_type, amount, description, occurred_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        line.id, line.reconciliation_id, line.sale_id, line.user_id, line.ebay_order_id,
        line.transaction_type, line.fee_type, line.amount, line.description, line.occurred_at
      )
    );
  }
  return { reconId, stmts };
}

/**
 * Fetches eBay Finances transactions by exact orderId (with legacy order ID fallback)
 * for targeted sales regardless of the default 90-day pull window, bounded by
 * subrequest cap and AbortSignal.timeout(15000).
 * Never mutates auction_sales or outpost_sync_settings.last_ebay_sync_at.
 */
async function pullTargetedFinancesForSales(env, userId, targetSales, existingReconBySaleId, options = {}) {
  const db = env?.DB;
  const maxFetches = Math.min(Math.max(Number(options.maxFetches) || MAX_TARGETED_FINANCES_FETCHES, 1), MAX_TARGETED_FINANCES_FETCHES);
  let subrequestCount = 0;
  let accessToken = options.accessToken || null;
  if (!accessToken) {
    subrequestCount++;
    accessToken = await getEbayUserToken(env, userId);
  }

  const reconWriteStmts = [];
  let fetchedOrders = 0;
  let stagedSales = 0;
  let transactionCount = 0;
  const errors = [];

  for (const sale of targetSales) {
    if (fetchedOrders >= maxFetches) break;
    const primaryOid = normalizeEbayOrderId(sale?.ebay_order_id);
    if (!primaryOid) continue;

    fetchedOrders++;
    subrequestCount++;
    let fin = await fetchEbayOrderFinances(env, accessToken, primaryOid);
    let resolvedOid = primaryOid;

    const legacyOid = normalizeEbayOrderId(sale?.ebay_order_id_legacy);
    if (
      fin?.finances_available &&
      (!Array.isArray(fin.raw) || fin.raw.length === 0) &&
      legacyOid &&
      legacyOid !== primaryOid &&
      fetchedOrders < maxFetches
    ) {
      fetchedOrders++;
      subrequestCount++;
      const legFin = await fetchEbayOrderFinances(env, accessToken, legacyOid);
      if (legFin?.finances_available && Array.isArray(legFin.raw) && legFin.raw.length > 0) {
        fin = legFin;
        resolvedOid = legacyOid;
      }
    }

    if (!fin?.finances_available) {
      errors.push(`${primaryOid}: ${fin?.error || fin?.message || 'Finances lookup unavailable'}`);
      continue;
    }
    const rawTxns = Array.isArray(fin.raw) ? fin.raw : [];
    transactionCount += rawTxns.length;
    if (rawTxns.length === 0) continue;

    const built = buildReconUpsertStatements(db, userId, sale, resolvedOid, rawTxns, existingReconBySaleId);
    if (!built) continue;
    reconWriteStmts.push(...built.stmts);
    existingReconBySaleId.set(sale.id, { id: built.reconId, sale_id: sale.id, ebay_order_id: resolvedOid });
    stagedSales++;
  }

  await execBatchChunked(db, reconWriteStmts);
  return {
    ok: errors.length === 0 || stagedSales > 0,
    fetched_orders: fetchedOrders,
    staged_sales: stagedSales,
    transaction_count: transactionCount,
    subrequest_count: subrequestCount,
    errors
  };
}

/**
 * Pulls Fulfillment orders, bounded uncached tracking, Finances 90d transactions,
 * payouts, seller funds summary, and optional Post-Order IAF return probe.
 * Supports targeted sale_ids (queries Finances by orderId regardless of 90d window)
 * and explicit historical from/to date ranges (up to 365+ days).
 * NEVER modifies outpost_sync_settings.last_ebay_sync_at.
 * NEVER mutates auction_sales rows (stages verified fee rows in ebay_fee_reconciliations
 * and idempotently replaces ebay_reconciliation_fee_lines per reconciliation_id).
 */
export async function pullEbayOperations(env, userId, options = {}) {
  const db = env?.DB;
  if (!db) throw new Error('Database binding unavailable');

  const actor = options.actor || 'jon_ui';
  const rawFrom = String(options.from || '').trim();
  const rawTo = String(options.to || '').trim();
  const explicitFrom = ISO_DATE_ONLY_RE.test(rawFrom) ? rawFrom : '';
  const explicitTo = ISO_DATE_ONLY_RE.test(rawTo) ? rawTo : '';
  const targetedSaleIds = Array.isArray(options.saleIds) && options.saleIds.length > 0
    ? [...new Set(options.saleIds.map(s => String(s || '').trim()).filter(Boolean))]
    : [];
  const sinceDays = Math.min(Math.max(Number(options.sinceDays) || 90, 1), MAX_OPS_SINCE_DAYS);
  const financesSinceDays = Math.min(sinceDays, 365);
  const maxOrderPages = sinceDays > 90 ? Math.min(MAX_BACKFILL_ORDER_PAGES, 4) : 2;
  const probePostOrder = options.probePostOrder !== false;
  const maxTrackingFetches = Number.isFinite(Number(options.maxTrackingFetches))
    ? Math.max(0, Math.min(MAX_TRACKING_FETCHES_PER_PULL, Number(options.maxTrackingFetches)))
    : MAX_TRACKING_FETCHES_PER_PULL;
  let subrequestCount = 0;

  let accessToken = options.accessToken || null;
  if (!accessToken) {
    subrequestCount++;
    accessToken = await getEbayUserToken(env, userId);
  }

  const [salesRes, itemsRes, existingFulfillRes, existingReconRes, existingSnapRes] = await db.batch([
    db.prepare('SELECT id, item_id, ebay_order_id, ebay_order_id_legacy, sale_date, gross_sale_price, platform_fees_amt, promoted_listing_fee, actual_shipping_cost, buyer_shipping_paid, true_total_cost, fee_reconciled_at, platform FROM auction_sales WHERE user_id = ?').bind(userId),
    db.prepare('SELECT id, sku, ebay_listing_id, ebay_inventory_sku, item_name FROM auction_items WHERE user_id = ?').bind(userId),
    db.prepare('SELECT DISTINCT ebay_order_id FROM ebay_order_fulfillments WHERE user_id = ?').bind(userId),
    db.prepare('SELECT id, sale_id, ebay_order_id FROM ebay_fee_reconciliations WHERE user_id = ?').bind(userId),
    db.prepare('SELECT capabilities_json FROM ebay_funds_snapshots WHERE user_id = ?').bind(userId)
  ]);

  const sales = salesRes?.results || [];
  const items = itemsRes?.results || [];
  const cachedTrackingOrders = new Set((existingFulfillRes?.results || []).map(r => String(r.ebay_order_id || '')));
  const existingReconBySaleId = new Map();
  for (const r of (existingReconRes?.results || [])) existingReconBySaleId.set(r.sale_id, r);
  const prevCaps = safeJsonParse(existingSnapRes?.results?.[0]?.capabilities_json, {});

  // Fast path: targeted sale_ids Finances reconciliation by orderId (any age, bounded subrequests)
  if (targetedSaleIds.length > 0 && !explicitFrom) {
    const idSet = new Set(targetedSaleIds);
    const targetSales = sales.filter(s => idSet.has(s.id) && normalizeEbayOrderId(s.ebay_order_id));
    const targetedRes = await pullTargetedFinancesForSales(env, userId, targetSales, existingReconBySaleId, {
      accessToken,
      maxFetches: MAX_TARGETED_FINANCES_FETCHES
    });
    subrequestCount += targetedRes.subrequest_count;
    const pullStatus = targetedRes.errors.length === 0
      ? 'success'
      : (targetedRes.staged_sales > 0 ? 'partial' : 'failed');
    const opId = createOperationId('opsfin');
    await writeSyncAuditSafe(env, {
      operation_id: opId,
      phase: 'single',
      user_id: userId,
      item_id: null,
      actor,
      operation: SYNC_OPERATIONS.PULL_EBAY_OPERATIONS,
      direction: 'ebay_to_outpost',
      route: 'POST /api/ebay/operations/pull',
      changes: [{
        field: 'targeted_finances_pull',
        before: null,
        after: {
          status: pullStatus,
          requested_sale_ids: targetedSaleIds,
          matched_sales: targetSales.length,
          fetched_orders: targetedRes.fetched_orders,
          transactions: targetedRes.transaction_count,
          staged_sales: targetedRes.staged_sales,
          subrequest_count: subrequestCount
        }
      }],
      result: pullStatus === 'failed' ? 'failed' : 'applied',
      reversible: false,
      irreversible_reason: 'Targeted Finances pull stages read-only fee reconciliations without altering auction_sales or last_ebay_sync_at.',
      notes: targetedRes.errors.length > 0
        ? targetedRes.errors.join('; ')
        : `Staged ${targetedRes.staged_sales} targeted sale(s) from ${targetedRes.fetched_orders} Finances orderId lookup(s).`
    });
    return {
      success: pullStatus !== 'failed',
      mode: 'targeted_finances',
      operation_id: opId,
      status: pullStatus,
      subrequest_count: subrequestCount,
      requested_count: targetedSaleIds.length,
      matched_count: targetSales.length,
      fetched_orders: targetedRes.fetched_orders,
      staged_sales: targetedRes.staged_sales,
      transaction_count: targetedRes.transaction_count,
      errors: targetedRes.errors,
      synced_at: new Date().toISOString().replace(/\.000Z$/, 'Z')
    };
  }

  const itemsByListingId = new Map();
  const itemsBySku = new Map();
  for (const it of items) {
    if (it.ebay_listing_id) itemsByListingId.set(String(it.ebay_listing_id).trim(), it);
    if (it.sku) itemsBySku.set(String(it.sku).trim().toLowerCase(), it);
    if (it.ebay_inventory_sku) itemsBySku.set(String(it.ebay_inventory_sku).trim().toLowerCase(), it);
  }

  const pillarStatus = {
    orders: { ok: false, count: 0, error: null },
    tracking: { ok: true, count: 0, fetched: 0, skipped_cached: 0, error: null },
    finances_transactions: { ok: false, count: 0, staged_sales: 0, skipped_partial_window: 0, skipped_partial_window_orders: [], error: null },
    payouts: { ok: false, count: 0, error: null },
    funds_summary: { ok: false, error: null },
    post_order_returns: { ok: false, capability: prevCaps.post_order_returns || 'not_probed', count: 0, status: null, error: null }
  };

  // 1. Fulfillment Orders (90d window)
  let orders = [];
  const orderMatchMap = new Map();
  const orderWriteStmts = [];
  const caseWriteStmts = [];
  const trackingWriteStmts = [];
  const payoutWriteStmts = [];
  const reconWriteStmts = [];

  try {
    if (explicitFrom) {
      const rangeRes = await fetchFulfillmentOrdersByDateRange(env, accessToken, {
        fromDate: explicitFrom,
        toDate: explicitTo,
        limit: 100,
        maxPages: MAX_BACKFILL_ORDER_PAGES
      });
      orders = rangeRes.orders;
      subrequestCount += Math.max(1, rangeRes.subrequests);
    } else {
      orders = await scanFulfillmentOrders(env, accessToken, { limit: 200, maxPages: maxOrderPages, sinceDays });
      subrequestCount += Math.max(1, Math.min(maxOrderPages, Math.ceil(Math.max(1, orders.length) / 200)));
    }
    pillarStatus.orders.ok = true;
    pillarStatus.orders.count = orders.length;
  } catch (e) {
    pillarStatus.orders.error = e?.message || 'Fulfillment orders fetch failed';
    subrequestCount += 1;
  }

  // 2. Bounded cancel detail fetch + tracking fetch
  let cancelDetailCount = 0;
  let trackingFetchCount = 0;

  if (pillarStatus.orders.ok) {
    for (const rawOrder of orders) {
      let order = rawOrder;
      const oid = normalizeEbayOrderId(order?.orderId);
      if (!oid) continue;

      const cancelState = String(order?.cancelStatus?.cancelState || 'NONE_REQUESTED').toUpperCase();
      const cancelReqs = Array.isArray(order?.cancelStatus?.cancelRequests) ? order.cancelStatus.cancelRequests : [];
      if (
        cancelState !== 'NONE_REQUESTED' &&
        cancelReqs.length === 0 &&
        cancelDetailCount < MAX_CANCEL_DETAIL_FETCHES_PER_PULL &&
        subrequestCount < OPS_PULL_SUBREQUEST_HARD_CAP
      ) {
        const detail = await fetchEbayOrderById(env, accessToken, oid);
        subrequestCount += detail.subrequests;
        cancelDetailCount++;
        if (detail.ok && detail.order) order = detail.order;
      }

      const fin = extractOrderFinancials(order);
      const { sale, item_id } = matchSaleForOrder(order, sales, itemsByListingId, itemsBySku);
      orderMatchMap.set(oid, { sale, item_id, order });

      const fulfillmentStatus = String(order?.orderFulfillmentStatus || 'UNKNOWN').toUpperCase();
      const built = buildOrderAndCaseUpserts(db, userId, order, fin, sale, item_id);
      if (built.orderStmt) orderWriteStmts.push(built.orderStmt);
      if (built.caseStmts.length > 0) caseWriteStmts.push(...built.caseStmts);

      // Bounded shipping_fulfillment tracking fetch ONLY for uncached shipped orders
      if (fulfillmentStatus === 'FULFILLED' || fulfillmentStatus === 'IN_PROGRESS') {
        if (cachedTrackingOrders.has(oid)) {
          pillarStatus.tracking.skipped_cached++;
          continue;
        }
        if (trackingFetchCount >= maxTrackingFetches || subrequestCount >= OPS_PULL_SUBREQUEST_HARD_CAP) {
          continue;
        }
        const fRes = await fetchEbayOrderShippingFulfillments(env, accessToken, oid);
        subrequestCount += fRes.subrequests;
        trackingFetchCount++;
        pillarStatus.tracking.fetched++;
        if (!fRes.ok) {
          pillarStatus.tracking.ok = false;
          pillarStatus.tracking.error = fRes.error;
          continue;
        }
        for (const f of fRes.fulfillments) {
          const fid = String(f?.fulfillmentId || `${oid}-f0`);
          trackingWriteStmts.push(
            db.prepare(`
              INSERT INTO ebay_order_fulfillments (
                id, user_id, ebay_order_id, fulfillment_id,
                tracking_number, shipping_carrier_code, shipped_date,
                line_items_json, synced_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
              ON CONFLICT(user_id, ebay_order_id, fulfillment_id) DO UPDATE SET
                tracking_number       = excluded.tracking_number,
                shipping_carrier_code = excluded.shipping_carrier_code,
                shipped_date          = excluded.shipped_date,
                line_items_json       = excluded.line_items_json,
                synced_at             = datetime('now'),
                updated_at            = datetime('now')
            `).bind(
              `ful_${oid.replace(/[^a-zA-Z0-9_-]/g, '')}_${fid.replace(/[^a-zA-Z0-9_-]/g, '')}`,
              userId, oid, fid,
              f?.shipmentTrackingNumber || null,
              f?.shippingCarrierCode || null,
              f?.shippedDate || null,
              JSON.stringify(f?.lineItems || [])
            )
          );
          pillarStatus.tracking.count++;
        }
        if (fRes.fulfillments.length > 0) {
          orderWriteStmts.push(
            db.prepare(`UPDATE ebay_orders SET tracking_synced_at = datetime('now') WHERE user_id = ? AND ebay_order_id = ?`).bind(userId, oid)
          );
        }
      }
    }
  }

  // 3. Finances transactions (explicit from/to historical range OR rolling sinceDays)
  let txns = [];
  if (subrequestCount < OPS_PULL_SUBREQUEST_HARD_CAP) {
    const tRes = explicitFrom
      ? await fetchFinancesTransactionsByDateRange(env, accessToken, {
          fromDate: explicitFrom,
          toDate: explicitTo,
          limit: 200,
          maxPages: MAX_FINANCES_DATE_RANGE_PAGES
        })
      : await fetchEbayFinancesTransactionsRange(env, accessToken, {
          sinceDays: financesSinceDays,
          limit: 200,
          maxPages: 2
        });
    subrequestCount += tRes.subrequests;
    if (tRes.ok) {
      txns = tRes.transactions;
      pillarStatus.finances_transactions.ok = true;
      pillarStatus.finances_transactions.count = txns.length;
    } else {
      pillarStatus.finances_transactions.error = tRes.error;
    }
  }

  const txnsByOrderId = new Map();
  if (pillarStatus.finances_transactions.ok && txns.length > 0) {
    for (const txn of txns) {
      const txnType = String(txn?.transactionType || '').toUpperCase();
      const oid = normalizeEbayOrderId(txn?.orderId);
      if (oid) {
        if (!txnsByOrderId.has(oid)) txnsByOrderId.set(oid, []);
        txnsByOrderId.get(oid).push(txn);
      }

      if (txnType === 'REFUND' || txnType === 'DISPUTE') {
        const extId = String(txn?.transactionId || `${oid || 'noord'}-${txnType}-${txn?.transactionDate || ''}`);
        const amt = Math.abs(parseFloat(txn?.amount?.value || '0') || 0);
        const match = oid ? (orderMatchMap.get(oid) || matchSaleForOrder({ orderId: oid }, sales, itemsByListingId, itemsBySku)) : { sale: null, item_id: null };
        const isDispute = txnType === 'DISPUTE';
        const statusStr = String(txn?.transactionStatus || (isDispute ? 'OPEN' : 'REFUNDED')).toUpperCase();
        caseWriteStmts.push(
          db.prepare(`
            INSERT INTO ebay_post_order_cases (
              id, user_id, case_source, external_case_id, case_type,
              ebay_order_id, sale_id, item_id, buyer_handle,
              case_status, requires_action, reason, claim_amount, refund_amount,
              currency, opened_at, raw_summary_json, synced_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
            ON CONFLICT(user_id, case_source, external_case_id) DO UPDATE SET
              case_status      = excluded.case_status,
              requires_action  = excluded.requires_action,
              sale_id          = COALESCE(excluded.sale_id, ebay_post_order_cases.sale_id),
              item_id          = COALESCE(excluded.item_id, ebay_post_order_cases.item_id),
              refund_amount    = excluded.refund_amount,
              raw_summary_json = excluded.raw_summary_json,
              synced_at        = datetime('now'),
              updated_at       = datetime('now')
          `).bind(
            `case_${isDispute ? 'fd' : 'fref'}_${extId.replace(/[^a-zA-Z0-9_-]/g, '')}`,
            userId,
            isDispute ? 'finances_dispute' : 'finances_refund',
            extId,
            isDispute ? 'dispute' : 'refund',
            oid || null, match.sale?.id || null, match.item_id || null,
            txn?.buyer?.username || null,
            statusStr,
            isDispute && OPEN_CASE_STATUSES.has(statusStr) ? 1 : 0,
            txn?.transactionMemo || (isDispute ? 'Payment dispute' : 'Finances refund'),
            amt, isDispute ? 0 : amt, txn?.amount?.currency || 'USD',
            txn?.transactionDate || null,
            JSON.stringify({ transactionId: txn?.transactionId, transactionType: txnType, transactionStatus: statusStr, amount: amt })
          )
        );
      }
    }

    // Stage fee reconciliations + idempotent ebay_reconciliation_fee_lines WITHOUT overwriting auction_sales.
    // Guard: ONLY in default rolling-window pulls (never targeted sale_ids or explicit historical from/to),
    // skip overwriting an already-reconciled sale when:
    //   (a) sale_date < financesWindowStartYmd, OR
    //   (b) incoming rolling-window aggregation has final_value_fee === 0 while recorded platform_fees_amt > 0
    //       (partial-window symptom where a later ad/label fee is in-window but the SALE txn aged out or truncated).
    const isRollingWindowPull = !explicitFrom;
    const financesWindowStartYmd = explicitFrom
      ? explicitFrom
      : new Date(Date.now() - financesSinceDays * 86400000).toISOString().slice(0, 10);
    for (const [oid, orderTxns] of txnsByOrderId.entries()) {
      const matchSale = sales.find(s => s.ebay_order_id && ebayOrderIdsEquivalent(s.ebay_order_id, oid));
      if (!matchSale) continue;

      if (isRollingWindowPull && matchSale.fee_reconciled_at) {
        const saleDateYmd = String(matchSale.sale_date || '').trim().slice(0, 10);
        const predatesWindow = ISO_DATE_ONLY_RE.test(saleDateYmd) && saleDateYmd < financesWindowStartYmd;
        const incomingSummary = summarizeOrderFinancesTransactions(oid, orderTxns);
        const recordedPlatformFees = round2(Number(matchSale.platform_fees_amt || 0));
        const isZeroFvfPartialWindow = incomingSummary.final_value_fee === 0 && recordedPlatformFees > 0;
        if (predatesWindow || isZeroFvfPartialWindow) {
          pillarStatus.finances_transactions.skipped_partial_window = (pillarStatus.finances_transactions.skipped_partial_window || 0) + 1;
          pillarStatus.finances_transactions.skipped_partial_window_orders.push({
            sale_id: matchSale.id,
            ebay_order_id: oid,
            sale_date: saleDateYmd || null,
            reason: predatesWindow ? 'sale_date_before_window' : 'zero_final_value_fee_partial_window',
            incoming_final_value_fee: incomingSummary.final_value_fee,
            recorded_platform_fees_amt: recordedPlatformFees
          });
          continue;
        }
      }

      const built = buildReconUpsertStatements(db, userId, matchSale, oid, orderTxns, existingReconBySaleId);
      if (!built) continue;
      reconWriteStmts.push(...built.stmts);
      existingReconBySaleId.set(matchSale.id, { id: built.reconId, sale_id: matchSale.id, ebay_order_id: oid });
      pillarStatus.finances_transactions.staged_sales++;
    }
  }

  // 3b. Bounded fallback: lookup older linked unreconciled sales by exact orderId
  // when they fell outside the range query window.
  if (subrequestCount < OPS_PULL_SUBREQUEST_HARD_CAP) {
    const remainingBudget = Math.min(MAX_TARGETED_FINANCES_FALLBACK, OPS_PULL_SUBREQUEST_HARD_CAP - subrequestCount);
    const missingOlderSales = sales.filter(s => {
      if (s.fee_reconciled_at || existingReconBySaleId.has(s.id)) return false;
      const oid = normalizeEbayOrderId(s.ebay_order_id);
      if (!oid) return false;
      if (txnsByOrderId.has(oid)) return false;
      return true;
    });
    if (missingOlderSales.length > 0 && remainingBudget > 0) {
      const targetedFallback = await pullTargetedFinancesForSales(env, userId, missingOlderSales, existingReconBySaleId, {
        accessToken,
        maxFetches: remainingBudget
      });
      subrequestCount += targetedFallback.subrequest_count;
      pillarStatus.finances_transactions.staged_sales += targetedFallback.staged_sales;
      pillarStatus.finances_transactions.count += targetedFallback.transaction_count;
      if (targetedFallback.staged_sales > 0) pillarStatus.finances_transactions.ok = true;
    }
  }

  // 4. Payouts
  if (subrequestCount < OPS_PULL_SUBREQUEST_HARD_CAP) {
    const pRes = await fetchEbayPayouts(env, accessToken, { limit: 50 });
    subrequestCount += pRes.subrequests;
    if (pRes.ok) {
      pillarStatus.payouts.ok = true;
      pillarStatus.payouts.count = pRes.payouts.length;
      for (const p of pRes.payouts) {
        const pid = String(p?.payoutId || '').trim();
        if (!pid) continue;
        const inst = p?.payoutInstrument
          ? `${p.payoutInstrument.instrumentType || ''} ${p.payoutInstrument.nickname || p.payoutInstrument.accountLastFourDigits || ''}`.trim()
          : null;
        payoutWriteStmts.push(
          db.prepare(`
            INSERT INTO ebay_payouts (
              id, user_id, payout_id, payout_status, payout_date,
              amount, currency, transaction_count, payout_instrument,
              raw_summary_json, synced_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
            ON CONFLICT(user_id, payout_id) DO UPDATE SET
              payout_status     = excluded.payout_status,
              payout_date       = excluded.payout_date,
              amount            = excluded.amount,
              transaction_count = excluded.transaction_count,
              payout_instrument = excluded.payout_instrument,
              raw_summary_json  = excluded.raw_summary_json,
              synced_at         = datetime('now'),
              updated_at        = datetime('now')
          `).bind(
            `pay_${pid.replace(/[^a-zA-Z0-9_-]/g, '')}`,
            userId, pid, String(p?.payoutStatus || 'UNKNOWN').toUpperCase(),
            p?.payoutDate || null,
            parseFloat(p?.amount?.value || '0') || 0,
            p?.amount?.currency || 'USD',
            Number(p?.transactionCount || 0) || 0,
            inst || null,
            JSON.stringify({ payoutId: pid, payoutStatus: p?.payoutStatus, payoutMemo: p?.payoutMemo || null })
          )
        );
      }
    } else {
      pillarStatus.payouts.error = pRes.error;
    }
  }

  // 5. Seller funds summary
  let fundsSummary = null;
  if (subrequestCount < OPS_PULL_SUBREQUEST_HARD_CAP) {
    const fRes = await fetchEbaySellerFundsSummary(env, accessToken);
    subrequestCount += fRes.subrequests;
    if (fRes.ok && fRes.summary) {
      fundsSummary = fRes.summary;
      pillarStatus.funds_summary.ok = true;
    } else {
      pillarStatus.funds_summary.error = fRes.error;
    }
  }

  // 6. Optional Post-Order API v2 IAF probe (fail loudly, never swallow 401/403)
  if (probePostOrder && subrequestCount < OPS_PULL_SUBREQUEST_HARD_CAP) {
    const poRes = await fetchEbayPostOrderReturnsProbe(env, accessToken, { sinceDays, limit: 50 });
    subrequestCount += poRes.subrequests;
    pillarStatus.post_order_returns = {
      ok: poRes.available,
      capability: poRes.capability,
      count: poRes.returns.length,
      status: poRes.status,
      error: poRes.error
    };
    if (poRes.available) {
      for (const ret of poRes.returns) {
        const retId = String(ret?.returnId || '').trim();
        if (!retId) continue;
        const oid = normalizeEbayOrderId(ret?.orderId || ret?.legacyOrderId);
        const statusStr = String(ret?.status || ret?.returnStatus || 'OPEN').toUpperCase();
        const dueAt = ret?.sellerResponseDue?.respondByDate?.value || ret?.responseDueDate || null;
        const claimAmt = Math.abs(parseFloat(ret?.sellerTotalRefund?.estimatedRefundAmount?.value || ret?.buyerTotalRefund?.estimatedRefundAmount?.value || '0') || 0);
        const match = oid ? (orderMatchMap.get(oid) || matchSaleForOrder({ orderId: oid }, sales, itemsByListingId, itemsBySku)) : { sale: null, item_id: null };
        caseWriteStmts.push(
          db.prepare(`
            INSERT INTO ebay_post_order_cases (
              id, user_id, case_source, external_case_id, case_type,
              ebay_order_id, sale_id, item_id, buyer_handle,
              case_status, requires_action, reason, claim_amount, refund_amount,
              currency, response_due_at, opened_at, raw_summary_json, synced_at, updated_at
            ) VALUES (?, ?, 'post_order_return', ?, 'return', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'USD', ?, ?, ?, datetime('now'), datetime('now'))
            ON CONFLICT(user_id, case_source, external_case_id) DO UPDATE SET
              case_status      = excluded.case_status,
              requires_action  = excluded.requires_action,
              response_due_at  = COALESCE(excluded.response_due_at, ebay_post_order_cases.response_due_at),
              claim_amount     = excluded.claim_amount,
              raw_summary_json = excluded.raw_summary_json,
              synced_at        = datetime('now'),
              updated_at       = datetime('now')
          `).bind(
            `case_por_${retId.replace(/[^a-zA-Z0-9_-]/g, '')}`,
            userId, retId, oid || null, match.sale?.id || null, match.item_id || null,
            ret?.buyerLoginName || null, statusStr,
            OPEN_CASE_STATUSES.has(statusStr) ? 1 : 0,
            ret?.returnReason || ret?.creationInfo?.reason || 'Return request',
            claimAmt, 0, dueAt, ret?.creationInfo?.creationDate?.value || null,
            JSON.stringify({ returnId: retId, status: statusStr, reason: ret?.returnReason || null })
          )
        );
      }
    }
  }

  // Persist all successful pillar writes atomically in bounded chunks
  await execBatchChunked(db, [...orderWriteStmts, ...trackingWriteStmts, ...caseWriteStmts, ...payoutWriteStmts, ...reconWriteStmts]);

  const coreOkCount = [
    pillarStatus.orders.ok,
    pillarStatus.finances_transactions.ok,
    pillarStatus.payouts.ok,
    pillarStatus.funds_summary.ok
  ].filter(Boolean).length;
  const pullStatus = coreOkCount === 4 ? 'success' : (coreOkCount > 0 ? 'partial' : 'failed');
  const pullErrors = Object.entries(pillarStatus)
    .filter(([k, v]) => k !== 'post_order_returns' && v.error)
    .map(([k, v]) => `${k}: ${v.error}`);

  let storedScopesForOffers = null;
  try {
    storedScopesForOffers = await getStoredEbayScopes(env, userId);
  } catch (_) {
    storedScopesForOffers = null;
  }
  const offerCapEval = evaluateEbayConnectionCapabilities(storedScopesForOffers);
  const offerAdapterCaps = evaluateOfferAdapterCapabilities(storedScopesForOffers, env);
  const nextCapabilities = {
    ...prevCaps,
    buyer_best_offers: isOffersLiveGraphqlEnabled(env)
      ? 'live_graphql_enabled'
      : (offerCapEval.capability_flags.offers ? 'scope_granted_schema_gated' : 'permission_required'),
    negotiation_api: 'read_verified_write_gated',
    capability_flags: {
      ...(prevCaps?.capability_flags || {}),
      offers: offerCapEval.capability_flags.offers,
      watcher_offers: offerAdapterCaps.watcher_offers,
      watcher_offers_read: offerAdapterCaps.watcher_offers_read,
      graphql_enabled: offerAdapterCaps.graphql_enabled
    },
    post_order_returns: pillarStatus.post_order_returns.capability,
    post_order_status: pillarStatus.post_order_returns.status,
    post_order_error: pillarStatus.post_order_returns.error || null
  };

  // Mandatory Adjustment #4: record pull status/timestamp ONLY on ebay_funds_snapshots
  await db.prepare(`
    INSERT INTO ebay_funds_snapshots (
      user_id, available_funds, processing_funds, funds_on_hold, total_funds, currency,
      capabilities_json, last_pull_status, last_pull_error, last_pull_subreqs, synced_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    ON CONFLICT(user_id) DO UPDATE SET
      available_funds   = CASE WHEN ? = 1 THEN excluded.available_funds ELSE ebay_funds_snapshots.available_funds END,
      processing_funds  = CASE WHEN ? = 1 THEN excluded.processing_funds ELSE ebay_funds_snapshots.processing_funds END,
      funds_on_hold     = CASE WHEN ? = 1 THEN excluded.funds_on_hold ELSE ebay_funds_snapshots.funds_on_hold END,
      total_funds       = CASE WHEN ? = 1 THEN excluded.total_funds ELSE ebay_funds_snapshots.total_funds END,
      currency          = CASE WHEN ? = 1 THEN excluded.currency ELSE ebay_funds_snapshots.currency END,
      capabilities_json = excluded.capabilities_json,
      last_pull_status  = excluded.last_pull_status,
      last_pull_error   = excluded.last_pull_error,
      last_pull_subreqs = excluded.last_pull_subreqs,
      synced_at         = datetime('now'),
      updated_at        = datetime('now')
  `).bind(
    userId,
    fundsSummary?.available_funds ?? 0,
    fundsSummary?.processing_funds ?? 0,
    fundsSummary?.funds_on_hold ?? 0,
    fundsSummary?.total_funds ?? 0,
    fundsSummary?.currency || 'USD',
    JSON.stringify(nextCapabilities),
    pullStatus,
    pullErrors.length > 0 ? pullErrors.join('; ') : null,
    subrequestCount,
    pillarStatus.funds_summary.ok ? 1 : 0,
    pillarStatus.funds_summary.ok ? 1 : 0,
    pillarStatus.funds_summary.ok ? 1 : 0,
    pillarStatus.funds_summary.ok ? 1 : 0,
    pillarStatus.funds_summary.ok ? 1 : 0
  ).run();

  const opId = createOperationId('opspull');
  await writeSyncAuditSafe(env, {
    operation_id: opId,
    phase: 'single',
    user_id: userId,
    item_id: null,
    actor,
    operation: SYNC_OPERATIONS.PULL_EBAY_OPERATIONS,
    direction: 'ebay_to_outpost',
    route: 'POST /api/ebay/operations/pull',
    changes: [{
      field: 'operations_pull',
      before: null,
      after: {
        status: pullStatus,
        orders: pillarStatus.orders.count,
        tracking_fetched: pillarStatus.tracking.fetched,
        transactions: pillarStatus.finances_transactions.count,
        staged_sales: pillarStatus.finances_transactions.staged_sales,
        skipped_partial_window: pillarStatus.finances_transactions.skipped_partial_window || 0,
        payouts: pillarStatus.payouts.count,
        post_order_returns: pillarStatus.post_order_returns.capability,
        subrequest_count: subrequestCount
      }
    }],
    result: pullStatus === 'failed' ? 'failed' : 'applied',
    reversible: false,
    irreversible_reason: 'Operations pull refreshes read-only eBay operational tables without altering auction_sales.',
    notes: pullErrors.length > 0 ? pullErrors.join('; ') : `Pulled ${pillarStatus.orders.count} order(s) and ${pillarStatus.finances_transactions.count} transaction(s).`
  });

  // Refresh Attention Queue purely from D1 (0 extra subrequests!)
  if (options.skipAttentionRefresh !== true) {
    try {
      const { runAttentionDetection } = await import('./attentionEngine.js');
      await runAttentionDetection(env, userId, {
        trigger: 'post_pull',
        actor,
        mode: 'd1_only'
      });
    } catch (_) {
      // Non-fatal: ops pull results remain intact
    }
  }

  await stampPipelineFreshness(env, userId, 'operations', pullStatus).catch(() => {});

  return {
    success: pullStatus !== 'failed',
    operation_id: opId,
    status: pullStatus,
    subrequest_count: subrequestCount,
    pillar_status: pillarStatus,
    capabilities: nextCapabilities,
    funds: fundsSummary,
    synced_at: new Date().toISOString().replace(/\.000Z$/, 'Z')
  };
}

export { isZeroTransactionOrEmptyRecon };

export function isSaleFeeDrifted(sale) {
  if (!sale || isZeroTransactionOrEmptyRecon(sale)) return false;
  const fvf = Number(sale.final_value_fee || 0);
  const reg = Number(sale.regulatory_fee || 0);
  const shipLabel = Number(sale.shipping_label_cost || 0);
  const actualPlat = round2(fvf + reg);
  const recordedPlat = round2(Number(sale.platform_fees_amt || 0));
  const recordedShip = round2(Number(sale.actual_shipping_cost || 0));
  const feeDiff = Math.abs(actualPlat - recordedPlat);
  const shipDiff = shipLabel > 0 ? Math.abs(shipLabel - recordedShip) : 0;
  return feeDiff >= 1.00 || shipDiff >= 0.50;
}

export async function getOperationsSummary(db, userId, nowMs = Date.now(), env = null) {
  const [ordersRes, fulfillRes, casesRes, fundsRes, salesReconRes, offersRes] = await db.batch([
    db.prepare('SELECT ebay_order_id, order_payment_status, order_fulfillment_status, ship_by_date, cancel_state, refund_total_amount, sale_id FROM ebay_orders WHERE user_id = ?').bind(userId),
    db.prepare("SELECT DISTINCT ebay_order_id FROM ebay_order_fulfillments WHERE user_id = ? AND tracking_number IS NOT NULL AND tracking_number != ''").bind(userId),
    db.prepare('SELECT case_status, requires_action, local_reconciled_at, case_type FROM ebay_post_order_cases WHERE user_id = ?').bind(userId),
    db.prepare('SELECT * FROM ebay_funds_snapshots WHERE user_id = ?').bind(userId),
    db.prepare(`
      SELECT s.id, s.platform, s.sale_date, s.ebay_order_id, s.platform_fees_amt, s.payment_processing_amt, s.actual_shipping_cost, s.fee_reconciled_at,
             fr.id AS recon_id, fr.final_value_fee, fr.regulatory_fee, fr.shipping_label_cost,
             fr.promoted_listing_fee AS fr_promoted_listing_fee,
             fr.payment_processing_fee AS fr_payment_processing_fee,
             fr.total_ebay_fees, fr.finances_api_raw
      FROM auction_sales s
      LEFT JOIN ebay_fee_reconciliations fr ON fr.sale_id = s.id AND fr.user_id = s.user_id
      WHERE s.user_id = ? AND LOWER(s.platform) LIKE '%ebay%'
    `).bind(userId),
    db.prepare("SELECT status, direction, expires_at FROM ebay_offers WHERE user_id = ?").bind(userId)
  ]);

  const trackedOrders = new Set((fulfillRes?.results || []).map(r => r.ebay_order_id));
  const nowIsoMs = nowMs;
  const thirtyDaysMs = 30 * 86400000;
  let needsToShip = 0;
  let shipOverdue = 0;
  let shipSoon = 0;
  let missingTracking = 0;
  let unmatchedOrders = 0;

  for (const o of (ordersRes?.results || [])) {
    const fStatus = String(o.order_fulfillment_status || '').toUpperCase();
    const pStatus = String(o.order_payment_status || '').toUpperCase();
    const cStatus = String(o.cancel_state || '').toUpperCase();
    const isCanceled = cStatus === 'CANCELED' || cStatus === 'CANCELLED';
    const isPaid = pStatus === 'PAID' || pStatus === 'PARTIALLY_REFUNDED';

    if (isPaid && !isCanceled && !o.sale_id) unmatchedOrders++;

    if (isPaid && !isCanceled && (fStatus === 'NOT_STARTED' || fStatus === 'IN_PROGRESS')) {
      needsToShip++;
      if (o.ship_by_date) {
        const dueMs = parseUtcDate(o.ship_by_date)?.getTime();
        if (dueMs && dueMs < nowIsoMs) shipOverdue++;
        else if (dueMs && dueMs <= nowIsoMs + 24 * 3600000) shipSoon++;
      }
    }
    if (fStatus === 'FULFILLED' && !trackedOrders.has(o.ebay_order_id)) {
      const refMs = o.ship_by_date ? parseUtcDate(o.ship_by_date)?.getTime() : null;
      if (!refMs || (nowIsoMs - refMs) <= thirtyDaysMs) missingTracking++;
    }
  }

  let openCases = 0;
  let unreconciledRefunds = 0;
  for (const c of (casesRes?.results || [])) {
    if (Number(c.requires_action) === 1 && OPEN_CASE_STATUSES.has(String(c.case_status || '').toUpperCase())) {
      openCases++;
    }
    if ((c.case_type === 'refund' || c.case_type === 'cancellation') && !c.local_reconciled_at) {
      unreconciledRefunds++;
    }
  }

  const saleAuditCtx = await loadSaleAuditDiscrepancyContext(db, userId);
  let feeDriftSales = 0;
  let missingLabelSales = 0;
  let unreconciledEbaySales = 0;
  for (const s of (salesReconRes?.results || [])) {
    const disc = classifySaleFeeDiscrepancy(s, s.recon_id ? s : null, {
      nowMs,
      noLabelSaleIds: saleAuditCtx.noLabelSaleIds,
      manualLabelSaleIds: saleAuditCtx.manualLabelSaleIds,
      autoCheckReasons: saleAuditCtx.autoCheckReasons
    });
    if (!disc) continue;
    feeDriftSales++;
    if (disc.issue_type === 'missing_shipping_label') missingLabelSales++;
    if (disc.issue_type === 'missing_finances_data') unreconciledEbaySales++;
  }

  let openOffers = 0;
  let expiringOffers = 0;
  for (const ofr of (offersRes?.results || [])) {
    if (ofr.status !== 'open') continue;
    if (String(ofr.direction || 'incoming').toLowerCase() === 'outbound') continue;
    openOffers++;
    if (ofr.expires_at) {
      const expMs = parseUtcDate(ofr.expires_at)?.getTime();
      if (expMs && expMs <= nowIsoMs + 12 * 3600000) expiringOffers++;
    }
  }

  const snap = fundsRes?.results?.[0] || null;
  let summaryStoredScopes = null;
  try {
    summaryStoredScopes = await getStoredEbayScopes({ DB: db }, userId);
  } catch (_) {
    summaryStoredScopes = null;
  }
  const summaryOfferCap = evaluateEbayConnectionCapabilities(summaryStoredScopes);
  const summaryOfferAdapterCaps = evaluateOfferAdapterCapabilities(summaryStoredScopes, env || { DB: db });
  const summaryBuyerReqCap = evaluateBuyerRequestCapabilities(summaryStoredScopes, env || { DB: db });
  const summaryShippingCap = evaluateShippingCapabilities(summaryStoredScopes, env || { DB: db });
  const summaryShippingMessages = buildShippingDegradedMessages(summaryShippingCap);
  const baseCapabilities = safeJsonParse(snap?.capabilities_json, {
    post_order_returns: 'not_probed'
  });
  const capabilities = {
    ...baseCapabilities,
    buyer_best_offers: isOffersLiveGraphqlEnabled(env || {})
      ? 'live_graphql_enabled'
      : (summaryOfferCap.capability_flags.offers ? 'scope_granted_schema_gated' : 'permission_required'),
    negotiation_api: 'read_verified_write_gated',
    buyer_requests: summaryBuyerReqCap,
    shipping: summaryShippingCap,
    shipping_messages: summaryShippingMessages,
    capability_flags: {
      ...(baseCapabilities?.capability_flags || {}),
      offers: summaryOfferCap.capability_flags.offers,
      watcher_offers: summaryOfferAdapterCaps.watcher_offers,
      watcher_offers_read: summaryOfferAdapterCaps.watcher_offers_read,
      graphql_enabled: summaryOfferAdapterCaps.graphql_enabled
    }
  };

  return {
    counts: {
      needs_to_ship: needsToShip,
      ship_overdue: shipOverdue,
      ship_soon: shipSoon,
      missing_tracking: missingTracking,
      open_cases: openCases,
      unreconciled_refunds: unreconciledRefunds,
      fee_drift_sales: feeDriftSales,
      missing_label_sales: missingLabelSales,
      unreconciled_ebay_sales: unreconciledEbaySales,
      unmatched_orders: unmatchedOrders,
      open_offers: openOffers,
      expiring_offers: expiringOffers
    },
    funds: snap ? {
      available_funds: Number(snap.available_funds || 0),
      processing_funds: Number(snap.processing_funds || 0),
      funds_on_hold: Number(snap.funds_on_hold || 0),
      total_funds: Number(snap.total_funds || 0),
      currency: snap.currency || 'USD',
      last_pull_status: snap.last_pull_status || 'never',
      last_pull_error: snap.last_pull_error || null,
      last_pull_subreqs: Number(snap.last_pull_subreqs || 0)
    } : null,
    capabilities,
    degraded: !summaryShippingCap.fulfillment_read,
    degraded_message: summaryShippingCap.fulfillment_read ? null : SHIPPING_PERMISSION_REQUIRED_MSG,
    last_synced_at: snap?.synced_at ? toIsoUtc(snap.synced_at) : null
  };
}

export async function listOperationsOrders(db, userId, filters = {}) {
  const statusFilter = String(filters.status || 'all').toLowerCase();
  const q = String(filters.q || '').trim().toLowerCase();
  const fromDate = /^\d{4}-\d{2}-\d{2}$/.test(String(filters.from || '').trim()) ? String(filters.from).trim() : '';
  const toDate = /^\d{4}-\d{2}-\d{2}$/.test(String(filters.to || '').trim()) ? String(filters.to).trim() : '';
  const limit = Math.min(200, Math.max(1, parseInt(filters.limit || '50', 10) || 50));
  const rawOffset = filters.offset != null && filters.offset !== '' ? Math.max(0, parseInt(filters.offset, 10) || 0) : null;
  const page = rawOffset != null ? (Math.floor(rawOffset / limit) + 1) : Math.max(1, parseInt(filters.page || '1', 10) || 1);
  const offset = rawOffset != null ? rawOffset : (page - 1) * limit;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const conditions = ['eo.user_id = ?'];
  const binds = [userId];

  if (statusFilter === 'needs_ship') {
    conditions.push("eo.order_fulfillment_status IN ('NOT_STARTED', 'IN_PROGRESS') AND COALESCE(eo.cancel_state, '') != 'CANCELED'");
  } else if (statusFilter === 'overdue') {
    conditions.push("eo.order_fulfillment_status IN ('NOT_STARTED', 'IN_PROGRESS') AND COALESCE(eo.cancel_state, '') != 'CANCELED' AND eo.ship_by_date IS NOT NULL AND eo.ship_by_date < ?");
    binds.push(nowIso);
  } else if (statusFilter === 'shipped') {
    conditions.push("eo.order_fulfillment_status = 'FULFILLED'");
  } else if (statusFilter === 'cancelled') {
    conditions.push("eo.cancel_state IN ('CANCELED', 'IN_PROGRESS')");
  }

  if (fromDate) {
    conditions.push("COALESCE(substr(eo.order_created_at, 1, 10), '') >= ?");
    binds.push(fromDate);
  }
  if (toDate) {
    conditions.push("COALESCE(substr(eo.order_created_at, 1, 10), '') <= ?");
    binds.push(toDate);
  }
  if (q) {
    const like = `%${q}%`;
    conditions.push("(LOWER(COALESCE(eo.ebay_order_id, '')) LIKE ? OR LOWER(COALESCE(eo.sku, '')) LIKE ? OR LOWER(COALESCE(eo.title_snapshot, '')) LIKE ? OR LOWER(COALESCE(i.item_name, '')) LIKE ? OR LOWER(COALESCE(eo.buyer_handle, '')) LIKE ?)");
    binds.push(like, like, like, like, like);
  }

  const whereSql = conditions.join(' AND ');
  const ordersCountSql = 'SELECT COUNT(*) AS total FROM ebay_orders eo LEFT JOIN auction_items i ON i.id = eo.item_id AND i.user_id = eo.user_id WHERE ' + whereSql;
  const ordersRowsSql = 'SELECT eo.*, i.item_name, i.image_url, s.sale_date, s.gross_sale_price AS sale_gross_price, s.net_profit AS sale_net_profit '
    + 'FROM ebay_orders eo '
    + 'LEFT JOIN auction_items i ON i.id = eo.item_id AND i.user_id = eo.user_id '
    + 'LEFT JOIN auction_sales s ON s.id = eo.sale_id AND s.user_id = eo.user_id '
    + 'WHERE ' + whereSql + ' '
    + "ORDER BY CASE WHEN eo.order_fulfillment_status IN ('NOT_STARTED', 'IN_PROGRESS') THEN 0 ELSE 1 END ASC, COALESCE(eo.order_created_at, eo.ship_by_date) DESC "
    + 'LIMIT ? OFFSET ?';

  const [countRow, ordersRes, fulfillRes] = await db.batch([
    db.prepare(ordersCountSql).bind(...binds),
    db.prepare(ordersRowsSql).bind(...binds, limit, offset),
    db.prepare(`
      SELECT ebay_order_id, fulfillment_id, tracking_number, shipping_carrier_code, shipped_date
      FROM ebay_order_fulfillments
      WHERE user_id = ?
      ORDER BY shipped_date DESC, created_at DESC
    `).bind(userId)
  ]);

  const totalCount = Number(countRow?.results?.[0]?.total || 0);
  const fulfillByOrder = new Map();
  for (const f of (fulfillRes?.results || [])) {
    if (!fulfillByOrder.has(f.ebay_order_id)) fulfillByOrder.set(f.ebay_order_id, []);
    fulfillByOrder.get(f.ebay_order_id).push({
      ...f,
      shipped_date: f.shipped_date ? toIsoUtc(f.shipped_date) : null
    });
  }

  const orders = (ordersRes?.results || []).map(o => {
    const shipments = fulfillByOrder.get(o.ebay_order_id) || [];
    const cancelled = isOrderCancelled(o);
    const cancelPending = isOrderCancelPending(o);
    const fulfilled = isOrderFulfilled(o);
    const suppressCountdown = cancelled || cancelPending || fulfilled;
    const dueMs = o.ship_by_date ? parseUtcDate(o.ship_by_date)?.getTime() : null;
    const hoursUntil = (!suppressCountdown && dueMs != null)
      ? Math.round(((dueMs - nowMs) / 3600000) * 10) / 10
      : null;
    const isUnfulfilled = !suppressCountdown && ['NOT_STARTED', 'IN_PROGRESS'].includes(String(o.order_fulfillment_status || '').toUpperCase());
    const isOverdue = isUnfulfilled && hoursUntil != null && hoursUntil < 0;
    return {
      ...o,
      order_created_at: toIsoUtc(o.order_created_at),
      order_last_modified_at: toIsoUtc(o.order_last_modified_at),
      ship_by_date: toIsoUtc(o.ship_by_date),
      max_estimated_delivery_date: toIsoUtc(o.max_estimated_delivery_date),
      tracking_synced_at: toIsoUtc(o.tracking_synced_at),
      synced_at: toIsoUtc(o.synced_at),
      hours_until_ship_by: hoursUntil,
      is_overdue: isOverdue,
      shipping_service_label: formatShippingServiceLabel(o.shipping_service_code),
      fulfillment_status_label: formatFulfillmentStatusLabel(o.order_fulfillment_status),
      cancel_state_label: formatCancelStateLabel(o.cancel_state),
      shipments,
      seller_hub_url: `https://www.ebay.com/sh/ord/details?orderid=${encodeURIComponent(o.ebay_order_id)}`
    };
  });

  const pages = Math.max(1, Math.ceil(totalCount / limit));
  return {
    orders,
    total: totalCount,
    pagination: {
      total: totalCount,
      page,
      limit,
      offset,
      pages,
      has_more: offset + orders.length < totalCount
    }
  };
}

export async function listOperationsCases(db, userId, filters = {}) {
  const statusFilter = String(filters.status || 'all').toLowerCase();
  const typeFilter = String(filters.type || 'all').toLowerCase();
  const q = String(filters.q || '').trim().toLowerCase();
  const fromDate = /^\d{4}-\d{2}-\d{2}$/.test(String(filters.from || '').trim()) ? String(filters.from).trim() : '';
  const toDate = /^\d{4}-\d{2}-\d{2}$/.test(String(filters.to || '').trim()) ? String(filters.to).trim() : '';
  const limit = Math.min(200, Math.max(1, parseInt(filters.limit || '50', 10) || 50));
  const rawOffset = filters.offset != null && filters.offset !== '' ? Math.max(0, parseInt(filters.offset, 10) || 0) : null;
  const page = rawOffset != null ? (Math.floor(rawOffset / limit) + 1) : Math.max(1, parseInt(filters.page || '1', 10) || 1);
  const offset = rawOffset != null ? rawOffset : (page - 1) * limit;

  const conditions = ['c.user_id = ?'];
  const binds = [userId];

  if (typeFilter !== 'all') {
    conditions.push('LOWER(COALESCE(c.case_type, \'\')) = ?');
    binds.push(typeFilter);
  }
  if (statusFilter === 'action_required') {
    conditions.push('c.requires_action = 1');
  } else if (statusFilter === 'open') {
    const openList = Array.from(OPEN_CASE_STATUSES);
    conditions.push('UPPER(COALESCE(c.case_status, \'\')) IN (' + openList.map(() => '?').join(',') + ')');
    binds.push(...openList);
  } else if (statusFilter === 'reconciled') {
    conditions.push('c.local_reconciled_at IS NOT NULL');
  }
  if (fromDate) {
    conditions.push("COALESCE(substr(COALESCE(c.opened_at, c.created_at), 1, 10), '') >= ?");
    binds.push(fromDate);
  }
  if (toDate) {
    conditions.push("COALESCE(substr(COALESCE(c.opened_at, c.created_at), 1, 10), '') <= ?");
    binds.push(toDate);
  }
  if (q) {
    const like = `%${q}%`;
    conditions.push("(LOWER(COALESCE(c.ebay_order_id, '')) LIKE ? OR LOWER(COALESCE(c.external_case_id, '')) LIKE ? OR LOWER(COALESCE(i.item_name, '')) LIKE ? OR LOWER(COALESCE(i.sku, '')) LIKE ?)");
    binds.push(like, like, like, like);
  }

  const whereSql = conditions.join(' AND ');
  const casesCountSql = 'SELECT COUNT(*) AS total FROM ebay_post_order_cases c LEFT JOIN auction_items i ON i.id = c.item_id AND i.user_id = c.user_id WHERE ' + whereSql;
  const casesRowsSql = 'SELECT c.*, i.item_name, i.sku, i.status AS item_status, s.gross_sale_price, s.net_profit, s.sale_date '
    + 'FROM ebay_post_order_cases c '
    + 'LEFT JOIN auction_items i ON i.id = c.item_id AND i.user_id = c.user_id '
    + 'LEFT JOIN auction_sales s ON s.id = c.sale_id AND s.user_id = c.user_id '
    + 'WHERE ' + whereSql + ' '
    + 'ORDER BY c.requires_action DESC, CASE WHEN c.response_due_at IS NOT NULL THEN 0 ELSE 1 END ASC, c.response_due_at ASC, COALESCE(c.opened_at, c.created_at) DESC '
    + 'LIMIT ? OFFSET ?';

  const [countRow, casesRes, snapRes] = await db.batch([
    db.prepare(casesCountSql).bind(...binds),
    db.prepare(casesRowsSql).bind(...binds, limit, offset),
    db.prepare('SELECT capabilities_json FROM ebay_funds_snapshots WHERE user_id = ?').bind(userId)
  ]);

  const totalCount = Number(countRow?.results?.[0]?.total || 0);
  const capabilities = safeJsonParse(snapRes?.results?.[0]?.capabilities_json, {});
  const nowMs = Date.now();
  const cases = (casesRes?.results || []).map(c => {
    const requestFamily = resolveCaseFamily(c);
    const dueDate = c.response_due_at ? parseUtcDate(c.response_due_at) : null;
    const hoursUntilDue = dueDate ? Math.round(((dueDate.getTime() - nowMs) / 3600000) * 10) / 10 : null;
    const isOverdue = Boolean(Number(c.requires_action) === 1 && dueDate && dueDate.getTime() < nowMs);
    return {
      ...c,
      request_family: requestFamily,
      hours_until_due: hoursUntilDue,
      is_overdue: isOverdue,
      response_due_at: toIsoUtc(c.response_due_at),
      opened_at: toIsoUtc(c.opened_at),
      closed_at: toIsoUtc(c.closed_at),
      local_reconciled_at: toIsoUtc(c.local_reconciled_at),
      synced_at: toIsoUtc(c.synced_at),
      seller_hub_evidence_url: requestFamily === 'payment_disputes'
        ? 'https://www.ebay.com/sh/ord/disputes'
        : null,
      seller_hub_url: c.case_type === 'return'
        ? 'https://www.ebay.com/sh/ord/return'
        : (requestFamily === 'payment_disputes'
          ? 'https://www.ebay.com/sh/ord/disputes'
          : (c.ebay_order_id
            ? `https://www.ebay.com/sh/ord/details?orderid=${encodeURIComponent(c.ebay_order_id)}`
            : 'https://www.ebay.com/sh/ord/return'))
    };
  });

  const pages = Math.max(1, Math.ceil(totalCount / limit));
  return {
    cases,
    total: totalCount,
    capabilities,
    pagination: {
      total: totalCount,
      page,
      limit,
      offset,
      pages,
      has_more: offset + cases.length < totalCount
    }
  };
}

export async function getOperationsPayoutsAndFees(db, userId, nowMs = Date.now()) {
  const [payoutsRes, fundsRes, salesRes] = await db.batch([
    db.prepare('SELECT * FROM ebay_payouts WHERE user_id = ? ORDER BY payout_date DESC, created_at DESC LIMIT 100').bind(userId),
    db.prepare('SELECT * FROM ebay_funds_snapshots WHERE user_id = ?').bind(userId),
    db.prepare(`
      SELECT s.id, s.item_id, s.sale_date, s.platform, s.ebay_order_id, s.gross_sale_price,
             s.buyer_shipping_paid, s.actual_shipping_cost, s.platform_fees_amt,
             s.payment_processing_amt, s.promoted_listing_fee, s.net_proceeds,
             s.true_total_cost, s.net_profit, s.roi_pct, s.fee_reconciled_at,
             i.item_name, i.sku,
             fr.id AS recon_id, fr.final_value_fee, fr.promoted_listing_fee AS fr_promoted_listing_fee,
             fr.shipping_label_cost, fr.payment_processing_fee AS fr_payment_processing_fee,
             fr.regulatory_fee, fr.total_ebay_fees, fr.estimated_fees, fr.fee_delta, fr.reconciled_net_profit,
             fr.finances_api_raw
      FROM auction_sales s
      JOIN auction_items i ON i.id = s.item_id AND i.user_id = s.user_id
      LEFT JOIN ebay_fee_reconciliations fr ON fr.sale_id = s.id AND fr.user_id = s.user_id
      WHERE s.user_id = ? AND LOWER(s.platform) LIKE '%ebay%'
      ORDER BY s.sale_date DESC
    `).bind(userId)
  ]);

  const saleAuditCtx = await loadSaleAuditDiscrepancyContext(db, userId);

  const payouts = (payoutsRes?.results || []).map(p => ({
    ...p,
    payout_date: toIsoUtc(p.payout_date),
    synced_at: toIsoUtc(p.synced_at)
  }));
  const funds = fundsRes?.results?.[0] || null;
  const ebaySales = salesRes?.results || [];

  let totalGross = 0;
  let totalFvf = 0;
  let totalAd = 0;
  let totalShippingLabels = 0;
  let totalPayoutAmount = 0;

  for (const p of payouts) totalPayoutAmount += Number(p.amount || 0);

  const feeVariances = [];
  for (const s of ebaySales) {
    totalGross += Number(s.gross_sale_price || 0);
    if (s.recon_id) {
      totalFvf += Number(s.final_value_fee || 0) + Number(s.regulatory_fee || 0);
      totalAd += Number(s.fr_promoted_listing_fee || 0);
      totalShippingLabels += Number(s.shipping_label_cost || 0);
    }
    const disc = classifySaleFeeDiscrepancy(s, s.recon_id ? s : null, {
      nowMs,
      noLabelSaleIds: saleAuditCtx.noLabelSaleIds,
      manualLabelSaleIds: saleAuditCtx.manualLabelSaleIds,
      autoCheckReasons: saleAuditCtx.autoCheckReasons
    });
    if (disc) {
      feeVariances.push({
        ...s,
        issue_type: disc.issue_type,
        auto_check_reason: disc.auto_check_reason || null,
        proposed_platform_fees: disc.fvfPlusReg != null ? disc.fvfPlusReg : null,
        proposed_shipping_cost: disc.shipLabel != null && disc.shipLabel > 0 ? disc.shipLabel : null,
        profit_delta: s.recon_id ? round2(Number(s.reconciled_net_profit || 0) - Number(s.net_profit || 0)) : null
      });
    }
  }

  return {
    payouts,
    funds: funds ? {
      ...funds,
      capabilities: safeJsonParse(funds.capabilities_json, {}),
      synced_at: toIsoUtc(funds.synced_at)
    } : null,
    fee_variances: feeVariances,
    summary: {
      total_ebay_sales: ebaySales.length,
      total_variances: feeVariances.length,
      drifted_count: feeVariances.filter(v => v.issue_type === 'fee_drift').length,
      missing_label_count: feeVariances.filter(v => v.issue_type === 'missing_shipping_label').length,
      unreconciled_count: feeVariances.filter(v => v.issue_type === 'missing_finances_data').length,
      total_gross: round2(totalGross),
      total_fvf_and_reg: round2(totalFvf),
      total_ad_fees: round2(totalAd),
      total_shipping_labels: round2(totalShippingLabels),
      total_payouts_recorded: round2(totalPayoutAmount)
    }
  };
}

function buildFeeReconcileCandidate(row) {
  const fvf = round2(Number(row.final_value_fee || 0));
  const reg = round2(Number(row.regulatory_fee || 0));
  const ad = round2(Number(row.fr_promoted_listing_fee || 0));
  const proc = round2(Number(row.fr_payment_processing_fee || 0));
  const label = round2(Number(row.shipping_label_cost || 0));

  let hasLabelTxns = label > 0;
  if (!hasLabelTxns && row.finances_api_raw) {
    try {
      const parsedRaw = typeof row.finances_api_raw === 'string'
        ? JSON.parse(row.finances_api_raw)
        : row.finances_api_raw;
      if (Array.isArray(parsedRaw?.transactions)) {
        hasLabelTxns = parsedRaw.transactions.some(
          t => String(t?.transactionType || '').toUpperCase() === 'SHIPPING_LABEL'
        );
      }
    } catch (_) {}
  }

  const nextPlatformFees = round2(fvf + reg);
  const nextShipping = hasLabelTxns ? label : round2(Number(row.actual_shipping_cost || 0));
  const gross = round2(Number(row.gross_sale_price || 0));
  const buyerShip = round2(Number(row.buyer_shipping_paid || 0));
  const trueCost = round2(Number(row.true_total_cost || 0));
  const nextNetProceeds = round2(gross + buyerShip - (nextPlatformFees + ad + proc + nextShipping));
  const metrics = computeSaleMetrics({
    gross_sale_price: gross,
    buyer_shipping_paid: buyerShip,
    actual_shipping_cost: nextShipping,
    platform_fee_pct: 0,
    platform_flat_fee: 0,
    payment_processing_amt: proc,
    promoted_listing_fee: ad,
    net_proceeds: nextNetProceeds,
    true_total_cost: trueCost
  });

  const before = {
    platform_fees_amt: round2(Number(row.platform_fees_amt || 0)),
    promoted_listing_fee: round2(Number(row.promoted_listing_fee || 0)),
    payment_processing_amt: round2(Number(row.payment_processing_amt || 0)),
    actual_shipping_cost: round2(Number(row.actual_shipping_cost || 0)),
    net_proceeds: round2(Number(row.net_proceeds || 0)),
    net_profit: round2(Number(row.net_profit || 0)),
    roi_pct: Number(row.roi_pct || 0)
  };
  const after = {
    platform_fees_amt: nextPlatformFees,
    promoted_listing_fee: ad,
    payment_processing_amt: proc,
    actual_shipping_cost: nextShipping,
    net_proceeds: metrics.net_proceeds,
    net_profit: metrics.net_profit,
    roi_pct: metrics.roi_pct
  };
  const risk_flags = [];
  if (label > 0 && before.actual_shipping_cost === 0) risk_flags.push('shipping_label_added');
  if (after.net_profit < before.net_profit - 0.01) risk_flags.push('profit_reduced');
  if (after.net_profit > before.net_profit + 0.01) risk_flags.push('profit_increased');

  return {
    sale_id: row.id,
    item_id: row.item_id,
    sku: row.sku || null,
    item_name: row.item_name || null,
    ebay_order_id: row.ebay_order_id || row.fr_order_id || null,
    sale_date: row.sale_date,
    before,
    after,
    label_missing: after.actual_shipping_cost <= 0,
    has_fee_diff: Math.abs(after.platform_fees_amt - before.platform_fees_amt) >= 0.01 || Math.abs(after.promoted_listing_fee - before.promoted_listing_fee) >= 0.01,
    profit_delta: round2(after.net_profit - before.net_profit),
    risk_flags
  };
}

async function loadFeeReconcileCandidatesWithMeta(db, userId, saleIds = null) {
  const res = await db.prepare(`
    SELECT s.*, i.item_name, i.sku,
           fr.id AS recon_id, fr.ebay_order_id AS fr_order_id,
           fr.final_value_fee, fr.promoted_listing_fee AS fr_promoted_listing_fee,
           fr.shipping_label_cost, fr.payment_processing_fee AS fr_payment_processing_fee,
           fr.regulatory_fee, fr.total_ebay_fees, fr.finances_api_raw,
           fr.reconciled_at AS fr_reconciled_at
    FROM auction_sales s
    JOIN auction_items i ON i.id = s.item_id AND i.user_id = s.user_id
    JOIN ebay_fee_reconciliations fr ON fr.sale_id = s.id AND fr.user_id = s.user_id
    WHERE s.user_id = ?
    ORDER BY s.sale_date DESC
  `).bind(userId).all();

  const idSet = Array.isArray(saleIds) && saleIds.length > 0 ? new Set(saleIds.map(String)) : null;
  const skippedZeroTxn = [];
  const rows = (res?.results || []).filter(r => {
    if (idSet && !idSet.has(r.id)) return false;
    if (isZeroTransactionOrEmptyRecon(r)) {
      skippedZeroTxn.push({
        sale_id: r.id,
        ebay_order_id: r.ebay_order_id || r.fr_order_id || null,
        sale_date: r.sale_date || null,
        reason: 'no_finances_transactions_in_window'
      });
      return false;
    }
    if (idSet) return true;
    return isSaleFeeDrifted(r);
  });
  return {
    candidates: rows.map(buildFeeReconcileCandidate),
    skipped_zero_transaction_sales: skippedZeroTxn
  };
}

async function loadFeeReconcileCandidates(db, userId, saleIds = null) {
  const { candidates } = await loadFeeReconcileCandidatesWithMeta(db, userId, saleIds);
  return candidates;
}

export async function previewFeeReconciliation(env, userId, actor, { sale_ids, refresh_finances, from, to } = {}) {
  const db = env?.DB;
  const normalizedSaleIds = Array.isArray(sale_ids) && sale_ids.length > 0
    ? [...new Set(sale_ids.map(s => String(s || '').trim()).filter(Boolean))]
    : null;
  const explicitFrom = ISO_DATE_ONLY_RE.test(String(from || '').trim()) ? String(from).trim() : '';
  const explicitTo = ISO_DATE_ONLY_RE.test(String(to || '').trim()) ? String(to).trim() : '';

  let financesRefresh = null;
  let financesRefreshError = null;
  let targetSalesForLookup = [];
  const wantsExplicitRefresh = refresh_finances === true || Boolean(explicitFrom);
  const allowImplicitTargetedRefresh = Boolean(normalizedSaleIds) && refresh_finances !== false;

  if (wantsExplicitRefresh || allowImplicitTargetedRefresh) {
    const [salesRes, reconRes] = await db.batch([
      db.prepare('SELECT id, item_id, ebay_order_id, ebay_order_id_legacy, gross_sale_price, platform_fees_amt, promoted_listing_fee, actual_shipping_cost, buyer_shipping_paid, true_total_cost, fee_reconciled_at, sale_date, platform FROM auction_sales WHERE user_id = ?').bind(userId),
      db.prepare('SELECT id, sale_id, ebay_order_id FROM ebay_fee_reconciliations WHERE user_id = ?').bind(userId)
    ]);
    const allSales = salesRes?.results || [];
    targetSalesForLookup = normalizedSaleIds
      ? allSales.filter(s => normalizedSaleIds.includes(s.id))
      : [];
    const existingReconBySaleId = new Map();
    for (const r of (reconRes?.results || [])) existingReconBySaleId.set(r.sale_id, r);

    const targets = normalizedSaleIds
      ? allSales.filter(s => {
          if (!normalizedSaleIds.includes(s.id)) return false;
          if (!normalizeEbayOrderId(s.ebay_order_id)) return false;
          return wantsExplicitRefresh || !existingReconBySaleId.has(s.id);
        })
      : allSales.filter(s => {
          if (!normalizeEbayOrderId(s.ebay_order_id)) return false;
          if (explicitFrom && String(s.sale_date || '') < explicitFrom) return false;
          if (explicitTo && String(s.sale_date || '') > explicitTo) return false;
          return wantsExplicitRefresh || !existingReconBySaleId.has(s.id);
        });

    if (targets.length > 0) {
      try {
        financesRefresh = await pullTargetedFinancesForSales(env, userId, targets, existingReconBySaleId, {
          maxFetches: MAX_TARGETED_FINANCES_FETCHES
        });
        if (financesRefresh?.errors?.length > 0 && financesRefresh.staged_sales === 0) {
          financesRefreshError = sanitizeAutoCheckReason(financesRefresh.errors[0]);
        }
      } catch (refreshErr) {
        financesRefreshError = sanitizeAutoCheckReason(refreshErr?.isTimeout ? 'timeout' : (refreshErr?.message || 'Finances lookup failed'));
      }
    }
  }

  const { candidates, skipped_zero_transaction_sales } = await loadFeeReconcileCandidatesWithMeta(db, userId, normalizedSaleIds);
  const saleStatuses = [];
  if (normalizedSaleIds && normalizedSaleIds.length > 0) {
    const candidateMap = new Map(candidates.map(c => [c.sale_id, c]));
    const skippedMap = new Map(skipped_zero_transaction_sales.map(s => [s.sale_id, s]));
    const saleLookupMap = new Map(targetSalesForLookup.map(s => [s.id, s]));
    const statusReconsRes = await db.prepare(
      'SELECT sale_id, final_value_fee, regulatory_fee, shipping_label_cost, promoted_listing_fee, payment_processing_fee, total_ebay_fees, finances_api_raw FROM ebay_fee_reconciliations WHERE user_id = ?'
    ).bind(userId).all().catch(() => ({ results: [] }));
    const reconMap = new Map((statusReconsRes?.results || []).map(r => [r.sale_id, r]));

    for (const sid of normalizedSaleIds) {
      const cand = candidateMap.get(sid);
      const saleRow = saleLookupMap.get(sid) || null;
      const reconRow = reconMap.get(sid) || null;
      const hasOrderId = Boolean(normalizeEbayOrderId(saleRow?.ebay_order_id || cand?.ebay_order_id));

      if (cand) {
        const labelMissing = Boolean(cand.label_missing);
        saleStatuses.push({
          sale_id: sid,
          status: labelMissing ? 'label_missing' : 'actuals_found',
          has_actuals: true,
          label_missing: labelMissing,
          has_fee_diff: Boolean(cand.has_fee_diff),
          ebay_order_id: cand.ebay_order_id || null,
          recorded_platform_fees: cand.before.platform_fees_amt,
          recorded_shipping_cost: cand.before.actual_shipping_cost,
          proposed_platform_fees: cand.after.platform_fees_amt,
          proposed_shipping_cost: cand.after.actual_shipping_cost,
          reason: labelMissing ? 'label_missing_in_finances' : 'actuals_ready',
          message: labelMissing
            ? 'No shipping label cost was found in eBay Finances for this sale. You can apply any fee updates above, enter the label cost, or confirm no label was bought.'
            : 'Verified eBay amounts found and ready to apply to your local sale record.'
        });
        continue;
      }

      if (!hasOrderId) {
        saleStatuses.push({
          sale_id: sid,
          status: 'actuals_unavailable',
          has_actuals: false,
          label_missing: true,
          ebay_order_id: null,
          reason: 'no_order_id',
          message: 'eBay actuals are unavailable because this sale does not have a linked eBay order ID yet.'
        });
        continue;
      }

      if (financesRefreshError) {
        saleStatuses.push({
          sale_id: sid,
          status: 'actuals_unavailable',
          has_actuals: false,
          label_missing: false,
          ebay_order_id: saleRow?.ebay_order_id || null,
          reason: financesRefreshError,
          message: `eBay actuals are unavailable right now because ${financesRefreshError}.`
        });
        continue;
      }

      if (skippedMap.has(sid) || !reconRow || isZeroTransactionOrEmptyRecon(reconRow)) {
        saleStatuses.push({
          sale_id: sid,
          status: 'actuals_unavailable',
          has_actuals: false,
          label_missing: false,
          ebay_order_id: saleRow?.ebay_order_id || null,
          reason: 'no_finances_transactions',
          message: 'eBay Finances did not return any fee transactions for this order yet.'
        });
        continue;
      }

      const reconLabel = round2(Number(reconRow.shipping_label_cost || 0));
      const recShip = round2(Number(saleRow?.actual_shipping_cost || 0));
      if (reconLabel <= 0 && recShip <= 0) {
        saleStatuses.push({
          sale_id: sid,
          status: 'label_missing',
          has_actuals: false,
          label_missing: true,
          ebay_order_id: saleRow?.ebay_order_id || null,
          recorded_platform_fees: round2(Number(saleRow?.platform_fees_amt || 0)),
          recorded_shipping_cost: recShip,
          reason: 'label_missing_in_finances',
          message: 'No shipping label cost was found in eBay Finances for this sale.'
        });
        continue;
      }

      saleStatuses.push({
        sale_id: sid,
        status: 'actuals_unavailable',
        has_actuals: false,
        label_missing: false,
        ebay_order_id: saleRow?.ebay_order_id || null,
        reason: 'no_changes_found',
        message: 'No updated fee or label amounts were found in eBay Finances for this sale.'
      });
    }
  }

  const selectedIds = candidates.map(c => c.sale_id).sort();
  const stateHash = await sha256Hex(candidates.map(c => ({ sale_id: c.sale_id, before: c.before, after: c.after })));
  const preview_token = await createPreviewToken(env, {
    item_id: 'batch_fee_reconcile',
    user_id: userId,
    actor,
    direction: 'ebay_to_outpost',
    operation: SYNC_OPERATIONS.PULL_EBAY_FEES,
    payload_hash: stateHash,
    selected_fields: selectedIds,
    outpost_hash: stateHash,
    ebay_hash: stateHash
  });
  return {
    preview_token,
    count: candidates.length,
    total_profit_delta: round2(candidates.reduce((acc, c) => acc + c.profit_delta, 0)),
    candidates,
    sale_statuses: saleStatuses,
    skipped_zero_transaction_sales,
    ...(financesRefresh ? { finances_refresh: financesRefresh } : {}),
    ...(financesRefreshError ? { finances_refresh_error: financesRefreshError } : {}),
    note: 'Preview only. Zero auction_sales rows were modified.'
  };
}

export async function applyFeeReconciliation(env, userId, actor, { preview_token, selected_sale_ids, idempotency_key } = {}) {
  const db = env?.DB;
  const requestedIds = Array.isArray(selected_sale_ids) && selected_sale_ids.length > 0
    ? [...new Set(selected_sale_ids.map(String))].sort()
    : null;
  const batchPayloadHash = await sha256Hex({ selected_sale_ids: requestedIds, preview_token: preview_token || null });

  if (idempotency_key) {
    const replay = await findIdempotentAudit(env, userId, SYNC_OPERATIONS.PULL_EBAY_FEES, idempotency_key, batchPayloadHash);
    if (replay.status === 'replay') {
      return { ok: true, status: 200, body: { success: true, no_changes: true, idempotent_replay: true, operation_id: replay.row?.operation_id || null } };
    }
    if (replay.status === 'mismatch') {
      return { ok: false, status: 409, code: 'IDEMPOTENCY_KEY_CONFLICT', error: 'idempotency_key already used with a different payload.' };
    }
  }
  if (!preview_token) {
    return { ok: false, status: 400, code: 'PREVIEW_TOKEN_MISSING', error: 'A valid preview_token is required. Run fee-reconcile-preview first.' };
  }

  // Re-verify fresh state matches the preview token
  const freshAll = await loadFeeReconcileCandidates(db, userId, null);
  const verifySet = requestedIds ? new Set(requestedIds) : null;

  // Compute verification hash over the preview's exact sale set
  const previewCheck = await verifyPreviewToken(env, preview_token, {
    item_id: 'batch_fee_reconcile',
    user_id: userId,
    actor,
    direction: 'ebay_to_outpost',
    operation: SYNC_OPERATIONS.PULL_EBAY_FEES
  });
  if (!previewCheck.ok) {
    return { ok: false, status: previewCheck.code === 'PREVIEW_TOKEN_MISSING' ? 400 : 409, code: previewCheck.code, error: previewCheck.error };
  }

  const tokenIds = previewCheck.claims?.selected_fields || [];
  const matchingCurrent = await loadFeeReconcileCandidates(db, userId, tokenIds.length > 0 ? tokenIds : undefined);
  const freshHash = await sha256Hex(matchingCurrent.map(c => ({ sale_id: c.sale_id, before: c.before, after: c.after })));
  if (freshHash !== previewCheck.claims?.payload_hash) {
    return {
      ok: false,
      status: 409,
      code: 'PREVIEW_TOKEN_STALE',
      error: 'Sale or fee data changed since preview. Please run fee-reconcile-preview again.'
    };
  }

  const toApply = (verifySet ? matchingCurrent.filter(c => verifySet.has(c.sale_id)) : matchingCurrent);
  if (toApply.length === 0) {
    return { ok: true, status: 200, body: { success: true, no_changes: true, applied_count: 0 } };
  }

  const opId = createOperationId('feerec');
  const stmts = [];
  for (let idx = 0; idx < toApply.length; idx++) {
    const c = toApply[idx];
    stmts.push(
      db.prepare(`
        UPDATE auction_sales SET
          platform_fees_amt = ?,
          promoted_listing_fee = ?,
          payment_processing_amt = ?,
          actual_shipping_cost = ?,
          net_proceeds = ?,
          net_profit = ?,
          roi_pct = ?,
          fee_reconciled_at = datetime('now')
        WHERE id = ? AND user_id = ?
      `).bind(
        c.after.platform_fees_amt,
        c.after.promoted_listing_fee,
        c.after.payment_processing_amt,
        c.after.actual_shipping_cost,
        c.after.net_proceeds,
        c.after.net_profit,
        c.after.roi_pct,
        c.sale_id,
        userId
      )
    );
    stmts.push(
      buildAuditStatement(db, {
        operation_id: opId,
        phase: 'single',
        user_id: userId,
        item_id: c.item_id || null,
        sku_snapshot: c.sku || null,
        title_snapshot: c.item_name || null,
        actor,
        operation: SYNC_OPERATIONS.PULL_EBAY_FEES,
        direction: 'ebay_to_outpost',
        route: 'POST /api/ebay/operations/fee-reconcile-apply',
        idempotency_key: idx === 0 ? (idempotency_key || null) : null,
        payload_hash: idx === 0 ? batchPayloadHash : null,
        changes: [
          { field: 'platform_fees_amt', before: c.before.platform_fees_amt, after: c.after.platform_fees_amt },
          { field: 'promoted_listing_fee', before: c.before.promoted_listing_fee, after: c.after.promoted_listing_fee },
          { field: 'actual_shipping_cost', before: c.before.actual_shipping_cost, after: c.after.actual_shipping_cost },
          { field: 'net_proceeds', before: c.before.net_proceeds, after: c.after.net_proceeds },
          { field: 'net_profit', before: c.before.net_profit, after: c.after.net_profit }
        ],
        result: 'applied',
        reversible: false,
        irreversible_reason: 'Applied verified eBay Finances fee figures to auction_sales.'
      })
    );
  }

  try {
    await execBatchChunked(db, stmts);
  } catch (dbErr) {
    // Compensating rollback for any partial chunk writes
    const rollbackStmts = toApply.map(c =>
      db.prepare(`
        UPDATE auction_sales SET
          platform_fees_amt = ?, promoted_listing_fee = ?, payment_processing_amt = ?,
          actual_shipping_cost = ?, net_proceeds = ?, net_profit = ?, roi_pct = ?
        WHERE id = ? AND user_id = ?
      `).bind(
        c.before.platform_fees_amt, c.before.promoted_listing_fee, c.before.payment_processing_amt,
        c.before.actual_shipping_cost, c.before.net_proceeds, c.before.net_profit, c.before.roi_pct,
        c.sale_id, userId
      )
    );
    await execBatchChunked(db, rollbackStmts).catch(() => {});
    throw dbErr;
  }

  return {
    ok: true,
    status: 200,
    body: {
      success: true,
      operation_id: opId,
      applied_count: toApply.length,
      total_profit_delta: round2(toApply.reduce((acc, c) => acc + c.profit_delta, 0)),
      applied_sale_ids: toApply.map(c => c.sale_id),
      remaining_drifted_count: Math.max(0, freshAll.length - toApply.length)
    }
  };
}

// ============================================================
// Vine Landing Cost Reconcile (Preview-First, Audited Backfill)
// ============================================================

async function loadVineCostReconcileCandidates(db, userId, itemIds = null, includeSold = true) {
  const res = await db.prepare(`
    SELECT
      i.id, i.sku, i.item_name, i.status, i.unit_price, i.prorated_tax,
      i.true_total_cost, i.addon_cost, i.min_sell_price, i.suggested_list_price,
      i.est_shipping_cost, i.platform_flat_fee, i.platform_fee_pct, i.boost_pct,
      i.target_margin_pct, i.is_vinescout, i.etv, i.tax_cost, i.attributes,
      inv.invoice_ref,
      s.id AS sale_id, s.gross_sale_price, s.buyer_shipping_paid,
      s.actual_shipping_cost, s.platform_fees_amt, s.promoted_listing_fee,
      s.payment_processing_amt, s.net_proceeds, s.true_total_cost AS sale_true_total_cost,
      s.net_profit, s.roi_pct, s.ebay_order_id
    FROM auction_items i
    LEFT JOIN auction_invoices inv ON inv.id = i.invoice_id
    LEFT JOIN auction_sales s ON s.item_id = i.id AND s.user_id = i.user_id
    WHERE i.user_id = ?
    ORDER BY i.created_at DESC
  `).bind(userId).all();

  const idSet = Array.isArray(itemIds) && itemIds.length > 0 ? new Set(itemIds.map(String)) : null;
  const candidates = [];

  for (const row of (res?.results || [])) {
    if (idSet && !idSet.has(row.id)) continue;
    if (!includeSold && row.status === 'Sold') continue;
    if (!isVineItem(row)) continue;

    const vineCost = resolveVineLandingCost(row);
    if (!vineCost) continue;

    const itemUnitPrice = round2(Number(row.unit_price || 0));
    const itemProratedTax = round2(Number(row.prorated_tax || 0));
    const itemCost = round2(Number(row.true_total_cost || 0));
    const canonicalCost = vineCost.trueTotalCost;

    const hasSale = Boolean(row.sale_id);
    const saleCost = hasSale ? round2(Number(row.sale_true_total_cost || 0)) : null;
    const itemNeedsFix =
      Math.abs(itemCost - canonicalCost) >= 0.01 ||
      Math.abs(itemUnitPrice - vineCost.unitPrice) >= 0.01 ||
      Math.abs(itemProratedTax) >= 0.01;
    const saleNeedsFix = hasSale && Math.abs(saleCost - canonicalCost) >= 0.01;

    if (!idSet && !itemNeedsFix && !saleNeedsFix) continue;
    if (idSet && !itemNeedsFix && !saleNeedsFix) continue;

    const floors = computePricingFloors({
      true_total_cost: canonicalCost,
      est_shipping_cost: Number(row.est_shipping_cost || 0),
      platform_flat_fee: Number(row.platform_flat_fee || 0),
      platform_fee_pct: Number(row.platform_fee_pct || 0),
      boost_pct: Number(row.boost_pct || 0),
      target_margin_pct: Number(row.target_margin_pct || 0)
    });

    const before = {
      unit_price: itemUnitPrice,
      prorated_tax: itemProratedTax,
      true_total_cost: itemCost,
      min_sell_price: row.min_sell_price != null ? round2(Number(row.min_sell_price)) : null,
      suggested_list_price: row.suggested_list_price != null ? round2(Number(row.suggested_list_price)) : null
    };
    const after = {
      unit_price: vineCost.unitPrice,
      prorated_tax: 0,
      true_total_cost: canonicalCost,
      min_sell_price: floors.pricing_error ? before.min_sell_price : floors.min_sell_price,
      suggested_list_price: floors.pricing_error ? before.suggested_list_price : floors.suggested_list_price
    };

    let sale = null;
    let profitDelta = 0;
    if (hasSale) {
      const beforeProfit = round2(Number(row.net_profit || 0));
      const metrics = computeSaleMetrics({
        gross_sale_price: Number(row.gross_sale_price || 0),
        buyer_shipping_paid: Number(row.buyer_shipping_paid || 0),
        actual_shipping_cost: Number(row.actual_shipping_cost || 0),
        platform_fee_pct: 0,
        platform_flat_fee: 0,
        payment_processing_amt: Number(row.payment_processing_amt || 0),
        promoted_listing_fee: Number(row.promoted_listing_fee || 0),
        net_proceeds: row.net_proceeds != null ? Number(row.net_proceeds) : undefined,
        true_total_cost: canonicalCost
      });
      profitDelta = round2(metrics.net_profit - beforeProfit);
      sale = {
        sale_id: row.sale_id,
        ebay_order_id: row.ebay_order_id || null,
        before: {
          true_total_cost: saleCost,
          net_proceeds: row.net_proceeds != null ? round2(Number(row.net_proceeds)) : 0,
          net_profit: beforeProfit,
          roi_pct: Number(row.roi_pct || 0)
        },
        after: {
          true_total_cost: canonicalCost,
          net_proceeds: metrics.net_proceeds,
          net_profit: metrics.net_profit,
          roi_pct: metrics.roi_pct
        },
        profit_delta: profitDelta
      };
    }

    candidates.push({
      item_id: row.id,
      sku: row.sku || null,
      item_name: row.item_name || null,
      status: row.status || null,
      tax_cost: vineCost.taxCost,
      addon_cost: vineCost.addonCost,
      before,
      after,
      cost_delta: round2(after.true_total_cost - before.true_total_cost),
      profit_delta: profitDelta,
      sale
    });
  }

  return candidates;
}

export async function previewVineCostReconciliation(env, userId, actor, { item_ids, include_sold = true } = {}) {
  const db = env?.DB;
  const normalizedItemIds = Array.isArray(item_ids) && item_ids.length > 0
    ? [...new Set(item_ids.map(s => String(s || '').trim()).filter(Boolean))]
    : null;

  const candidates = await loadVineCostReconcileCandidates(db, userId, normalizedItemIds, include_sold !== false);
  const selectedIds = candidates.map(c => c.item_id).sort();
  const stateHash = await sha256Hex(candidates.map(c => ({
    item_id: c.item_id,
    before: c.before,
    after: c.after,
    sale_before: c.sale?.before || null,
    sale_after: c.sale?.after || null
  })));
  const preview_token = await createPreviewToken(env, {
    item_id: 'batch_vine_cost_reconcile',
    user_id: userId,
    actor,
    direction: 'local_only',
    operation: 'vine_cost_reconcile',
    payload_hash: stateHash,
    selected_fields: selectedIds,
    outpost_hash: stateHash,
    ebay_hash: stateHash
  });

  const saleCount = candidates.filter(c => Boolean(c.sale)).length;
  return {
    preview_token,
    count: candidates.length,
    sale_count: saleCount,
    total_cost_delta: round2(candidates.reduce((acc, c) => acc + c.cost_delta, 0)),
    total_profit_delta: round2(candidates.reduce((acc, c) => acc + c.profit_delta, 0)),
    candidates,
    note: 'Preview only. Zero auction_items or auction_sales rows were modified.'
  };
}

export async function applyVineCostReconciliation(env, userId, actor, { preview_token, selected_item_ids, idempotency_key } = {}) {
  const db = env?.DB;
  const requestedIds = Array.isArray(selected_item_ids) && selected_item_ids.length > 0
    ? [...new Set(selected_item_ids.map(String))].sort()
    : null;
  const batchPayloadHash = await sha256Hex({ selected_item_ids: requestedIds, preview_token: preview_token || null });

  if (idempotency_key) {
    const replay = await findIdempotentAudit(env, userId, 'vine_cost_reconcile', idempotency_key, batchPayloadHash);
    if (replay.status === 'replay') {
      return { ok: true, status: 200, body: { success: true, no_changes: true, idempotent_replay: true, operation_id: replay.row?.operation_id || null } };
    }
    if (replay.status === 'mismatch') {
      return { ok: false, status: 409, code: 'IDEMPOTENCY_KEY_CONFLICT', error: 'idempotency_key already used with a different payload.' };
    }
  }
  if (!preview_token) {
    return { ok: false, status: 400, code: 'PREVIEW_TOKEN_MISSING', error: 'A valid preview_token is required. Run vine-cost-reconcile-preview first.' };
  }

  const previewCheck = await verifyPreviewToken(env, preview_token, {
    item_id: 'batch_vine_cost_reconcile',
    user_id: userId,
    actor,
    direction: 'local_only',
    operation: 'vine_cost_reconcile'
  });
  if (!previewCheck.ok) {
    return { ok: false, status: previewCheck.code === 'PREVIEW_TOKEN_MISSING' ? 400 : 409, code: previewCheck.code, error: previewCheck.error };
  }

  const tokenIds = previewCheck.claims?.selected_fields || [];
  const matchingCurrent = await loadVineCostReconcileCandidates(db, userId, tokenIds.length > 0 ? tokenIds : undefined, true);
  const freshHash = await sha256Hex(matchingCurrent.map(c => ({
    item_id: c.item_id,
    before: c.before,
    after: c.after,
    sale_before: c.sale?.before || null,
    sale_after: c.sale?.after || null
  })));
  if (freshHash !== previewCheck.claims?.payload_hash) {
    return {
      ok: false,
      status: 409,
      code: 'PREVIEW_TOKEN_STALE',
      error: 'Vine item or sale data changed since preview. Please run vine-cost-reconcile-preview again.'
    };
  }

  const verifySet = requestedIds ? new Set(requestedIds) : null;
  const toApply = verifySet ? matchingCurrent.filter(c => verifySet.has(c.item_id)) : matchingCurrent;
  if (toApply.length === 0) {
    return { ok: true, status: 200, body: { success: true, no_changes: true, applied_count: 0, sale_updated_count: 0 } };
  }

  const opId = createOperationId('vinerec');
  const stmts = [];
  let saleUpdatedCount = 0;

  for (let idx = 0; idx < toApply.length; idx++) {
    const c = toApply[idx];
    stmts.push(
      db.prepare(`
        UPDATE auction_items SET
          unit_price = ?,
          prorated_tax = 0,
          true_total_cost = ?,
          min_sell_price = ?,
          suggested_list_price = ?,
          updated_at = datetime('now')
        WHERE id = ? AND user_id = ?
      `).bind(
        c.after.unit_price,
        c.after.true_total_cost,
        c.after.min_sell_price,
        c.after.suggested_list_price,
        c.item_id,
        userId
      )
    );
    const changes = [
      { field: 'unit_price', before: c.before.unit_price, after: c.after.unit_price },
      { field: 'prorated_tax', before: c.before.prorated_tax, after: 0 },
      { field: 'true_total_cost', before: c.before.true_total_cost, after: c.after.true_total_cost }
    ];
    if (c.sale) {
      saleUpdatedCount += 1;
      stmts.push(
        db.prepare(`
          UPDATE auction_sales SET
            true_total_cost = ?,
            net_profit = ?,
            roi_pct = ?
          WHERE id = ? AND user_id = ?
        `).bind(
          c.sale.after.true_total_cost,
          c.sale.after.net_profit,
          c.sale.after.roi_pct,
          c.sale.sale_id,
          userId
        )
      );
      changes.push(
        { field: 'sale.true_total_cost', before: c.sale.before.true_total_cost, after: c.sale.after.true_total_cost },
        { field: 'sale.net_profit', before: c.sale.before.net_profit, after: c.sale.after.net_profit },
        { field: 'sale.roi_pct', before: c.sale.before.roi_pct, after: c.sale.after.roi_pct }
      );
    }
    stmts.push(
      buildAuditStatement(db, {
        operation_id: opId,
        phase: 'single',
        user_id: userId,
        item_id: c.item_id,
        sku_snapshot: c.sku || null,
        title_snapshot: c.item_name || null,
        actor,
        operation: 'vine_cost_reconcile',
        direction: 'local_only',
        route: 'POST /api/ebay/operations/vine-cost-reconcile-apply',
        idempotency_key: idx === 0 ? (idempotency_key || null) : null,
        payload_hash: idx === 0 ? batchPayloadHash : null,
        changes,
        result: 'applied',
        reversible: false,
        irreversible_reason: 'Applied canonical Vine Tax Cost landing cost to auction_items and linked auction_sales.'
      })
    );
  }

  try {
    await execBatchChunked(db, stmts);
  } catch (dbErr) {
    const rollbackStmts = [];
    for (const c of toApply) {
      rollbackStmts.push(
        db.prepare(`
          UPDATE auction_items SET
            unit_price = ?, prorated_tax = ?, true_total_cost = ?,
            min_sell_price = ?, suggested_list_price = ?
          WHERE id = ? AND user_id = ?
        `).bind(
          c.before.unit_price, c.before.prorated_tax, c.before.true_total_cost,
          c.before.min_sell_price, c.before.suggested_list_price,
          c.item_id, userId
        )
      );
      if (c.sale) {
        rollbackStmts.push(
          db.prepare(`
            UPDATE auction_sales SET
              true_total_cost = ?, net_profit = ?, roi_pct = ?
            WHERE id = ? AND user_id = ?
          `).bind(
            c.sale.before.true_total_cost, c.sale.before.net_profit, c.sale.before.roi_pct,
            c.sale.sale_id, userId
          )
        );
      }
    }
    await execBatchChunked(db, rollbackStmts).catch(() => {});
    console.log(JSON.stringify({
      event: 'vine_cost_reconcile_apply',
      operation_id: opId,
      outcome: 'failed',
      error: String(dbErr?.message || dbErr)
    }));
    throw dbErr;
  }

  console.log(JSON.stringify({
    event: 'vine_cost_reconcile_apply',
    operation_id: opId,
    applied_count: toApply.length,
    sale_updated_count: saleUpdatedCount,
    outcome: 'applied'
  }));

  return {
    ok: true,
    status: 200,
    body: {
      success: true,
      operation_id: opId,
      applied_count: toApply.length,
      sale_updated_count: saleUpdatedCount,
      total_cost_delta: round2(toApply.reduce((acc, c) => acc + c.cost_delta, 0)),
      total_profit_delta: round2(toApply.reduce((acc, c) => acc + c.profit_delta, 0)),
      applied_item_ids: toApply.map(c => c.item_id)
    }
  };
}

export async function previewReturnReconciliation(env, userId, actor, { case_id, target_status = 'Returned', shipping_loss = 0 } = {}) {
  const db = env?.DB;
  if (!case_id) return { ok: false, status: 400, error: 'case_id is required' };
  const normStatus = target_status === 'Available' ? 'Available' : 'Returned';
  const parsedLoss = Number(shipping_loss ?? 0);
  if (!Number.isFinite(parsedLoss) || parsedLoss < 0) {
    return { ok: false, status: 400, error: 'shipping_loss must be a non-negative number' };
  }
  const loss = round2(parsedLoss);

  const cRow = await db.prepare('SELECT * FROM ebay_post_order_cases WHERE id = ? AND user_id = ?').bind(case_id, userId).first();
  if (!cRow) return { ok: false, status: 404, error: 'Case not found' };

  const sale = cRow.sale_id
    ? await db.prepare('SELECT * FROM auction_sales WHERE id = ? AND user_id = ?').bind(cRow.sale_id, userId).first()
    : null;
  const item = (cRow.item_id || sale?.item_id)
    ? await db.prepare('SELECT id, sku, item_name, status, addon_cost, true_total_cost FROM auction_items WHERE id = ? AND user_id = ?').bind(cRow.item_id || sale?.item_id, userId).first()
    : null;

  const stateObj = {
    case_id: cRow.id,
    sale_id: sale?.id || null,
    item_id: item?.id || null,
    local_reconciled_at: cRow.local_reconciled_at || null,
    target_status: normStatus,
    shipping_loss: loss
  };
  const payloadHash = await sha256Hex(stateObj);
  const preview_token = await createPreviewToken(env, {
    item_id: cRow.id,
    user_id: userId,
    actor,
    direction: 'local_only',
    operation: SYNC_OPERATIONS.RECONCILE_RETURN_LOCAL,
    payload_hash: payloadHash,
    selected_fields: [normStatus, String(loss)],
    outpost_hash: payloadHash,
    ebay_hash: String(cRow.case_status || '')
  });

  return {
    ok: true,
    status: 200,
    body: {
      preview_token,
      case: {
        id: cRow.id,
        case_type: cRow.case_type,
        case_status: cRow.case_status,
        ebay_order_id: cRow.ebay_order_id,
        refund_amount: Number(cRow.refund_amount || 0),
        claim_amount: Number(cRow.claim_amount || 0)
      },
      sale_effect: sale ? {
        will_delete_sale_id: sale.id,
        gross_sale_price: Number(sale.gross_sale_price || 0),
        net_profit_removed: Number(sale.net_profit || 0)
      } : null,
      item_effect: item ? {
        item_id: item.id,
        sku: item.sku,
        item_name: item.item_name,
        status_before: item.status,
        status_after: normStatus,
        true_total_cost_before: Number(item.true_total_cost || 0),
        true_total_cost_after: round2(Number(item.true_total_cost || 0) + loss)
      } : null,
      shipping_loss: loss,
      warning: 'Local Outpost ledger update only. This does NOT issue a refund or close the case on eBay.'
    }
  };
}

export async function applyReturnReconciliation(env, userId, actor, { case_id, target_status = 'Returned', shipping_loss = 0, preview_token } = {}) {
  const db = env?.DB;
  if (!case_id) return { ok: false, status: 400, error: 'case_id is required' };
  if (!preview_token) {
    return { ok: false, status: 400, code: 'PREVIEW_TOKEN_MISSING', error: 'A valid preview_token is required. Run return-reconcile-preview first.' };
  }
  const normStatus = target_status === 'Available' ? 'Available' : 'Returned';
  const loss = round2(Math.max(0, Number(shipping_loss || 0) || 0));

  const cRow = await db.prepare('SELECT * FROM ebay_post_order_cases WHERE id = ? AND user_id = ?').bind(case_id, userId).first();
  if (!cRow) return { ok: false, status: 404, error: 'Case not found' };

  const sale = cRow.sale_id
    ? await db.prepare('SELECT * FROM auction_sales WHERE id = ? AND user_id = ?').bind(cRow.sale_id, userId).first()
    : null;
  const item = (cRow.item_id || sale?.item_id)
    ? await db.prepare('SELECT id, sku, item_name, status, addon_cost, true_total_cost FROM auction_items WHERE id = ? AND user_id = ?').bind(cRow.item_id || sale?.item_id, userId).first()
    : null;

  const stateHash = await sha256Hex({
    case_id: cRow.id,
    sale_id: sale?.id || null,
    item_id: item?.id || null,
    local_reconciled_at: cRow.local_reconciled_at || null,
    target_status: normStatus,
    shipping_loss: loss
  });
  const check = await verifyPreviewToken(env, preview_token, {
    item_id: cRow.id,
    user_id: userId,
    actor,
    direction: 'local_only',
    operation: SYNC_OPERATIONS.RECONCILE_RETURN_LOCAL,
    payload_hash: stateHash
  });
  if (!check.ok) {
    return { ok: false, status: check.code === 'PREVIEW_TOKEN_MISSING' ? 400 : 409, code: check.code, error: check.error };
  }

  const opId = createOperationId('retloc');
  const stmts = [];
  if (sale) {
    stmts.push(db.prepare('DELETE FROM ebay_fee_reconciliations WHERE sale_id = ? AND user_id = ?').bind(sale.id, userId));
    stmts.push(db.prepare('DELETE FROM auction_sales WHERE id = ? AND user_id = ?').bind(sale.id, userId));
  }
  if (item) {
    const suffix = `\n[Local Return ${new Date().toISOString().split('T')[0]}] ${cRow.case_type} settled locally (order ${cRow.ebay_order_id || 'unknown'})${loss > 0 ? ` (shipping loss +$${loss.toFixed(2)})` : ''}.`;
    stmts.push(
      db.prepare(`
        UPDATE auction_items SET
          status = ?,
          actual_sell_price = NULL,
          date_sold = NULL,
          days_on_market = NULL,
          addon_cost = COALESCE(addon_cost, 0) + ?,
          true_total_cost = COALESCE(true_total_cost, 0) + ?,
          notes = COALESCE(notes, '') || ?,
          updated_at = datetime('now')
        WHERE id = ? AND user_id = ?
      `).bind(normStatus, loss, loss, suffix, item.id, userId)
    );
  }
  stmts.push(
    db.prepare(`
      UPDATE ebay_post_order_cases
      SET local_reconciled_at = datetime('now'), updated_at = datetime('now')
      WHERE id = ? AND user_id = ?
    `).bind(cRow.id, userId)
  );
  stmts.push(
    buildAuditStatement(db, {
      operation_id: opId,
      phase: 'single',
      user_id: userId,
      item_id: item?.id || null,
      sku_snapshot: item?.sku || null,
      title_snapshot: item?.item_name || null,
      actor,
      operation: SYNC_OPERATIONS.RECONCILE_RETURN_LOCAL,
      direction: 'local_only',
      route: 'POST /api/ebay/operations/return-reconcile-apply',
      changes: [
        ...(sale ? [{ field: 'sale_id', before: sale.id, after: null }] : []),
        ...(item ? [{ field: 'status', before: item.status, after: normStatus }] : []),
        ...(loss > 0 ? [{ field: 'shipping_loss', before: 0, after: loss }] : []),
        { field: 'local_reconciled_at', before: cRow.local_reconciled_at || null, after: 'now' }
      ],
      result: 'applied',
      reversible: false,
      irreversible_reason: 'Local return settlement removes the sale row and updates item status; no eBay refund was issued.'
    })
  );

  await execBatchChunked(db, stmts);

  return {
    ok: true,
    status: 200,
    body: {
      success: true,
      operation_id: opId,
      case_id: cRow.id,
      sale_deleted: Boolean(sale),
      item_status: item ? normStatus : null,
      shipping_loss: loss,
      message: 'Local return settlement applied. No eBay refund was issued.'
    }
  };
}

function evaluateOfferFloor(offerPrice, item) {
  if (!item) return { estimated_net_profit: null, margin_pct: null, break_even_floor: null, below_floor: false };
  const breakdown = computeFeeBreakdown({
    sellPrice: Number(offerPrice || 0),
    cogs: Number(item.true_total_cost || item.unit_price || 0),
    platform_fee_pct: item.platform_fee_pct,
    platform_flat_fee: item.platform_flat_fee,
    ebay_promoted_rate: item.ebay_promoted_rate ?? item.boost_pct ?? 0,
    buyer_shipping_cost: item.buyer_shipping_cost ?? 0,
    est_shipping_cost: item.est_shipping_cost ?? 0
  });
  const floorVal = Number(item.floor_price || 0) > 0
    ? round2(Number(item.floor_price))
    : (Number(item.min_sell_price || 0) > 0 ? round2(Number(item.min_sell_price)) : round2(breakdown.breakEvenFloor || 0));
  return {
    estimated_net_profit: round2(breakdown.netProfit),
    margin_pct: breakdown.marginPct,
    net_proceeds: round2(breakdown.netProceeds),
    total_fees: round2(breakdown.totalFees),
    break_even_floor: round2(floorVal),
    below_floor: floorVal > 0 && Number(offerPrice || 0) < floorVal,
    floor_delta: round2(Number(offerPrice || 0) - floorVal)
  };
}

export async function listOffers(db, userId, filters = {}) {
  const statusFilter = String(filters.status || 'all').toLowerCase();
  const res = await db.prepare(`
    SELECT o.*,
           i.item_name, i.sku AS item_sku, i.current_list_price,
           i.floor_price, i.min_sell_price, i.true_total_cost, i.unit_price,
           i.platform_fee_pct, i.platform_flat_fee, i.ebay_promoted_rate,
           i.boost_pct, i.buyer_shipping_cost, i.est_shipping_cost,
           i.ebay_listing_id AS item_listing_id
    FROM ebay_offers o
    LEFT JOIN auction_items i ON i.id = o.item_id AND i.user_id = o.user_id
    WHERE o.user_id = ?
    ORDER BY
      CASE WHEN o.status = 'open' THEN 0 ELSE 1 END ASC,
      COALESCE(o.expires_at, o.created_at) ASC
  `).bind(userId).all();

  const offers = (res?.results || [])
    .filter(o => statusFilter === 'all' || o.status === statusFilter)
    .map(o => {
      const check = evaluateOfferFloor(o.offer_price, o.item_id ? o : null);
      const lid = o.ebay_listing_id || o.item_listing_id || null;
      return {
        id: o.id,
        source: o.source,
        direction: o.direction || (o.source === 'negotiation_api' ? 'outbound' : 'incoming'),
        external_offer_id: o.external_offer_id,
        thread_id: o.thread_id || null,
        item_id: o.item_id,
        ebay_listing_id: lid,
        sku: o.sku || o.item_sku || null,
        title_snapshot: o.title_snapshot || o.item_name || null,
        buyer_handle: o.buyer_handle,
        offer_price: Number(o.offer_price || 0),
        counter_price: o.counter_price != null ? Number(o.counter_price) : null,
        list_price_snapshot: o.list_price_snapshot ?? o.current_list_price ?? null,
        floor_price_snapshot: o.floor_price_snapshot ?? check.break_even_floor ?? null,
        shipping_est_snapshot: o.shipping_est_snapshot != null ? Number(o.shipping_est_snapshot) : null,
        fees_snapshot: o.fees_snapshot != null ? Number(o.fees_snapshot) : null,
        ad_fee_snapshot: o.ad_fee_snapshot != null ? Number(o.ad_fee_snapshot) : null,
        net_proceeds_snapshot: o.net_proceeds_snapshot != null ? Number(o.net_proceeds_snapshot) : null,
        estimated_net_profit: check.estimated_net_profit ?? o.estimated_net_profit ?? null,
        margin_pct: check.margin_pct,
        net_proceeds: check.net_proceeds ?? null,
        total_fees: check.total_fees ?? null,
        below_floor: check.below_floor,
        floor_delta: check.floor_delta ?? null,
        quantity: Number(o.quantity || 1),
        status: o.status,
        expires_at: toIsoUtc(o.expires_at),
        last_synced_at: toIsoUtc(o.last_synced_at),
        notes: o.notes,
        created_at: toIsoUtc(o.created_at),
        updated_at: toIsoUtc(o.updated_at),
        seller_hub_url: lid
          ? `https://www.ebay.com/sh/lst/active?keyword=${encodeURIComponent(lid)}`
          : 'https://www.ebay.com/sh/lst/active?status=ACTIVE'
      };
    });

  return { offers, total: offers.length };
}

export async function createOffer(env, userId, actor, body = {}) {
  const db = env?.DB;
  const offerPrice = normalizeAmount(body.offer_price);
  if (offerPrice <= 0) return { ok: false, status: 400, error: 'offer_price must be greater than 0' };

  const status = VALID_OFFER_STATUSES.has(String(body.status || 'open').toLowerCase())
    ? String(body.status || 'open').toLowerCase()
    : 'open';
  const allowedSources = new Set(['manual_best_offer', 'negotiation_api', 'ebay_offer_api']);
  const source = allowedSources.has(body.source) ? body.source : 'manual_best_offer';
  const direction = body.direction === 'outbound' || (body.direction !== 'incoming' && source === 'negotiation_api')
    ? 'outbound'
    : 'incoming';
  const counterPrice = body.counter_price !== undefined && body.counter_price !== null && body.counter_price !== ''
    ? normalizeAmount(body.counter_price)
    : null;
  const threadId = body.thread_id ? String(body.thread_id).trim() : null;

  let item = null;
  if (body.item_id) {
    item = await db.prepare('SELECT * FROM auction_items WHERE id = ? AND user_id = ?').bind(String(body.item_id), userId).first();
    if (!item) return { ok: false, status: 404, error: 'Item not found' };
  }

  const check = evaluateOfferFloor(offerPrice, item);
  const id = `ofr_${crypto.randomUUID()}`;
  const expiresAt = body.expires_at ? toIsoUtc(String(body.expires_at)) : null;

  await db.batch([
    db.prepare(`
      INSERT INTO ebay_offers (
        id, user_id, source, direction, external_offer_id, thread_id, item_id, ebay_listing_id, sku,
        title_snapshot, buyer_handle, offer_price, counter_price, list_price_snapshot,
        floor_price_snapshot, estimated_net_profit, quantity, status,
        expires_at, notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    `).bind(
      id, userId, source, direction, body.external_offer_id ? String(body.external_offer_id).trim() : null,
      threadId,
      item?.id || null,
      body.ebay_listing_id || item?.ebay_listing_id || null,
      body.sku || item?.sku || null,
      body.title_snapshot || item?.item_name || null,
      body.buyer_handle ? String(body.buyer_handle).trim() : null,
      offerPrice,
      counterPrice,
      item?.current_list_price ?? null,
      check.break_even_floor ?? null,
      check.estimated_net_profit ?? null,
      Math.max(1, parseInt(body.quantity || '1', 10) || 1),
      status,
      expiresAt,
      body.notes ? String(body.notes).trim().slice(0, 500) : null
    ),
    buildAuditStatement(db, {
      operation_id: createOperationId('ofr'),
      phase: 'single',
      user_id: userId,
      item_id: item?.id || null,
      sku_snapshot: item?.sku || null,
      title_snapshot: item?.item_name || body.title_snapshot || null,
      actor,
      operation: SYNC_OPERATIONS.OFFER_LOGGED,
      direction: 'local_only',
      route: 'POST /api/ebay/operations/offers',
      changes: [{ field: 'offer_price', before: null, after: offerPrice }, { field: 'status', before: null, after: status }],
      result: 'applied',
      reversible: false,
      irreversible_reason: 'Local Best Offer watchlist entry; no eBay offer action was sent.'
    })
  ]);

  return {
    ok: true,
    status: 201,
    body: {
      success: true,
      offer: {
        id,
        item_id: item?.id || null,
        offer_price: offerPrice,
        status,
        expires_at: expiresAt,
        ...check
      }
    }
  };
}

export async function updateOffer(env, userId, actor, offerId, body = {}) {
  const db = env?.DB;
  const existing = await db.prepare('SELECT * FROM ebay_offers WHERE id = ? AND user_id = ?').bind(offerId, userId).first();
  if (!existing) return { ok: false, status: 404, error: 'Offer not found' };

  const nextStatus = body.status !== undefined
    ? String(body.status).toLowerCase()
    : existing.status;
  if (!VALID_OFFER_STATUSES.has(nextStatus)) {
    return { ok: false, status: 400, error: 'Invalid offer status' };
  }
  const nextPrice = body.offer_price !== undefined ? normalizeAmount(body.offer_price) : Number(existing.offer_price || 0);
  if (nextPrice <= 0) return { ok: false, status: 400, error: 'offer_price must be greater than 0' };
  const nextExpires = body.expires_at !== undefined ? (body.expires_at ? toIsoUtc(String(body.expires_at)) : null) : existing.expires_at;
  const nextNotes = body.notes !== undefined ? (body.notes ? String(body.notes).trim().slice(0, 500) : null) : existing.notes;
  const nextBuyer = body.buyer_handle !== undefined ? (body.buyer_handle ? String(body.buyer_handle).trim() : null) : existing.buyer_handle;

  let estimatedProfit = existing.estimated_net_profit;
  if (existing.item_id && body.offer_price !== undefined) {
    const item = await db.prepare('SELECT * FROM auction_items WHERE id = ? AND user_id = ?').bind(existing.item_id, userId).first();
    if (item) estimatedProfit = evaluateOfferFloor(nextPrice, item).estimated_net_profit;
  }

  await db.batch([
    db.prepare(`
      UPDATE ebay_offers SET
        status = ?, offer_price = ?, estimated_net_profit = ?,
        expires_at = ?, notes = ?, buyer_handle = ?, updated_at = datetime('now')
      WHERE id = ? AND user_id = ?
    `).bind(nextStatus, nextPrice, estimatedProfit, nextExpires, nextNotes, nextBuyer, offerId, userId),
    buildAuditStatement(db, {
      operation_id: createOperationId('ofrupd'),
      phase: 'single',
      user_id: userId,
      item_id: existing.item_id || null,
      actor,
      operation: SYNC_OPERATIONS.OFFER_UPDATED,
      direction: 'local_only',
      route: 'PUT /api/ebay/operations/offers/:id',
      changes: [
        ...(existing.status !== nextStatus ? [{ field: 'status', before: existing.status, after: nextStatus }] : []),
        ...(Number(existing.offer_price) !== nextPrice ? [{ field: 'offer_price', before: Number(existing.offer_price), after: nextPrice }] : [])
      ],
      result: 'applied',
      reversible: false,
      irreversible_reason: 'Local offer status update; no eBay offer action was sent.'
    })
  ]);

  return { ok: true, status: 200, body: { success: true, id: offerId, status: nextStatus, offer_price: nextPrice } };
}
