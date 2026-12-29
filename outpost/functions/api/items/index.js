import { requireAuth, withAuth, ok, err, assertAllowedKeys } from '../../utils/guard.js';
import {
  cleanItemName,
  cleanAthleteName,
  computeDaysOnMarket,
  computePricingFloors,
  resolveVineLandingCost,
  round2,
  round2Nullable,
  validateNonNegativeMoney,
  validatePercentage
} from '../../utils/auction.js';
import {
  DEFAULT_PLATFORM_FEE_PCT,
  DEFAULT_PLATFORM_FLAT_FEE,
  normalizeItemStatus,
  invalidStatusError,
  enforceMinShippingCost
} from '../../utils/constants.js';
import {
  PHASE2_ATTR_KEYS,
  CLIENT_SETTABLE_ATTR_KEYS,
  ITEM_TYPE_IDS,
  resolveItemType,
  computeAddonCost,
  sanitizeItemAttributes,
  getSmartShippingDefault
} from '../../utils/itemTypeSchema.js';
import { generateUniqueSku } from '../utils/sku.js';
import { SYNC_OPERATIONS } from '../../utils/syncModel.js';
import { resolveActor, createOperationId, buildAuditStatement, extractIdempotencyKey } from '../../utils/syncAudit.js';
import { enforceWriteTimeAspectSemantics } from '../../../src/utils/aiGuardrails.js';
import { isBrandRequiredByCategory, dedupeAspectMapKeys } from '../../utils/ebayAspects.js';

// ============================================================
// GET /api/items  - list all items for authenticated user
//   Query params:
//   - status: filter by status (Available, Listed, Sold, etc.)
//   - invoice_id: filter by invoice
//   - q: search item_name or athlete_person
//   - page: page number (default 1)
//   - limit: page size (default 50, max 200)
// ============================================================

