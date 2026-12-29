/**
 * functions/api/ebay/operations.js - Recommendation #3 (Phase 3A) Worker Route Handlers.
 *
 * 21 session-authenticated routes (cookie SSO + X-Muse-Api-Key):
 *   GET  /api/ebay/operations/summary
 *   POST /api/ebay/operations/pull
 *   GET  /api/ebay/operations/orders
 *   GET  /api/ebay/operations/cases
 *   GET  /api/ebay/operations/payouts
 *   POST /api/ebay/operations/fee-reconcile-preview
 *   POST /api/ebay/operations/fee-reconcile-apply
 *   POST /api/ebay/operations/return-reconcile-preview
 *   POST /api/ebay/operations/return-reconcile-apply
 *   GET  /api/ebay/operations/offers
 *   POST /api/ebay/operations/offers
 *   PUT  /api/ebay/operations/offers/:id
 *   POST /api/ebay/operations/offers/sync
 *   POST /api/ebay/operations/offers/preview
 *   POST /api/ebay/operations/offers/apply
 *   POST /api/ebay/operations/buyer-requests/sync
 *   POST /api/ebay/operations/buyer-requests/preview
 *   POST /api/ebay/operations/buyer-requests/apply
 *   POST /api/ebay/operations/shipping/sync
 *   POST /api/ebay/operations/shipping/preview
 *   POST /api/ebay/operations/shipping/apply
 *   POST /api/ebay/operations/promotions/sync
 *   POST /api/ebay/operations/promotions/preview
 *   POST /api/ebay/operations/promotions/apply
 */

import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { runAttentionDetection } from '../../utils/attentionEngine.js';
import { resolveActor, createOperationId, buildAuditStatement, writeSyncAuditSafe } from '../../utils/syncAudit.js';
import { SYNC_OPERATIONS } from '../../utils/syncModel.js';
import { round2 } from '../../utils/auction.js';
import { getStoredEbayScopes, hasSellOfferScope, hasSellFulfillmentWriteScope, hasSellMarketingWriteScope } from '../../utils/ebayScopes.js';
import { getEbayUserToken } from '../../utils/ebayAuth.js';
import { fetchEbayOrderShippingFulfillments, discoverPromotedRateViaMarketing, getEbayApiBase } from './tokenHelper.js';
import {
  MAX_PROMOTIONS_BATCH_ITEMS,
  PROMOTIONS_PERMISSION_REQUIRED_MSG,
  PROMOTIONS_ACTIONS_DISABLED_MSG,
  PROMOTIONS_ADAPTER_PENDING_MSG,
  LOCKED_PROMOTION_STATUSES,
  isPromotionsActionsEnabled,
  isPromotionsLiveAdapterReady,
  evaluatePromotionCapabilities,
  buildPromotionDegradedMessages,
  validatePromotionActionAndRate,
  buildPromotionItemPreview,
  hashPromotionItemIds,
  hashPromotionItemsState,
  createPromotionPreviewToken,
  verifyPromotionPreviewToken,
  readPromotionIdempotency,
  writePromotionIdempotency,
  executeEbayPromotionWriteAdapter,
  logPromotionEvent
} from '../../utils/promotionControl.js';
import {
  MAX_SHIPPING_SYNC_ORDERS,
  SHIPPING_PERMISSION_REQUIRED_MSG,
  SHIPPING_ACTIONS_DISABLED_MSG,
  SHIPPING_ADAPTER_PENDING_MSG,
  SHIPPING_LABELS_SELLER_HUB_MSG,
  CANCELLED_ORDER_STATES,
  CANCEL_PENDING_ORDER_STATES,
  isShippingActionsEnabled,
  evaluateShippingCapabilities,
  buildShippingDegradedMessages,
  normalizeCarrierCode,
  validateTrackingNumber,
  maskTrackingNumber,
  hashTrackingNumber,
  hashShippingOrderState,
  createShippingPreviewToken,
  verifyShippingPreviewToken,
  readShippingIdempotency,
  writeShippingIdempotency,
  logShippingEvent
} from '../../utils/shippingControl.js';
import {
  REQUEST_FAMILIES,
  CLOSED_CASE_STATUSES,
  PARTIAL_REFUND_ACTIONS,
  BUYER_REQUEST_PERMISSION_REQUIRED_MSG,
  BUYER_REQUEST_ACTIONS_DISABLED_MSG,
  BUYER_REQUEST_ADAPTER_PENDING_MSG,
  isBuyerRequestActionsEnabled,
  evaluateBuyerRequestCapabilities,
  hasFamilyScope,
  resolveCaseFamily,
  buildFamilyDegradedMessages,
  isActionAllowedForFamily,
  validateBuyerRequestMessage,
  hashBuyerRequestMessage,
  hashBuyerRequestState,
  buildBuyerRequestDeadlineWarning,
  buildBuyerRequestPreviewFinancials,
  buildBuyerRequestPreviewSummary,
  createBuyerRequestPreviewToken,
  verifyBuyerRequestPreviewToken,
  readBuyerRequestIdempotency,
  writeBuyerRequestIdempotency,
  logBuyerRequestEvent,
  fetchBuyerRequestFamily,
  upsertBuyerRequestCases
} from '../../utils/buyerRequestControl.js';
import {
  ALLOWED_OFFER_ACTIONS,
  CLOSED_OFFER_STATUSES,
  OFFER_PERMISSION_REQUIRED_MSG,
  OFFER_ACTIONS_DISABLED_MSG,
  OFFER_WATCHER_UNAVAILABLE_MSG,
  isOfferActionsEnabled,
  isWatcherOfferSendEnabled,
  evaluateOfferCapabilities,
  evaluateOfferAdapterCapabilities,
  fetchNegotiationEligibleItems,
  readEligibleWatcherItemsSnapshot,
  writeEligibleWatcherItemsSnapshot,
  sanitizeOfferMessage,
  hashOfferMessage,
  buildOfferPreviewFinancials,
  buildOfferPreviewSummary,
  createOfferPreviewToken,
  verifyOfferPreviewToken,
  readOfferIdempotency,
  writeOfferIdempotency,
  logOfferEvent
} from '../../utils/offerControl.js';
import {
  canExecuteOfferGraphql,
  executeOfferGraphqlReadAdapter,
  executeOfferGraphqlWriteAdapter
} from '../../utils/offerGraphqlAdapter.js';
import {
  pullEbayOperations,
  backfillHistoricalOrders,
  getOldestCachedOrderDate,
  getOperationsSummary,
  listOperationsOrders,
  listOperationsCases,
  getOperationsPayoutsAndFees,
  previewFeeReconciliation,
  applyFeeReconciliation,
  previewVineCostReconciliation,
  applyVineCostReconciliation,
  previewReturnReconciliation,
  applyReturnReconciliation,
  listOffers,
  createOffer,
  updateOffer
} from '../../utils/ebayOperations.js';

const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function onRequestSummary({ request, env }) {
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const summary = await getOperationsSummary(env.DB, auth.userId, Date.now(), env);
    const scopes = await getStoredEbayScopes(env, auth.userId);
    const promoCaps = evaluatePromotionCapabilities(scopes, env);
    return ok({
      ...summary,
      capabilities: {
        ...(summary.capabilities || {}),
        promotions: promoCaps
      },
      promotion_messages: buildPromotionDegradedMessages(promoCaps)
    });
  });
}

export async function onRequestPull({ request, env }) {
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const body = await request.json().catch(() => ({}));
    const actor = resolveActor(request);
    try {
      const result = await pullEbayOperations(env, auth.userId, {
        actor,
        sinceDays: body.since_days,
        from: body.from,
        to: body.to,
        saleIds: Array.isArray(body?.sale_ids) ? body.sale_ids : undefined,
        probePostOrder: body.probe_post_order !== false
      });
      return ok(result);
    } catch (e) {
      const status = e?.isTimeout ? 504 : (e?.statusCode || 502);
      return err(e?.message || 'Operations pull failed', status);
    }
  });
}

export async function onRequestOrders({ request, env }) {
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const url = new URL(request.url);
    const fromParam = (url.searchParams.get('from') || '').trim();
    const toParam = (url.searchParams.get('to') || '').trim();
    const refreshParam = (url.searchParams.get('refresh') || '').toLowerCase();
    const backfillParam = (url.searchParams.get('backfill') || '').toLowerCase();
    const forceBackfill = refreshParam === 'true' || refreshParam === '1' || backfillParam === 'true' || backfillParam === '1';
    const hasValidFrom = ISO_DATE_ONLY_RE.test(fromParam);

    const scopes = await getStoredEbayScopes(env, auth.userId);
    const shippingCaps = evaluateShippingCapabilities(scopes, env);
    const shippingMessages = buildShippingDegradedMessages(shippingCaps);

    let backfillRan = false;
    let backfilledCount = 0;
    let backfillError = null;

    if (shippingCaps.fulfillment_read && (forceBackfill || hasValidFrom)) {
      const oldest = await getOldestCachedOrderDate(env.DB, auth.userId);
      const fromPredatesCache = hasValidFrom && (oldest.count === 0 || !oldest.oldest_date || fromParam < oldest.oldest_date);
      if (forceBackfill || fromPredatesCache) {
        const defaultFrom = new Date(Date.now() - 180 * 86400000).toISOString().slice(0, 10);
        const backfillFrom = hasValidFrom ? fromParam : defaultFrom;
        try {
          const bf = await backfillHistoricalOrders(env, auth.userId, {
            from: backfillFrom,
            to: ISO_DATE_ONLY_RE.test(toParam) ? toParam : '',
            maxPages: 6
          });
          backfillRan = true;
          backfilledCount = bf.backfilled_count;
        } catch (e) {
          backfillRan = false;
          backfillError = e?.message || 'Historical orders backfill failed';
        }
      }
    }

    const data = await listOperationsOrders(env.DB, auth.userId, {
      status: url.searchParams.get('status') || 'all',
      q: url.searchParams.get('q') || '',
      from: fromParam,
      to: toParam,
      page: url.searchParams.get('page') || '1',
      offset: url.searchParams.get('offset') ?? '',
      limit: url.searchParams.get('limit') || '50'
    });
    return ok({
      ...data,
      capabilities: {
        shipping: shippingCaps
      },
      shipping_messages: shippingMessages,
      degraded: !shippingCaps.fulfillment_read,
      degraded_message: shippingCaps.fulfillment_read ? null : SHIPPING_PERMISSION_REQUIRED_MSG,
      backfill_ran: backfillRan,
      backfilled_count: backfilledCount,
      ...(backfillError ? { backfill_error: backfillError } : {})
    });
  });
}

export async function onRequestCases({ request, env }) {
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const url = new URL(request.url);
    const data = await listOperationsCases(env.DB, auth.userId, {
      status: url.searchParams.get('status') || 'all',
      type: url.searchParams.get('type') || 'all',
      q: url.searchParams.get('q') || '',
      from: url.searchParams.get('from') || '',
      to: url.searchParams.get('to') || '',
      page: url.searchParams.get('page') || '1',
      offset: url.searchParams.get('offset') ?? '',
      limit: url.searchParams.get('limit') || '50'
    });
    const scopes = await getStoredEbayScopes(env, auth.userId);
    const buyerRequestCaps = evaluateBuyerRequestCapabilities(scopes, env);
    const familyMessages = buildFamilyDegradedMessages(buyerRequestCaps);
    const allGranted = REQUEST_FAMILIES.every(f => Boolean(buyerRequestCaps[f]));
    return ok({
      ...data,
      capabilities: {
        ...(data.capabilities || {}),
        buyer_requests: buyerRequestCaps
      },
      family_messages: familyMessages,
      degraded: !allGranted,
      degraded_message: allGranted ? null : BUYER_REQUEST_PERMISSION_REQUIRED_MSG
    });
  });
}

export async function onRequestPayouts({ request, env }) {
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const data = await getOperationsPayoutsAndFees(env.DB, auth.userId);
    const scopes = await getStoredEbayScopes(env, auth.userId);
    const promoCaps = evaluatePromotionCapabilities(scopes, env);
    return ok({
      ...data,
      capabilities: {
        ...(data.capabilities || {}),
        promotions: promoCaps
      },
      promotion_messages: buildPromotionDegradedMessages(promoCaps)
    });
  });
}

export async function onRequestFeeReconcilePreview({ request, env }) {
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const body = await request.json().catch(() => ({}));
    const actor = resolveActor(request);
    const data = await previewFeeReconciliation(env, auth.userId, actor, {
      sale_ids: Array.isArray(body?.sale_ids) ? body.sale_ids : undefined,
      refresh_finances: body?.refresh_finances,
      from: body?.from,
      to: body?.to
    });
    return ok(data);
  });
}

export async function onRequestFeeReconcileApply({ request, env }) {
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const body = await request.json().catch(() => ({}));
    const actor = resolveActor(request);
    const result = await applyFeeReconciliation(env, auth.userId, actor, {
      preview_token: body?.preview_token,
      selected_sale_ids: body?.selected_sale_ids,
      idempotency_key: body?.idempotency_key
    });
    if (!result.ok) {
      return err(result.error, result.status, result.code ? { code: result.code } : undefined);
    }
    if ((result.body?.applied_count || 0) > 0) {
      await runAttentionDetection(env, auth.userId, {
        mode: 'd1_only',
        trigger: 'post_fee_apply',
        actor
      }).catch(() => {});
    }
    return ok(result.body, result.status);
  });
}

export async function onRequestVineCostReconcilePreview({ request, env }) {
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const body = await request.json().catch(() => ({}));
    const actor = resolveActor(request);
    const data = await previewVineCostReconciliation(env, auth.userId, actor, {
      item_ids: Array.isArray(body?.item_ids) ? body.item_ids : undefined,
      include_sold: body?.include_sold !== false
    });
    return ok(data);
  });
}

export async function onRequestVineCostReconcileApply({ request, env }) {
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const body = await request.json().catch(() => ({}));
    const actor = resolveActor(request);
    const result = await applyVineCostReconciliation(env, auth.userId, actor, {
      preview_token: body?.preview_token,
      selected_item_ids: body?.selected_item_ids,
      idempotency_key: body?.idempotency_key
    });
    if (!result.ok) {
      return err(result.error, result.status, result.code ? { code: result.code } : undefined);
    }
    return ok(result.body, result.status);
  });
}

