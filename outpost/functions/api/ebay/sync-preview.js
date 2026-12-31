import { requireAuth, withAuth, ok, err, isValidPrefixedId } from '../../utils/guard.js';
import { getEbayUserToken, fetchBrowseLiveDescription } from './tokenHelper.js';
import { hasStoredEbayWriteScope } from '../../utils/ebayScopes.js';
import { canonicalizeSelectedFields } from '../../utils/syncModel.js';
import { resolveActor } from '../../utils/syncAudit.js';
import {
  fetchLiveEbayState,
  buildPullPreview,
  buildPushPreview,
  extractPushPatchFromBody
} from '../../utils/syncPreview.js';

/**
 * POST /api/ebay/sync-preview
 *
 * Unified read-only diff preview service used by UI and Muse API for Pull from eBay
 * and Push to eBay. Writes nothing to eBay or D1.
 *
 * Body:
 *   - item_id (string, required)
 *   - direction ('pull' | 'push', required)
 *   - selected_fields (string[], optional)
 *   - patch / title / description / description_replace / aspects / current_list_price / quantity / image_urls (optional, for push)
 */
export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const correlation_id = crypto.randomUUID();
    const startedAt = Date.now();
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const actor = resolveActor(request);

    const parsedBody = await request.json().catch(() => ({}));
    const body = parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody) ? parsedBody : {};

    const itemId = typeof body.item_id === 'string' ? body.item_id.trim() : '';
    const direction = typeof body.direction === 'string' ? body.direction.trim().toLowerCase() : '';
    const logPreview = (outcome, extra = {}) => {
      console.log(JSON.stringify({
        scope: 'ebay_sync',
        correlation_id,
        route: '/api/ebay/sync-preview',
        direction: direction || null,
        actor,
        item_id: itemId || null,
        selected_fields: extra.selected_fields || [],
        outcome,
        duration_ms: Date.now() - startedAt
      }));
    };
    if (!itemId) return err('item_id is required', 400);
    if (direction !== 'pull' && direction !== 'push') {
      return err('direction must be "pull" or "push"', 400);
    }
    if (!isValidPrefixedId(itemId, 'item')) return err('Item not found', 404);

    const item = await env.DB.prepare(
      'SELECT * FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(itemId, payload.userId).first();
    if (!item) return err('Item not found', 404);

    const selectedFields = canonicalizeSelectedFields(body.selected_fields);

    let accessToken;
    try {
      accessToken = await getEbayUserToken(env, payload.userId);
    } catch (e) {
      if (e?.statusCode === 503) return err(e.message, 503);
      return err('eBay authentication failed. Please reconnect your eBay account.', 401);
    }

    if (direction === 'push' && !(await hasStoredEbayWriteScope(env, payload.userId))) {
      return ok({
        success: false,
        error: 'eBay write permission required. Please reconnect eBay in Settings > Integrations.',
        code: 'EBAY_WRITE_SCOPE_REQUIRED'
      }, 403);
    }

    let liveState;
    try {
      liveState = await fetchLiveEbayState(env, accessToken, item);
    } catch (e) {
      const status = e?.isTimeout || e?.statusCode === 504 ? 504 : (e?.statusCode === 429 ? 429 : 502);
      return ok({
        success: false,
        error: e?.message || 'Failed to read live eBay listing state.',
        code: 'EBAY_API_ERROR',
        ebay_http_status: e?.statusCode || null,
        ebay_errors: Array.isArray(e?.ebayErrors) ? e.ebayErrors : []
      }, status);
    }

    if (!liveState.liveInventory && !liveState.liveOffer) {
      return ok({
        success: false,
        error: `No live Sell Inventory item or offer found for item ${item.sku || item.id} (listing ${item.ebay_listing_id || 'unlinked'}).`,
        code: 'EBAY_INVENTORY_ITEM_NOT_FOUND'
      }, 409);
    }

    if (direction === 'pull') {
      const preview = await buildPullPreview({
        env,
        userId: payload.userId,
        actor,
        item,
        liveInventory: liveState.liveInventory,
        liveOffer: liveState.liveOffer,
        selectedFields
      });
      logPreview('ok', { selected_fields: selectedFields || preview.selected_fields_default || [] });
      return ok({ ...preview, correlation_id });
    }

    // Push preview
    const parsedPatch = extractPushPatchFromBody(body);
    if (!parsedPatch.ok) return err(parsedPatch.error, 400);
    const patch = parsedPatch.patch;

    const sellOfferDescMissing = !(typeof liveState.liveOffer?.listingDescription === 'string' && liveState.liveOffer.listingDescription.trim());
    const sellInvDescMissing = !(typeof liveState.liveInventory?.product?.description === 'string' && liveState.liveInventory.product.description.trim());
    let browseLiveDesc = null;
    if (direction === 'push' && sellOfferDescMissing && sellInvDescMissing && item.ebay_listing_id) {
      const browseRes = await fetchBrowseLiveDescription(env, item.ebay_listing_id, { correlationId: correlation_id });
      browseLiveDesc = browseRes?.description || null;
    }

    const preview = await buildPushPreview({
      env,
      userId: payload.userId,
      actor,
      item,
      liveInventory: liveState.liveInventory,
      liveOffer: liveState.liveOffer,
      patch,
      selectedFields,
      includeStoredAspectsWhenOmitted: true,
      browseLiveDescription: browseLiveDesc,
      confirmDescriptionReplacement: Boolean(body.confirm_description_replacement || patch.confirm_description_replacement)
    });
    logPreview('ok', { selected_fields: selectedFields || preview.selected_fields_default || [] });
    return ok({ ...preview, correlation_id });
  });
}
