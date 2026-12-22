import { requireAuth, withAuth, ok, err, isValidPrefixedId } from '../../utils/guard.js';
import {
  getEbayUserToken,
  getInventoryItemBySku,
  getInventoryOffersBySku,
  createOrReplaceInventoryItem,
  updateOffer,
  fetchEbayItemSnapshot
} from './tokenHelper.js';
import { hasStoredEbayWriteScope } from '../../utils/ebayScopes.js';

/**
 * POST /api/ebay/revise-item
 *
 * Revises a live eBay Sell Inventory listing in place: title, description, and item aspects.
 * Price, quantity, shipping, category, condition, and photos are never written, and
 * publishOffer is never called.
 *
 * Body:
 *   - item_id (string, required): Outpost item id (item-...)
 *   - title (string, optional): new eBay title, 1-80 chars, trimmed
 *   - description (string, optional): full replacement description HTML
 *   - description_replace (Array<{ find, replace }>, optional): literal find/replace pairs
 *   - aspects (object, optional): aspect name to string or string[] values (merge only)
 *   - dry_run (boolean, optional, default false)
 */

const OFFER_READ_ONLY_FIELDS = ['offerId', 'sku', 'marketplaceId', 'format', 'status', 'listing'];
const MAX_ASPECT_VALUES_PER_NAME = 10;
const INVENTORY_DESCRIPTION_MAX_CHARS = 4000;
const ASPECTS_INVALID_ERROR = 'aspects must be an object of aspect name to string or string[] values';

/**
 * Normalizes requested aspects to { name: string[] } (trimmed, de-duplicated, capped).
 * Returns null when the input is not a plain object or has invalid names or values.
 */
function normalizeRequestedAspects(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const normalized = {};
  for (const [rawName, rawValue] of Object.entries(raw)) {
    const name = String(rawName || '').trim();
    if (!name) return null;
    let values = null;
    if (typeof rawValue === 'string') {
      const value = rawValue.trim();
      if (!value) return null;
      values = [value];
    } else if (Array.isArray(rawValue)) {
      if (rawValue.length === 0) return null;
      values = [];
      for (const entry of rawValue) {
        if (typeof entry !== 'string') return null;
        const value = entry.trim();
        if (!value) return null;
        if (!values.includes(value)) values.push(value);
      }
      if (values.length === 0) return null;
    } else {
      return null;
    }
    normalized[name] = values.slice(0, MAX_ASPECT_VALUES_PER_NAME);
  }
  return normalized;
}

/** Stable JSON for an aspects map with sorted top-level keys, used for change detection. */
function canonicalAspectsJson(aspects) {
  const source = aspects && typeof aspects === 'object' && !Array.isArray(aspects) ? aspects : {};
  const sorted = {};
  for (const key of Object.keys(source).sort()) sorted[key] = source[key];
  return JSON.stringify(sorted);
}

/** Merges requested aspect names onto the live aspects map and classifies the differences. */
function mergeAspects(liveAspects, requestedAspects) {
  const mergedAspects = { ...liveAspects, ...requestedAspects };
  const added = [];
  const updated = [];
  let unchanged = 0;
  for (const name of Object.keys(mergedAspects)) {
    if (!Object.prototype.hasOwnProperty.call(liveAspects, name)) {
      added.push(name);
    } else if (JSON.stringify(liveAspects[name]) !== JSON.stringify(mergedAspects[name])) {
      updated.push(name);
    } else {
      unchanged += 1;
    }
  }
  return { mergedAspects, added, updated, unchanged };
}

/**
 * Applies literal find/replace pairs sequentially to the current working description.
 * Counts occurrences in the working string at the time each pair runs.
 */
function applyDescriptionReplace(liveDescription, pairs) {
  let working = String(liveDescription || '');
  const matches = [];
  const warnings = [];
  for (const pair of pairs) {
    const count = working.split(pair.find).length - 1;
    matches.push({ find: pair.find, replace: pair.replace, matches: count });
    if (count > 0) {
      working = working.split(pair.find).join(pair.replace);
    } else {
      warnings.push({
        code: 'DESCRIPTION_REPLACE_NO_MATCH',
        find: pair.find,
        replace: pair.replace,
        message: `No occurrences of "${pair.find}" found in the live description`
      });
    }
  }
  return { nextDescription: working, matches, warnings };
}