export async function onRequestReturnReconcilePreview({ request, env }) {
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const body = await request.json().catch(() => ({}));
    const actor = resolveActor(request);
    const result = await previewReturnReconciliation(env, auth.userId, actor, {
      case_id: body?.case_id,
      target_status: body?.target_status,
      shipping_loss: body?.shipping_loss
    });
    if (!result.ok) return err(result.error, result.status);
    return ok(result.body, result.status);
  });
}

export async function onRequestReturnReconcileApply({ request, env }) {
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const body = await request.json().catch(() => ({}));
    const actor = resolveActor(request);
    const result = await applyReturnReconciliation(env, auth.userId, actor, {
      case_id: body?.case_id,
      target_status: body?.target_status,
      shipping_loss: body?.shipping_loss,
      preview_token: body?.preview_token
    });
    if (!result.ok) {
      return err(result.error, result.status, result.code ? { code: result.code } : undefined);
    }
    if ((result.body?.applied_count || 0) > 0) {
      await runAttentionDetection(env, auth.userId, {
        mode: 'd1_only',
        trigger: 'post_fee_apply',
        actor
      }).catch(() => {});
    }
    return ok(result.body, result.status);
  });
}

export async function onRequestOffersList({ request, env }) {
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const url = new URL(request.url);
    const data = await listOffers(env.DB, auth.userId, {
      status: url.searchParams.get('status') || 'all'
    });
    const scopes = await getStoredEbayScopes(env, auth.userId);
    const capabilities = evaluateOfferAdapterCapabilities(scopes, env);
    const eligibleWatcherItems = await readEligibleWatcherItemsSnapshot(env, auth.userId);
    return ok({
      ...data,
      eligible_watcher_items: eligibleWatcherItems,
      capabilities,
      degraded: !capabilities.offers,
      degraded_message: capabilities.offers ? null : OFFER_PERMISSION_REQUIRED_MSG
    });
  });
}

function getOfferCorrelationId(request) {
  return request?.correlationId || request?.headers?.get?.('x-correlation-id') || crypto.randomUUID();
}

export async function onRequestOffersSync(context) {
  const { request, env } = context;
  const correlationId = getOfferCorrelationId(request);
  const startedMs = Date.now();
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const scopes = await getStoredEbayScopes(env, auth.userId);
    const capabilities = evaluateOfferAdapterCapabilities(scopes, env);
    const localData = await listOffers(env.DB, auth.userId, { status: 'all' });

    if (!capabilities.offers) {
      logOfferEvent('info', {
        correlation_id: correlationId,
        action: 'sync',
        outcome: 'ungranted',
        adapter: 'local',
        graphql_gated: !capabilities.graphql_enabled,
        eligible_count: 0,
        duration_ms: Date.now() - startedMs,
        offer_count: localData.total
      });
      return ok({
        synced: false,
        available: false,
        reason: 'missing_permission',
        message: OFFER_PERMISSION_REQUIRED_MSG,
        capabilities,
        offers: localData.offers,
        total: localData.total,
        eligible_watcher_items: [],
        negotiation_sync_status: 'ungranted',
        graphql_sync_status: 'gated_pending_schema',
        correlation_id: correlationId
      });
    }

    if (typeof context?.syncAdapter === 'function') {
      try {
        const adapterRes = await context.syncAdapter({ env, userId: auth.userId, correlationId });
        const refreshed = await listOffers(env.DB, auth.userId, { status: 'all' });
        const eligibleWatcherItems = Array.isArray(adapterRes?.eligible_watcher_items)
          ? adapterRes.eligible_watcher_items
          : await readEligibleWatcherItemsSnapshot(env, auth.userId);
        logOfferEvent('info', {
          correlation_id: correlationId,
          action: 'sync',
          outcome: 'ok',
          adapter: 'local',
          graphql_gated: !canExecuteOfferGraphql(env, scopes),
          eligible_count: eligibleWatcherItems.length,
          ebay_http_status: adapterRes?.http_status ?? 200,
          duration_ms: Date.now() - startedMs,
          offer_count: refreshed.total
        });
        return ok({
          synced: true,
          available: true,
          probe_pending: false,
          message: 'Offers checked on eBay.',
          capabilities,
          offers: refreshed.offers,
          total: refreshed.total,
          eligible_watcher_items: eligibleWatcherItems,
          negotiation_sync_status: adapterRes?.negotiation_sync_status || 'ok',
          graphql_sync_status: canExecuteOfferGraphql(env, scopes) ? 'ok' : 'gated_pending_schema',
          correlation_id: correlationId
        });
      } catch (e) {
        const isTimeout = Boolean(e?.isTimeout || e?.name === 'TimeoutError' || e?.name === 'AbortError');
        logOfferEvent('warn', {
          correlation_id: correlationId,
          action: 'sync',
          outcome: isTimeout ? 'timeout' : 'error',
          adapter: 'local',
          graphql_gated: !canExecuteOfferGraphql(env, scopes),
          duration_ms: Date.now() - startedMs,
          offer_count: localData.total
        });
        return err(
          isTimeout
            ? 'eBay took too long to respond. Showing your saved offers.'
            : 'Could not reach eBay to check offers right now. Showing your saved offers.',
          isTimeout ? 504 : 502
        );
      }
    }

    // Read-only GraphQL adapter stays strictly fail-closed until official field
    // signatures are verified and EBAY_OFFERS_LIVE_GRAPHQL_ENABLED === 'true'.
    const gqlRes = await executeOfferGraphqlReadAdapter({ env, scopes });
    const graphqlGated = Boolean(gqlRes?.gated);

    // Read-only /sell/negotiation/v1/find_eligible_items works under the 18-scope
    // Production token with zero sell.negotiation scope required.
    let eligibleWatcherItems = await readEligibleWatcherItemsSnapshot(env, auth.userId);
    let negotiationSyncStatus = 'skipped';
    let negotiationHttpStatus = null;
    let accessToken = context?.accessToken || null;
    if (!accessToken && capabilities.watcher_offers_read) {
      try {
        accessToken = await getEbayUserToken(env, auth.userId);
      } catch (_) {
        accessToken = null;
      }
    }

    if (capabilities.watcher_offers_read && accessToken) {
      const apiBase = typeof getEbayApiBase === 'function' ? getEbayApiBase(env) : 'https://api.ebay.com';
      const negRes = await fetchNegotiationEligibleItems({
        apiBase,
        accessToken,
        fetchFn: context?.fetchFn || fetch,
        timeoutMs: 15000
      });
      negotiationHttpStatus = negRes.http_status;
      if (negRes.ok) {
        eligibleWatcherItems = negRes.items;
        negotiationSyncStatus = 'ok';
        await writeEligibleWatcherItemsSnapshot(env, auth.userId, eligibleWatcherItems);
      } else {
        negotiationSyncStatus = negRes.outcome || 'error';
      }
    } else if (capabilities.watcher_offers_read) {
      negotiationSyncStatus = 'no_token';
    }

    logOfferEvent(negotiationSyncStatus === 'error' || negotiationSyncStatus === 'timeout' ? 'warn' : 'info', {
      correlation_id: correlationId,
      action: 'sync',
      outcome: negotiationSyncStatus === 'ok' ? 'ok' : (negotiationSyncStatus === 'ungranted' ? 'ungranted' : 'ok'),
      adapter: negotiationSyncStatus === 'ok' ? 'negotiation_rest' : 'local',
      graphql_gated: graphqlGated,
      eligible_count: eligibleWatcherItems.length,
      ...(negotiationHttpStatus != null ? { ebay_http_status: negotiationHttpStatus } : {}),
      duration_ms: Date.now() - startedMs,
      offer_count: localData.total
    });

    const syncMessage = negotiationSyncStatus === 'ok'
      ? (eligibleWatcherItems.length > 0
          ? `Checked eBay. Found ${eligibleWatcherItems.length} listing${eligibleWatcherItems.length === 1 ? '' : 's'} eligible for watcher offers. Live buyer offer sync is paused while the store connection is finalized.`
          : 'Checked eBay. No listings are currently eligible for watcher offers. Live buyer offer sync is paused while the store connection is finalized.')
      : 'Live buyer offer sync is paused while the store connection is finalized. Showing your saved offers.';

    return ok({
      synced: negotiationSyncStatus === 'ok',
      available: true,
      probe_pending: graphqlGated,
      reason: graphqlGated ? 'graphql_schema_gated' : null,
      message: syncMessage,
      capabilities,
      offers: localData.offers,
      total: localData.total,
      eligible_watcher_items: eligibleWatcherItems,
      negotiation_sync_status: negotiationSyncStatus,
      graphql_sync_status: gqlRes.graphql_sync_status || 'gated_pending_schema',
      correlation_id: correlationId
    });
  });
}

export async function onRequestOffersPreview(context) {
  const { request, env } = context;
  const correlationId = getOfferCorrelationId(request);
  const startedMs = Date.now();
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const scopes = await getStoredEbayScopes(env, auth.userId);
    if (!hasSellOfferScope(scopes)) {
      logOfferEvent('info', {
        correlation_id: correlationId,
        action: 'preview',
        outcome: 'ungranted',
        duration_ms: Date.now() - startedMs
      });
      return err(OFFER_PERMISSION_REQUIRED_MSG, 403, { code: 'OFFERS_SCOPE_REQUIRED' });
    }

    let body = null;
    try {
      body = await request.json();
    } catch (_) {
      return err('Invalid JSON request body.', 400);
    }

    const action = String(body?.action || '').trim().toLowerCase();
    if (!ALLOWED_OFFER_ACTIONS.has(action)) {
      return err('Action must be accept, counter, decline, or send_watcher_offer.', 400);
    }

    if (action === 'send_watcher_offer' && !isWatcherOfferSendEnabled(env)) {
      logOfferEvent('info', {
        correlation_id: correlationId,
        action,
        outcome: 'disabled',
        adapter: 'negotiation_rest',
        duration_ms: Date.now() - startedMs
      });
      return err(OFFER_WATCHER_UNAVAILABLE_MSG, 400, { code: 'WATCHER_OFFERS_UNAVAILABLE' });
    }

    const offerId = String(body?.offer_id || '').trim();
    if (!offerId) {
      return err('An offer ID is required to build a preview.', 400);
    }

    const offer = await env.DB.prepare(
      'SELECT * FROM ebay_offers WHERE id = ? AND user_id = ?'
    ).bind(offerId, auth.userId).first();
    if (!offer) {
      return err('Offer not found.', 404);
    }

    if (CLOSED_OFFER_STATUSES.has(String(offer.status || '').toLowerCase())) {
      logOfferEvent('info', {
        correlation_id: correlationId,
        action,
        outcome: 'conflict',
        duration_ms: Date.now() - startedMs
      });
      return err('This offer is no longer open. Refresh to see the latest status.', 409);
    }

    let item = null;
    if (offer.item_id) {
      item = await env.DB.prepare(
        'SELECT * FROM auction_items WHERE id = ? AND user_id = ?'
      ).bind(offer.item_id, auth.userId).first();
      if (item && String(item.status || '') === 'Sold') {
        logOfferEvent('info', {
          correlation_id: correlationId,
          action,
          outcome: 'conflict',
          duration_ms: Date.now() - startedMs
        });
        return err('This item is already marked sold.', 409);
      }
    }

    let effectivePrice;
    if (action === 'counter') {
      const parsedCounter = parseFloat(body?.counter_price);
      if (!Number.isFinite(parsedCounter) || parsedCounter <= 0) {
        return err('Enter a valid counter price greater than $0.00.', 400);
      }
      effectivePrice = parsedCounter;
    } else {
      effectivePrice = Number(offer.offer_price || 0);
      if (!Number.isFinite(effectivePrice) || effectivePrice <= 0) {
        return err('Offer price must be greater than $0.00.', 400);
      }
    }

    const quantity = Math.max(1, parseInt(body?.quantity ?? offer.quantity ?? '1', 10) || 1);
    const cleanMessage = sanitizeOfferMessage(body?.message);
    const messageHash = await hashOfferMessage(cleanMessage);
    const financials = buildOfferPreviewFinancials({ effectivePrice, item });
    const summary = buildOfferPreviewSummary({ action, effectivePrice, financials });

    let signed;
    try {
      signed = await createOfferPreviewToken(env, {
        userId: auth.userId,
        offerId: offer.id,
        externalOfferId: offer.external_offer_id || null,
        ebayListingId: offer.ebay_listing_id || item?.ebay_listing_id || null,
        action,
        effectivePrice,
        quantity,
        belowFloor: financials.below_floor,
        messageHash
      });
    } catch (e) {
      return err(e?.message || 'Could not create offer preview.', 500);
    }

    logOfferEvent('info', {
      correlation_id: correlationId,
      action,
      outcome: 'previewed',
      below_floor: financials.below_floor,
      duration_ms: Date.now() - startedMs
    });

    return ok({
      preview_token: signed.token,
      expires_at: signed.expires_at,
      action,
      offer_id: offer.id,
      ebay_offer_id: offer.external_offer_id || null,
      ebay_listing_id: offer.ebay_listing_id || item?.ebay_listing_id || null,
      item_id: offer.item_id || null,
      effective_price: financials.gross_item_price,
      quantity,
      financials,
      ...summary,
      correlation_id: correlationId
    });
  });
}

