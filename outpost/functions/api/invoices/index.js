import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { computeItemProration, computePricingFloors, resolveVineLandingCost, validateNonNegativeMoney, validatePercentage, round2 } from '../../utils/auction.js';
import { generateSku, generateUniqueSku } from '../utils/sku.js';
import { CHUNK_SIZE, DEFAULT_TARGET_MARGIN_PCT, normalizeItemStatus, enforceMinShippingCost } from '../../utils/constants.js';
import { isPristineAuctionItem, resolveDefaultItemCondition } from '../../../src/utils/itemCategories.js';
import {
  CLIENT_SETTABLE_ATTR_KEYS,
  resolveItemType,
  computeAddonCost,
  sanitizeItemAttributes,
  PHASE2_ATTR_KEYS,
  ITEM_TYPE_IDS,
  getSmartShippingDefault
} from '../../utils/itemTypeSchema.js';

// ============================================================
// GET /api/invoices  - list all invoices for authenticated user
// POST /api/invoices - create invoice + line items
// ============================================================

export async function onRequestGet(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const rows = await env.DB.prepare(`
      SELECT
        i.id, i.invoice_ref, i.description, i.base_total,
        i.discount, i.shipping, i.tax, i.date_acquired, i.created_at,
        i.import_batch_id,
        COUNT(it.id) AS item_count,
        SUM(it.true_total_cost) AS total_landed_cost
      FROM auction_invoices i
      LEFT JOIN auction_items it ON it.invoice_id = i.id
      WHERE i.user_id = ?
      GROUP BY i.id
      ORDER BY i.created_at DESC
    `).bind(payload.userId).all();

    return ok({ invoices: rows.results || [] });
  });
}

