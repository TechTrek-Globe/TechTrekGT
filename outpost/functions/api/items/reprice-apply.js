import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { computePricingFloors, round2 } from '../../utils/auction.js';
import { getEbayUserToken, updateEbayListingPrice, previewEbayPriceCoordination } from '../ebay/tokenHelper.js';
import { getStoredEbayScopes, hasSellInventoryWriteScope } from '../../utils/ebayScopes.js';
import {
  SYNC_OPERATIONS,
  sha256Hex,
  createPreviewToken,
  verifyPreviewToken
} from '../../utils/syncModel.js';
import {
  resolveActor,
  createOperationId,
  writeSyncAudit,
  buildAuditStatement,
  extractEbayError,
  findIdempotentAudit,
  extractIdempotencyKey
} from '../../utils/syncAudit.js';
import { buildLocalDiff } from '../../utils/syncPreview.js';
import { buildAdvanceBaselineStatement } from '../../utils/syncSnapshot.js';

const MAX_BEST_OFFER_PREVIEW_LOOKUPS = 20;

function resolvePriceFailureNextStep(verbatimErr, failureCode = null) {
  if (failureCode === 'EBAY_PRICE_NOT_PERSISTED') {
    return 'eBay accepted the request but the live listing did not show the new price. Outpost was not changed. Refresh the preview and retry, or review the listing on eBay before trying again.';
  }
  const errId = Number(verbatimErr?.error_id || 0);
  if (errId === 25016) {
    return 'Retry with the minimal offer price update (bulk_update_price_quantity), or open Adopt listing preview to review description sync.';
  }
  if (errId === 25019) {
    return 'This listing restricts catalog product detail changes on eBay. Use the minimal price update path instead of a full offer replacement.';
  }
  if (errId === 25002) {
    return 'eBay rejected the new BIN price because the listing has Best Offer Auto Accept set at or above the new Buy It Now price. Adopt the listing in place so Outpost can lower the Best Offer Auto Accept price below the Buy It Now price in the same update, then retry with a fresh preview.';
  }
  return 'Review the reported eBay error/field and retry with a fresh preview.';
}

/**
 * Reads the stored eBay baseline snapshot for a price field status without writing anything.
 * Snapshot values are stored normalized (price in integer cents).
 */
async function readBaselinePriceStatus(env, userId, itemId, localPrice) {
  try {
    const row = await env.DB.prepare(
      'SELECT ebay_snapshot_json FROM ebay_sync_snapshots WHERE user_id = ? AND item_id = ?'
    ).bind(userId, itemId).first();
    if (!row?.ebay_snapshot_json) {
      return { status: 'not_compared', baseline_present: false };
    }
    let snap = null;
    try {
      snap = JSON.parse(row.ebay_snapshot_json);
    } catch (_) {
      snap = null;
    }
    const ebayCents = Number(snap?.current_list_price);
    const localCents = Math.round(Number(localPrice ?? 0) * 100);
    if (snap == null || !Number.isFinite(ebayCents)) {
      return { status: 'not_compared', baseline_present: true };
    }
    return {
      status: ebayCents === localCents ? 'in_sync' : 'differs',
      baseline_present: true
    };
  } catch (_) {
    return { status: 'not_compared', baseline_present: false };
  }
}

async function mintRepricePreviewToken(env, { userId, itemId, actor, oldPrice, newPrice, listingId }) {
  const payloadHash = await sha256Hex({ item_id: String(itemId), new_price: Number(newPrice) });
  const outpostHash = await sha256Hex({ item_id: String(itemId), old_price: Number(oldPrice) });
  const ebayHash = await sha256Hex({ item_id: String(itemId), old_price: Number(oldPrice), listing_id: listingId || null });
  return createPreviewToken(env, {
    item_id: String(itemId),
    user_id: String(userId),
    actor,
    direction: 'push',
    operation: SYNC_OPERATIONS.REPRICE_APPLY,
    payload_hash: payloadHash,
    selected_fields: ['current_list_price'],
    outpost_hash: outpostHash,
    ebay_hash: ebayHash
  });
}