export async function onRequestOffersApply(context) {
  const { request, env } = context;
  const correlationId = getOfferCorrelationId(request);
  const startedMs = Date.now();
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    if (!isOfferActionsEnabled(env)) {
      logOfferEvent('warn', {
        correlation_id: correlationId,
        action: 'apply',
        outcome: 'disabled',
        duration_ms: Date.now() - startedMs
      });
      return err(OFFER_ACTIONS_DISABLED_MSG, 503, { code: 'OFFERS_ACTIONS_DISABLED' });
    }

    const scopes = await getStoredEbayScopes(env, auth.userId);
    if (!hasSellOfferScope(scopes)) {
      logOfferEvent('info', {
        correlation_id: correlationId,
        action: 'apply',
        outcome: 'ungranted',
        duration_ms: Date.now() - startedMs
      });
      return err(OFFER_PERMISSION_REQUIRED_MSG, 403, { code: 'OFFERS_SCOPE_REQUIRED' });
    }

    let body = null;
    try {
      body = await request.json();
    } catch (_) {
      return err('Invalid JSON request body.', 400);
    }

    if (body?.confirmed !== true) {
      return err('Explicit confirmation is required before sending this response.', 400, {
        code: 'CONFIRMATION_REQUIRED'
      });
    }

    const idempotencyKey = typeof body?.idempotency_key === 'string' ? body.idempotency_key.trim() : '';
    if (!idempotencyKey || idempotencyKey.length > 128) {
      return err('A valid idempotency_key is required.', 400, {
        code: 'IDEMPOTENCY_KEY_REQUIRED'
      });
    }

    const tokenCheck = await verifyOfferPreviewToken(env, body?.preview_token, { userId: auth.userId });
    if (!tokenCheck.ok) {
      const statusCode = tokenCheck.code === 'PREVIEW_TOKEN_EXPIRED'
        ? 409
        : (tokenCheck.code === 'SERVER_CONFIG_ERROR' ? 500 : 400);
      return err(tokenCheck.error, statusCode, { code: tokenCheck.code });
    }

    const { claims } = tokenCheck;
    if (claims.action === 'send_watcher_offer' && !isWatcherOfferSendEnabled(env)) {
      return err(OFFER_WATCHER_UNAVAILABLE_MSG, 400, { code: 'WATCHER_OFFERS_UNAVAILABLE' });
    }

    const cached = await readOfferIdempotency(env, auth.userId, idempotencyKey);
    if (cached) {
      logOfferEvent('info', {
        correlation_id: correlationId,
        action: claims.action,
        outcome: 'idempotent_replay',
        below_floor: claims.below_floor,
        duration_ms: Date.now() - startedMs
      });
      return ok({ ...cached, idempotent_replay: true });
    }

    const offer = await env.DB.prepare(
      'SELECT * FROM ebay_offers WHERE id = ? AND user_id = ?'
    ).bind(claims.offer_id, auth.userId).first();
    if (!offer) {
      return err('Offer not found.', 404);
    }

    if (CLOSED_OFFER_STATUSES.has(String(offer.status || '').toLowerCase())) {
      logOfferEvent('info', {
        correlation_id: correlationId,
        action: claims.action,
        outcome: 'conflict',
        below_floor: claims.below_floor,
        duration_ms: Date.now() - startedMs
      });
      return err('This offer is no longer open. Refresh to see the latest status.', 409);
    }

    let item = null;
    if (offer.item_id) {
      item = await env.DB.prepare(
        'SELECT * FROM auction_items WHERE id = ? AND user_id = ?'
      ).bind(offer.item_id, auth.userId).first();
      if (item && String(item.status || '') === 'Sold') {
        logOfferEvent('info', {
          correlation_id: correlationId,
          action: claims.action,
          outcome: 'conflict',
          below_floor: claims.below_floor,
          duration_ms: Date.now() - startedMs
        });
        return err('This item is already marked sold.', 409);
      }
    }

    const opMap = {
      accept: SYNC_OPERATIONS.OFFER_ACCEPTED,
      counter: SYNC_OPERATIONS.OFFER_COUNTERED,
      decline: SYNC_OPERATIONS.OFFER_DECLINED
    };
    const nextStatusMap = {
      accept: 'accepted',
      counter: 'countered',
      decline: 'declined'
    };
    const operation = opMap[claims.action];
    const nextStatus = nextStatusMap[claims.action];
    if (!operation || !nextStatus) {
      return err('Unsupported offer action.', 400);
    }

    const actor = resolveActor(request);
    const opId = createOperationId('ofract');
    const cleanMessage = sanitizeOfferMessage(body?.message);
    const msgHash = await hashOfferMessage(cleanMessage);
    if (claims.message_hash && body?.message !== undefined && msgHash !== claims.message_hash) {
      return err('Message changed after preview. Please preview again before confirming.', 400, {
        code: 'PREVIEW_TOKEN_MISMATCH'
      });
    }

    await writeSyncAuditSafe(env, {
      operation_id: opId,
      phase: 'intent',
      user_id: auth.userId,
      item_id: offer.item_id || null,
      sku_snapshot: offer.sku || item?.sku || null,
      title_snapshot: offer.title_snapshot || item?.item_name || null,
      actor,
      operation,
      direction: 'outpost_to_ebay',
      route: '/api/ebay/operations/offers/apply',
      ebay_listing_id: claims.ebay_listing_id || offer.ebay_listing_id || null,
      ebay_offer_id: claims.external_offer_id || offer.id,
      preview_token: body.preview_token,
      idempotency_key: idempotencyKey,
      changes: [{ field: 'status', before: offer.status, after: nextStatus }],
      result: 'pending',
      reversible: false,
      notes: `Offer ${claims.action} intent (correlation_id=${correlationId})`
    });

    if (typeof context?.applyAdapter !== 'function') {
      const gqlWriteRes = await executeOfferGraphqlWriteAdapter({ env, scopes });
      await writeSyncAuditSafe(env, {
        operation_id: opId,
        phase: 'outcome',
        user_id: auth.userId,
        item_id: offer.item_id || null,
        sku_snapshot: offer.sku || item?.sku || null,
        title_snapshot: offer.title_snapshot || item?.item_name || null,
        actor,
        operation,
        direction: 'outpost_to_ebay',
        route: '/api/ebay/operations/offers/apply',
        ebay_listing_id: claims.ebay_listing_id || offer.ebay_listing_id || null,
        ebay_offer_id: claims.external_offer_id || offer.id,
        preview_token: body.preview_token,
        idempotency_key: idempotencyKey,
        changes: [],
        result: 'failed',
        reversible: false,
        notes: gqlWriteRes.gated
          ? 'Live eBay offer adapter is schema-gated and disabled.'
          : 'Live eBay offer adapter not enabled yet.'
      });
      logOfferEvent('warn', {
        correlation_id: correlationId,
        action: claims.action,
        outcome: 'disabled',
        adapter: 'graphql_offer',
        graphql_gated: Boolean(gqlWriteRes.gated),
        below_floor: claims.below_floor,
        duration_ms: Date.now() - startedMs
      });
      return err('Live eBay offer responses are not enabled yet. Nothing was sent to eBay.', 503, {
        code: 'OFFERS_ADAPTER_NOT_ENABLED'
      });
    }

    let adapterRes;
    try {
      adapterRes = await context.applyAdapter({
        env,
        userId: auth.userId,
        offer,
        item,
        claims,
        message: cleanMessage,
        correlationId,
        signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(15000)
          : undefined
      });
    } catch (e) {
      const isTimeout = Boolean(e?.isTimeout || e?.name === 'TimeoutError' || e?.name === 'AbortError');
      await writeSyncAuditSafe(env, {
        operation_id: opId,
        phase: 'outcome',
        user_id: auth.userId,
        item_id: offer.item_id || null,
        actor,
        operation,
        direction: 'outpost_to_ebay',
        route: '/api/ebay/operations/offers/apply',
        ebay_listing_id: claims.ebay_listing_id || offer.ebay_listing_id || null,
        ebay_offer_id: claims.external_offer_id || offer.id,
        preview_token: body.preview_token,
        idempotency_key: idempotencyKey,
        changes: [],
        result: 'failed',
        reversible: false,
        notes: isTimeout ? 'Upstream request timed out.' : 'Upstream offer call failed.'
      });
      logOfferEvent('warn', {
        correlation_id: correlationId,
        action: claims.action,
        outcome: isTimeout ? 'timeout' : 'error',
        below_floor: claims.below_floor,
        duration_ms: Date.now() - startedMs
      });
      return err(
        isTimeout
          ? 'eBay took too long to respond. Refresh offers before trying again.'
          : 'eBay could not complete this action right now. Nothing was changed.',
        isTimeout ? 504 : 502
      );
    }

    if (adapterRes && adapterRes.ok === false) {
      await writeSyncAuditSafe(env, {
        operation_id: opId,
        phase: 'outcome',
        user_id: auth.userId,
        item_id: offer.item_id || null,
        actor,
        operation,
        direction: 'outpost_to_ebay',
        route: '/api/ebay/operations/offers/apply',
        ebay_listing_id: claims.ebay_listing_id || offer.ebay_listing_id || null,
        ebay_offer_id: claims.external_offer_id || offer.id,
        preview_token: body.preview_token,
        idempotency_key: idempotencyKey,
        changes: [],
        result: 'failed',
        reversible: false,
        notes: 'Upstream rejected offer response.'
      });
      logOfferEvent('warn', {
        correlation_id: correlationId,
        action: claims.action,
        outcome: 'error',
        below_floor: claims.below_floor,
        ebay_http_status: adapterRes.http_status ?? 502,
        duration_ms: Date.now() - startedMs
      });
      return err('eBay could not complete this action right now. Nothing was changed.', 502);
    }

    // Never mark auction_items as 'Sold' on accept; wait for buyer payment / Fulfillment confirmation.
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE ebay_offers SET status = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?"
      ).bind(nextStatus, offer.id, auth.userId),
      buildAuditStatement(env.DB, {
        operation_id: opId,
        phase: 'outcome',
        user_id: auth.userId,
        item_id: offer.item_id || null,
        sku_snapshot: offer.sku || item?.sku || null,
        title_snapshot: offer.title_snapshot || item?.item_name || null,
        actor,
        operation,
        direction: 'outpost_to_ebay',
        route: '/api/ebay/operations/offers/apply',
        ebay_listing_id: claims.ebay_listing_id || offer.ebay_listing_id || null,
        ebay_offer_id: claims.external_offer_id || offer.id,
        preview_token: body.preview_token,
        idempotency_key: idempotencyKey,
        changes: [{ field: 'status', before: offer.status, after: nextStatus }],
        result: 'applied',
        reversible: false,
        notes: `Offer ${claims.action} applied (correlation_id=${correlationId})`
      })
    ]);

    const resultPayload = {
      applied: true,
      action: claims.action,
      offer_id: offer.id,
      status: nextStatus,
      effective_price: claims.effective_price,
      message: claims.action === 'accept'
        ? 'Offer accepted. Outpost will record the sale once the buyer pays.'
        : claims.action === 'counter'
          ? 'Counteroffer sent to eBay.'
          : 'Offer declined on eBay.',
      correlation_id: correlationId
    };

    await writeOfferIdempotency(env, auth.userId, idempotencyKey, resultPayload);

    logOfferEvent('info', {
      correlation_id: correlationId,
      action: claims.action,
      outcome: 'applied',
      below_floor: claims.below_floor,
      ebay_http_status: adapterRes?.http_status ?? 200,
      duration_ms: Date.now() - startedMs
    });

    return ok(resultPayload);
  });
}

export async function onRequestOffersCreate({ request, env }) {
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const body = await request.json().catch(() => ({}));
    const actor = resolveActor(request);
    try {
      const result = await createOffer(env, auth.userId, actor, body);
      if (!result.ok) return err(result.error, result.status);
      return ok(result.body, result.status);
    } catch (e) {
      if (String(e?.message || '').includes('UNIQUE constraint')) {
        return err('An offer with this external_offer_id already exists.', 409, { code: 'DUPLICATE_OFFER' });
      }
      throw e;
    }
  });
}

export async function onRequestOffersUpdate({ request, env, params }) {
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const url = new URL(request.url);
    const segments = url.pathname.split('/').filter(Boolean);
    const offerId = params?.id || segments[segments.length - 1] || '';
    if (!offerId) return err('Offer ID required', 400);
    const body = await request.json().catch(() => ({}));
    const actor = resolveActor(request);
    const result = await updateOffer(env, auth.userId, actor, offerId, body);
    if (!result.ok) return err(result.error, result.status);
    return ok(result.body, result.status);
  });
}

function getBuyerRequestCorrelationId(request) {
  return request?.correlationId || request?.headers?.get?.('x-correlation-id') || crypto.randomUUID();
}

