import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { getAllTokensFromRequest } from '../../utils/auth.js';
import { computePricingFloors, computeItemProration, resolveVineLandingCost, round2, validateNonNegativeMoney, validatePercentage } from '../../utils/auction.js';
import {
  DEFAULT_PLATFORM_FEE_PCT,
  DEFAULT_PLATFORM_FLAT_FEE,
  DEFAULT_TARGET_MARGIN_PCT,
  enforceMinShippingCost
} from '../../utils/constants.js';
import { generateSku, generateUniqueSku } from '../utils/sku.js';
import { resolveIntegrationUserId } from '../../utils/apiIntegrations.js';
import {
  findDuplicateInventoryMatch,
  isDuplicateBlockingStatus,
  auditDuplicateBlocked
} from '../../utils/duplicateGuard.js';
import {
  ALL_ITEM_CATEGORIES,
  ITEM_TYPES,
  normalizeConditionLabel,
  getSmartShippingDefault
} from '../../utils/itemTypeSchema.js';


/**
 * POST /api/import/amazon
 *
 * Called by the VineScout chrome extension or any trusted client.
 * Auth: Bearer token stored in the api_integrations table.
 *
 * Body:
 * {
 *   asin:         string   (required)
 *   title:        string   (required - product name)
 *   category?:    string
 *   vine_value?:  number   (ETV / fair market value from Vine)
 *   tax_value?:   number   (tax Vine charged)
 *   order_id?:    string   (Amazon order ID e.g. 123-4567890-1234567)
 *   image_urls?:  string[] (array of image URLs - preferred over legacy image_url)
 *   image_url?:   string   (legacy single image URL - still accepted)
 *   page_url?:    string   (Amazon product page URL)
 *   specs?:       object   (product specs: brand, model, dimensions, weight, etc.)
 *   condition?:   string   (item condition label e.g. 'New')
 *   notes?:       string   (optional free text note)
 * }
 */
