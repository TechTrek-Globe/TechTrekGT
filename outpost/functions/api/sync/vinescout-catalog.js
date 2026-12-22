import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { cleanItemName, daysBetween, validateNonNegativeMoney, markItemSold } from '../../utils/auction.js';
import { SYNC_OPERATIONS } from '../../utils/syncModel.js';
import { resolveActor, createOperationId, writeSyncAuditSafe } from '../../utils/syncAudit.js';

/**
 * GET /api/sync/vinescout-catalog
 * Returns all synced VineScout / Amazon Vine items for the user to browse and link.
 */
export async function onRequestGet(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database binding unavailable', 500);

    const query = `
      SELECT 
        i.id,
        i.item_name,
        i.sku,
        i.status,
        i.unit_price,
        i.true_total_cost,
        i.current_list_price,
        i.notes,
        i.attributes,
        v.invoice_ref
      FROM auction_items i
      LEFT JOIN auction_invoices v ON i.invoice_id = v.id
      WHERE i.user_id = ?
        AND (
          i.is_vinescout = 1
          OR (i.asin IS NOT NULL AND i.asin != '')
          OR v.invoice_ref LIKE 'AMAZON-%'
          OR i.notes LIKE '%ASIN:%'
          OR i.notes LIKE '%amazon.com/dp/%'
          OR (
            i.attributes IS NOT NULL
            AND json_valid(i.attributes)
            AND (
              json_extract(i.attributes, '$.is_vinescout') = 1
              OR json_extract(i.attributes, '$.source') = 'amazon_vinescout'
              OR json_extract(i.attributes, '$.vine_program') = 1
              OR (json_extract(i.attributes, '$.asin') IS NOT NULL AND json_extract(i.attributes, '$.asin') != '')
            )
          )
        )
      ORDER BY i.created_at DESC
      LIMIT 250
    `;

    const { results } = await env.DB.prepare(query).bind(payload.userId).all();

    const catalog = (results || []).map(row => {
      let asin = null;
      let orderId = null;
      let etv = null;
      let taxCost = null;
      let imageUrl = null;

      if (row.attributes) {
        try {
          const parsed = typeof row.attributes === 'string' ? JSON.parse(row.attributes) : row.attributes;
          if (parsed && typeof parsed === 'object') {
            if (parsed.asin) asin = String(parsed.asin).trim().toUpperCase();
            if (parsed.order_id) orderId = String(parsed.order_id).trim();
            if (parsed.etv != null) etv = Number(parsed.etv);
            if (parsed.tax_cost != null) taxCost = Number(parsed.tax_cost);
            if (Array.isArray(parsed.image_urls) && parsed.image_urls.length > 0) {
              imageUrl = parsed.image_urls[0];
            } else if (parsed.image_url) {
              imageUrl = parsed.image_url;
            }
          }
        } catch (_) {}
      }

      if (!asin && row.notes) {
        const mAsin = row.notes.match(/\b(B0[A-Z0-9]{8})\b/i);
        if (mAsin) asin = mAsin[1].toUpperCase();
      }
      if (!orderId && row.notes) {
        const mOrder = row.notes.match(/\b(\d{3}-\d{7}-\d{7})\b/);
        if (mOrder) orderId = mOrder[1];
      }
      if (!asin && row.invoice_ref) {
        const mInv = row.invoice_ref.match(/AMAZON-([A-Z0-9]{10})/i);
        if (mInv) asin = mInv[1].toUpperCase();
      }

      if (!imageUrl && row.notes) {
        const mImg = row.notes.match(/\bImage:\s*(https?:\/\/[^\s|]+)/i);
        if (mImg) imageUrl = mImg[1].trim();
      }

      return {
        id: row.id,
        item_name: cleanItemName(row.item_name),
        sku: row.sku,
        asin: asin,
        order_id: orderId,
        etv: etv,
        tax_cost: taxCost !== null ? taxCost : row.unit_price,
        status: row.status,
        current_list_price: row.current_list_price,
        image_url: imageUrl
      };
    });

    return ok({ items: catalog });
  });
}

/**
 * POST /api/sync/vinescout-catalog
 * Body: { item_id, sale_price, sale_date, ebay_order_id }
 * Writes eBay sale metadata back into auction_items.attributes for VScout-sourced items.
 * Called server-side by sync-all.js and optionally by the browser after a manual sale log.
 */
