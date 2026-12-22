import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { computePricingFloors, round2 } from '../../utils/auction.js';
import { getEbayUserToken, updateEbayListingPrice } from '../ebay/tokenHelper.js';
import { getStoredEbayScopes, hasSellInventoryWriteScope } from '../../utils/ebayScopes.js';
import { SYNC_OPERATIONS } from '../../utils/syncModel.js';
import {
  resolveActor,
  createOperationId,
  writeSyncAudit,
  buildAuditStatement,
  extractEbayError
} from '../../utils/syncAudit.js';
import { buildLocalDiff } from '../../utils/syncPreview.js';
import { advanceBaselineSafe } from '../../utils/syncSnapshot.js';

/**
 * POST /api/items/reprice-apply
 *
 * Applies batch markdown price revisions to listed items with server-side break-even
 * floor enforcement. Supports `dry_run: true` returning the unified diff shape.
 *
 * Failure integrity (no buried failures):
 *   - When an item is linked to eBay and `sync_ebay !== false`, writes an `intent` audit row,
 *     pushes the price to eBay FIRST, and only commits the D1 price + `outcome` audit row if
 *     the eBay push succeeds. If eBay rejects the price update, the local D1 price stays
 *     unchanged, the failure is audited with the eBay error verbatim, and the response marks
 *     that item `success: false`.
 */
