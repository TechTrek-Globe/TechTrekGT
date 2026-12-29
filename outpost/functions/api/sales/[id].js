import { requireAuth, withAuth, ok, err, isValidPrefixedId, assertAllowedKeys } from '../../utils/guard.js';
import { resolveVineLandingCost, validateNonNegativeMoney, validatePercentage, validateSignedMoney } from '../../utils/auction.js';
import { normalizeSaleInput, upsertSale } from '../../utils/sales.js';
import { SYNC_OPERATIONS, createPreviewToken, verifyPreviewToken, sha256Hex } from '../../utils/syncModel.js';
import { resolveActor, createOperationId, writeSyncAuditSafe, diffSnapshotsForAudit, extractIdempotencyKey } from '../../utils/syncAudit.js';
import { runAttentionDetection } from '../../utils/attentionEngine.js';

const VALID_LABEL_RESOLUTIONS = new Set(['manual_cost', 'no_label_bought']);

const ALLOWED_SALE_PUT_KEYS = new Set([
  'sale_date',
  'platform',
  'buyer_handle',
  'gross_sale_price',
  'buyer_shipping_paid',
  'actual_shipping_cost',
  'platform_fee_pct',
  'platform_flat_fee',
  'platform_fees_amt',
  'payment_processing_amt',
  'promoted_listing_fee',
  'net_proceeds',
  'net_earnings',
  'shipping_fee',
  'true_total_cost',
  'days_to_sell',
  'ebay_order_id',
  'ebay_order_id_legacy',
  'ebay_order_id_source',
  'fee_reconciled_at',
  'fee_reconciled',
  'listing_price_at_sale',
  'sale_price_source',
  'label_resolution',
  'label_resolution_reason',
  'idempotency_key'
]);

// ============================================================
// GET    /api/sales/:id - retrieve single sale with item info
// PUT    /api/sales/:id - update sale metrics and sync item
// DELETE /api/sales/:id - remove sale and revert item status
// ============================================================

function getSaleId(url) {
  const parts = url.pathname.split('/').filter(Boolean);
  const candidate = parts[parts.length - 1] || null;
  return isValidPrefixedId(candidate, 'sale') ? candidate : null;
}

export async function onRequestGet(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const id = getSaleId(new URL(request.url));
    if (!id) return err('Sale ID required', 400);

    const sale = await env.DB.prepare(`
      SELECT
        s.*,
        i.item_name,
        i.category,
        i.athlete_person,
        i.authenticator,
        i.cert_number,
        i.unit_price,
        i.proration_weight,
        i.prorated_shipping,
        i.prorated_tax,
        i.prorated_discount,
        i.item_base_total,
        i.date_acquired,
        i.date_listed,
        inv.invoice_ref,
        inv.base_total AS invoice_subtotal,
        inv.shipping AS invoice_shipping,
        inv.tax AS invoice_tax,
        inv.discount AS invoice_discount
      FROM auction_sales s
      JOIN auction_items i ON i.id = s.item_id
      LEFT JOIN auction_invoices inv ON inv.id = i.invoice_id
      WHERE s.id = ? AND s.user_id = ?
    `).bind(id, payload.userId).first();

    if (!sale) return err('Sale not found', 404);
    return ok({ sale });
  });
}

