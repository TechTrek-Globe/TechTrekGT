/**
 * functions/api/ebay/operations.js - Recommendation #3 (Phase 3A) Worker Route Handlers.
 *
 * 12 session-authenticated routes (cookie SSO + X-Muse-Api-Key):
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
 */

import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { resolveActor, createOperationId, buildAuditStatement, writeSyncAuditSafe } from '../../utils/syncAudit.js';
import { SYNC_OPERATIONS } from '../../utils/syncModel.js';
import { getStoredEbayScopes, hasSellOfferScope } from '../../utils/ebayScopes.js';
import { getEbayUserToken } from '../../utils/ebayAuth.js';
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
  evaluateOfferCapabilities,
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
  pullEbayOperations,
  backfillHistoricalOrders,
  getOldestCachedOrderDate,
  getOperationsSummary,
  listOperationsOrders,
  listOperationsCases,
  getOperationsPayoutsAndFees,
  previewFeeReconciliation,
  applyFeeReconciliation,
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
    const summary = await getOperationsSummary(env.DB, auth.userId);
    return ok(summary);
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

    let backfillRan = false;
    let backfilledCount = 0;
    let backfillError = null;

    if (forceBackfill || hasValidFrom) {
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
    return ok(data);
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
    const capabilities = evaluateOfferCapabilities(scopes, env);
    return ok({
      ...data,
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
    const capabilities = evaluateOfferCapabilities(scopes, env);
    const localData = await listOffers(env.DB, auth.userId, { status: 'all' });

    if (!capabilities.offers) {
      logOfferEvent('info', {
        correlation_id: correlationId,
        action: 'sync',
        outcome: 'ungranted',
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
        correlation_id: correlationId
      });
    }

    if (typeof context?.syncAdapter === 'function') {
      try {
        const adapterRes = await context.syncAdapter({ env, userId: auth.userId, correlationId });
        const refreshed = await listOffers(env.DB, auth.userId, { status: 'all' });
        logOfferEvent('info', {
          correlation_id: correlationId,
          action: 'sync',
          outcome: 'ok',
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
          correlation_id: correlationId
        });
      } catch (e) {
        const isTimeout = Boolean(e?.isTimeout || e?.name === 'TimeoutError' || e?.name === 'AbortError');
        logOfferEvent('warn', {
          correlation_id: correlationId,
          action: 'sync',
          outcome: isTimeout ? 'timeout' : 'error',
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

    logOfferEvent('info', {
      correlation_id: correlationId,
      action: 'sync',
      outcome: 'ok',
      duration_ms: Date.now() - startedMs,
      offer_count: localData.total
    });
    return ok({
      synced: false,
      available: true,
      probe_pending: true,
      reason: 'live_probe_pending',
      message: 'Live eBay offer sync will turn on once the store offer connection check is completed. Showing your saved offers.',
      capabilities,
      offers: localData.offers,
      total: localData.total,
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

    if (action === 'send_watcher_offer') {
      logOfferEvent('info', {
        correlation_id: correlationId,
        action,
        outcome: 'disabled',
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
    if (claims.action === 'send_watcher_offer') {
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
        notes: 'Live eBay offer adapter not enabled yet.'
      });
      logOfferEvent('warn', {
        correlation_id: correlationId,
        action: claims.action,
        outcome: 'disabled',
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
