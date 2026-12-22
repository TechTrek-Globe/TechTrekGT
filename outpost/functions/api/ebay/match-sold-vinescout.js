import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { validateNonNegativeMoney, daysBetween } from '../../utils/auction.js';
import { normalizeSaleInput, upsertSale } from '../../utils/sales.js';
import { SYNC_OPERATIONS } from '../../utils/syncModel.js';
import { resolveActor, createOperationId, writeSyncAuditSafe } from '../../utils/syncAudit.js';
import {
  DEFAULT_PLATFORM_FEE_PCT,
  DEFAULT_TARGET_MARGIN_PCT,
  FUZZY_MATCH_THRESHOLD,
  HIGH_CONFIDENCE_THRESHOLD
} from '../../utils/constants.js';
import {
  getEbayUserToken,
  fetchEbayRecentOrders,
  fetchEbayOrderFinances,
  calculateEbayCategoryFees,
  reconcileAndSaveEbaySale,
  getEbayOrderIdAliases,
  ebayOrderIdsEquivalent
} from './tokenHelper.js';

/**
 * Calculates a token-based similarity score between two strings.
 */
export function calculateSimilarity(strA, strB) {
  if (!strA || !strB) return 0;
  const normalize = (s) => (s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').trim();
  const tokensA = normalize(strA).split(/\s+/).filter(t => t.length > 2);
  const haystackB = normalize(strB);

  if (tokensA.length === 0) return 0;
  let matches = 0;
  for (const token of tokensA) {
    if (haystackB.includes(token)) matches++;
  }
  return matches / tokensA.length;
}

/**
 * GET /api/ebay/match-sold-vinescout
 * Discovers recent sold orders from eBay and fuzzy matches them against Vine Scout items.
 */
export async function onRequestGet(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database binding unavailable', 500);

    let ebayOrders = [];
    try {
      const accessToken = await getEbayUserToken(env, payload.userId);
      ebayOrders = await fetchEbayRecentOrders(env, accessToken, 100);
    } catch (e) {
      if (e?.statusCode === 503) {
        return err(e.message, 503);
      }
      console.warn('[match-sold-vinescout] eBay recent orders error:', e);
      // Return empty eBay orders if eBay is not connected or token expired
    }

    // 1. Fetch all Vine Scout inventory items
    const vscoutQuery = `
      SELECT 
        i.id,
        i.item_name,
        i.sku,
        i.status,
        i.unit_price,
        i.true_total_cost,
        i.current_list_price,
        i.ebay_listing_id,
        i.notes,
        i.attributes,
        i.asin,
        i.order_id,
        i.image_url,
        i.etv,
        i.tax_cost,
        inv.invoice_ref
      FROM auction_items i
      LEFT JOIN auction_invoices inv ON i.invoice_id = inv.id
      WHERE i.user_id = ?
        AND (
          i.is_vinescout = 1
          OR (i.asin IS NOT NULL AND i.asin != '')
          OR inv.invoice_ref LIKE 'AMAZON-%'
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
      LIMIT 300
    `;
    const vscoutRows = (await env.DB.prepare(vscoutQuery).bind(payload.userId).all())?.results || [];

    // 2. Fetch all recorded sales to map existing links
    const salesRows = (await env.DB.prepare(`
      SELECT id, item_id, ebay_order_id, sale_date, gross_sale_price, platform
      FROM auction_sales
      WHERE user_id = ?
    `).bind(payload.userId).all())?.results || [];

    const salesByOrderId = new Map();
    const salesByItemId = new Map();
    for (const s of salesRows) {
      // Dual-format matching (migration 0019): index stored IDs under exact and
      // alias keys so modern Fulfillment orderId values match legacy or synthetic IDs.
      for (const alias of getEbayOrderIdAliases(s.ebay_order_id)) {
        const key = alias.toUpperCase();
        if (!salesByOrderId.has(key)) salesByOrderId.set(key, s);
      }
      if (s.item_id) salesByItemId.set(String(s.item_id).trim(), s);
    }

    const findExistingSaleForOrder = (order, line) => {
      const candidates = [
        order?.orderId,
        order?.legacyOrderId,
        line?.lineItemId,
        line?.legacyItemId ? `${line.legacyItemId}-sale` : null
      ];
      for (const candidate of candidates) {
        for (const alias of getEbayOrderIdAliases(candidate)) {
          const hit = salesByOrderId.get(alias.toUpperCase());
          if (hit) return hit;
        }
      }
      return null;
    };

    // 3. Format Vine Scout items
    const parsedVScoutItems = vscoutRows.map(row => {
      let asin = row.asin ? String(row.asin).trim().toUpperCase() : null;
      let orderId = row.order_id ? String(row.order_id).trim() : null;
      let etv = row.etv != null ? Number(row.etv) : null;
      let taxCost = row.tax_cost != null ? Number(row.tax_cost) : null;
      let imageUrl = row.image_url || null;
      let liquidated = false;
      let linkedEbayOrderId = null;

      if (row.attributes) {
        try {
          const attrs = typeof row.attributes === 'string' ? JSON.parse(row.attributes) : row.attributes;
          if (attrs && typeof attrs === 'object') {
            if (!asin && attrs.asin) asin = String(attrs.asin).trim().toUpperCase();
            if (!orderId && attrs.order_id) orderId = String(attrs.order_id).trim();
            if (etv == null && attrs.etv != null) etv = Number(attrs.etv);
            if (taxCost == null && attrs.tax_cost != null) taxCost = Number(attrs.tax_cost);
            if (!imageUrl) {
              if (attrs.image_url) imageUrl = attrs.image_url;
              else if (Array.isArray(attrs.image_urls) && attrs.image_urls[0]) imageUrl = attrs.image_urls[0];
              else if (attrs.ebay_image_url) imageUrl = attrs.ebay_image_url;
            }

            if (attrs.outpost_liquidated) liquidated = true;
            if (attrs.ebay_order_id) linkedEbayOrderId = String(attrs.ebay_order_id);
          }
        } catch (_) {}
      }

      // Fallback ASIN extraction from notes
      if (!asin && row.notes) {
        const m = row.notes.match(/(?:ASIN:\s*|dp\/)(B[0-9A-Z]{9})/i);
        if (m && m[1]) asin = m[1].toUpperCase();
      }

      const existingSale = salesByItemId.get(row.id);
      const isSold = row.status === 'Sold' || liquidated || Boolean(existingSale);

      return {
        id: row.id,
        item_name: row.item_name,
        sku: row.sku,
        status: row.status,
        unit_price: row.unit_price,
        true_total_cost: row.true_total_cost,
        current_list_price: row.current_list_price,
        ebay_listing_id: row.ebay_listing_id,
        asin,
        amazon_order_id: orderId,
        etv,
        tax_cost: taxCost,
        image_url: imageUrl,
        is_sold: isSold,
        sale_id: existingSale?.id || null,
        linked_ebay_order_id: linkedEbayOrderId || existingSale?.ebay_order_id || null
      };
    });

    // 4. Flatten all sold line items from eBay Fulfillment orders
    const soldLineItems = [];
    for (const order of ebayOrders) {
      const orderId = String(order.orderId || '').trim();
      const creationDate = order.creationDate || null;
      const saleDate = creationDate ? creationDate.split('T')[0] : '';
      const buyerHandle = order.buyer?.username || '';
      const paymentStatus = order.orderPaymentStatus || order.orderFulfillmentStatus || 'PAID';

      for (const line of (order.lineItems || [])) {
        const lineItemId = String(line.lineItemId || '').trim();
        const legacyItemId = String(line.legacyItemId || '').trim();
        const title = line.title || '';
        const sku = String(line.sku || '').trim();
        const lineItemCost = parseFloat(line.lineItemCost?.value || '0');
        const deliveryCost = parseFloat(line.deliveryCost?.shippingCost?.value || order.pricingSummary?.deliveryCost?.value || '0');
        const imageUrl = line.image?.imageUrl || null;

        const existingSale = findExistingSaleForOrder(order, line);
        const isMatched = Boolean(existingSale);

        soldLineItems.push({
          order_id: orderId,
          legacy_order_id: String(order.legacyOrderId || '').trim(),
          line_item_id: lineItemId,
          legacy_item_id: legacyItemId,
          title,
          sku,
          price: lineItemCost,
          delivery_cost: deliveryCost,
          sale_date: saleDate,
          buyer_handle: buyerHandle,
          payment_status: paymentStatus,
          image_url: imageUrl,
          is_matched: isMatched,
          matched_sale_id: existingSale?.id || null,
          matched_item_id: existingSale?.item_id || null
        });
      }
    }

    // 5. Build Suggested Matches & Categorize
    const suggestedMatches = [];
    const alreadyMatched = [];
    const matchedLineKeys = new Set();
    const matchedItemIds = new Set();
    const getLineKey = (line) => `${line.order_id}:${line.line_item_id || line.legacy_item_id || '0'}`;

    // Identify already matched pairs
    for (const line of soldLineItems) {
      if (line.is_matched && line.matched_item_id) {
        const matchedItem = parsedVScoutItems.find(it => it.id === line.matched_item_id);
        alreadyMatched.push({
          ebay_order: line,
          vinescout_item: matchedItem || { id: line.matched_item_id, item_name: 'Matched Item' }
        });
        matchedLineKeys.add(getLineKey(line));
        matchedItemIds.add(line.matched_item_id);
      }
    }

    // Also check Vine Scout items that already have linked_ebay_order_id
    for (const it of parsedVScoutItems) {
      if (it.linked_ebay_order_id && !matchedItemIds.has(it.id)) {
        const matchingLine = soldLineItems.find(l =>
          ebayOrderIdsEquivalent(l.order_id, it.linked_ebay_order_id) ||
          (l.legacy_order_id && ebayOrderIdsEquivalent(l.legacy_order_id, it.linked_ebay_order_id))
        );
        if (matchingLine && !matchedLineKeys.has(getLineKey(matchingLine))) {
          alreadyMatched.push({
            ebay_order: matchingLine,
            vinescout_item: it
          });
          matchedLineKeys.add(getLineKey(matchingLine));
          matchedItemIds.add(it.id);
        }
      }
    }

    // Find suggested matches for unmatched eBay lines
    const unmatchedSoldEbay = soldLineItems.filter(l => !matchedLineKeys.has(getLineKey(l)));
    const availableVScoutItems = parsedVScoutItems.filter(it => !matchedItemIds.has(it.id));

    for (const ebayItem of unmatchedSoldEbay) {
      let bestMatch = null;
      let highestScore = 0;
      let matchReason = '';

      for (const vItem of availableVScoutItems) {
        // Tier 1: Exact ASIN or Listing ID match
        const asinInSku = vItem.asin && ebayItem.sku.toUpperCase().includes(vItem.asin);
        const asinInTitle = vItem.asin && ebayItem.title.toUpperCase().includes(vItem.asin);
        const listingMatch = vItem.ebay_listing_id && (vItem.ebay_listing_id === ebayItem.legacy_item_id);

        if (listingMatch) {
          bestMatch = vItem;
          highestScore = 1.0;
          matchReason = 'eBay Listing ID Exact Match';
          break;
        }

        if (asinInSku) {
          bestMatch = vItem;
          highestScore = 1.0;
          matchReason = `ASIN Exact Match in SKU (${vItem.asin})`;
          break;
        }

        if (asinInTitle) {
          bestMatch = vItem;
          highestScore = 0.98;
          matchReason = `ASIN Exact Match in Title (${vItem.asin})`;
          break;
        }

        // Tier 2: Token-based keyword fuzzy matching
        const forwardScore = calculateSimilarity(ebayItem.title, vItem.item_name);
        const reverseScore = calculateSimilarity(vItem.item_name, ebayItem.title);
        const combinedScore = (forwardScore * 0.6) + (reverseScore * 0.4);

        if (combinedScore > highestScore && combinedScore >= FUZZY_MATCH_THRESHOLD) {
          highestScore = combinedScore;
          bestMatch = vItem;
          matchReason = `Title Similarity (${Math.round(combinedScore * 100)}%)`;
        }
      }

      if (bestMatch && highestScore >= FUZZY_MATCH_THRESHOLD) {
        suggestedMatches.push({
          confidence: parseFloat(highestScore.toFixed(2)),
          high_confidence: highestScore >= HIGH_CONFIDENCE_THRESHOLD,
          match_reason: matchReason,
          ebay_order: ebayItem,
          vinescout_item: bestMatch
        });
      }
    }

    // Sort suggested matches by confidence descending
    suggestedMatches.sort((a, b) => b.confidence - a.confidence);

    return ok({
      suggested_matches: suggestedMatches,
      unmatched_sold_ebay: unmatchedSoldEbay,
      unmatched_vinescout_items: availableVScoutItems,
      already_matched: alreadyMatched,
      counts: {
        suggested: suggestedMatches.length,
        unmatched_ebay: unmatchedSoldEbay.length,
        unmatched_vscout: availableVScoutItems.length,
        already_matched: alreadyMatched.length
      }
    });
  });
}

