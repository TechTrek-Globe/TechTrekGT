import { requireAuth, withAuth, ok, err, isValidPrefixedId } from '../../utils/guard.js';
import { getEbayUserToken } from './tokenHelper.js';
import { hasStoredEbayWriteScope } from '../../utils/ebayScopes.js';
import { resolveActor } from '../../utils/syncAudit.js';
import {
  fetchLiveEbayState,
  buildPullPreview,
  buildPushPreview,
  normalizeRequestedAspects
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
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const actor = resolveActor(request);

    const parsedBody = await request.json().catch(() => ({}));
    const body = parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody) ? parsedBody : {};

    const itemId = typeof body.item_id === 'string' ? body.item_id.trim() : '';
    const direction = typeof body.direction === 'string' ? body.direction.trim().toLowerCase() : '';
    if (!itemId) return err('item_id is required', 400);
    if (direction !== 'pull' && direction !== 'push') {
      return err('direction must be "pull" or "push"', 400);
    }
    if (!isValidPrefixedId(itemId, 'item')) return err('Item not found', 404);

    const item = await env.DB.prepare(
      'SELECT * FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(itemId, payload.userId).first();
    if (!item) return err('Item not found', 404);

    const selectedFields = Array.isArray(body.selected_fields)
      ? body.selected_fields.map(f => String(f || '').trim()).filter(Boolean)
      : null;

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
      return ok(preview);
    }

    // Push preview
    if (body.description !== undefined && body.description_replace !== undefined) {
      return err('Provide either description or description_replace, not both.', 400);
    }
    const patchSource = body.patch && typeof body.patch === 'object' && !Array.isArray(body.patch)
      ? body.patch
      : body;
    const patch = {};
    if (patchSource.title !== undefined) {
      const t = String(patchSource.title || '').trim();
      if (!t || t.length > 80) return err('title must be 1-80 characters', 400);
      patch.title = t;
    }
    if (patchSource.description !== undefined) {
      if (typeof patchSource.description !== 'string') return err('description must be a string', 400);
      patch.description = patchSource.description;
    }
    if (patchSource.description_replace !== undefined) {
      if (!Array.isArray(patchSource.description_replace)) {
        return err('description_replace must be an array of { find, replace } pairs', 400);
      }
      for (let i = 0; i < patchSource.description_replace.length; i++) {
        const pair = patchSource.description_replace[i];
        if (!pair || typeof pair !== 'object' || typeof pair.find !== 'string' || !pair.find || typeof pair.replace !== 'string') {
          return err(`description_replace[${i}] must have a non-empty string find and a string replace`, 400);
        }
      }
      patch.description_replace = patchSource.description_replace.map(p => ({ find: p.find, replace: p.replace }));
    }
    if (patchSource.aspects !== undefined) {
      const norm = normalizeRequestedAspects(patchSource.aspects);
      if (!norm) return err('aspects must be an object of aspect name to string or string[] values', 400);
      patch.aspects = norm;
    }
    if (patchSource.current_list_price !== undefined || patchSource.price !== undefined) {
      const pVal = Number(patchSource.current_list_price !== undefined ? patchSource.current_list_price : patchSource.price);
      if (!Number.isFinite(pVal) || pVal <= 0) return err('price must be greater than 0', 400);
      patch.current_list_price = pVal;
    }
    if (patchSource.quantity !== undefined) {
      const qVal = Number(patchSource.quantity);
      if (!Number.isInteger(qVal) || qVal < 0) return err('quantity must be a non-negative integer', 400);
      patch.quantity = qVal;
    }
    if (patchSource.image_urls !== undefined) {
      if (!Array.isArray(patchSource.image_urls)) return err('image_urls must be an array of URLs', 400);
      patch.image_urls = patchSource.image_urls;
    }

    const preview = await buildPushPreview({
      env,
      userId: payload.userId,
      actor,
      item,
      liveInventory: liveState.liveInventory,
      liveOffer: liveState.liveOffer,
      patch,
      selectedFields
    });
    return ok(preview);
  });
}
