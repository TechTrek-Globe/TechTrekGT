import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { computePricingFloors, computeItemProration, validateNonNegativeMoney } from '../../utils/auction.js';
import {
  DEFAULT_PLATFORM_FEE_PCT,
  DEFAULT_PLATFORM_FLAT_FEE,
  DEFAULT_TARGET_MARGIN_PCT,
  enforceMinShippingCost
} from '../../utils/constants.js';
import { fetchWithTimeout } from '../ebay/tokenHelper.js';
import { generateUniqueSku } from '../utils/sku.js';
import {
  findDuplicateInventoryMatch,
  isDuplicateBlockingStatus,
  auditDuplicateBlocked
} from '../../utils/duplicateGuard.js';
import {
  ALL_ITEM_CATEGORIES,
  resolveItemType,
  normalizeConditionLabel,
  getSmartShippingDefault
} from '../../utils/itemTypeSchema.js';

/**
 * POST /api/import/amazon-url
 *
 * URL-based Amazon product ingestion. Authenticated via standard SSO JWT cookie.
 * Designed for use from the Outpost UI (not VineScout extension).
 *
 * Body:
 * {
 *   url:        string  (required) - any Amazon product URL containing /dp/ASIN or /gp/product/ASIN
 *   vine_value: number  (required) - ETV / fair market value (cannot be inferred from scraper)
 *   tax_value?: number  - tax charged by Vine
 *   category?:  string  - override category returned by gateway
 *   notes?:     string  - optional free text
 * }
 *
 * Flow:
 *   1. Validate + extract ASIN from URL
 *   2. Call Landing Gateway POST /api/amazon/fetch to hydrate title, images, specs
 *   3. Create auction_invoice + auction_item with attributes JSON blob
 *   4. Return item_id and invoice_ref
 */