/**
 * POST /api/ebay/match-sold-vinescout
 * Reconciles an eBay sold order with a specific Vine Scout inventory item.
 * Updates item status to 'Sold', updates attributes with outpost_liquidated: 1,
 * creates/updates the auction_sales record with landed COGS, and reconciles fees.
 */
export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database binding unavailable', 500);

    let body = {};
    try { body = await request.json(); } catch (_) {}

    const {
      item_id,
      ebay_order_id,
      ebay_listing_id,
      sale_price,
      sale_date,
      buyer_handle,
      buyer_shipping_paid = 0,
      actual_shipping_cost = 0,
      confirm
    } = body;

    if (confirm !== true) {
      return err('Explicit user confirmation (confirm: true) is required to reconcile this match', 400);
    }

    if (!item_id) return err('item_id is required', 400);
    if (!ebay_order_id) return err('ebay_order_id is required', 400);

    // 1. Fetch Vine Scout item
    const item = await env.DB.prepare(`
      SELECT * FROM auction_items WHERE id = ? AND user_id = ?
    `).bind(item_id, payload.userId).first();

    if (!item) return err('Item not found or does not belong to this account', 404);

    let price, bShip, aShip;
    try {
      price = sale_price !== undefined ? validateNonNegativeMoney(sale_price, 'sale_price') : null;
      bShip = validateNonNegativeMoney(buyer_shipping_paid, 'buyer_shipping_paid') || 0;
      aShip = validateNonNegativeMoney(actual_shipping_cost, 'actual_shipping_cost') || 0;
    } catch (ve) {
      return err(ve.message, 400);
    }

    // TUBR safeguard: never invent sale price (current_list_price/$0) or sale date (today)
    const saleDateMatch = sale_date ? String(sale_date).trim().match(/^(\d{4}-\d{2}-\d{2})/) : null;
    if (price === null || !Number.isFinite(price) || price <= 0 || !saleDateMatch) {
      return ok({
        success: false,
        conflict: true,
        code: 'REAL_SALE_DATA_REQUIRED',
        error: 'Real sale_price (> $0) and sale_date (YYYY-MM-DD) from eBay order data or manual input are required before marking an item Sold.'
      }, 400);
    }
    const finalSaleDate = saleDateMatch[1];
    const buyer = buyer_handle || body.buyerHandle || '';
    const daysOnMarket = daysBetween(item.date_listed || item.date_acquired, finalSaleDate);

    // 2. Update auction_items status and attributes
    let attrs = {};
    if (item.attributes) {
      try {
        attrs = typeof item.attributes === 'string' ? JSON.parse(item.attributes) : item.attributes;
      } catch (_) {}
    }

    attrs.outpost_liquidated = 1;
    attrs.sale_price = price;
    attrs.sold_at = finalSaleDate;
    attrs.ebay_order_id = String(ebay_order_id);
    if (buyer) attrs.buyer_handle = buyer;

    await env.DB.prepare(`
      UPDATE auction_items
      SET status = 'Sold',
          actual_sell_price = ?,
          date_sold = ?,
          days_on_market = ?,
          ebay_listing_id = COALESCE(?, ebay_listing_id),
          attributes = ?,
          updated_at = datetime('now')
      WHERE id = ? AND user_id = ?
    `).bind(
      price,
      finalSaleDate,
      daysOnMarket,
      ebay_listing_id ? String(ebay_listing_id) : null,
      JSON.stringify(attrs),
      item.id,
      payload.userId
    ).run();

    // 3. Resolve the eBay fee schedule for this category. T-09 item 2: the *100 is
    // GONE. roi_pct is a FRACTION everywhere in this codebase; multiplying here
    // was what made a VineScout-matched sale render as 3500% beside a correct
    // portfolio figure. computeSaleMetrics now produces it, and it is stored and
    // returned as a fraction.
    const feeStructure = calculateEbayCategoryFees(item.category_id, item.category, price, {
      defaultFeePct: DEFAULT_PLATFORM_FEE_PCT
    });

    // 4. Normalize + upsert via the single shared sales module (T-08).
    const record = normalizeSaleInput({
      item_id: item.id,
      sale_date: finalSaleDate,
      platform: 'eBay',
      ebay_order_id: String(ebay_order_id),
      buyer_handle: buyer,
      gross_sale_price: price,
      buyer_shipping_paid: bShip,
      actual_shipping_cost: aShip,
      platform_fee_pct: feeStructure.fee_pct,
      platform_flat_fee: feeStructure.flat_fee,
      true_total_cost: item.true_total_cost
    }, item);

    let savedSale;
    try {
      savedSale = await upsertSale(env, payload.userId, record);
    } catch (saleErr) {
      console.error('[match-sold-vinescout] Failed to save sale, reverting item:', saleErr);
      await env.DB.prepare(`
        UPDATE auction_items
        SET status = ?,
            ebay_listing_id = ?,
            attributes = ?,
            updated_at = datetime('now')
        WHERE id = ? AND user_id = ?
      `).bind(
        item.status,
        item.ebay_listing_id || null,
        item.attributes,
        item.id,
        payload.userId
      ).run().catch(() => {});
      return err('Failed to record matched sale. Item state restored.', 500);
    }
    const saleId = savedSale.id;
    const roiPct = record.roi_pct;
    const netProfit = record.net_profit;

    // 5. Asynchronous Finances / Fee Reconciliation
    try {
      const accessToken = await getEbayUserToken(env, payload.userId).catch(() => null);
      if (accessToken) {
        const finances = await fetchEbayOrderFinances(env, accessToken, ebay_order_id).catch(() => null);
        if (finances?.finances_available) {
          const orderData = {
            orderId: ebay_order_id,
            saleDate: finalSaleDate,
            buyerHandle: buyer,
            lineItemCost: price,
            deliveryCost: bShip,
            actualShippingCost: aShip
          };
          await reconcileAndSaveEbaySale(env, payload.userId, item, orderData, finances).catch(() => {});
        }
      }
    } catch (reconErr) {
      console.warn('[match-sold-vinescout] Fee reconciliation background error:', reconErr);
    }

    const matchOpId = createOperationId('match');
    await writeSyncAuditSafe(env, {
      operation_id: matchOpId,
      phase: 'single',
      user_id: payload.userId,
      item,
      actor: resolveActor(request),
      operation: SYNC_OPERATIONS.SALE_CREATE,
      direction: 'ebay_to_outpost',
      route: 'POST /api/ebay/match-sold-vinescout',
      changes: [
        { field: 'status', before: item.status, after: 'Sold' },
        { field: 'actual_sell_price', before: item.actual_sell_price, after: price },
        { field: 'date_sold', before: item.date_sold, after: finalSaleDate },
        { field: 'ebay_order_id', before: null, after: String(ebay_order_id) }
      ],
      result: 'applied',
      reversible: false,
      irreversible_reason: 'Sale creation cannot be undone automatically.'
    });

    return ok({
      success: true,
      operation_id: matchOpId,
      sale_id: saleId,
      item_id: item.id,
      ebay_order_id: String(ebay_order_id),
      net_profit: netProfit,
      roi_pct: roiPct
    });
  });
}
