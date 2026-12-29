import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { computeSaleMetrics, computePricingFloors, reprorateBatch, resolveVineLandingCost, round2 } from '../../utils/auction.js';
import { normalizeSaleInput, upsertSale } from '../../utils/sales.js';
import {
  DEFAULT_PLATFORM_FEE_PCT,
  DEFAULT_PLATFORM_FLAT_FEE,
  DEFAULT_EST_SHIPPING_COST,
  DEFAULT_TARGET_MARGIN_PCT,
  CHUNK_SIZE,
  enforceMinShippingCost
} from '../../utils/constants.js';
import { generateSku } from '../utils/sku.js';
import { prepareImportFileArchive } from '../../utils/importBatches.js';
import { isPristineAuctionItem, resolveDefaultItemCondition } from '../../../src/utils/itemCategories.js';
import {
  CLIENT_SETTABLE_ATTR_KEYS,
  PHASE2_ATTR_KEYS,
  ITEM_TYPE_IDS,
  resolveItemType,
  computeAddonCost,
  sanitizeItemAttributes,
  getSmartShippingDefault
} from '../../utils/itemTypeSchema.js';

const MAX_RECORDS_PER_COLLECTION = 500;

function validatePayload(body) {
  const errors = [];
  const { strategy, invoices, items, sales, comps } = body;
  const invList = invoices || [];
  const itemList = items || [];
  const saleList = sales || [];
  const compList = comps || [];

  if (strategy === 'replace' && !body.confirmReplace)
    errors.push('confirmReplace: true is required for replace strategy');

  if (invList.length > MAX_RECORDS_PER_COLLECTION)
    errors.push('invoices: exceeds maximum of ' + MAX_RECORDS_PER_COLLECTION + ' (received ' + invList.length + ')');
  if (itemList.length > MAX_RECORDS_PER_COLLECTION)
    errors.push('items: exceeds maximum of ' + MAX_RECORDS_PER_COLLECTION + ' (received ' + itemList.length + ')');
  if (saleList.length > MAX_RECORDS_PER_COLLECTION)
    errors.push('sales: exceeds maximum of ' + MAX_RECORDS_PER_COLLECTION + ' (received ' + saleList.length + ')');
  if (compList.length > MAX_RECORDS_PER_COLLECTION)
    errors.push('comps: exceeds maximum of ' + MAX_RECORDS_PER_COLLECTION + ' (received ' + compList.length + ')');

  if (strategy === 'replace' && itemList.length === 0)
    errors.push('items: replace strategy requires at least one item');

  for (let i = 0; i < invList.length; i++) {
    const inv = invList[i];
    if (inv.base_total !== undefined && (typeof inv.base_total !== 'number' || inv.base_total < 0))
      errors.push('invoices[' + i + ']: base_total must be a non-negative number');
    if (inv.discount !== undefined && (typeof inv.discount !== 'number' || inv.discount < 0))
      errors.push('invoices[' + i + ']: discount must be a non-negative number');
    if (inv.shipping !== undefined && (typeof inv.shipping !== 'number' || inv.shipping < 0))
      errors.push('invoices[' + i + ']: shipping must be a non-negative number');
    if (inv.tax !== undefined && (typeof inv.tax !== 'number' || inv.tax < 0))
      errors.push('invoices[' + i + ']: tax must be a non-negative number');
    if (inv.buyers_premium !== undefined && inv.buyers_premium !== null && (typeof inv.buyers_premium !== 'number' || inv.buyers_premium < 0))
      errors.push('invoices[' + i + ']: buyers_premium must be a non-negative number');
  }

  for (let i = 0; i < itemList.length; i++) {
    const it = itemList[i];
    if (!it.item_name && !it.title)
      errors.push('items[' + i + ']: item_name is required');
    if (it.unit_price !== undefined && (typeof it.unit_price !== 'number' || it.unit_price < 0))
      errors.push('items[' + i + ']: unit_price must be a non-negative number');
    if (it.true_total_cost !== undefined && (typeof it.true_total_cost !== 'number' || it.true_total_cost < 0))
      errors.push('items[' + i + ']: true_total_cost must be a non-negative number');
    if (it.etv !== undefined && it.etv !== null && (typeof it.etv !== 'number' || it.etv < 0))
      errors.push('items[' + i + ']: etv must be a non-negative number');
    if (it.tax_cost !== undefined && it.tax_cost !== null && (typeof it.tax_cost !== 'number' || it.tax_cost < 0))
      errors.push('items[' + i + ']: tax_cost must be a non-negative number');
    if (it.addon_cost !== undefined && it.addon_cost !== null && (typeof it.addon_cost !== 'number' || it.addon_cost < 0))
      errors.push('items[' + i + ']: addon_cost must be a non-negative number');
    const p2Probe = {};
    for (const k of PHASE2_ATTR_KEYS) {
      if (it[k] !== undefined) p2Probe[k] = it[k];
      else if (it.attributes && typeof it.attributes === 'object' && it.attributes[k] !== undefined) p2Probe[k] = it.attributes[k];
    }
    const p2Check = sanitizeItemAttributes(p2Probe);
    for (const msg of p2Check.errors) {
      errors.push('items[' + i + ']: ' + msg);
    }
    if (it.attributes !== undefined && it.attributes !== null) {
      if (typeof it.attributes !== 'object' || Array.isArray(it.attributes)) {
        errors.push('items[' + i + ']: attributes must be an object');
      } else {
        const badKeys = Object.keys(it.attributes).filter(k => !CLIENT_SETTABLE_ATTR_KEYS.includes(k));
        if (badKeys.length > 0) {
          errors.push('items[' + i + ']: disallowed attribute key(s): ' + badKeys.join(', '));
        }
      }
    }
  }

  for (let i = 0; i < saleList.length; i++) {
    const s = saleList[i];
    if (s.gross_sale_price !== undefined && (typeof s.gross_sale_price !== 'number' || s.gross_sale_price < 0))
      errors.push('sales[' + i + ']: gross_sale_price must be a non-negative number');
    if (s.net_profit !== undefined && typeof s.net_profit !== 'number')
      errors.push('sales[' + i + ']: net_profit must be a number');
  }

  for (let i = 0; i < compList.length; i++) {
    const c = compList[i];
    for (const key of ['comp_1', 'comp_2', 'comp_3']) {
      if (c[key] !== undefined && c[key] !== null && (typeof c[key] !== 'number' || c[key] < 0))
        errors.push('comps[' + i + ']: ' + key + ' must be a non-negative number');
    }
  }

  return errors;
}

