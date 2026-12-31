import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import {
  getEbayUserToken,
  resolveEbayPublicReadToken,
  getInventoryOffersBySku,
  bulkMigrateListings,
  fetchBrowseLegacyActiveListing,
  fetchBrowseLiveDescription
} from './tokenHelper.js';
import { hasStoredEbayWriteScope } from '../../utils/ebayScopes.js';
import {
  SYNC_OPERATIONS,
  PREVIEW_TOKEN_TTL_MS,
  sha256Hex,
  createPreviewToken,
  verifyPreviewToken
} from '../../utils/syncModel.js';
import {
  resolveActor,
  createOperationId,
  writeSyncAudit,
  buildAuditStatement,
  extractEbayError
} from '../../utils/syncAudit.js';
import { runAttentionDetection } from '../../utils/attentionEngine.js';

const EBAY_MISSING_SKU_ERROR_ID = 25002;
const MIGRATE_FIELDS = ['ebay_offer_id', 'ebay_inventory_sku'];

function isMissingSkuErrorItem(errorItem) {
  const code = errorItem?.errorId ?? errorItem?.code ?? null;
  if (code === null || code === undefined || Number(code) !== EBAY_MISSING_SKU_ERROR_ID) return false;
  const text = `${errorItem?.message || ''} ${errorItem?.longMessage || ''}`;
  return /null\s+or\s+empty/i.test(text) || /sku[^.]{0,40}\b(null|empty|missing)\b/i.test(text);
}

function entryHasMissingSkuError(entry) {
  const errors = Array.isArray(entry?.errors) ? entry.errors : [];
  if (errors.some(isMissingSkuErrorItem)) return true;
  const topLevelErrors = Array.isArray(entry?.topLevelErrors) ? entry.topLevelErrors : [];
  return topLevelErrors.some(isMissingSkuErrorItem);
}

function describeEntryErrors(entry) {
  const errors = Array.isArray(entry?.errors) ? entry.errors : [];
  const parts = errors.map(e => {
    const code = e?.errorId ?? e?.code ?? null;
    const msg = e?.longMessage || e?.message || '';
    if (code !== null && code !== undefined && msg) return `${code}: ${msg}`;
    if (msg) return msg;
    return code !== null && code !== undefined ? String(code) : '';
  }).filter(Boolean);
  if (parts.length > 0) return parts.join('; ');
  return entry?.message || 'eBay rejected the listing migration';
}

async function collectCandidateSkus(env, userId, item, listingId, entry = null) {
  const skus = [];
  const push = (val) => {
    const s = String(val ?? '').trim();
    if (s && !skus.includes(s)) skus.push(s);
  };

  push(entry?.sku);
  const inventoryItems = Array.isArray(entry?.inventoryItems) ? entry.inventoryItems : [];
  for (const invItem of inventoryItems) {
    if (typeof invItem === 'string') {
      push(invItem);
      continue;
    }
    push(invItem?.sku);
    push(invItem?.inventoryItem?.sku);
  }

  for (const errorItem of (Array.isArray(entry?.errors) ? entry.errors : [])) {
    for (const param of (Array.isArray(errorItem?.parameters) ? errorItem.parameters : [])) {
      if (param && typeof param.name === 'string' && /sku/i.test(param.name)) {
        push(param.value);
      }
    }
  }

  push(item?.ebay_inventory_sku);
  push(item?.sku);

  try {
    const activeRow = await env.DB.prepare(
      `SELECT sku FROM ebay_active_listings WHERE ebay_listing_id = ? AND user_id = ? AND sku IS NOT NULL AND sku != '' LIMIT 1`
    ).bind(listingId, userId).first();
    push(activeRow?.sku);
  } catch (_) {}

  return skus;
}

