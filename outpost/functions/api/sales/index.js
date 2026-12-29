import { requireAuth, withAuth, ok, err, assertAllowedKeys } from '../../utils/guard.js';
import { resolveVineLandingCost, validateNonNegativeMoney, validatePercentage, validateSignedMoney } from '../../utils/auction.js';
import { normalizeSaleInput, upsertSale } from '../../utils/sales.js';
import { SYNC_OPERATIONS } from '../../utils/syncModel.js';
import { resolveActor, createOperationId, writeSyncAuditSafe, extractIdempotencyKey } from '../../utils/syncAudit.js';

export const ALLOWED_SALE_POST_KEYS = new Set([
  'item_id',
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
  'idempotency_key'
]);

// ============================================================
// GET  /api/sales - list all sales with aggregates & item joins
// POST /api/sales - record a new sale and mark item as Sold
// ============================================================

export async function onRequestGet(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const url = new URL(request.url);
    const platform = url.searchParams.get('platform') || '';
    const channelGroup = (url.searchParams.get('channel_group') || '').trim().toLowerCase();
    const q = url.searchParams.get('q') || '';
    const fromDate = (url.searchParams.get('from') || '').trim();
    const toDate = (url.searchParams.get('to') || '').trim();
    const category = (url.searchParams.get('category') || '').trim();
    const excludeVine = url.searchParams.get('exclude_vine') === '1';
    const reconciledOnly = url.searchParams.get('reconciled_only') === '1';
    const page = Math.max(1, parseInt(url.searchParams.get('page') || '1'));
    const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') || '50')));
    const offset = (page - 1) * limit;

    const conditions = ['s.user_id = ?'];
    const bindings = [payload.userId];

    if (platform) {
      conditions.push('s.platform = ?');
      bindings.push(platform);
    }
    if (channelGroup === 'facebook') {
      conditions.push("LOWER(s.platform) LIKE '%facebook%'");
    } else if (channelGroup === 'ebay') {
      conditions.push("LOWER(s.platform) LIKE '%ebay%'");
    } else if (channelGroup === 'other') {
      conditions.push("LOWER(s.platform) NOT LIKE '%ebay%' AND LOWER(s.platform) NOT LIKE '%facebook%'");
    }
    if (fromDate && /^\d{4}-\d{2}-\d{2}$/.test(fromDate)) {
      conditions.push('s.sale_date >= ?');
      bindings.push(fromDate);
    }
    if (toDate && /^\d{4}-\d{2}-\d{2}$/.test(toDate)) {
      conditions.push('s.sale_date <= ?');
      bindings.push(toDate);
    }
    if (category && category !== 'All') {
      conditions.push('i.category = ?');
      bindings.push(category);
    }
    if (excludeVine) {
      conditions.push("NOT (i.is_vinescout = 1 OR (i.attributes IS NOT NULL AND json_valid(i.attributes) AND (json_extract(i.attributes, '$.is_vinescout') = 1 OR json_extract(i.attributes, '$.source') = 'amazon_vinescout')))");
    }
    if (reconciledOnly) {
      conditions.push('s.fee_reconciled_at IS NOT NULL');
    }
    if (q) {
      conditions.push('(i.item_name LIKE ? OR i.athlete_person LIKE ? OR s.buyer_handle LIKE ?)');
      const like = `%${q}%`;
      bindings.push(like, like, like);
    }

    const whereClause = conditions.join(' AND ');

    // Aggregate statistics across all matching sales
    const aggSql = 'SELECT '
      + 'COUNT(s.id) AS total_count, '
      + 'COALESCE(SUM(s.gross_sale_price), 0) AS total_gross, '
      + 'COALESCE(SUM(s.net_proceeds), 0) AS total_net_proceeds, '
      + 'COALESCE(SUM(s.true_total_cost), 0) AS total_cost, '
      + 'COALESCE(SUM(s.net_profit), 0) AS total_net_profit, '
      + 'COALESCE(AVG(s.days_to_sell), 0) AS avg_days_to_sell '
      + 'FROM auction_sales s '
      + 'JOIN auction_items i ON i.id = s.item_id '
      + 'WHERE ' + whereClause;

    const baseRowsSql = 'SELECT '
      + 's.*, '
      + 'i.item_name, '
      + 'i.category, '
      + 'i.athlete_person, '
      + 'i.authenticator, '
      + 'i.cert_number, '
      + 'i.unit_price, '
      + 'i.proration_weight, '
      + 'i.prorated_shipping, '
      + 'i.prorated_tax, '
      + 'i.prorated_discount, '
      + 'i.item_base_total, '
      + 'i.date_acquired, '
      + 'i.date_listed, '
      + 'i.ebay_listing_id, '
      + 'i.attributes, '
      + 'i.notes, '
      + 'i.sku, '
      + 'inv.invoice_ref, '
      + 'inv.base_total AS invoice_subtotal, '
      + 'inv.shipping AS invoice_shipping, '
      + 'inv.tax AS invoice_tax, '
      + 'inv.discount AS invoice_discount, '
      + 'fr.final_value_fee, '
      + 'fr.promoted_listing_fee AS fr_promoted_listing_fee, '
      + 'fr.shipping_label_cost, '
      + 'fr.payment_processing_fee AS fr_payment_processing_fee, '
      + 'fr.regulatory_fee, '
      + 'fr.estimated_fees, '
      + 'fr.total_ebay_fees, '
      + 'fr.reconciled_net_profit, '
      + 'fr.fee_delta, '
      + 'fr.promoted_listing_active, '
      + 'fr.reconciled_at AS fee_reconciled_at '
      + 'FROM auction_sales s '
      + 'JOIN auction_items i ON i.id = s.item_id '
      + 'LEFT JOIN auction_invoices inv ON inv.id = i.invoice_id '
      + 'LEFT JOIN ebay_fee_reconciliations fr ON fr.sale_id = s.id '
      + 'WHERE ' + whereClause + ' '
      + 'ORDER BY s.sale_date DESC, s.created_at DESC '
      + 'LIMIT ? OFFSET ?';

    // Mandatory zero fan-out: correlated subqueries pick only the latest fulfillment row.
    const enrichedRowsSql = 'SELECT '
      + 's.*, '
      + 'i.item_name, '
      + 'i.category, '
      + 'i.athlete_person, '
      + 'i.authenticator, '
      + 'i.cert_number, '
      + 'i.unit_price, '
      + 'i.proration_weight, '
      + 'i.prorated_shipping, '
      + 'i.prorated_tax, '
      + 'i.prorated_discount, '
      + 'i.item_base_total, '
      + 'i.date_acquired, '
      + 'i.date_listed, '
      + 'i.ebay_listing_id, '
      + 'i.attributes, '
      + 'i.notes, '
      + 'i.sku, '
      + 'inv.invoice_ref, '
      + 'inv.base_total AS invoice_subtotal, '
      + 'inv.shipping AS invoice_shipping, '
      + 'inv.tax AS invoice_tax, '
      + 'inv.discount AS invoice_discount, '
      + 'fr.final_value_fee, '
      + 'fr.promoted_listing_fee AS fr_promoted_listing_fee, '
      + 'fr.shipping_label_cost, '
      + 'fr.payment_processing_fee AS fr_payment_processing_fee, '
      + 'fr.regulatory_fee, '
      + 'fr.estimated_fees, '
      + 'fr.total_ebay_fees, '
      + 'fr.reconciled_net_profit, '
      + 'fr.fee_delta, '
      + 'fr.promoted_listing_active, '
      + 'fr.reconciled_at AS fee_reconciled_at, '
      + 'eo.order_fulfillment_status, '
      + 'eo.ship_by_date, '
      + 'eo.cancel_state, '
      + 'eo.refund_total_amount, '
      + 'eo.shipping_service_code, '
      + "(SELECT eof.tracking_number FROM ebay_order_fulfillments eof WHERE eof.user_id = s.user_id AND eof.ebay_order_id = s.ebay_order_id AND eof.tracking_number IS NOT NULL AND eof.tracking_number != '' ORDER BY eof.shipped_date DESC, eof.created_at DESC LIMIT 1) AS tracking_number, "
      + "(SELECT eof.shipping_carrier_code FROM ebay_order_fulfillments eof WHERE eof.user_id = s.user_id AND eof.ebay_order_id = s.ebay_order_id AND eof.tracking_number IS NOT NULL AND eof.tracking_number != '' ORDER BY eof.shipped_date DESC, eof.created_at DESC LIMIT 1) AS shipping_carrier_code "
      + 'FROM auction_sales s '
      + 'JOIN auction_items i ON i.id = s.item_id '
      + 'LEFT JOIN auction_invoices inv ON inv.id = i.invoice_id '
      + 'LEFT JOIN ebay_fee_reconciliations fr ON fr.sale_id = s.id '
      + 'LEFT JOIN ebay_orders eo ON eo.user_id = s.user_id AND eo.ebay_order_id = s.ebay_order_id '
      + 'WHERE ' + whereClause + ' '
      + 'ORDER BY s.sale_date DESC, s.created_at DESC '
      + 'LIMIT ? OFFSET ?';

    const runSalesQuery = async (targetRowsSql) => {
      if (typeof env.DB.batch === 'function') {
        const batchResults = await env.DB.batch([
          env.DB.prepare(aggSql).bind(...bindings),
          env.DB.prepare(targetRowsSql).bind(...bindings, limit, offset)
        ]);
        if (batchResults && batchResults[0] && Array.isArray(batchResults[0].results)) {
          return {
            agg: batchResults[0].results[0] || null,
            rowsResult: batchResults[1] || { results: [] }
          };
        }
      }
      const agg = await env.DB.prepare(aggSql).bind(...bindings).first();
      const rowsResult = await env.DB.prepare(targetRowsSql).bind(...bindings, limit, offset).all();
      return { agg, rowsResult };
    };

    // OPT-B: Batch aggregate and paginated row queries into a single round trip
    let aggRow = null;
    let rows = { results: [] };
    try {
      const qRes = await runSalesQuery(enrichedRowsSql);
      aggRow = qRes.agg;
      rows = qRes.rowsResult;
    } catch (qErr) {
      const msg = String(qErr?.message || '');
      if (msg.includes('no such table') && (msg.includes('ebay_orders') || msg.includes('ebay_order_fulfillments'))) {
        const fallbackRes = await runSalesQuery(baseRowsSql);
        aggRow = fallbackRes.agg;
        rows = fallbackRes.rowsResult;
      } else {
        throw qErr;
      }
    }

    const count = aggRow?.total_count || 0;
    const totalCost = aggRow?.total_cost || 0;
    const totalProfit = aggRow?.total_net_profit || 0;
    const blendedRoi = totalCost > 0 ? totalProfit / totalCost : 0;

    return ok({
      sales: rows.results || [],
      summary: {
        total_count: count,
        total_gross: aggRow?.total_gross || 0,
        total_net_proceeds: aggRow?.total_net_proceeds || 0,
        total_cost: totalCost,
        total_net_profit: totalProfit,
        blended_roi: blendedRoi,
        avg_days_to_sell: Math.round(aggRow?.avg_days_to_sell || 0)
      },
      pagination: {
        total: count,
        page,
        limit,
        pages: Math.ceil(count / limit)
      }
    });
  });
}

