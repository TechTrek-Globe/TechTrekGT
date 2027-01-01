import { resolveIntegrationUserId } from '../../utils/apiIntegrations.js';
import { getAllTokensFromRequest, hashTokenForLog } from '../../utils/auth.js';
import { checkRateLimit } from '../../utils/rateLimit.js';

/**
 * Fail closed on price: returns null when both gross_sale_price (auction_sales)
 * and actual_sell_price (auction_items) are absent or non-positive.
 */
function resolveSalePrice(row) {
  const gross = row.gross_sale_price === null || row.gross_sale_price === undefined ? NaN : parseFloat(row.gross_sale_price);
  if (Number.isFinite(gross) && gross > 0) return gross;
  const actual = row.actual_sell_price === null || row.actual_sell_price === undefined ? NaN : parseFloat(row.actual_sell_price);
  if (Number.isFinite(actual) && actual > 0) return actual;
  return null;
}

/**
 * Fail closed on date: sale_date, then date_sold, then null. Never invents today.
 */
function resolveSaleDate(row) {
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
    const rl = await checkRateLimit(env?.RATE_LIMIT_KV, `vinescout-sales:${ip}`, 30, 60, false, env?.RATE_LIMIT_DO);
    if (!rl.allowed) {
      return new Response(JSON.stringify({ error: 'Too many requests. Please wait before retrying.' }), {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': String(rl.retryAfter) }
      });
    }

    let rawAuth = (request.headers.get('X-VineScout-Auth') ||
      (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')).trim();

    if (!rawAuth) {
      const tokens = getAllTokensFromRequest(request);
      if (tokens.length > 0) rawAuth = tokens[0];
    }

    if (!rawAuth) {
      return new Response(JSON.stringify({ error: 'Unauthorized: missing auth token' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    const userId = await resolveIntegrationUserId(rawAuth, env);

    if (!userId) {
      const tokenHash = await hashTokenForLog(rawAuth);
      console.warn(`[VINESCOUT_SALES_EXPORT] Auth failed. Credential hash: ${tokenHash}`);
      return new Response(JSON.stringify({ error: 'Unauthorized: invalid API token. Create an integration secret in Settings, API Integrations.' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    const query = `
      SELECT 
        s.id as sale_id,
        s.platform,
        s.gross_sale_price,
        s.net_proceeds,
        s.true_total_cost,
        s.net_profit,
        s.roi_pct,
        s.platform_fees_amt,
        s.actual_shipping_cost,
        s.sale_date,
        i.id as item_id,
        i.item_name,
        i.sku,
        i.notes,
        i.attributes,
        i.asin,
        i.order_id,
        i.is_vinescout,
        i.date_sold,
        i.actual_sell_price,
        v.invoice_ref
      FROM auction_sales s
      JOIN auction_items i ON s.item_id = i.id
      LEFT JOIN auction_invoices v ON i.invoice_id = v.id
      WHERE s.user_id = ?
    `;

    const { results } = await env.DB.prepare(query).bind(userId).all();

    const salesList = (results || []).map(row => {
      let asin = null;
      let orderId = null;
      let isVine = false;

      // 1. Try attributes JSON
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

      // 2. Try notes parsing (e.g. "ASIN: B0GQ4KD8C5 | Order ID: 111-2222222-3333333")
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

      // 3. Try invoice_ref (e.g. "AMAZON-B0GQ4KD8C5-2026-08-26")
      if (!asin && row.invoice_ref) {
        const mInv = row.invoice_ref.match(/AMAZON-(B0[A-Z0-9]{8})/i);
        if (mInv) asin = mInv[1].toUpperCase();
      }

      // 4. Promoted column lineage (parity with vinescout-catalog.js)
      if (!asin && row.asin) asin = String(row.asin).trim().toUpperCase();
      if (!orderId && row.order_id) orderId = String(row.order_id).trim();
      if (Number(row.is_vinescout) === 1) isVine = true;

      if (asin || orderId || (row.invoice_ref && row.invoice_ref.startsWith('AMAZON-'))) {
        isVine = true;
      }

      if (!isVine) return null;

      return {
        sku: row.sku || null,
        asin: asin || null,
        orderId: orderId || null,
        title: row.item_name || '',
        platform: row.platform || 'Outpost',
        salePrice: resolveSalePrice(row),
        netProceeds: (row.net_proceeds !== null && row.net_proceeds !== undefined) ? parseFloat(row.net_proceeds) : null,
        netProfit: (row.net_profit !== null && row.net_profit !== undefined) ? parseFloat(row.net_profit) : null,
        trueCost: (row.true_total_cost !== null && row.true_total_cost !== undefined) ? parseFloat(row.true_total_cost) : null,
        roiPct: (row.roi_pct !== null && row.roi_pct !== undefined) ? parseFloat(row.roi_pct) : null,
        platformFees: (row.platform_fees_amt !== null && row.platform_fees_amt !== undefined) ? parseFloat(row.platform_fees_amt) : 0,
        shippingCost: (row.actual_shipping_cost !== null && row.actual_shipping_cost !== undefined) ? parseFloat(row.actual_shipping_cost) : 0,
        saleDate: resolveSaleDate(row)
      };
    }).filter(Boolean);

    console.log(`[VINESCOUT_SALES_EXPORT] ${JSON.stringify({
      event: 'export_ok',
      correlation_id: correlationId,
      sale_count: salesList.length
    })}`);

    return new Response(JSON.stringify({
      success: true,
      correlation_id: correlationId,
      data: salesList
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });

  } catch (error) {
    console.error(`[VINESCOUT_SALES_EXPORT] ${JSON.stringify({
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
