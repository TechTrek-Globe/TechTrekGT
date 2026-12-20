import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { getEbayUserToken, getInventoryOffersBySku, bulkMigrateListings, EBAY_BULK_MIGRATE_MAX_IDS } from './tokenHelper.js';
import { hasStoredEbayWriteScope } from '../../utils/ebayScopes.js';
import { recordSyncRun } from '../../utils/syncLogger.js';

/**
 * POST /api/ebay/migrate-listings
 *
 * Idempotent legacy listing migration job for eBay Sell Inventory API Phase 2C.
 * Selects listed items that still have no Sell Inventory offer recorded, then calls
 * POST /sell/inventory/v1/bulk_migrate_listing in chunks of at most 5 listing IDs and
 * persists ebay_offer_id, ebay_inventory_sku, and ebay_offer_synced_at.
 *
 * Body (JSON):
 *   dry_run?: boolean - classify candidates without mutating eBay
 *   item_ids?: string[] - optional subset of auction_items.id values
 *   item_id?: string - optional single auction_items.id value
 *   listing_ids?: string[] - optional subset of auction_items.ebay_listing_id values
 *   listing_id?: string - optional single ebay_listing_id value (for one-off diagnosis)
 *   limit?: number - optional cap on candidates processed per run (default 50, capped at 200)
 *
 * Before any bulk_migrate_listing call, live mode checks candidate SKUs (auction_items.sku,
 * then ebay_active_listings.sku) via getInventoryOffersBySku and adopts an existing matching
 * offer immediately without calling eBay. HTTP 409/400 listings still resolve an existing
 * Inventory offer by candidate SKU (inventoryItems or errors[].parameters SKUs) and persist
 * ebay_offer_id, ebay_inventory_sku, and ebay_offer_synced_at instead of failing the batch.
 * Offer state is checkpointed to D1 as each adoption or 5-listing migration chunk completes.
 *
 * bulk_migrate_listing accepts only listingId (no sku field). Legacy listings with no eBay
 * Custom Label are rejected with errorId 25002 ("The listing SKU cannot be null or empty"):
 * dry_run reports them through missing_ebay_sku, and live mode returns an actionable message
 * asking the seller to add a Custom Label SKU in eBay Seller Hub before migrating.
 *
 * Never rewrites auction_items.sku and never touches last_ebay_sync_at
 * (sync history is logged with sync_type = 'ebay_migration').
 */

const MAX_ITEM_IDS = 200;
const MAX_DETAIL_ROWS = 100;
const DEFAULT_BATCH_LIMIT = 50;

const CANDIDATE_SELECT = `SELECT id, item_name, sku, ebay_listing_id, ebay_offer_id, ebay_inventory_sku, bundle_parent_id, date_acquired
  FROM auction_items
  WHERE user_id = ? AND status = 'Listed' AND ebay_listing_id IS NOT NULL AND ebay_listing_id != ''
    AND (ebay_offer_id IS NULL OR ebay_offer_id = '')
    AND (bundle_parent_id IS NULL OR bundle_parent_id = '')`;

const OFFER_PERSIST_SQL = `UPDATE auction_items SET
    ebay_offer_id = ?,
    ebay_inventory_sku = COALESCE(?, ebay_inventory_sku),
    ebay_offer_synced_at = datetime('now'),
    updated_at = datetime('now')
  WHERE id = ? AND user_id = ? AND (ebay_offer_id IS NULL OR ebay_offer_id = '')`;

const EBAY_MISSING_SKU_ERROR_ID = 25002;

/** True when an eBay error is errorId 25002 for a null or empty listing SKU. */
function isMissingSkuEbayError(errorItem) {
  const code = errorItem?.errorId ?? errorItem?.code ?? null;
  if (code === null || code === undefined || Number(code) !== EBAY_MISSING_SKU_ERROR_ID) return false;
  const text = `${errorItem?.message || ''} ${errorItem?.longMessage || ''}`;
  return /null\s+or\s+empty/i.test(text) || /sku[^.]{0,40}\b(null|empty|missing)\b/i.test(text);
}

function entryHasMissingSkuError(entry) {
  const errors = Array.isArray(entry?.errors) ? entry.errors : [];
  if (errors.some(isMissingSkuEbayError)) return true;
  const topLevelErrors = Array.isArray(entry?.topLevelErrors) ? entry.topLevelErrors : [];
  return topLevelErrors.some(isMissingSkuEbayError);
}

const TRANSIENT_MIGRATE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);

