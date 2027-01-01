import { hashTokenForLog } from '../../utils/auth.js';
import { checkRateLimit } from '../../utils/rateLimit.js';
import { resolveExportAuth } from '../../utils/vinescoutExportAuth.js';
import { DEFAULT_PLATFORM_FEE_PCT, DEFAULT_PLATFORM_FLAT_FEE } from '../../utils/constants.js';

// Bounded sold-status export window: VScout reads the most recent 500 sold rows per user.
const SOLD_EXPORT_LIMIT = 500;

/**
 * Resolves Vine linkage for a sold row. Unlike the active-inventory lineage gate
 * (which is kept byte-identical), the sold export also accepts the promoted
 * auction_items columns asin / order_id / is_vinescout (parity with
 * functions/api/sync/vinescout-catalog.js).
 */
function resolveSoldVineLinkage(row) {
  let asin = null;
  let orderId = null;
  let isVine = false;

  if (row.attributes) {
    try {
      const parsed = typeof row.attributes === 'string' ? JSON.parse(row.attributes) : row.attributes;
      if (parsed && typeof parsed === 'object') {
        if (parsed.asin) asin = String(parsed.asin).trim().toUpperCase();
        if (parsed.order_id || parsed.orderId) orderId = String(parsed.order_id || parsed.orderId).trim();
        if (parsed.source === 'amazon_vinescout' || parsed.is_vinescout) isVine = true;
      }
    } catch (_) {}
  }

  if (row.notes) {
    if (!asin) {
      const mAsin = row.notes.match(/\b(B0[A-Z0-9]{8})\b/i);
      if (mAsin) asin = mAsin[1].toUpperCase();
    }
    if (!orderId) {
      const mOrderExact = row.notes.match(/Order ID:\s*([^\s|]+)/i);
      if (mOrderExact) {
        orderId = mOrderExact[1].trim();
      } else {
        const mOrder = row.notes.match(/\b(\d{3}-\d{7}-\d{7})\b/);
        if (mOrder) orderId = mOrder[1];
      }
    }
  }

  if (!asin && row.invoice_ref) {
    const mInv = row.invoice_ref.match(/AMAZON-(B0[A-Z0-9]{8})/i);
    if (mInv) asin = mInv[1].toUpperCase();
  }

  // Promoted column lineage (parity with vinescout-catalog.js).
  if (!asin && row.asin) asin = String(row.asin).trim().toUpperCase();
  if (!orderId && row.order_id) orderId = String(row.order_id).trim();
  if (Number(row.is_vinescout) === 1) isVine = true;

  if (asin || orderId || (row.invoice_ref && row.invoice_ref.startsWith('AMAZON-'))) {
    isVine = true;
  }

  return { asin: asin || null, orderId: orderId || null, isVine };
}

/**
 * Names the key VScout should match this sold row on. asin + order_id is the
 * authoritative cross-system key because a local SKU can legitimately differ
 * from the Outpost SKU for the same physical unit.
 */
function resolveSoldMatchBasis(linkage) {
  if (linkage.asin && linkage.orderId) return 'asin_order_id';
  if (linkage.asin) return 'asin';
  if (linkage.orderId) return 'order_id';
  return 'sku';
}

/**
 * Fail closed on price: returns null when both gross_sale_price (auction_sales)
 * and actual_sell_price (auction_items) are absent or non-positive.
 */
function resolveSoldPrice(row) {
  const gross = row.gross_sale_price === null || row.gross_sale_price === undefined ? NaN : parseFloat(row.gross_sale_price);
  if (Number.isFinite(gross) && gross > 0) return gross;
  const actual = row.actual_sell_price === null || row.actual_sell_price === undefined ? NaN : parseFloat(row.actual_sell_price);
  if (Number.isFinite(actual) && actual > 0) return actual;
  return null;
}

/**
 * Fail closed on date: sale_date, then date_sold, then null. Never invents today.
 */
function resolveSoldDate(row) {
  const saleDate = row.sale_date === null || row.sale_date === undefined ? '' : String(row.sale_date).trim();
  if (saleDate) return saleDate;
  const dateSold = row.date_sold === null || row.date_sold === undefined ? '' : String(row.date_sold).trim();
  if (dateSold) return dateSold;
  return null;
}

