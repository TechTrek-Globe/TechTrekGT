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
 */

import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { resolveActor } from '../../utils/syncAudit.js';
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
    return ok(data);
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
    return ok(data);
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