/**
 * POST /api/items/reprice-apply
 *
 * Applies batch markdown price revisions to listed items with server-side break-even
 * floor enforcement, preview_token verification, fresh retry tokens, and minimal
 * bulk_update_price_quantity writes. Supports `dry_run: true` returning signed preview
 * tokens and the unified diff shape.
 *
 * Failure integrity (no buried failures):
 *   - When an item is linked to eBay and `sync_ebay !== false`, writes an `intent` audit row,
 *     pushes the price to eBay FIRST, and only commits the D1 price + `outcome` audit row if
 *     the eBay push succeeds. If eBay rejects the price update, the local D1 price stays
 *     unchanged, the failure is audited with the eBay error verbatim, and the response surfaces
 *     exact error code/message/field, unchanged_note, next_step, and a fresh retry_preview_token.
 */
export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const correlation_id = crypto.randomUUID();
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const actor = resolveActor(request);

    const body = await request.json().catch(() => ({}));
    const candidateList = Array.isArray(body.items) ? body.items : [];
    const dryRun = body.dry_run === true;
    const strictFloor = body.strict_floor === true;
    const idempotencyKey = extractIdempotencyKey(request, body);

    if (candidateList.length === 0) {
      return err('No items provided for repricing', 400);
    }
    if (candidateList.length > 100) {
      return err('Cannot reprice more than 100 items per batch', 400);
    }

    console.log(JSON.stringify({
      scope: 'reprice_apply',
      correlation_id,
      actor,
      dry_run: dryRun,
      count: candidateList.length
    }));

    let ebayAccessToken = null;
    let ebayTokenAttempted = false;
    const getEbayAccessToken = async () => {
      if (ebayTokenAttempted) return ebayAccessToken;
      ebayTokenAttempted = true;
      try {
        ebayAccessToken = await getEbayUserToken(env, payload.userId);
      } catch (_) {
        ebayAccessToken = null;
      }
      return ebayAccessToken;
    };
    if (!dryRun) {
      await getEbayAccessToken();
    }

    const results = [];
    const previewTokens = {};
    let updatedCount = 0;
    let failedCount = 0;
    let ebayWriteScopeOk = null;
    let bestOfferPreviewLookups = 0;

    for (const entry of candidateList) {
      const itemId = String(entry.id || '').trim();
      if (!itemId) continue;

      const targetPrice = Number(entry.suggested_price);
      if (isNaN(targetPrice) || targetPrice <= 0) {
        failedCount++;
        results.push({ id: itemId, success: false, code: 'INVALID_PRICE', field: 'suggested_price', error: 'Invalid suggested price' });
        continue;
      }

      const item = await env.DB.prepare(`
        SELECT id, user_id, item_name, sku, ebay_offer_id, ebay_inventory_sku,
               current_list_price, original_list_price, min_sell_price, floor_price, true_total_cost,
               est_shipping_cost, buyer_shipping_cost, platform_flat_fee, platform_fee_pct, boost_pct,
               ebay_promoted_rate, reprice_locked, ebay_listing_id, status, bundle_parent_id,
               COALESCE((SELECT SUM(bc.true_total_cost) FROM auction_items bc WHERE bc.bundle_parent_id = auction_items.id AND bc.user_id = auction_items.user_id), 0) AS bundle_children_cost
        FROM auction_items
        WHERE id = ? AND user_id = ?
      `).bind(itemId, payload.userId).first();

      if (!item) {
        failedCount++;
        results.push({ id: itemId, success: false, code: 'ITEM_NOT_FOUND', error: 'Item not found' });
        continue;
      }
      if (item.bundle_parent_id) {
        failedCount++;
        results.push({ id: itemId, success: false, code: 'BUNDLE_CHILD_LOCKED', error: 'Item is tied to a bundle parent' });
        continue;
      }
      if (item.status !== 'Listed') {
        failedCount++;
        results.push({ id: itemId, success: false, code: 'ITEM_NOT_LISTED', error: 'Item is not actively listed' });
        continue;
      }
      if (item.reprice_locked) {
        failedCount++;
        results.push({ id: itemId, success: false, code: 'REPRICE_LOCKED', error: 'Item is locked against repricing' });
        continue;
      }

      const totalCost = Number(item.true_total_cost || 0) + Number(item.bundle_children_cost || 0);
      const estShippingCost = Number(item.est_shipping_cost || 0);
      const buyerShippingCost = Math.max(0, Number(item.buyer_shipping_cost || 0));
      const platformFlatFee = Number(item.platform_flat_fee || 0);
      const platformFeePct = Number(item.platform_fee_pct || 0);
      const boostPct = Number(item.boost_pct ?? item.ebay_promoted_rate ?? 0);

      const floorCalc = computePricingFloors({
        true_total_cost: totalCost,
        est_shipping_cost: estShippingCost,
        platform_flat_fee: platformFlatFee,
        platform_fee_pct: platformFeePct,
        boost_pct: boostPct,
        target_margin_pct: 0
      });
      const floorWithBuyerShipCalc = computePricingFloors({
        true_total_cost: totalCost,
        est_shipping_cost: estShippingCost,
        buyer_shipping_cost: buyerShippingCost,
        platform_flat_fee: platformFlatFee,
        platform_fee_pct: platformFeePct,
        boost_pct: boostPct,
        target_margin_pct: 0
      });
      const storedMinFloor = Number(item.min_sell_price || 0);
      const grossFloor = round2(floorCalc.min_sell_price ?? 0);
      const netOfBuyerShippingFloor = round2(floorWithBuyerShipCalc.min_sell_price ?? 0);
      const breakEvenFloor = round2(Math.max(grossFloor, storedMinFloor > 0 ? storedMinFloor : 0));
      const floorDelta = round2(breakEvenFloor - netOfBuyerShippingFloor);
      const hasBasisShift = buyerShippingCost > 0 && Math.abs(floorDelta) >= 0.01;
      const floorBasis = {
        enforced_basis: storedMinFloor > grossFloor ? 'stored_min_sell_price' : 'gross_no_buyer_shipping_offset',
        enforced_label: 'Enforced gross/target-margin floor (no buyer shipping offset)',
        net_estimate_label: 'Net-of-buyer-shipping estimate',
        enforced_floor: breakEvenFloor,
        gross_floor_no_shipping_offset: grossFloor,
        stored_min_sell_price: storedMinFloor > 0 ? round2(storedMinFloor) : null,
        net_floor_with_buyer_shipping: netOfBuyerShippingFloor,
        buyer_shipping_cost: round2(buyerShippingCost),
        est_shipping_cost: round2(estShippingCost),
        true_total_cost: round2(totalCost),
        platform_flat_fee: round2(platformFlatFee),
        platform_fee_pct: platformFeePct,
        boost_pct: boostPct,
        difference: floorDelta,
        has_basis_shift: hasBasisShift,
        explanation: hasBasisShift
          ? `Server enforces $${breakEvenFloor.toFixed(2)} as the gross/target-margin floor (no buyer shipping offset, matching stored min sell price). Separately, the net-of-buyer-shipping estimate ($${buyerShippingCost.toFixed(2)} buyer-paid shipping net of ${(platformFeePct * 100).toFixed(2)}% fee) is $${netOfBuyerShippingFloor.toFixed(2)} (+$${Math.abs(floorDelta).toFixed(2)} difference).`
          : `Server enforces $${breakEvenFloor.toFixed(2)} gross/target-margin floor (no buyer shipping offset difference).`
      };
      const oldPrice = Number(item.current_list_price || 0);

      if (strictFloor && breakEvenFloor > 0 && targetPrice < breakEvenFloor - 0.005) {
        return ok({
          success: false,
          code: 'PRICE_BELOW_FLOOR',
          field: 'suggested_price',
          error: `Proposed price ($${targetPrice.toFixed(2)}) is below the floor ($${breakEvenFloor.toFixed(2)}).`,
          unchanged_note: `Outpost price ($${oldPrice.toFixed(2)}) and live eBay listing were not changed.`,
          next_step: `Use $${breakEvenFloor.toFixed(2)} or higher, or update the item floor price first.`,
          correlation_id
        }, 422);
      }

      const safePrice = round2(Math.max(targetPrice, breakEvenFloor));
      const floorClamped = safePrice > round2(targetPrice) + 0.001;
      const originalPrice = item.original_list_price != null ? item.original_list_price : oldPrice;
      const repriceTier = entry.tier || null;
      const changes = oldPrice !== safePrice
        ? [{ field: 'current_list_price', before: oldPrice, after: safePrice }]
        : [];

      if (dryRun) {
        // Read-only Best Offer preview: never mutates eBay or D1 and never writes a baseline.
        let bestOfferPreview = null;
        if (entry.sync_ebay !== false && item.ebay_listing_id) {
          if (bestOfferPreviewLookups >= MAX_BEST_OFFER_PREVIEW_LOOKUPS) {
            const limitReason = `Best Offer lookup skipped (batch preview limit of ${MAX_BEST_OFFER_PREVIEW_LOOKUPS} reached). Review this item individually to verify thresholds.`;
            bestOfferPreview = {
              offer_id: item.ebay_offer_id || null,
              sku: item.ebay_inventory_sku || item.sku || null,
              live_price: null,
              status: 'unavailable',
              best_offer_enabled: null,
              auto_accept_price: null,
              proposed_auto_accept_price: null,
              auto_decline_price: null,
              proposed_auto_decline_price: null,
              will_adjust_auto_accept: false,
              will_adjust_auto_decline: false,
              listing_description_present: false,
              coordination_supported: false,
              blocked_reason: limitReason,
              unavailable_reason: limitReason
            };
          } else {
            const previewTokenValue = await getEbayAccessToken();
            if (previewTokenValue) {
              bestOfferPreviewLookups++;
              bestOfferPreview = await previewEbayPriceCoordination(env, previewTokenValue, {
                listingId: item.ebay_listing_id,
                skuHint: item.ebay_inventory_sku || item.sku || null,
                offerId: item.ebay_offer_id || null,
                newPrice: safePrice
              });
            } else {
              const tokenReason = 'eBay account connection unavailable; live Best Offer thresholds could not be verified.';
              bestOfferPreview = {
                offer_id: item.ebay_offer_id || null,
                sku: item.ebay_inventory_sku || item.sku || null,
                live_price: null,
                status: 'unavailable',
                best_offer_enabled: null,
                auto_accept_price: null,
                proposed_auto_accept_price: null,
                auto_decline_price: null,
                proposed_auto_decline_price: null,
                will_adjust_auto_accept: false,
                will_adjust_auto_decline: false,
                listing_description_present: false,
                coordination_supported: false,
                blocked_reason: tokenReason,
                unavailable_reason: tokenReason
              };
            }
          }
        }
        const previewToken = await mintRepricePreviewToken(env, {
          userId: payload.userId,
          itemId,
          actor,
          oldPrice,
          newPrice: safePrice,
          listingId: item.ebay_listing_id || null
        });
        previewTokens[itemId] = previewToken;
        results.push({
          id: itemId,
          success: true,
          dry_run: true,
          old_price: oldPrice,
          new_price: safePrice,
          requested_price: round2(targetPrice),
          floor_clamped: floorClamped,
          break_even_floor: breakEvenFloor,
          floor_basis: floorBasis,
          tier: repriceTier,
          ebay_listing_id: item.ebay_listing_id || null,
          preview_token: previewToken,
          best_offer_auto_accept: bestOfferPreview,
          diff: buildLocalDiff(
            { current_list_price: oldPrice, reprice_tier: item.reprice_tier || null },
            { current_list_price: safePrice, reprice_tier: repriceTier },
            ['current_list_price', 'reprice_tier'],
            entry.sync_ebay !== false && item.ebay_listing_id ? 'outpost_to_ebay' : 'local_only'
          )
        });
        continue;
      }

      // Optional idempotency replay check
      const itemIdempKey = entry.idempotency_key || idempotencyKey || null;
      if (itemIdempKey) {
        const replay = await findIdempotentAudit(env.DB, payload.userId, SYNC_OPERATIONS.REPRICE_APPLY, itemIdempKey).catch(() => null);
        if (replay && replay.result === 'applied') {
          results.push({
            id: itemId,
            operation_id: replay.operation_id,
            success: true,
            replayed: true,
            old_price: oldPrice,
            new_price: oldPrice,
            break_even_floor: breakEvenFloor,
            tier: repriceTier,
            ebay_listing_id: item.ebay_listing_id || null,
            ebay_sync_status: 'replayed'
          });
          updatedCount++;
          continue;
        }
      }

      // Verify submitted preview_token when provided (reject stale/mismatched tokens with fresh retry token)
      const submittedToken =
        entry.preview_token ||
        (candidateList.length === 1 ? body.preview_token : null) ||
        (body.preview_tokens && typeof body.preview_tokens === 'object' ? body.preview_tokens[itemId] : null) ||
        null;
      if (submittedToken) {
        const payloadHash = await sha256Hex({ item_id: String(itemId), new_price: Number(safePrice) });
        const outpostHash = await sha256Hex({ item_id: String(itemId), old_price: Number(oldPrice) });
        const ebayHash = await sha256Hex({ item_id: String(itemId), old_price: Number(oldPrice), listing_id: item.ebay_listing_id || null });
        const verified = await verifyPreviewToken(env, submittedToken, {
          user_id: String(payload.userId),
          item_id: String(itemId),
          actor,
          direction: 'push',
          operation: SYNC_OPERATIONS.REPRICE_APPLY,
          payload_hash: payloadHash,
          selected_fields: ['current_list_price'],
          outpost_hash: outpostHash,
          ebay_hash: ebayHash
        });
        if (!verified.ok) {
          const freshToken = await mintRepricePreviewToken(env, {
            userId: payload.userId,
            itemId,
            actor,
            oldPrice,
            newPrice: safePrice,
            listingId: item.ebay_listing_id || null
          });
          return ok({
            success: false,
            code: verified.code || 'STALE_PREVIEW_TOKEN',
            field: 'preview_token',
            error: verified.error || 'Price preview expired or item price changed before apply.',
            unchanged_note: `Outpost price ($${oldPrice.toFixed(2)}) and live eBay listing${item.ebay_listing_id ? ` #${item.ebay_listing_id}` : ''} were not changed.`,
            next_step: 'A fresh preview token has been loaded. Review the price and click Retry.',
            retry_preview_token: freshToken,
            preview_token: freshToken,
            correlation_id
          }, 409);
        }
      }

      const operationId = createOperationId('reprice');
      const shouldSyncEbay = Boolean(entry.sync_ebay !== false && item.ebay_listing_id && ebayAccessToken);
      let ebaySyncStatus = 'skipped';
      let ebayMessage = null;
      let readBackPrice = null;
      let coordinatedBestOffer = null;

      if (shouldSyncEbay) {
        if (ebayWriteScopeOk === null) {
          const storedScopes = await getStoredEbayScopes(env, payload.userId);
          ebayWriteScopeOk = storedScopes != null && hasSellInventoryWriteScope(storedScopes);
        }
        if (!ebayWriteScopeOk) {
          return ok({
            success: false,
            error: 'eBay write permission required. Please reconnect eBay in Settings > Integrations.',
            code: 'EBAY_WRITE_SCOPE_REQUIRED',
            correlation_id
          }, 403);
        }

        // Write INTENT audit before external eBay price push
        await writeSyncAudit(env, {
          operation_id: operationId,
          phase: 'intent',
          user_id: payload.userId,
          item,
          actor,
          operation: SYNC_OPERATIONS.REPRICE_APPLY,
          direction: 'outpost_to_ebay',
          route: '/api/items/reprice-apply',
          preview_token: submittedToken || null,
          idempotency_key: itemIdempKey,
          changes,
          result: 'pending',
          reversible: false,
          irreversible_reason: 'Pending eBay confirmation'
        }).catch(() => {});

        try {
          const ebayResult = await updateEbayListingPrice(
            env,
            ebayAccessToken,
            item.ebay_listing_id,
            safePrice,
            item.ebay_inventory_sku || item.sku || null,
            { correlationId: correlation_id }
          );
          ebaySyncStatus = 'success';
          ebayMessage = ebayResult.message;
          readBackPrice = ebayResult.read_back_price != null ? Number(ebayResult.read_back_price) : safePrice;
          coordinatedBestOffer = ebayResult.coordinated_best_offer || null;
        } catch (ebayErr) {
          // Do NOT commit the D1 price or advance the baseline when eBay push or read-back fails.
          const isReadBackFailure = String(ebayErr?.code || '') === 'EBAY_PRICE_NOT_PERSISTED';
          const rawExtracted = extractEbayError(ebayErr);
          const verbatimErr = isReadBackFailure
            ? { ...rawExtracted, error_id: null, code: 'EBAY_PRICE_NOT_PERSISTED' }
            : rawExtracted;
          const errId = verbatimErr?.error_id || null;
          const field = verbatimErr?.field || null;
          const retryToken = await mintRepricePreviewToken(env, {
            userId: payload.userId,
            itemId,
            actor,
            oldPrice,
            newPrice: safePrice,
            listingId: item.ebay_listing_id || null
          });
          await writeSyncAudit(env, {
            operation_id: operationId,
            phase: 'outcome',
            user_id: payload.userId,
            item,
            actor,
            operation: SYNC_OPERATIONS.REPRICE_APPLY,
            direction: 'outpost_to_ebay',
            route: '/api/items/reprice-apply',
            preview_token: submittedToken || null,
            idempotency_key: itemIdempKey,
            changes,
            result: 'failed',
            ebay_error: verbatimErr,
            reversible: false,
            irreversible_reason: 'eBay price push failed; Outpost price was not changed.'
          }).catch(() => {});
          const unchangedNote = isReadBackFailure
            ? `Outpost price ($${oldPrice.toFixed(2)}) was not changed. eBay listing #${item.ebay_listing_id} read back ${ebayErr?.ebay_read_back_price != null ? `$${Number(ebayErr.ebay_read_back_price).toFixed(2)}` : 'no price'} instead of $${safePrice.toFixed(2)}.`
            : `Outpost price ($${oldPrice.toFixed(2)}) and live eBay listing #${item.ebay_listing_id} were not changed.`;
          const nextStep = resolvePriceFailureNextStep(verbatimErr, isReadBackFailure ? 'EBAY_PRICE_NOT_PERSISTED' : null);
          const formattedError = isReadBackFailure
            ? (ebayErr.message || 'eBay price read-back did not match the requested price.')
            : (errId
              ? `eBay Error ${errId}: ${verbatimErr?.message || ebayErr.message || 'Price update rejected'}${field && !String(verbatimErr?.message || '').toLowerCase().includes(String(field).toLowerCase()) ? ` (field: ${field})` : ''}`
              : (ebayErr.message || 'eBay price push failed; local price was not modified.'));
          const failureBaseline = await readBaselinePriceStatus(env, payload.userId, itemId, oldPrice);
          failedCount++;
          results.push({
            id: itemId,
            operation_id: operationId,
            success: false,
            code: isReadBackFailure ? 'EBAY_PRICE_NOT_PERSISTED' : (errId ? `EBAY_${errId}` : 'EBAY_PRICE_UPDATE_FAILED'),
            field,
            old_price: oldPrice,
            new_price: oldPrice,
            attempted_price: safePrice,
            break_even_floor: breakEvenFloor,
            tier: repriceTier,
            ebay_listing_id: item.ebay_listing_id,
            ebay_sync_status: 'failed',
            ebay_error: verbatimErr,
            error: formattedError,
            unchanged_note: unchangedNote,
            next_step: nextStep,
            retry_preview_token: retryToken,
            baseline_present: failureBaseline.baseline_present,
            baseline_advanced: false,
            field_sync_status: { current_list_price: failureBaseline.status }
          });
          continue;
        }
      }

      // Commit D1 price update + audit record atomically in ONE transaction
      const updateStmt = env.DB.prepare(`
        UPDATE auction_items SET
          current_list_price = ?,
          original_list_price = COALESCE(original_list_price, ?),
          last_repriced_at = datetime('now'),
          reprice_tier = ?,
          updated_at = datetime('now')
        WHERE id = ? AND user_id = ?
      `).bind(safePrice, originalPrice, repriceTier, itemId, payload.userId);

      const auditStmt = buildAuditStatement(env.DB, {
        operation_id: operationId,
        phase: shouldSyncEbay ? 'outcome' : 'single',
        user_id: payload.userId,
        item,
        actor,
        operation: SYNC_OPERATIONS.REPRICE_APPLY,
        direction: shouldSyncEbay ? 'outpost_to_ebay' : 'local_only',
        route: '/api/items/reprice-apply',
        preview_token: submittedToken || null,
        idempotency_key: itemIdempKey,
        changes,
        result: changes.length === 0 ? 'no_changes' : 'applied',
        reversible: changes.length > 0
      });

      let baselineStmt = null;
      if (shouldSyncEbay && ebaySyncStatus === 'success') {
        try {
          baselineStmt = await buildAdvanceBaselineStatement(
            env.DB,
            payload.userId,
            item,
            [{ field: 'current_list_price', outpostValue: safePrice, ebayValue: readBackPrice ?? safePrice }],
            operationId
          );
        } catch (baselineErr) {
          console.warn(JSON.stringify({
            scope: 'reprice_apply',
            correlation_id,
            item_id: itemId,
            outcome: 'baseline_advance_skipped',
            reason: String(baselineErr?.message || baselineErr)
          }));
          baselineStmt = null;
        }
      }

      // Item price, audit outcome, and baseline advance commit atomically in ONE transaction.
      const commitStatements = [updateStmt, auditStmt];
      if (baselineStmt) commitStatements.push(baselineStmt);
      try {
        if (typeof env.DB.batch === 'function') {
          await env.DB.batch(commitStatements);
        } else {
          for (const stmt of commitStatements) {
            await stmt.run();
          }
        }
      } catch (commitErr) {
        console.error(JSON.stringify({
          scope: 'reprice_apply',
          correlation_id,
          item_id: itemId,
          outcome: 'd1_commit_failed',
          reason: String(commitErr?.message || commitErr)
        }));
        const rollbackBaseline = await readBaselinePriceStatus(env, payload.userId, itemId, oldPrice);
        failedCount++;
        results.push({
          id: itemId,
          operation_id: operationId,
          success: false,
          code: 'D1_COMMIT_FAILED',
          field: 'current_list_price',
          old_price: oldPrice,
          new_price: oldPrice,
          attempted_price: safePrice,
          break_even_floor: breakEvenFloor,
          tier: repriceTier,
          ebay_listing_id: item.ebay_listing_id || null,
          ebay_sync_status: ebaySyncStatus,
          error: `Outpost could not commit the price change: ${commitErr?.message || 'D1 transaction failed'}`,
          unchanged_note: `Outpost price ($${oldPrice.toFixed(2)}) and sync baseline were rolled back; no partial update was committed.`,
          next_step: 'Review the live eBay price and retry with a fresh preview. Outpost did not keep the attempted price.',
          baseline_present: rollbackBaseline.baseline_present,
          baseline_advanced: false,
          field_sync_status: { current_list_price: rollbackBaseline.status }
        });
        continue;
      }

      const successBaseline = (shouldSyncEbay && ebaySyncStatus === 'success')
        ? {
            status: 'in_sync',
            baseline_present: Boolean(baselineStmt),
            baseline_advanced: Boolean(baselineStmt)
          }
        : {
            ...(await readBaselinePriceStatus(env, payload.userId, itemId, safePrice)),
            baseline_advanced: false
          };

      console.log(JSON.stringify({
        scope: 'reprice_apply',
        correlation_id,
        item_id: itemId,
        outcome: 'applied',
        ebay_sync_status: ebaySyncStatus,
        baseline_advanced: successBaseline.baseline_advanced
      }));

      results.push({
        id: itemId,
        operation_id: operationId,
        success: true,
        old_price: oldPrice,
        new_price: safePrice,
        floor_clamped: floorClamped,
        break_even_floor: breakEvenFloor,
        tier: repriceTier,
        ebay_listing_id: item.ebay_listing_id || null,
        ebay_sync_status: ebaySyncStatus,
        ebay_message: ebayMessage,
        best_offer_auto_accept: coordinatedBestOffer
          ? {
              coordinated: true,
              auto_accept_price: coordinatedBestOffer.auto_accept_before,
              proposed_auto_accept_price: coordinatedBestOffer.auto_accept_after,
              auto_decline_price: coordinatedBestOffer.auto_decline_before ?? null,
              proposed_auto_decline_price: coordinatedBestOffer.auto_decline_after ?? null,
              will_adjust_auto_accept: true
            }
          : null,
        baseline_present: successBaseline.baseline_present,
        baseline_advanced: successBaseline.baseline_advanced,
        field_sync_status: { current_list_price: successBaseline.status }
      });
      updatedCount++;
    }

    const firstFailure = results.find(r => r && r.success === false) || null;
    const firstResult = results[0] || null;
    return ok({
      success: dryRun ? true : (failedCount === 0),
      dry_run: dryRun,
      correlation_id,
      updated_count: updatedCount,
      failed_count: failedCount,
      ...(dryRun && results.length === 1 && results[0]?.preview_token ? { preview_token: results[0].preview_token } : {}),
      ...(dryRun && Object.keys(previewTokens).length > 0 ? { preview_tokens: previewTokens } : {}),
      ...(firstResult?.field_sync_status ? { field_sync_status: firstResult.field_sync_status } : {}),
      ...(firstFailure ? {
        code: firstFailure.code || 'EBAY_PRICE_UPDATE_FAILED',
        error: firstFailure.error || 'Price update failed',
        field: firstFailure.field || null,
        ebay_error: firstFailure.ebay_error || null,
        unchanged_note: firstFailure.unchanged_note || 'Outpost price was not changed.',
        next_step: firstFailure.next_step || 'Review the reported error and retry with a fresh preview.',
        retry_preview_token: firstFailure.retry_preview_token || null
      } : {}),
      results
    });
  });
}