/** Parses auction_items.attributes into a plain object; reports invalid JSON or non-objects. */
function parseAttributesObject(raw) {
  if (raw == null || raw === '') return { ok: true, value: {} };
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch (_) {
      return { ok: false, value: null };
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, value: null };
  }
  return { ok: true, value: parsed };
}

/** Maps an eBay REST failure to the documented error response shape and HTTP status. */
function ebayFailureResponse(e) {
  const statusCode = Number(e?.statusCode || 0) || null;
  const ebayErrors = Array.isArray(e?.ebayErrors) ? e.ebayErrors : [];
  const message = String(e?.message || 'eBay API request failed');
  let httpStatus = 502;
  if (e?.isTimeout || statusCode === 504) {
    httpStatus = 504;
  } else if (statusCode === 400 || statusCode === 409 || statusCode === 422 || statusCode === 429) {
    httpStatus = statusCode;
  }
  return ok({
    success: false,
    error: message,
    code: 'EBAY_API_ERROR',
    ebay_http_status: statusCode,
    ebay_errors: ebayErrors
  }, httpStatus);
}

export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const parsedBody = await request.json().catch(() => ({}));
    const body = parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody) ? parsedBody : {};

    // --- Request shape validation (pure, no I/O) ---
    const itemId = typeof body.item_id === 'string' ? body.item_id.trim() : '';
    if (!itemId) return err('item_id is required', 400);

    const hasTitle = body.title !== undefined;
    const hasDescription = body.description !== undefined;
    const hasDescriptionReplace = body.description_replace !== undefined;
    const hasAspects = body.aspects !== undefined;

    if (hasDescription && hasDescriptionReplace) {
      return err('Provide either description or description_replace, not both.', 400);
    }

    let requestedTitle = null;
    if (hasTitle) {
      if (typeof body.title !== 'string') return err('title must be 1-80 characters', 400);
      requestedTitle = body.title.trim();
      if (requestedTitle.length < 1 || requestedTitle.length > 80) {
        return err('title must be 1-80 characters', 400);
      }
    }

    let requestedDescription = null;
    if (hasDescription) {
      if (typeof body.description !== 'string') return err('description must be a string', 400);
      requestedDescription = body.description;
    }

    let replacePairs = null;
    if (hasDescriptionReplace) {
      if (!Array.isArray(body.description_replace)) {
        return err('description_replace must be an array of { find, replace } pairs', 400);
      }
      for (let i = 0; i < body.description_replace.length; i++) {
        const pair = body.description_replace[i];
        const validPair = Boolean(pair) && typeof pair === 'object' && !Array.isArray(pair) &&
          typeof pair.find === 'string' && pair.find.length > 0 &&
          typeof pair.replace === 'string';
        if (!validPair) {
          return err(`description_replace[${i}] must have a non-empty string find and a string replace`, 400);
        }
      }
      replacePairs = body.description_replace.map(pair => ({ find: pair.find, replace: pair.replace }));
    }

    let requestedAspects = null;
    if (hasAspects) {
      requestedAspects = normalizeRequestedAspects(body.aspects);
      if (!requestedAspects) return err(ASPECTS_INVALID_ERROR, 400);
    }

    if (!hasTitle && !hasDescription && !hasDescriptionReplace && !hasAspects) {
      return err('No revision fields supplied: provide at least one of title, description, description_replace, or aspects.', 400);
    }

    // --- Owner-scoped item lookup ---
    if (!isValidPrefixedId(itemId, 'item')) return err('Item not found', 404);

    const item = await env.DB.prepare(
      'SELECT * FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(itemId, payload.userId).first();
    if (!item) return err('Item not found', 404);

    // --- Preconditions (no eBay calls before this point) ---
    if (item.status !== 'Listed') {
      return ok({
        success: false,
        error: `Item status is "${item.status}"; revise-item requires status "Listed".`,
        code: 'ITEM_NOT_LISTED',
        field: 'status'
      }, 409);
    }

    const ebayListingId = String(item.ebay_listing_id || '').trim();
    const ebayInventorySku = String(item.ebay_inventory_sku || '').trim();
    const ebayOfferId = String(item.ebay_offer_id || '').trim();
    const missingFields = [];
    if (!ebayListingId) missingFields.push('ebay_listing_id');
    if (!ebayInventorySku) missingFields.push('ebay_inventory_sku');
    if (!ebayOfferId) missingFields.push('ebay_offer_id');
    if (missingFields.length > 0) {
      return ok({
        success: false,
        error: `Item is missing required eBay link fields: ${missingFields.join(', ')}`,
        code: 'EBAY_LINK_FIELDS_MISSING',
        missing_fields: missingFields
      }, 409);
    }

    // --- eBay auth + write-scope preflight ---
    let accessToken;
    try {
      accessToken = await getEbayUserToken(env, payload.userId);
    } catch (e) {
      console.error('[revise-item] eBay authentication failed:', e);
      if (e?.statusCode === 503) return err(e.message, 503);
      return err('eBay authentication failed. Please reconnect your eBay account.', 401);
    }

    if (!(await hasStoredEbayWriteScope(env, payload.userId))) {
      return ok({
        success: false,
        error: 'eBay write permission required. Please reconnect eBay in Settings > Integrations.',
        code: 'EBAY_WRITE_SCOPE_REQUIRED'
      }, 403);
    }

    // --- Live read phase (GET only) ---
    let liveInventory = null;
    let liveOffers = [];
    try {
      liveInventory = await getInventoryItemBySku(env, accessToken, ebayInventorySku);
      liveOffers = await getInventoryOffersBySku(env, accessToken, ebayInventorySku);
    } catch (e) {
      console.error('[revise-item] eBay read failed:', e?.message || e);
      return ebayFailureResponse(e);
    }

    if (!liveInventory || typeof liveInventory !== 'object') {
      return ok({
        success: false,
        error: `eBay inventory item for SKU "${ebayInventorySku}" was not found. Run Sync or migrate the listing first.`,
        code: 'EBAY_INVENTORY_ITEM_NOT_FOUND'
      }, 409);
    }

    const liveOffer = (Array.isArray(liveOffers) ? liveOffers : [])
      .find(o => String(o?.offerId) === ebayOfferId) || null;
    if (!liveOffer) {
      return ok({
        success: false,
        error: `eBay offer ${ebayOfferId} for SKU "${ebayInventorySku}" was not found.`,
        code: 'EBAY_OFFER_NOT_FOUND'
      }, 409);
    }

    const liveOfferListingId = String(liveOffer?.listing?.listingId || '').trim();
    if (liveOfferListingId && liveOfferListingId !== ebayListingId) {
      return ok({
        success: false,
        error: `eBay offer ${ebayOfferId} is linked to listing ${liveOfferListingId}, which does not match the item's listing ID ${ebayListingId}.`,
        code: 'EBAY_LISTING_ID_MISMATCH'
      }, 409);
    }

    // --- Diff computation ---
    const liveTitle = String(liveInventory?.product?.title || '').trim();
    const titleChanged = hasTitle && requestedTitle !== liveTitle;

    const liveDescription = String(liveOffer?.listingDescription || liveInventory?.product?.description || '');
    let nextDescription = liveDescription;
    let descriptionMatches = [];
    const warnings = [];
    if (hasDescription) {
      nextDescription = requestedDescription;
    } else if (hasDescriptionReplace) {
      const applied = applyDescriptionReplace(liveDescription, replacePairs);
      nextDescription = applied.nextDescription;
      descriptionMatches = applied.matches;
      warnings.push(...applied.warnings);
    }
    const descriptionChanged = (hasDescription || hasDescriptionReplace) && nextDescription !== liveDescription;

    // Pre-flight length check: eBay rejects inventory product.description outside 1-4000 chars, while
    // offer.listingDescription carries the full live text. An empty target is rejected before any write;
    // an oversized target omits the inventory description copy instead of sending a rejected payload.
    if (descriptionChanged && nextDescription.length === 0) {
      return err('description must be at least 1 character', 400);
    }
    const inventoryDescriptionSkipped = descriptionChanged && nextDescription.length > INVENTORY_DESCRIPTION_MAX_CHARS;
    const liveWeight = liveInventory?.packageWeightAndSize?.weight;
    const inventoryWeightDropped = Boolean(liveWeight) && !(Number(liveWeight.value) > 0);

    const liveAspects = liveInventory?.product?.aspects &&
      typeof liveInventory.product.aspects === 'object' &&
      !Array.isArray(liveInventory.product.aspects)
      ? liveInventory.product.aspects
      : {};
    let mergedAspects = liveAspects;
    let aspectsDiff = { added: [], updated: [], unchanged_names: Object.keys(liveAspects).length };
    let aspectsChanged = false;
    if (hasAspects && requestedAspects) {
      const merged = mergeAspects(liveAspects, requestedAspects);
      mergedAspects = merged.mergedAspects;
      aspectsDiff = { added: merged.added, updated: merged.updated, unchanged_names: merged.unchanged };
      aspectsChanged = canonicalAspectsJson(mergedAspects) !== canonicalAspectsJson(liveAspects);
    }

    const changed = [];
    if (titleChanged) changed.push('title');
    if (descriptionChanged) changed.push('description');
    if (aspectsChanged) changed.push('aspects');

    const diff = {
      title: { from: liveTitle, to: hasTitle ? requestedTitle : liveTitle },
      description: {
        from_length: liveDescription.length,
        to_length: nextDescription.length,
        changed: descriptionChanged,
        inventory_description_skipped: inventoryDescriptionSkipped
      },
      aspects: aspectsDiff,
      inventory_weight_dropped: inventoryWeightDropped
    };

    const basePayload = {
      success: true,
      item_id: item.id,
      ebay_listing_id: ebayListingId,
      ebay_offer_id: ebayOfferId,
      ebay_inventory_sku: ebayInventorySku,
      changed,
      diff,
      description_matches: descriptionMatches,
      warnings,
      aspects_merged: hasAspects ? mergedAspects : null
    };

    // --- Dry run or no-op: zero write calls ---
    const dryRun = body.dry_run === true;
    if (dryRun || changed.length === 0) {
      return ok({
        ...basePayload,
        dry_run: dryRun,
        no_changes: changed.length === 0,
        d1_updated: false,
        ebay: {
          inventory_item: liveInventory,
          offer: liveOffer,
          snapshot: null,
          snapshot_error: null
        },
        message: changed.length === 0
          ? 'No changes required: live eBay state already matches the requested revision.'
          : `Dry run: would revise ${changed.join(', ')} on eBay listing ${ebayListingId}`
      });
    }

    // --- Live write phase (only changed fields; publishOffer is never called) ---
    const mergedProduct = { ...(liveInventory.product || {}) };
    if (titleChanged) mergedProduct.title = requestedTitle;
    if (descriptionChanged) {
      if (inventoryDescriptionSkipped) delete mergedProduct.description;
      else mergedProduct.description = nextDescription;
    }
    if (aspectsChanged) mergedProduct.aspects = mergedAspects;
    const inventoryPayload = { ...liveInventory, product: mergedProduct };
    delete inventoryPayload.sku;
    // eBay rejects weight.value <= 0 on the inventory item write, so an invalid live weight is omitted
    // instead of failing the whole revision.
    if (inventoryWeightDropped) {
      inventoryPayload.packageWeightAndSize = { ...(liveInventory.packageWeightAndSize || {}) };
      delete inventoryPayload.packageWeightAndSize.weight;
    }

    let offerPayload = null;
    if (descriptionChanged) {
      offerPayload = { ...liveOffer, listingDescription: nextDescription };
      for (const key of OFFER_READ_ONLY_FIELDS) delete offerPayload[key];
    }

    try {
      await createOrReplaceInventoryItem(env, accessToken, ebayInventorySku, inventoryPayload);
      if (offerPayload) {
        await updateOffer(env, accessToken, ebayOfferId, offerPayload);
      }
    } catch (e) {
      console.error('[revise-item] eBay write failed:', e?.message || e);
      return ebayFailureResponse(e);
    }

    // --- Post-write read-back ---
    let readBackInventory = liveInventory;
    let readBackOffer = liveOffer;
    try {
      const refreshedInventory = await getInventoryItemBySku(env, accessToken, ebayInventorySku);
      if (refreshedInventory && typeof refreshedInventory === 'object') readBackInventory = refreshedInventory;
      const refreshedOffers = await getInventoryOffersBySku(env, accessToken, ebayInventorySku);
      const refreshedOffer = (Array.isArray(refreshedOffers) ? refreshedOffers : [])
        .find(o => String(o?.offerId) === ebayOfferId) || null;
      if (refreshedOffer) readBackOffer = refreshedOffer;
    } catch (readErr) {
      console.warn('[revise-item] Post-write read-back failed:', readErr?.message || readErr);
    }

    const readBackListingId = String(readBackOffer?.listing?.listingId || '').trim();
    if (readBackListingId && readBackListingId !== ebayListingId) {
      return ok({
        success: false,
        error: `eBay offer ${ebayOfferId} is linked to listing ${readBackListingId} after the update, which does not match the item's listing ID ${ebayListingId}.`,
        code: 'EBAY_LISTING_ID_MISMATCH'
      }, 409);
    }

    let snapshot = null;
    let snapshotError = null;
    try {
      snapshot = await fetchEbayItemSnapshot(env, { listingId: ebayListingId, userId: payload.userId });
    } catch (snapErr) {
      snapshot = null;
      snapshotError = snapErr?.message || 'eBay listing snapshot failed';
    }

    // --- D1 sync (eBay is already updated and is the source of truth) ---
    const readBackStatus = String(readBackOffer?.status || '').toUpperCase();
    const readBackListingStatus = String(readBackOffer?.listing?.listingStatus || '').toUpperCase();
    const listingStatusValue = (readBackStatus === 'PUBLISHED' || readBackListingStatus === 'ACTIVE')
      ? 'Active'
      : null;

    const statements = [
      env.DB.prepare(
        "UPDATE auction_items SET listing_status = COALESCE(?, listing_status), ebay_offer_synced_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND user_id = ?"
      ).bind(listingStatusValue, item.id, payload.userId)
    ];

    if (titleChanged) {
      statements.push(
        env.DB.prepare(
          "UPDATE ebay_active_listings SET title = ?, synced_at = datetime('now') WHERE ebay_listing_id = ? AND user_id = ?"
        ).bind(requestedTitle, ebayListingId, payload.userId)
      );
    }

    if (aspectsChanged) {
      const existingAttrs = parseAttributesObject(item.attributes);
      if (existingAttrs.ok) {
        statements.push(
          env.DB.prepare(
            'UPDATE auction_items SET attributes = ? WHERE id = ? AND user_id = ?'
          ).bind(JSON.stringify({ ...existingAttrs.value, ebay_aspects: mergedAspects }), item.id, payload.userId)
        );
      } else {
        warnings.push({
          code: 'ATTRIBUTES_NOT_JSON',
          message: 'Existing attributes value is not a valid JSON object; ebay_aspects was not written to D1.'
        });
      }
    }

    let d1Updated = false;
    try {
      await env.DB.batch(statements);
      d1Updated = true;
    } catch (d1Err) {
      console.error('[revise-item] D1 sync failed after eBay update:', d1Err);
      warnings.push({
        code: 'D1_SYNC_FAILED',
        message: d1Err?.message || 'Database sync failed after the eBay listing was revised.'
      });
      d1Updated = false;
    }

    return ok({
      ...basePayload,
      dry_run: false,
      no_changes: false,
      d1_updated: d1Updated,
      ebay: {
        inventory_item: readBackInventory,
        offer: readBackOffer,
        snapshot,
        snapshot_error: snapshotError
      },
      message: `Revised ${changed.join(', ')} on eBay listing ${ebayListingId}`
    });
  });
}