export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const body = await request.json().catch(() => null);
    const keyCheck = assertAllowedKeys(body, ALLOWED_SALE_POST_KEYS, 'POST /api/sales');
    if (!keyCheck.ok) return keyCheck.response;

    const {
      item_id,
      sale_date,
      platform,
      buyer_handle,
      gross_sale_price,
      buyer_shipping_paid,
      actual_shipping_cost,
      platform_fee_pct,
      platform_flat_fee,
      platform_fees_amt,
      payment_processing_amt,
      promoted_listing_fee,
      net_proceeds,
      net_earnings,
      true_total_cost,
      days_to_sell,
      ebay_order_id,
      ebay_order_id_legacy,
      ebay_order_id_source,
      fee_reconciled_at,
      fee_reconciled,
      listing_price_at_sale,
      sale_price_source
    } = body;

    if (!item_id) return err('item_id is required');
    if (!sale_date) return err('sale_date is required');
    if (!platform) return err('platform is required');

    // Fetch existing sale BEFORE defaulting omitted numeric fields so upsert merges rather than wiping to 0.
    const priorSale = await env.DB.prepare(
      'SELECT * FROM auction_sales WHERE item_id = ? AND user_id = ?'
    ).bind(item_id, payload.userId).first();

    let vGrossSalePrice;
    let bShippingPaid;
    let aShippingCost;
    let pProcessingAmt;
    let pListingFee;
    let feePct;
    let flatFee;
    let directNetProceeds;
    let directPlatformFees;
    let explicitCost;
    let vListingPriceAtSale;
    let vSalePriceSource;

    const VALID_SALE_PRICE_SOURCES = new Set(['ebay_order', 'manual', 'legacy']);

    try {
      vGrossSalePrice = validateNonNegativeMoney(gross_sale_price, 'gross_sale_price');
      if (vGrossSalePrice === null) {
        return err('Valid gross_sale_price is required', 400);
      }
      if (listing_price_at_sale !== undefined) {
        vListingPriceAtSale = listing_price_at_sale === null
          ? null
          : validateNonNegativeMoney(listing_price_at_sale, 'listing_price_at_sale');
      }
      if (sale_price_source !== undefined) {
        if (sale_price_source === null || sale_price_source === '') {
          vSalePriceSource = null;
        } else if (VALID_SALE_PRICE_SOURCES.has(String(sale_price_source).trim())) {
          vSalePriceSource = String(sale_price_source).trim();
        } else {
          return err("Invalid sale_price_source. Must be 'ebay_order', 'manual', or 'legacy'.", 400);
        }
      }
      bShippingPaid = buyer_shipping_paid !== undefined
        ? (validateNonNegativeMoney(buyer_shipping_paid, 'buyer_shipping_paid') ?? 0)
        : (priorSale ? Number(priorSale.buyer_shipping_paid ?? 0) : 0);
      aShippingCost = actual_shipping_cost !== undefined
        ? (validateNonNegativeMoney(actual_shipping_cost, 'actual_shipping_cost') ?? 0)
        : (priorSale ? Number(priorSale.actual_shipping_cost ?? 0) : 0);
      pProcessingAmt = payment_processing_amt !== undefined
        ? (validateNonNegativeMoney(payment_processing_amt, 'payment_processing_amt') ?? 0)
        : (priorSale ? Number(priorSale.payment_processing_amt ?? 0) : 0);
      pListingFee = promoted_listing_fee !== undefined
        ? (validateNonNegativeMoney(promoted_listing_fee, 'promoted_listing_fee') ?? 0)
        : (priorSale ? Number(priorSale.promoted_listing_fee ?? 0) : 0);
      if (platform_fee_pct !== undefined) {
        feePct = validatePercentage(platform_fee_pct, 'platform_fee_pct');
      } else if (priorSale && priorSale.platform_fee_pct != null) {
        feePct = Number(priorSale.platform_fee_pct);
      }
      if (platform_flat_fee !== undefined) {
        flatFee = validateNonNegativeMoney(platform_flat_fee, 'platform_flat_fee');
      } else if (priorSale && priorSale.platform_flat_fee != null) {
        flatFee = Number(priorSale.platform_flat_fee);
      }
      if (platform_fees_amt !== undefined) {
        directPlatformFees = validateNonNegativeMoney(platform_fees_amt, 'platform_fees_amt');
      }
      if (true_total_cost !== undefined) {
        explicitCost = validateNonNegativeMoney(true_total_cost, 'true_total_cost');
      }
      if (body.shipping_fee !== undefined) {
        validateNonNegativeMoney(body.shipping_fee, 'shipping_fee');
      }
      if (net_proceeds !== undefined) {
        directNetProceeds = validateSignedMoney(net_proceeds, 'net_proceeds');
      } else if (net_earnings !== undefined) {
        directNetProceeds = validateSignedMoney(net_earnings, 'net_earnings');
      }
    } catch (e) {
      return err(e.message, 400);
    }

    // Retrieve the item to get true_total_cost & dates
    const item = await env.DB.prepare(
      'SELECT * FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(item_id, payload.userId).first();

    if (!item) return err('Item not found', 404);

    // Platform fees defaults if not explicitly passed
    if (feePct == null || flatFee == null) {
      const plat = await env.DB.prepare(
        'SELECT fee_pct, flat_fee FROM auction_platforms WHERE user_id = ? AND name = ?'
      ).bind(payload.userId, platform).first();
      feePct = feePct ?? (plat?.fee_pct || 0);
      flatFee = flatFee ?? (plat?.flat_fee || 0);
    }

    const bundleKidsRow = await env.DB.prepare(
      'SELECT COALESCE(SUM(true_total_cost), 0) AS c, COUNT(*) AS n FROM auction_items WHERE bundle_parent_id = ? AND user_id = ?'
    ).bind(item_id, payload.userId).first().catch(() => null);
    const bundleChildrenCost = Number(bundleKidsRow?.c || 0);
    const hasBundleChildren = Number(bundleKidsRow?.n || 0) > 0;
    const vineCost = resolveVineLandingCost(item);
    const baseItemCost = vineCost ? vineCost.trueTotalCost : (Number(item.true_total_cost) || 0);
    const combinedCost = explicitCost != null
      ? explicitCost
      : Math.round((baseItemCost + bundleChildrenCost) * 100) / 100;

    // T-08: normalize + upsert. All auction_sales SQL now lives in utils/sales.js;
    // roi_pct / net_profit come only from computeSaleMetrics.
    const record = normalizeSaleInput({
      item_id,
      sale_date,
      platform,
      buyer_handle: buyer_handle !== undefined ? buyer_handle : priorSale?.buyer_handle,
      ebay_order_id: ebay_order_id !== undefined ? ebay_order_id : priorSale?.ebay_order_id,
      ebay_order_id_legacy: ebay_order_id_legacy !== undefined ? ebay_order_id_legacy : priorSale?.ebay_order_id_legacy,
      ebay_order_id_source: ebay_order_id_source !== undefined ? ebay_order_id_source : priorSale?.ebay_order_id_source,
      fee_reconciled_at: fee_reconciled_at !== undefined ? fee_reconciled_at : priorSale?.fee_reconciled_at,
      fee_reconciled,
      gross_sale_price: vGrossSalePrice,
      buyer_shipping_paid: bShippingPaid,
      actual_shipping_cost: aShippingCost,
      platform_fee_pct: feePct,
      platform_flat_fee: flatFee,
      platform_fees_amt: directPlatformFees,
      payment_processing_amt: pProcessingAmt,
      promoted_listing_fee: pListingFee,
      net_proceeds: directNetProceeds,
      true_total_cost: combinedCost,
      days_to_sell,
      listing_price_at_sale: vListingPriceAtSale !== undefined ? vListingPriceAtSale : priorSale?.listing_price_at_sale,
      sale_price_source: vSalePriceSource !== undefined ? vSalePriceSource : priorSale?.sale_price_source
    }, item);

    const savedSale = await upsertSale(env, payload.userId, record);
    const saleId = savedSale.id;

    try {
      // Update item status to Sold with sale metadata
      await env.DB.prepare(`
        UPDATE auction_items SET
          status = 'Sold',
          actual_sell_price = ?,
          date_sold = ?,
          days_on_market = ?,
          updated_at = datetime('now')
        WHERE id = ? AND user_id = ?
      `).bind(
        // T-08 item 5: bind the VALIDATED gross price from the normalized record.
        // This line previously bound the raw `gross_sale_price` request field,
        // which could be a numeric string, absent entirely, or a value rejected
        // by the sale validator - leaving the item row disagreeing with the sale
        // row about what was actually sold.
        record.gross_sale_price,
        record.sale_date,
        record.days_to_sell ?? null,
        item_id,
        payload.userId
      ).run();

      if (hasBundleChildren) {
        await env.DB.prepare(
          `UPDATE auction_items SET status = 'Sold', date_sold = ?, actual_sell_price = 0, updated_at = datetime('now') WHERE bundle_parent_id = ? AND user_id = ?`
        ).bind(record.sale_date, item_id, payload.userId).run().catch(() => {});
      }
    } catch (itemErr) {
      console.error('[sales] Failed to update item status, rolling back sale:', itemErr);
      if (!priorSale) {
        await env.DB.prepare('DELETE FROM auction_sales WHERE id = ? AND user_id = ?').bind(saleId, payload.userId).run().catch(() => {});
      }
      return err('Failed to finalize sale recording. Database state rolled back.', 500);
    }

    if (record.ebay_order_id) {
      try {
        await env.DB.prepare(`
          UPDATE ebay_orders
          SET sale_id = ?, item_id = COALESCE(?, item_id), updated_at = datetime('now')
          WHERE user_id = ? AND ebay_order_id = ?
        `).bind(saleId, item_id, payload.userId, record.ebay_order_id).run();
      } catch (orderLinkErr) {
        if (!String(orderLinkErr?.message || '').includes('no such table')) {
          console.warn('[sales] Failed to link ebay_orders.sale_id:', orderLinkErr);
        }
      }
    }

    const saleOpId = createOperationId('sale');
    const idempotencyKey = extractIdempotencyKey(request, body);
    await writeSyncAuditSafe(env, {
      operation_id: saleOpId,
      phase: 'single',
      user_id: payload.userId,
      item,
      actor: resolveActor(request),
      operation: SYNC_OPERATIONS.SALE_CREATE,
      direction: 'local_only',
      route: 'POST /api/sales',
      idempotency_key: idempotencyKey,
      changes: [
        { field: 'status', before: item.status, after: 'Sold' },
        { field: 'sale_id', before: priorSale?.id || null, after: saleId },
        { field: 'gross_sale_price', before: item.actual_sell_price, after: record.gross_sale_price },
        { field: 'sale_date', before: item.date_sold, after: record.sale_date },
        { field: 'platform', before: item.platform, after: record.platform },
        { field: 'ebay_order_id', before: priorSale?.ebay_order_id || null, after: record.ebay_order_id },
        { field: 'net_profit', before: null, after: record.net_profit }
      ],
      result: 'applied',
      reversible: false,
      irreversible_reason: 'Sale creation cannot be undone automatically.'
    });

    return ok({
      success: true,
      operation_id: saleOpId,
      sale: {
        id: saleId,
        item_id,
        sale_date: record.sale_date,
        platform: record.platform,
        buyer_handle: record.buyer_handle,
        ebay_order_id: record.ebay_order_id,
        ebay_order_id_legacy: record.ebay_order_id_legacy,
        ebay_order_id_source: record.ebay_order_id_source,
        fee_reconciled_at: record.fee_reconciled_at,
        gross_sale_price: record.gross_sale_price,
        buyer_shipping_paid: record.buyer_shipping_paid,
        actual_shipping_cost: record.actual_shipping_cost,
        platform_fees_amt: record.platform_fees_amt,
        promoted_listing_fee: record.promoted_listing_fee,
        net_profit: record.net_profit,
        roi_pct: record.roi_pct,
        net_proceeds: record.net_proceeds,
        days_to_sell: record.days_to_sell ?? null
      }
    }, 201);
  });
}