export async function onRequestBuyerRequestsSync(context) {
  const { request, env } = context;
  const correlationId = getBuyerRequestCorrelationId(request);
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const body = await request.json().catch(() => ({}));
    const requestedFamily = String(body?.family || 'all').trim().toLowerCase();
    const targetFamilies = requestedFamily === 'all'
      ? [...REQUEST_FAMILIES]
      : (REQUEST_FAMILIES.includes(requestedFamily) ? [requestedFamily] : []);
    if (targetFamilies.length === 0) {
      return err('Invalid request family.', 400);
    }

    const scopes = await getStoredEbayScopes(env, auth.userId);
    const buyerRequestCaps = evaluateBuyerRequestCapabilities(scopes, env);
    const familyMessages = buildFamilyDegradedMessages(buyerRequestCaps);
    const familyStatus = {};
    let anySynced = false;
    let cachedAccessToken = null;
    let tokenError = null;
    const useCustomAdapter = typeof context?.syncAdapter === 'function';

    for (const family of targetFamilies) {
      const familyStartMs = Date.now();
      if (!hasFamilyScope(scopes, family)) {
        familyStatus[family] = {
          synced: false,
          available: false,
          fetched_count: 0,
          upserted_count: 0,
          reason: 'missing_permission',
          message: BUYER_REQUEST_PERMISSION_REQUIRED_MSG
        };
        logBuyerRequestEvent('info', {
          correlation_id: correlationId,
          request_family: family,
          action: 'sync',
          outcome: 'ungranted',
          fetched_count: 0,
          duration_ms: Date.now() - familyStartMs
        });
        continue;
      }

      if (useCustomAdapter) {
        try {
          const adapterRes = await context.syncAdapter({
            env,
            userId: auth.userId,
            family,
            correlationId,
            signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
              ? AbortSignal.timeout(15000)
              : undefined
          });
          const fetchedCount = Number(adapterRes?.fetched_count ?? 0);
          familyStatus[family] = {
            synced: true,
            available: true,
            fetched_count: fetchedCount,
            upserted_count: Number(adapterRes?.upserted_count ?? 0),
            message: 'Requests checked on eBay.'
          };
          anySynced = true;
          logBuyerRequestEvent('info', {
            correlation_id: correlationId,
            request_family: family,
            action: 'sync',
            outcome: 'ok',
            ebay_http_status: adapterRes?.http_status ?? 200,
            fetched_count: fetchedCount,
            duration_ms: Date.now() - familyStartMs
          });
        } catch (e) {
          const isTimeout = Boolean(e?.isTimeout || e?.name === 'TimeoutError' || e?.name === 'AbortError');
          familyStatus[family] = {
            synced: false,
            available: true,
            fetched_count: 0,
            upserted_count: 0,
            reason: isTimeout ? 'timeout' : 'upstream_error',
            message: isTimeout
              ? 'eBay took too long to respond. Showing your saved requests.'
              : 'Could not reach eBay right now. Showing your saved requests.'
          };
          logBuyerRequestEvent('warn', {
            correlation_id: correlationId,
            request_family: family,
            action: 'sync',
            outcome: isTimeout ? 'timeout' : 'error',
            fetched_count: 0,
            duration_ms: Date.now() - familyStartMs
          });
        }
        continue;
      }

      if (!cachedAccessToken && !tokenError) {
        try {
          cachedAccessToken = typeof context?.getAccessToken === 'function'
            ? await context.getAccessToken(env, auth.userId)
            : await getEbayUserToken(env, auth.userId);
        } catch (e) {
          tokenError = e;
        }
      }
      if (tokenError || !cachedAccessToken) {
        familyStatus[family] = {
          synced: false,
          available: true,
          fetched_count: 0,
          upserted_count: 0,
          reason: 'auth_unavailable',
          message: 'Could not connect to eBay right now. Showing your saved requests.'
        };
        logBuyerRequestEvent('warn', {
          correlation_id: correlationId,
          request_family: family,
          action: 'sync',
          outcome: 'auth_unavailable',
          fetched_count: 0,
          duration_ms: Date.now() - familyStartMs
        });
        continue;
      }

      try {
        const fetchRes = await fetchBuyerRequestFamily(env, cachedAccessToken, family, {
          limit: 50,
          timeoutMs: 15000
        });
        if (!fetchRes.ok) {
          familyStatus[family] = {
            synced: false,
            available: true,
            fetched_count: 0,
            upserted_count: 0,
            reason: fetchRes.error_code || 'upstream_error',
            message: fetchRes.http_status === 401 || fetchRes.http_status === 403
              ? BUYER_REQUEST_PERMISSION_REQUIRED_MSG
              : 'Could not reach eBay right now. Showing your saved requests.'
          };
          logBuyerRequestEvent('warn', {
            correlation_id: correlationId,
            request_family: family,
            action: 'sync',
            outcome: 'error',
            ebay_http_status: fetchRes.http_status,
            fetched_count: 0,
            duration_ms: Date.now() - familyStartMs
          });
          continue;
        }

        const { upserted } = await upsertBuyerRequestCases(env.DB, auth.userId, fetchRes.rows);
        familyStatus[family] = {
          synced: true,
          available: true,
          fetched_count: fetchRes.fetched_count,
          upserted_count: upserted,
          message: 'Requests checked on eBay.'
        };
        anySynced = true;
        logBuyerRequestEvent('info', {
          correlation_id: correlationId,
          request_family: family,
          action: 'sync',
          outcome: 'ok',
          ebay_http_status: fetchRes.http_status,
          fetched_count: fetchRes.fetched_count,
          duration_ms: Date.now() - familyStartMs
        });
      } catch (e) {
        const isTimeout = Boolean(e?.isTimeout || e?.name === 'TimeoutError' || e?.name === 'AbortError');
        familyStatus[family] = {
          synced: false,
          available: true,
          fetched_count: 0,
          upserted_count: 0,
          reason: isTimeout ? 'timeout' : 'upstream_error',
          message: isTimeout
            ? 'eBay took too long to respond. Showing your saved requests.'
            : 'Could not reach eBay right now. Showing your saved requests.'
        };
        logBuyerRequestEvent('warn', {
          correlation_id: correlationId,
          request_family: family,
          action: 'sync',
          outcome: isTimeout ? 'timeout' : 'error',
          fetched_count: 0,
          duration_ms: Date.now() - familyStartMs
        });
      }
    }

    const localData = await listOperationsCases(env.DB, auth.userId, { status: 'all' });
    const allGranted = REQUEST_FAMILIES.every(f => Boolean(buyerRequestCaps[f]));
    return ok({
      synced: anySynced,
      probe_pending: false,
      family_status: familyStatus,
      family_messages: familyMessages,
      capabilities: {
        ...(localData.capabilities || {}),
        buyer_requests: buyerRequestCaps
      },
      degraded: !allGranted,
      degraded_message: allGranted ? null : BUYER_REQUEST_PERMISSION_REQUIRED_MSG,
      cases: localData.cases,
      total: localData.total,
      correlation_id: correlationId
    });
  });
}

export async function onRequestBuyerRequestsPreview(context) {
  const { request, env } = context;
  const correlationId = getBuyerRequestCorrelationId(request);
  const startedMs = Date.now();
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    let body = null;
    try {
      body = await request.json();
    } catch (_) {
      return err('Invalid JSON request body.', 400);
    }

    const caseId = String(body?.case_id || '').trim();
    if (!caseId) {
      return err('A case ID is required to build a preview.', 400);
    }

    const caseRow = await env.DB.prepare(
      'SELECT * FROM ebay_post_order_cases WHERE id = ? AND user_id = ?'
    ).bind(caseId, auth.userId).first();
    if (!caseRow) {
      return err('Request not found.', 404);
    }

    const requestFamily = resolveCaseFamily(caseRow);
    const scopes = await getStoredEbayScopes(env, auth.userId);
    if (!hasFamilyScope(scopes, requestFamily)) {
      logBuyerRequestEvent('info', {
        correlation_id: correlationId,
        request_family: requestFamily,
        action: 'preview',
        outcome: 'ungranted',
        duration_ms: Date.now() - startedMs
      });
      return err(BUYER_REQUEST_PERMISSION_REQUIRED_MSG, 403, { code: 'BUYER_REQUEST_SCOPE_REQUIRED' });
    }

    const action = String(body?.action || '').trim().toLowerCase();
    if (!isActionAllowedForFamily(requestFamily, action)) {
      return err('That action is not available for this request type.', 400);
    }

    if (CLOSED_CASE_STATUSES.has(String(caseRow.case_status || '').toUpperCase()) || caseRow.local_reconciled_at) {
      logBuyerRequestEvent('info', {
        correlation_id: correlationId,
        request_family: requestFamily,
        action,
        outcome: 'conflict',
        duration_ms: Date.now() - startedMs
      });
      return err('This request is already closed. Refresh to see the latest status.', 409);
    }

    const msgCheck = validateBuyerRequestMessage(body?.message);
    if (!msgCheck.ok) {
      return err(msgCheck.error, 400, { code: msgCheck.code });
    }

    const sale = caseRow.sale_id
      ? await env.DB.prepare('SELECT * FROM auction_sales WHERE id = ? AND user_id = ?').bind(caseRow.sale_id, auth.userId).first()
      : null;
    const item = (caseRow.item_id || sale?.item_id)
      ? await env.DB.prepare('SELECT * FROM auction_items WHERE id = ? AND user_id = ?').bind(caseRow.item_id || sale?.item_id, auth.userId).first()
      : null;
    const recon = sale
      ? await env.DB.prepare('SELECT * FROM ebay_fee_reconciliations WHERE sale_id = ? AND user_id = ?').bind(sale.id, auth.userId).first()
      : null;

    let refundAmount = 0;
    if (PARTIAL_REFUND_ACTIONS.has(action)) {
      const parsedRefund = parseFloat(body?.refund_amount);
      if (!Number.isFinite(parsedRefund) || parsedRefund <= 0) {
        return err('Enter a valid refund amount greater than $0.00.', 400);
      }
      const maxRefundable = sale
        ? Math.max(Number(sale.gross_sale_price || 0) + Number(sale.buyer_shipping_paid || 0), Number(caseRow.claim_amount || 0))
        : Number(caseRow.claim_amount || 0);
      if (maxRefundable > 0 && parsedRefund > maxRefundable) {
        return err(`Refund amount cannot exceed $${maxRefundable.toFixed(2)}.`, 400);
      }
      refundAmount = parsedRefund;
    }

    const parsedLoss = Number(body?.shipping_loss ?? 0);
    if (!Number.isFinite(parsedLoss) || parsedLoss < 0) {
      return err('Unrecovered shipping loss cannot be negative.', 400);
    }

    const financials = buildBuyerRequestPreviewFinancials({
      action,
      caseRow,
      sale,
      item,
      recon,
      refundAmount,
      shippingLoss: parsedLoss
    });
    const deadlineWarning = buildBuyerRequestDeadlineWarning(caseRow.response_due_at);
    const summary = buildBuyerRequestPreviewSummary({ action, financials, deadlineWarning });
    const messageHash = await hashBuyerRequestMessage(msgCheck.message);
    const stateHash = await hashBuyerRequestState(caseRow);

    let signed;
    try {
      signed = await createBuyerRequestPreviewToken(env, {
        userId: auth.userId,
        caseId: caseRow.id,
        externalCaseId: caseRow.external_case_id || null,
        requestFamily,
        action,
        refundAmount: financials.refund_amount,
        shippingLoss: financials.unrecovered_shipping_loss,
        messageHash,
        stateHash
      });
    } catch (e) {
      return err(e?.message || 'Could not create response preview.', 500);
    }

    logBuyerRequestEvent('info', {
      correlation_id: correlationId,
      request_family: requestFamily,
      action,
      outcome: 'previewed',
      deadline_urgent: deadlineWarning.urgent,
      estimate_complete: financials.estimate_complete,
      duration_ms: Date.now() - startedMs
    });

    return ok({
      preview_token: signed.token,
      expires_at: signed.expires_at,
      request_family: requestFamily,
      case_id: caseRow.id,
      action,
      deadline_warning: deadlineWarning,
      financials,
      actions_enabled: isBuyerRequestActionsEnabled(env),
      ...summary,
      correlation_id: correlationId
    });
  });
}