async function findExistingOfferForListing(env, accessToken, listingId, candidateSkus) {
  for (const candidateSku of candidateSkus) {
    let offers = [];
    try {
      offers = await getInventoryOffersBySku(env, accessToken, candidateSku);
    } catch (_) {
      offers = [];
    }
    const match = (Array.isArray(offers) ? offers : []).find(
      o => String(o?.listing?.listingId || o?.listingId || '').trim() === String(listingId)
    );
    if (match?.offerId) {
      return {
        offerId: String(match.offerId).trim(),
        sku: String(match.sku || candidateSku).trim() || null
      };
    }
  }
  return null;
}

function extractDefensiveMigrationResult(entry, fallbackSku = null) {
  let resolvedOfferId = String(entry?.offerId || '').trim() || null;
  let resolvedSku = String(entry?.sku || '').trim() || null;
  const inventoryItems = Array.isArray(entry?.inventoryItems) ? entry.inventoryItems : [];
  for (const invItem of inventoryItems) {
    if (!invItem || typeof invItem !== 'object') continue;
    if (!resolvedSku) {
      resolvedSku = String(invItem.sku || invItem.inventoryItem?.sku || '').trim() || null;
    }
    if (!resolvedOfferId) {
      resolvedOfferId = String(invItem.offerId || '').trim() || null;
    }
  }
  if (!resolvedSku && fallbackSku) {
    resolvedSku = String(fallbackSku).trim() || null;
  }
  return { resolvedOfferId, resolvedSku };
}

/**
 * POST /api/items/:id/ebay/migrate
 *
 * Explicit, user-triggered, preview-first single-listing migration to eBay Sell Inventory API
 * using POST /sell/inventory/v1/bulk_migrate_listing (100% REST).
 */