export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const body = await request.json();
    const { invoice_ref, description, discount, shipping, tax, date_acquired, items } = body;

    if (!invoice_ref) return err('invoice_ref is required');
    if (!Array.isArray(items) || items.length === 0) return err('At least one item is required');

    let invDiscount;
    let invShipping;
    let invTax;
    let invBuyersPremium;

    try {
      invDiscount = validateNonNegativeMoney(discount, 'discount') ?? 0;
      invShipping = validateNonNegativeMoney(shipping, 'shipping') ?? 0;
      invTax      = validateNonNegativeMoney(tax, 'tax') ?? 0;
      invBuyersPremium = validateNonNegativeMoney(body.buyers_premium, 'buyers_premium') ?? 0;

      // Validate each item has a name and non-negative monetary fields
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (!it.item_name || !it.item_name.trim()) return err('Each item must have a name', 400);
        const up = validateNonNegativeMoney(it.unit_price, `items[${i}].unit_price`);
        if (up === null || up < 0) return err(`Item "${it.item_name}" must have a valid unit_price`, 400);
        it.unit_price = up;

        if (it.platform_fee_pct !== undefined) {
          it.platform_fee_pct = validatePercentage(it.platform_fee_pct, `items[${i}].platform_fee_pct`);
        }
        if (it.platform_flat_fee !== undefined) {
          it.platform_flat_fee = validateNonNegativeMoney(it.platform_flat_fee, `items[${i}].platform_flat_fee`, 1000);
        }
        if (it.est_shipping_cost !== undefined) {
          it.est_shipping_cost = validateNonNegativeMoney(it.est_shipping_cost, `items[${i}].est_shipping_cost`);
        }
        if (it.boost_pct !== undefined) {
          it.boost_pct = validatePercentage(it.boost_pct, `items[${i}].boost_pct`);
        }
        if (it.target_margin_pct !== undefined) {
          it.target_margin_pct = validatePercentage(it.target_margin_pct, `items[${i}].target_margin_pct`);
        }
        if (it.etv !== undefined && it.etv !== null && it.etv !== '') {
          it.etv = validateNonNegativeMoney(it.etv, `items[${i}].etv`);
        }
        if (it.tax_cost !== undefined && it.tax_cost !== null && it.tax_cost !== '') {
          it.tax_cost = validateNonNegativeMoney(it.tax_cost, `items[${i}].tax_cost`);
        }
        if (it.attributes !== undefined && it.attributes !== null) {
          if (typeof it.attributes !== 'object' || Array.isArray(it.attributes)) {
            return err('Invalid attributes object', 400);
          }
          const disallowedKeys = Object.keys(it.attributes).filter(
            key => !CLIENT_SETTABLE_ATTR_KEYS.includes(key)
          );
          if (disallowedKeys.length > 0) {
            return err(`Disallowed attribute key(s): ${disallowedKeys.join(', ')}`, 400);
          }
          if (it.attributes.etv !== undefined && it.attributes.etv !== null && it.attributes.etv !== '') {
            validateNonNegativeMoney(it.attributes.etv, `items[${i}].attributes.etv`);
          }
          if (it.attributes.tax_cost !== undefined && it.attributes.tax_cost !== null && it.attributes.tax_cost !== '') {
            validateNonNegativeMoney(it.attributes.tax_cost, `items[${i}].attributes.tax_cost`);
          }
        }
        const p2Probe = {};
        for (const k of PHASE2_ATTR_KEYS) {
          if (it[k] !== undefined) p2Probe[k] = it[k];
          else if (it.attributes && it.attributes[k] !== undefined) p2Probe[k] = it.attributes[k];
        }
        const p2Check = sanitizeItemAttributes(p2Probe);
        if (p2Check.errors.length > 0) {
          return err(`items[${i}]: ${p2Check.errors.join('; ')}`, 400);
        }
      }
    } catch (e) {
      return err(e.message, 400);
    }

    // Compute invoice base_total from item unit prices
    const base_total = items.reduce((sum, it) => sum + (it.unit_price || 0), 0);

    const invoiceId = `inv-${crypto.randomUUID()}`;
    const invoicePayload = {
      base_total,
      discount: invDiscount,
      shipping: invShipping,
      tax: invTax + invBuyersPremium
    };

    // Insert invoice
    await env.DB.prepare(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref, description, base_total, discount, shipping, tax, date_acquired, buyers_premium)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      invoiceId, payload.userId, invoice_ref.trim(),
      description || null, base_total,
      invDiscount, invShipping, invTax,
      date_acquired || null,
      invBuyersPremium
    ).run();

    // Collect distinct platforms needing fee lookup
    const platformMap = new Map();
    const neededPlatforms = [...new Set(
      items
        .filter(it => it.platform && (it.platform_fee_pct === undefined || it.platform_fee_pct === null))
        .map(it => it.platform.trim())
        .filter(Boolean)
    )];

    if (neededPlatforms.length > 0) {
      const placeholders = neededPlatforms.map(() => '?').join(', ');
      const platSql = 'SELECT name, fee_pct, flat_fee FROM auction_platforms WHERE user_id = ? AND name IN (' + placeholders + ')';
      const platRows = await env.DB.prepare(platSql).bind(payload.userId, ...neededPlatforms).all();

      for (const plat of (platRows.results || [])) {
        platformMap.set(plat.name, plat);
      }
    }

    // Insert each item with proration computed
    const insertedItems = [];
    const insertStatements = [];
    const seenSkus = new Set();

    for (const it of items) {
      const itemId = `item-${crypto.randomUUID()}`;
      const rawAttrObj = (it.attributes && typeof it.attributes === 'object' && !Array.isArray(it.attributes))
        ? { ...it.attributes }
        : {};
      for (const attrKey of CLIENT_SETTABLE_ATTR_KEYS) {
        if (it[attrKey] !== undefined && it[attrKey] !== null && it[attrKey] !== '') {
          rawAttrObj[attrKey] = it[attrKey];
        }
      }
      const asinVal = rawAttrObj.asin ? String(rawAttrObj.asin).trim().toUpperCase() : null;
      const orderIdVal = rawAttrObj.order_id ? String(rawAttrObj.order_id).trim() : null;
      const imageUrlVal = it.image_url ? String(it.image_url).trim() : (rawAttrObj.image_url ? String(rawAttrObj.image_url).trim() : null);
      const isVineVal = (it.is_vinescout || rawAttrObj.is_vinescout) ? 1 : 0;
      const etvVal = (it.etv != null && it.etv !== '')
        ? Number(it.etv)
        : (rawAttrObj.etv != null && rawAttrObj.etv !== '' ? Number(rawAttrObj.etv) : null);
      const taxCostVal = (it.tax_cost != null && it.tax_cost !== '')
        ? Number(it.tax_cost)
        : (rawAttrObj.tax_cost != null && rawAttrObj.tax_cost !== '' ? Number(rawAttrObj.tax_cost) : null);

      if (asinVal) rawAttrObj.asin = asinVal;
      if (orderIdVal) rawAttrObj.order_id = orderIdVal;
      if (imageUrlVal) rawAttrObj.image_url = imageUrlVal;
      if (isVineVal) {
        rawAttrObj.is_vinescout = true;
        rawAttrObj.source = 'amazon_vinescout';
      }
      if (etvVal != null) rawAttrObj.etv = etvVal;
      if (taxCostVal != null) rawAttrObj.tax_cost = taxCostVal;
      const attributesJson = Object.keys(rawAttrObj).length > 0 ? JSON.stringify(rawAttrObj) : null;

      const proration = computeItemProration({ unit_price: it.unit_price }, invoicePayload, items.length);
      const addonProbe = { ...((it.attributes && typeof it.attributes === 'object') ? it.attributes : {}) };
      for (const k of PHASE2_ATTR_KEYS) {
        if (it[k] !== undefined && it[k] !== null && it[k] !== '') addonProbe[k] = it[k];
      }
      const addonCostVal = computeAddonCost(addonProbe);
      const vineCost = resolveVineLandingCost(
        { is_vinescout: isVineVal, tax_cost: taxCostVal, addon_cost: addonCostVal, attributes: rawAttrObj },
        { attrs: rawAttrObj, taxCost: taxCostVal, addonCost: addonCostVal }
      );
      const effectiveUnitPrice = vineCost ? vineCost.unitPrice : it.unit_price;
      const effectiveProratedTax = vineCost ? 0 : proration.prorated_tax;
      const landedCost = vineCost ? vineCost.trueTotalCost : Math.round((proration.true_total_cost + addonCostVal) * 100) / 100;
      const requestedType = it.item_type && ITEM_TYPE_IDS.includes(String(it.item_type).trim())
        ? String(it.item_type).trim()
        : null;
      const itemTypeVal = requestedType || resolveItemType(it.category, it.item_name, Boolean(isVineVal));

      // Fetch platform fee defaults if platform name provided
      let feePct = it.platform_fee_pct != null ? it.platform_fee_pct : 0;
      let flatFee = it.platform_flat_fee != null ? it.platform_flat_fee : 0;
      if (it.platform && (it.platform_fee_pct === undefined || it.platform_fee_pct === null)) {
        const plat = platformMap.get(it.platform.trim()) || platformMap.get(it.platform);
        if (plat) { feePct = plat.fee_pct; flatFee = plat.flat_fee; }
      }

      const boostPct        = it.boost_pct || 0;
      const smartShipDef    = getSmartShippingDefault(itemTypeVal, it.category, it.framing_status).est_shipping_cost;
      const estShipping     = enforceMinShippingCost(it.est_shipping_cost, smartShipDef);
      const targetMarginPct = it.target_margin_pct ?? DEFAULT_TARGET_MARGIN_PCT;

      const pricing = computePricingFloors({
        true_total_cost:  landedCost,
        est_shipping_cost: estShipping,
        platform_flat_fee: flatFee,
        platform_fee_pct:  feePct,
        boost_pct:         boostPct,
        target_margin_pct: targetMarginPct
      });

      let itemSku = (it.sku && String(it.sku).trim()) ? String(it.sku).trim() : null;
      if (!itemSku) {
        itemSku = await generateUniqueSku(env.DB, payload.userId, date_acquired || new Date(), 5, seenSkus);
      } else {
        seenSkus.add(itemSku);
      }

      const effectiveVendor = it.source_vendor || body.source_vendor || (
        isPristineAuctionItem(it, { invoice_ref, description, source_vendor: body.source_vendor })
          ? 'Pristine Auction'
          : null
      );
      const effectiveCondition = it.item_condition || it.condition || resolveDefaultItemCondition(
        { ...it, source_vendor: effectiveVendor, is_vinescout: isVineVal, attributes: rawAttrObj },
        { invoice_ref, description, source_vendor: effectiveVendor }
      ) || null;

      insertStatements.push(
        env.DB.prepare(`
          INSERT INTO auction_items (
            id, user_id, invoice_id, item_name, category, sport_genre, athlete_person,
            authenticator, cert_number, unit_price, item_base_total,
            proration_weight, prorated_discount, prorated_shipping, prorated_tax, true_total_cost,
            status, platform, platform_fee_pct, platform_flat_fee,
            est_shipping_cost, boost_pct, min_sell_price, suggested_list_price,
            current_list_price, target_margin_pct,
            date_acquired, date_listed, notes, best_listing_window, sku,
            item_subtype, item_condition, condition_notes, auth_type,
            prep_status, framing_status, source_vendor, storage_location,
            asin, order_id, image_url, is_vinescout, etv, tax_cost, attributes, item_type, addon_cost
          ) VALUES (
            ?,?,?,?,?,?,?,
            ?,?,?,?,
            ?,?,?,?,?,
            ?,?,?,?,
            ?,?,?,?,
            ?,?,
            ?,?,?,?,?,
            ?,?,?,?,
            ?,?,?,?,
            ?,?,?,?,?,?,?,?,?
          )
        `).bind(
          itemId, payload.userId, invoiceId,
          it.item_name.trim(),
          it.category || null, it.sport_genre || null, it.athlete_person || null,
          it.authenticator || null, it.cert_number || null,
          effectiveUnitPrice, effectiveUnitPrice,
          proration.proration_weight, proration.prorated_discount,
          proration.prorated_shipping, effectiveProratedTax, landedCost,
          normalizeItemStatus(it.status) || 'Available',
          it.platform || null, feePct, flatFee,
          estShipping, boostPct, pricing.min_sell_price, pricing.suggested_list_price,
          it.current_list_price || null, targetMarginPct,
          date_acquired || null, it.date_listed || null,
          it.notes || null, it.best_listing_window || null,
          itemSku,
          it.item_subtype || null,
          effectiveCondition,
          it.condition_notes || null,
          it.auth_type || null,
          it.prep_status || 'Ready',
          it.framing_status || null,
          effectiveVendor,
          it.storage_location || null,
          asinVal,
          orderIdVal,
          imageUrlVal,
          isVineVal,
          etvVal,
          taxCostVal,
          attributesJson,
          (it.item_type && ITEM_TYPE_IDS.includes(it.item_type)) ? it.item_type : itemTypeVal,
          addonCostVal
        )
      );

      if (imageUrlVal) {
        insertStatements.push(
          env.DB.prepare(
            `INSERT INTO auction_item_images (item_id, user_id, sort_order, image_url, is_primary)
             VALUES (?, ?, 0, ?, 1)
             ON CONFLICT(item_id, sort_order) DO UPDATE SET image_url = excluded.image_url, is_primary = 1`
          ).bind(itemId, payload.userId, imageUrlVal)
        );
      }

      insertedItems.push({
        id: itemId,
        item_name: it.item_name.trim(),
        sku: itemSku,
        unit_price: it.unit_price,
        ...proration,
        min_sell_price: pricing.min_sell_price,
        suggested_list_price: pricing.suggested_list_price,
        status: it.status || 'Available'
      });
    }

    try {
      if (insertStatements.length > 0) {
        const CHUNK_SIZE = 50;
        for (let i = 0; i < insertStatements.length; i += CHUNK_SIZE) {
          await env.DB.batch(insertStatements.slice(i, i + CHUNK_SIZE));
        }
      }
    } catch (insertErr) {
      console.error('[invoices] Failed to insert invoice items, cleaning up invoice:', insertErr);
      const rollbackStmts = [
        env.DB.prepare('DELETE FROM auction_item_images WHERE user_id = ? AND item_id IN (SELECT id FROM auction_items WHERE invoice_id = ? AND user_id = ?)').bind(payload.userId, invoiceId, payload.userId),
        env.DB.prepare('DELETE FROM auction_items WHERE invoice_id = ? AND user_id = ?').bind(invoiceId, payload.userId),
        env.DB.prepare('DELETE FROM auction_invoices WHERE id = ? AND user_id = ?').bind(invoiceId, payload.userId)
      ];
      if (typeof env.DB.batch === 'function') {
        await env.DB.batch(rollbackStmts).catch(async () => {
          for (const stmt of rollbackStmts) {
            await stmt.run().catch(() => {});
          }
        });
      } else {
        for (const stmt of rollbackStmts) {
          await stmt.run().catch(() => {});
        }
      }
      return err('Failed to create invoice items. Invoice creation rolled back.', 500);
    }

    return ok({
      success: true,
      invoice: { id: invoiceId, invoice_ref, base_total, discount: invDiscount, shipping: invShipping, tax: invTax },
      items: insertedItems
    }, 201);
  });
}