const GENERIC_INVOICE_REFS = new Set(['', 'default', 'imported']);

function extractLotMarker(notes) {
  if (!notes || typeof notes !== 'string') return null;
  const m = notes.match(/Lot\s*#\s*([A-Za-z0-9-]+)/i);
  return m ? m[1].toLowerCase() : null;
}

function finiteOrNull(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database binding unavailable', 500);
    const body = await request.json().catch(() => ({}));
    const { strategy = 'append', invoices = [], items = [], sales = [], comps = [], file = null } = body;

    const validationErrors = validatePayload(body);
    if (validationErrors.length > 0) {
      const c = validationErrors.length;
      const d = c <= 20 ? validationErrors : [...validationErrors.slice(0,20),'... and '+(c-20)+' more errors'];
      return err(JSON.stringify({message:c+' validation error(s)',errors:d}), 400);
    }

    if (invoices.length === 0 && items.length === 0 && sales.length === 0 && comps.length === 0) {
      return ok({ success: true, imported: { invoices: 0, items: 0, sales: 0, comps: 0 } });
    }

    const importBatchId = crypto.randomUUID();
    const archive = prepareImportFileArchive(file);
    const seenSkus = new Set();
    const skuMap = new Map();
    const itemsNeedingSkus = [];
    const itemDateMap = new Map();
    for (let i=0;i<items.length;i++) {
      const it=items[i];
      let s=(it.sku&&String(it.sku).trim())?String(it.sku).trim():null;
      if(!s){itemsNeedingSkus.push(i);itemDateMap.set(i,it.date_acquired||new Date().toISOString().split('T')[0]);}
      else {seenSkus.add(s);skuMap.set(i,s);}
    }
    if(itemsNeedingSkus.length>0) {
      const existingSkus=new Set(seenSkus);
      const ud=[...new Set(itemsNeedingSkus.map(i=>itemDateMap.get(i)))];
      for(const d of ud){const sku=generateSku(new Date(d));
        if(!existingSkus.has(sku)){try{const r=await env.DB.prepare('SELECT 1 FROM auction_items WHERE user_id=? AND sku=? LIMIT 1').bind(userId,sku).first();if(r)existingSkus.add(sku);}catch(_){}}
      }
      for(const idx of itemsNeedingSkus){
        let sku=generateSku(new Date(itemDateMap.get(idx)));let a=0;
        while(existingSkus.has(sku)&&a<5){sku=generateSku(new Date(itemDateMap.get(idx)));a++;}
        if(existingSkus.has(sku))sku=generateSku(new Date(itemDateMap.get(idx))) + '-' + Math.random().toString(36).substring(2,6).toUpperCase();
        existingSkus.add(sku);seenSkus.add(sku);skuMap.set(idx,sku);
      }
    }

    const statements=[];
    const invoiceMap=new Map();
    const invoiceMetaById=new Map();
    const invoiceContextById=new Map();
    const itemMap=new Map();
    let invoiceCostSum = 0;
    let itemCostSum = 0;

    // Look up existing non-generic invoices for append re-import deduplication
    const existingInvoiceByRef = new Map();
    const existingItemsByInvoiceId = new Map();
    const preExistingInvoiceSnapshots = [];
    const preExistingItemSnapshots = [];

    if (strategy === 'append' && invoices.length > 0) {
      const candidateRefs = [...new Set(
        invoices
          .filter(inv => !inv.id)
          .map(inv => String(inv.invoice_ref || '').trim())
          .filter(ref => !GENERIC_INVOICE_REFS.has(ref.toLowerCase()))
      )];
      if (candidateRefs.length > 0) {
        const placeholders = candidateRefs.map(() => '?').join(', ');
        const existingInvSql =
          'SELECT id, user_id, invoice_ref, description, base_total, discount, shipping, tax, date_acquired, import_batch_id ' +
          'FROM auction_invoices WHERE user_id = ? AND invoice_ref IN (' + placeholders + ') ORDER BY created_at ASC';
        const existingInvRows = await env.DB.prepare(existingInvSql).bind(userId, ...candidateRefs).all();
        for (const row of (existingInvRows.results || [])) {
          if (!existingInvoiceByRef.has(row.invoice_ref)) {
            existingInvoiceByRef.set(row.invoice_ref, row);
            preExistingInvoiceSnapshots.push(row);
          }
        }
        const matchedInvIds = preExistingInvoiceSnapshots.map(r => r.id);
        if (matchedInvIds.length > 0) {
          const itemPlaceholders = matchedInvIds.map(() => '?').join(', ');
          const existingItemsSql =
            'SELECT id, invoice_id, item_name, unit_price, item_base_total, proration_weight, ' +
            'prorated_discount, prorated_shipping, prorated_tax, true_total_cost, ' +
            'min_sell_price, suggested_list_price, platform_fee_pct, platform_flat_fee, ' +
            'est_shipping_cost, boost_pct, target_margin_pct, status, sku, notes, import_batch_id ' +
            'FROM auction_items WHERE user_id = ? AND invoice_id IN (' + itemPlaceholders + ') ORDER BY created_at ASC';
          const existingItemRows = await env.DB.prepare(existingItemsSql).bind(userId, ...matchedInvIds).all();
          for (const row of (existingItemRows.results || [])) {
            if (!existingItemsByInvoiceId.has(row.invoice_id)) {
              existingItemsByInvoiceId.set(row.invoice_id, []);
            }
            existingItemsByInvoiceId.get(row.invoice_id).push(row);
          }
        }
      }
    }

    for(const inv of invoices){
      const ref=String(inv.invoice_ref||'Default').trim();
      const existingInv = (strategy === 'append' && !inv.id && existingInvoiceByRef.has(ref))
        ? existingInvoiceByRef.get(ref)
        : null;
      const invId = inv.id || existingInv?.id || ('inv-' + crypto.randomUUID());
      invoiceMap.set(ref,invId);
      const baseTotal = round2(Number(inv.base_total) || 0);
      const discount = round2(Math.abs(Number(inv.discount) || 0));
      const shipping = round2(Number(inv.shipping) || 0);
      const tax = round2(Number(inv.tax) || 0);
      const buyersPremium = round2(Number(inv.buyers_premium) || 0);
      invoiceMetaById.set(invId, { base_total: baseTotal, discount, shipping, tax: round2(tax + buyersPremium) });
      invoiceContextById.set(invId, { invoice_ref: ref, description: inv.description || null, source_vendor: inv.source_vendor || null });
      invoiceCostSum += Math.max(0, round2(baseTotal - discount + shipping + tax + buyersPremium));
      statements.push(env.DB.prepare(`INSERT INTO auction_invoices (id,user_id,invoice_ref,description,base_total,discount,shipping,tax,buyers_premium,date_acquired,created_at,import_batch_id) VALUES (?,?,?,?,?,?,?,?,?,?,datetime('now'),?) ON CONFLICT(id) DO UPDATE SET invoice_ref=excluded.invoice_ref,description=excluded.description,base_total=excluded.base_total,discount=excluded.discount,shipping=excluded.shipping,tax=excluded.tax,buyers_premium=excluded.buyers_premium,date_acquired=excluded.date_acquired,import_batch_id=excluded.import_batch_id`).bind(invId,userId,ref,inv.description||null,baseTotal,discount,shipping,tax,buyersPremium,inv.date_acquired||null,importBatchId));
    }

    // Resolve target invoice IDs and reconcile item proration against parent invoice totals
    const resolvedInvIds = new Array(items.length);
    const itemsByInvId = new Map();
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      let invId = it.invoice_id;
      const invRef = it.invoice_ref ? String(it.invoice_ref).trim() : null;
      if (!invId && invRef && invoiceMap.has(invRef)) invId = invoiceMap.get(invRef);
      if (!invId) {
        invId = 'inv-' + crypto.randomUUID();
        invoiceMap.set(invRef || 'Imported', invId);
        invoiceContextById.set(invId, { invoice_ref: invRef || 'Imported', description: 'Imported batch' });
        statements.push(env.DB.prepare(`INSERT INTO auction_invoices (id,user_id,invoice_ref,description,base_total,date_acquired,import_batch_id) VALUES (?,?,?,'Imported batch',?,?,?)`).bind(invId, userId, invRef || 'Imported', Number(it.unit_price) || 0, it.date_acquired || null, importBatchId));
      }
      resolvedInvIds[i] = invId;
      if (!itemsByInvId.has(invId)) itemsByInvId.set(invId, []);
      itemsByInvId.get(invId).push(i);
    }

    const reconciledProrationByIdx = new Map();
    for (const [invId, idxs] of itemsByInvId.entries()) {
      const invMeta = invoiceMetaById.get(invId);
      if (!invMeta) continue;
      const hasInvoiceAdj = invMeta.discount > 0 || invMeta.shipping > 0 || invMeta.tax > 0;
      const anyMissingProration = idxs.some(idx => {
        const it = items[idx];
        return finiteOrNull(it.prorated_discount) === null &&
          finiteOrNull(it.prorated_shipping) === null &&
          finiteOrNull(it.prorated_tax) === null;
      });
      const allZeroProration = idxs.every(idx => {
        const it = items[idx];
        return (Number(it.prorated_discount) || 0) === 0 &&
          (Number(it.prorated_shipping) || 0) === 0 &&
          (Number(it.prorated_tax) || 0) === 0;
      });
      if (hasInvoiceAdj && (anyMissingProration || allZeroProration)) {
        const groupInputs = idxs.map(idx => ({ unit_price: Number(items[idx].unit_price) || 0 }));
        const baseSum = round2(groupInputs.reduce((s, r) => s + r.unit_price, 0));
        const effectiveInv = {
          ...invMeta,
          base_total: invMeta.base_total > 0 ? invMeta.base_total : baseSum
        };
        const prorated = reprorateBatch(groupInputs, effectiveInv);
        idxs.forEach((idx, pos) => reconciledProrationByIdx.set(idx, prorated[pos]));
      }
    }

    const consumedExistingItemIds = new Set();

    for(let i=0;i<items.length;i++){
      const it=items[i];
      const invId = resolvedInvIds[i];
      const up = round2(Number(it.unit_price) || 0);
      const btParsed = finiteOrNull(it.item_base_total);
      const bt = btParsed !== null ? round2(btParsed) : up;

      const reconciled = reconciledProrationByIdx.get(i);
      const prorationWeight = reconciled
        ? reconciled.proration_weight
        : (finiteOrNull(it.proration_weight) ?? (itemsByInvId.get(invId)?.length ? 1 / itemsByInvId.get(invId).length : 1));
      const proratedDiscount = reconciled
        ? reconciled.prorated_discount
        : round2(Math.abs(finiteOrNull(it.prorated_discount) ?? 0));
      const proratedShipping = reconciled
        ? reconciled.prorated_shipping
        : round2(finiteOrNull(it.prorated_shipping) ?? 0);
      const proratedTax = reconciled
        ? reconciled.prorated_tax
        : round2(finiteOrNull(it.prorated_tax) ?? 0);

      const tcParsed = finiteOrNull(it.true_total_cost);
      const tc = reconciled
        ? Math.max(0, reconciled.true_total_cost)
        : Math.max(0, round2(tcParsed !== null ? tcParsed : (up - proratedDiscount + proratedShipping + proratedTax)));
      itemCostSum += tc;

      // Match existing item on append re-import of an existing invoice to prevent duplicate items
      let matchedExisting = null;
      if (strategy === 'append' && existingItemsByInvoiceId.has(invId)) {
        const candidates = existingItemsByInvoiceId.get(invId).filter(ex => !consumedExistingItemIds.has(ex.id));
        const incomingLot = extractLotMarker(it.notes);
        if (incomingLot) {
          matchedExisting = candidates.find(ex => extractLotMarker(ex.notes) === incomingLot) || null;
        }
        if (!matchedExisting) {
          const normName = String(it.item_name || it.title || '').trim().toLowerCase();
          matchedExisting = candidates.find(ex =>
            String(ex.item_name || '').trim().toLowerCase() === normName &&
            Math.abs(Number(ex.unit_price || 0) - up) < 0.01
          ) || null;
        }
        if (!matchedExisting && candidates.length === 1 && (itemsByInvId.get(invId)?.length || 0) === 1) {
          matchedExisting = candidates[0];
        }
      }

      if (matchedExisting) {
        consumedExistingItemIds.add(matchedExisting.id);
        preExistingItemSnapshots.push(matchedExisting);
        const itemId = matchedExisting.id;
        if (it.item_name) itemMap.set(it.item_name, itemId);
        itemMap.set(itemId, itemId);

        const exFeePct = Number.isFinite(Number(matchedExisting.platform_fee_pct)) ? Number(matchedExisting.platform_fee_pct) : DEFAULT_PLATFORM_FEE_PCT;
        const exFlatFee = Number.isFinite(Number(matchedExisting.platform_flat_fee)) ? Number(matchedExisting.platform_flat_fee) : DEFAULT_PLATFORM_FLAT_FEE;
        const exSmartShip = getSmartShippingDefault(matchedExisting.item_type, matchedExisting.category, matchedExisting.framing_status).est_shipping_cost;
        const exEstShip = enforceMinShippingCost(matchedExisting.est_shipping_cost, exSmartShip);
        const exBoost = Number(matchedExisting.boost_pct) || 0;
        const exTargetMargin = Number.isFinite(Number(matchedExisting.target_margin_pct)) ? Number(matchedExisting.target_margin_pct) : DEFAULT_TARGET_MARGIN_PCT;
        const floors = computePricingFloors({
          true_total_cost: tc,
          est_shipping_cost: exEstShip,
          platform_flat_fee: exFlatFee,
          platform_fee_pct: exFeePct,
          boost_pct: exBoost,
          target_margin_pct: exTargetMargin
        });
        const newMinSell = floors.min_sell_price || 0;
        const newSugList = floors.suggested_list_price || 0;

        statements.push(env.DB.prepare(
          `UPDATE auction_items
           SET unit_price = ?, item_base_total = ?, proration_weight = ?,
               prorated_discount = ?, prorated_shipping = ?, prorated_tax = ?,
               true_total_cost = ?, est_shipping_cost = ?, min_sell_price = ?, suggested_list_price = ?,
               updated_at = datetime('now'), import_batch_id = ?
           WHERE id = ? AND user_id = ?`
        ).bind(
          up, bt, prorationWeight,
          proratedDiscount, proratedShipping, proratedTax,
          tc, exEstShip, newMinSell, newSugList,
          importBatchId, itemId, userId
        ));
        continue;
      }

      const itemId=it.id||'item-'+crypto.randomUUID();
      const itemSku=skuMap.get(i)||null;
      if(it.item_name)itemMap.set(it.item_name,itemId);
      itemMap.set(itemId,itemId);
      const rawCat = it.category ? String(it.category).trim() : '';
      const normalizedCategory = (!rawCat || rawCat === 'Memorabilia') ? 'Other Memorabilia' : rawCat;
      const preVineFlag = Boolean(it.is_vinescout || it.attributes?.is_vinescout);
      const itemTypeVal = (it.item_type && ITEM_TYPE_IDS.includes(it.item_type))
        ? it.item_type
        : resolveItemType(normalizedCategory, it.item_name || it.title || '', preVineFlag);
      const feePct = Number.isFinite(Number(it.platform_fee_pct)) ? Number(it.platform_fee_pct) : DEFAULT_PLATFORM_FEE_PCT;
      const flatFee = Number.isFinite(Number(it.platform_flat_fee)) ? Number(it.platform_flat_fee) : DEFAULT_PLATFORM_FLAT_FEE;
      const smartShipDef = getSmartShippingDefault(itemTypeVal, normalizedCategory, it.framing_status).est_shipping_cost;
      const estShip = enforceMinShippingCost(it.est_shipping_cost, smartShipDef);
      const boost = Number(it.boost_pct) || 0;
      const targetMargin = Number.isFinite(Number(it.target_margin_pct)) ? Number(it.target_margin_pct) : DEFAULT_TARGET_MARGIN_PCT;
      let minSell = Number(it.min_sell_price) || 0;
      let sugList = Number(it.suggested_list_price) || 0;
      if (minSell === 0 || reconciled) {
        const floors = computePricingFloors({
          true_total_cost: tc,
          est_shipping_cost: estShip,
          platform_flat_fee: flatFee,
          platform_fee_pct: feePct,
          boost_pct: boost,
          target_margin_pct: targetMargin
        });
        minSell = floors.min_sell_price || 0;
        sugList = floors.suggested_list_price || 0;
      }
      const attrObj = (it.attributes && typeof it.attributes === 'object' && !Array.isArray(it.attributes))
        ? { ...it.attributes }
        : {};
      for (const attrKey of CLIENT_SETTABLE_ATTR_KEYS) {
        if (it[attrKey] !== undefined && it[attrKey] !== null && it[attrKey] !== '') {
          attrObj[attrKey] = it[attrKey];
        }
      }
      const asinVal = attrObj.asin ? String(attrObj.asin).trim().toUpperCase() : null;
      const orderIdVal = attrObj.order_id ? String(attrObj.order_id).trim() : null;
      const imageUrlVal = it.image_url ? String(it.image_url).trim() : (attrObj.image_url ? String(attrObj.image_url).trim() : null);
      const isVineVal = (it.is_vinescout || attrObj.is_vinescout) ? 1 : 0;
      const etvVal = finiteOrNull(it.etv) ?? finiteOrNull(attrObj.etv);
      const taxCostVal = finiteOrNull(it.tax_cost) ?? finiteOrNull(attrObj.tax_cost);
      if (asinVal) attrObj.asin = asinVal;
      if (orderIdVal) attrObj.order_id = orderIdVal;
      if (imageUrlVal) attrObj.image_url = imageUrlVal;
      if (isVineVal) {
        attrObj.is_vinescout = true;
        attrObj.source = 'amazon_vinescout';
      }
      if (etvVal !== null) attrObj.etv = etvVal;
      if (taxCostVal !== null) attrObj.tax_cost = taxCostVal;
      const attributesJson = Object.keys(attrObj).length > 0 ? JSON.stringify(attrObj) : null;

      const invCtx = invoiceContextById.get(invId) || { invoice_ref: it.invoice_ref || '' };
      const effectiveVendor = it.source_vendor || (isPristineAuctionItem(it, invCtx) ? 'Pristine Auction' : null);
      const effectiveCondition = it.item_condition || it.condition || resolveDefaultItemCondition(
        { ...it, source_vendor: effectiveVendor, is_vinescout: isVineVal, attributes: attrObj },
        invCtx
      ) || null;
      const addonCostVal = finiteOrNull(it.addon_cost) ?? computeAddonCost(attrObj);
      const vineCost = resolveVineLandingCost(
        { is_vinescout: isVineVal, tax_cost: taxCostVal, addon_cost: addonCostVal, attributes: attrObj },
        { attrs: attrObj, taxCost: taxCostVal, addonCost: addonCostVal }
      );
      const effUp = vineCost ? vineCost.unitPrice : up;
      const effBt = vineCost ? vineCost.unitPrice : bt;
      const effProratedTax = vineCost ? 0 : proratedTax;
      const effTc = vineCost ? vineCost.trueTotalCost : tc;
      if (vineCost) {
        const floors = computePricingFloors({
          true_total_cost: effTc,
          est_shipping_cost: estShip,
          platform_flat_fee: flatFee,
          platform_fee_pct: feePct,
          boost_pct: boost,
          target_margin_pct: targetMargin
        });
        minSell = floors.min_sell_price || 0;
        sugList = floors.suggested_list_price || 0;
      }

      statements.push(env.DB.prepare(`INSERT INTO auction_items (id,user_id,invoice_id,item_name,category,sport_genre,athlete_person,authenticator,cert_number,unit_price,item_base_total,proration_weight,prorated_discount,prorated_shipping,prorated_tax,true_total_cost,status,platform,platform_fee_pct,platform_flat_fee,est_shipping_cost,boost_pct,min_sell_price,suggested_list_price,current_list_price,actual_sell_price,target_margin_pct,date_acquired,notes,sku,quantity,item_subtype,item_condition,condition_notes,auth_type,prep_status,framing_status,source_vendor,storage_location,asin,order_id,image_url,is_vinescout,etv,tax_cost,attributes,item_type,addon_cost,created_at,updated_at,import_batch_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'),datetime('now'),?) ON CONFLICT(id) DO UPDATE SET item_name=excluded.item_name,category=excluded.category,unit_price=excluded.unit_price,item_base_total=excluded.item_base_total,proration_weight=excluded.proration_weight,prorated_discount=excluded.prorated_discount,prorated_shipping=excluded.prorated_shipping,prorated_tax=excluded.prorated_tax,true_total_cost=excluded.true_total_cost,est_shipping_cost=MAX(COALESCE(auction_items.est_shipping_cost,0),excluded.est_shipping_cost),min_sell_price=excluded.min_sell_price,suggested_list_price=excluded.suggested_list_price,status=excluded.status,item_condition=COALESCE(excluded.item_condition,auction_items.item_condition),source_vendor=COALESCE(excluded.source_vendor,auction_items.source_vendor),item_type=COALESCE(auction_items.item_type,excluded.item_type),addon_cost=CASE WHEN auction_items.addon_cost > 0 THEN auction_items.addon_cost ELSE excluded.addon_cost END,asin=COALESCE(excluded.asin,auction_items.asin),order_id=COALESCE(excluded.order_id,auction_items.order_id),image_url=COALESCE(excluded.image_url,auction_items.image_url),is_vinescout=MAX(excluded.is_vinescout,auction_items.is_vinescout),etv=COALESCE(excluded.etv,auction_items.etv),tax_cost=COALESCE(excluded.tax_cost,auction_items.tax_cost),attributes=COALESCE(excluded.attributes,auction_items.attributes),updated_at=datetime('now'),import_batch_id=excluded.import_batch_id`).bind(itemId,userId,invId,it.item_name||it.title||'Unknown',normalizedCategory,it.sport_genre||null,it.athlete_person||null,it.authenticator||null,it.cert_number||null,effUp,effBt,prorationWeight,proratedDiscount,proratedShipping,effProratedTax,effTc,it.status||'Available',it.platform||'eBay',feePct,flatFee,estShip,boost,minSell,sugList,it.current_list_price!==undefined&&it.current_list_price!==null?Number(it.current_list_price):null,it.actual_sell_price!==undefined&&it.actual_sell_price!==null?Number(it.actual_sell_price):null,targetMargin,it.date_acquired||null,it.notes||null,itemSku,Number(it.quantity)||1,it.item_subtype||null,effectiveCondition,it.condition_notes||null,it.auth_type||null,it.prep_status||'Ready',it.framing_status||null,effectiveVendor,it.storage_location||null,asinVal,orderIdVal,imageUrlVal,isVineVal,etvVal,taxCostVal,attributesJson,itemTypeVal,addonCostVal,importBatchId));
    }

    for(const sale of sales){
      let itemId=sale.item_id;
      if(!itemId&&sale.item_name&&itemMap.has(sale.item_name))itemId=itemMap.get(sale.item_name);
      if(!itemId)continue;
      const saleId=sale.id||'sale-'+crypto.randomUUID();
      const gross=Number(sale.gross_sale_price)||0;const bs=Number(sale.buyer_shipping_paid)||0;const as=Number(sale.actual_shipping_cost)||0;const fp=Number.isFinite(Number(sale.platform_fee_pct))?Number(sale.platform_fee_pct):DEFAULT_PLATFORM_FEE_PCT;const ff=Number.isFinite(Number(sale.platform_flat_fee))?Number(sale.platform_flat_fee):DEFAULT_PLATFORM_FLAT_FEE;const pr=Number(sale.payment_processing_amt)||0;const pl=Number(sale.promoted_listing_fee)||0;const tc=Number(sale.true_total_cost)||0;
      const m=computeSaleMetrics({gross_sale_price:gross,buyer_shipping_paid:bs,actual_shipping_cost:as,platform_fee_pct:fp,platform_flat_fee:ff,payment_processing_amt:pr,promoted_listing_fee:pl,true_total_cost:tc});
      statements.push(env.DB.prepare(`INSERT INTO auction_sales (id,user_id,item_id,sale_date,platform,buyer_handle,gross_sale_price,buyer_shipping_paid,actual_shipping_cost,platform_fee_pct,platform_flat_fee,platform_fees_amt,payment_processing_amt,promoted_listing_fee,net_proceeds,true_total_cost,net_profit,roi_pct,days_to_sell,created_at,import_batch_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'),?) ON CONFLICT(item_id) DO UPDATE SET sale_date=excluded.sale_date,platform=excluded.platform,gross_sale_price=excluded.gross_sale_price,buyer_shipping_paid=excluded.buyer_shipping_paid,actual_shipping_cost=excluded.actual_shipping_cost,platform_fee_pct=excluded.platform_fee_pct,platform_flat_fee=excluded.platform_flat_fee,platform_fees_amt=excluded.platform_fees_amt,payment_processing_amt=excluded.payment_processing_amt,promoted_listing_fee=excluded.promoted_listing_fee,net_proceeds=excluded.net_proceeds,true_total_cost=excluded.true_total_cost,net_profit=excluded.net_profit,roi_pct=excluded.roi_pct,days_to_sell=excluded.days_to_sell,import_batch_id=excluded.import_batch_id`).bind(saleId,userId,itemId,sale.sale_date||new Date().toISOString().split('T')[0],sale.platform||'eBay',sale.buyer_handle||null,gross,bs,as,fp,ff,m.platform_fees_amt,pr,pl,m.net_proceeds,tc,m.net_profit,m.roi_pct,sale.days_to_sell!==undefined?Number(sale.days_to_sell):null,importBatchId));
      statements.push(env.DB.prepare(`UPDATE auction_items SET status='Sold',date_sold=?,actual_sell_price=?,updated_at=datetime('now') WHERE id=? AND user_id=?`).bind(sale.sale_date||new Date().toISOString().split('T')[0],gross,itemId,userId));
    }

    for(const comp of comps){
      let itemId=comp.item_id;
      if(!itemId&&comp.item_name&&itemMap.has(comp.item_name))itemId=itemMap.get(comp.item_name);
      if(!itemId)continue;
      const compId=comp.id||'comp-'+crypto.randomUUID();
      const c1=comp.comp_1!==undefined&&comp.comp_1!==null?Number(comp.comp_1):null;const c2=comp.comp_2!==undefined&&comp.comp_2!==null?Number(comp.comp_2):null;const c3=comp.comp_3!==undefined&&comp.comp_3!==null?Number(comp.comp_3):null;
      const valid=[c1,c2,c3].filter(v=>v!==null&&!isNaN(v)&&v>0);const ma=valid.length>0?round2(valid.reduce((a,b)=>a+b,0)/valid.length):null;
      statements.push(env.DB.prepare(`INSERT INTO auction_comps (id,item_id,user_id,comp_1,comp_2,comp_3,manual_avg,live_avg,ebay_search_url,recommended_list_price,updated_at,import_batch_id) VALUES (?,?,?,?,?,?,?,?,?,?,datetime('now'),?) ON CONFLICT(item_id) DO UPDATE SET comp_1=excluded.comp_1,comp_2=excluded.comp_2,comp_3=excluded.comp_3,manual_avg=excluded.manual_avg,live_avg=excluded.live_avg,ebay_search_url=excluded.ebay_search_url,recommended_list_price=excluded.recommended_list_price,updated_at=datetime('now'),import_batch_id=excluded.import_batch_id`).bind(compId,itemId,userId,c1,c2,c3,ma,comp.live_avg!==undefined&&comp.live_avg!==null?Number(comp.live_avg):null,comp.ebay_search_url||null,comp.recommended_list_price!==undefined?Number(comp.recommended_list_price):ma,importBatchId));
    }

    if(statements.length===0)return ok({success:true,imported:{invoices:0,items:0,sales:0,comps:0}});

    const totalCostBasis = round2(items.length > 0 ? itemCostSum : invoiceCostSum);
    const persistedInvoiceCount = Math.max(invoices.length, invoiceMap.size);
    statements.unshift(
      env.DB.prepare(
        `INSERT INTO import_batches (
          id, user_id, source_type, file_name, mime_type, file_size, file_sha256,
          strategy, invoice_count, item_count, sale_count, comp_count,
          total_cost_basis, has_file_blob, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', datetime('now'))`
      ).bind(
        importBatchId,
        userId,
        archive.sourceType,
        archive.fileName,
        archive.mimeType,
        archive.fileSize,
        archive.fileSha256,
        strategy === 'replace' ? 'replace' : 'append',
        persistedInvoiceCount,
        items.length,
        sales.length,
        comps.length,
        totalCostBasis,
        archive.hasFileBlob ? 1 : 0
      )
    );
    for (let chunkIdx = 0; chunkIdx < archive.chunks.length; chunkIdx++) {
      statements.push(
        env.DB.prepare(
          `INSERT INTO import_batch_file_chunks (batch_id, chunk_index, data) VALUES (?, ?, ?)`
        ).bind(importBatchId, chunkIdx, archive.chunks[chunkIdx])
      );
    }

    const rollbackSnapshots = {
      invoices: preExistingInvoiceSnapshots,
      items: preExistingItemSnapshots
    };

    try{for(let i=0;i<statements.length;i+=CHUNK_SIZE)await env.DB.batch(statements.slice(i,i+CHUNK_SIZE));}
    catch(e){console.error('[batch] insert error:', e); await cleanupBatch(env.DB,importBatchId,userId,rollbackSnapshots);return err('Batch insert failed. No existing data was modified.',500);}

    try{
      const c=await env.DB.prepare('SELECT (SELECT COUNT(*) FROM auction_invoices WHERE import_batch_id=?) AS ic,(SELECT COUNT(*) FROM auction_items WHERE import_batch_id=?) AS itc,(SELECT COUNT(*) FROM auction_sales WHERE import_batch_id=?) AS sc,(SELECT COUNT(*) FROM auction_comps WHERE import_batch_id=?) AS cc').bind(importBatchId,importBatchId,importBatchId,importBatchId).first();
      if(Number(c?.ic||0)<invoices.length||Number(c?.itc||0)<items.length||Number(c?.sc||0)<sales.length||Number(c?.cc||0)<comps.length){
        await cleanupBatch(env.DB,importBatchId,userId,rollbackSnapshots);return err('Verification failed: incomplete insert. No existing data modified.',500);
      }
    }catch(e){console.error('[batch] verification error:', e); await cleanupBatch(env.DB,importBatchId,userId,rollbackSnapshots);return err('Verification failed: incomplete insert. No existing data modified.',500);}

    if(strategy==='replace'){
      try{await env.DB.batch([env.DB.prepare('DELETE FROM auction_sales WHERE user_id=? AND (import_batch_id IS NULL OR import_batch_id!=?)').bind(userId,importBatchId),env.DB.prepare('DELETE FROM auction_comps WHERE user_id=? AND (import_batch_id IS NULL OR import_batch_id!=?)').bind(userId,importBatchId),env.DB.prepare('DELETE FROM auction_items WHERE user_id=? AND (import_batch_id IS NULL OR import_batch_id!=?)').bind(userId,importBatchId),env.DB.prepare('DELETE FROM auction_invoices WHERE user_id=? AND (import_batch_id IS NULL OR import_batch_id!=?)').bind(userId,importBatchId)]);}
      catch(e){console.error('[batch] post-insert delete failed:', e); await cleanupBatch(env.DB,importBatchId,userId,rollbackSnapshots); return err('Batch replace failed during old records purge. Database rolled back.', 500);}
    }

    return ok({
      success: true,
      import_batch_id: importBatchId,
      has_file_blob: archive.hasFileBlob ? 1 : 0,
      imported: { invoices: invoices.length, items: items.length, sales: sales.length, comps: comps.length }
    });
  });
}