export async function onRequestPut(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const id = getSaleId(new URL(request.url));
    if (!id) return err('Sale ID required', 400);

    const existing = await env.DB.prepare(
      'SELECT * FROM auction_sales WHERE id = ? AND user_id = ?'
    ).bind(id, payload.userId).first();

    if (!existing) return err('Sale not found', 404);

    const item = await env.DB.prepare(
      'SELECT * FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(existing.item_id, payload.userId).first();

    if (!item) return err('Associated item not found', 404);

    const body = await request.json().catch(() => null);
    const keyCheck = assertAllowedKeys(body, ALLOWED_SALE_PUT_KEYS, 'PUT /api/sales/:id');
    if (!keyCheck.ok) return keyCheck.response;

    const labelResolution = body.label_resolution != null ? String(body.label_resolution).trim().toLowerCase() : '';
    const labelResolutionReason = body.label_resolution_reason != null ? String(body.label_resolution_reason).trim() : '';
    if (labelResolution) {
      if (!VALID_LABEL_RESOLUTIONS.has(labelResolution)) {
        return err("Invalid label_resolution. Must be 'manual_cost' or 'no_label_bought'.", 400);
      }
      if (labelResolutionReason.length < 3) {
        return err('Please enter a short reason (at least 3 characters) for this shipping label update.', 400);
      }
      if (labelResolutionReason.length > 500) {
        return err('Reason must be 500 characters or fewer.', 400);
      }
    }
    const isLabelResolutionEdit = Boolean(labelResolution);

    const sale_date = body.sale_date ?? existing.sale_date;
    const platform = body.platform ?? existing.platform;
    const buyer_handle = body.buyer_handle !== undefined
      ? (body.buyer_handle ? String(body.buyer_handle).trim() : null)
      : existing.buyer_handle;
    const ebay_order_id = body.ebay_order_id !== undefined
      ? (body.ebay_order_id ? String(body.ebay_order_id).trim() : null)
      : existing.ebay_order_id;
    const ebay_order_id_legacy = body.ebay_order_id_legacy !== undefined
      ? (body.ebay_order_id_legacy ? String(body.ebay_order_id_legacy).trim() : null)
      : existing.ebay_order_id_legacy;
    const ebay_order_id_source = body.ebay_order_id_source !== undefined
      ? (body.ebay_order_id_source ? String(body.ebay_order_id_source).trim() : null)
      : existing.ebay_order_id_source;
    const fee_reconciled_at = body.fee_reconciled_at !== undefined
      ? (body.fee_reconciled_at ? String(body.fee_reconciled_at).trim() : null)
      : (body.fee_reconciled === true
        ? new Date().toISOString().replace('T', ' ').slice(0, 19)
        : (body.fee_reconciled === false ? null : existing.fee_reconciled_at));

    let gross_sale_price = existing.gross_sale_price;
    let buyer_shipping_paid = existing.buyer_shipping_paid;
    let actual_shipping_cost = existing.actual_shipping_cost;
    let platform_fee_pct = existing.platform_fee_pct;
    let platform_flat_fee = existing.platform_flat_fee;
    let payment_processing_amt = existing.payment_processing_amt;
    let promoted_listing_fee = existing.promoted_listing_fee;
    const vineCost = resolveVineLandingCost(item);
    let true_total_cost = vineCost ? vineCost.trueTotalCost : item.true_total_cost;
    let days_to_sell = body.days_to_sell !== undefined ? body.days_to_sell : undefined;
    let directPlatformFees;
    let listing_price_at_sale = existing.listing_price_at_sale ?? null;
    let sale_price_source = existing.sale_price_source ?? null;
    const VALID_SALE_PRICE_SOURCES = new Set(['ebay_order', 'manual', 'legacy']);
    // Left undefined so normalizeSaleInput derives net_proceeds from the (possibly
    // changed) gross/percentages. Seeding this with existing.net_proceeds made a
    // partial PUT keep the OLD net proceeds next to a NEW gross price, so the row
    // was internally inconsistent and roi_pct stopped tracking the sale price.
    let directNetProceeds;

    // Preserve already-reconciled eBay actuals (platform_fees_amt, promoted_listing_fee,
    // actual_shipping_cost, fee_reconciled_at) when the caller updates other fields like
    // gross_sale_price without explicitly overriding fees or clearing fee_reconciled_at.
    const isAlreadyReconciled = Boolean(existing.fee_reconciled_at || Number(existing.fee_reconciled || 0) === 1);
    const explicitlyClearedReconciled = body.fee_reconciled_at === null || body.fee_reconciled === false;
    const explicitlyOverrodeFees =
      body.platform_fees_amt !== undefined ||
      body.platform_fee_pct !== undefined ||
      body.platform_flat_fee !== undefined;
    const preserveReconciledFees =
      (isAlreadyReconciled || (isLabelResolutionEdit && Number(existing.platform_fees_amt || 0) > 0)) &&
      !explicitlyClearedReconciled &&
      !explicitlyOverrodeFees;

    try {
      if (body.gross_sale_price !== undefined) {
        gross_sale_price = validateNonNegativeMoney(body.gross_sale_price, 'gross_sale_price') ?? existing.gross_sale_price;
      }
      if (body.buyer_shipping_paid !== undefined) {
        buyer_shipping_paid = validateNonNegativeMoney(body.buyer_shipping_paid, 'buyer_shipping_paid') ?? 0;
      }
      if (labelResolution === 'no_label_bought') {
        actual_shipping_cost = 0;
      } else if (body.actual_shipping_cost !== undefined) {
        actual_shipping_cost = validateNonNegativeMoney(body.actual_shipping_cost, 'actual_shipping_cost') ?? 0;
      } else if (labelResolution === 'manual_cost') {
        return err('Enter a non-negative shipping label cost.', 400);
      }
      if (body.platform_fee_pct !== undefined) {
        // T-10 item 7: reject out-of-range percentages at the API boundary.
        platform_fee_pct = validatePercentage(body.platform_fee_pct, 'platform_fee_pct') ?? 0;
      }
      if (body.platform_flat_fee !== undefined) {
        platform_flat_fee = validateNonNegativeMoney(body.platform_flat_fee, 'platform_flat_fee') ?? 0;
      }
      if (body.platform_fees_amt !== undefined) {
        directPlatformFees = validateNonNegativeMoney(body.platform_fees_amt, 'platform_fees_amt');
      } else if (preserveReconciledFees && existing.platform_fees_amt !== null && existing.platform_fees_amt !== undefined) {
        directPlatformFees = Number(existing.platform_fees_amt);
      }
      if (body.payment_processing_amt !== undefined) {
        payment_processing_amt = validateNonNegativeMoney(body.payment_processing_amt, 'payment_processing_amt') ?? 0;
      }
      if (body.promoted_listing_fee !== undefined) {
        promoted_listing_fee = validateNonNegativeMoney(body.promoted_listing_fee, 'promoted_listing_fee') ?? 0;
      }
      if (body.true_total_cost !== undefined) {
        true_total_cost = validateNonNegativeMoney(body.true_total_cost, 'true_total_cost') ?? (vineCost ? vineCost.trueTotalCost : item.true_total_cost);
      }
      if (body.shipping_fee !== undefined) {
        validateNonNegativeMoney(body.shipping_fee, 'shipping_fee');
      }
      if (body.net_proceeds !== undefined) {
        directNetProceeds = validateSignedMoney(body.net_proceeds, 'net_proceeds');
      } else if (body.net_earnings !== undefined) {
        directNetProceeds = validateSignedMoney(body.net_earnings, 'net_earnings');
      }
      if (body.listing_price_at_sale !== undefined) {
        listing_price_at_sale = body.listing_price_at_sale === null
          ? null
          : validateNonNegativeMoney(body.listing_price_at_sale, 'listing_price_at_sale');
      }
      if (body.sale_price_source !== undefined) {
        if (body.sale_price_source === null || body.sale_price_source === '') {
          sale_price_source = null;
        } else if (VALID_SALE_PRICE_SOURCES.has(String(body.sale_price_source).trim())) {
          sale_price_source = String(body.sale_price_source).trim();
        } else {
          return err("Invalid sale_price_source. Must be 'ebay_order', 'manual', or 'legacy'.", 400);
        }
      }
    } catch (e) {
      return err(e.message, 400);
    }

    // T-08: normalize + upsert, same path as every other sale entry point. Fields
    // omitted from the body fall back to the stored sale values below, so a
    // partial PUT still produces the same row as the equivalent full create.
    const record = normalizeSaleInput({
      item_id: existing.item_id,
      sale_date,
      platform,
      buyer_handle,
      ebay_order_id,
      ebay_order_id_legacy,
      ebay_order_id_source,
      fee_reconciled_at,
      gross_sale_price,
      buyer_shipping_paid,
      actual_shipping_cost,
      platform_fee_pct,
      platform_flat_fee,
      platform_fees_amt: directPlatformFees,
      payment_processing_amt,
      promoted_listing_fee,
      net_proceeds: directNetProceeds,
      true_total_cost,
      days_to_sell,
      listing_price_at_sale,
      sale_price_source
    }, item);

    const savedSale = await upsertSale(env, payload.userId, record, { explicitNulls: true });

    try {
      // Update item actual_sell_price, date_sold, platform & days_on_market
      await env.DB.prepare(`
        UPDATE auction_items SET
          actual_sell_price = ?,
          date_sold = ?,
          platform = ?,
          days_on_market = ?,
          updated_at = datetime('now')
        WHERE id = ? AND user_id = ?
      `).bind(
        record.gross_sale_price,
        record.sale_date,
        record.platform,
        record.days_to_sell ?? null,
        existing.item_id,
        payload.userId
      ).run();
    } catch (itemErr) {
      console.error('[sales] Failed to update item on sale edit, rolling back sale:', itemErr);
      await upsertSale(env, payload.userId, normalizeSaleInput({
        ...existing,
        item_id: existing.item_id
      }, item)).catch(() => {});
      return err('Failed to update associated item. Sale update rolled back.', 500);
    }

    const prevOrderId = String(existing.ebay_order_id || '').trim();
    const nextOrderId = String(record.ebay_order_id || '').trim();
    if (prevOrderId !== nextOrderId || nextOrderId) {
      try {
        if (prevOrderId && prevOrderId !== nextOrderId) {
          await env.DB.prepare(`
            UPDATE ebay_orders
            SET sale_id = NULL, updated_at = datetime('now')
            WHERE user_id = ? AND ebay_order_id = ? AND sale_id = ?
          `).bind(payload.userId, prevOrderId, id).run();
        }
        if (nextOrderId) {
          await env.DB.prepare(`
            UPDATE ebay_orders
            SET sale_id = ?, item_id = COALESCE(?, item_id), updated_at = datetime('now')
            WHERE user_id = ? AND ebay_order_id = ?
          `).bind(id, existing.item_id, payload.userId, nextOrderId).run();
        }
      } catch (orderLinkErr) {
        if (!String(orderLinkErr?.message || '').includes('no such table')) {
          console.warn('[sales] Failed to sync ebay_orders.sale_id on sale update:', orderLinkErr);
        }
      }
    }

    const saleEditOpId = createOperationId('sale');
    const idempotencyKey = extractIdempotencyKey(request, body);
    const saleChanges = diffSnapshotsForAudit(existing, record, [
      'sale_date', 'platform', 'buyer_handle', 'ebay_order_id',
      'ebay_order_id_legacy', 'ebay_order_id_source', 'fee_reconciled_at',
      'gross_sale_price', 'buyer_shipping_paid', 'actual_shipping_cost',
      'platform_fee_pct', 'platform_flat_fee', 'platform_fees_amt',
      'promoted_listing_fee', 'true_total_cost', 'net_proceeds',
      'net_profit', 'roi_pct', 'days_to_sell'
    ]);
    if (labelResolution === 'no_label_bought') {
      saleChanges.push({
        field: 'no_label_bought',
        before: { actual_shipping_cost: existing.actual_shipping_cost ?? 0 },
        after: {
          sale_id: id,
          no_label_bought: true,
          reason: labelResolutionReason
        }
      });
    } else if (labelResolution === 'manual_cost') {
      saleChanges.push({
        field: 'manual_label_cost',
        before: { actual_shipping_cost: existing.actual_shipping_cost ?? 0 },
        after: {
          sale_id: id,
          actual_shipping_cost: record.actual_shipping_cost,
          reason: labelResolutionReason
        }
      });
    }
    await writeSyncAuditSafe(env, {
      operation_id: saleEditOpId,
      phase: 'single',
      user_id: payload.userId,
      item,
      actor: resolveActor(request),
      operation: SYNC_OPERATIONS.SALE_UPDATE,
      direction: 'local_only',
      route: 'PUT /api/sales/:id',
      idempotency_key: idempotencyKey,
      changes: saleChanges,
      result: saleChanges.length > 0 ? 'applied' : 'no_changes',
      reversible: false,
      notes: labelResolution === 'no_label_bought'
        ? `Owner confirmed no shipping label bought: ${labelResolutionReason}`
        : (labelResolution === 'manual_cost'
          ? `Owner entered shipping label cost ($${Number(record.actual_shipping_cost || 0).toFixed(2)}): ${labelResolutionReason}`
          : undefined),
      irreversible_reason: 'Sale ledger edits are audited; edit directly to make corrections.'
    });

    if (isLabelResolutionEdit) {
      await runAttentionDetection(env, payload.userId, {
        mode: 'd1_only',
        trigger: 'post_label_resolution',
        actor: resolveActor(request)
      }).catch(() => {});
    }

    return ok({
      success: true,
      operation_id: saleEditOpId,
      sale: savedSale,
      ...(labelResolution ? { label_resolution: labelResolution } : {}),
      message: labelResolution === 'no_label_bought'
        ? 'Recorded no shipping label bought (audited).'
        : (labelResolution === 'manual_cost'
          ? 'Shipping label cost saved (audited).'
          : 'Sale updated successfully')
    });
  });
}