/** True when a bulk_migrate_listing call aborted on a timeout or returned a transient error. */
function isTimeoutOrTransientEntry(entry) {
  const code = Number(entry?.statusCode);
  if (Number.isFinite(code) && TRANSIENT_MIGRATE_STATUS_CODES.has(code)) return true;
  return /timed out|timeout/i.test(String(entry?.message || ''));
}

/**
 * Cached eBay Custom Label for a listing (ebay_active_listings.sku).
 * Returns null when the listing has no cache row (unknown), '' when cached with a null/empty SKU.
 */
async function getCachedEbayListingSku(env, userId, listingId) {
  try {
    const activeRow = await env.DB.prepare(
      `SELECT sku FROM ebay_active_listings WHERE ebay_listing_id = ? AND user_id = ? LIMIT 1`
    ).bind(listingId, userId).first();
    if (!activeRow) return null;
    return String(activeRow.sku || '').trim();
  } catch (_) {
    return null;
  }
}

async function findOfferIdForListing(env, accessToken, listingId, sku) {
  const cleanSku = String(sku || '').trim();
  if (!cleanSku) return null;
  try {
    const offers = await getInventoryOffersBySku(env, accessToken, cleanSku);
    const match = offers.find(o => String(o?.listing?.listingId || o?.listingId || '').trim() === String(listingId));
    return match?.offerId ? String(match.offerId) : null;
  } catch (_) {
    return null;
  }
}

/**
 * Finds an existing Inventory offer for a listing across ordered candidate SKUs.
 * getInventoryOffersBySku always passes ?sku= and matching is on offer.listing.listingId.
 */
async function findExistingOfferForListing(env, accessToken, listingId, candidateSkus) {
  for (const candidateSku of candidateSkus) {
    let offers = [];
    try {
      offers = await getInventoryOffersBySku(env, accessToken, candidateSku);
    } catch (_) {
      offers = [];
    }
    const offer = offers.find(o => String(o?.listing?.listingId || '') === String(listingId)) || null;
    if (offer?.offerId) {
      return {
        offer,
        offerId: String(offer.offerId),
        matchedSku: String(offer.sku || candidateSku).trim()
      };
    }
  }
  return null;
}

function toEbayErrorDetails(errors) {
  return (Array.isArray(errors) ? errors : []).map(e => ({
    errorId: e?.errorId ?? e?.code ?? null,
    message: e?.message ?? null,
    longMessage: e?.longMessage ?? null,
    parameters: Array.isArray(e?.parameters) ? e.parameters : []
  }));
}

function formatEbayErrorParameters(errorItem) {
  const params = Array.isArray(errorItem?.parameters) ? errorItem.parameters : [];
  return params.map(p => {
    if (!p || typeof p !== 'object') return '';
    const name = String(p.name ?? '').trim();
    const value = String(p.value ?? '').trim();
    if (!name && !value) return '';
    return name ? `${name}=${value}` : value;
  }).filter(Boolean);
}

function describeEbayErrors(entry) {
  const errors = Array.isArray(entry?.errors) ? entry.errors : [];
  const parts = errors.map(e => {
    const code = e?.errorId ?? e?.code ?? null;
    const msg = e?.longMessage || e?.message || '';
    const params = formatEbayErrorParameters(e);
    const paramText = params.length > 0 ? ` [${params.join(', ')}]` : '';
    if (code !== null && code !== undefined && msg) return `${code}: ${msg}${paramText}`;
    if (msg) return `${msg}${paramText}`;
    return code !== null && code !== undefined ? String(code) : '';
  }).filter(Boolean);
  if (parts.length > 0) return parts.join('; ');
  return entry?.message || '';
}

/**
 * Ordered candidate SKUs for a 409 listing: SKUs in the 409 entry's inventoryItems or
 * errors[].parameters, then auction_items.sku, then the ebay_active_listings cache SKU.
 */
async function collectConflictCandidateSkus(env, userId, entry, row, listingId) {
  const skus = [];
  const push = (val) => {
    const s = String(val ?? '').trim();
    if (s && !skus.includes(s)) skus.push(s);
  };

  const inventoryItems = Array.isArray(entry?.inventoryItems) ? entry.inventoryItems : [];
  for (const item of inventoryItems) {
    if (typeof item === 'string') {
      push(item);
      continue;
    }
    push(item?.sku);
    push(item?.inventoryItem?.sku);
  }

  const errors = Array.isArray(entry?.errors) ? entry.errors : [];
  for (const errorItem of errors) {
    const params = Array.isArray(errorItem?.parameters) ? errorItem.parameters : [];
    for (const param of params) {
      if (param && typeof param.name === 'string' && /sku/i.test(param.name)) push(param.value);
    }
  }

  push(row.sku);

  try {
    const activeRow = await env.DB.prepare(
      `SELECT sku FROM ebay_active_listings WHERE ebay_listing_id = ? AND user_id = ? AND sku IS NOT NULL AND sku != '' LIMIT 1`
    ).bind(listingId, userId).first();
    push(activeRow?.sku);
  } catch (_) {}

  return skus;
}

