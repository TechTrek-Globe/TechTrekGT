import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { getEbayUserToken, fetchEbayActiveSellerListings } from './tokenHelper.js';
import { getCachedEbayListings, setCachedEbayListings } from './listingsCache.js';
import { FUZZY_MATCH_THRESHOLD, HIGH_CONFIDENCE_THRESHOLD } from '../../utils/constants.js';
import { SYNC_OPERATIONS } from '../../utils/syncModel.js';
import { resolveActor, createOperationId, writeSyncAuditSafe } from '../../utils/syncAudit.js';

/**
 * GET /api/ebay/find-listings
 *
 * Fetches active eBay seller listings from the eBay Sell Inventory API,
 * then fuzzy-matches them against internal auction_items in D1.
 *
 * Returns a list of { ebay_listing, matched_item, confidence } for user review.
 * Implements a 15-minute cache (MED-15) backed by D1 `ebay_listings_cache`.
 */

export function fuzzyScore(ebayTitle, itemName, athletePerson) {
  if (!ebayTitle) return 0;
  const normalize = (s) => (s || '').toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
  const titleTokens = normalize(ebayTitle).split(/\s+/).filter(t => t.length > 2);
  const haystack = normalize(`${itemName} ${athletePerson}`);

  if (titleTokens.length === 0) return 0;
  const matches = titleTokens.filter(t => haystack.includes(t)).length;
  return matches / titleTokens.length;
}

export async function onRequestGet(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const url = new URL(request.url);
    const force = url.searchParams.get('force') === 'true' || url.searchParams.get('refresh') === 'true';

    let ebayListings = [];
    let fromCache = false;
    let fetchedAt = null;

    try {
      if (!force) {
        const cached = await getCachedEbayListings(env.DB, payload.userId, 15);
        if (cached) {
          ebayListings = cached.listings;
          fromCache = true;
          fetchedAt = cached.fetched_at;
        }
      }

      if (!fromCache) {
        const accessToken = await getEbayUserToken(env, payload.userId);
        ebayListings = await fetchEbayActiveSellerListings(env, accessToken);

        await setCachedEbayListings(env.DB, payload.userId, ebayListings);
        await writeSyncAuditSafe(env, {
          operation_id: createOperationId('cache'),
          phase: 'single',
          user_id: payload.userId,
          actor: resolveActor(request),
          operation: SYNC_OPERATIONS.PULL_EBAY_LISTINGS_CACHE,
          direction: 'ebay_to_outpost',
          route: 'GET /api/ebay/find-listings',
          changes: [{ field: 'ebay_active_listings_count', before: null, after: ebayListings.length }],
          result: 'applied',
          reversible: false,
          irreversible_reason: 'Cache refresh; does not modify inventory items or sales.'
        });
        fetchedAt = new Date().toISOString();
      }

    } catch (e) {
      console.error('[find-listings] eBay listings fetch failed:', e);
      if (e?.statusCode === 503) return err(e.message, 503);
      const msg = e.message || '';
      if (msg.includes('not connected') || msg.includes('expired')) {
        return err('eBay account not connected or session expired. Please connect your eBay account.', 401);
      }
      if (msg.includes('EBAY_CLIENT_ID') || msg.includes('Cannot refresh token')) {
        return err('Server misconfiguration: eBay client credentials missing or invalid.', 500);
      }
      return err('Failed to fetch active eBay listings. Please try again.', 502);
    }

    const rows = await env.DB.prepare(`
      SELECT id, item_name, athlete_person, authenticator, cert_number, category, ebay_listing_id
      FROM auction_items
      WHERE user_id = ?
        AND status IN ('Listed', 'Available')
        AND (ebay_listing_id IS NULL OR ebay_listing_id = '')
      ORDER BY created_at DESC
      LIMIT 500
    `).bind(payload.userId).all();

    const internalItems = rows.results || [];

    if (ebayListings.length === 0) {
      return ok({
        matches: [],
        ebay_listing_count: 0,
        internal_item_count: internalItems.length,
        match_count: 0
      });
    }

    const matches = [];
    for (const listing of ebayListings) {
      const candidates = internalItems.map(item => ({
        item,
        score: fuzzyScore(listing.title, item.item_name, item.athlete_person)
      })).filter(c => c.score >= FUZZY_MATCH_THRESHOLD);

      if (candidates.length === 0) continue;

      candidates.sort((a, b) => b.score - a.score);
      const best = candidates[0];

      matches.push({
        ebay_listing: {
          listing_id: listing.listing_id,
          title: listing.title,
          price: listing.price,
          condition: listing.condition,
          status: listing.status,
          listing_url: listing.listing_url,
          sku: listing.sku
        },
        matched_item: {
          id: best.item.id,
          item_name: best.item.item_name,
          athlete_person: best.item.athlete_person,
          authenticator: best.item.authenticator,
          cert_number: best.item.cert_number,
          category: best.item.category
        },
        confidence: parseFloat(best.score.toFixed(2)),
        high_confidence: best.score >= HIGH_CONFIDENCE_THRESHOLD,
        alternatives: candidates.slice(1, 3).map(c => ({
          id: c.item.id,
          item_name: c.item.item_name,
          athlete_person: c.item.athlete_person,
          confidence: parseFloat(c.score.toFixed(2)),
          high_confidence: c.score >= HIGH_CONFIDENCE_THRESHOLD
        }))
      });
    }

    matches.sort((a, b) => b.confidence - a.confidence);

    const matchedItemIds = new Set(matches.map(m => m.matched_item.id));
    const matchedListingIds = new Set(matches.map(m => m.ebay_listing.listing_id || m.ebay_listing.sku));

    const unmatchedItems = internalItems.filter(item => !matchedItemIds.has(item.id));
    const unmatchedEbayListings = ebayListings.filter(l => !matchedListingIds.has(l.listing_id || l.sku));

    return ok({
      matches,
      ebay_listings: ebayListings,
      unmatched_items: unmatchedItems,
      unmatched_ebay_listings: unmatchedEbayListings,
      all_internal_items: internalItems,
      ebay_listing_count: ebayListings.length,
      internal_item_count: internalItems.length,
      match_count: matches.length,
      cached: fromCache,
      fetched_at: fetchedAt
    });
  });
}
