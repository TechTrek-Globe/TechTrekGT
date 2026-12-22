import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { getEbayUserToken, fetchSingleEbayListing, normalizeHttps } from '../ebay/tokenHelper.js';
import { SYNC_OPERATIONS } from '../../utils/syncModel.js';
import { resolveActor, createOperationId, buildAuditStatement } from '../../utils/syncAudit.js';

/**
 * Resolves an image URL from local DB or external eBay/Amazon lookup.
 * Shared by GET (strictly read-only, zero DB writes) and POST (explicit Pull item image).
 */
async function resolveImagePreview({ request, env, userId, itemId, listingId, asin, persist = false, actor = 'jon_ui' }) {
  let item = null;
  let attrs = {};

  if (itemId) {
    item = await env.DB.prepare(
      `SELECT id, item_name, sku, ebay_listing_id, ebay_offer_id, ebay_inventory_sku, notes, attributes, image_url, asin FROM auction_items WHERE id = ? AND user_id = ?`
    ).bind(itemId, userId).first();

    if (item) {
      if (!listingId && item.ebay_listing_id) listingId = item.ebay_listing_id;
      if (item.asin && !asin) asin = item.asin;

      if (item.image_url) {
        const normDirect = normalizeHttps(item.image_url);
        if (normDirect) return { success: true, imageUrl: normDirect, source: normDirect.includes('ebayimg') ? 'eBay' : 'Amazon', persisted: false };
      }

      if (item.attributes) {
        try {
          const parsed = typeof item.attributes === 'string' ? JSON.parse(item.attributes) : item.attributes;
          attrs = (parsed && typeof parsed === 'object') ? parsed : {};
        } catch (_) {
          attrs = {};
        }
      }

      if (!asin && attrs.asin) asin = attrs.asin;

      if (attrs.ebay_image_url) {
        const normEbay = normalizeHttps(attrs.ebay_image_url);
        if (normEbay) return { success: true, imageUrl: normEbay, source: 'eBay', persisted: false };
      }

      if (attrs.image_url) {
        const normAmz = normalizeHttps(attrs.image_url);
        if (normAmz) return { success: true, imageUrl: normAmz, source: 'Amazon', persisted: false };
      }

      const resolvedImageUrls = Array.isArray(attrs.image_urls)
        ? attrs.image_urls
        : (typeof attrs.image_urls === 'string' ? (() => { try { return JSON.parse(attrs.image_urls); } catch (_) { return []; } })() : []);
      if (resolvedImageUrls.length > 0 && resolvedImageUrls[0]) {
        const normArr = normalizeHttps(resolvedImageUrls[0]);
        if (normArr) return { success: true, imageUrl: normArr, source: 'Amazon', persisted: false };
      }

      if (item.notes) {
        const m = String(item.notes).match(/Image:\s*(https?:\/\/[^\s\n\r|]+)/i) ||
                  String(item.notes).match(/(https?:\/\/(?:m\.media-amazon\.com|i\.ebayimg\.com)[^\s\n\r|]+)/i);
        if (m && m[1]) {
          const normNotes = normalizeHttps(m[1]);
          if (normNotes) return { success: true, imageUrl: normNotes, source: m[1].includes('ebayimg') ? 'eBay' : 'Amazon', persisted: false };
        }
      }
    }
  }

  let resolvedUrl = null;
  let source = null;

  // Try pulling live from eBay if listingId is present
  if (listingId && /^\d+$/.test(String(listingId).trim())) {
    try {
      const accessToken = await getEbayUserToken(env, userId);
      if (accessToken) {
        const singleDetail = await fetchSingleEbayListing(env, accessToken, listingId);
        const normSingle = normalizeHttps(singleDetail?.image_url);
        if (normSingle) {
          resolvedUrl = normSingle;
          source = 'eBay';
        }
      }
    } catch (ebayErr) {
      console.warn(`[image-preview] eBay image fetch failed for #${listingId}:`, ebayErr);
    }
  }

  // Try pulling live from Amazon Gateway if ASIN is present and eBay returned nothing
  if (!resolvedUrl && asin && /^B[0-9A-Z]{9}$/i.test(String(asin).trim())) {
    const cleanAsin = String(asin).trim().toUpperCase();
    try {
      const reqUrl = new URL(request.url);
      const gatewayBase = reqUrl.hostname === 'localhost' || reqUrl.hostname === '127.0.0.1'
        ? `${reqUrl.protocol}//${reqUrl.hostname}:8787`
        : 'https://techtrekgt.com';

      const gwRes = await fetch(`${gatewayBase}/api/amazon/fetch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Cookie': request.headers.get('Cookie') || ''
        },
        body: JSON.stringify({ input: cleanAsin }),
        signal: AbortSignal.timeout(15000)
      });

      if (gwRes.ok) {
        const gwData = await gwRes.json().catch(() => ({}));
        const rawImg = gwData.image || (Array.isArray(gwData.images) && gwData.images[0]) || gwData.image_url || null;
        const img = normalizeHttps(rawImg);
        if (img) {
          resolvedUrl = img;
          source = 'Amazon';
        }
      }
    } catch (amzErr) {
      console.warn(`[image-preview] Amazon fetch failed for ASIN ${cleanAsin}:`, amzErr);
    }
  }

  if (!resolvedUrl) {
    return { success: false, imageUrl: null, persisted: false };
  }

  // Strictly read-only on GET: only persist to D1 on explicit POST!
  if (persist && item) {
    const nextAttrs = { ...attrs };
    if (source === 'eBay') nextAttrs.ebay_image_url = resolvedUrl;
    else nextAttrs.image_url = resolvedUrl;

    const operationId = createOperationId('img');
    const stmts = [
      env.DB.prepare(
        `UPDATE auction_items SET image_url = COALESCE(image_url, ?), attributes = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?`
      ).bind(resolvedUrl, JSON.stringify(nextAttrs), item.id, userId),
      env.DB.prepare(
        `INSERT INTO auction_item_images (item_id, user_id, sort_order, image_url, is_primary)
         VALUES (?, ?, 0, ?, 1)
         ON CONFLICT(item_id, sort_order) DO UPDATE SET image_url = excluded.image_url, is_primary = 1`
      ).bind(item.id, userId, resolvedUrl),
      buildAuditStatement(env.DB, {
        operation_id: operationId,
        phase: 'single',
        user_id: userId,
        item,
        actor,
        operation: SYNC_OPERATIONS.PULL_ITEM_IMAGE,
        direction: 'ebay_to_outpost',
        route: 'POST /api/items/image-preview',
        changes: [{ field: 'image_urls', before: item.image_url || null, after: resolvedUrl }],
        result: 'applied',
        reversible: true
      })
    ];
    if (typeof env.DB.batch === 'function') {
      await env.DB.batch(stmts);
    } else {
      for (const s of stmts) await s.run();
    }
    return { success: true, imageUrl: resolvedUrl, source, persisted: true, operation_id: operationId };
  }

  return { success: true, imageUrl: resolvedUrl, source, persisted: false };
}

/**
 * GET /api/items/image-preview
 * Strictly read-only image preview resolver. Never writes to auction_items or auction_item_images.
 */
export async function onRequestGet(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const url = new URL(request.url);
    const result = await resolveImagePreview({
      request,
      env,
      userId: payload.userId,
      itemId: url.searchParams.get('id') || url.searchParams.get('itemId') || '',
      listingId: url.searchParams.get('ebay_listing_id') || url.searchParams.get('listingId') || '',
      asin: url.searchParams.get('asin') || '',
      persist: false
    });
    return ok(result);
  });
}

/**
 * POST /api/items/image-preview
 * Explicit Pull item image: fetches and persists the image URL with an append-only sync_audit record.
 */
export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const actor = resolveActor(request);
    const body = await request.json().catch(() => ({}));

    const result = await resolveImagePreview({
      request,
      env,
      userId: payload.userId,
      itemId: String(body.id || body.item_id || '').trim(),
      listingId: String(body.ebay_listing_id || body.listing_id || '').trim(),
      asin: String(body.asin || '').trim(),
      persist: true,
      actor
    });
    return ok(result);
  });
}