export async function onRequestPost(context) {
  const { request, env, params } = context;

  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    const userId = payload.userId;
    const actor = resolveActor(request);
    if (!env?.DB) return err('Database not available', 500);

    const itemId = String(params?.id || '').trim();
    if (!itemId) return err('Item ID is required.', 400);

    const item = await env.DB.prepare(
      'SELECT * FROM auction_items WHERE id = ? AND user_id = ? LIMIT 1'
    ).bind(itemId, userId).first();
    if (!item) return err('Item not found.', 404);

    const listingId = String(item.ebay_listing_id || '').trim();
    if (!/^\d{8,15}$/.test(listingId)) {
      return err('Item must have a valid numeric ebay_listing_id before migrating.', 400);
    }

    const hasExistingOffer = Boolean(String(item.ebay_offer_id || '').trim());
    const body = await request.json().catch(() => ({}));
    const allowHydrateExisting = Boolean(hasExistingOffer && (body.hydrate_detached_offer === true || body.adopt_mode === 'hydrate_detached_offer'));
    if (hasExistingOffer && !allowHydrateExisting) {
      return ok({
        success: false,
        code: 'ALREADY_MIGRATED',
        error: 'Item is already linked to an eBay Inventory API offer.',
        ebay_listing_id: listingId,
        ebay_offer_id: item.ebay_offer_id,
        ebay_inventory_sku: item.ebay_inventory_sku || null,
        unchanged_note: `Outpost and live eBay listing #${listingId} were not changed.`,
        next_step: 'Pass hydrate_detached_offer: true to inspect or hydrate an omitted Sell Inventory description.'
      }, 409);
    }

    if (!(await hasStoredEbayWriteScope(env, userId))) {
      return ok({
        success: false,
        code: 'EBAY_WRITE_SCOPE_REQUIRED',
        error: 'eBay write permission required. Please reconnect eBay in Settings > Integrations.',
        unchanged_note: `Outpost and live eBay listing #${listingId} were not changed.`,
        next_step: 'Reconnect eBay with Sell Inventory write scope in Settings > Integrations.'
      }, 403);
    }

    let accessToken;
    try {
      accessToken = await getEbayUserToken(env, userId);
    } catch (tokenErr) {
      return err(tokenErr?.message || 'eBay account is not connected.', tokenErr?.statusCode || 400);
    }

    const correlation_id = crypto.randomUUID();
    const isExecute = body.mode === 'execute' ||
      (body.dry_run !== true && body.mode !== 'preview' && Boolean(body.preview_token));

    const statePayload = {
      item_id: item.id,
      ebay_listing_id: listingId,
      ebay_offer_id: hasExistingOffer ? String(item.ebay_offer_id).trim() : null,
      sku: String(item.sku || '').trim()
    };
    const stateHash = await sha256Hex(statePayload);

    // PREVIEW MODE: read-only, zero mutations on eBay or D1
    if (!isExecute) {
      const candidateSkus = await collectCandidateSkus(env, userId, item, listingId);
      const existingOffer = await findExistingOfferForListing(env, accessToken, listingId, candidateSkus);

      let liveListing = { live: false, status: null, title: null, price: null, quantity: null, item_url: `https://www.ebay.com/itm/${listingId}` };
      let browseDetails = { found: false, description: null, buyingOptions: [], imageUrls: [], localizedAspects: [] };
      try {
        let browseToken = accessToken;
        try {
          const resolved = await resolveEbayPublicReadToken(env, userId);
          if (resolved?.token) browseToken = resolved.token;
        } catch (_) {}
        const browseRes = await fetchBrowseLegacyActiveListing(env, browseToken, listingId, 15000);
        if (browseRes.live && browseRes.listing) {
          liveListing = {
            live: true,
            status: browseRes.listing.status,
            title: browseRes.listing.title,
            price: browseRes.listing.price,
            quantity: browseRes.listing.quantity ?? null,
            item_url: browseRes.listing.item_url
          };
        } else {
          liveListing.status = browseRes.status;
        }
      } catch (_) {}
      try {
        browseDetails = await fetchBrowseLiveDescription(env, listingId, { correlationId: correlation_id });
      } catch (_) {}

      let cachedEbaySku = null;
      try {
        const activeRow = await env.DB.prepare(
          'SELECT sku FROM ebay_active_listings WHERE ebay_listing_id = ? AND user_id = ? LIMIT 1'
        ).bind(listingId, userId).first();
        cachedEbaySku = activeRow ? String(activeRow.sku || '').trim() : null;
      } catch (_) {}

      const buyingOptions = Array.isArray(browseDetails?.buyingOptions) ? browseDetails.buyingOptions : [];
      const isAuctionOnly = buyingOptions.length > 0 && buyingOptions.includes('AUCTION') && !buyingOptions.includes('FIXED_PRICE');
      const inPlaceSupported = !isAuctionOnly && cachedEbaySku !== '';
      const relistAlternative = !inPlaceSupported
        ? (isAuctionOnly
          ? 'Auction listings cannot be migrated in place to the Sell Inventory API. Keep this auction as-is until it ends, or explicitly create a new Fixed Price listing (never done automatically).'
          : 'eBay requires a Custom Label (SKU) for in-place migration (error 25002). Add a Custom Label SKU in eBay Seller Hub and retry Adopt listing preview, or use an explicit relist preview if preferred.')
        : null;

      let parsedAttrs = {};
      try { parsedAttrs = item.attributes ? JSON.parse(item.attributes) : {}; } catch (_) { parsedAttrs = {}; }
      const outpostDescLen = String(parsedAttrs?.ebay_description || '').length;
      const browseDescLen = browseDetails?.description ? browseDetails.description.length : 0;
      const adoptionMode = hasExistingOffer
        ? 'hydrate_detached_offer'
        : (existingOffer ? 'relink_existing_offer' : 'bulk_migrate_in_place');

      const warnings = [
        'In-place adoption preserves your eBay listing ID, price, quantity, photos, specifics, and policies. Zero listings are ended.'
      ];
      if (!liveListing.live) {
        warnings.push('Live Browse check did not confirm an active listing; verify the listing is active Fixed Price in Seller Hub.');
      }
      if (cachedEbaySku === '') {
        warnings.push('eBay active cache shows no Custom Label SKU. Set a Custom Label SKU in Seller Hub first or eBay will reject migration (error 25002).');
      }
      if (isAuctionOnly) {
        warnings.push('Listing appears to be Auction-only. eBay Sell Inventory API only supports Fixed Price in-place adoption.');
      }

      const previewToken = await createPreviewToken(env, {
        item_id: item.id,
        user_id: userId,
        actor,
        direction: 'outpost_to_ebay',
        operation: SYNC_OPERATIONS.MIGRATE_LISTING,
        payload_hash: stateHash,
        selected_fields: MIGRATE_FIELDS,
        outpost_hash: stateHash,
        ebay_hash: ''
      });

      return ok({
        success: true,
        mode: 'preview',
        correlation_id,
        item_id: item.id,
        sku: item.sku || null,
        item_name: item.item_name || null,
        ebay_listing_id: listingId,
        action: existingOffer ? 'adopt_existing_offer' : (hasExistingOffer ? 'hydrate_detached_offer' : 'migrate'),
        adoption_mode: adoptionMode,
        in_place_supported: inPlaceSupported,
        relist_alternative: relistAlternative,
        existing_offer_id: existingOffer?.offerId || (hasExistingOffer ? String(item.ebay_offer_id).trim() : null),
        existing_sku: existingOffer?.sku || item.ebay_inventory_sku || null,
        preserved_fields: {
          ebay_listing_id: listingId,
          price: liveListing.price ?? (item.current_list_price != null ? Number(item.current_list_price) : null),
          quantity: liveListing.quantity ?? (item.quantity != null ? Number(item.quantity) : 1),
          description_length: browseDescLen > 0 ? browseDescLen : outpostDescLen,
          description_source: browseDescLen > 0 ? 'browse_live' : 'omitted_by_ebay_api',
          photo_count: Array.isArray(browseDetails?.imageUrls) && browseDetails.imageUrls.length > 0
            ? browseDetails.imageUrls.length
            : (Array.isArray(parsedAttrs?.image_urls) ? parsedAttrs.image_urls.length : 0),
          specifics_count: Array.isArray(browseDetails?.localizedAspects) && browseDetails.localizedAspects.length > 0
            ? browseDetails.localizedAspects.length
            : (parsedAttrs?.ebay_aspects && typeof parsedAttrs.ebay_aspects === 'object' ? Object.keys(parsedAttrs.ebay_aspects).length : 0),
          policies: {
            present: Boolean(existingOffer?.offerId || hasExistingOffer),
            fulfillmentPolicyId: null,
            paymentPolicyId: null,
            returnPolicyId: null
          }
        },
        live_listing: liveListing,
        warnings,
        preview_token: previewToken,
        expires_at: new Date(Date.now() + PREVIEW_TOKEN_TTL_MS).toISOString()
      });
    }

    // EXECUTE MODE: requires verified preview_token
    if (!body.preview_token) {
      return ok({
        success: false,
        code: 'PREVIEW_TOKEN_MISSING',
        error: 'Preview is required before migrating. Run preview mode first.'
      }, 400);
    }

    const verified = await verifyPreviewToken(env, body.preview_token, {
      user_id: userId,
      item_id: item.id,
      actor,
      operation: SYNC_OPERATIONS.MIGRATE_LISTING,
      payload_hash: stateHash,
      selected_fields: MIGRATE_FIELDS,
      outpost_hash: stateHash
    });

    if (!verified.ok) {
      const status = verified.code === 'PREVIEW_TOKEN_MISSING' ? 400 : 409;
      return ok({
        success: false,
        code: verified.code,
        error: verified.error
      }, status);
    }

    const operationId = createOperationId('mig');
    await writeSyncAudit(env, {
      operation_id: operationId,
      phase: 'intent',
      user_id: userId,
      item,
      actor,
      operation: SYNC_OPERATIONS.MIGRATE_LISTING,
      direction: 'outpost_to_ebay',
      route: '/api/items/:id/ebay/migrate',
      ebay_listing_id: listingId,
      preview_token: body.preview_token,
      payload_hash: stateHash,
      changes: [],
      result: 'pending',
      reversible: false,
      irreversible_reason: 'eBay Sell Inventory API migration cannot be reversed on eBay'
    });

    // Step 1: Proactive existing-offer adoption
    const initialCandidateSkus = await collectCandidateSkus(env, userId, item, listingId);
    const adopted = await findExistingOfferForListing(env, accessToken, listingId, initialCandidateSkus);

    let resolvedOfferId = adopted?.offerId || null;
    let resolvedSku = adopted?.sku || null;
    let wasAdopted = Boolean(adopted?.offerId);
    let lastEntry = null;

    // Step 2: Single-listing REST bulk_migrate_listing if no existing offer matched
    if (!resolvedOfferId) {
      const migrateResults = await bulkMigrateListings(env, accessToken, [listingId], 15000);
      lastEntry = migrateResults[0] || null;
      const entryStatus = String(lastEntry?.status || '').toUpperCase();
      const entryStatusCode = Number(lastEntry?.statusCode);

      if (entryStatus === 'SUCCESS' || entryStatus === 'WARNING') {
        const extracted = extractDefensiveMigrationResult(lastEntry, item.ebay_inventory_sku || item.sku);
        resolvedOfferId = extracted.resolvedOfferId;
        resolvedSku = extracted.resolvedSku;
        if (!resolvedOfferId && resolvedSku) {
          const singleLookup = await findExistingOfferForListing(env, accessToken, listingId, [resolvedSku]);
          if (singleLookup?.offerId) {
            resolvedOfferId = singleLookup.offerId;
            resolvedSku = singleLookup.sku || resolvedSku;
          }
        }
      } else {
        const recoverSkus = await collectCandidateSkus(env, userId, item, listingId, lastEntry);
        const recovered = await findExistingOfferForListing(env, accessToken, listingId, recoverSkus);
        if (recovered?.offerId) {
          resolvedOfferId = recovered.offerId;
          resolvedSku = recovered.sku || resolvedSku;
          if (entryStatusCode === 409 || entryStatus === 'ALREADY_MIGRATED' || entryStatus === 'CONFLICT') {
            wasAdopted = true;
          }
        }
      }
    }

    // Hard invariant: never mutate D1 or mark applied if ebay_offer_id is still empty
    if (!resolvedOfferId) {
      const missingSku = entryHasMissingSkuError(lastEntry);
      const rawDetail = describeEntryErrors(lastEntry);
      const failureMessage = missingSku
        ? `Listing #${listingId} has no eBay Custom Label SKU (${rawDetail}). Add a Custom Label SKU in eBay Seller Hub, then retry migration.`
        : `Listing #${listingId} migration failed: ${rawDetail}`;
      const isTimeout = /timed out|timeout/i.test(String(lastEntry?.message || '')) || Number(lastEntry?.statusCode) === 504;
      const httpStatus = isTimeout ? 504 : (lastEntry?.statusCode === 400 || lastEntry?.statusCode === 409 || missingSku ? 422 : 502);

      await writeSyncAudit(env, {
        operation_id: operationId,
        phase: 'outcome',
        user_id: userId,
        item,
        actor,
        operation: SYNC_OPERATIONS.MIGRATE_LISTING,
        direction: 'outpost_to_ebay',
        route: '/api/items/:id/ebay/migrate',
        ebay_listing_id: listingId,
        ebay_inventory_sku: resolvedSku || null,
        preview_token: body.preview_token,
        payload_hash: stateHash,
        changes: [],
        result: 'failed',
        ebay_error: extractEbayError({
          statusCode: lastEntry?.statusCode || httpStatus,
          message: failureMessage,
          ebayErrors: Array.isArray(lastEntry?.errors) ? lastEntry.errors : []
        }),
        reversible: false,
        irreversible_reason: 'eBay Sell Inventory API migration cannot be reversed on eBay',
        notes: failureMessage
      }).catch(() => {});

      return ok({
        success: false,
        mode: 'execute',
        code: missingSku ? 'EBAY_MISSING_CUSTOM_LABEL_SKU' : 'EBAY_MIGRATION_FAILED',
        error: failureMessage,
        operation_id: operationId,
        ebay_errors: Array.isArray(lastEntry?.errors) ? lastEntry.errors : [],
        unchanged_note: `Outpost and live eBay listing #${listingId} were not changed. No listing was ended.`,
        next_step: missingSku
          ? 'Add a Custom Label (SKU) in eBay Seller Hub, then reopen Adopt listing preview.'
          : 'Verify the listing is active Fixed Price in Seller Hub and retry Adopt listing preview.',
        relist_alternative: 'If eBay cannot migrate this listing in place, keep it live as-is or explicitly open a relist preview (never performed automatically).'
      }, httpStatus);
    }

    const changes = [
      { field: 'ebay_offer_id', before: item.ebay_offer_id || null, after: resolvedOfferId }
    ];
    if (resolvedSku && resolvedSku !== item.ebay_inventory_sku) {
      changes.push({ field: 'ebay_inventory_sku', before: item.ebay_inventory_sku || null, after: resolvedSku });
    }

    const updateStmt = env.DB.prepare(
      `UPDATE auction_items SET
        ebay_offer_id = ?,
        ebay_inventory_sku = COALESCE(?, ebay_inventory_sku),
        ebay_offer_synced_at = datetime('now'),
        updated_at = datetime('now')
       WHERE id = ? AND user_id = ? AND (ebay_offer_id IS NULL OR ebay_offer_id = '')`
    ).bind(resolvedOfferId, resolvedSku || null, item.id, userId);

    const outcomeAuditStmt = buildAuditStatement(env.DB, {
      operation_id: operationId,
      phase: 'outcome',
      user_id: userId,
      item,
      actor,
      operation: SYNC_OPERATIONS.MIGRATE_LISTING,
      direction: 'outpost_to_ebay',
      route: '/api/items/:id/ebay/migrate',
      ebay_listing_id: listingId,
      ebay_offer_id: resolvedOfferId,
      ebay_inventory_sku: resolvedSku || item.ebay_inventory_sku || null,
      preview_token: body.preview_token,
      payload_hash: stateHash,
      changes,
      result: 'applied',
      reversible: false,
      irreversible_reason: 'eBay Sell Inventory API migration cannot be reversed on eBay',
      notes: wasAdopted ? 'Adopted existing eBay Inventory offer' : 'Migrated Seller Hub listing via bulk_migrate_listing'
    });

    await env.DB.batch([updateStmt, outcomeAuditStmt]);

    let attentionRefreshed = false;
    try {
      await runAttentionDetection(env, userId, {
        trigger: 'post_migrate',
        actor,
        mode: 'd1_only'
      });
      attentionRefreshed = true;
    } catch (_) {}

    return ok({
      success: true,
      mode: 'execute',
      status: wasAdopted ? 'adopted_existing' : 'migrated',
      item_id: item.id,
      ebay_listing_id: listingId,
      ebay_offer_id: resolvedOfferId,
      ebay_inventory_sku: resolvedSku || item.ebay_inventory_sku || null,
      operation_id: operationId,
      attention_refreshed: attentionRefreshed,
      message: wasAdopted
        ? `Linked existing Inventory offer ${resolvedOfferId} for listing #${listingId}.`
        : `Migrated listing #${listingId} to Inventory API (Offer ${resolvedOfferId}).`
    });
  });
}