export async function onRequestGet(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const url = new URL(request.url);
    const status     = url.searchParams.get('status') || '';
    const prepStatus = url.searchParams.get('prep_status') || '';
    const invoice_id = url.searchParams.get('invoice_id') || '';
    const q          = url.searchParams.get('q') || '';
    const page       = Math.max(1, parseInt(url.searchParams.get('page') || '1'));
    const limit      = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') || '50')));
    const offset     = (page - 1) * limit;

    // Build dynamic WHERE clauses
    const conditions = ['i.user_id = ?'];
    const bindings   = [payload.userId];

    if (status) { conditions.push('i.status = ?'); bindings.push(status); }
    if (prepStatus) { conditions.push('i.prep_status = ?'); bindings.push(prepStatus); }
    if (invoice_id) { conditions.push('i.invoice_id = ?'); bindings.push(invoice_id); }
    if (q) {
      conditions.push('(i.item_name LIKE ? OR i.athlete_person LIKE ? OR i.category LIKE ? OR i.item_subtype LIKE ? OR i.sku LIKE ? OR i.storage_location LIKE ?)');
      const like = `%${q}%`;
      bindings.push(like, like, like, like, like, like);
    }

    const whereClause = conditions.join(' AND ');

    const countSql = 'SELECT COUNT(*) AS total FROM auction_items i WHERE ' + whereClause;
    const countRow = await env.DB.prepare(countSql).bind(...bindings).first();

    const orderClause = (!status || status === 'All')
      ? `ORDER BY CASE LOWER(TRIM(i.status))
          WHEN 'listed' THEN 1
          WHEN 'available' THEN 2
          WHEN 'kept for self' THEN 3
          WHEN 'draft' THEN 4
          WHEN 'unsold' THEN 5
          WHEN 'returned' THEN 6
          ELSE 7
        END ASC, i.created_at DESC`
      : 'ORDER BY i.created_at DESC';

    const rowsSql = 'SELECT i.*, inv.invoice_ref, '
      + "json_object('inv_discount', inv.discount, 'inv_shipping', inv.shipping, 'inv_tax', inv.tax) AS _inv_json, "
      + "json_object('sale_id', s.id, 'buyer_handle', s.buyer_handle, 'gross_sale_price', s.gross_sale_price, 'listing_price_at_sale', s.listing_price_at_sale, 'sale_price_source', s.sale_price_source, 'buyer_shipping_paid', s.buyer_shipping_paid, 'actual_shipping_cost', s.actual_shipping_cost, 'platform_fees_amt', s.platform_fees_amt, 'promoted_listing_fee', s.promoted_listing_fee, 'net_proceeds', s.net_proceeds, 'net_profit', s.net_profit, 'ebay_order_id', s.ebay_order_id, 'fee_reconciled_at', s.fee_reconciled_at) AS _sale_json, "
      + "json_object('recon_final_value_fee', r.final_value_fee, 'recon_promoted_listing_fee', r.promoted_listing_fee, 'recon_shipping_label_cost', r.shipping_label_cost) AS _recon_json "
      + 'FROM auction_items i '
      + 'LEFT JOIN auction_invoices inv ON inv.id = i.invoice_id '
      + 'LEFT JOIN auction_sales s ON i.id = s.item_id AND s.user_id = i.user_id '
      + 'LEFT JOIN ebay_fee_reconciliations r ON s.id = r.sale_id AND r.user_id = i.user_id '
      + 'WHERE ' + whereClause + ' '
      + orderClause + ' '
      + 'LIMIT ? OFFSET ?';
    const rows = await env.DB.prepare(rowsSql).bind(...bindings, limit, offset).all();

    const parseJsonSafe = (raw) => {
      if (!raw) return {};
      if (typeof raw === 'object') return raw;
      try { const p = JSON.parse(raw); return p && typeof p === 'object' ? p : {}; } catch (_) { return {}; }
    };

    const cleanedItems = (rows.results || []).map(rawRow => {
      const { _inv_json, _sale_json, _recon_json, ...row } = rawRow;
      const parsedAttrs = parseJsonSafe(row.attributes);
      const rawAspects = row.ebay_aspects ?? parsedAttrs.ebay_aspects ?? null;
      const dedupedAspects = (rawAspects && typeof rawAspects === 'object' && !Array.isArray(rawAspects))
        ? (() => {
            const d = dedupeAspectMapKeys(rawAspects, { preserveArrayShape: true });
            return Object.keys(d).length > 0 ? d : null;
          })()
        : rawAspects;
      const normalizedAttributes = (parsedAttrs.ebay_aspects && typeof parsedAttrs.ebay_aspects === 'object' && !Array.isArray(parsedAttrs.ebay_aspects))
        ? (typeof row.attributes === 'string'
            ? JSON.stringify({ ...parsedAttrs, ebay_aspects: dedupedAspects })
            : { ...parsedAttrs, ebay_aspects: dedupedAspects })
        : row.attributes;
      const effType = row.item_type || resolveItemType(row.category, row.item_name, Boolean(row.is_vinescout));
      return {
        ...row,
        ...parseJsonSafe(_inv_json),
        ...parseJsonSafe(_sale_json),
        ...parseJsonSafe(_recon_json),
        attributes: normalizedAttributes,
        ebay_title: row.ebay_title ?? parsedAttrs.ebay_title ?? null,
        ebay_description: row.ebay_description ?? parsedAttrs.ebay_description ?? null,
        ebay_aspects: dedupedAspects,
        category_id: row.category_id ?? parsedAttrs.category_id ?? null,
        category_path: row.category_path ?? parsedAttrs.category_path ?? null,
        ebay_aspects_required: row.ebay_aspects_required ?? parsedAttrs.ebay_aspects_required ?? null,
        ebay_aspects_schema_v: row.ebay_aspects_schema_v ?? parsedAttrs.ebay_aspects_schema_v ?? null,
        est_shipping_cost: enforceMinShippingCost(
          row.est_shipping_cost,
          getSmartShippingDefault(effType, row.category, row.framing_status).est_shipping_cost
        ),
        days_on_market: computeDaysOnMarket(row),
        item_name: cleanItemName(row.item_name),
        athlete_person: cleanAthleteName(row.athlete_person)
      };
    });

    return ok({
      items: cleanedItems,
      pagination: {
        total: countRow?.total || 0,
        page,
        limit,
        pages: Math.ceil((countRow?.total || 0) / limit)
      }
    });
  });
}