export async function onRequestBuyerRequestsApply(context) {
  const { request, env } = context;
  const correlationId = getBuyerRequestCorrelationId(request);
  const startedMs = Date.now();
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    if (!isBuyerRequestActionsEnabled(env)) {
      logBuyerRequestEvent('warn', {
        correlation_id: correlationId,
        action: 'apply',
        outcome: 'disabled',
        duration_ms: Date.now() - startedMs
      });
      return err(BUYER_REQUEST_ACTIONS_DISABLED_MSG, 503, { code: 'BUYER_REQUESTS_ACTIONS_DISABLED' });
    }

    let body = null;
    try {
      body = await request.json();
    } catch (_) {
      return err('Invalid JSON request body.', 400);
    }

    if (body?.confirmed !== true) {
      return err('Explicit confirmation is required before sending this response.', 400, {
        code: 'CONFIRMATION_REQUIRED'
      });
    }

    const idempotencyKey = typeof body?.idempotency_key === 'string' ? body.idempotency_key.trim() : '';
    if (!idempotencyKey || idempotencyKey.length > 128) {
      return err('A valid idempotency_key is required.', 400, {
        code: 'IDEMPOTENCY_KEY_REQUIRED'
      });
    }

    const tokenCheck = await verifyBuyerRequestPreviewToken(env, body?.preview_token, { userId: auth.userId });
    if (!tokenCheck.ok) {
      const statusCode = tokenCheck.code === 'PREVIEW_TOKEN_EXPIRED'
        ? 409
        : (tokenCheck.code === 'SERVER_CONFIG_ERROR' ? 500 : 400);
      return err(tokenCheck.error, statusCode, { code: tokenCheck.code });
    }

    const { claims } = tokenCheck;
    const scopes = await getStoredEbayScopes(env, auth.userId);
    if (!hasFamilyScope(scopes, claims.request_family)) {
      logBuyerRequestEvent('info', {
        correlation_id: correlationId,
        request_family: claims.request_family,
        action: claims.action,
        outcome: 'ungranted',
        duration_ms: Date.now() - startedMs
      });
      return err(BUYER_REQUEST_PERMISSION_REQUIRED_MSG, 403, { code: 'BUYER_REQUEST_SCOPE_REQUIRED' });
    }

    const cached = await readBuyerRequestIdempotency(env, auth.userId, idempotencyKey);
    if (cached) {
      logBuyerRequestEvent('info', {
        correlation_id: correlationId,
        request_family: claims.request_family,
        action: claims.action,
        outcome: 'idempotent_replay',
        duration_ms: Date.now() - startedMs
      });
      return ok({ ...cached, idempotent_replay: true });
    }

    const caseRow = await env.DB.prepare(
      'SELECT * FROM ebay_post_order_cases WHERE id = ? AND user_id = ?'
    ).bind(claims.case_id, auth.userId).first();
    if (!caseRow) {
      return err('Request not found.', 404);
    }

    if (CLOSED_CASE_STATUSES.has(String(caseRow.case_status || '').toUpperCase()) || caseRow.local_reconciled_at) {
      logBuyerRequestEvent('info', {
        correlation_id: correlationId,
        request_family: claims.request_family,
        action: claims.action,
        outcome: 'conflict',
        duration_ms: Date.now() - startedMs
      });
      return err('This request is already closed. Refresh to see the latest status.', 409);
    }

    const currentStateHash = await hashBuyerRequestState(caseRow);
    if (claims.state_hash && currentStateHash !== claims.state_hash) {
      return err('This request changed since you opened the preview. Refresh and review again.', 409, {
        code: 'PREVIEW_TOKEN_STALE'
      });
    }

    const msgCheck = validateBuyerRequestMessage(body?.message);
    if (!msgCheck.ok) {
      return err(msgCheck.error, 400, { code: msgCheck.code });
    }
    const msgHash = await hashBuyerRequestMessage(msgCheck.message);
    if (claims.message_hash && body?.message !== undefined && msgHash !== claims.message_hash) {
      return err('Message changed after preview. Please preview again before confirming.', 400, {
        code: 'PREVIEW_TOKEN_MISMATCH'
      });
    }

    const actor = resolveActor(request);
    const opId = createOperationId('bract');

    await writeSyncAuditSafe(env, {
      operation_id: opId,
      phase: 'intent',
      user_id: auth.userId,
      item_id: caseRow.item_id || null,
      actor,
      operation: SYNC_OPERATIONS.BUYER_REQUEST_RESPONDED,
      direction: 'outpost_to_ebay',
      route: '/api/ebay/operations/buyer-requests/apply',
      preview_token: body.preview_token,
      idempotency_key: idempotencyKey,
      changes: [{
        field: 'buyer_request_action',
        before: { status: caseRow.case_status },
        after: { request_family: claims.request_family, action: claims.action, refund_amount: claims.refund_amount, case_id: caseRow.id }
      }],
      result: 'pending',
      reversible: false,
      notes: `Buyer request ${claims.action} intent (correlation_id=${correlationId})`
    });

    if (typeof context?.applyAdapter !== 'function') {
      await writeSyncAuditSafe(env, {
        operation_id: opId,
        phase: 'outcome',
        user_id: auth.userId,
        item_id: caseRow.item_id || null,
        actor,
        operation: SYNC_OPERATIONS.BUYER_REQUEST_RESPONDED,
        direction: 'outpost_to_ebay',
        route: '/api/ebay/operations/buyer-requests/apply',
        preview_token: body.preview_token,
        idempotency_key: idempotencyKey,
        changes: [],
        result: 'failed',
        reversible: false,
        notes: 'Live eBay buyer request adapter not enabled yet.'
      });
      logBuyerRequestEvent('warn', {
        correlation_id: correlationId,
        request_family: claims.request_family,
        action: claims.action,
        outcome: 'disabled',
        duration_ms: Date.now() - startedMs
      });
      return err(BUYER_REQUEST_ADAPTER_PENDING_MSG, 503, { code: 'BUYER_REQUESTS_ADAPTER_NOT_ENABLED' });
    }

    let adapterRes;
    try {
      adapterRes = await context.applyAdapter({
        env,
        userId: auth.userId,
        caseRow,
        claims,
        message: msgCheck.message,
        correlationId,
        signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(15000)
          : undefined
      });
    } catch (e) {
      const isTimeout = Boolean(e?.isTimeout || e?.name === 'TimeoutError' || e?.name === 'AbortError');
      await writeSyncAuditSafe(env, {
        operation_id: opId,
        phase: 'outcome',
        user_id: auth.userId,
        item_id: caseRow.item_id || null,
        actor,
        operation: SYNC_OPERATIONS.BUYER_REQUEST_RESPONDED,
        direction: 'outpost_to_ebay',
        route: '/api/ebay/operations/buyer-requests/apply',
        preview_token: body.preview_token,
        idempotency_key: idempotencyKey,
        changes: [],
        result: 'failed',
        reversible: false,
        notes: isTimeout ? 'Upstream request timed out.' : 'Upstream buyer request call failed.'
      });
      logBuyerRequestEvent('warn', {
        correlation_id: correlationId,
        request_family: claims.request_family,
        action: claims.action,
        outcome: isTimeout ? 'timeout' : 'error',
        duration_ms: Date.now() - startedMs
      });
      return err(
        isTimeout
          ? 'eBay took too long to respond. Refresh requests before trying again.'
          : 'eBay could not complete this action right now. Nothing was changed.',
        isTimeout ? 504 : 502
      );
    }

    if (adapterRes && adapterRes.ok === false) {
      await writeSyncAuditSafe(env, {
        operation_id: opId,
        phase: 'outcome',
        user_id: auth.userId,
        item_id: caseRow.item_id || null,
        actor,
        operation: SYNC_OPERATIONS.BUYER_REQUEST_RESPONDED,
        direction: 'outpost_to_ebay',
        route: '/api/ebay/operations/buyer-requests/apply',
        preview_token: body.preview_token,
        idempotency_key: idempotencyKey,
        changes: [],
        result: 'failed',
        reversible: false,
        notes: 'Upstream rejected buyer request response.'
      });
      logBuyerRequestEvent('warn', {
        correlation_id: correlationId,
        request_family: claims.request_family,
        action: claims.action,
        outcome: 'error',
        ebay_http_status: adapterRes.http_status ?? 502,
        duration_ms: Date.now() - startedMs
      });
      return err('eBay could not complete this action right now. Nothing was changed.', 502);
    }

    // Zero silent ledger mutation: update ONLY ebay_post_order_cases status metadata.
    // Never delete auction_sales or overwrite auction_items.status automatically.
    const nextCaseStatus = String(adapterRes?.next_status || 'IN_PROGRESS').toUpperCase();
    const nextRequiresAction = adapterRes?.requires_action === 1 ? 1 : 0;
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE ebay_post_order_cases SET case_status = ?, requires_action = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?"
      ).bind(nextCaseStatus, nextRequiresAction, caseRow.id, auth.userId),
      buildAuditStatement(env.DB, {
        operation_id: opId,
        phase: 'outcome',
        user_id: auth.userId,
        item_id: caseRow.item_id || null,
        actor,
        operation: SYNC_OPERATIONS.BUYER_REQUEST_RESPONDED,
        direction: 'outpost_to_ebay',
        route: '/api/ebay/operations/buyer-requests/apply',
        preview_token: body.preview_token,
        idempotency_key: idempotencyKey,
        changes: [{
          field: 'case_status',
          before: caseRow.case_status,
          after: nextCaseStatus
        }],
        result: 'applied',
        reversible: false,
        notes: `Buyer request ${claims.action} applied (correlation_id=${correlationId})`
      })
    ]);

    const resultPayload = {
      applied: true,
      request_family: claims.request_family,
      case_id: caseRow.id,
      action: claims.action,
      case_status: nextCaseStatus,
      local_ledger_policy: 'owner_confirmation_required',
      message: 'Response sent to eBay. Your local sales ledger was not changed automatically; confirm settlement when ready.',
      correlation_id: correlationId
    };

    await writeBuyerRequestIdempotency(env, auth.userId, idempotencyKey, resultPayload);

    logBuyerRequestEvent('info', {
      correlation_id: correlationId,
      request_family: claims.request_family,
      action: claims.action,
      outcome: 'applied',
      ebay_http_status: adapterRes?.http_status ?? 200,
      duration_ms: Date.now() - startedMs
    });

    return ok(resultPayload);
  });
}

// =========================================================================
// PHASE 2.2A: SHIPPING & FULFILLMENT TRACKING SYNC / PREVIEW / APPLY
// Zero sell.logistics calls, zero Trading XML, zero silent ledger mutations.
// =========================================================================

function getShippingCorrelationId(request) {
  const fromHeader = request?.headers?.get?.('X-Correlation-Id');
  if (fromHeader && /^[a-zA-Z0-9_-]{4,64}$/.test(fromHeader.trim())) return fromHeader.trim();
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `shp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export async function onRequestShippingSync(context) {
  const { request, env } = context;
  const correlationId = getShippingCorrelationId(request);
  const startedMs = Date.now();
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const body = await request.json().catch(() => ({}));
    const scopes = await getStoredEbayScopes(env, auth.userId);
    const shippingCaps = evaluateShippingCapabilities(scopes, env);
    const shippingMessages = buildShippingDegradedMessages(shippingCaps);

    if (!shippingCaps.fulfillment_read) {
      const localData = await listOperationsOrders(env.DB, auth.userId, { status: 'all', limit: 100 });
      logShippingEvent('info', {
        correlation_id: correlationId,
        action: 'sync',
        outcome: 'ungranted',
        fetched_count: 0,
        order_count: localData.orders.length,
        duration_ms: Date.now() - startedMs
      });
      return ok({
        synced: false,
        available: false,
        reason: 'missing_permission',
        message: SHIPPING_PERMISSION_REQUIRED_MSG,
        degraded: true,
        degraded_message: SHIPPING_PERMISSION_REQUIRED_MSG,
        capabilities: { shipping: shippingCaps },
        shipping_messages: shippingMessages,
        orders: localData.orders,
        total: localData.total,
        fetched_count: 0,
        updated_count: 0,
        correlation_id: correlationId
      });
    }

    const requestedIds = Array.isArray(body?.order_ids)
      ? [...new Set(body.order_ids.map(id => String(id || '').trim()).filter(Boolean))].slice(0, MAX_SHIPPING_SYNC_ORDERS)
      : [];

    const allOrdersData = await listOperationsOrders(env.DB, auth.userId, { status: 'all', limit: 100 });
    const candidates = allOrdersData.orders
      .filter(o => {
        if (!o?.ebay_order_id) return false;
        if (requestedIds.length > 0) {
          return requestedIds.includes(o.id) || requestedIds.includes(o.ebay_order_id);
        }
        const cancelState = String(o.cancel_state || '').toUpperCase();
        return !CANCELLED_ORDER_STATES.has(cancelState);
      })
      .sort((a, b) => {
        const aMissing = !a.shipments?.some(s => s?.tracking_number);
        const bMissing = !b.shipments?.some(s => s?.tracking_number);
        if (aMissing !== bMissing) return aMissing ? -1 : 1;
        return String(a.tracking_synced_at || '').localeCompare(String(b.tracking_synced_at || ''));
      })
      .slice(0, MAX_SHIPPING_SYNC_ORDERS);

    let accessToken = null;
    let tokenError = null;
    const useCustomAdapter = typeof context?.syncAdapter === 'function';
    if (!useCustomAdapter && candidates.length > 0) {
      try {
        accessToken = typeof context?.getAccessToken === 'function'
          ? await context.getAccessToken(env, auth.userId)
          : await getEbayUserToken(env, auth.userId);
      } catch (e) {
        tokenError = e;
      }
    }

    if (!useCustomAdapter && candidates.length > 0 && (tokenError || !accessToken)) {
      logShippingEvent('warn', {
        correlation_id: correlationId,
        action: 'sync',
        outcome: 'error',
        fetched_count: 0,
        order_count: candidates.length,
        duration_ms: Date.now() - startedMs
      });
      return ok({
        synced: false,
        available: true,
        reason: 'auth_unavailable',
        message: 'Could not connect to eBay right now. Showing your saved orders.',
        degraded: true,
        degraded_message: 'Could not connect to eBay right now. Showing your saved orders.',
        capabilities: { shipping: shippingCaps },
        shipping_messages: shippingMessages,
        orders: allOrdersData.orders,
        total: allOrdersData.total,
        fetched_count: 0,
        updated_count: 0,
        correlation_id: correlationId
      });
    }

    let fetchedCount = 0;
    let updatedCount = 0;
    let hadError = false;
    let hadTimeout = false;
    const writeStmts = [];

    for (const order of candidates) {
      const oid = String(order.ebay_order_id);
      try {
        const res = useCustomAdapter
          ? await context.syncAdapter({
              env,
              userId: auth.userId,
              order,
              ebayOrderId: oid,
              correlationId,
              signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
                ? AbortSignal.timeout(15000)
                : undefined
            })
          : await fetchEbayOrderShippingFulfillments(env, accessToken, oid, 15000);

        fetchedCount++;
        if (!res?.ok) {
          hadError = true;
          if (res?.status === 504) hadTimeout = true;
          continue;
        }
        const fulfillments = Array.isArray(res.fulfillments) ? res.fulfillments : [];
        for (const f of fulfillments) {
          const fid = String(f?.fulfillmentId || `${oid}-f0`);
          const trackingNum = f?.shipmentTrackingNumber || f?.trackingNumber || null;
          const carrierCode = f?.shippingCarrierCode || null;
          const shippedDate = f?.shippedDate || null;
          writeStmts.push(
            env.DB.prepare(`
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
              auth.userId,
              oid,
              fid,
              trackingNum,
              carrierCode,
              shippedDate,
              JSON.stringify(f?.lineItems || [])
            )
          );
          updatedCount++;
        }
        writeStmts.push(
          env.DB.prepare(
            "UPDATE ebay_orders SET tracking_synced_at = datetime('now'), updated_at = datetime('now') WHERE user_id = ? AND ebay_order_id = ?"
          ).bind(auth.userId, oid)
        );
      } catch (e) {
        hadError = true;
        if (e?.isTimeout || e?.name === 'TimeoutError' || e?.name === 'AbortError') hadTimeout = true;
      }
    }

    if (writeStmts.length > 0) {
      await env.DB.batch(writeStmts);
    }

    const actor = resolveActor(request);
    const opId = createOperationId('shpsync');
    await writeSyncAuditSafe(env, {
      operation_id: opId,
      phase: 'outcome',
      user_id: auth.userId,
      item_id: null,
      actor,
      operation: SYNC_OPERATIONS.SHIPPING_TRACKING_SYNCED,
      direction: 'ebay_to_outpost',
      route: '/api/ebay/operations/shipping/sync',
      changes: [{
        field: 'tracking_sync',
        before: null,
        after: { orders_checked: fetchedCount, shipments_updated: updatedCount }
      }],
      result: hadError ? (updatedCount > 0 ? 'partial' : 'failed') : 'applied',
      reversible: false,
      notes: `Tracking refresh checked ${fetchedCount} order(s) (correlation_id=${correlationId})`
    });

    const refreshed = await listOperationsOrders(env.DB, auth.userId, { status: 'all', limit: 100 });
    const outcome = hadTimeout ? 'timeout' : (hadError && updatedCount === 0 && fetchedCount > 0 ? 'error' : 'ok');
    logShippingEvent(outcome === 'ok' ? 'info' : 'warn', {
      correlation_id: correlationId,
      action: 'sync',
      outcome,
      fetched_count: fetchedCount,
      order_count: candidates.length,
      duration_ms: Date.now() - startedMs
    });

    return ok({
      synced: !hadError || updatedCount > 0,
      available: true,
      message: hadTimeout
        ? 'eBay took too long to respond for some orders. Showing your saved tracking.'
        : hadError && updatedCount === 0 && fetchedCount > 0
          ? 'Could not refresh tracking right now. Showing your saved orders.'
          : 'Tracking checked on eBay.',
      degraded: false,
      degraded_message: null,
      capabilities: { shipping: shippingCaps },
      shipping_messages: shippingMessages,
      orders: refreshed.orders,
      total: refreshed.total,
      fetched_count: fetchedCount,
      updated_count: updatedCount,
      correlation_id: correlationId
    });
  });
}

