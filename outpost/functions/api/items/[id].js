import { requireAuth, withAuth, ok, err, isValidPrefixedId, assertAllowedKeys } from '../../utils/guard.js';
import { computeDaysOnMarket, computePricingFloors, computeSaleMetrics, daysBetween, markItemSold, resolveVineLandingCost, round2, round2Nullable, validateNonNegativeMoney, validatePercentage } from '../../utils/auction.js';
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
import { ALLOWED_ITEM_WRITE_KEYS } from './index.js';
import { SYNC_OPERATIONS, createPreviewToken, verifyPreviewToken, sha256Hex } from '../../utils/syncModel.js';
import { resolveActor, createOperationId, buildAuditStatement, writeSyncAuditSafe, diffSnapshotsForAudit, extractIdempotencyKey } from '../../utils/syncAudit.js';
import { buildLocalDiff } from '../../utils/syncPreview.js';
import {
  validateSpecsAgainstCanonical,
  isPlaceholderCertValue,
  AUTH_IMMUTABLE_FIELDS,
  SIGNED_MEDIUM_LOCKED_FIELDS,
  INK_LOCKED_FIELDS,
  isVagueDimensionValue,
  enforceWriteTimeAspectSemantics,
  isInkChangeCaseOnly
} from '../../../src/utils/aiGuardrails.js';
import { isBrandRequiredByCategory, dedupeAspectMapKeys } from '../../utils/ebayAspects.js';
import { cleanBrandValue } from '../../../src/utils/ebayTemplate.js';

export { CLIENT_SETTABLE_ATTR_KEYS };

const ALLOWED_ITEM_PUT_KEYS = new Set([
  ...ALLOWED_ITEM_WRITE_KEYS,
  'dry_run',
  'ai_apply_audit',
  'ai_apply_mode'
]);

// ============================================================
// GET    /api/items/:id  - get single item
// PUT    /api/items/:id  - update item fields
// DELETE /api/items/:id  - delete item (guard: no sales)
// ============================================================

function getItemId(url) {
  const parts = url.pathname.split('/').filter(Boolean);
  const candidate = parts[parts.length - 1] || null;
  return isValidPrefixedId(candidate, 'item') ? candidate : null;
}

// CLIENT_SETTABLE_ATTR_KEYS is imported & re-exported from ../../utils/itemTypeSchema.js above.

export async function onRequestGet(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const id = getItemId(new URL(request.url));
    if (!id) return err('Item ID required', 400);

    const rawItem = await env.DB.prepare(`
      SELECT
        i.*,
        inv.invoice_ref,
        json_object('inv_discount', inv.discount, 'inv_shipping', inv.shipping, 'inv_tax', inv.tax) AS _inv_json,
        json_object(
          'comp_1', c.comp_1, 'comp_2', c.comp_2, 'comp_3', c.comp_3,
          'manual_avg', c.manual_avg, 'live_avg', c.live_avg,
          'active_comp_1', c.active_comp_1, 'active_comp_2', c.active_comp_2, 'active_comp_3', c.active_comp_3,
          'active_avg', c.active_avg, 'sold_count', c.sold_count,
          'comp_ebay_search_url', c.ebay_search_url,
          'recommended_list_price', c.recommended_list_price,
          'comp_updated_at', c.updated_at
        ) AS _comp_json
      FROM auction_items i
      LEFT JOIN auction_invoices inv ON inv.id = i.invoice_id
      LEFT JOIN auction_comps c ON i.id = c.item_id AND c.user_id = i.user_id
      WHERE i.id = ? AND i.user_id = ?
    `).bind(id, payload.userId).first();

    if (!rawItem) return err('Item not found', 404);

    const parseJsonObj = (raw) => {
      if (!raw) return {};
      if (typeof raw === 'object') return raw;
      try { const p = JSON.parse(raw); return p && typeof p === 'object' ? p : {}; } catch (_) { return {}; }
    };
    const { _inv_json, _comp_json, ...baseItem } = rawItem;
    const item = {
      ...baseItem,
      ...parseJsonObj(_inv_json),
      ...parseJsonObj(_comp_json)
    };

    let unpackedItem = { ...item };
    if (item.attributes) {
      try {
        const parsed = typeof item.attributes === 'string' ? JSON.parse(item.attributes) : item.attributes;
        if (parsed && typeof parsed === 'object') {
          const rawAspects = unpackedItem.ebay_aspects ?? parsed.ebay_aspects ?? null;
          const dedupedAspects = (rawAspects && typeof rawAspects === 'object' && !Array.isArray(rawAspects))
            ? (() => {
                const d = dedupeAspectMapKeys(rawAspects, { preserveArrayShape: true });
                return Object.keys(d).length > 0 ? d : null;
              })()
            : rawAspects;
          const normalizedParsed = (parsed.ebay_aspects && typeof parsed.ebay_aspects === 'object' && !Array.isArray(parsed.ebay_aspects))
            ? { ...parsed, ebay_aspects: dedupedAspects }
            : parsed;
          const normalizedAttributes = typeof item.attributes === 'string'
            ? JSON.stringify(normalizedParsed)
            : normalizedParsed;
          unpackedItem = {
            ...normalizedParsed,
            ...unpackedItem,
            attributes: normalizedAttributes,
            brand: unpackedItem.brand || parsed.brand || null,
            team_or_band: unpackedItem.team_or_band || parsed.team_or_band || null,
            inscription: unpackedItem.inscription || parsed.inscription || null,
            size: unpackedItem.size || parsed.size || null,
            is_wearable: unpackedItem.is_wearable ?? parsed.is_wearable ?? false,
            is_custom_jersey: unpackedItem.is_custom_jersey ?? parsed.is_custom_jersey ?? false,
            is_pickguard_guitar: unpackedItem.is_pickguard_guitar ?? parsed.is_pickguard_guitar ?? false,
            target_net: unpackedItem.target_net ?? parsed.target_net ?? null,
            condition_header: unpackedItem.condition_header || parsed.condition_header || null,
            condition_subheader: unpackedItem.condition_subheader || parsed.condition_subheader || null,
            features: unpackedItem.features || parsed.features || null,
            specs: unpackedItem.specs || parsed.specs || null,
            included_in_sale: unpackedItem.included_in_sale || parsed.included_in_sale || null,
            item_condition: unpackedItem.item_condition || parsed.condition || null,
            condition: unpackedItem.item_condition || parsed.condition || null,
            color: unpackedItem.color || parsed.color || parsed.colorway || null,
            auth_type: unpackedItem.auth_type || parsed.auth_type || null,
            cert_verified: Boolean(unpackedItem.cert_verified || parsed.cert_verified),
            cert_verified_at: unpackedItem.cert_verified_at || parsed.cert_verified_at || null,
            ebay_title: unpackedItem.ebay_title ?? parsed.ebay_title ?? null,
            ebay_description: unpackedItem.ebay_description ?? parsed.ebay_description ?? null,
            ebay_aspects: dedupedAspects,
            category_id: unpackedItem.category_id ?? parsed.category_id ?? null,
            category_path: unpackedItem.category_path ?? parsed.category_path ?? null,
            ebay_aspects_required: unpackedItem.ebay_aspects_required ?? parsed.ebay_aspects_required ?? null,
            ebay_aspects_schema_v: unpackedItem.ebay_aspects_schema_v ?? parsed.ebay_aspects_schema_v ?? null
          };
        }
      } catch (_) {}
    }

    let sale = null;
    let reconciliation = null;
    if (item.status === 'Sold') {
      sale = await env.DB.prepare(
        'SELECT * FROM auction_sales WHERE item_id = ? AND user_id = ?'
      ).bind(id, payload.userId).first();
      if (sale) {
        reconciliation = await env.DB.prepare(
          'SELECT * FROM ebay_fee_reconciliations WHERE sale_id = ? AND user_id = ?'
        ).bind(sale.id, payload.userId).first();
      }
    }

    let bundleChildren = [];
    let bundleParent = null;
    try {
      const childRes = await env.DB.prepare(
        'SELECT id, item_name, sku, category, status, unit_price, true_total_cost, authenticator, cert_number, image_url FROM auction_items WHERE bundle_parent_id = ? AND user_id = ? ORDER BY created_at ASC'
      ).bind(id, payload.userId).all();
      bundleChildren = childRes?.results || [];
      if (unpackedItem.bundle_parent_id) {
        bundleParent = await env.DB.prepare(
          'SELECT id, item_name, sku, status, ebay_listing_id, current_list_price, true_total_cost, platform FROM auction_items WHERE id = ? AND user_id = ?'
        ).bind(unpackedItem.bundle_parent_id, payload.userId).first();
      }
    } catch (_) {}

    const smartShipGetFallback = getSmartShippingDefault(
      unpackedItem.item_type || resolveItemType(unpackedItem.category, unpackedItem.item_name, Boolean(unpackedItem.is_vinescout)),
      unpackedItem.category,
      unpackedItem.framing_status
    ).est_shipping_cost;
    unpackedItem.est_shipping_cost = enforceMinShippingCost(unpackedItem.est_shipping_cost, smartShipGetFallback);

    const childrenCost = bundleChildren.reduce((s, c) => s + (Number(c.true_total_cost) || 0), 0);
    const bundleLandedCost = Math.round(((Number(unpackedItem.true_total_cost) || 0) + childrenCost) * 100) / 100;
    let bundleFloorPrice = unpackedItem.floor_price || unpackedItem.min_sell_price || null;
    if (bundleChildren.length > 0) {
      const bundlePricing = computePricingFloors({
        true_total_cost: bundleLandedCost,
        est_shipping_cost: unpackedItem.est_shipping_cost,
        buyer_shipping_cost: unpackedItem.buyer_shipping_cost || 0,
        platform_flat_fee: unpackedItem.platform_flat_fee ?? 0,
        platform_fee_pct: unpackedItem.platform_fee_pct ?? DEFAULT_PLATFORM_FEE_PCT,
        boost_pct: unpackedItem.boost_pct || 0,
        target_margin_pct: unpackedItem.target_margin_pct ?? 0
      });
      if (!bundlePricing.pricing_error) {
        bundleFloorPrice = bundlePricing.min_sell_price;
      }
    }
    unpackedItem.bundle_children = bundleChildren;
    unpackedItem.bundle_parent = bundleParent || null;
    unpackedItem.bundle_landed_cost = bundleLandedCost;
    unpackedItem.bundle_floor_price = bundleFloorPrice;
    unpackedItem.days_on_market = computeDaysOnMarket(unpackedItem);

    return ok({ item: unpackedItem, sale, reconciliation });
  });
}