export const ALLOWED_ITEM_WRITE_KEYS = new Set([
  'invoice_id',
  'item_name',
  'category',
  'sport_genre',
  'athlete_person',
  'authenticator',
  'cert_number',
  'unit_price',
  'true_total_cost',
  'status',
  'platform',
  'platform_fee_pct',
  'platform_flat_fee',
  'est_shipping_cost',
  'boost_pct',
  'target_margin_pct',
  'current_list_price',
  'actual_sell_price',
  'date_acquired',
  'date_listed',
  'date_sold',
  'notes',
  'best_listing_window',
  'ebay_listing_id',
  'cert_verification_url',
  'other_platform_listing_ids',
  'ebay_promoted_rate',
  'sku',
  'listing_format',
  'listing_status',
  'quantity',
  'purchase_date',
  'floor_price',
  'buy_it_now_price',
  'buyer_shipping_cost',
  'item_subtype',
  'item_condition',
  'condition',
  'condition_notes',
  'auth_type',
  'prep_status',
  'framing_status',
  'source_vendor',
  'source',
  'storage_location',
  'item_type',
  'addon_cost',
  'bundle_parent_id',
  'reprice_locked',
  'image_url',
  'image_urls',
  'attributes',
  'ebay_aspects_cleared',
  'allow_nonstandard_aspects',
  'idempotency_key',
  ...CLIENT_SETTABLE_ATTR_KEYS
]);

// ============================================================
// POST /api/items  - create a new standalone or invoice-linked item
// ============================================================