export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const actor = resolveActor(request);

    const body = await request.json().catch(() => ({}));
    const candidateList = Array.isArray(body.items) ? body.items : [];
    const dryRun = body.dry_run === true;

    if (candidateList.length === 0) {
      return err('No items provided for repricing', 400);
    }
    if (candidateList.length > 100) {
      return err('Cannot reprice more than 100 items per batch', 400);
    }

    let ebayAccessToken = null;
    if (!dryRun) {
      try {
        ebayAccessToken = await getEbayUserToken(env, payload.userId);
      } catch (_) {
        ebayAccessToken = null;
      }
    }

    const results = [];
    let updatedCount = 0;
    let failedCount = 0;
    let ebayWriteScopeOk = null;

    for (const entry of candidateList) {
      const itemId = String(entry.id || '').trim();
      if (!itemId) continue;

      const targetPrice = Number(entry.suggested_price);
      if (isNaN(targetPrice) || targetPrice <= 0) {
        failedCount++;
        results.push({ id: itemId, success: false, error: 'Invalid suggested price' });
        continue;
      }

      const item = await env.DB.prepare(`
        SELECT id, user_id, item_name, sku, ebay_offer_id, ebay_inventory_sku,
               current_list_price, original_list_price, true_total_cost,
               est_shipping_cost, platform_flat_fee, platform_fee_pct, boost_pct,
               ebay_promoted_rate, reprice_locked, ebay_listing_id, status, bundle_parent_id,
               COALESCE((SELECT SUM(bc.true_total_cost) FROM auction_items bc WHERE bc.bundle_parent_id = auction_items.id AND bc.user_id = auction_items.user_id), 0) AS bundle_children_cost
        FROM auction_items
        WHERE id = ? AND user_id = ?
      `).bind(itemId, payload.userId).first();

      if (!item) {
        failedCount++;
        results.push({ id: itemId, success: false, error: 'Item not found' });
        continue;
      }
      if (item.bundle_parent_id) {
        failedCount++;
        results.push({ id: itemId, success: false, error: 'Item is tied to a bundle parent' });
        continue;
      }
      if (item.status !== 'Listed') {
        failedCount++;
        results.push({ id: itemId, success: false, error: 'Item is not actively listed' });
        continue;
      }
      if (item.reprice_locked) {
        failedCount++;
        results.push({ id: itemId, success: false, error: 'Item is locked against repricing' });
        continue;
      }

      const floorCalc = computePricingFloors({
        true_total_cost: Number(item.true_total_cost || 0) + Number(item.bundle_children_cost || 0),
        est_shipping_cost: Number(item.est_shipping_cost || 0),
        platform_flat_fee: Number(item.platform_flat_fee || 0),
        platform_fee_pct: Number(item.platform_fee_pct || 0),
        boost_pct: Number(item.boost_pct ?? item.ebay_promoted_rate ?? 0),
        target_margin_pct: 0
      });
      const breakEvenFloor = floorCalc.min_sell_price ?? 0;
      const safePrice = round2(Math.max(targetPrice, breakEvenFloor));
      const oldPrice = Number(item.current_list_price || 0);
      const originalPrice = item.original_list_price != null ? item.original_list_price : oldPrice;
      const repriceTier = entry.tier || null;
      const changes = oldPrice !== safePrice
        ? [{ field: 'current_list_price', before: oldPrice, after: safePrice }]
        : [];

      if (dryRun) {
        results.push({
          id: itemId,
          success: true,
          dry_run: true,
          old_price: oldPrice,
          new_price: safePrice,
          break_even_floor: breakEvenFloor,
          tier: repriceTier,
          ebay_listing_id: item.ebay_listing_id || null,
          diff: buildLocalDiff(
            { current_list_price: oldPrice, reprice_tier: item.reprice_tier || null },
            { current_list_price: safePrice, reprice_tier: repriceTier },
            ['current_list_price', 'reprice_tier'],
            entry.sync_ebay !== false && item.ebay_listing_id ? 'outpost_to_ebay' : 'local_only'
          )
        });
        continue;
      }

      const operationId = createOperationId('reprice');
      const shouldSyncEbay = Boolean(entry.sync_ebay !== false && item.ebay_listing_id && ebayAccessToken);
      let ebaySyncStatus = 'skipped';
      let ebayMessage = null;

      if (shouldSyncEbay) {
        if (ebayWriteScopeOk === null) {
          const storedScopes = await getStoredEbayScopes(env, payload.userId);
          ebayWriteScopeOk = storedScopes != null && hasSellInventoryWriteScope(storedScopes);
        }
        if (!ebayWriteScopeOk) {
          return ok({
            success: false,
            error: 'eBay write permission required. Please reconnect eBay in Settings > Integrations.',
            code: 'EBAY_WRITE_SCOPE_REQUIRED'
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
          changes,
          result: 'pending',
          reversible: false,
          irreversible_reason: 'Pending eBay confirmation'
        }).catch(() => {});

        try {
          const ebayResult = await updateEbayListingPrice(env, ebayAccessToken, item.ebay_listing_id, safePrice, item.sku || null);
          ebaySyncStatus = 'success';
          ebayMessage = ebayResult.message;
        } catch (ebayErr) {
          // Do NOT commit the D1 price when eBay push fails!
          const verbatimErr = extractEbayError(ebayErr);
          await writeSyncAudit(env, {
            operation_id: operationId,
            phase: 'outcome',
            user_id: payload.userId,
            item,
            actor,
            operation: SYNC_OPERATIONS.REPRICE_APPLY,
            direction: 'outpost_to_ebay',
            route: '/api/items/reprice-apply',
            changes,
            result: 'failed',
            ebay_error: verbatimErr,
            reversible: false,
            irreversible_reason: 'eBay price push failed; Outpost price was not changed.'
          }).catch(() => {});
          failedCount++;
          results.push({
            id: itemId,
            operation_id: operationId,
            success: false,
            old_price: oldPrice,
            new_price: oldPrice,
            attempted_price: safePrice,
            break_even_floor: breakEvenFloor,
            tier: repriceTier,
            ebay_listing_id: item.ebay_listing_id,
            ebay_sync_status: 'failed',
            ebay_error: verbatimErr,
            error: ebayErr.message || 'eBay price push failed; local price was rolled back / not modified.'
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
        changes,
        result: changes.length === 0 ? 'no_changes' : 'applied',
        reversible: changes.length > 0
      });

      if (typeof env.DB.batch === 'function') {
        await env.DB.batch([updateStmt, auditStmt]);
      } else {
        await updateStmt.run();
        await auditStmt.run();
      }
      if (shouldSyncEbay && ebaySyncStatus === 'success') {
        await advanceBaselineSafe(
          env.DB,
          payload.userId,
          item,
          [{ field: 'current_list_price', outpostValue: safePrice, ebayValue: safePrice }],
          operationId
        );
      }

      results.push({
        id: itemId,
        operation_id: operationId,
        success: true,
        old_price: oldPrice,
        new_price: safePrice,
        break_even_floor: breakEvenFloor,
        tier: repriceTier,
        ebay_listing_id: item.ebay_listing_id || null,
        ebay_sync_status: ebaySyncStatus,
        ebay_message: ebayMessage
      });
      updatedCount++;
    }

    return ok({
      success: dryRun ? true : (failedCount === 0),
      dry_run: dryRun,
      updated_count: updatedCount,
      failed_count: failedCount,
      results
    });
  });
}
