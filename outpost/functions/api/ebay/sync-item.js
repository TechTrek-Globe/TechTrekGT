import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import {
  getEbayUserToken,
  fetchSingleEbayListing,
  fetchEbayOrderForListing
} from './tokenHelper.js';
import { invalidateEbayListingsCache } from './listingsCache.js';
import {
  SYNC_OPERATIONS,
  OUTPOST_ONLY_SET,
  EBAY_AUTHORITATIVE_SET,
  checkDuplicateItemConflicts,
  sha256Hex,
  verifyPreviewToken,
  valuesEqual
} from '../../utils/syncModel.js';
import {
  resolveActor,
  createOperationId,
  buildAuditStatement,
  writeSyncAudit,
  findIdempotentAudit,
  extractIdempotencyKey
} from '../../utils/syncAudit.js';
import {
  parseAttributesObject,
  buildOutpostComparableState,
  buildEbayComparableState,
  fetchLiveEbayState,
  computeSideHashes,
  buildPullPreview,
  PULL_ALLOWED_DIRECT_FIELDS
} from '../../utils/syncPreview.js';
import { advanceBaselineSafe, isValidSnapshotField } from '../../utils/syncSnapshot.js';
import { buildOutpostFieldUpdateStatements } from './sync-apply.js';

/**
 * POST /api/ebay/sync-item (deprecated pull alias for "Pull from eBay")
 *
 * Direction: eBay -> Outpost (Pull from eBay).
 * Safeguards enforced:
 *   - NEVER overwrites Outpost-only fields (floor, min_sell_price, cost, target_net, notes, storage).
 *   - NEVER overwrites shared fields (cert_number, authenticator, title, price, aspects, photos)
 *     unless explicitly requested in `selected_fields`.
 *   - NEVER auto-marks an item Sold, NEVER creates a sale, NEVER invents a price/date, and
 *     NEVER silently deletes an existing sale record. Status/sale mismatches become conflicts
 *     and park a PENDING_SALE_MATCH alert awaiting explicit real sale confirmation.
 *   - Supports `dry_run: true` returning the unified diff shape + `preview_token`.
 *   - Verifies `preview_token` when supplied (409 + fresh diff if stale), checks `idempotency_key`,
 *     blocks duplicates (cert, listing ID, SKU), and writes append-only `sync_audit` records.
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
    if (!itemId) return err('item_id is required', 400);

    const dryRun = body.dry_run === true;
    const previewToken = typeof body.preview_token === 'string' ? body.preview_token.trim() : '';
    const idempotencyKey = extractIdempotencyKey(request, body);
    const requestedSelected = Array.isArray(body.selected_fields)
      ? Array.from(new Set(body.selected_fields.map(f => String(f || '').trim()).filter(Boolean)))
      : null;

    if (requestedSelected) {
      const forbidden = requestedSelected.filter(f => OUTPOST_ONLY_SET.has(f));
      if (forbidden.length > 0) {
        return err(`Cannot overwrite Outpost-only field(s) on pull: ${forbidden.join(', ')}`, 400);
      }
    }

    const item = await env.DB.prepare(
      'SELECT * FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(itemId, payload.userId).first();
    if (!item) return err('Item not found', 404);

    // Duplicate record guard (blocks pull until resolved)
    const dupCheck = await checkDuplicateItemConflicts(env.DB, payload.userId, item);
    if (dupCheck.blocked && !dryRun) {
      return ok({
        success: false,
        code: 'DUPLICATE_RECORD_BLOCKED',
        error: dupCheck.conflicts.map(c => c.message).join(' '),
        conflicts: dupCheck.conflicts
      }, 409);
    }

    let targetListingId = body.ebay_listing_id || item.ebay_listing_id;
    let sharesBundleListing = false;
    if (targetListingId && targetListingId !== item.ebay_listing_id) {
      const existingListing = await env.DB.prepare(
        'SELECT id, sku, item_name, status, user_id, bundle_parent_id FROM auction_items WHERE ebay_listing_id = ? AND id != ? LIMIT 1'
      ).bind(targetListingId, itemId).first();
      if (existingListing && existingListing.user_id === payload.userId &&
          (item.bundle_parent_id === existingListing.id || existingListing.bundle_parent_id === itemId)) {
        sharesBundleListing = true;
      } else if (existingListing) {
        if (existingListing.user_id === payload.userId) {
          return err(
            `eBay listing #${targetListingId} is already linked to item "${existingListing.item_name}" (${existingListing.sku || existingListing.id}, status: ${existingListing.status}). Please unlink it first.`,
            400
          );
        }
        return err(`eBay listing #${targetListingId} is already linked to another item.`, 400);
      }
    }

    const payloadHash = await sha256Hex({
      direction: 'pull',
      item_id: itemId,
      ebay_listing_id: targetListingId || null,
      selected_fields: requestedSelected ? [...requestedSelected].sort() : 'ebay_authoritative_default'
    });

    if (!dryRun && idempotencyKey) {
      const idem = await findIdempotentAudit(env, payload.userId, SYNC_OPERATIONS.PULL_FROM_EBAY, idempotencyKey, payloadHash);
      if (idem.status === 'mismatch') {
        return ok({
          success: false,
          code: 'IDEMPOTENCY_KEY_CONFLICT',
          error: 'idempotency_key was already used with a different payload.',
          operation_id: idem.row.operation_id
        }, 409);
      }
      if (idem.status === 'replay') {
        return ok({
          success: true,
          operation: SYNC_OPERATIONS.PULL_FROM_EBAY,
          direction: 'pull',
          no_changes: true,
          idempotent_replay: true,
          operation_id: idem.row.operation_id,
          message: 'No changes required: idempotent replay of an already-applied Pull from eBay.'
        });
      }
    }

    let accessToken;
    try {
      accessToken = await getEbayUserToken(env, payload.userId);
    } catch (e) {
      console.error('[sync-item] eBay authentication failed:', e);
      if (e?.statusCode === 503) return err(e.message, 503);
      return err('eBay authentication failed. Please reconnect your eBay account.', 401);
    }

    const campaignCache = new Map();
    let orderData = null;
    let liveListing = null;
    let liveInvState = { liveInventory: null, liveOffer: null };

    if (targetListingId) {
      try {
        liveListing = await fetchSingleEbayListing(env, accessToken, targetListingId, campaignCache);
      } catch (e) {
        console.warn('[sync-item] fetchSingleEbayListing warning:', e?.message || e);
      }
      try {
        liveInvState = await fetchLiveEbayState(env, accessToken, { ...item, ebay_listing_id: targetListingId });
      } catch (e) {
        console.warn('[sync-item] fetchLiveEbayState warning:', e?.message || e);
      }
    }

    try {
      orderData = await fetchEbayOrderForListing(
        env,
        accessToken,
        targetListingId,
        item.sku || liveListing?.sku,
        item.item_name || liveListing?.title
      );
    } catch (fetchErr) {
      console.warn('[sync-item] Order lookup exception:', fetchErr?.message || fetchErr);
    }

    const preview = await buildPullPreview({
      env,
      userId: payload.userId,
      actor,
      item,
      liveInventory: liveInvState.liveInventory,
      liveOffer: liveInvState.liveOffer,
      fallbackListing: liveListing,
      selectedFields: requestedSelected
    });

    if (dryRun) {
      return ok({
        ...preview,
        dry_run: true,
        deprecated_alias: 'POST /api/ebay/sync-item is a pull alias for Pull from eBay. Prefer POST /api/ebay/sync-preview + POST /api/ebay/sync-apply.',
        liveListing,
        pendingOrder: orderData || null
      });
    }

    // If caller supplied preview_token, enforce stale-preview guard strictly
    if (previewToken) {
      const attrsParsed = parseAttributesObject(item.attributes);
      const outpostState = buildOutpostComparableState(item, attrsParsed.value);
      const ebayState = buildEbayComparableState(liveInvState.liveInventory, liveInvState.liveOffer, liveListing);
      const { outpostHash, ebayHash } = await computeSideHashes(outpostState, ebayState);
      const verified = await verifyPreviewToken(env, previewToken, {
        user_id: payload.userId,
        item_id: item.id,
        actor,
        operation: SYNC_OPERATIONS.PULL_FROM_EBAY,
        outpost_hash: outpostHash,
        ebay_hash: ebayHash
      });
      if (!verified.ok) {
        return ok({
          success: false,
          code: verified.code,
          error: verified.error,
          diff: preview.fields,
          preview_token: preview.preview_token,
          fresh_preview: preview
        }, 409);
      }
    }

    // TUBR safeguard: detect ended/sold/order conflicts without modifying status or auction_sales
    const hasOrder = Boolean(orderData && orderData.orderId);
    const qtySold = Number(liveListing?.quantity_sold ?? liveInvState.liveOffer?.listing?.soldQuantity ?? 0);
    const rawStatus = String(liveListing?.raw_status || liveListing?.status || liveInvState.liveOffer?.listing?.listingStatus || '').toUpperCase();
    const ebayEndedOrSold = hasOrder || qtySold > 0 || ['ENDED', 'COMPLETED', 'UNSOLD', 'OUT_OF_STOCK'].includes(rawStatus);
    const ebayEndedUnsold = ebayEndedOrSold && !hasOrder && qtySold === 0;
    const itemSoldConflict = item.status === 'Sold' && (!ebayEndedOrSold || ebayEndedUnsold);

    let alertId = null;
    if ((ebayEndedOrSold && item.status !== 'Sold') || itemSoldConflict) {
      const existingAlert = await env.DB.prepare(
        `SELECT id FROM auction_market_alerts WHERE user_id = ? AND item_id = ? AND alert_type = 'PENDING_SALE_MATCH' AND is_read = 0 LIMIT 1`
      ).bind(payload.userId, item.id).first().catch(() => null);
      if (existingAlert?.id) {
        alertId = existingAlert.id;
      } else {
        alertId = `alt_${crypto.randomUUID()}`;
        const realPrice = Number(orderData?.lineItemCost || orderData?.salePrice || 0);
        await env.DB.prepare(`
          INSERT INTO auction_market_alerts (id, user_id, item_id, alert_type, old_value, new_value, percentage_change, is_read, created_at)
          VALUES (?, ?, ?, 'PENDING_SALE_MATCH', ?, ?, ?, 0, datetime('now'))
        `).bind(
          alertId,
          payload.userId,
          item.id,
          Number(item.current_list_price || 0),
          realPrice,
          0
        ).run().catch(() => {});
      }
    }

    // Apply ONLY eBay-authoritative fields by default (plus any explicitly chosen shared fields)
    // Outpost-only fields (min_sell_price, suggested_list_price, floor, cost, target_net, notes, storage)
    // and shared cert/title/price fields are NEVER overwritten without explicit selection.
    const attrsParsed = parseAttributesObject(item.attributes);
    const outpostState = buildOutpostComparableState(item, attrsParsed.value);
    const ebayState = buildEbayComparableState(liveInvState.liveInventory, liveInvState.liveOffer, liveListing);

    const fieldsToApply = requestedSelected
      ? requestedSelected.filter(f => PULL_ALLOWED_DIRECT_FIELDS.has(f) && !OUTPOST_ONLY_SET.has(f))
      : Array.from(EBAY_AUTHORITATIVE_SET).filter(f => f !== 'quantity_sold' && PULL_ALLOWED_DIRECT_FIELDS.has(f));

    const fieldValuesMap = {};
    const changes = [];

    for (const field of fieldsToApply) {
      if (sharesBundleListing && field === 'ebay_listing_id') continue;
      // Never overwrite linked ebay_listing_id with null or empty from a failed lookup
      const ebVal = ebayState[field];
      if (ebVal === null || ebVal === undefined) continue;
      const opVal = outpostState[field] ?? null;
      if (valuesEqual(opVal, ebVal)) continue;
      fieldValuesMap[field] = ebVal;
      changes.push({ field, before: opVal, after: ebVal });
    }

    // Link explicit targetListingId if caller explicitly passed a new one on an unlinked item
    if (!sharesBundleListing && body.ebay_listing_id && !item.ebay_listing_id && !fieldValuesMap.ebay_listing_id) {
      fieldValuesMap.ebay_listing_id = String(body.ebay_listing_id).trim();
      changes.push({ field: 'ebay_listing_id', before: null, after: fieldValuesMap.ebay_listing_id });
    }

    const operationId = createOperationId('pull');
    const stmts = changes.length > 0
      ? buildOutpostFieldUpdateStatements(env.DB, payload.userId, item, attrsParsed, fieldValuesMap)
      : [];

    const hasConflict = Boolean(preview.sale_conflict || itemSoldConflict || preview.conflicts.length > 0);
    const resultStatus = changes.length > 0 ? 'applied' : (hasConflict ? 'conflict' : 'no_changes');

    stmts.push(
      buildAuditStatement(env.DB, {
        operation_id: operationId,
        phase: 'single',
        user_id: payload.userId,
        item,
        actor,
        operation: SYNC_OPERATIONS.PULL_FROM_EBAY,
        direction: 'ebay_to_outpost',
        route: '/api/ebay/sync-item',
        ebay_listing_id: ebayState.ebay_listing_id || targetListingId || null,
        ebay_offer_id: ebayState.ebay_offer_id || item.ebay_offer_id || null,
        ebay_inventory_sku: ebayState.ebay_inventory_sku || item.ebay_inventory_sku || null,
        preview_token: previewToken || null,
        idempotency_key: idempotencyKey,
        payload_hash: payloadHash,
        changes,
        result: resultStatus,
        reversible: changes.length > 0,
        irreversible_reason: changes.length === 0 ? 'No Outpost fields changed' : null,
        notes: hasConflict ? 'Status/sale or cert conflict surfaced without auto-modifying status or sales.' : null
      })
    );

    if (typeof env.DB.batch === 'function') {
      await env.DB.batch(stmts);
    } else {
      for (const s of stmts) await s.run();
    }

    // Advance snapshot baseline for applied fields so Reconcile does not re-flag this pull
    if (changes.length > 0) {
      const snapUpdates = changes
        .filter(c => isValidSnapshotField(c.field))
        .map(c => ({ field: c.field, outpostValue: c.after, ebayValue: c.after }));
      if (snapUpdates.length > 0) {
        await advanceBaselineSafe(env.DB, payload.userId, item, snapUpdates, operationId, ebayState._fetch_meta || null);
      }
    }

    const updatedItem = await env.DB.prepare(
      'SELECT * FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(itemId, payload.userId).first();

    await invalidateEbayListingsCache(env.DB, payload.userId).catch(() => {});

    return ok({
      success: true,
      operation: SYNC_OPERATIONS.PULL_FROM_EBAY,
      direction: 'pull',
      operation_id: operationId,
      actor,
      no_changes: changes.length === 0,
      changed: changes.map(c => c.field),
      changes,
      conflict: hasConflict,
      pending_review: Boolean(alertId),
      alert_id: alertId,
      sale_conflict: preview.sale_conflict || (itemSoldConflict ? {
        requires_confirmation: true,
        requires_real_sale_data: false,
        message: 'Outpost says Sold, but eBay listing does not show ended/sold. Existing sale record was NOT deleted.'
      } : null),
      conflicts: preview.conflicts,
      is_sold: false,
      auto_saved: false,
      message: hasConflict
        ? `Pull from eBay surfaced conflict(s) on listing #${targetListingId || 'unlinked'}. No sale was created or deleted; review before confirming.`
        : (changes.length === 0
          ? `Pull from eBay: no authoritative fields changed on listing #${targetListingId || 'unlinked'}.`
          : `Pull from eBay: updated ${changes.map(c => c.field).join(', ')} on listing #${targetListingId || 'unlinked'}. Outpost-only and shared cert fields were protected.`),
      item: updatedItem,
      liveListing,
      pendingOrder: orderData || null,
      preview_token: preview.preview_token
    });
  });
}