export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const body = await request.json().catch(() => null);
    const keyCheck = assertAllowedKeys(body, ALLOWED_ITEM_WRITE_KEYS, 'POST /api/items');
    if (!keyCheck.ok) return keyCheck.response;

    const itemName = String(body.item_name || '').trim();
    if (!itemName) return err('item_name is required', 400);

    let unitPrice = 0;
    let trueTotalCost = null;
    let estShippingCost = null;
    let platformFeePct = DEFAULT_PLATFORM_FEE_PCT;
    let platformFlatFee = DEFAULT_PLATFORM_FLAT_FEE;
    let boostPct = 0;
    let targetMarginPct = 0.15;
    let currentListPrice = null;
    let floorPrice = null;
    let buyItNowPrice = null;
    let buyerShippingCost = 0;
    let ebayPromotedRate = null;

    try {
      if (body.unit_price !== undefined) unitPrice = validateNonNegativeMoney(body.unit_price, 'unit_price') ?? 0;
      if (body.true_total_cost !== undefined) trueTotalCost = validateNonNegativeMoney(body.true_total_cost, 'true_total_cost');
      if (body.est_shipping_cost !== undefined) estShippingCost = validateNonNegativeMoney(body.est_shipping_cost, 'est_shipping_cost');
      if (body.platform_fee_pct !== undefined) platformFeePct = validatePercentage(body.platform_fee_pct, 'platform_fee_pct') ?? DEFAULT_PLATFORM_FEE_PCT;
      if (body.platform_flat_fee !== undefined) platformFlatFee = validateNonNegativeMoney(body.platform_flat_fee, 'platform_flat_fee') ?? DEFAULT_PLATFORM_FLAT_FEE;
      if (body.boost_pct !== undefined) boostPct = validatePercentage(body.boost_pct, 'boost_pct') ?? 0;
      if (body.target_margin_pct !== undefined) targetMarginPct = validatePercentage(body.target_margin_pct, 'target_margin_pct') ?? 0.15;
      if (body.current_list_price !== undefined) currentListPrice = validateNonNegativeMoney(body.current_list_price, 'current_list_price');
      if (body.floor_price !== undefined) floorPrice = validateNonNegativeMoney(body.floor_price, 'floor_price');
      if (body.buy_it_now_price !== undefined) buyItNowPrice = validateNonNegativeMoney(body.buy_it_now_price, 'buy_it_now_price');
      if (body.buyer_shipping_cost !== undefined) buyerShippingCost = validateNonNegativeMoney(body.buyer_shipping_cost, 'buyer_shipping_cost', 10000) ?? 0;
      if (body.ebay_promoted_rate !== undefined && body.ebay_promoted_rate !== null && body.ebay_promoted_rate !== '') {
        ebayPromotedRate = validateNonNegativeMoney(body.ebay_promoted_rate, 'ebay_promoted_rate', 100);
        if (ebayPromotedRate != null && body.boost_pct === undefined) {
          boostPct = Math.round((ebayPromotedRate / 100) * 10000) / 10000;
        }
      }
      if (body.etv !== undefined) validateNonNegativeMoney(body.etv, 'etv');
      if (body.tax_cost !== undefined) validateNonNegativeMoney(body.tax_cost, 'tax_cost');
    } catch (e) {
      return err(e.message, 400);
    }

    let status = 'Available';
    if (body.status !== undefined) {
      const canonical = normalizeItemStatus(body.status);
      if (!canonical) return err(invalidStatusError(body.status).error, 400);
      status = canonical;
    } else if (body.ebay_listing_id) {
      status = 'Listed';
    }

    const category = body.category ? String(body.category).trim() : null;
    let itemType = body.item_type ? String(body.item_type).trim() : null;
    if (itemType && !ITEM_TYPE_IDS.includes(itemType)) {
      return err('Invalid item_type', 400);
    }

    const bodyAttrObj = (body.attributes && typeof body.attributes === 'object' && !Array.isArray(body.attributes))
      ? body.attributes
      : {};
    if (body.attributes !== undefined && (!body.attributes || typeof body.attributes !== 'object' || Array.isArray(body.attributes))) {
      return err('Invalid attributes object', 400);
    }
    const disallowedAttrKeys = Object.keys(bodyAttrObj).filter(k => !CLIENT_SETTABLE_ATTR_KEYS.includes(k));
    if (disallowedAttrKeys.length > 0) {
      return err(`Disallowed attribute key(s): ${disallowedAttrKeys.join(', ')}`, 400);
    }

    const phase2Input = {};
    for (const key of PHASE2_ATTR_KEYS) {
      if (body[key] !== undefined) phase2Input[key] = body[key];
      else if (bodyAttrObj[key] !== undefined) phase2Input[key] = bodyAttrObj[key];
    }
    const phase2Result = sanitizeItemAttributes(phase2Input);
    if (phase2Result.errors.length > 0) {
      return err(phase2Result.errors.join('; '), 400);
    }

    const nextAttrs = { ...bodyAttrObj };
    for (const key of Object.keys(phase2Input)) {
      nextAttrs[key] = phase2Result.attributes[key] ?? null;
    }
    if (body.source !== undefined) nextAttrs.source = body.source ? String(body.source).trim() : null;
    if (body.asin !== undefined) nextAttrs.asin = body.asin ? String(body.asin).trim().toUpperCase() : null;
    if (body.order_id !== undefined) nextAttrs.order_id = body.order_id ? String(body.order_id).trim() : null;
    if (body.etv !== undefined) nextAttrs.etv = body.etv !== '' && body.etv != null ? Number(body.etv) : null;
    if (body.tax_cost !== undefined) nextAttrs.tax_cost = body.tax_cost !== '' && body.tax_cost != null ? Number(body.tax_cost) : null;
    if (body.is_vinescout !== undefined) nextAttrs.is_vinescout = Boolean(body.is_vinescout);
    if (body.ebay_title !== undefined) {
      nextAttrs.ebay_title = body.ebay_title ? String(body.ebay_title).trim() : null;
    }
    if (body.ebay_description !== undefined) {
      nextAttrs.ebay_description = body.ebay_description != null && String(body.ebay_description).length > 0
        ? String(body.ebay_description)
        : null;
    }
    if (body.category_id !== undefined) {
      nextAttrs.category_id = body.category_id != null && String(body.category_id).trim()
        ? String(body.category_id).trim()
        : null;
    }
    if (body.category_path !== undefined) {
      nextAttrs.category_path = body.category_path != null && String(body.category_path).trim()
        ? String(body.category_path).trim()
        : null;
    }
    if (body.ebay_aspects !== undefined) {
      if (body.ebay_aspects === null || body.ebay_aspects === '') {
        nextAttrs.ebay_aspects = null;
      } else if (typeof body.ebay_aspects === 'object' && !Array.isArray(body.ebay_aspects)) {
        nextAttrs.ebay_aspects = body.ebay_aspects;
      } else {
        return err('ebay_aspects must be a JSON object or null', 400);
      }
    } else if (nextAttrs.ebay_aspects !== undefined && nextAttrs.ebay_aspects !== null && nextAttrs.ebay_aspects !== '') {
      if (typeof nextAttrs.ebay_aspects !== 'object' || Array.isArray(nextAttrs.ebay_aspects)) {
        return err('ebay_aspects must be a JSON object or null', 400);
      }
    }
    if (body.ebay_aspects_cleared !== undefined) {
      if (body.ebay_aspects_cleared === null) {
        nextAttrs.ebay_aspects_cleared = null;
      } else if (Array.isArray(body.ebay_aspects_cleared)) {
        nextAttrs.ebay_aspects_cleared = Array.from(new Set(body.ebay_aspects_cleared.map(v => String(v ?? '').trim()).filter(Boolean)));
      }
    }
    // AI-008 Issue 9: write-time semantic pollution & placeholder Genre/Brand guard on POST /api/items
    if (nextAttrs.ebay_aspects && typeof nextAttrs.ebay_aspects === 'object' && !Array.isArray(nextAttrs.ebay_aspects)) {
      nextAttrs.ebay_aspects = dedupeAspectMapKeys(nextAttrs.ebay_aspects, { preserveArrayShape: true });
      const semCheck = enforceWriteTimeAspectSemantics({
        item: {
          item_name: body.item_name || '',
          category: body.category || '',
          item_type: body.item_type || nextAttrs.item_type || '',
          sport_genre: body.sport_genre || '',
          team_or_band: body.team_or_band || nextAttrs.team_or_band || '',
          brand: body.brand || nextAttrs.brand || ''
        },
        attrs: nextAttrs,
        aspects: nextAttrs.ebay_aspects,
        brandRequired: isBrandRequiredByCategory({}, nextAttrs)
      });
      if (!semCheck.ok && body.allow_nonstandard_aspects !== true) {
        return err(
          `Aspect semantic validation failed: ${semCheck.blockingErrors.map(e => e.message).join(' ')}`,
          400,
          {
            code: 'SEMANTIC_ASPECT_POLLUTION',
            blocking_errors: semCheck.blockingErrors,
            suggested_aspects: semCheck.suggestedAspects
          }
        );
      }
      nextAttrs.ebay_aspects = Object.keys(semCheck.cleanedAspects).length > 0 ? semCheck.cleanedAspects : null;
    }
    if (body.ebay_aspects_required !== undefined) {
      if (body.ebay_aspects_required === null) {
        nextAttrs.ebay_aspects_required = null;
      } else if (Array.isArray(body.ebay_aspects_required)) {
        nextAttrs.ebay_aspects_required = body.ebay_aspects_required.map(v => String(v ?? '').trim()).filter(Boolean);
      } else {
        return err('ebay_aspects_required must be an array of strings or null', 400);
      }
    } else if (nextAttrs.ebay_aspects_required !== undefined && nextAttrs.ebay_aspects_required !== null) {
      if (!Array.isArray(nextAttrs.ebay_aspects_required)) {
        return err('ebay_aspects_required must be an array of strings or null', 400);
      }
      nextAttrs.ebay_aspects_required = nextAttrs.ebay_aspects_required.map(v => String(v ?? '').trim()).filter(Boolean);
    }
    if (body.ebay_aspects_schema_v !== undefined) {
      if (body.ebay_aspects_schema_v === null || body.ebay_aspects_schema_v === '') {
        nextAttrs.ebay_aspects_schema_v = null;
      } else if (typeof body.ebay_aspects_schema_v === 'string' || typeof body.ebay_aspects_schema_v === 'number') {
        nextAttrs.ebay_aspects_schema_v = body.ebay_aspects_schema_v;
      } else {
        return err('ebay_aspects_schema_v must be a string, number, or null', 400);
      }
    }
    if (body.shipping_policy !== undefined) {
      nextAttrs.shipping_policy = body.shipping_policy != null && String(body.shipping_policy).trim()
        ? String(body.shipping_policy).trim()
        : null;
    }
    if (body.return_policy !== undefined) {
      nextAttrs.return_policy = body.return_policy != null && String(body.return_policy).trim()
        ? String(body.return_policy).trim()
        : null;
    }
    if (body.channel_meta !== undefined) {
      if (body.channel_meta === null) {
        nextAttrs.channel_meta = null;
      } else if (typeof body.channel_meta === 'object' && !Array.isArray(body.channel_meta)) {
        nextAttrs.channel_meta = body.channel_meta;
      } else {
        return err('channel_meta must be a JSON object or null', 400);
      }
    }
    if (body.condition_descriptors !== undefined) {
      if (body.condition_descriptors === null) {
        nextAttrs.condition_descriptors = null;
      } else if (typeof body.condition_descriptors === 'object') {
        nextAttrs.condition_descriptors = body.condition_descriptors;
      } else {
        return err('condition_descriptors must be a JSON object, array, or null', 400);
      }
    }
    if (body.condition_descriptor_required_ids !== undefined) {
      if (body.condition_descriptor_required_ids === null) {
        nextAttrs.condition_descriptor_required_ids = null;
      } else if (Array.isArray(body.condition_descriptor_required_ids)) {
        nextAttrs.condition_descriptor_required_ids = body.condition_descriptor_required_ids.map(v => String(v ?? '').trim()).filter(Boolean);
      } else {
        return err('condition_descriptor_required_ids must be an array of strings or null', 400);
      }
    }
    if (body.cert_verified !== undefined) {
      nextAttrs.cert_verified = Boolean(body.cert_verified);
      if (nextAttrs.cert_verified && !nextAttrs.cert_verified_at) nextAttrs.cert_verified_at = new Date().toISOString();
    }
    if (body.image_url !== undefined) {
      const cleanImg = body.image_url ? String(body.image_url).trim() : null;
      nextAttrs.image_url = (cleanImg && /^https?:\/\//i.test(cleanImg)) ? cleanImg : null;
    }
    if (Array.isArray(body.image_urls)) {
      nextAttrs.image_urls = Array.from(new Set(
        body.image_urls.map(u => String(u || '').trim()).filter(u => /^https?:\/\//i.test(u))
      )).slice(0, 24);
      if (!nextAttrs.image_url && nextAttrs.image_urls.length > 0) nextAttrs.image_url = nextAttrs.image_urls[0];
    }

    const isVine = Boolean(nextAttrs.is_vinescout || nextAttrs.source === 'amazon_vinescout');
    if (!itemType) itemType = resolveItemType(category, itemName, isVine);

    const addonCost = body.addon_cost !== undefined
      ? (validateNonNegativeMoney(body.addon_cost, 'addon_cost') ?? 0)
      : computeAddonCost(nextAttrs);
    const vineCost = resolveVineLandingCost(
      { is_vinescout: isVine ? 1 : 0, tax_cost: nextAttrs.tax_cost, addon_cost: addonCost, attributes: nextAttrs },
      { attrs: nextAttrs, taxCost: nextAttrs.tax_cost, addonCost }
    );
    if (vineCost) {
      unitPrice = vineCost.unitPrice;
    }
    const resolvedCost = vineCost
      ? vineCost.trueTotalCost
      : (trueTotalCost != null ? trueTotalCost : round2(unitPrice + addonCost));

    const framingStatus = body.framing_status ? String(body.framing_status).trim() : null;
    const effShipping = enforceMinShippingCost(
      estShippingCost,
      getSmartShippingDefault(itemType, category, framingStatus).est_shipping_cost
    );

    const pricing = computePricingFloors({
      true_total_cost: resolvedCost,
      est_shipping_cost: effShipping,
      platform_flat_fee: platformFlatFee,
      platform_fee_pct: platformFeePct,
      boost_pct: boostPct,
      target_margin_pct: targetMarginPct
    });
    if (pricing.pricing_error) return err(pricing.pricing_error, 400);

    const dateAcquired = body.date_acquired ? String(body.date_acquired).trim() : new Date().toISOString().split('T')[0];
    const suppliedSku = body.sku ? String(body.sku).trim() : null;
    if (suppliedSku) {
      const existingSku = await env.DB.prepare(
        'SELECT id, item_name FROM auction_items WHERE sku = ? LIMIT 1'
      ).bind(suppliedSku).first();
      if (existingSku) {
        return err(`SKU "${suppliedSku}" is already assigned to item "${existingSku.item_name}".`, 400);
      }
    }
    const sku = suppliedSku || await generateUniqueSku(env.DB, payload.userId, dateAcquired);

    const ebayListingId = body.ebay_listing_id ? String(body.ebay_listing_id).trim() : null;
    if (ebayListingId) {
      const existingListing = await env.DB.prepare(
        'SELECT id, sku, item_name FROM auction_items WHERE ebay_listing_id = ? LIMIT 1'
      ).bind(ebayListingId).first();
      if (existingListing) {
        return err(`eBay listing #${ebayListingId} is already linked to another item.`, 400);
      }
    }

    let invoiceId = body.invoice_id ? String(body.invoice_id).trim() : null;
    let autoInvoiceStmt = null;
    const sourceVendor = body.source_vendor ? String(body.source_vendor).trim() : (nextAttrs.source && nextAttrs.source !== 'amazon_vinescout' ? nextAttrs.source : null);
    if (invoiceId) {
      const inv = await env.DB.prepare(
        'SELECT id FROM auction_invoices WHERE id = ? AND user_id = ? LIMIT 1'
      ).bind(invoiceId, payload.userId).first();
      if (!inv) return err('Invoice not found', 404);
    } else {
      invoiceId = `inv-${crypto.randomUUID()}`;
      autoInvoiceStmt = env.DB.prepare(`
        INSERT INTO auction_invoices (
          id, user_id, invoice_ref, description, base_total, discount, shipping, tax, date_acquired, created_at
        ) VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?, datetime('now'))
      `).bind(
        invoiceId,
        payload.userId,
        sourceVendor || 'Manual Intake',
        'Auto-created intake invoice for standalone item',
        round2(unitPrice),
        dateAcquired
      );
    }

    const itemId = `item-${crypto.randomUUID()}`;
    const platform = body.platform ? String(body.platform).trim() : (ebayListingId ? 'eBay' : null);
    const dateListed = body.date_listed ? String(body.date_listed).trim() : (status === 'Listed' ? new Date().toISOString().split('T')[0] : null);
    const quantity = body.quantity != null ? Math.max(0, parseInt(body.quantity, 10) || 1) : 1;
    const primaryImg = nextAttrs.image_url || nextAttrs.ebay_image_url || null;
    const attributesJson = JSON.stringify(nextAttrs);

    const insertItemStmt = env.DB.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, category, sport_genre, athlete_person,
        authenticator, cert_number, unit_price, item_base_total, proration_weight,
        prorated_discount, prorated_shipping, prorated_tax, true_total_cost,
        status, platform, platform_fee_pct, platform_flat_fee, est_shipping_cost,
        buyer_shipping_cost, boost_pct, min_sell_price, suggested_list_price,
        current_list_price, actual_sell_price, target_margin_pct,
        date_acquired, date_listed, date_sold, notes, best_listing_window,
        ebay_listing_id, cert_verification_url, other_platform_listing_ids, ebay_promoted_rate,
        sku, listing_format, listing_status, quantity, purchase_date,
        floor_price, buy_it_now_price, attributes,
        asin, order_id, image_url, is_vinescout, etv, tax_cost, cert_verified, cert_verified_at,
        item_subtype, item_condition, condition_notes, auth_type, prep_status,
        framing_status, source_vendor, storage_location, item_type, addon_cost,
        bundle_parent_id, reprice_locked, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, 1,
        0, 0, 0, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, NULL, ?,
        ?, ?, NULL, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, datetime('now'), datetime('now')
      )
    `).bind(
      itemId,
      payload.userId,
      invoiceId,
      itemName,
      category,
      body.sport_genre ? String(body.sport_genre).trim() : null,
      body.athlete_person ? String(body.athlete_person).trim() : null,
      body.authenticator ? String(body.authenticator).trim() : null,
      body.cert_number ? String(body.cert_number).trim() : null,
      round2(unitPrice),
      round2(unitPrice),
      round2(resolvedCost),
      status,
      platform,
      platformFeePct,
      platformFlatFee,
      effShipping,
      buyerShippingCost,
      boostPct,
      pricing.min_sell_price,
      pricing.suggested_list_price,
      round2Nullable(currentListPrice),
      targetMarginPct,
      dateAcquired,
      dateListed,
      body.notes ? String(body.notes).trim() : null,
      body.best_listing_window ? String(body.best_listing_window).trim() : null,
      ebayListingId,
      body.cert_verification_url ? String(body.cert_verification_url).trim() : null,
      body.other_platform_listing_ids ? String(body.other_platform_listing_ids).trim() : null,
      ebayPromotedRate,
      sku,
      body.listing_format ? String(body.listing_format).trim() : null,
      body.listing_status ? String(body.listing_status).trim() : (ebayListingId ? 'Active' : null),
      quantity,
      body.purchase_date ? String(body.purchase_date).trim() : dateAcquired,
      round2Nullable(floorPrice),
      round2Nullable(buyItNowPrice),
      attributesJson,
      nextAttrs.asin || null,
      nextAttrs.order_id || null,
      primaryImg,
      isVine ? 1 : 0,
      nextAttrs.etv != null ? Number(nextAttrs.etv) : null,
      nextAttrs.tax_cost != null ? Number(nextAttrs.tax_cost) : null,
      nextAttrs.cert_verified ? 1 : 0,
      nextAttrs.cert_verified ? (nextAttrs.cert_verified_at || new Date().toISOString()) : null,
      body.item_subtype ? String(body.item_subtype).trim() : null,
      (body.item_condition ?? body.condition) ? String(body.item_condition ?? body.condition).trim() : null,
      body.condition_notes ? String(body.condition_notes).trim() : null,
      body.auth_type ? String(body.auth_type).trim() : null,
      body.prep_status ? String(body.prep_status).trim() : 'Ready',
      framingStatus,
      sourceVendor,
      body.storage_location ? String(body.storage_location).trim() : null,
      itemType,
      addonCost,
      body.bundle_parent_id ? String(body.bundle_parent_id).trim() : null,
      body.reprice_locked ? 1 : 0
    );

    const opId = createOperationId('create');
    const actor = resolveActor(request);
    const idempotencyKey = extractIdempotencyKey(request, body);
    const auditStmt = buildAuditStatement(env.DB, {
      operation_id: opId,
      phase: 'single',
      user_id: payload.userId,
      item: { id: itemId, sku, item_name: itemName, ebay_listing_id: ebayListingId },
      actor,
      operation: SYNC_OPERATIONS.ITEM_CREATE,
      direction: 'local_only',
      route: 'POST /api/items',
      idempotency_key: idempotencyKey,
      changes: [
        { field: 'item_name', before: null, after: itemName },
        { field: 'sku', before: null, after: sku },
        { field: 'status', before: null, after: status },
        { field: 'true_total_cost', before: null, after: round2(resolvedCost) }
      ],
      result: 'applied',
      reversible: false,
      irreversible_reason: 'Item creation can be removed via DELETE /api/items/:id.'
    });

    const batchStmts = autoInvoiceStmt
      ? [autoInvoiceStmt, insertItemStmt, auditStmt]
      : [insertItemStmt, auditStmt];

    if (typeof env.DB.batch === 'function') {
      await env.DB.batch(batchStmts);
    } else {
      for (const s of batchStmts) await s.run();
    }

    const createdItem = await env.DB.prepare(
      'SELECT * FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(itemId, payload.userId).first();

    return ok({
      success: true,
      operation_id: opId,
      item: createdItem || {
        id: itemId,
        user_id: payload.userId,
        invoice_id: invoiceId,
        item_name: itemName,
        sku,
        status,
        true_total_cost: round2(resolvedCost),
        min_sell_price: pricing.min_sell_price,
        suggested_list_price: pricing.suggested_list_price,
        attributes: attributesJson
      }
    }, 201);
  });
}