export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    if (!env.DB) return err('Database binding unavailable', 500);

    // --- Auth via Webhook Secret or Bearer API token ---
    const vineScoutAuth = (request.headers.get('X-VineScout-Auth') || '').trim();
    const authHeader = (request.headers.get('Authorization') || '').trim();
    let token = (authHeader.startsWith('Bearer ') ? authHeader.slice(7) : vineScoutAuth).trim();

    if (!token) {
      const tokens = getAllTokensFromRequest(request);
      if (tokens.length > 0) token = tokens[0];
    }

    if (!token) {
      return err('Unauthorized: missing Bearer token or valid X-VineScout-Auth', 401);
    }

    const userId = await resolveIntegrationUserId(token, env);

    if (!userId) {
      return err('Unauthorized: invalid API token. Create an integration secret in Settings, API Integrations.', 401);
    }

    // --- Parse body ---
    const body = await request.json().catch(() => ({}));
    const {
      asin, title, category, sellingCategory, amazonCategory,
      vine_value, etv, tax_value, taxCost, tax_cost, cost,
      order_id,
      image_urls, images, image_url, imageUrl,
      page_url,
      specs,
      condition = 'New',
      notes
    } = body;

    if (!asin || !asin.trim()) return err('asin is required');
    if (!title || !title.trim()) return err('title is required');

    const cleanAsin   = asin.toUpperCase().trim();
    let etvAmt = 0;
    let taxCostAmt = 0;
    try {
      const rawEtv = etv !== undefined ? etv : (vine_value !== undefined ? vine_value : 0);
      etvAmt = validateNonNegativeMoney(rawEtv, 'etv') ?? 0;
      const rawTaxCost = taxCost !== undefined ? taxCost : (tax_cost !== undefined ? tax_cost : (tax_value !== undefined ? tax_value : (cost !== undefined ? cost : etvAmt)));
      taxCostAmt = validateNonNegativeMoney(rawTaxCost, 'tax_cost') ?? 0;
    } catch (e) {
      return err(e.message, 400);
    }
    // MED-10: $0 ETV and $0 tax cost are legitimate defaults for Vine items (e.g. food/beauty categories).
    // Upstream validation guarantees non-negative bounds.
    const unitPrice   = taxCostAmt; // Outpost inventory item cost basis
    const taxAmt      = taxCostAmt;
    const rawCat = sellingCategory || amazonCategory || category || 'Other';
    const resolvedCat = ALL_ITEM_CATEGORIES.find(
      c => c.toLowerCase() === String(rawCat).trim().toLowerCase()
    ) || 'Other';
    const normalizedCondition = normalizeConditionLabel(condition || 'New / Unopened') || 'New / Unopened';
    const today       = new Date().toISOString().split('T')[0];
    const rawOrderId = body.order_id ?? body.orderId ?? body.item?.order_id ?? body.item?.orderId;
    const cleanOrderId = (rawOrderId !== undefined && rawOrderId !== null)
      ? String(rawOrderId).trim()
      : null;
    const normalizedOrderId = cleanOrderId && cleanOrderId.length > 0 ? cleanOrderId : null;

    // Resolve image URL array - prefer arrays, fall back to single strings
    const resolvedImageUrls = Array.isArray(images) && images.length > 0
      ? images
      : (Array.isArray(image_urls) && image_urls.length > 0
          ? image_urls
          : (image_url ? [image_url] : (imageUrl ? [imageUrl] : [])));

    // Check user default platform
    const plat = await env.DB.prepare(
      `SELECT fee_pct, flat_fee, name FROM auction_platforms WHERE user_id = ? AND is_default = 1 LIMIT 1`
    ).bind(userId).first() || { name: 'eBay', fee_pct: DEFAULT_PLATFORM_FEE_PCT, flat_fee: DEFAULT_PLATFORM_FLAT_FEE };

    // Duplicate guard: ASIN, Amazon order ID, or normalized title + source.
    // An explicit add_another_unit flag is required to create a true second unit.
    const addAnotherUnit = body.add_another_unit === true || body.addAnotherUnit === true;

    // Check whether an inventory item with this order_id already exists in D1.
    let existingItem = null;
    if (normalizedOrderId && !addAnotherUnit) {
      existingItem = await env.DB.prepare(`
        SELECT i.id, i.sku, i.invoice_id, i.attributes, i.notes, i.status, i.addon_cost, i.est_shipping_cost
        FROM auction_items i
        WHERE i.user_id = ? AND (
          i.order_id = ?
          OR json_extract(i.attributes, '$.order_id') = ? 
          OR i.notes LIKE ?
        )
        LIMIT 1
      `).bind(userId, normalizedOrderId, normalizedOrderId, `%Order ID: ${normalizedOrderId}%`).first();
    }

    let duplicateMatch = { match: null, matched_by: null, matched_value: null };
    if (!existingItem && !addAnotherUnit) {
      duplicateMatch = await findDuplicateInventoryMatch(env.DB, userId, {
        asin: cleanAsin,
        orderId: normalizedOrderId,
        title,
        source: 'amazon_vinescout'
      });
    }
    const duplicateCandidate = duplicateMatch.match || null;

    // Sold / Listed duplicates block creation: link the source, audit duplicate_blocked with both SKUs.
    if ((existingItem && existingItem.status === 'Sold') ||
        (duplicateCandidate && isDuplicateBlockingStatus(duplicateCandidate.status))) {
      const existing = existingItem || duplicateCandidate;
      const attemptedSku = await generateUniqueSku(env.DB, userId, new Date(), 5);
      const matchedBy = existingItem ? 'order_id' : duplicateMatch.matched_by;
      const matchedValue = existingItem ? normalizedOrderId : duplicateMatch.matched_value;
      const audit = await auditDuplicateBlocked(env, {
        userId,
        actor: 'system_job',
        route: 'POST /api/import/amazon',
        existing,
        attempted: {
          sku: attemptedSku,
          title,
          asin: cleanAsin,
          order_id: normalizedOrderId
        },
        matched_by: matchedBy,
        matched_value: matchedValue,
        source: 'amazon_vinescout'
      });
      return ok({
        success: false,
        error: 'duplicate_blocked',
        message: `Duplicate inventory match (${matchedBy}): existing ${existing.status} item ${existing.sku || existing.id}. Pass add_another_unit: true to create a true second unit.`,
        duplicate_blocked: {
          matched_by: matchedBy,
          matched_value: matchedValue,
          existing_item_id: existing.id,
          existing_sku: existing.sku || null,
          existing_status: existing.status,
          existing_title: existing.item_name || null,
          attempted_sku: attemptedSku,
          requires_add_another_unit: true
        },
        audit_id: audit?.id || null,
        operation_id: audit?.operation_id || null
      }, 409);
    }

    // Available duplicate: link the incoming Amazon source to the existing row instead of creating a new item.
    if (!existingItem && duplicateCandidate) {
      existingItem = duplicateCandidate;
    }
    if (addAnotherUnit) {
      existingItem = null;
    }

  // Build structured attributes JSON blob
  let existingAttrs = {};
  if (existingItem?.attributes) {
    try {
      existingAttrs = typeof existingItem.attributes === 'string'
        ? JSON.parse(existingItem.attributes)
        : existingItem.attributes;
    } catch (_) {}
  }
  if (!existingAttrs || typeof existingAttrs !== 'object') {
    existingAttrs = {};
  }

  const attributes = JSON.stringify({
    ...existingAttrs,
    source:        existingAttrs.source || 'amazon_vinescout',
    asin:          cleanAsin,
    amazon_url:    page_url || existingAttrs.amazon_url || `https://www.amazon.com/dp/${cleanAsin}`,
    image_urls:    resolvedImageUrls.length > 0 ? resolvedImageUrls : (existingAttrs.image_urls || []),
    specs:         (specs && typeof specs === 'object' && Object.keys(specs).length > 0) ? specs : (existingAttrs.specs || {}),
    etv:           etvAmt,
    tax_cost:      taxCostAmt,
    tax_charged:   taxCostAmt,
    order_id:      normalizedOrderId,
    vine_program:  true,
    condition:     normalizedCondition,
    condition_note: existingAttrs.condition_note || ''
  });

  const smartShippingFallback = getSmartShippingDefault(ITEM_TYPES.AMAZON_VINE_RETAIL, resolvedCat).est_shipping_cost;
  const estShippingCost = enforceMinShippingCost(existingItem?.est_shipping_cost, smartShippingFallback);

  // Canonical Vine landing cost: tax_cost IS the base cost (never also added as prorated_tax).
  const existingAddonCost = round2(Math.max(0, Number(existingItem?.addon_cost || 0) || 0));
  const vineCost = resolveVineLandingCost(
    { is_vinescout: 1, tax_cost: taxCostAmt, addon_cost: existingAddonCost },
    { taxCost: taxCostAmt, addonCost: existingAddonCost }
  );
  const effectiveUnitPrice = vineCost ? vineCost.unitPrice : unitPrice;
  const proration = computeItemProration(
    { unit_price: effectiveUnitPrice, addon_cost: existingAddonCost },
    { base_total: effectiveUnitPrice, discount: 0, shipping: 0, tax: 0 }
  );
  const landedCost = vineCost ? vineCost.trueTotalCost : proration.true_total_cost;
  const pricing = computePricingFloors({
    true_total_cost:    landedCost,
    est_shipping_cost:  estShippingCost,
    platform_flat_fee:  plat.flat_fee || 0,
    platform_fee_pct:   plat.fee_pct  || 0,
    boost_pct:          0,
    target_margin_pct:  DEFAULT_TARGET_MARGIN_PCT
  });

  // Build legacy notes string (kept for backward compat with existing comps parser)
  const itemNotes = [
    normalizedOrderId ? `Order ID: ${normalizedOrderId}` : null,
    `ASIN: ${cleanAsin}`,
    page_url    ? `URL: ${page_url}` : null,
    resolvedImageUrls.length > 0 ? `Image: ${resolvedImageUrls[0]}` : null,
    notes || 'Imported via VineScout'
  ].filter(Boolean).join(' | ');

  const invoiceRef = normalizedOrderId
    ? `AMAZON-${cleanAsin}-${normalizedOrderId}`
    : `AMAZON-${cleanAsin}-${today}`;

  if (existingItem) {
    let existingSku = existingItem.sku;
    if (!existingSku) {
      existingSku = await generateUniqueSku(env.DB, userId, new Date(), 5);
    }

    // Update existing item attributes and pricing floors
    await env.DB.prepare(`
      UPDATE auction_items 
      SET 
        item_name = ?,
        unit_price = ?,
        item_base_total = ?,
        prorated_tax = 0,
        true_total_cost = ?,
        est_shipping_cost = ?,
        min_sell_price = ?,
        suggested_list_price = ?,
        attributes = ?,
        asin = ?,
        order_id = ?,
        image_url = ?,
        is_vinescout = 1,
        etv = ?,
        tax_cost = ?,
        notes = ?,
        sku = COALESCE(sku, ?),
        item_type = COALESCE(item_type, ?),
        source_vendor = COALESCE(source_vendor, ?),
        item_condition = COALESCE(item_condition, ?)
      WHERE id = ? AND user_id = ?
    `).bind(
      title.trim(),
      effectiveUnitPrice, effectiveUnitPrice, landedCost, estShippingCost,
      pricing.min_sell_price, pricing.suggested_list_price,
      attributes,
      cleanAsin,
      normalizedOrderId || null,
      resolvedImageUrls[0] || null,
      etvAmt,
      taxAmt,
      itemNotes,
      existingSku,
      ITEM_TYPES.AMAZON_VINE_RETAIL,
      'Amazon Vine',
      normalizedCondition,
      existingItem.id, userId
    ).run();

    return ok({ 
      success: true, 
      item_id: existingItem.id, 
      sku: existingSku, 
      is_existing: true,
      min_sell_price: pricing.min_sell_price,
      suggested_list_price: pricing.suggested_list_price
    }, 200);
  }

  // Create invoice for new item (tax stored as 0 because Vine tax_cost is already unit_price / base_total)
  const invoiceId = `inv-${crypto.randomUUID()}`;
  await env.DB.prepare(`
    INSERT INTO auction_invoices
      (id, user_id, invoice_ref, description, base_total, discount, shipping, tax, date_acquired)
    VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?)
  `).bind(
    invoiceId, userId, invoiceRef,
    `VScout import - ASIN ${cleanAsin} (ETV: $${etvAmt.toFixed(2)})`,
    effectiveUnitPrice, today
  ).run();

  // Create item - includes new attributes column and auto-generated SKU
  const itemId = `item-${crypto.randomUUID()}`;
  const itemSku = await generateUniqueSku(env.DB, userId, new Date(), 5);

  try {
    await env.DB.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, category, athlete_person,
        authenticator, cert_number, unit_price, item_base_total,
        proration_weight, prorated_discount, prorated_shipping, prorated_tax, true_total_cost,
        status, platform, platform_fee_pct, platform_flat_fee,
        est_shipping_cost, boost_pct, min_sell_price, suggested_list_price,
        current_list_price, target_margin_pct, date_acquired, notes, attributes, sku,
        asin, order_id, image_url, is_vinescout, etv, tax_cost,
        item_type, source_vendor, item_condition
      ) VALUES (
        ?,?,?,?,?,?,
        ?,?,?,?,
        ?,?,?,?,?,
        ?,?,?,?,
        ?,?,?,?,
        ?,?,?,?,?,?,
        ?,?,?,?,?,?,
        ?,?,?
      )
    `).bind(
      itemId, userId, invoiceId,
      title.trim(), resolvedCat, null,
      null, null, effectiveUnitPrice, effectiveUnitPrice,
      proration.proration_weight, proration.prorated_discount,
      proration.prorated_shipping, 0,
      landedCost,
      'Available', plat.name, plat.fee_pct, plat.flat_fee,
      estShippingCost, 0,
      pricing.min_sell_price, pricing.suggested_list_price,
      null, DEFAULT_TARGET_MARGIN_PCT, today, itemNotes, attributes, itemSku,
      cleanAsin, normalizedOrderId || null, resolvedImageUrls[0] || null, 1, etvAmt, taxAmt,
      ITEM_TYPES.AMAZON_VINE_RETAIL, 'Amazon Vine', normalizedCondition
    ).run();
  } catch (itemErr) {
    console.error('[amazon-import] Failed to insert item, cleaning up invoice:', itemErr);
    await env.DB.prepare('DELETE FROM auction_invoices WHERE id = ? AND user_id = ?').bind(invoiceId, userId).run().catch(() => {});
    return err('Failed to import item. Database state rolled back.', 500);
  }

  return ok({ success: true, item_id: itemId, sku: itemSku, invoice_ref: invoiceRef }, 201);
  });
}