export async function onRequestShippingPreview(context) {
  const { request, env } = context;
  const correlationId = getShippingCorrelationId(request);
  const startedMs = Date.now();
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    let body = null;
    try {
      body = await request.json();
    } catch (_) {
      return err('Invalid JSON request body.', 400);
    }

    const action = String(body?.action || 'upload_tracking').trim().toLowerCase();
    if (action === 'quote_label' || action === 'purchase_label') {
      return err(SHIPPING_LABELS_SELLER_HUB_MSG, 503, { code: 'SHIPPING_LABELS_NOT_ENABLED' });
    }
    if (action !== 'upload_tracking') {
      return err('Unsupported shipping action.', 400);
    }

    const scopes = await getStoredEbayScopes(env, auth.userId);
    if (!hasSellFulfillmentWriteScope(scopes)) {
      logShippingEvent('info', {
        correlation_id: correlationId,
        action: 'preview',
        outcome: 'ungranted',
        duration_ms: Date.now() - startedMs
      });
      return err(SHIPPING_PERMISSION_REQUIRED_MSG, 403, { code: 'SHIPPING_SCOPE_REQUIRED' });
    }

    const orderKey = String(body?.order_id || body?.order_row_id || body?.ebay_order_id || '').trim();
    if (!orderKey) {
      return err('An order ID is required to preview tracking.', 400);
    }

    const orderRow = await env.DB.prepare(
      'SELECT * FROM ebay_orders WHERE (id = ? OR ebay_order_id = ?) AND user_id = ? LIMIT 1'
    ).bind(orderKey, orderKey, auth.userId).first();
    if (!orderRow) {
      return err('Order not found.', 404);
    }

    const cancelState = String(orderRow.cancel_state || '').trim().toUpperCase();
    if (CANCELLED_ORDER_STATES.has(cancelState)) {
      logShippingEvent('info', {
        correlation_id: correlationId,
        action: 'preview',
        outcome: 'conflict',
        duration_ms: Date.now() - startedMs
      });
      return err('This order is cancelled. Tracking cannot be added.', 409, { code: 'ORDER_CANCELLED' });
    }
    if (CANCEL_PENDING_ORDER_STATES.has(cancelState)) {
      logShippingEvent('info', {
        correlation_id: correlationId,
        action: 'preview',
        outcome: 'conflict',
        duration_ms: Date.now() - startedMs
      });
      return err('This order has a pending cancellation request. Resolve it before adding tracking.', 409, {
        code: 'ORDER_CANCEL_PENDING'
      });
    }

    const carrierCheck = normalizeCarrierCode(body?.carrier_code);
    if (!carrierCheck.ok) {
      return err(carrierCheck.error, 400, { code: carrierCheck.code });
    }

    const trackingCheck = validateTrackingNumber(body?.tracking_number);
    if (!trackingCheck.ok) {
      return err(trackingCheck.error, 400, { code: trackingCheck.code });
    }

    let shippedDate = null;
    if (body?.shipped_date !== undefined && body?.shipped_date !== null && String(body.shipped_date).trim() !== '') {
      const rawDate = String(body.shipped_date).trim();
      const parsed = new Date(rawDate);
      if (!Number.isFinite(parsed.getTime())) {
        return err('Enter a valid shipped date.', 400, { code: 'INVALID_SHIPPED_DATE' });
      }
      shippedDate = parsed.toISOString();
    } else {
      shippedDate = new Date().toISOString();
    }

    const fulfillRes = await env.DB.prepare(
      'SELECT fulfillment_id, tracking_number, shipping_carrier_code FROM ebay_order_fulfillments WHERE user_id = ? AND ebay_order_id = ?'
    ).bind(auth.userId, orderRow.ebay_order_id).all();
    const existingShipments = fulfillRes?.results || [];
    const isDuplicate = existingShipments.some(
      s => String(s.shipping_carrier_code || '').trim().toUpperCase() === carrierCheck.carrier_code &&
        String(s.tracking_number || '').trim().toUpperCase() === trackingCheck.tracking_number
    );
    if (isDuplicate) {
      logShippingEvent('info', {
        correlation_id: correlationId,
        action: 'preview',
        carrier_code: carrierCheck.carrier_code,
        outcome: 'conflict',
        duration_ms: Date.now() - startedMs
      });
      return err('That tracking number is already saved for this order.', 409, { code: 'DUPLICATE_TRACKING' });
    }

    const trackingHash = await hashTrackingNumber(trackingCheck.tracking_number);
    const stateHash = await hashShippingOrderState(orderRow, existingShipments);

    let signed;
    try {
      signed = await createShippingPreviewToken(env, {
        userId: auth.userId,
        orderRowId: orderRow.id,
        ebayOrderId: orderRow.ebay_order_id,
        action: 'upload_tracking',
        carrierCode: carrierCheck.carrier_code,
        trackingHash,
        shippedDate,
        estimatedCostUsd: 0,
        stateHash
      });
    } catch (e) {
      return err(e?.message || 'Could not create tracking preview.', 500);
    }

    const dueMs = orderRow.ship_by_date ? new Date(orderRow.ship_by_date).getTime() : NaN;
    const isOverdue = Number.isFinite(dueMs) && dueMs < Date.now();

    logShippingEvent('info', {
      correlation_id: correlationId,
      action: 'preview',
      carrier_code: carrierCheck.carrier_code,
      outcome: 'previewed',
      duration_ms: Date.now() - startedMs
    });

    return ok({
      preview_token: signed.token,
      expires_at: signed.expires_at,
      order_row_id: orderRow.id,
      ebay_order_id: orderRow.ebay_order_id,
      item_title: orderRow.title_snapshot || orderRow.sku || 'eBay Order',
      action: 'upload_tracking',
      carrier_code: carrierCheck.carrier_code,
      carrier_label: carrierCheck.carrier_label,
      tracking_number_masked: maskTrackingNumber(trackingCheck.tracking_number),
      shipped_date: shippedDate,
      estimated_cost_usd: 0,
      is_overdue: isOverdue,
      ship_by_date: orderRow.ship_by_date || null,
      requires_confirmation: true,
      actions_enabled: isShippingActionsEnabled(env),
      local_ledger_policy: 'no_silent_ledger_mutation',
      impact_summary: 'Cost to add tracking is $0.00. Your local sales record will not be changed automatically.',
      correlation_id: correlationId
    });
  });
}

