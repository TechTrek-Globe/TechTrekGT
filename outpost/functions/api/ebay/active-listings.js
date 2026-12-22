import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { getEbayUserToken, fetchEbayActiveSellerListings } from './tokenHelper.js';
import { getCachedEbayListings, setCachedEbayListings } from './listingsCache.js';
import { SYNC_OPERATIONS } from '../../utils/syncModel.js';
import { resolveActor, createOperationId, writeSyncAuditSafe } from '../../utils/syncAudit.js';

/**
 * GET /api/ebay/active-listings
 *
 * Fast on-demand fetch of active eBay seller listings from the eBay Sell Inventory API
 * (paginated inventory items plus per-SKU offer lookups).
 * Used by interactive listing selectors (e.g. EbayListingIdModal, ListingMatchReviewModal, EditItemModal).
 *
 * Implements a 15-minute cache (MED-15) backed by D1 `ebay_listings_cache` to eliminate
 * redundant multi-call upstream eBay fetches.
 */
export async function onRequestGet(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const url = new URL(request.url);
    const force = url.searchParams.get('force') === 'true' || url.searchParams.get('refresh') === 'true';

    try {
      if (!force) {
        const cached = await getCachedEbayListings(env.DB, payload.userId, 15);
        if (cached) {
          return ok({
            listings: cached.listings,
            total: cached.listings.length,
            cached: true,
            fetched_at: cached.fetched_at
          });
        }
      }

      const accessToken = await getEbayUserToken(env, payload.userId);
      const listings = await fetchEbayActiveSellerListings(env, accessToken);

      await setCachedEbayListings(env.DB, payload.userId, listings);
      await writeSyncAuditSafe(env, {
        operation_id: createOperationId('cache'),
        phase: 'single',
        user_id: payload.userId,
        actor: resolveActor(request),
        operation: SYNC_OPERATIONS.PULL_EBAY_LISTINGS_CACHE,
        direction: 'ebay_to_outpost',
        route: 'GET /api/ebay/active-listings',
        changes: [{ field: 'ebay_active_listings_count', before: null, after: listings.length }],
        result: 'applied',
        reversible: false,
        irreversible_reason: 'Cache refresh; does not modify inventory items or sales.'
      });

      return ok({
        listings,
        total: listings.length,
        cached: false,
        fetched_at: new Date().toISOString()
      });
    } catch (e) {
      console.error('[active-listings] Failed to fetch active eBay listings:', e);
      if (e?.statusCode === 503) {
        return err(e.message, 503);
      }
      const msg = e.message || '';
      if (msg.includes('not connected') || msg.includes('expired')) {
        return err('eBay account not connected or session expired. Please connect your eBay account.', 401);
      }
      return err('Failed to fetch active eBay listings. Please try again.', 500);
    }
  });
}