export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const body = await request.json().catch(() => ({}));
    const { url, vine_value, tax_value, category: categoryOverride, notes } = body;

    if (!url || typeof url !== 'string' || !url.trim()) {
      return err('url is required', 400);
    }
    if (vine_value === undefined || vine_value === null || isNaN(Number(vine_value))) {
      return err('vine_value (ETV) is required', 400);
    }

    // --- Extract ASIN ---
    // Handles: /dp/ASIN, /gp/product/ASIN, /d/ASIN, query param ?asin=ASIN
    const asinMatch = url.match(/\/(?:dp|gp\/product|d)\/([A-Z0-9]{10})/i)
      || url.match(/[?&]asin=([A-Z0-9]{10})/i);

    if (!asinMatch) {
      return err('Could not extract a valid ASIN from the provided URL. Ensure the URL contains /dp/XXXXXXXXXX.', 400);
    }

    const cleanAsin  = asinMatch[1].toUpperCase();
    let unitPrice = 0;
    let taxAmt = 0;
    try {
      unitPrice = validateNonNegativeMoney(vine_value, 'vine_value') ?? 0;
      taxAmt    = validateNonNegativeMoney(tax_value, 'tax_value') ?? 0;
    } catch (e) {
      return err(e.message, 400);
    }
    // MED-10: $0 vine_value (ETV) and $0 tax_value are legitimate defaults for zero-ETV items.
    // Upstream validation guarantees non-negative bounds.
    const today      = new Date().toISOString().split('T')[0];
    const invoiceRef = `AMAZON-${cleanAsin}-${today}`;

    // --- Call Landing Gateway to hydrate product details ---
    let gatewayTitle    = cleanAsin; // fallback if gateway fails
    let gatewayCategory = categoryOverride || 'Other';
    let gatewayImages   = [];
    let gatewaySpecs    = {};

    try {
      const reqUrl       = new URL(request.url);
      const gatewayBase  = reqUrl.hostname === 'localhost' || reqUrl.hostname === '127.0.0.1'
        ? `${reqUrl.protocol}//${reqUrl.hostname}:8787`
        : 'https://techtrekgt.com';

      const gatewayRes = await fetchWithTimeout(`${gatewayBase}/api/amazon/fetch`, {
        method:  'POST',
        headers: {
          'Content-Type': 'application/json',
          'Cookie':        request.headers.get('Cookie') || ''
        },
        body: JSON.stringify({ asin: cleanAsin })
      }, 15000);

      if (gatewayRes.ok) {
        const gwData = await gatewayRes.json().catch(() => ({}));
        if (gwData.title)    gatewayTitle    = gwData.title;
        if (gwData.category) gatewayCategory = categoryOverride || gwData.category || 'Other';
        if (Array.isArray(gwData.images) && gwData.images.length > 0) {
          gatewayImages = gwData.images;
        } else if (gwData.image_url) {
          gatewayImages = [gwData.image_url];
        }
        if (gwData.specs && typeof gwData.specs === 'object') {
          gatewaySpecs = gwData.specs;
        }
      } else {
        console.warn(`[amazon-url] Gateway returned ${gatewayRes.status} for ASIN ${cleanAsin}. Continuing with minimal data.`);
      }
    } catch (e) {
      if (e.isTimeout) {
        console.warn(`[amazon-url] Gateway call timed out after 15s for ASIN ${cleanAsin}. Continuing with minimal data.`);
      } else {
        console.warn(`[amazon-url] Gateway call failed: ${e.message}. Continuing with minimal data.`);
      }
    }

    const matchedCategory = ALL_ITEM_CATEGORIES.find(
      c => c.toLowerCase() === String(gatewayCategory || '').trim().toLowerCase()
    ) || 'Other';
    gatewayCategory = matchedCategory;
    const normalizedCondition = normalizeConditionLabel('New / Unopened');
    const resolvedItemType = resolveItemType(gatewayCategory, gatewayTitle, false);

    // Duplicate guard (shared matcher): ASIN, order ID, or normalized title + source.
    // An explicit add_another_unit flag is required to create a true second unit.
    const addAnotherUnit = body.add_another_unit === true || body.addAnotherUnit === true;
    if (!addAnotherUnit) {
      const duplicateMatch = await findDuplicateInventoryMatch(env.DB, userId, {
        asin: cleanAsin,
        title: gatewayTitle,
        source: 'amazon_url'
      });
      const duplicateCandidate = duplicateMatch.match || null;
      if (duplicateCandidate && isDuplicateBlockingStatus(duplicateCandidate.status)) {
        const attemptedSku = await generateUniqueSku(env.DB, userId, new Date(), 5);
        const audit = await auditDuplicateBlocked(env, {
          userId,
          actor: 'system_job',
          route: 'POST /api/import/amazon-url',
          existing: duplicateCandidate,
          attempted: {
            sku: attemptedSku,
            title: gatewayTitle,
            asin: cleanAsin,
            order_id: null
          },
          matched_by: duplicateMatch.matched_by,
          matched_value: duplicateMatch.matched_value,
          source: 'amazon_url'
        });
        return ok({
          success: false,
          error: 'duplicate_blocked',
          message: `Duplicate inventory match (${duplicateMatch.matched_by}): existing ${duplicateCandidate.status} item ${duplicateCandidate.sku || duplicateCandidate.id}. Pass add_another_unit: true to create a true second unit.`,
          duplicate_blocked: {
            matched_by: duplicateMatch.matched_by,
            matched_value: duplicateMatch.matched_value,
            existing_item_id: duplicateCandidate.id,
            existing_sku: duplicateCandidate.sku || null,
            existing_status: duplicateCandidate.status,
            existing_title: duplicateCandidate.item_name || null,
            attempted_sku: attemptedSku,
            requires_add_another_unit: true
          },
          audit_id: audit?.id || null,
          operation_id: audit?.operation_id || null
        }, 409);
      }
      if (duplicateCandidate) {
        return ok({
          success: true,
          item_id: duplicateCandidate.id,
          sku: duplicateCandidate.sku || null,
          is_existing: true,
          duplicate_linked: true,
          matched_by: duplicateMatch.matched_by,
          message: `Linked to existing ${duplicateCandidate.status} item ${duplicateCandidate.sku || duplicateCandidate.id} instead of creating a duplicate.`
        }, 200);
      }
    }

    // --- Build attributes JSON blob ---
    const attributes = JSON.stringify({
      source:         'amazon_url',
      asin:           cleanAsin,
      amazon_url:     `https://www.amazon.com/dp/${cleanAsin}`,
      image_urls:     gatewayImages,
      specs:          gatewaySpecs,
      etv:            unitPrice,
      tax_charged:    taxAmt,
      order_id:       null,
      vine_program:   false,
      condition:      normalizedCondition,
      condition_note: ''
    });

    // --- Fetch user default platform ---
    const plat = await env.DB.prepare(
      `SELECT fee_pct, flat_fee, name FROM auction_platforms WHERE user_id = ? AND is_default = 1 LIMIT 1`
    ).bind(userId).first() || { name: 'eBay', fee_pct: DEFAULT_PLATFORM_FEE_PCT, flat_fee: DEFAULT_PLATFORM_FLAT_FEE };

    // --- Create invoice ---
    const invoiceId = `inv-${crypto.randomUUID()}`;
    await env.DB.prepare(`
      INSERT INTO auction_invoices
        (id, user_id, invoice_ref, description, base_total, discount, shipping, tax, date_acquired)
      VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)
    `).bind(
      invoiceId, userId, invoiceRef,
      `Amazon URL import - ASIN ${cleanAsin}`,
      unitPrice, taxAmt, today
    ).run();

    const estShippingCost = enforceMinShippingCost(
      null,
      getSmartShippingDefault(resolvedItemType, gatewayCategory).est_shipping_cost
    );

    // --- Compute proration + pricing ---
    const proration = computeItemProration(
      { unit_price: unitPrice },
      { base_total: unitPrice, discount: 0, shipping: 0, tax: taxAmt }
    );
    const pricing = computePricingFloors({
      true_total_cost:   proration.true_total_cost,
      est_shipping_cost: estShippingCost,
      platform_flat_fee: plat.flat_fee || 0,
      platform_fee_pct:  plat.fee_pct  || 0,
      boost_pct:         0,
      target_margin_pct: DEFAULT_TARGET_MARGIN_PCT
    });

    // --- Build legacy notes string (backward compat with comps parser) ---
    const itemNotes = [
      `ASIN: ${cleanAsin}`,
      `URL: https://www.amazon.com/dp/${cleanAsin}`,
      gatewayImages.length > 0 ? `Image: ${gatewayImages[0]}` : null,
      notes || 'Imported via Amazon URL'
    ].filter(Boolean).join(' | ');

    // --- Create item ---
    const itemId = `item-${crypto.randomUUID()}`;
    try {
      await env.DB.prepare(`
        INSERT INTO auction_items (
          id, user_id, invoice_id, item_name, category, athlete_person,
          authenticator, cert_number, unit_price, item_base_total,
          proration_weight, prorated_discount, prorated_shipping, prorated_tax, true_total_cost,
          status, platform, platform_fee_pct, platform_flat_fee,
          est_shipping_cost, boost_pct, min_sell_price, suggested_list_price,
          current_list_price, target_margin_pct, date_acquired, notes, attributes,
          asin, image_url, source_vendor, item_condition, item_type
        ) VALUES (
          ?,?,?,?,?,?,
          ?,?,?,?,
          ?,?,?,?,?,
          ?,?,?,?,
          ?,?,?,?,
          ?,?,?,?,?,
          ?,?,?,?,?
        )
      `).bind(
        itemId, userId, invoiceId,
        gatewayTitle.trim(), gatewayCategory, null,
        null, null, unitPrice, unitPrice,
        proration.proration_weight, proration.prorated_discount,
        proration.prorated_shipping, proration.prorated_tax,
        proration.true_total_cost,
        'Available', plat.name, plat.fee_pct, plat.flat_fee,
        estShippingCost, 0,
        pricing.min_sell_price, pricing.suggested_list_price,
        null, DEFAULT_TARGET_MARGIN_PCT, today, itemNotes, attributes,
        cleanAsin, gatewayImages[0] || null, 'Amazon', normalizedCondition, resolvedItemType
      ).run();
    } catch (itemErr) {
      console.error('[amazon-url] Failed to insert item, cleaning up invoice:', itemErr);
      await env.DB.prepare('DELETE FROM auction_invoices WHERE id = ? AND user_id = ?').bind(invoiceId, userId).run().catch(() => {});
      return err('Failed to import item. Database state rolled back.', 500);
    }

    return ok({
      success:     true,
      item_id:     itemId,
      invoice_ref: invoiceRef,
      asin:        cleanAsin,
      title:       gatewayTitle,
      category:    gatewayCategory,
      etv:         unitPrice
    }, 201);
  });
}