export async function onRequestPost(context) {
  const { request, env } = context;

  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    const userId = payload.userId;
    if (!env.DB) return err('Database not available', 500);

    const body = await request.json().catch(() => ({}));
    const dryRun = body.dry_run === true;
    const requestedIds = Array.from(new Set([
      ...(Array.isArray(body.item_ids) ? body.item_ids : []),
      ...(body.item_id ? [body.item_id] : [])
    ].map(id => String(id || '').trim()).filter(Boolean))).slice(0, MAX_ITEM_IDS);
    const requestedListingIds = Array.from(new Set([
      ...(Array.isArray(body.listing_ids) ? body.listing_ids : []),
      ...(body.listing_id ? [body.listing_id] : [])
    ].map(id => String(id || '').trim()).filter(Boolean))).slice(0, MAX_ITEM_IDS);

    let accessToken;
    try {
      accessToken = await getEbayUserToken(env, userId);
    } catch (tokenErr) {
      const status = tokenErr.statusCode || 400;
      return err(tokenErr.message || 'eBay account is not connected. Please connect eBay in Settings > Integrations.', status);
    }

    // Phase 2B preflight: migration writes require the sell.inventory write scope
    if (!(await hasStoredEbayWriteScope(env, userId))) {
      return ok({
        success: false,
        error: 'eBay write permission required. Please reconnect eBay in Settings > Integrations.',
        code: 'EBAY_WRITE_SCOPE_REQUIRED'
      }, 403);
    }

    const startedAt = new Date().toISOString();

    let sql = CANDIDATE_SELECT;
    const params = [userId];
    if (requestedIds.length > 0) {
      sql += ` AND id IN (${requestedIds.map(() => '?').join(',')})`;
      params.push(...requestedIds);
    }
    if (requestedListingIds.length > 0) {
      sql += ` AND ebay_listing_id IN (${requestedListingIds.map(() => '?').join(',')})`;
      params.push(...requestedListingIds);
    }
    sql += ' ORDER BY created_at ASC';

    const parsedLimit = Number.parseInt(body.limit, 10);
    const batchLimit = Number.isFinite(parsedLimit) && parsedLimit > 0
      ? Math.min(parsedLimit, MAX_ITEM_IDS)
      : DEFAULT_BATCH_LIMIT;

    const rowsResult = await env.DB.prepare(sql).bind(...params).all();
    const candidates = (rowsResult?.results || []).slice(0, batchLimit);

    if (candidates.length === 0) {
      await recordSyncRun(env, userId, {
        syncType: 'ebay_migration',
        status: 'success',
        itemsTotal: 0,
        itemsSynced: 0,
        itemsFailed: 0,
        details: { dry_run: dryRun, results: [] },
        startedAt
      });
      return ok({
        success: true,
        dry_run: dryRun,
        total: 0,
        migrated: 0,
        already_migrated: 0,
        failed: 0,
        missing_ebay_sku_count: 0,
        results: [],
        message: 'No legacy listings are pending migration'
      });
    }

    // Dry run: classify each candidate using read-only offer lookups (no eBay mutation)
    if (dryRun) {
      const results = [];
      for (const row of candidates) {
        const sku = String(row.ebay_inventory_sku || row.sku || '').trim();
        const cachedEbaySku = await getCachedEbayListingSku(env, userId, row.ebay_listing_id);
        // Dry run flags listings cached with a null/empty eBay SKU or missing from the cache entirely
        const missingEbaySku = cachedEbaySku === null || cachedEbaySku === '';
        if (sku) {
          const existingOfferId = await findOfferIdForListing(env, accessToken, row.ebay_listing_id, sku);
          if (existingOfferId) {
            results.push({
              item_id: row.id,
              listing_id: row.ebay_listing_id,
              sku,
              status: 'already_migrated',
              offer_id: existingOfferId,
              missing_ebay_sku: missingEbaySku
            });
            continue;
          }
        }
        results.push({
          item_id: row.id,
          listing_id: row.ebay_listing_id,
          sku: sku || null,
          status: 'migratable',
          note: sku ? null : 'eBay assigns the inventory SKU when the legacy listing has no custom label',
          missing_ebay_sku: missingEbaySku
        });
      }

      const alreadyMigrated = results.filter(r => r.status === 'already_migrated').length;
      const missingEbaySkuCount = results.filter(r => r.missing_ebay_sku === true).length;
      await recordSyncRun(env, userId, {
        syncType: 'ebay_migration',
        status: 'success',
        itemsTotal: candidates.length,
        itemsSynced: alreadyMigrated,
        itemsFailed: 0,
        details: { dry_run: true, results: results.slice(0, MAX_DETAIL_ROWS) },
        startedAt
      });

      return ok({
        success: true,
        dry_run: true,
        total: candidates.length,
        migratable: results.length - alreadyMigrated,
        already_migrated: alreadyMigrated,
        failed: 0,
        missing_ebay_sku_count: missingEbaySkuCount,
        results
      });
    }

    // Live mode: adopt existing offers proactively, then migrate in 5-listing chunks
    const byListingId = new Map();
    for (const row of candidates) {
      const listingId = String(row.ebay_listing_id || '').trim();
      if (listingId && !byListingId.has(listingId)) byListingId.set(listingId, row);
    }

    const results = [];
    let migrated = 0;
    let alreadyMigrated = 0;
    let failed = 0;
    const pendingListingIds = [];

    // Proactive idempotent adoption: check auction_items.sku then ebay_active_listings.sku
    for (const [listingId, row] of byListingId.entries()) {
      const proactiveSkus = await collectConflictCandidateSkus(env, userId, null, row, listingId);
      const existing = await findExistingOfferForListing(env, accessToken, listingId, proactiveSkus);
      if (existing?.offerId) {
        await env.DB.batch([
          env.DB.prepare(OFFER_PERSIST_SQL).bind(existing.offerId, existing.matchedSku || null, row.id, userId)
        ]);
        alreadyMigrated++;
        results.push({
          item_id: row.id,
          listing_id: listingId,
          sku: existing.matchedSku || null,
          status: 'ALREADY_MIGRATED',
          offer_id: existing.offerId,
          message: 'Existing Inventory offer adopted before migration'
        });
        continue;
      }
      pendingListingIds.push(listingId);
    }

    const processChunkEntries = async (entries) => {
      const statements = [];
      for (const entry of entries) {
        const listingId = String(entry.listingId || '').trim();
        const row = byListingId.get(listingId);
        if (!row) continue;

        const entryStatus = String(entry.status || '').toUpperCase();
        const entryStatusCode = Number(entry.statusCode);
        const ebayErrorDetails = toEbayErrorDetails(entry.errors);
        const isConflict = entryStatusCode === 409 || entryStatus === 'ALREADY_MIGRATED' || entryStatus === 'CONFLICT';

        // 409 / ALREADY_MIGRATED: link the existing Inventory offer by candidate SKU
        if (isConflict) {
          const candidateSkus = await collectConflictCandidateSkus(env, userId, entry, row, listingId);
          const matched = await findExistingOfferForListing(env, accessToken, listingId, candidateSkus);
          if (matched?.offerId) {
            statements.push(
              env.DB.prepare(OFFER_PERSIST_SQL).bind(matched.offerId, matched.matchedSku || null, row.id, userId)
            );
            alreadyMigrated++;
            results.push({
              item_id: row.id,
              listing_id: listingId,
              sku: matched.matchedSku || null,
              status: 'ALREADY_MIGRATED',
              offer_id: matched.offerId,
              message: entry.message || null
            });
            continue;
          }
          const conflictDetail = describeEbayErrors(entry) || entry.message || 'no matching offer found for the candidate SKUs';
          failed++;
          results.push({
            item_id: row.id,
            listing_id: listingId,
            sku: candidateSkus[0] || null,
            status: 'FAILURE',
            status_code: 409,
            message: `Listing ${listingId} returned HTTP 409 and no existing offer matched it (${conflictDetail})`,
            ebay_errors: ebayErrorDetails
          });
          continue;
        }

        if (entryStatus === 'SUCCESS' || entryStatus === 'WARNING') {
          const inventorySku = String(entry.sku || row.ebay_inventory_sku || row.sku || '').trim();
          let offerId = entry.offerId ? String(entry.offerId) : '';
          if (!offerId) {
            offerId = await findOfferIdForListing(env, accessToken, listingId, inventorySku) || '';
          }
          if (!offerId) {
            const detail = describeEbayErrors(entry);
            failed++;
            results.push({
              item_id: row.id,
              listing_id: listingId,
              sku: inventorySku || null,
              status: 'FAILURE',
              status_code: entry.statusCode ?? null,
              message: `Listing ${listingId} migrated but no offer ID could be resolved${detail ? ` (${detail})` : ''}`,
              ebay_errors: ebayErrorDetails
            });
            continue;
          }
          statements.push(
            env.DB.prepare(OFFER_PERSIST_SQL).bind(offerId, inventorySku || null, row.id, userId)
          );
          migrated++;
          results.push({
            item_id: row.id,
            listing_id: listingId,
            sku: inventorySku || null,
            status: entryStatus,
            offer_id: offerId,
            message: entry.message || null
          });
          continue;
        }

        // FAILURE (or unknown): recover a SKU reported in inventoryItems or errors[].parameters
        const failureCandidateSkus = await collectConflictCandidateSkus(env, userId, entry, row, listingId);
        const recovered = await findExistingOfferForListing(env, accessToken, listingId, failureCandidateSkus);
        if (recovered?.offerId) {
          statements.push(
            env.DB.prepare(OFFER_PERSIST_SQL).bind(recovered.offerId, recovered.matchedSku || null, row.id, userId)
          );
          // A timed-out or transient bulk_migrate_listing call can still create the offer on eBay.
          // When the immediate post-call offer lookup finds it for this listing, the migration
          // succeeded in this run, so count it as migrated with a clean success message.
          const recoveredAfterTransientAbort = isTimeoutOrTransientEntry(entry);
          if (recoveredAfterTransientAbort) {
            migrated++;
          } else {
            alreadyMigrated++;
          }
          results.push({
            item_id: row.id,
            listing_id: listingId,
            sku: recovered.matchedSku || null,
            status: recoveredAfterTransientAbort ? 'MIGRATED' : 'ALREADY_MIGRATED',
            offer_id: recovered.offerId,
            message: recoveredAfterTransientAbort
              ? 'Migrated (verified via post-timeout offer lookup)'
              : (entry.message || null)
          });
          continue;
        }

        const missingSkuError = entryHasMissingSkuError(entry);
        const failureSku = String(entry.sku || failureCandidateSkus[0] || row.sku || '').trim();
        const failureDetail = describeEbayErrors(entry) || entry.message || 'eBay rejected the listing migration';
        const failureMessage = missingSkuError
          ? `Listing ${listingId} has no eBay Custom Label SKU, so bulk_migrate_listing rejected it (${failureDetail}). Add a Custom Label SKU in eBay Seller Hub for this listing, then rerun the migration.`
          : `Listing ${listingId} migration failed: ${failureDetail}`;
        failed++;
        results.push({
          item_id: row.id,
          listing_id: listingId,
          sku: failureSku || null,
          status: 'FAILURE',
          status_code: entry.statusCode ?? null,
          message: failureMessage,
          ebay_errors: ebayErrorDetails
        });
      }
      if (statements.length > 0) {
        await env.DB.batch(statements);
      }
    };

    // Per-chunk checkpointing: each 5-listing chunk commits its D1 writes before the next chunk
    for (let i = 0; i < pendingListingIds.length; i += EBAY_BULK_MIGRATE_MAX_IDS) {
      const chunkIds = pendingListingIds.slice(i, i + EBAY_BULK_MIGRATE_MAX_IDS);
      const chunkResults = await bulkMigrateListings(env, accessToken, chunkIds);
      await processChunkEntries(chunkResults);
    }

    const succeeded = migrated + alreadyMigrated;
    const runStatus = failed === 0 ? 'success' : (succeeded > 0 ? 'partial' : 'failed');
    const errorMessage = failed > 0
      ? `${failed} of ${candidates.length} legacy listings could not be migrated (auction, variation, or ineligible listings)`
      : null;

    await recordSyncRun(env, userId, {
      syncType: 'ebay_migration',
      status: runStatus,
      itemsTotal: candidates.length,
      itemsSynced: succeeded,
      itemsFailed: failed,
      errorMessage,
      details: { dry_run: false, results: results.slice(0, MAX_DETAIL_ROWS) },
      startedAt
    });

    return ok({
      success: true,
      dry_run: false,
      total: candidates.length,
      migrated,
      already_migrated: alreadyMigrated,
      failed,
      results,
      message: `Migrated ${migrated} legacy listings (${alreadyMigrated} already migrated, ${failed} failed)`
    });
  });
}