export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database binding unavailable', 500);

    let body = {};
    try { body = await request.json(); } catch (_) {}

    const { item_id, sale_price, sale_date, ebay_order_id } = body;
    if (!item_id) return err('item_id is required', 400);

    let parsedSalePrice = null;
    if (sale_price != null) {
      try {
        parsedSalePrice = validateNonNegativeMoney(sale_price, 'sale_price');
      } catch (e) {
        return err(e.message, 400);
      }
    }

    const row = await env.DB.prepare(
      'SELECT * FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(item_id, userId).first();

    if (!row) return err('Item not found or does not belong to this account', 404);

    let attrs = {};
    if (row.attributes) {
      try {
        attrs = typeof row.attributes === 'string' ? JSON.parse(row.attributes) : row.attributes;
      } catch (_) {}
    }

    // Verify item is VScout-sourced before writing back
    if (!attrs.asin && !attrs.order_id) {
      return err('Item does not appear to be VScout-sourced (no ASIN or order_id in attributes)', 400);
    }

    const actor = resolveActor(request);
    // TUBR safeguard: NEVER invent sale_price (no current_list_price or $0 fallback) or sale_date (no today fallback).
    const saleDateMatch = sale_date ? String(sale_date).trim().match(/^(\d{4}-\d{2}-\d{2})/) : null;
    const hasRealPrice = parsedSalePrice !== null && Number.isFinite(parsedSalePrice) && parsedSalePrice > 0;
    const hasRealDate = Boolean(saleDateMatch);

    if (!hasRealPrice || !hasRealDate) {
      const existingAlert = await env.DB.prepare(
        `SELECT id FROM auction_market_alerts WHERE user_id = ? AND item_id = ? AND alert_type = 'PENDING_SALE_MATCH' AND is_read = 0 LIMIT 1`
      ).bind(userId, item_id).first().catch(() => null);
      const alertId = existingAlert?.id || `alt_${crypto.randomUUID()}`;
      if (!existingAlert?.id) {
        await env.DB.prepare(`
          INSERT INTO auction_market_alerts (id, user_id, item_id, alert_type, old_value, new_value, percentage_change, is_read, created_at)
          VALUES (?, ?, ?, 'PENDING_SALE_MATCH', ?, ?, 0, 0, datetime('now'))
        `).bind(alertId, userId, item_id, Number(row.current_list_price || 0), hasRealPrice ? parsedSalePrice : 0).run().catch(() => {});
      }
      await writeSyncAuditSafe(env, {
        operation_id: createOperationId('vs'),
        phase: 'single',
        user_id: userId,
        item: row,
        actor,
        operation: SYNC_OPERATIONS.PULL_FROM_EBAY,
        direction: 'ebay_to_outpost',
        route: '/api/sync/vinescout-catalog',
        changes: [],
        result: 'conflict',
        reversible: false,
        irreversible_reason: 'Missing real sale_price (>0) or sale_date (YYYY-MM-DD); parked PENDING_SALE_MATCH instead of guessing.'
      });
      return ok({
        success: false,
        conflict: true,
        pending_review: true,
        alert_id: alertId,
        code: 'REAL_SALE_DATA_REQUIRED',
        error: 'Real sale_price (> $0) and sale_date (YYYY-MM-DD) are required to mark an item Sold. Parked a PENDING_SALE_MATCH conflict instead.'
      }, 409);
    }

    const finalSaleDate = saleDateMatch[1];
    const daysOnMarket = daysBetween(row.date_listed || row.date_acquired, finalSaleDate);

    // Merge sale metadata
    attrs.outpost_liquidated = 1;
    attrs.sale_price = parsedSalePrice;
    if (finalSaleDate) attrs.sold_at = String(finalSaleDate);
    if (ebay_order_id) attrs.ebay_order_id = String(ebay_order_id);

    await env.DB.prepare(`
      UPDATE auction_items SET
        status = 'Sold',
        actual_sell_price = ?,
        date_sold = ?,
        days_on_market = ?,
        attributes = ?,
        updated_at = datetime('now')
      WHERE id = ? AND user_id = ?
    `).bind(
      parsedSalePrice,
      finalSaleDate,
      daysOnMarket,
      JSON.stringify(attrs),
      item_id,
      userId
    ).run();

    try {
      await markItemSold(env, userId, row, {
        sale_date: finalSaleDate,
        gross_sale_price: parsedSalePrice,
        ebay_order_id: ebay_order_id ? String(ebay_order_id) : null,
        days_to_sell: daysOnMarket
      });
      await writeSyncAuditSafe(env, {
        operation_id: createOperationId('vs'),
        phase: 'single',
        user_id: userId,
        item: row,
        actor,
        operation: SYNC_OPERATIONS.SALE_CREATE,
        direction: 'ebay_to_outpost',
        route: '/api/sync/vinescout-catalog',
        changes: [
          { field: 'status', before: row.status, after: 'Sold' },
          { field: 'actual_sell_price', before: row.actual_sell_price, after: parsedSalePrice },
          { field: 'date_sold', before: row.date_sold, after: finalSaleDate }
        ],
        result: 'applied',
        reversible: false,
        irreversible_reason: 'Sale creation cannot be undone automatically.'
      });
    } catch (saleErr) {
      console.error('[vinescout-catalog] Failed to record sale in Sold Tracker, reverting item:', saleErr);
      await env.DB.prepare(`
        UPDATE auction_items SET
          status = ?,
          actual_sell_price = ?,
          date_sold = ?,
          days_on_market = ?,
          attributes = ?,
          updated_at = datetime('now')
        WHERE id = ? AND user_id = ?
      `).bind(
        row.status,
        row.actual_sell_price,
        row.date_sold,
        row.days_on_market,
        row.attributes,
        item_id,
        userId
      ).run().catch(() => {});
      return err('Failed to record sale in Sold Tracker. Item state restored.', 500);
    }

    return ok({ success: true, item_id });
  });
}