export async function onRequestPut(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const id = getItemId(new URL(request.url));
    if (!id) return err('Item ID required', 400);

    const item = await env.DB.prepare(
      'SELECT * FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(id, payload.userId).first();
    if (!item) return err('Item not found', 404);

    const body = await request.json().catch(() => null);
    const keyCheck = assertAllowedKeys(body, ALLOWED_ITEM_PUT_KEYS, 'PUT /api/items/:id');
    if (!keyCheck.ok) return keyCheck.response;

    try {
      if (body.unit_price !== undefined) {
        validateNonNegativeMoney(body.unit_price, 'unit_price');
      }
      if (body.est_shipping_cost !== undefined) {
        validateNonNegativeMoney(body.est_shipping_cost, 'est_shipping_cost');
      }
      if (body.platform_fee_pct !== undefined) {
        // T-10 item 7: percentages are fractions in [0, 1).
        validatePercentage(body.platform_fee_pct, 'platform_fee_pct');
      }
      if (body.platform_flat_fee !== undefined) {
        validateNonNegativeMoney(body.platform_flat_fee, 'platform_flat_fee');
      }
      if (body.boost_pct !== undefined) {
        validatePercentage(body.boost_pct, 'boost_pct');
      }
      if (body.target_margin_pct !== undefined) {
        validatePercentage(body.target_margin_pct, 'target_margin_pct');
      }
      if (body.current_list_price !== undefined) {
        validateNonNegativeMoney(body.current_list_price, 'current_list_price');
      }
      if (body.actual_sell_price !== undefined) {
        validateNonNegativeMoney(body.actual_sell_price, 'actual_sell_price');
      }
      if (body.ebay_promoted_rate !== undefined) {
        validateNonNegativeMoney(body.ebay_promoted_rate, 'ebay_promoted_rate');
      }
      if (body.floor_price !== undefined) {
        validateNonNegativeMoney(body.floor_price, 'floor_price');
      }
      if (body.buy_it_now_price !== undefined) {
        validateNonNegativeMoney(body.buy_it_now_price, 'buy_it_now_price');
      }
      if (body.buyer_shipping_cost !== undefined) {
        validateNonNegativeMoney(body.buyer_shipping_cost, 'buyer_shipping_cost', 10000);
      }
      if (body.etv !== undefined) {
        validateNonNegativeMoney(body.etv, 'etv');
      }
      if (body.tax_cost !== undefined) {
        validateNonNegativeMoney(body.tax_cost, 'tax_cost');
      }
    } catch (e) {
      return err(e.message, 400);
    }

    // T-11 item 5: validate status against the enum and reject unknown values,
    // naming the permitted set. Previously status was written straight from the
    // body, so {"status":"banana"} persisted and the item silently vanished from
    // every filter, aggregate and CASE expression.
    let normalizedStatus = item.status;
    if (body.status !== undefined) {
      const canonical = normalizeItemStatus(body.status);
      if (!canonical) {
        return err(invalidStatusError(body.status).error, 400);
      }
      normalizedStatus = canonical;
    } else if (body.ebay_listing_id && (item.status === 'Available' || item.status === 'Draft')) {
      // Auto-transition to 'Listed' when an eBay listing ID is connected to an Available/Draft item
      normalizedStatus = 'Listed';
    }

    // Phase 2: validate shipping/UPC/add-on attributes and derive add-on cost so that
    // editing unit_price never erases post-acquisition framing/auth/case costs.
    let existingAttrsEarly = {};
    if (item.attributes) {
      try {
        existingAttrsEarly = typeof item.attributes === 'string' ? JSON.parse(item.attributes) : (item.attributes || {});
      } catch (_) {}
    }
    const bodyAttrObj = (body.attributes && typeof body.attributes === 'object' && !Array.isArray(body.attributes))
      ? body.attributes
      : {};
    const phase2Input = {};
    for (const key of PHASE2_ATTR_KEYS) {
      if (body[key] !== undefined) phase2Input[key] = body[key];
      else if (bodyAttrObj[key] !== undefined) phase2Input[key] = bodyAttrObj[key];
    }
    const phase2Result = sanitizeItemAttributes(phase2Input);
    if (phase2Result.errors.length > 0) {
      return err(phase2Result.errors.join('; '), 400);
    }
    const prevAddonCost = Number(item.addon_cost) || 0;
    let nextAddonCost = prevAddonCost;
    if (body.addon_cost !== undefined) {
      const explicitAddon = Number(body.addon_cost === '' || body.addon_cost == null ? 0 : body.addon_cost);
      if (!Number.isFinite(explicitAddon) || explicitAddon < 0) {
        return err('addon_cost must be a non-negative number', 400);
      }
      nextAddonCost = Math.round(explicitAddon * 100) / 100;
    } else if (Object.keys(phase2Input).some(k => k.startsWith('addon_') && k !== 'addon_notes')) {
      const mergedForAddon = { ...existingAttrsEarly };
      for (const key of Object.keys(phase2Input)) {
        mergedForAddon[key] = phase2Result.attributes[key] ?? null;
      }
      nextAddonCost = computeAddonCost(mergedForAddon);
    }
    const addonDelta = Math.round((nextAddonCost - prevAddonCost) * 100) / 100;

    let nextItemType = item.item_type || null;
    if (body.item_type !== undefined) {
      const requested = body.item_type ? String(body.item_type).trim() : null;
      if (requested && !ITEM_TYPE_IDS.includes(requested)) {
        return err('Invalid item_type', 400);
      }
      nextItemType = requested;
    }

    // Merge only provided fields (use !== undefined so explicit clears/nulls persist)
    const updated = {
      item_name:          (body.item_name !== undefined && String(body.item_name).trim()) ? String(body.item_name).trim() : item.item_name,
      category:           body.category          !== undefined ? (body.category || null) : item.category,
      sport_genre:        body.sport_genre        !== undefined ? (body.sport_genre || null) : item.sport_genre,
      athlete_person:     body.athlete_person     !== undefined ? (body.athlete_person || null) : item.athlete_person,
      authenticator:      body.authenticator      !== undefined ? (body.authenticator || null) : item.authenticator,
      cert_number:        body.cert_number        !== undefined ? (body.cert_number || null) : item.cert_number,
      unit_price:         body.unit_price !== undefined ? round2Nullable(body.unit_price) : round2Nullable(item.unit_price),
      true_total_cost:    body.true_total_cost !== undefined && body.true_total_cost !== null && body.true_total_cost !== ''
        ? round2Nullable(body.true_total_cost)
        : (body.unit_price !== undefined && body.unit_price !== null && body.unit_price !== ''
          ? Math.max(0, round2Nullable(parseFloat(body.unit_price) - (item.prorated_discount || 0) + (item.prorated_shipping || 0) + (item.prorated_tax || 0) + nextAddonCost) ?? 0)
          : (addonDelta !== 0
            ? Math.max(0, round2Nullable((Number(item.true_total_cost) || 0) + addonDelta) ?? 0)
            : round2Nullable(item.true_total_cost))),
      status:             normalizedStatus,
      platform:           body.platform           !== undefined ? (body.platform || null) : (body.ebay_listing_id && (item.status === 'Available' || item.status === 'Draft') ? 'eBay' : item.platform),
      platform_fee_pct:   body.platform_fee_pct   !== undefined && body.platform_fee_pct !== null ? body.platform_fee_pct : item.platform_fee_pct,
      platform_flat_fee:  body.platform_flat_fee  !== undefined && body.platform_flat_fee !== null ? round2Nullable(body.platform_flat_fee) : round2Nullable(item.platform_flat_fee),
      est_shipping_cost:  (() => {
        const incomingEstShip = body.est_shipping_cost !== undefined
          ? round2Nullable(body.est_shipping_cost)
          : round2Nullable(item.est_shipping_cost);
        if (body.est_shipping_cost === undefined && normalizedStatus === 'Sold' && Number(item.est_shipping_cost) > 0) {
          return incomingEstShip;
        }
        return enforceMinShippingCost(
          incomingEstShip,
          getSmartShippingDefault(
            nextItemType || item.item_type || resolveItemType(body.category !== undefined ? (body.category || null) : item.category, body.item_name || item.item_name, Boolean(item.is_vinescout)),
            body.category !== undefined ? (body.category || null) : item.category,
            body.framing_status !== undefined ? body.framing_status : item.framing_status
          ).est_shipping_cost
        );
      })(),
      boost_pct:          body.boost_pct          !== undefined && body.boost_pct !== null ? body.boost_pct : item.boost_pct,
      target_margin_pct:  body.target_margin_pct  !== undefined && body.target_margin_pct !== null ? body.target_margin_pct : item.target_margin_pct,
      current_list_price: body.current_list_price !== undefined ? round2Nullable(body.current_list_price) : round2Nullable(item.current_list_price),
      actual_sell_price:  body.actual_sell_price  !== undefined ? round2Nullable(body.actual_sell_price) : round2Nullable(item.actual_sell_price),
      date_acquired:      body.date_acquired      !== undefined ? (body.date_acquired || null) : item.date_acquired,
      date_listed:        body.date_listed        !== undefined ? (body.date_listed || null) : (normalizedStatus === 'Listed' && !item.date_listed ? new Date().toISOString().split('T')[0] : item.date_listed),
      date_sold:          body.date_sold          !== undefined ? (body.date_sold || null) : item.date_sold,
      notes:              body.notes              !== undefined ? (body.notes || null) : item.notes,
      best_listing_window: body.best_listing_window !== undefined ? (body.best_listing_window || null) : item.best_listing_window,
      // Phase 3: eBay cross-listing fields
      ebay_listing_id:            body.ebay_listing_id            !== undefined ? (body.ebay_listing_id || null) : item.ebay_listing_id,
      cert_verification_url:      body.cert_verification_url      !== undefined ? (body.cert_verification_url || null) : item.cert_verification_url,
      other_platform_listing_ids: body.other_platform_listing_ids !== undefined ? (body.other_platform_listing_ids || null) : item.other_platform_listing_ids,
      ebay_promoted_rate:         body.ebay_promoted_rate         !== undefined ? (body.ebay_promoted_rate != null && body.ebay_promoted_rate !== '' ? round2Nullable(body.ebay_promoted_rate) : null) : round2Nullable(item.ebay_promoted_rate),
      // Phase 4: Inventory & Pricing Rebuild fields
      sku:                        body.sku                        !== undefined ? (body.sku || null) : item.sku,
      listing_format:             body.listing_format             !== undefined ? (body.listing_format || null) : item.listing_format,
      listing_status:             (() => {
        const requested = body.listing_status !== undefined ? (body.listing_status || null) : item.listing_status;
        const nextEbayId = body.ebay_listing_id !== undefined ? (body.ebay_listing_id || '') : (item.ebay_listing_id || '');
        const liveEvidence = Boolean(String(nextEbayId).trim())
          || String(normalizedStatus || item.status || '').toLowerCase() === 'listed';
        const isSoldItem = String(normalizedStatus || item.status || '').toLowerCase() === 'sold';
        if (liveEvidence && !isSoldItem && (!requested || String(requested).toLowerCase() === 'draft')) return 'Active';
        return requested;
      })(),
      quantity:                   body.quantity                   != null ? parseInt(body.quantity, 10) : (item.quantity ?? 1),
      purchase_date:              body.purchase_date              !== undefined ? (body.purchase_date || null) : item.purchase_date,
      // T-11 item 1: these three are round2Nullable, not round2. round2 coerces null
      // to 0 (Number(null) === 0), so any PUT that merely OMITTED one of them
      // rewrote the column from NULL to 0. A floor_price of 0 means "no price
      // protection", which is not the same as "not set". This fires constantly:
      // EditItemModal auto-saves est_shipping_cost on a 500ms keystroke timer
      // with a partial payload, so one character typed into the shipping field
      // silently zeroed three unrelated price columns.
      floor_price:                body.floor_price          !== undefined ? round2Nullable(body.floor_price)          : round2Nullable(item.floor_price),
      buy_it_now_price:           body.buy_it_now_price     !== undefined ? round2Nullable(body.buy_it_now_price)     : round2Nullable(item.buy_it_now_price),
      buyer_shipping_cost:        body.buyer_shipping_cost  !== undefined ? round2Nullable(body.buyer_shipping_cost)  : round2Nullable(item.buyer_shipping_cost),
      // Migration 0014: Product-specific item details, condition, auth tier & prep fields
      item_subtype:               body.item_subtype         !== undefined ? (body.item_subtype ? String(body.item_subtype).trim() : null) : item.item_subtype,
      item_condition:             (body.item_condition !== undefined || body.condition !== undefined)
        ? ((body.item_condition ?? body.condition) ? String(body.item_condition ?? body.condition).trim() : null)
        : item.item_condition,
      condition_notes:            body.condition_notes      !== undefined ? (body.condition_notes ? String(body.condition_notes).trim() : null) : item.condition_notes,
      auth_type:                  body.auth_type            !== undefined ? (body.auth_type ? String(body.auth_type).trim() : null) : item.auth_type,
      prep_status:                body.prep_status          !== undefined ? (body.prep_status ? String(body.prep_status).trim() : 'Ready') : (item.prep_status || 'Ready'),
      framing_status:             body.framing_status       !== undefined ? (body.framing_status ? String(body.framing_status).trim() : null) : item.framing_status,
      source_vendor:              body.source_vendor        !== undefined ? (body.source_vendor ? String(body.source_vendor).trim() : null) : item.source_vendor,
      storage_location:           body.storage_location     !== undefined ? (body.storage_location ? String(body.storage_location).trim() : null) : item.storage_location,
      item_type:                  nextItemType,
      addon_cost:                 nextAddonCost,
      bundle_parent_id:           item.bundle_parent_id ?? null
    };

    if (body.bundle_parent_id !== undefined) {
      const targetParentId = body.bundle_parent_id ? String(body.bundle_parent_id).trim() : null;
      if (targetParentId === id) {
        return err('An item cannot be bundled with itself.', 400);
      }
      if (targetParentId) {
        const parentRow = await env.DB.prepare(
          'SELECT id, status, bundle_parent_id FROM auction_items WHERE id = ? AND user_id = ?'
        ).bind(targetParentId, payload.userId).first();
        if (!parentRow) {
          return err('Target lead listing not found.', 404);
        }
        if (parentRow.status === 'Sold' || updated.status === 'Sold') {
          return err('Cannot bundle Sold items.', 400);
        }
        if (parentRow.bundle_parent_id) {
          return err('Target item is already bundled under another lead listing.', 400);
        }
        const ownChild = await env.DB.prepare(
          'SELECT id FROM auction_items WHERE bundle_parent_id = ? AND user_id = ? LIMIT 1'
        ).bind(id, payload.userId).first().catch(() => null);
        if (ownChild) {
          return err('Split existing bundled items before tying this item to another listing.', 400);
        }
        updated.bundle_parent_id = parentRow.id;
        if (body.status === undefined) {
          updated.status = parentRow.status === 'Listed' ? 'Listed' : 'Available';
        }
      } else {
        updated.bundle_parent_id = null;
        if (item.bundle_parent_id && body.status === undefined && item.status !== 'Sold') {
          updated.status = 'Available';
        }
      }
    }

    // Phase 2: keep item_type in sync when the category changes without an explicit item_type
    if (body.item_type === undefined && (!updated.item_type || (body.category !== undefined && body.category !== item.category))) {
      updated.item_type = resolveItemType(updated.category, updated.item_name, Boolean(item.is_vinescout));
    }

    // Tied bundle children share the lead's eBay listing implicitly: never store a duplicate id
    if (updated.ebay_listing_id && updated.ebay_listing_id !== item.ebay_listing_id) {
      const leadId = updated.bundle_parent_id || null;
      const tiedChildren = await env.DB.prepare(
        'SELECT 1 AS x FROM auction_items WHERE bundle_parent_id = ? AND user_id = ? LIMIT 1'
      ).bind(id, payload.userId).first();
      const sharedRow = await env.DB.prepare(
        `SELECT id FROM auction_items WHERE ebay_listing_id = ? AND user_id = ? AND id != ?
           AND (id = ? OR bundle_parent_id = ?) LIMIT 1`
      ).bind(updated.ebay_listing_id, payload.userId, id, leadId || '', tiedChildren ? id : '').first();
      if (sharedRow && (leadId || tiedChildren)) {
        updated.ebay_listing_id = item.ebay_listing_id || null;
      }
    }

    // Guard against unique constraint collision on ebay_listing_id
    if (updated.ebay_listing_id && updated.ebay_listing_id !== item.ebay_listing_id) {
      const existingListing = await env.DB.prepare(
        'SELECT id, sku, item_name, status, user_id FROM auction_items WHERE ebay_listing_id = ? AND id != ? LIMIT 1'
      ).bind(updated.ebay_listing_id, id).first();
      if (existingListing) {
        if (existingListing.user_id === payload.userId) {
          return err(
            `eBay listing #${updated.ebay_listing_id} is already linked to item "${existingListing.item_name}" (${existingListing.sku || existingListing.id}, status: ${existingListing.status}). Please unlink it first.`,
            400
          );
        }
        return err(`eBay listing #${updated.ebay_listing_id} is already linked to another item.`, 400);
      }
    }

    // Guard against unique constraint collision on sku
    if (updated.sku && updated.sku !== item.sku) {
      const existingSku = await env.DB.prepare(
        'SELECT id, sku, item_name, user_id FROM auction_items WHERE sku = ? AND id != ? LIMIT 1'
      ).bind(updated.sku, id).first();
      if (existingSku) {
        if (existingSku.user_id === payload.userId) {
          return err(`SKU "${updated.sku}" is already assigned to item "${existingSku.item_name}".`, 400);
        }
        return err(`SKU "${updated.sku}" is already in use.`, 400);
      }
    }

    // If platform changed, auto-lookup fees from auction_platforms
    if (body.platform && body.platform !== item.platform && !body.platform_fee_pct) {
      const plat = await env.DB.prepare(
        'SELECT fee_pct, flat_fee FROM auction_platforms WHERE user_id = ? AND name = ?'
      ).bind(payload.userId, body.platform).first();
      if (plat) {
        updated.platform_fee_pct  = plat.fee_pct;
        updated.platform_flat_fee = plat.flat_fee;
      }
    }

    // Ensure boost_pct mirrors ebay_promoted_rate if set
    if (updated.ebay_promoted_rate != null && updated.ebay_promoted_rate > 0) {
      updated.boost_pct = updated.ebay_promoted_rate / 100;
    } else if (body.ebay_promoted_rate === 0 || body.ebay_promoted_rate === '0') {
      updated.boost_pct = 0;
    }

    // Defect 1: Canonical Vine landing cost sync when tax_cost / is_vinescout / addon_cost changes
    let vineCostApplied = false;
    const taxCostTouched = body.tax_cost !== undefined || bodyAttrObj.tax_cost !== undefined;
    const vineTouched = body.is_vinescout !== undefined || bodyAttrObj.is_vinescout !== undefined || body.addon_cost !== undefined;
    if (taxCostTouched || vineTouched) {
      const mergedVineAttrs = { ...existingAttrsEarly, ...bodyAttrObj };
      if (body.is_vinescout !== undefined) {
        mergedVineAttrs.is_vinescout = Boolean(body.is_vinescout);
        if (body.is_vinescout) mergedVineAttrs.source = 'amazon_vinescout';
        else {
          if (mergedVineAttrs.source === 'amazon_vinescout') delete mergedVineAttrs.source;
          if (mergedVineAttrs.vine_program !== undefined) delete mergedVineAttrs.vine_program;
        }
      }
      if (body.tax_cost !== undefined) {
        mergedVineAttrs.tax_cost = body.tax_cost !== '' && body.tax_cost != null ? parseFloat(body.tax_cost) : null;
      }
      const nextIsVineFlag = (mergedVineAttrs.is_vinescout === true || (mergedVineAttrs.is_vinescout !== false && (mergedVineAttrs.source === 'amazon_vinescout' || mergedVineAttrs.vine_program === true))) ? 1 : 0;
      const vineCost = resolveVineLandingCost(
        {
          ...item,
          ...updated,
          is_vinescout: nextIsVineFlag,
          tax_cost: mergedVineAttrs.tax_cost,
          addon_cost: nextAddonCost,
          attributes: mergedVineAttrs
        },
        { attrs: mergedVineAttrs, taxCost: mergedVineAttrs.tax_cost, addonCost: nextAddonCost }
      );
      const explicitTrueCostWithoutTaxChange = !taxCostTouched && body.true_total_cost !== undefined && body.true_total_cost !== null && body.true_total_cost !== '';
      if (vineCost && !explicitTrueCostWithoutTaxChange) {
        updated.unit_price = vineCost.unitPrice;
        updated.true_total_cost = vineCost.trueTotalCost;
        updated.prorated_tax = 0;
        vineCostApplied = true;
      }
    }

    // Recompute pricing floors whenever fee, shipping, or cost changes
    const pricing = computePricingFloors({
      true_total_cost:   updated.true_total_cost != null ? updated.true_total_cost : item.true_total_cost,
      est_shipping_cost: updated.est_shipping_cost,
      platform_flat_fee: updated.platform_flat_fee,
      platform_fee_pct:  updated.platform_fee_pct,
      boost_pct:         updated.boost_pct,
      target_margin_pct: updated.target_margin_pct
    });

    // T-10 item 6: when fees consume >=100% of revenue there is no break-even
    // price. Persisting 0 would read as "free", so the request is rejected and
    // the reason is returned instead.
    if (pricing.pricing_error) {
      return err(pricing.pricing_error, 400);
    }

    // Auto-populate date_listed if status changed to Listed and not already set
    if (updated.status === 'Listed' && !updated.date_listed) {
      updated.date_listed = new Date().toISOString().split('T')[0];
    }
    // Auto-populate date_sold if status changed to Sold and not already set
    if (updated.status === 'Sold' && !updated.date_sold) {
      updated.date_sold = new Date().toISOString().split('T')[0];
    }
    // T-11: leaving Sold clears the sale date. date_sold used to survive a revert,
    // so an Available item kept a stale sold date - and because the Sold branch
    // above only auto-stamps when date_sold is empty, the NEXT sale inherited the
    // old date and skewed days_to_sell and every average built on it.
    if (item.status === 'Sold' && updated.status !== 'Sold') {
      if (body.date_sold === undefined) updated.date_sold = null;
      if (body.actual_sell_price === undefined) updated.actual_sell_price = null;
    }

    // Compute days on market if status changed to Sold. T-11 item 8: daysBetween
    // returns null for an invalid ordering (sale date before listing date), and
    // that null is persisted. AVG(days_to_sell) ignores NULLs, so a bad date
    // no longer contributes a phantom zero to the average.
    let days_on_market = item.days_on_market;
    if (updated.status === 'Sold') {
      const from = updated.date_listed || item.date_listed || item.date_acquired;
      const to = updated.date_sold || new Date().toISOString().split('T')[0];
      days_on_market = daysBetween(from, to);
    } else if (updated.status === 'Listed') {
      days_on_market = computeDaysOnMarket({ ...item, ...updated });
    } else if (item.status === 'Sold') {
      // Reverted out of Sold: days on market has no meaning without a sale.
      days_on_market = null;
    }

    // Determine actual_sell_price if marking as Sold and no actual_sell_price provided
    if (updated.status === 'Sold' && (updated.actual_sell_price == null || updated.actual_sell_price === 0)) {
      updated.actual_sell_price = item.actual_sell_price || item.current_list_price || item.suggested_list_price || pricing.suggested_list_price || updated.true_total_cost || 0;
    }

    // Extract & merge attributes JSON for VineScout / Amazon Vine integration
    let existingAttrs = {};
    if (item.attributes) {
      try {
        existingAttrs = typeof item.attributes === 'string' ? JSON.parse(item.attributes) : (item.attributes || {});
      } catch (_) {}
    }

    let nextAttrs = { ...existingAttrs };
    if (body.source !== undefined) {
      nextAttrs.source = body.source ? String(body.source).trim() : null;
      if (nextAttrs.source === 'amazon_vinescout') {
        nextAttrs.is_vinescout = true;
      } else if (body.source_vendor === undefined && nextAttrs.source && !updated.source_vendor) {
        updated.source_vendor = nextAttrs.source;
      }
    }
    if (body.asin !== undefined) {
      nextAttrs.asin = body.asin ? String(body.asin).trim().toUpperCase() : null;
    }
    if (body.order_id !== undefined) {
      nextAttrs.order_id = body.order_id ? String(body.order_id).trim() : null;
    }
    if (body.is_vinescout !== undefined) {
      nextAttrs.is_vinescout = Boolean(body.is_vinescout);
      if (body.is_vinescout) {
        nextAttrs.source = 'amazon_vinescout';
      } else {
        if (nextAttrs.source === 'amazon_vinescout') delete nextAttrs.source;
        if (nextAttrs.vine_program !== undefined) delete nextAttrs.vine_program;
      }
    }
    if (body.etv !== undefined) {
      nextAttrs.etv = body.etv !== '' && body.etv != null ? parseFloat(body.etv) : null;
    }
    if (body.tax_cost !== undefined) {
      nextAttrs.tax_cost = body.tax_cost !== '' && body.tax_cost != null ? parseFloat(body.tax_cost) : null;
    }
    if (body.cert_verified !== undefined) {
      nextAttrs.cert_verified = Boolean(body.cert_verified);
      if (body.cert_verified && !nextAttrs.cert_verified_at) {
        nextAttrs.cert_verified_at = new Date().toISOString();
      } else if (!body.cert_verified) {
        nextAttrs.cert_verified_at = null;
      }
    }
    if (body.brand !== undefined) {
      nextAttrs.brand = body.brand ? String(body.brand).trim() : null;
    }
    if (body.team_or_band !== undefined) {
      nextAttrs.team_or_band = body.team_or_band ? String(body.team_or_band).trim() : null;
    }
    if (body.inscription !== undefined) {
      nextAttrs.inscription = body.inscription ? String(body.inscription).trim() : null;
    }
    if (body.size !== undefined) {
      nextAttrs.size = body.size ? String(body.size).trim() : null;
    }
    if (body.is_wearable !== undefined) {
      nextAttrs.is_wearable = Boolean(body.is_wearable);
    }
    if (body.is_custom_jersey !== undefined) {
      nextAttrs.is_custom_jersey = Boolean(body.is_custom_jersey);
    }
    if (body.is_pickguard_guitar !== undefined) {
      nextAttrs.is_pickguard_guitar = Boolean(body.is_pickguard_guitar);
    }
    if (body.target_net !== undefined) {
      nextAttrs.target_net = (body.target_net !== '' && body.target_net != null) ? Number(body.target_net) : null;
    }
    if (body.condition_header !== undefined) {
      nextAttrs.condition_header = body.condition_header ? String(body.condition_header).trim() : null;
    }
    if (body.condition_subheader !== undefined) {
      nextAttrs.condition_subheader = body.condition_subheader ? String(body.condition_subheader).trim() : null;
    }
    if (body.features !== undefined) {
      nextAttrs.features = body.features ? (typeof body.features === 'string' ? body.features.trim() : body.features) : null;
    }
    if (body.specs !== undefined) {
      nextAttrs.specs = body.specs ? (typeof body.specs === 'string' ? body.specs.trim() : body.specs) : null;
    }
    if (body.compatibility !== undefined) {
      nextAttrs.compatibility = body.compatibility ? String(body.compatibility).trim() : null;
    }
    if (body.included_in_sale !== undefined) {
      nextAttrs.included_in_sale = body.included_in_sale ? String(body.included_in_sale).trim() : null;
    }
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
    }
    if (body.ebay_aspects_required !== undefined) {
      if (body.ebay_aspects_required === null) {
        nextAttrs.ebay_aspects_required = null;
      } else if (Array.isArray(body.ebay_aspects_required)) {
        nextAttrs.ebay_aspects_required = body.ebay_aspects_required
          .map(v => String(v ?? '').trim())
          .filter(Boolean);
      } else {
        return err('ebay_aspects_required must be an array of strings or null', 400);
      }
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
        nextAttrs.condition_descriptor_required_ids = body.condition_descriptor_required_ids
          .map(v => String(v ?? '').trim())
          .filter(Boolean);
      } else {
        return err('condition_descriptor_required_ids must be an array of strings or null', 400);
      }
    }
    if (body.ai_middle_section !== undefined) {
      nextAttrs.ai_middle_section = body.ai_middle_section ? String(body.ai_middle_section).trim() : null;
    }
    if (body.model !== undefined) {
      nextAttrs.model = body.model ? String(body.model).trim() : null;
    }
    // Product-specific memorabilia & prep attribute shortcuts
    const textAttrShortcuts = [
      'color', 'ink_color', 'signed_surface', 'signature_location', 'dimensions', 'frame_dimensions',
      'source_lot_ref', 'jersey_style', 'colorway', 'jersey_number', 'equipment_model',
      'guitar_type', 'instrument_finish', 'media_format', 'album_title', 'photo_finish',
      'card_year', 'card_set', 'card_number', 'parallel_serial', 'card_grade', 'auto_grade'
    ];
    for (const attrKey of textAttrShortcuts) {
      if (body[attrKey] !== undefined) {
        nextAttrs[attrKey] = body[attrKey] ? String(body[attrKey]).trim() : null;
      }
    }
    if (body.case_included !== undefined) {
      nextAttrs.case_included = Boolean(body.case_included);
    }
    if (body.media_included !== undefined) {
      nextAttrs.media_included = Boolean(body.media_included);
    }
    if (body.attributes !== undefined) {
      if (!body.attributes || typeof body.attributes !== 'object' || Array.isArray(body.attributes)) {
        return err('Invalid attributes object', 400);
      }
      const disallowedKeys = Object.keys(body.attributes).filter(
        key => !CLIENT_SETTABLE_ATTR_KEYS.includes(key)
      );
      if (disallowedKeys.length > 0) {
        return err(`Disallowed attribute key(s): ${disallowedKeys.join(', ')}`, 400);
      }
      for (const [key, val] of Object.entries(body.attributes)) {
        if (key === 'asin') {
          nextAttrs.asin = val ? String(val).trim().toUpperCase() : null;
        } else if (key === 'order_id') {
          nextAttrs.order_id = val ? String(val).trim() : null;
        } else if (key === 'is_vinescout') {
          nextAttrs.is_vinescout = Boolean(val);
          if (nextAttrs.is_vinescout) {
            nextAttrs.source = 'amazon_vinescout';
          } else {
            if (nextAttrs.source === 'amazon_vinescout') delete nextAttrs.source;
            if (nextAttrs.vine_program !== undefined) delete nextAttrs.vine_program;
          }
        } else if (key === 'etv') {
          nextAttrs.etv = validateNonNegativeMoney(val, 'etv');
        } else if (key === 'tax_cost') {
          nextAttrs.tax_cost = validateNonNegativeMoney(val, 'tax_cost');
        } else if (key === 'cert_verified') {
          nextAttrs.cert_verified = Boolean(val);
          if (nextAttrs.cert_verified && !nextAttrs.cert_verified_at) {
            nextAttrs.cert_verified_at = new Date().toISOString();
          } else if (!nextAttrs.cert_verified) {
            nextAttrs.cert_verified_at = null;
          }
        } else if (key === 'cert_verified_at') {
          nextAttrs.cert_verified_at = val ? String(val) : null;
        } else if (key === 'ebay_aspects') {
          if (val === null || val === '') {
            nextAttrs.ebay_aspects = null;
          } else if (typeof val === 'object' && !Array.isArray(val)) {
            nextAttrs.ebay_aspects = val;
          } else {
            return err('ebay_aspects must be a JSON object or null', 400);
          }
        } else if (key === 'ebay_aspects_required') {
          if (val === null) {
            nextAttrs.ebay_aspects_required = null;
          } else if (Array.isArray(val)) {
            nextAttrs.ebay_aspects_required = val.map(v => String(v ?? '').trim()).filter(Boolean);
          } else {
            return err('ebay_aspects_required must be an array of strings or null', 400);
          }
        } else {
          nextAttrs[key] = val;
        }
      }
    }

    // AI-008 Issue 15: treat case-only ink_color changes as a no-op preserving stored casing
    const existingInkColor = existingAttrsEarly.ink_color ?? item.ink_color ?? null;
    if (isInkChangeCaseOnly(existingInkColor, nextAttrs.ink_color)) {
      nextAttrs.ink_color = existingInkColor;
    }

    // Phase 2 attributes: apply sanitized values (empty input clears the key)
    for (const key of Object.keys(phase2Input)) {
      nextAttrs[key] = phase2Result.attributes[key] ?? null;
    }

    // Persist top-level image_url and image_urls cleanly inside both auction_items and attributesJson
    if (body.image_url !== undefined) {
      const cleanImg = body.image_url ? String(body.image_url).trim() : null;
      nextAttrs.image_url = (cleanImg && /^https?:\/\//i.test(cleanImg)) ? cleanImg : null;
    }
    if (Array.isArray(body.image_urls)) {
      nextAttrs.image_urls = Array.from(new Set(
        body.image_urls
          .map(u => String(u || '').trim())
          .filter(u => /^https?:\/\//i.test(u))
      )).slice(0, 24);
      if (!nextAttrs.image_url && nextAttrs.image_urls.length > 0) {
        nextAttrs.image_url = nextAttrs.image_urls[0];
      }
    }

    // AI-008 Issues 2, 3, 4: server-side Fill Blank, AI auth immutability, and cert_verified guards
    const aiApplyMode = typeof body.ai_apply_mode === 'string' ? body.ai_apply_mode.trim().toLowerCase() : '';
    if (aiApplyMode === 'fill_blank' || aiApplyMode === 'ai_optimize') {
      for (const authKey of AUTH_IMMUTABLE_FIELDS) {
        if (body[authKey] === undefined) continue;
        const curAuthVal = String(item[authKey] ?? existingAttrsEarly[authKey] ?? '').trim();
        const nextAuthVal = String(body[authKey] ?? '').trim();
        if (curAuthVal && nextAuthVal.toLowerCase() !== curAuthVal.toLowerCase()) {
          return ok({
            success: false,
            code: 'AUTH_IMMUTABLE_BY_AI',
            field: authKey,
            error: `AI cannot modify existing ${authKey} ("${curAuthVal}"). Edit manually in Item Details if needed.`
          }, 409);
        }
      }
      // AI-008 Issue 10: signed medium/location fields are locked against AI drift
      for (const medKey of SIGNED_MEDIUM_LOCKED_FIELDS) {
        const bodyHasKey = body[medKey] !== undefined || (body.attributes && typeof body.attributes === 'object' && body.attributes[medKey] !== undefined);
        if (!bodyHasKey) continue;
        const curMedVal = String(item[medKey] ?? existingAttrsEarly[medKey] ?? '').trim();
        const rawNext = body[medKey] !== undefined ? body[medKey] : body.attributes[medKey];
        const nextMedVal = String(rawNext ?? '').trim();
        if (curMedVal && nextMedVal && nextMedVal.toLowerCase() !== curMedVal.toLowerCase()) {
          return ok({
            success: false,
            code: 'SIGNED_MEDIUM_LOCKED',
            field: medKey,
            error: `AI cannot modify existing ${medKey} ("${curMedVal}"). Edit manually in Item Details if needed.`
          }, 409);
        }
      }
    }
    if (aiApplyMode === 'fill_blank') {
      const nonBlankFields = [];
      const checkFillBlankKeys = [
        'item_name', 'category', 'sport_genre', 'athlete_person', 'authenticator',
        'cert_number', 'auth_type', 'item_subtype', 'item_condition', 'condition_notes',
        'team_or_band', 'inscription', 'size', 'color', 'brand', 'model', 'dimensions'
      ];
      for (const key of checkFillBlankKeys) {
        if (body[key] === undefined) continue;
        const curVal = String(item[key] ?? existingAttrsEarly[key] ?? '').trim();
        const nextVal = String(body[key] ?? '').trim();
        if (curVal && nextVal && nextVal.toLowerCase() !== curVal.toLowerCase()) {
          nonBlankFields.push(key);
        }
      }
      if (nonBlankFields.length > 0) {
        return ok({
          success: false,
          code: 'FILL_BLANK_NON_BLANK_TARGET',
          non_blank_fields: nonBlankFields,
          error: `Fill Blank rejected: target field(s) already populated (${nonBlankFields.join(', ')}).`
        }, 409);
      }
    }
    // AI-008 Issue 15: lock non-blank ink_color / ink_brand during AI-mode writes
    if (aiApplyMode === 'fill_blank' || aiApplyMode === 'ai_optimize') {
      const inkLocked = [];
      for (const field of INK_LOCKED_FIELDS) {
        if (body[field] === undefined && !(body.attributes && body.attributes[field] !== undefined)) continue;
        const curVal = String(item[field] ?? existingAttrsEarly[field] ?? '').trim();
        const nextVal = String(body[field] ?? body.attributes?.[field] ?? '').trim();
        if (curVal && nextVal.toLowerCase() !== curVal.toLowerCase()) {
          inkLocked.push(field);
        }
      }
      if (inkLocked.length > 0) {
        return ok({
          success: false,
          code: 'INK_FIELD_LOCKED',
          locked_fields: inkLocked,
          error: `Ink field(s) locked against AI overwrite (${inkLocked.join(', ')}).`
        }, 409);
      }
      // AI-008 Issue 14: coerce vague/unmeasured dimensions to blank during AI-mode writes
      if (body.dimensions !== undefined && isVagueDimensionValue(body.dimensions)) {
        nextAttrs.dimensions = '';
        nextAttrs.dimensions_unmeasured = true;
      }
    }
    if (body.cert_verified === true && isPlaceholderCertValue(updated.cert_number || '')) {
      return ok({
        success: false,
        code: 'CERT_VERIFIED_REQUIRES_CERT_NUMBER',
        error: 'Cannot mark cert_verified = true when cert_number is empty or a placeholder.'
      }, 400);
    }

    // AI-008 Issue 7 & 9: persist ebay_aspects_cleared tombstone and enforce write-time aspect semantics
    if (body.ebay_aspects_cleared !== undefined) {
      if (body.ebay_aspects_cleared === null) {
        nextAttrs.ebay_aspects_cleared = null;
      } else if (Array.isArray(body.ebay_aspects_cleared)) {
        nextAttrs.ebay_aspects_cleared = Array.from(new Set(body.ebay_aspects_cleared.map(v => String(v ?? '').trim()).filter(Boolean)));
      }
    }
    if (nextAttrs.ebay_aspects && typeof nextAttrs.ebay_aspects === 'object' && !Array.isArray(nextAttrs.ebay_aspects)) {
      const deduped = dedupeAspectMapKeys(nextAttrs.ebay_aspects, { preserveArrayShape: true });
      nextAttrs.ebay_aspects = Object.keys(deduped).length > 0 ? deduped : null;
    }
    const aspectsUpdated = body.ebay_aspects !== undefined || (body.attributes && typeof body.attributes === 'object' && body.attributes.ebay_aspects !== undefined);
    if (aspectsUpdated && nextAttrs.ebay_aspects && typeof nextAttrs.ebay_aspects === 'object' && !Array.isArray(nextAttrs.ebay_aspects)) {
      const semCheck = enforceWriteTimeAspectSemantics({
        item: updated,
        attrs: nextAttrs,
        aspects: nextAttrs.ebay_aspects,
        brandRequired: isBrandRequiredByCategory(updated, nextAttrs)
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

    // AI-004 / AI-008: block saving free-text specs that have duplicate keys or conflict with canonical fields
    if (body.specs !== undefined || (body.attributes && typeof body.attributes === 'object' && body.attributes.specs !== undefined)) {
      const specsVal = nextAttrs.specs;
      if (specsVal) {
        const specsCheck = validateSpecsAgainstCanonical(specsVal, {
          cert_number: updated.cert_number || '',
          team_or_band: nextAttrs.team_or_band || updated.team_or_band || '',
          athlete_person: updated.athlete_person || '',
          brand: cleanBrandValue(nextAttrs.brand || updated.brand || ''),
          item_condition: updated.item_condition || ''
        });
        if (!specsCheck.ok) {
          const hasDup = Array.isArray(specsCheck.duplicates) && specsCheck.duplicates.length > 0;
          return err(
            `Specs conflict with canonical record fields: ${specsCheck.conflicts.map(c => c.message).join(' ')}`,
            400,
            {
              code: hasDup ? 'SPECS_DUPLICATE_KEY' : 'SPECS_CANONICAL_CONFLICT',
              conflicts: specsCheck.conflicts,
              duplicates: specsCheck.duplicates || []
            }
          );
        }
      }
    }

    // Status transition safeguard preview: dry_run shows exact changes + sale record side effect
    const wasSoldPreview = item.status === 'Sold';
    const isSoldPreview = updated.status === 'Sold';
    const existingSaleForPreview = (wasSoldPreview || isSoldPreview)
      ? await env.DB.prepare('SELECT id, sale_date, gross_sale_price, platform, ebay_order_id FROM auction_sales WHERE item_id = ? AND user_id = ? LIMIT 1').bind(id, payload.userId).first().catch(() => null)
      : null;

    let saleEffect = null;
    if (!wasSoldPreview && isSoldPreview && !existingSaleForPreview) {
      saleEffect = {
        action: 'create_sale',
        reversible: false,
        requires_real_sale_data: true,
        message: 'Setting status to Sold will create an auction_sales record. Confirm real sale price, date, and order ID before saving.',
        proposed_sale: {
          sale_date: updated.date_sold || null,
          gross_sale_price: updated.actual_sell_price ?? null,
          platform: updated.platform || item.platform || 'eBay'
        }
      };
    } else if (wasSoldPreview && !isSoldPreview && existingSaleForPreview) {
      saleEffect = {
        action: 'delete_sale',
        reversible: false,
        sale_id: existingSaleForPreview.id,
        message: `Leaving Sold will permanently delete sale ${existingSaleForPreview.id} ($${Number(existingSaleForPreview.gross_sale_price || 0).toFixed(2)} on ${existingSaleForPreview.sale_date}).`,
        existing_sale: existingSaleForPreview
      };
    }

    const auditedFields = [
      'item_name', 'category', 'sport_genre', 'athlete_person', 'authenticator', 'cert_number',
      'unit_price', 'true_total_cost', 'status', 'platform', 'platform_fee_pct', 'platform_flat_fee',
      'est_shipping_cost', 'boost_pct', 'target_margin_pct', 'current_list_price', 'actual_sell_price',
      'date_acquired', 'date_listed', 'date_sold', 'notes', 'best_listing_window',
      'ebay_listing_id', 'cert_verification_url', 'ebay_promoted_rate', 'sku', 'listing_format',
      'listing_status', 'quantity', 'purchase_date', 'floor_price', 'buy_it_now_price',
      'buyer_shipping_cost', 'item_subtype', 'item_condition', 'condition_notes', 'auth_type',
      'prep_status', 'framing_status', 'source_vendor', 'storage_location', 'item_type',
      'addon_cost', 'bundle_parent_id'
    ];
    // Include all CLIENT_SETTABLE_ATTR_KEYS (ebay_title, ebay_description, ebay_aspects, weight_oz, pkg_*, etc.)
    // without duplicating top-level columns already covered in auditedFields.
    const topLevelAuditedSet = new Set(auditedFields);
    const attrAuditKeys = Array.from(new Set([...CLIENT_SETTABLE_ATTR_KEYS, 'source', 'image_url', 'image_urls']))
      .filter(k => !topLevelAuditedSet.has(k));
    const allAuditedFields = [...auditedFields, ...attrAuditKeys];

    let beforeAttrsForAudit = {};
    if (item.attributes) {
      try {
        const parsed = typeof item.attributes === 'string' ? JSON.parse(item.attributes) : item.attributes;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) beforeAttrsForAudit = parsed;
      } catch (_) {}
    }
    const beforeAuditObj = { ...item };
    const afterAuditObj = { ...updated };
    for (const attrKey of attrAuditKeys) {
      // Mirror canonical top-level columns where stored on the row if attribute is unset
      if (attrKey === 'cert_verified') {
        beforeAuditObj[attrKey] = Boolean(item.cert_verified || beforeAttrsForAudit.cert_verified);
        afterAuditObj[attrKey] = Boolean(nextAttrs.cert_verified);
      } else if (attrKey === 'is_vinescout') {
        beforeAuditObj[attrKey] = Boolean(item.is_vinescout || beforeAttrsForAudit.is_vinescout);
        afterAuditObj[attrKey] = Boolean(nextAttrs.is_vinescout);
      } else if (attrKey === 'asin' || attrKey === 'order_id' || attrKey === 'image_url' || attrKey === 'etv' || attrKey === 'tax_cost' || attrKey === 'cert_verified_at') {
        beforeAuditObj[attrKey] = beforeAttrsForAudit[attrKey] ?? item[attrKey] ?? null;
        afterAuditObj[attrKey] = nextAttrs[attrKey] ?? null;
      } else {
        beforeAuditObj[attrKey] = beforeAttrsForAudit[attrKey] ?? null;
        afterAuditObj[attrKey] = nextAttrs[attrKey] ?? null;
      }
    }
    const diffChanges = diffSnapshotsForAudit(beforeAuditObj, afterAuditObj, allAuditedFields);

    if (body.dry_run === true) {
      return ok({
        success: true,
        dry_run: true,
        operation: SYNC_OPERATIONS.LOCAL_EDIT,
        direction: 'local_only',
        item_id: id,
        changed: diffChanges.map(c => c.field),
        fields: buildLocalDiff(beforeAuditObj, afterAuditObj, allAuditedFields, 'local_only'),
        sale_effect: saleEffect,
        no_changes: diffChanges.length === 0 && !saleEffect
      });
    }

    const actor = resolveActor(request);
    const primaryImg = nextAttrs.image_url || nextAttrs.ebay_image_url || null;
    const attributesJson = JSON.stringify(nextAttrs);

    try {
      await env.DB.prepare(`
        UPDATE auction_items SET
          item_name = ?, category = ?, sport_genre = ?, athlete_person = ?,
          authenticator = ?, cert_number = ?,
          unit_price = ?, true_total_cost = ?, prorated_tax = ?,
          status = ?, platform = ?, platform_fee_pct = ?, platform_flat_fee = ?,
          est_shipping_cost = ?, boost_pct = ?, target_margin_pct = ?,
          min_sell_price = ?, suggested_list_price = ?,
          current_list_price = ?, actual_sell_price = ?,
          date_acquired = ?, date_listed = ?, date_sold = ?, days_on_market = ?,
          notes = ?, best_listing_window = ?,
          ebay_listing_id = ?, cert_verification_url = ?,
          other_platform_listing_ids = ?, ebay_promoted_rate = ?,
          sku = ?, listing_format = ?, listing_status = ?,
          quantity = ?, purchase_date = ?, floor_price = ?, buy_it_now_price = ?,
          buyer_shipping_cost = ?, attributes = ?,
          asin = ?, order_id = ?, image_url = ?, is_vinescout = ?, etv = ?, tax_cost = ?,
          cert_verified = ?, cert_verified_at = ?,
          item_subtype = ?, item_condition = ?, condition_notes = ?, auth_type = ?,
          prep_status = ?, framing_status = ?, source_vendor = ?, storage_location = ?,
          item_type = ?, addon_cost = ?, bundle_parent_id = ?,
          reprice_locked = COALESCE(?, reprice_locked),
          updated_at = datetime('now')
        WHERE id = ? AND user_id = ?
      `).bind(
        updated.item_name, updated.category, updated.sport_genre, updated.athlete_person,
        updated.authenticator, updated.cert_number,
        updated.unit_price, updated.true_total_cost, vineCostApplied ? 0 : (item.prorated_tax ?? 0),
        updated.status, updated.platform, updated.platform_fee_pct, updated.platform_flat_fee,
        updated.est_shipping_cost, updated.boost_pct, updated.target_margin_pct,
        pricing.min_sell_price, pricing.suggested_list_price,
        updated.current_list_price, updated.actual_sell_price,
        updated.date_acquired, updated.date_listed, updated.date_sold, days_on_market,
        updated.notes, updated.best_listing_window,
        updated.ebay_listing_id, updated.cert_verification_url,
        updated.other_platform_listing_ids, updated.ebay_promoted_rate,
        updated.sku, updated.listing_format, updated.listing_status,
        updated.quantity, updated.purchase_date, updated.floor_price, updated.buy_it_now_price,
        updated.buyer_shipping_cost, attributesJson,
        nextAttrs.asin || null,
        nextAttrs.order_id || null,
        nextAttrs.image_url || nextAttrs.ebay_image_url || null,
        (nextAttrs.is_vinescout === true || (nextAttrs.is_vinescout !== false && (nextAttrs.source === 'amazon_vinescout' || nextAttrs.vine_program === true))) ? 1 : 0,
        nextAttrs.etv != null ? Number(nextAttrs.etv) : null,
        nextAttrs.tax_cost != null ? Number(nextAttrs.tax_cost) : null,
        nextAttrs.cert_verified ? 1 : 0,
        nextAttrs.cert_verified ? (nextAttrs.cert_verified_at || item.cert_verified_at || new Date().toISOString()) : null,
        updated.item_subtype,
        updated.item_condition,
        updated.condition_notes,
        updated.auth_type,
        updated.prep_status,
        updated.framing_status,
        updated.source_vendor,
        updated.storage_location,
        updated.item_type,
        updated.addon_cost,
        updated.bundle_parent_id,
        body.reprice_locked !== undefined ? (body.reprice_locked ? 1 : 0) : null,
        id, payload.userId
      ).run();

      if (primaryImg) {
        await env.DB.prepare(
          `INSERT INTO auction_item_images (item_id, user_id, sort_order, image_url, is_primary)
           VALUES (?, ?, 0, ?, 1)
           ON CONFLICT(item_id, sort_order) DO UPDATE SET image_url = excluded.image_url, is_primary = 1`
        ).bind(id, payload.userId, primaryImg).run().catch(() => {});
      }
      if (Array.isArray(nextAttrs.image_urls)) {
        await env.DB.prepare(
          'DELETE FROM auction_item_images WHERE item_id = ? AND user_id = ? AND sort_order > 0'
        ).bind(id, payload.userId).run().catch(() => {});
        const galleryExtras = nextAttrs.image_urls.filter(u => u !== primaryImg).slice(0, 23);
        for (let idx = 0; idx < galleryExtras.length; idx++) {
          await env.DB.prepare(
            `INSERT INTO auction_item_images (item_id, user_id, sort_order, image_url, is_primary)
             VALUES (?, ?, ?, ?, 0)
             ON CONFLICT(item_id, sort_order) DO UPDATE SET image_url = excluded.image_url, is_primary = 0`
          ).bind(id, payload.userId, idx + 1, galleryExtras[idx]).run().catch(() => {});
        }
      }

      if (updated.status !== 'Sold' && updated.status !== item.status) {
        try {
          await env.DB.prepare(
            `UPDATE auction_items SET status = ?, updated_at = datetime('now') WHERE bundle_parent_id = ? AND user_id = ? AND status != 'Sold'`
          ).bind(updated.status, id, payload.userId).run();
        } catch (_) {}
      }
    } catch (updateErr) {
      console.error('[items] Failed to update item record in D1:', updateErr);
      if (updateErr?.message?.includes('UNIQUE constraint failed: auction_items.ebay_listing_id')) {
        return err(`eBay listing #${updated.ebay_listing_id} is already linked to another item.`, 400);
      }
      if (updateErr?.message?.includes('UNIQUE constraint failed: auction_items.sku')) {
        return err(`SKU "${updated.sku}" is already assigned to another item.`, 400);
      }
      return err('Failed to update item: ' + (updateErr?.message || 'Database error'), 500);
    }

    // Auto-sync Sold Tracker (auction_sales table)
    // T-11 item 6 transition guard: the ONLY sanctioned way out of Sold is the
    // delete branch below. markItemSold is the only way into Sold.
    const wasSold = item.status === 'Sold';
    const isSold = updated.status === 'Sold';

    try {
      if (isSold) {
        const existingSale = wasSold
          ? await env.DB.prepare('SELECT * FROM auction_sales WHERE item_id = ? AND user_id = ? LIMIT 1').bind(id, payload.userId).first()
          : null;

        if (existingSale) {
          // Preserve reconciled sale payouts, shipping, fees, and order ID when editing item metadata
          await markItemSold(env, payload.userId, { ...item, ...updated, id }, {
            sale_date: body.date_sold !== undefined ? (updated.date_sold || existingSale.sale_date) : existingSale.sale_date,
            platform: body.platform !== undefined ? (updated.platform || existingSale.platform) : existingSale.platform,
            buyer_handle: existingSale.buyer_handle,
            gross_sale_price: body.actual_sell_price !== undefined ? (Number(updated.actual_sell_price) || 0) : existingSale.gross_sale_price,
            buyer_shipping_paid: existingSale.buyer_shipping_paid,
            actual_shipping_cost: existingSale.actual_shipping_cost,
            platform_fee_pct: existingSale.platform_fee_pct,
            platform_flat_fee: existingSale.platform_flat_fee,
            platform_fees_amt: existingSale.platform_fees_amt,
            payment_processing_amt: existingSale.payment_processing_amt,
            promoted_listing_fee: existingSale.promoted_listing_fee,
            net_proceeds: existingSale.net_proceeds,
            ebay_order_id: existingSale.ebay_order_id,
            fee_reconciled_at: existingSale.fee_reconciled_at,
            true_total_cost: updated.true_total_cost != null ? updated.true_total_cost : (item.true_total_cost || 0),
            days_to_sell: days_on_market ?? existingSale.days_to_sell ?? null
          });
        } else {
          const saleDate = updated.date_sold || new Date().toISOString().split('T')[0];
          const grossPrice = Number(updated.actual_sell_price) || 0;
          const platformName = updated.platform || item.platform || 'eBay';
          const shippingCost = Number(updated.est_shipping_cost ?? item.est_shipping_cost ?? 0);
          const feePct = Number(updated.platform_fee_pct ?? item.platform_fee_pct ?? DEFAULT_PLATFORM_FEE_PCT);
          const flatFee = Number(updated.platform_flat_fee ?? item.platform_flat_fee ?? DEFAULT_PLATFORM_FLAT_FEE);

          await markItemSold(env, payload.userId, { ...item, ...updated, id }, {
            sale_date: saleDate,
            platform: platformName,
            gross_sale_price: grossPrice,
            actual_shipping_cost: shippingCost,
            platform_fee_pct: feePct,
            platform_flat_fee: flatFee,
            // T-11 item 8: null (invalid date ordering) is passed through rather
            // than coerced to 0.
            days_to_sell: days_on_market ?? null
          });
        }
      } else if (wasSold && !isSold) {
        // Reverted away from Sold - remove corresponding sale record to keep Sold Tracker clean
        const deleteReconStmt = env.DB.prepare(
          'DELETE FROM ebay_fee_reconciliations WHERE user_id = ? AND sale_id IN (SELECT id FROM auction_sales WHERE item_id = ? AND user_id = ?)'
        ).bind(payload.userId, id, payload.userId);
        const deleteSaleStmt = env.DB.prepare(
          'DELETE FROM auction_sales WHERE item_id = ? AND user_id = ?'
        ).bind(id, payload.userId);

        if (typeof env.DB.batch === 'function') {
          await env.DB.batch([deleteReconStmt, deleteSaleStmt]);
        } else {
          await deleteReconStmt.run().catch(() => {});
          await deleteSaleStmt.run();
        }
        await env.DB.prepare(
          `UPDATE auction_items SET status = ?, date_sold = NULL, actual_sell_price = NULL, days_on_market = NULL, updated_at = datetime('now') WHERE bundle_parent_id = ? AND user_id = ?`
        ).bind(updated.status === 'Listed' ? 'Listed' : 'Available', id, payload.userId).run().catch(() => {});
      }
    } catch (syncErr) {
      console.error('[items] Failed to synchronize Sold Tracker status, reverting item:', syncErr);
      await env.DB.prepare(`
        UPDATE auction_items SET
          status = ?, actual_sell_price = ?, date_sold = ?, days_on_market = ?, updated_at = datetime('now')
        WHERE id = ? AND user_id = ?
      `).bind(item.status, item.actual_sell_price, item.date_sold, item.days_on_market, id, payload.userId).run().catch(() => {});
      return err('Failed to synchronize sale status. Item state restored.', 500);
    }

    const itemOpId = createOperationId('edit');
    const isSaleTransition = Boolean(saleEffect);
    const auditOp = saleEffect?.action === 'create_sale'
      ? SYNC_OPERATIONS.SALE_CREATE
      : (saleEffect?.action === 'delete_sale' ? SYNC_OPERATIONS.SALE_DELETE : SYNC_OPERATIONS.LOCAL_EDIT);

    if (diffChanges.length > 0 || isSaleTransition) {
      await writeSyncAuditSafe(env, {
        operation_id: itemOpId,
        phase: 'single',
        user_id: payload.userId,
        item,
        actor,
        operation: auditOp,
        direction: 'local_only',
        route: 'PUT /api/items/:id',
        changes: diffChanges,
        result: 'applied',
        reversible: !isSaleTransition,
        irreversible_reason: isSaleTransition
          ? (saleEffect.action === 'create_sale'
            ? 'Sale creation cannot be undone automatically.'
            : `Sale deletion (${saleEffect.sale_id}) cannot be undone automatically.`)
          : null,
        notes: (body.ai_apply_audit && typeof body.ai_apply_audit === 'object')
          ? `AI apply: ${JSON.stringify(body.ai_apply_audit)}`
          : null
      });
    }

    return ok({
      success: true,
      operation_id: (diffChanges.length > 0 || isSaleTransition) ? itemOpId : null,
      sale_effect: saleEffect,
      item: {
        ...nextAttrs,
        ...item,
        ...updated,
        attributes: attributesJson,
        min_sell_price: pricing.min_sell_price,
        suggested_list_price: pricing.suggested_list_price,
        days_on_market
      },
      ...updated,
      ...nextAttrs,
      min_sell_price: pricing.min_sell_price,
      suggested_list_price: pricing.suggested_list_price,
      days_on_market
    });
  });
}

export async function onRequestDelete(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const url = new URL(request.url);
    const id = getItemId(url);
    if (!id) return err('Item ID required', 400);

    const item = await env.DB.prepare(
      'SELECT id, sku, item_name, status, ebay_listing_id, ebay_offer_id, ebay_inventory_sku FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(id, payload.userId).first();
    if (!item) return err('Item not found', 404);

    const body = await request.json().catch(() => ({})) || {};
    const actor = resolveActor(request);
    const idempotencyKey = extractIdempotencyKey(request, body);
    const stateHash = await sha256Hex({ item_id: id, sku: item.sku || null, status: item.status || null });

    if (body.dry_run === true) {
      const previewToken = await createPreviewToken(env, {
        item_id: id,
        user_id: payload.userId,
        actor,
        direction: 'local_only',
        operation: SYNC_OPERATIONS.ITEM_DELETE,
        payload_hash: stateHash,
        selected_fields: ['delete'],
        outpost_hash: stateHash,
        ebay_hash: ''
      });
      return ok({
        success: true,
        dry_run: true,
        item_id: id,
        sku: item.sku || null,
        item_name: item.item_name || null,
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
        operation: SYNC_OPERATIONS.ITEM_DELETE,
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

    // Guard: cannot delete if a sale references this item
    const saleCheck = await env.DB.prepare(
      'SELECT COUNT(*) AS cnt FROM auction_sales WHERE item_id = ? AND user_id = ?'
    ).bind(id, payload.userId).first();
    if (saleCheck && saleCheck.cnt > 0) {
      return err('Cannot delete an item that has recorded sales. Set status to "Returned" instead.', 409);
    }

    const deleteImagesStmt = env.DB.prepare('DELETE FROM auction_item_images WHERE item_id = ? AND user_id = ?').bind(id, payload.userId);
    const deleteSpecsStmt = env.DB.prepare('DELETE FROM auction_item_specs WHERE item_id = ? AND user_id = ?').bind(id, payload.userId);
    const deletePlatformListingsStmt = env.DB.prepare('DELETE FROM auction_item_platform_listings WHERE item_id = ? AND user_id = ?').bind(id, payload.userId);
    const deleteAnalyticsStmt = env.DB.prepare('DELETE FROM auction_item_analytics WHERE item_id = ? AND user_id = ?').bind(id, payload.userId);
    const deleteTrafficStmt = env.DB.prepare('DELETE FROM listing_traffic WHERE item_id = ? AND user_id = ?').bind(id, payload.userId);
    const deleteCompsStmt = env.DB.prepare('DELETE FROM auction_comps WHERE item_id = ? AND user_id = ?').bind(id, payload.userId);
    const deleteItemStmt = env.DB.prepare('DELETE FROM auction_items WHERE id = ? AND user_id = ?').bind(id, payload.userId);

    const deleteStmts = [
      deleteImagesStmt,
      deleteSpecsStmt,
      deletePlatformListingsStmt,
      deleteAnalyticsStmt,
      deleteTrafficStmt,
      deleteCompsStmt,
      deleteItemStmt
    ];

    if (typeof env.DB.batch === 'function') {
      await env.DB.batch(deleteStmts);
    } else {
      for (const stmt of deleteStmts) {
        await stmt.run().catch(() => {});
      }
    }

    const deleteOpId = createOperationId('del');
    await writeSyncAuditSafe(env, {
      operation_id: deleteOpId,
      phase: 'single',
      user_id: payload.userId,
      item,
      actor,
      operation: SYNC_OPERATIONS.ITEM_DELETE,
      direction: 'local_only',
      route: 'DELETE /api/items/:id',
      preview_token: previewToken || null,
      idempotency_key: idempotencyKey,
      changes: [
        { field: 'deleted', before: false, after: true },
        { field: 'status', before: item.status, after: null }
      ],
      result: 'applied',
      reversible: false,
      irreversible_reason: 'Item deletion cannot be undone; audit snapshot preserved.'
    });

    return ok({ success: true, operation_id: deleteOpId });
  });
}

// ============================================================
// POST /api/items/:id/duplicate  - clone item for multi-unit inventory
// ============================================================

const ALLOWED_DUPLICATE_KEYS = new Set([
  ...ALLOWED_ITEM_WRITE_KEYS,
  'overrides'
]);

export async function onRequestDuplicate(context) {
  const { request, env, params } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean);
    const candidateId = params?.id || (parts.length >= 2 ? parts[parts.length - 2] : null);
    const sourceId = isValidPrefixedId(candidateId, 'item') ? candidateId : null;
    if (!sourceId) return err('Item ID required', 400);

    const rawBody = await request.text();
    let body = {};
    if (rawBody && rawBody.trim()) {
      try {
        body = JSON.parse(rawBody);
      } catch (_) {
        return err('Invalid JSON in POST /api/items/:id/duplicate', 400);
      }
      const keyCheck = assertAllowedKeys(body, ALLOWED_DUPLICATE_KEYS, 'POST /api/items/:id/duplicate');
      if (!keyCheck.ok) return keyCheck.response;
    }

    const overrides = (body.overrides && typeof body.overrides === 'object' && !Array.isArray(body.overrides))
      ? body.overrides
      : body;
    if (body.overrides !== undefined) {
      const ovCheck = assertAllowedKeys(body.overrides, ALLOWED_ITEM_WRITE_KEYS, 'POST /api/items/:id/duplicate overrides');
      if (!ovCheck.ok) return ovCheck.response;
    }

    const source = await env.DB.prepare(
      'SELECT * FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(sourceId, payload.userId).first();
    if (!source) return err('Item not found', 404);

    let nextStatus = 'Available';
    if (overrides.status !== undefined) {
      const canonical = normalizeItemStatus(overrides.status);
      if (!canonical) return err(invalidStatusError(overrides.status).error, 400);
      nextStatus = canonical;
    }

    const suppliedSku = overrides.sku ? String(overrides.sku).trim() : null;
    if (suppliedSku) {
      const dupSku = await env.DB.prepare(
        'SELECT id, item_name FROM auction_items WHERE sku = ? LIMIT 1'
      ).bind(suppliedSku).first();
      if (dupSku) return err(`SKU "${suppliedSku}" is already assigned to item "${dupSku.item_name}".`, 400);
    }

    const dateAcquired = overrides.date_acquired !== undefined
      ? (overrides.date_acquired ? String(overrides.date_acquired).trim() : null)
      : (source.date_acquired || new Date().toISOString().split('T')[0]);
    const newSku = suppliedSku || await generateUniqueSku(env.DB, payload.userId, dateAcquired || new Date());
    const newId = `item-${crypto.randomUUID()}`;

    let clonedAttrs = {};
    if (source.attributes) {
      try {
        clonedAttrs = typeof source.attributes === 'string' ? JSON.parse(source.attributes) : { ...source.attributes };
      } catch (_) {}
    }
    if (overrides.source !== undefined) clonedAttrs.source = overrides.source ? String(overrides.source).trim() : null;
    if (overrides.asin !== undefined) clonedAttrs.asin = overrides.asin ? String(overrides.asin).trim().toUpperCase() : null;
    if (overrides.order_id !== undefined) clonedAttrs.order_id = overrides.order_id ? String(overrides.order_id).trim() : null;

    const unitPrice = overrides.unit_price !== undefined
      ? (validateNonNegativeMoney(overrides.unit_price, 'unit_price') ?? 0)
      : (Number(source.unit_price) || 0);
    const addonCost = overrides.addon_cost !== undefined
      ? (validateNonNegativeMoney(overrides.addon_cost, 'addon_cost') ?? 0)
      : (Number(source.addon_cost) || 0);
    const trueTotalCost = overrides.true_total_cost !== undefined
      ? (validateNonNegativeMoney(overrides.true_total_cost, 'true_total_cost') ?? 0)
      : (overrides.unit_price !== undefined ? round2(unitPrice + addonCost) : (Number(source.true_total_cost) || round2(unitPrice + addonCost)));

    const estShipping = overrides.est_shipping_cost !== undefined
      ? (validateNonNegativeMoney(overrides.est_shipping_cost, 'est_shipping_cost') ?? Number(source.est_shipping_cost || 6.95))
      : Number(source.est_shipping_cost || 6.95);
    const pricing = computePricingFloors({
      true_total_cost: trueTotalCost,
      est_shipping_cost: estShipping,
      platform_flat_fee: Number(source.platform_flat_fee ?? DEFAULT_PLATFORM_FLAT_FEE),
      platform_fee_pct: Number(source.platform_fee_pct ?? DEFAULT_PLATFORM_FEE_PCT),
      boost_pct: Number(source.boost_pct || 0),
      target_margin_pct: Number(source.target_margin_pct ?? 0.15)
    });

    const itemName = (overrides.item_name !== undefined && String(overrides.item_name).trim())
      ? String(overrides.item_name).trim()
      : source.item_name;
    const notes = overrides.notes !== undefined ? (overrides.notes || null) : source.notes;
    const currentListPrice = overrides.current_list_price !== undefined
      ? round2Nullable(validateNonNegativeMoney(overrides.current_list_price, 'current_list_price'))
      : round2Nullable(source.current_list_price);
    const quantity = overrides.quantity != null ? Math.max(1, parseInt(overrides.quantity, 10) || 1) : 1;

    const insertCloneStmt = env.DB.prepare(`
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
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, NULL, ?,
        ?, NULL, NULL, ?, ?,
        NULL, ?, NULL, ?,
        ?, ?, NULL, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        NULL, ?, datetime('now'), datetime('now')
      )
    `).bind(
      newId,
      payload.userId,
      source.invoice_id,
      itemName,
      overrides.category !== undefined ? (overrides.category || null) : source.category,
      overrides.sport_genre !== undefined ? (overrides.sport_genre || null) : source.sport_genre,
      overrides.athlete_person !== undefined ? (overrides.athlete_person || null) : source.athlete_person,
      overrides.authenticator !== undefined ? (overrides.authenticator || null) : source.authenticator,
      overrides.cert_number !== undefined ? (overrides.cert_number || null) : null,
      round2(unitPrice),
      round2(unitPrice),
      Number(source.proration_weight || 1),
      Number(source.prorated_discount || 0),
      Number(source.prorated_shipping || 0),
      Number(source.prorated_tax || 0),
      round2(trueTotalCost),
      nextStatus,
      overrides.platform !== undefined ? (overrides.platform || null) : source.platform,
      Number(source.platform_fee_pct ?? DEFAULT_PLATFORM_FEE_PCT),
      Number(source.platform_flat_fee ?? DEFAULT_PLATFORM_FLAT_FEE),
      estShipping,
      Number(source.buyer_shipping_cost || 0),
      Number(source.boost_pct || 0),
      pricing.pricing_error ? Number(source.min_sell_price || 0) : pricing.min_sell_price,
      pricing.pricing_error ? Number(source.suggested_list_price || 0) : pricing.suggested_list_price,
      currentListPrice,
      Number(source.target_margin_pct ?? 0.15),
      dateAcquired,
      notes,
      source.best_listing_window || null,
      source.cert_verification_url || null,
      source.ebay_promoted_rate ?? null,
      newSku,
      source.listing_format || null,
      quantity,
      source.purchase_date || dateAcquired,
      round2Nullable(source.floor_price),
      round2Nullable(source.buy_it_now_price),
      JSON.stringify(clonedAttrs),
      clonedAttrs.asin || source.asin || null,
      clonedAttrs.order_id || null,
      source.image_url || null,
      Number(source.is_vinescout || 0),
      source.etv ?? null,
      source.tax_cost ?? null,
      Number(source.cert_verified || 0),
      source.cert_verified_at || null,
      source.item_subtype || null,
      overrides.item_condition !== undefined ? overrides.item_condition : source.item_condition,
      source.condition_notes || null,
      source.auth_type || null,
      source.prep_status || 'Ready',
      source.framing_status || null,
      overrides.source_vendor !== undefined ? overrides.source_vendor : source.source_vendor,
      overrides.storage_location !== undefined ? overrides.storage_location : source.storage_location,
      source.item_type || null,
      addonCost,
      Number(source.reprice_locked || 0)
    );

    const dupOpId = createOperationId('dup');
    const actor = resolveActor(request);
    const idempotencyKey = extractIdempotencyKey(request, body);
    const auditStmt = buildAuditStatement(env.DB, {
      operation_id: dupOpId,
      phase: 'single',
      user_id: payload.userId,
      item: { id: newId, sku: newSku, item_name: itemName },
      actor,
      operation: SYNC_OPERATIONS.ITEM_DUPLICATE,
      direction: 'local_only',
      route: 'POST /api/items/:id/duplicate',
      idempotency_key: idempotencyKey,
      changes: [
        { field: 'duplicated_from_item_id', before: sourceId, after: newId },
        { field: 'sku', before: source.sku || null, after: newSku },
        { field: 'status', before: source.status, after: nextStatus }
      ],
      result: 'applied',
      reversible: false,
      irreversible_reason: 'Duplicated item can be deleted independently via DELETE /api/items/:id.'
    });

    if (typeof env.DB.batch === 'function') {
      await env.DB.batch([insertCloneStmt, auditStmt]);
    } else {
      await insertCloneStmt.run();
      await auditStmt.run();
    }

    const clonedItem = await env.DB.prepare(
      'SELECT * FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(newId, payload.userId).first();

    return ok({
      success: true,
      operation_id: dupOpId,
      duplicated_from: sourceId,
      item: clonedItem || { id: newId, sku: newSku, item_name: itemName, status: nextStatus }
    }, 201);
  });
}
