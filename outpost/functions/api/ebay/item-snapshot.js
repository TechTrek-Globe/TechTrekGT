import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { fetchEbayItemSnapshot } from './tokenHelper.js';

/**
 * GET /api/ebay/item-snapshot?listing_id=...
 *
 * Pulls live or ended eBay listing snapshot metadata (title, price, condition,
 * categoryId, localizedAspects, images, shipping) via Browse API. When Browse returns
 * 404/400/403 the snapshot falls back to the Sell Inventory API (using the local SKU)
 * and only then to Trading GetItem while the temporary read fallback flag is enabled.
 *
 * Does NOT mutate last_ebay_sync_at.
 */
export async function onRequestGet(context) {
  const { request, env } = context;

  return withAuth(async () => {
    const auth = await requireAuth(request, env);
    const url = new URL(request.url);
    const listingId = (
      url.searchParams.get('listing_id') ||
      url.searchParams.get('itemId') ||
      url.searchParams.get('id') ||
      ''
    ).trim();

    if (!listingId) {
      return err('listing_id query parameter is required.', 400);
    }

    try {
      const snapshot = await fetchEbayItemSnapshot(env, {
        listingId,
        userId: auth.userId
      });
      return ok(snapshot);
    } catch (e) {
      const status = e?.isTimeout ? 504 : (e?.statusCode || 502);
      return err(e?.message || 'Failed to fetch eBay item snapshot.', status);
    }
  });
}
