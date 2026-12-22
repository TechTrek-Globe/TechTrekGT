import { requireAuth, withAuth, ok, err } from '../../../utils/guard.js';
import { SYNC_OPERATIONS } from '../../../utils/syncModel.js';
import { resolveActor, createOperationId, writeSyncAuditSafe } from '../../../utils/syncAudit.js';

const ALLOWED_PLATFORMS = new Set([
  'eBay',
  'Facebook',
  'Mercari',
  'Whatnot',
  'Reverb',
  'OfferUp',
  'COMC',
  'MySlabs',
  'Poshmark',
  'Depop'
]);

const ALLOWED_STATUSES = new Set(['Draft', 'Listed', 'Ended', 'Needs Delist', 'Sold']);

function getItemIdFromPath(url) {
  const parts = url.pathname.split('/').filter(Boolean);
  const idx = parts.indexOf('items');
  if (idx !== -1 && parts[idx + 1]) return parts[idx + 1];
  return null;
}

async function syncOtherPlatformJson(env, itemId, userId) {
  const rowsRes = await env.DB.prepare(
    'SELECT platform_name, external_listing_id, listing_url, status, synced_at FROM auction_item_platform_listings WHERE item_id = ? AND user_id = ? ORDER BY synced_at DESC'
  ).bind(itemId, userId).all();
  const rows = rowsRes?.results || [];
  await env.DB.prepare(
    `UPDATE auction_items SET other_platform_listing_ids = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?`
  ).bind(JSON.stringify(rows), itemId, userId).run().catch(() => {});
  return rows;
}

/**
 * GET /api/items/:id/platform-listings
 * Lists all cross-platform listing rows for a given item.
 */
export async function onRequestGet(context) {
  const { request, env, params } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const itemId = params?.id || getItemIdFromPath(new URL(request.url));
    if (!itemId) return err('Item ID required', 400);

    const item = await env.DB.prepare(
      'SELECT id FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(itemId, userId).first();
    if (!item) return err('Item not found', 404);

    const res = await env.DB.prepare(
      'SELECT * FROM auction_item_platform_listings WHERE item_id = ? AND user_id = ? ORDER BY synced_at DESC'
    ).bind(itemId, userId).all();

    return ok({ listings: res?.results || [] });
  });
}

/**
 * POST /api/items/:id/platform-listings
 * PUT /api/items/:id/platform-listings
 * Upserts a cross-platform listing for an item (keyed by item_id, platform_name).
 */
export async function onRequestPost(context) {
  const { request, env, params } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const itemId = params?.id || getItemIdFromPath(new URL(request.url));
    if (!itemId) return err('Item ID required', 400);

    const item = await env.DB.prepare(
      'SELECT id, sku, item_name, ebay_listing_id, ebay_offer_id, ebay_inventory_sku FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(itemId, userId).first();
    if (!item) return err('Item not found', 404);

    const body = await request.json().catch(() => ({}));
    const platformName = String(body.platform_name || '').trim();
    if (!ALLOWED_PLATFORMS.has(platformName)) {
      return err(`platform_name must be one of: ${Array.from(ALLOWED_PLATFORMS).join(', ')}`, 400);
    }

    const rawExternalId = String(body.external_listing_id || '').trim();
    const externalId = rawExternalId || `manual-${platformName.toLowerCase()}-${itemId.slice(-8)}`;

    const listingUrl = body.listing_url ? String(body.listing_url).trim().slice(0, 500) : null;
    if (listingUrl && !/^https?:\/\//i.test(listingUrl)) {
      return err('listing_url must start with http:// or https://', 400);
    }

    const status = String(body.status || 'Listed').trim();
    if (!ALLOWED_STATUSES.has(status)) {
      return err(`status must be one of: ${Array.from(ALLOWED_STATUSES).join(', ')}`, 400);
    }

    const prevRow = await env.DB.prepare(
      'SELECT external_listing_id, listing_url, status FROM auction_item_platform_listings WHERE item_id = ? AND user_id = ? AND platform_name = ?'
    ).bind(itemId, userId, platformName).first().catch(() => null);

    await env.DB.prepare(`
      INSERT INTO auction_item_platform_listings (item_id, user_id, platform_name, external_listing_id, listing_url, status, synced_at)
      VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(item_id, platform_name) DO UPDATE SET
        external_listing_id = excluded.external_listing_id,
        listing_url = excluded.listing_url,
        status = excluded.status,
        synced_at = datetime('now')
    `).bind(itemId, userId, platformName, externalId.slice(0, 120), listingUrl, status).run();

    const listings = await syncOtherPlatformJson(env, itemId, userId);
    const opId = createOperationId('plat');
    await writeSyncAuditSafe(env, {
      operation_id: opId,
      phase: 'single',
      user_id: userId,
      item,
      actor: resolveActor(request),
      operation: SYNC_OPERATIONS.PLATFORM_LISTING_CHANGE,
      direction: 'local_only',
      route: '/api/items/:id/platform-listings',
      changes: [{
        field: `platform_listing.${platformName}`,
        before: prevRow || null,
        after: { external_listing_id: externalId.slice(0, 120), listing_url: listingUrl, status }
      }],
      result: 'applied',
      reversible: false,
      irreversible_reason: 'Cross-channel status records are edited directly per platform.'
    });
    return ok({ listings, operation_id: opId });
  });
}

export const onRequestPut = onRequestPost;

/**
 * DELETE /api/items/:id/platform-listings?platform_name=...
 * Removes a cross-platform listing entry.
 */
export async function onRequestDelete(context) {
  const { request, env, params } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const url = new URL(request.url);
    const itemId = params?.id || getItemIdFromPath(url);
    if (!itemId) return err('Item ID required', 400);

    const body = await request.json().catch(() => ({}));
    const platformName = String(url.searchParams.get('platform_name') || body.platform_name || '').trim();
    if (!platformName) return err('platform_name is required', 400);

    const prevRow = await env.DB.prepare(
      'SELECT external_listing_id, listing_url, status FROM auction_item_platform_listings WHERE item_id = ? AND user_id = ? AND platform_name = ?'
    ).bind(itemId, userId, platformName).first().catch(() => null);
    const itemMeta = await env.DB.prepare(
      'SELECT id, sku, item_name, ebay_listing_id, ebay_offer_id, ebay_inventory_sku FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(itemId, userId).first().catch(() => null);

    await env.DB.prepare(
      'DELETE FROM auction_item_platform_listings WHERE item_id = ? AND user_id = ? AND platform_name = ?'
    ).bind(itemId, userId, platformName).run();

    const listings = await syncOtherPlatformJson(env, itemId, userId);
    const opId = createOperationId('plat');
    if (prevRow && itemMeta) {
      await writeSyncAuditSafe(env, {
        operation_id: opId,
        phase: 'single',
        user_id: userId,
        item: itemMeta,
        actor: resolveActor(request),
        operation: SYNC_OPERATIONS.PLATFORM_LISTING_CHANGE,
        direction: 'local_only',
        route: 'DELETE /api/items/:id/platform-listings',
        changes: [{ field: `platform_listing.${platformName}`, before: prevRow, after: null }],
        result: 'applied',
        reversible: false,
        irreversible_reason: 'Deleted cross-channel listing link.'
      });
    }
    return ok({ listings, operation_id: opId });
  });
}