export async function onRequestShippingApply(context) {
  const { request, env } = context;
  const correlationId = getShippingCorrelationId(request);
  const startedMs = Date.now();
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    if (!isShippingActionsEnabled(env)) {
      logShippingEvent('warn', {
        correlation_id: correlationId,
        action: 'apply',
        outcome: 'disabled',
        duration_ms: Date.now() - startedMs
      });
      return err(SHIPPING_ACTIONS_DISABLED_MSG, 503, { code: 'SHIPPING_ACTIONS_DISABLED' });
    }

    const scopes = await getStoredEbayScopes(env, auth.userId);
    if (!hasSellFulfillmentWriteScope(scopes)) {
      logShippingEvent('info', {
        correlation_id: correlationId,
        action: 'apply',
        outcome: 'ungranted',
        duration_ms: Date.now() - startedMs
      });
      return err(SHIPPING_PERMISSION_REQUIRED_MSG, 403, { code: 'SHIPPING_SCOPE_REQUIRED' });
    }

    let body = null;
    try {
      body = await request.json();
    } catch (_) {
      return err('Invalid JSON request body.', 400);
    }

    if (body?.confirmed !== true) {
      return err('Explicit confirmation is required before adding tracking.', 400, {
        code: 'CONFIRMATION_REQUIRED'
      });
    }

    const idempotencyKey = typeof body?.idempotency_key === 'string' ? body.idempotency_key.trim() : '';
    if (!idempotencyKey || idempotencyKey.length > 128) {
      return err('A valid idempotency_key is required.', 400, {
        code: 'IDEMPOTENCY_KEY_REQUIRED'
      });
    }

    const tokenCheck = await verifyShippingPreviewToken(env, body?.preview_token, { userId: auth.userId });
    if (!tokenCheck.ok) {
      const statusCode = tokenCheck.code === 'PREVIEW_TOKEN_EXPIRED'
        ? 409
        : (tokenCheck.code === 'SERVER_CONFIG_ERROR' ? 500 : 400);
      return err(tokenCheck.error, statusCode, { code: tokenCheck.code });
    }

    const { claims } = tokenCheck;

    let validatedCarrier = claims.carrier_code;
    if (body?.carrier_code !== undefined) {
      const carrierCheck = normalizeCarrierCode(body.carrier_code);
      if (!carrierCheck.ok) return err(carrierCheck.error, 400, { code: carrierCheck.code });
      if (carrierCheck.carrier_code !== claims.carrier_code) {
        return err('Carrier changed after preview. Please preview again before confirming.', 400, {
          code: 'PREVIEW_TOKEN_MISMATCH'
        });
      }
      validatedCarrier = carrierCheck.carrier_code;
    }

    let validatedTracking = null;
    if (body?.tracking_number !== undefined) {
      const trackingCheck = validateTrackingNumber(body.tracking_number);
      if (!trackingCheck.ok) return err(trackingCheck.error, 400, { code: trackingCheck.code });
      const suppliedHash = await hashTrackingNumber(trackingCheck.tracking_number);
      if (suppliedHash !== claims.tracking_hash) {
        return err('Tracking number changed after preview. Please preview again before confirming.', 400, {
          code: 'PREVIEW_TOKEN_MISMATCH'
        });
      }
      validatedTracking = trackingCheck.tracking_number;
    }

    const cached = await readShippingIdempotency(env, auth.userId, idempotencyKey);
    if (cached) {
      logShippingEvent('info', {
        correlation_id: correlationId,
        action: claims.action,
        carrier_code: validatedCarrier,
        outcome: 'idempotent_replay',
        duration_ms: Date.now() - startedMs
      });
      return ok({ ...cached, idempotent_replay: true });
    }

    const orderRow = await env.DB.prepare(
      'SELECT * FROM ebay_orders WHERE id = ? AND user_id = ? LIMIT 1'
    ).bind(claims.order_row_id, auth.userId).first();
    if (!orderRow) {
      return err('Order not found.', 404);
    }

    const cancelState = String(orderRow.cancel_state || '').trim().toUpperCase();
    if (CANCELLED_ORDER_STATES.has(cancelState)) {
      return err('This order is cancelled. Tracking cannot be added.', 409, { code: 'ORDER_CANCELLED' });
    }
    if (CANCEL_PENDING_ORDER_STATES.has(cancelState)) {
      return err('This order has a pending cancellation request. Resolve it before adding tracking.', 409, {
        code: 'ORDER_CANCEL_PENDING'
      });
    }

    const fulfillRes = await env.DB.prepare(
      'SELECT fulfillment_id, tracking_number, shipping_carrier_code FROM ebay_order_fulfillments WHERE user_id = ? AND ebay_order_id = ?'
    ).bind(auth.userId, orderRow.ebay_order_id).all();
    const existingShipments = fulfillRes?.results || [];

    if (validatedTracking) {
      const isDuplicate = existingShipments.some(
        s => String(s.shipping_carrier_code || '').trim().toUpperCase() === validatedCarrier &&
          String(s.tracking_number || '').trim().toUpperCase() === validatedTracking
      );
      if (isDuplicate) {
        return err('That tracking number is already saved for this order.', 409, { code: 'DUPLICATE_TRACKING' });
      }
    }

    const currentStateHash = await hashShippingOrderState(orderRow, existingShipments);
    if (claims.state_hash && currentStateHash !== claims.state_hash) {
      return err('This order changed since you opened the preview. Refresh and review again.', 409, {
        code: 'PREVIEW_TOKEN_STALE'
      });
    }

    const actor = resolveActor(request);
    const opId = createOperationId('shpact');
    const maskedTracking = validatedTracking ? maskTrackingNumber(validatedTracking) : 'masked';

    await writeSyncAuditSafe(env, {
      operation_id: opId,
      phase: 'intent',
      user_id: auth.userId,
      item_id: orderRow.item_id || null,
      actor,
      operation: SYNC_OPERATIONS.SHIPPING_TRACKING_UPLOADED,
      direction: 'outpost_to_ebay',
      route: '/api/ebay/operations/shipping/apply',
      preview_token: body.preview_token,
      idempotency_key: idempotencyKey,
      changes: [{
        field: 'tracking_upload',
        before: { status: orderRow.order_fulfillment_status },
        after: { ebay_order_id: orderRow.ebay_order_id, carrier_code: validatedCarrier, tracking_masked: maskedTracking }
      }],
      result: 'pending',
      reversible: false,
      notes: `Tracking upload intent for ${orderRow.ebay_order_id} (${validatedCarrier} ${maskedTracking}, correlation_id=${correlationId})`
    });

    if (typeof context?.applyAdapter !== 'function') {
      await writeSyncAuditSafe(env, {
        operation_id: opId,
        phase: 'outcome',
        user_id: auth.userId,
        item_id: orderRow.item_id || null,
        actor,
        operation: SYNC_OPERATIONS.SHIPPING_TRACKING_UPLOADED,
        direction: 'outpost_to_ebay',
        route: '/api/ebay/operations/shipping/apply',
        preview_token: body.preview_token,
        idempotency_key: idempotencyKey,
        changes: [],
        result: 'failed',
        reversible: false,
        notes: 'Live eBay shipping tracking upload adapter not enabled yet.'
      });
      logShippingEvent('warn', {
        correlation_id: correlationId,
        action: claims.action,
        carrier_code: validatedCarrier,
        outcome: 'disabled',
        duration_ms: Date.now() - startedMs
      });
      return err(SHIPPING_ADAPTER_PENDING_MSG, 503, { code: 'SHIPPING_ADAPTER_NOT_ENABLED' });
    }

    let adapterRes;
    try {
      adapterRes = await context.applyAdapter({
        env,
        userId: auth.userId,
        orderRow,
        claims,
        carrierCode: validatedCarrier,
        trackingNumber: validatedTracking,
        correlationId,
        signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(15000)
          : undefined
      });
    } catch (e) {
      const isTimeout = Boolean(e?.isTimeout || e?.name === 'TimeoutError' || e?.name === 'AbortError');
      await writeSyncAuditSafe(env, {
        operation_id: opId,
        phase: 'outcome',
        user_id: auth.userId,
        item_id: orderRow.item_id || null,
        actor,
        operation: SYNC_OPERATIONS.SHIPPING_TRACKING_UPLOADED,
        direction: 'outpost_to_ebay',
        route: '/api/ebay/operations/shipping/apply',
        preview_token: body.preview_token,
        idempotency_key: idempotencyKey,
        changes: [],
        result: 'failed',
        reversible: false,
        notes: isTimeout ? 'Upstream tracking upload timed out.' : 'Upstream tracking upload failed.'
      });
      logShippingEvent('warn', {
        correlation_id: correlationId,
        action: claims.action,
        carrier_code: validatedCarrier,
        outcome: isTimeout ? 'timeout' : 'error',
        duration_ms: Date.now() - startedMs
      });
      return err(
        isTimeout
          ? 'eBay took too long to respond. Refresh tracking before trying again.'
          : 'eBay could not save this tracking number right now. Nothing was changed.',
        isTimeout ? 504 : 502
      );
    }

    if (adapterRes && adapterRes.ok === false) {
      await writeSyncAuditSafe(env, {
        operation_id: opId,
        phase: 'outcome',
        user_id: auth.userId,
        item_id: orderRow.item_id || null,
        actor,
        operation: SYNC_OPERATIONS.SHIPPING_TRACKING_UPLOADED,
        direction: 'outpost_to_ebay',
        route: '/api/ebay/operations/shipping/apply',
        preview_token: body.preview_token,
        idempotency_key: idempotencyKey,
        changes: [],
        result: 'failed',
        reversible: false,
        notes: 'Upstream rejected tracking upload.'
      });
      logShippingEvent('warn', {
        correlation_id: correlationId,
        action: claims.action,
        carrier_code: validatedCarrier,
        outcome: 'error',
        ebay_http_status: adapterRes.http_status ?? 502,
        duration_ms: Date.now() - startedMs
      });
      return err('eBay could not save this tracking number right now. Nothing was changed.', 502);
    }

    // Zero silent ledger mutation: update ONLY ebay_order_fulfillments and ebay_orders.
    // Never modify auction_sales or auction_items.
    const fid = String(adapterRes?.fulfillment_id || `${orderRow.ebay_order_id}-f1`);
    const safeOid = String(orderRow.ebay_order_id).replace(/[^a-zA-Z0-9_-]/g, '');
    const safeFid = fid.replace(/[^a-zA-Z0-9_-]/g, '');
    const storedTracking = validatedTracking || adapterRes?.tracking_number || null;

    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO ebay_order_fulfillments (
          id, user_id, ebay_order_id, fulfillment_id,
          tracking_number, shipping_carrier_code, shipped_date,
          line_items_json, synced_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
        ON CONFLICT(user_id, ebay_order_id, fulfillment_id) DO UPDATE SET
          tracking_number       = excluded.tracking_number,
          shipping_carrier_code = excluded.shipping_carrier_code,
          shipped_date          = excluded.shipped_date,
          synced_at             = datetime('now'),
          updated_at            = datetime('now')
      `).bind(
        `ful_${safeOid}_${safeFid}`,
        auth.userId,
        orderRow.ebay_order_id,
        fid,
        storedTracking,
        validatedCarrier,
        claims.shipped_date || new Date().toISOString(),
        JSON.stringify(adapterRes?.line_items || [])
      ),
      env.DB.prepare(
        "UPDATE ebay_orders SET order_fulfillment_status = 'FULFILLED', tracking_synced_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND user_id = ?"
      ).bind(orderRow.id, auth.userId),
      buildAuditStatement(env.DB, {
        operation_id: opId,
        phase: 'outcome',
        user_id: auth.userId,
        item_id: orderRow.item_id || null,
        actor,
        operation: SYNC_OPERATIONS.SHIPPING_TRACKING_UPLOADED,
        direction: 'outpost_to_ebay',
        route: '/api/ebay/operations/shipping/apply',
        preview_token: body.preview_token,
        idempotency_key: idempotencyKey,
        changes: [{
          field: 'tracking_upload',
          before: { status: orderRow.order_fulfillment_status },
          after: { status: 'FULFILLED', carrier_code: validatedCarrier, tracking_masked: maskedTracking }
        }],
        result: 'applied',
        reversible: false,
        notes: `Tracking upload applied for ${orderRow.ebay_order_id} (${validatedCarrier} ${maskedTracking}, correlation_id=${correlationId})`
      })
    ]);

    const resultPayload = {
      applied: true,
      order_row_id: orderRow.id,
      ebay_order_id: orderRow.ebay_order_id,
      carrier_code: validatedCarrier,
      tracking_number_masked: maskedTracking,
      order_fulfillment_status: 'FULFILLED',
      local_ledger_policy: 'no_silent_ledger_mutation',
      message: 'Tracking saved and sent to eBay. Your local sales record was not changed.',
      correlation_id: correlationId
    };

    await writeShippingIdempotency(env, auth.userId, idempotencyKey, resultPayload);

    logShippingEvent('info', {
      correlation_id: correlationId,
      action: claims.action,
      carrier_code: validatedCarrier,
      outcome: 'applied',
      ebay_http_status: adapterRes?.http_status ?? 200,
      duration_ms: Date.now() - startedMs
    });

    return ok(resultPayload);
  });
}

function getPromotionCorrelationId(request) {
  const incoming = request?.headers?.get('x-correlation-id') || request?.headers?.get('cf-ray') || '';
  const clean = String(incoming).trim().slice(0, 64);
  if (clean) return clean;
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `prm-${Date.now()}`;
}

function resolvePromotionAuditOp(action) {
  if (action === 'enroll') return SYNC_OPERATIONS.PROMOTION_LISTING_ENROLLED;
  if (action === 'remove') return SYNC_OPERATIONS.PROMOTION_LISTING_REMOVED;
  return SYNC_OPERATIONS.PROMOTION_RATE_UPDATED;
}

async function loadPromotionItemsByIds(db, userId, itemIds) {
  const uniqueIds = Array.from(new Set(itemIds.map(id => String(id || '').trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return [];
  const wanted = new Set(uniqueIds);
  const res = await db.prepare(
    `SELECT id, sku, item_name, status, ebay_listing_id, current_list_price,
            true_total_cost, unit_price, floor_price, min_sell_price,
            platform_fee_pct, platform_flat_fee, buyer_shipping_cost,
            est_shipping_cost, ebay_promoted_rate, boost_pct
     FROM auction_items
     WHERE user_id = ?`
  ).bind(userId).all();
  return (res?.results || []).filter(it => wanted.has(String(it?.id || '')));
}

export async function onRequestPromotionsSync(context) {
  const { request, env } = context;
  const correlationId = getPromotionCorrelationId(request);
  const startedMs = Date.now();
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const scopes = await getStoredEbayScopes(env, auth.userId);
    const capabilities = evaluatePromotionCapabilities(scopes, env);
    if (!capabilities.promotions_read) {
      logPromotionEvent('info', {
        correlation_id: correlationId,
        action: 'sync',
        outcome: 'ungranted',
        item_count: 0,
        duration_ms: Date.now() - startedMs
      });
      return ok({
        synced: false,
        degraded: true,
        message: PROMOTIONS_PERMISSION_REQUIRED_MSG,
        capabilities,
        items: [],
        correlation_id: correlationId
      });
    }

    let body = {};
    try {
      const parsed = await request.json();
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed;
    } catch (_) {
      body = {};
    }

    let requestedIds = Array.isArray(body?.item_ids)
      ? Array.from(new Set(body.item_ids.map(id => String(id || '').trim()).filter(Boolean)))
      : [];

    if (requestedIds.length > MAX_PROMOTIONS_BATCH_ITEMS) {
      return err(`Select up to ${MAX_PROMOTIONS_BATCH_ITEMS} items at a time.`, 400, {
        code: 'BATCH_LIMIT_EXCEEDED'
      });
    }

    let items = [];
    if (requestedIds.length > 0) {
      items = await loadPromotionItemsByIds(env.DB, auth.userId, requestedIds);
    } else {
      const res = await env.DB.prepare(
        `SELECT id, sku, item_name, status, ebay_listing_id, current_list_price,
                ebay_promoted_rate, boost_pct
         FROM auction_items
         WHERE user_id = ?
           AND ebay_listing_id IS NOT NULL
           AND TRIM(ebay_listing_id) != ''
           AND status NOT IN ('Sold', 'Returned', 'Returned / Refunded')
         ORDER BY updated_at DESC
         LIMIT ?`
      ).bind(auth.userId, MAX_PROMOTIONS_BATCH_ITEMS).all();
      items = res?.results || [];
    }

    const eligible = items.filter(
      it => it?.ebay_listing_id && !LOCKED_PROMOTION_STATUSES.has(String(it.status || '').trim())
    );

    if (eligible.length === 0) {
      return ok({
        synced: true,
        degraded: false,
        updated_count: 0,
        capabilities,
        items: [],
        message: 'No active eBay listings to refresh.',
        correlation_id: correlationId
      });
    }

    let accessToken;
    try {
      accessToken = await getEbayUserToken(env, auth.userId);
    } catch (e) {
      if (e?.statusCode === 503) return err(e.message, 503);
      return err('Reconnect your eBay account in Settings before checking ad rates.', 401);
    }

    const campaignCache = new Map();
    const updates = [];
    const results = [];

    for (const item of eligible) {
      const found = await discoverPromotedRateViaMarketing(
        env,
        accessToken,
        item.ebay_listing_id,
        campaignCache,
        { scopes }
      );
      const foundRate = found?.rate != null && Number.isFinite(Number(found.rate))
        ? Number(found.rate)
        : null;
      if (foundRate !== null) {
        const boost = Math.round((foundRate / 100) * 10000) / 10000;
        updates.push(
          env.DB.prepare(
            "UPDATE auction_items SET ebay_promoted_rate = ?, boost_pct = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?"
          ).bind(foundRate, boost, item.id, auth.userId)
        );
      }
      results.push({
        item_id: item.id,
        ebay_listing_id: item.ebay_listing_id,
        previous_rate_pct: item.ebay_promoted_rate != null ? Number(item.ebay_promoted_rate) : 0,
        live_rate_pct: foundRate,
        source: found?.source || null
      });
    }

    if (updates.length > 0) {
      await env.DB.batch(updates);
    }

    const actor = resolveActor(request);
    const opId = createOperationId('prmsyn');
    await writeSyncAuditSafe(env, {
      operation_id: opId,
      phase: 'single',
      user_id: auth.userId,
      item_id: eligible.length === 1 ? eligible[0].id : null,
      actor,
      operation: SYNC_OPERATIONS.PROMOTION_CAMPAIGN_SYNCED,
      direction: 'ebay_to_outpost',
      route: '/api/ebay/operations/promotions/sync',
      changes: [{
        field: 'ebay_promoted_rate',
        before: { checked_count: eligible.length },
        after: { updated_count: updates.length }
      }],
      result: 'applied',
      reversible: false,
      notes: `Refreshed ad rates for ${eligible.length} item(s), updated ${updates.length} (correlation_id=${correlationId})`
    });

    logPromotionEvent('info', {
      correlation_id: correlationId,
      action: 'sync',
      outcome: 'applied',
      item_count: eligible.length,
      duration_ms: Date.now() - startedMs
    });

    return ok({
      synced: true,
      degraded: false,
      checked_count: eligible.length,
      updated_count: updates.length,
      capabilities,
      items: results,
      message: updates.length > 0
        ? `Checked ${eligible.length} listing(s) and updated ${updates.length} ad rate(s).`
        : `Checked ${eligible.length} listing(s). No promoted ad rates were changed.`,
      correlation_id: correlationId
    });
  });
}

export async function onRequestPromotionsPreview(context) {
  const { request, env } = context;
  const correlationId = getPromotionCorrelationId(request);
  const startedMs = Date.now();
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    let body = null;
    try {
      body = await request.json();
    } catch (_) {
      return err('Invalid JSON request body.', 400);
    }

    const rawIds = Array.isArray(body?.item_ids) ? body.item_ids : [];
    const itemIds = Array.from(new Set(rawIds.map(id => String(id || '').trim()).filter(Boolean)));
    if (itemIds.length === 0) {
      return err('Select at least one item to preview.', 400, { code: 'ITEMS_REQUIRED' });
    }
    if (itemIds.length > MAX_PROMOTIONS_BATCH_ITEMS) {
      return err(`Select up to ${MAX_PROMOTIONS_BATCH_ITEMS} items at a time.`, 400, {
        code: 'BATCH_LIMIT_EXCEEDED'
      });
    }

    const rateCheck = validatePromotionActionAndRate(body?.action || 'set_rate', body?.proposed_rate_pct);
    if (!rateCheck.ok) {
      return err(rateCheck.error, 400, { code: rateCheck.code });
    }

    const items = await loadPromotionItemsByIds(env.DB, auth.userId, itemIds);
    if (items.length === 0) {
      return err('No matching items found.', 404);
    }

    for (const item of items) {
      if (LOCKED_PROMOTION_STATUSES.has(String(item.status || '').trim())) {
        return err('Sold or returned items are locked and cannot change ad rates.', 409, {
          code: 'ITEM_LOCKED'
        });
      }
      if (!item.ebay_listing_id || String(item.ebay_listing_id).trim() === '') {
        return err('Link this item to an active eBay listing before previewing ad rate changes.', 409, {
          code: 'LISTING_NOT_LINKED'
        });
      }
    }

    const scopes = await getStoredEbayScopes(env, auth.userId);
    const capabilities = evaluatePromotionCapabilities(scopes, env);
    const previews = items.map(it => buildPromotionItemPreview(it, rateCheck.proposed_rate_pct));
    const totalCurrentSpend = round2(previews.reduce((sum, p) => sum + p.current_ad_spend_usd, 0));
    const totalProjectedSpend = round2(previews.reduce((sum, p) => sum + p.projected_ad_spend_usd, 0));
    const totalSpendDelta = round2(totalProjectedSpend - totalCurrentSpend);
    const belowFloorCount = previews.filter(p => p.below_floor).length;
    const anyBelowFloor = belowFloorCount > 0;
    const campaignId = body?.campaign_id ? String(body.campaign_id).trim().slice(0, 64) : null;

    const itemIdsHash = await hashPromotionItemIds(items.map(it => it.id));
    const stateHash = await hashPromotionItemsState(items);

    let signed;
    try {
      signed = await createPromotionPreviewToken(env, {
        userId: auth.userId,
        action: rateCheck.action,
        campaignId,
        proposedRatePct: rateCheck.proposed_rate_pct,
        itemIdsHash,
        projectedAdSpendUsd: totalProjectedSpend,
        belowFloor: anyBelowFloor,
        stateHash
      });
    } catch (e) {
      return err(e?.message || 'Unable to generate preview token.', 500);
    }

    logPromotionEvent('info', {
      correlation_id: correlationId,
      action: rateCheck.action,
      outcome: 'previewed',
      below_floor: anyBelowFloor,
      item_count: previews.length,
      duration_ms: Date.now() - startedMs
    });

    return ok({
      requires_confirmation: true,
      preview_token: signed.token,
      expires_at: signed.expires_at,
      action: rateCheck.action,
      campaign_id: campaignId,
      proposed_rate_pct: rateCheck.proposed_rate_pct,
      soft_warning: rateCheck.soft_warning,
      capabilities,
      degraded: !capabilities.promotions_write,
      degraded_message: capabilities.promotions_write ? null : PROMOTIONS_PERMISSION_REQUIRED_MSG,
      summary: {
        item_count: previews.length,
        total_current_ad_spend_usd: totalCurrentSpend,
        total_projected_ad_spend_usd: totalProjectedSpend,
        total_ad_spend_delta_usd: totalSpendDelta,
        below_floor_count: belowFloorCount,
        below_floor: anyBelowFloor
      },
      items: previews,
      correlation_id: correlationId
    });
  });
}

export async function onRequestPromotionsApply(context) {
  const { request, env } = context;
  const correlationId = getPromotionCorrelationId(request);
  const startedMs = Date.now();
  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    // 1. Kill switch
    if (!isPromotionsActionsEnabled(env)) {
      logPromotionEvent('warn', {
        correlation_id: correlationId,
        action: 'apply',
        outcome: 'disabled',
        duration_ms: Date.now() - startedMs
      });
      return err(PROMOTIONS_ACTIONS_DISABLED_MSG, 503, { code: 'PROMOTIONS_ACTIONS_DISABLED' });
    }

    // 2. Token-exact sell.marketing scope check
    const scopes = await getStoredEbayScopes(env, auth.userId);
    if (!hasSellMarketingWriteScope(scopes)) {
      logPromotionEvent('info', {
        correlation_id: correlationId,
        action: 'apply',
        outcome: 'ungranted',
        duration_ms: Date.now() - startedMs
      });
      return err(PROMOTIONS_PERMISSION_REQUIRED_MSG, 403, { code: 'PROMOTIONS_SCOPE_REQUIRED' });
    }

    let body = null;
    try {
      body = await request.json();
    } catch (_) {
      return err('Invalid JSON request body.', 400);
    }

    // 3. Explicit confirmation
    if (body?.confirmed !== true) {
      return err('Explicit confirmation is required before updating ad rates.', 400, {
        code: 'CONFIRMATION_REQUIRED'
      });
    }

    // 4. Idempotency key
    const idempotencyKey = typeof body?.idempotency_key === 'string' ? body.idempotency_key.trim() : '';
    if (!idempotencyKey || idempotencyKey.length > 128) {
      return err('A valid idempotency_key is required.', 400, {
        code: 'IDEMPOTENCY_KEY_REQUIRED'
      });
    }

    // 5. 5-min user-bound HMAC preview token
    const tokenCheck = await verifyPromotionPreviewToken(env, body?.preview_token, { userId: auth.userId });
    if (!tokenCheck.ok) {
      const statusCode = tokenCheck.code === 'PREVIEW_TOKEN_EXPIRED'
        ? 409
        : (tokenCheck.code === 'SERVER_CONFIG_ERROR' ? 500 : 400);
      return err(tokenCheck.error, statusCode, { code: tokenCheck.code });
    }

    const { claims } = tokenCheck;

    // 6. KV idempotency replay (0 outbound calls)
    const cached = await readPromotionIdempotency(env, auth.userId, idempotencyKey);
    if (cached) {
      logPromotionEvent('info', {
        correlation_id: correlationId,
        action: claims.action,
        outcome: 'idempotent_replay',
        below_floor: Boolean(claims.below_floor),
        duration_ms: Date.now() - startedMs
      });
      return ok({ ...cached, idempotent_replay: true });
    }

    // 7. Re-read D1 items & check lock / state drift
    const rawIds = Array.isArray(body?.item_ids) ? body.item_ids : [];
    const itemIds = Array.from(new Set(rawIds.map(id => String(id || '').trim()).filter(Boolean)));
    if (itemIds.length === 0) {
      return err('Provide the item_ids from the preview before confirming.', 400, { code: 'ITEMS_REQUIRED' });
    }
    const suppliedHash = await hashPromotionItemIds(itemIds);
    if (suppliedHash !== claims.item_ids_hash) {
      return err('Selected items changed after preview. Preview again before confirming.', 400, {
        code: 'PREVIEW_TOKEN_MISMATCH'
      });
    }

    const items = await loadPromotionItemsByIds(env.DB, auth.userId, itemIds);
    if (items.length !== itemIds.length) {
      return err('One or more items were not found. Preview again before confirming.', 404);
    }

    for (const item of items) {
      if (LOCKED_PROMOTION_STATUSES.has(String(item.status || '').trim())) {
        return err('Sold or returned items are locked and cannot change ad rates.', 409, {
          code: 'ITEM_LOCKED'
        });
      }
    }

    const currentStateHash = await hashPromotionItemsState(items);
    if (claims.state_hash && currentStateHash !== claims.state_hash) {
      return err('One or more items changed since your preview. Preview again before confirming.', 409, {
        code: 'PREVIEW_TOKEN_STALE'
      });
    }

    const actor = resolveActor(request);
    const opId = createOperationId('prmact');
    const auditOp = resolvePromotionAuditOp(claims.action);

    // 8. Write sync_audit intent row before any outbound call
    await writeSyncAuditSafe(env, {
      operation_id: opId,
      phase: 'intent',
      user_id: auth.userId,
      item_id: items.length === 1 ? items[0].id : null,
      actor,
      operation: auditOp,
      direction: 'outpost_to_ebay',
      route: '/api/ebay/operations/promotions/apply',
      preview_token: body.preview_token,
      idempotency_key: idempotencyKey,
      changes: [{
        field: 'ebay_promoted_rate',
        before: { item_count: items.length },
        after: { action: claims.action, proposed_rate_pct: claims.proposed_rate_pct, below_floor: Boolean(claims.below_floor) }
      }],
      result: 'pending',
      reversible: false,
      notes: `Promoted Listings intent (${claims.action} to ${claims.proposed_rate_pct}%, items=${items.length}, correlation_id=${correlationId})`
    });

    // 9. Fail-closed guard when live adapter is explicitly disabled
    const hasCustomAdapter = typeof context?.applyAdapter === 'function';
    if (!hasCustomAdapter && !isPromotionsLiveAdapterReady(env)) {
      await writeSyncAuditSafe(env, {
        operation_id: opId,
        phase: 'outcome',
        user_id: auth.userId,
        item_id: items.length === 1 ? items[0].id : null,
        actor,
        operation: auditOp,
        direction: 'outpost_to_ebay',
        route: '/api/ebay/operations/promotions/apply',
        preview_token: body.preview_token,
        idempotency_key: idempotencyKey,
        changes: [],
        result: 'failed',
        reversible: false,
        notes: 'Live eBay ad rate update adapter not enabled yet.'
      });
      logPromotionEvent('warn', {
        correlation_id: correlationId,
        action: claims.action,
        outcome: 'disabled',
        below_floor: Boolean(claims.below_floor),
        item_count: items.length,
        duration_ms: Date.now() - startedMs
      });
      return err(PROMOTIONS_ADAPTER_PENDING_MSG, 503, { code: 'PROMOTIONS_ADAPTER_NOT_ENABLED' });
    }

    // 10. Tranche 2.4B eBay Marketing REST v1 adapter execution (with optional test override)
    let adapterRes;
    try {
      if (hasCustomAdapter) {
        adapterRes = await context.applyAdapter({
          env,
          userId: auth.userId,
          items,
          claims,
          correlationId,
          signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(15000)
            : undefined
        });
      } else {
        let accessToken;
        try {
          accessToken = typeof context?.getAccessToken === 'function'
            ? await context.getAccessToken(env, auth.userId)
            : await getEbayUserToken(env, auth.userId);
        } catch (tokErr) {
          const tokStatus = tokErr?.statusCode === 503 ? 503 : 401;
          await writeSyncAuditSafe(env, {
            operation_id: opId,
            phase: 'outcome',
            user_id: auth.userId,
            item_id: items.length === 1 ? items[0].id : null,
            actor,
            operation: auditOp,
            direction: 'outpost_to_ebay',
            route: '/api/ebay/operations/promotions/apply',
            preview_token: body.preview_token,
            idempotency_key: idempotencyKey,
            changes: [],
            result: 'failed',
            reversible: false,
            notes: tokStatus === 503 ? 'eBay token service unavailable.' : 'eBay reconnect required before updating ad rates.'
          });
          logPromotionEvent('warn', {
            correlation_id: correlationId,
            action: claims.action,
            outcome: 'error',
            below_floor: Boolean(claims.below_floor),
            item_count: items.length,
            ebay_http_status: tokStatus,
            duration_ms: Date.now() - startedMs
          });
          return err(
            tokStatus === 503
              ? tokErr.message
              : 'Reconnect your eBay account in Settings before updating ad rates.',
            tokStatus
          );
        }

        adapterRes = await executeEbayPromotionWriteAdapter({
          mktBase: getEbayApiBase(env),
          accessToken,
          items,
          claims,
          fetchFn: context?.fetchFn || fetch,
          timeoutMs: 15000
        });
      }
    } catch (e) {
      const isTimeout = Boolean(e?.isTimeout || e?.name === 'TimeoutError' || e?.name === 'AbortError');
      await writeSyncAuditSafe(env, {
        operation_id: opId,
        phase: 'outcome',
        user_id: auth.userId,
        item_id: items.length === 1 ? items[0].id : null,
        actor,
        operation: auditOp,
        direction: 'outpost_to_ebay',
        route: '/api/ebay/operations/promotions/apply',
        preview_token: body.preview_token,
        idempotency_key: idempotencyKey,
        changes: [],
        result: 'failed',
        reversible: false,
        notes: isTimeout ? 'Upstream ad rate update timed out.' : 'Upstream ad rate update failed.'
      });
      logPromotionEvent('warn', {
        correlation_id: correlationId,
        action: claims.action,
        outcome: isTimeout ? 'timeout' : 'error',
        below_floor: Boolean(claims.below_floor),
        item_count: items.length,
        duration_ms: Date.now() - startedMs
      });
      return err(
        isTimeout
          ? 'eBay took too long to respond. Refresh ad rates before trying again.'
          : 'eBay could not update ad rates right now. Nothing was changed.',
        isTimeout ? 504 : 502
      );
    }

    if (adapterRes && adapterRes.ok === false) {
      await writeSyncAuditSafe(env, {
        operation_id: opId,
        phase: 'outcome',
        user_id: auth.userId,
        item_id: items.length === 1 ? items[0].id : null,
        actor,
        operation: auditOp,
        direction: 'outpost_to_ebay',
        route: '/api/ebay/operations/promotions/apply',
        preview_token: body.preview_token,
        idempotency_key: idempotencyKey,
        changes: [],
        result: 'failed',
        reversible: false,
        notes: 'Upstream rejected ad rate update.'
      });
      logPromotionEvent('warn', {
        correlation_id: correlationId,
        action: claims.action,
        outcome: 'error',
        below_floor: Boolean(claims.below_floor),
        item_count: items.length,
        ebay_http_status: adapterRes.http_status ?? 502,
        duration_ms: Date.now() - startedMs
      });
      return err('eBay could not update ad rates right now. Nothing was changed.', 502);
    }

    // Never mutate auction_sales.promoted_listing_fee on pre-sale ad rate changes.
    const nextRate = Number(claims.proposed_rate_pct || 0);
    const nextBoost = nextRate > 0 ? Math.round((nextRate / 100) * 10000) / 10000 : 0;
    const stmts = items.map(it =>
      env.DB.prepare(
        "UPDATE auction_items SET ebay_promoted_rate = ?, boost_pct = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?"
      ).bind(nextRate, nextBoost, it.id, auth.userId)
    );
    stmts.push(
      buildAuditStatement(env.DB, {
        operation_id: opId,
        phase: 'outcome',
        user_id: auth.userId,
        item_id: items.length === 1 ? items[0].id : null,
        actor,
        operation: auditOp,
        direction: 'outpost_to_ebay',
        route: '/api/ebay/operations/promotions/apply',
        preview_token: body.preview_token,
        idempotency_key: idempotencyKey,
        changes: [{
          field: 'ebay_promoted_rate',
          before: { item_count: items.length },
          after: { action: claims.action, proposed_rate_pct: nextRate, below_floor: Boolean(claims.below_floor) }
        }],
        result: 'applied',
        reversible: false,
        notes: `Updated ad rate to ${nextRate}% for ${items.length} item(s) (correlation_id=${correlationId})`
      })
    );
    await env.DB.batch(stmts);

    const resultPayload = {
      applied: true,
      action: claims.action,
      proposed_rate_pct: nextRate,
      item_count: items.length,
      local_ledger_policy: 'no_sales_fee_mutation',
      message: `Updated ad rate to ${nextRate.toFixed(1)}% for ${items.length} listing(s). Realized sale fees were not changed.`,
      correlation_id: correlationId
    };

    await writePromotionIdempotency(env, auth.userId, idempotencyKey, resultPayload);

    logPromotionEvent('info', {
      correlation_id: correlationId,
      action: claims.action,
      outcome: 'applied',
      below_floor: Boolean(claims.below_floor),
      item_count: items.length,
      ebay_http_status: adapterRes?.http_status ?? 200,
      duration_ms: Date.now() - startedMs
    });

    return ok(resultPayload);
  });
}