export async function onRequestDelete(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const url = new URL(request.url);
    const id = getSaleId(url);
    if (!id) return err('Sale ID required', 400);

    const body = await request.json().catch(() => ({})) || {};
    const actor = resolveActor(request);
    const idempotencyKey = extractIdempotencyKey(request, body);
    const existing = await env.DB.prepare(
      'SELECT * FROM auction_sales WHERE id = ? AND user_id = ?'
    ).bind(id, payload.userId).first();

    if (!existing) return err('Sale not found', 404);

    const stateHash = await sha256Hex({
      sale_id: id,
      item_id: existing.item_id,
      gross_sale_price: existing.gross_sale_price ?? null
    });

    if (body.dry_run === true) {
      const previewToken = await createPreviewToken(env, {
        item_id: id,
        user_id: payload.userId,
        actor,
        direction: 'local_only',
        operation: SYNC_OPERATIONS.SALE_DELETE,
        payload_hash: stateHash,
        selected_fields: ['delete'],
        outpost_hash: stateHash,
        ebay_hash: ''
      });
      return ok({
        success: true,
        dry_run: true,
        sale_id: id,
        item_id: existing.item_id,
        gross_sale_price: existing.gross_sale_price,
        preview_token: previewToken
      });
    }

    const hasConfirm = body.confirm === true || url.searchParams.get('confirm') === 'true';
    const previewToken = String(body.preview_token || url.searchParams.get('preview_token') || '').trim();
    if (!hasConfirm) {
      if (!previewToken) {
        return err('Destructive delete requires confirm: true or a valid preview_token.', 400, {
          code: 'CONFIRMATION_REQUIRED'
        });
      }
      const verified = await verifyPreviewToken(env, previewToken, {
        user_id: payload.userId,
        item_id: id,
        actor,
        operation: SYNC_OPERATIONS.SALE_DELETE,
        payload_hash: stateHash,
        selected_fields: ['delete'],
        outpost_hash: stateHash
      });
      if (!verified.ok) {
        return err(verified.error, verified.code === 'PREVIEW_TOKEN_MISSING' ? 400 : 409, {
          code: verified.code
        });
      }
    }

    const mode = String(url.searchParams.get('mode') || body.mode || 'cancel').trim().toLowerCase();
    const isReturnMode = mode === 'return';
    const rawTargetStatus = String(url.searchParams.get('target_status') || body.target_status || 'Returned').trim();
    const targetStatus = rawTargetStatus === 'Available' ? 'Available' : 'Returned';

    let shippingLoss = 0;
    if (isReturnMode) {
      const rawLoss = url.searchParams.get('shipping_loss') ?? body.shipping_loss ?? 0;
      const parsedLoss = Number(rawLoss);
      if (isNaN(parsedLoss) || parsedLoss < 0) {
        return err('shipping_loss must be a non-negative number', 400);
      }
      shippingLoss = Math.round(parsedLoss * 100) / 100;
    }

    // Delete linked fee reconciliations, delete sale, and revert/return item status atomically
    const deleteReconStmt = env.DB.prepare(
      'DELETE FROM ebay_fee_reconciliations WHERE sale_id = ? AND user_id = ?'
    ).bind(id, payload.userId);

    const deleteSaleStmt = env.DB.prepare(
      'DELETE FROM auction_sales WHERE id = ? AND user_id = ?'
    ).bind(id, payload.userId);

    const returnNoteSuffix = isReturnMode
      ? `\n[Return ${new Date().toISOString().split('T')[0]}] Buyer return/refund${shippingLoss > 0 ? ` (unrecovered shipping loss +$${shippingLoss.toFixed(2)})` : ''}.`
      : '';

    const revertItemStmt = isReturnMode
      ? env.DB.prepare(`
          UPDATE auction_items SET
            status = ?,
            actual_sell_price = NULL,
            date_sold = NULL,
            days_on_market = NULL,
            addon_cost = COALESCE(addon_cost, 0) + ?,
            true_total_cost = COALESCE(true_total_cost, 0) + ?,
            notes = COALESCE(notes, '') || ?,
            updated_at = datetime('now')
          WHERE id = ? AND user_id = ?
        `).bind(targetStatus, shippingLoss, shippingLoss, returnNoteSuffix, existing.item_id, payload.userId)
      : env.DB.prepare(`
          UPDATE auction_items SET
            status = CASE WHEN date_listed IS NOT NULL AND date_listed != '' THEN 'Listed' ELSE 'Available' END,
            actual_sell_price = NULL,
            date_sold = NULL,
            days_on_market = NULL,
            updated_at = datetime('now')
          WHERE id = ? AND user_id = ?
        `).bind(existing.item_id, payload.userId);

    try {
      if (typeof env.DB.batch === 'function') {
        await env.DB.batch([deleteReconStmt, deleteSaleStmt, revertItemStmt]);
      } else {
        await deleteReconStmt.run();
        await deleteSaleStmt.run();
        await revertItemStmt.run();
      }
      await env.DB.prepare(`
        UPDATE auction_items SET
          status = CASE
            WHEN (SELECT date_listed FROM auction_items p WHERE p.id = ? AND p.user_id = ?) IS NOT NULL
              AND (SELECT date_listed FROM auction_items p WHERE p.id = ? AND p.user_id = ?) != ''
            THEN 'Listed'
            ELSE 'Available'
          END,
          actual_sell_price = NULL,
          date_sold = NULL,
          days_on_market = NULL,
          updated_at = datetime('now')
        WHERE bundle_parent_id = ? AND user_id = ?
      `).bind(existing.item_id, payload.userId, existing.item_id, payload.userId, existing.item_id, payload.userId).run().catch(() => {});
    } catch (delErr) {
      console.error('[sales] Failed to delete sale and revert item status:', delErr);
      return err('Failed to delete sale. Database state preserved.', 500);
    }

    const delItemMeta = await env.DB.prepare(
      'SELECT id, sku, item_name, status, date_sold, actual_sell_price, ebay_listing_id, ebay_offer_id, ebay_inventory_sku FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(existing.item_id, payload.userId).first().catch(() => null);
    const delOpId = createOperationId('sale');
    await writeSyncAuditSafe(env, {
      operation_id: delOpId,
      phase: 'single',
      user_id: payload.userId,
      item: delItemMeta || { id: existing.item_id },
      actor,
      operation: SYNC_OPERATIONS.SALE_DELETE,
      direction: 'local_only',
      route: 'DELETE /api/sales/:id',
      preview_token: previewToken || null,
      idempotency_key: idempotencyKey,
      changes: [
        { field: 'sale_id', before: id, after: null },
        { field: 'gross_sale_price', before: existing.gross_sale_price ?? null, after: null },
        { field: 'status', before: delItemMeta?.status || 'Sold', after: isReturnMode ? targetStatus : 'Listed/Available' },
        ...(isReturnMode && shippingLoss > 0 ? [{ field: 'shipping_loss', before: 0, after: shippingLoss }] : [])
      ],
      result: 'applied',
      reversible: false,
      irreversible_reason: isReturnMode
        ? 'Buyer return / sale deletion cannot be undone automatically.'
        : 'Sale deletion cannot be undone automatically.'
    });

    return ok({
      success: true,
      operation_id: delOpId,
      mode: isReturnMode ? 'return' : 'cancel',
      target_status: isReturnMode ? targetStatus : undefined,
      shipping_loss: isReturnMode ? shippingLoss : undefined,
      message: isReturnMode
        ? `Return recorded and item moved to ${targetStatus}`
        : 'Sale deleted and item status reverted'
    });
  });
}