export async function onRequestGet({ request, env }) {
  const correlationId = crypto.randomUUID();
  try {
    // Rate limiting: 30 requests per 60 seconds per IP
    const ip = request.headers.get('CF-Connecting-IP') || 'export-unknown';
    const rl = await checkRateLimit(env?.RATE_LIMIT_KV, `vinescout-inventory:${ip}`, 30, 60, false, env?.RATE_LIMIT_DO);
    if (!rl.allowed) {
      return new Response(JSON.stringify({ error: 'Too many requests. Please wait before retrying.' }), {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': String(rl.retryAfter) }
      });
    }

    const auth = await resolveExportAuth(request, env);

    if (!auth.userId) {
      if (!auth.credential) {
        return new Response(JSON.stringify({ error: 'Unauthorized: missing auth token', correlation_id: correlationId }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      const tokenHash = await hashTokenForLog(auth.credential);
      console.warn(`[VINESCOUT_INVENTORY_EXPORT] Auth failed. Credential hash: ${tokenHash}`);
      console.log(`[VINESCOUT_INVENTORY_EXPORT] ${JSON.stringify({ event: 'auth_failed', correlation_id: correlationId, credential_hash: tokenHash })}`);
      return new Response(JSON.stringify({ error: 'Unauthorized: invalid API token. Create an integration secret in Settings, API Integrations.', correlation_id: correlationId }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    const userId = auth.userId;

    const query = `
      SELECT 
        i.id,
        i.item_name,
        i.sku,
        i.status,
        i.platform,
        i.platform_fee_pct,
        i.platform_flat_fee,
        i.est_shipping_cost,
        i.current_list_price,
        i.suggested_list_price,
        i.min_sell_price,
        i.boost_pct,
        i.target_margin_pct,
        i.ebay_listing_id,
        i.notes,
        i.attributes,
        v.invoice_ref
      FROM auction_items i
      LEFT JOIN auction_invoices v ON i.invoice_id = v.id
      WHERE i.status IN ('Listed', 'Available')
        AND i.user_id = ?
    `;

    const { results } = await env.DB.prepare(query).bind(userId).all();

    // Sold-status export (additive): sold/returned items by SKU, newest first, bounded.
    const soldQuery = `
      SELECT
        i.id,
        i.item_name,
        i.sku,
        i.status,
        i.platform,
        i.ebay_listing_id,
        i.date_sold,
        i.actual_sell_price,
        i.asin,
        i.order_id,
        i.is_vinescout,
        i.notes,
        i.attributes,
        s.sale_date,
        s.gross_sale_price,
        v.invoice_ref
      FROM auction_items i
      LEFT JOIN auction_sales s ON s.item_id = i.id
      LEFT JOIN auction_invoices v ON i.invoice_id = v.id
      WHERE i.user_id = ?
        AND i.status IN ('Sold', 'Returned')
        AND i.sku IS NOT NULL
        AND TRIM(i.sku) != ''
      ORDER BY COALESCE(i.date_sold, s.sale_date) DESC
      LIMIT ?
    `;

    const { results: soldResults } = await env.DB.prepare(soldQuery).bind(userId, SOLD_EXPORT_LIMIT).all();

    const inventoryList = (results || []).map(row => {
      let asin = null;
      let orderId = null;
      let isVine = false;

      if (row.attributes) {
        try {
          const parsed = typeof row.attributes === 'string' ? JSON.parse(row.attributes) : row.attributes;
          if (parsed && typeof parsed === 'object') {
            if (parsed.asin) asin = String(parsed.asin).trim().toUpperCase();
            if (parsed.order_id || parsed.orderId) orderId = String(parsed.order_id || parsed.orderId).trim();
            if (parsed.source === 'amazon_vinescout' || parsed.is_vinescout) isVine = true;
          }
        } catch (_) {}
      }

      if (row.notes) {
        if (!asin) {
          const mAsin = row.notes.match(/\b(B0[A-Z0-9]{8})\b/i);
          if (mAsin) asin = mAsin[1].toUpperCase();
        }
        if (!orderId) {
          const mOrderExact = row.notes.match(/Order ID:\s*([^\s|]+)/i);
          if (mOrderExact) {
            orderId = mOrderExact[1].trim();
          } else {
            const mOrder = row.notes.match(/\b(\d{3}-\d{7}-\d{7})\b/);
            if (mOrder) orderId = mOrder[1];
          }
        }
      }

      if (!asin && row.invoice_ref) {
        const mInv = row.invoice_ref.match(/AMAZON-(B0[A-Z0-9]{8})/i);
        if (mInv) asin = mInv[1].toUpperCase();
      }

      if (asin || orderId || (row.invoice_ref && row.invoice_ref.startsWith('AMAZON-'))) {
        isVine = true;
      }

      if (!isVine) return null;

      const isListed = Boolean(row.status === 'Listed' || (row.current_list_price && row.current_list_price > 0) || row.ebay_listing_id);

      return {
        id: row.id,
        sku: row.sku || null,
        asin: asin || null,
        orderId: orderId || null,
        title: row.item_name || '',
        status: row.status || 'Available',
        isListed: isListed,
        platform: row.platform || 'eBay',
        feePct: (row.platform_fee_pct !== null && row.platform_fee_pct !== undefined) ? (parseFloat(row.platform_fee_pct) > 1 ? parseFloat(row.platform_fee_pct) : parseFloat(row.platform_fee_pct) * 100) : (DEFAULT_PLATFORM_FEE_PCT * 100),
        flatFee: (row.platform_flat_fee !== null && row.platform_flat_fee !== undefined) ? parseFloat(row.platform_flat_fee) : DEFAULT_PLATFORM_FLAT_FEE,
        shippingCost: (row.est_shipping_cost !== null && row.est_shipping_cost !== undefined) ? parseFloat(row.est_shipping_cost) : 0,
        boostPct: (row.boost_pct !== null && row.boost_pct !== undefined) ? parseFloat(row.boost_pct) : 0,
        currentListPrice: (row.current_list_price !== null && row.current_list_price !== undefined) ? parseFloat(row.current_list_price) : null,
        suggestedListPrice: (row.suggested_list_price !== null && row.suggested_list_price !== undefined) ? parseFloat(row.suggested_list_price) : null,
        minSellPrice: (row.min_sell_price !== null && row.min_sell_price !== undefined) ? parseFloat(row.min_sell_price) : null,
        ebayListingId: row.ebay_listing_id || null
      };
    }).filter(Boolean);

    const soldList = (soldResults || []).map(row => {
      const linkage = resolveSoldVineLinkage(row);
      const salePrice = resolveSoldPrice(row);
      const saleDate = resolveSoldDate(row);

      return {
        id: row.id,
        sku: row.sku || null,
        asin: linkage.asin,
        orderId: linkage.orderId,
        title: row.item_name || '',
        status: row.status || 'Sold',
        platform: row.platform || 'eBay',
        salePrice,
        saleDate,
        ebayListingId: row.ebay_listing_id || null,
        isVine: linkage.isVine,
        // Additive snake_case aliases plus the match key VScout reconciles on.
        order_id: linkage.orderId,
        sale_price: salePrice,
        sale_date: saleDate,
        match_basis: resolveSoldMatchBasis(linkage),
        correlation_id: correlationId
      };
    });

    console.log(`[VINESCOUT_INVENTORY_EXPORT] ${JSON.stringify({
      event: 'export_ok',
      correlation_id: correlationId,
      auth_basis: auth.basis,
      active_count: inventoryList.length,
      sold_count: soldList.length,
      sold_limit: SOLD_EXPORT_LIMIT
    })}`);

    return new Response(JSON.stringify({
      success: true,
      correlation_id: correlationId,
      data: inventoryList,
      sold: soldList
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });

  } catch (error) {
    console.error(`[VINESCOUT_INVENTORY_EXPORT] ${JSON.stringify({
      event: 'export_error',
      correlation_id: correlationId,
      message: error && error.message ? String(error.message) : 'unknown'
    })}`);
    return new Response(JSON.stringify({ error: 'Internal Server Error', correlation_id: correlationId }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' }
    });
  }
}