async function cleanupBatch(db,batchId,userId,rollbackSnapshots=null){
  try{
    const stmts = [];
    // Restore any pre-existing items/invoices updated in place before purging newly created batch rows
    for (const exItem of (rollbackSnapshots?.items || [])) {
      stmts.push(
        db.prepare(
          `UPDATE auction_items
           SET unit_price = ?, item_base_total = ?, proration_weight = ?,
               prorated_discount = ?, prorated_shipping = ?, prorated_tax = ?,
               true_total_cost = ?, min_sell_price = ?, suggested_list_price = ?,
               import_batch_id = ?, updated_at = datetime('now')
           WHERE id = ? AND user_id = ?`
        ).bind(
          exItem.unit_price, exItem.item_base_total, exItem.proration_weight,
          exItem.prorated_discount, exItem.prorated_shipping, exItem.prorated_tax,
          exItem.true_total_cost, exItem.min_sell_price, exItem.suggested_list_price,
          exItem.import_batch_id ?? null, exItem.id, userId
        )
      );
    }
    for (const exInv of (rollbackSnapshots?.invoices || [])) {
      stmts.push(
        db.prepare(
          `UPDATE auction_invoices
           SET invoice_ref = ?, description = ?, base_total = ?,
               discount = ?, shipping = ?, tax = ?,
               date_acquired = ?, import_batch_id = ?
           WHERE id = ? AND user_id = ?`
        ).bind(
          exInv.invoice_ref, exInv.description ?? null, exInv.base_total,
          exInv.discount, exInv.shipping, exInv.tax,
          exInv.date_acquired ?? null, exInv.import_batch_id ?? null,
          exInv.id, userId
        )
      );
    }
    stmts.push(
      db.prepare('DELETE FROM auction_comps WHERE import_batch_id=?').bind(batchId),
      db.prepare('DELETE FROM auction_sales WHERE import_batch_id=?').bind(batchId),
      db.prepare('DELETE FROM auction_items WHERE import_batch_id=?').bind(batchId),
      db.prepare('DELETE FROM auction_invoices WHERE import_batch_id=?').bind(batchId),
      db.prepare('DELETE FROM import_batch_file_chunks WHERE batch_id=?').bind(batchId),
      db.prepare('DELETE FROM import_batches WHERE id=?').bind(batchId)
    );
    if (userId) {
      stmts.push(
        db.prepare("UPDATE auction_items SET status='Available', date_sold=NULL, actual_sell_price=NULL, updated_at=datetime('now') WHERE user_id=? AND status='Sold' AND id NOT IN (SELECT item_id FROM auction_sales WHERE user_id=? AND item_id IS NOT NULL)").bind(userId, userId)
      );
    }
    await db.batch(stmts);
  }
  catch(_){}
}
