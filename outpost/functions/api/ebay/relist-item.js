import { requireAuth, withAuth, ok, err, assertAllowedKeys } from '../../utils/guard.js';
import {
  getEbayUserToken,
  getEbayApiBase,
  fetchWithTimeout,
  getInventoryItemBySku,
  getInventoryOffersBySku,
  createOrReplaceInventoryItem,
  updateOffer,
  publishOffer
} from './tokenHelper.js';
import { hasStoredEbayWriteScope } from '../../utils/ebayScopes.js';
import {
  SYNC_OPERATIONS,
  PREVIEW_TOKEN_TTL_MS,
  sha256Hex,
  createPreviewToken,
  verifyPreviewToken
} from '../../utils/syncModel.js';
import {
  resolveActor,
  createOperationId,
  writeSyncAudit,
  buildAuditStatement,
  findIdempotentAudit,
  extractIdempotencyKey,
  extractEbayError
} from '../../utils/syncAudit.js';
import { OFFER_READ_ONLY_FIELDS } from '../../utils/syncPreview.js';
import { buildEstablishBaselineStatement } from '../../utils/syncSnapshot.js';
import { runAttentionDetection } from '../../utils/attentionEngine.js';
import { validateNonNegativeMoney } from '../../utils/auction.js';

const ALLOWED_RELIST_KEYS = new Set([
  'mode',
  'dry_run',
  'preview_token',
  'idempotency_key',
  'price',
  'quantity'
]);

function hasShippingCostOverrides(liveOffer) {
  const overrides = liveOffer?.listingPolicies?.shippingCostOverrides;
  return Array.isArray(overrides) && overrides.length > 0;
}

function isEbayError25006(errObj) {
  const errors = Array.isArray(errObj?.ebayErrors)
    ? errObj.ebayErrors
    : (Array.isArray(errObj?.ebay_errors) ? errObj.ebay_errors : []);
  for (const e of errors) {
    const code = Number(e?.errorId ?? e?.code);
    if (code === 25006) return true;
    const text = `${e?.message || ''} ${e?.longMessage || ''}`;
    if (/\b25006\b/.test(text) || /domestic shipping.*override|shipping cost override/i.test(text)) {
      return true;
    }
  }
  const msg = String(errObj?.message || '');
  return /\b25006\b/.test(msg) || /domestic shipping.*override|shipping cost override/i.test(msg);
}

function pickDefaultPolicyId(list, idField) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const def = list.find(p => Array.isArray(p?.categoryTypes) && p.categoryTypes.some(c => c?.default === true));
  const chosen = def || list[0];
  return chosen?.[idField] ? String(chosen[idField]).trim() : null;
}

async function fetchDefaultAccountPolicies(env, accessToken) {
  const base = getEbayApiBase(env);
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
    'Content-Type': 'application/json'
  };
  const out = { fulfillmentPolicyId: null, paymentPolicyId: null, returnPolicyId: null };
  const [fRes, pRes, rRes] = await Promise.allSettled([
    fetchWithTimeout(`${base}/sell/account/v1/fulfillment_policy?marketplace_id=EBAY_US`, { headers }, 15000),
    fetchWithTimeout(`${base}/sell/account/v1/payment_policy?marketplace_id=EBAY_US`, { headers }, 15000),
    fetchWithTimeout(`${base}/sell/account/v1/return_policy?marketplace_id=EBAY_US`, { headers }, 15000)
  ]);
  if (fRes.status === 'fulfilled' && fRes.value?.ok) {
    const d = await fRes.value.json().catch(() => ({}));
    out.fulfillmentPolicyId = pickDefaultPolicyId(d?.fulfillmentPolicies, 'fulfillmentPolicyId');
  } else if (fRes.status === 'fulfilled') {
    await fRes.value?.body?.cancel?.().catch(() => {});
  }
  if (pRes.status === 'fulfilled' && pRes.value?.ok) {
    const d = await pRes.value.json().catch(() => ({}));
    out.paymentPolicyId = pickDefaultPolicyId(d?.paymentPolicies, 'paymentPolicyId');
  } else if (pRes.status === 'fulfilled') {
    await pRes.value?.body?.cancel?.().catch(() => {});
  }
  if (rRes.status === 'fulfilled' && rRes.value?.ok) {
    const d = await rRes.value.json().catch(() => ({}));
    out.returnPolicyId = pickDefaultPolicyId(d?.returnPolicies, 'returnPolicyId');
  } else if (rRes.status === 'fulfilled') {
    await rRes.value?.body?.cancel?.().catch(() => {});
  }
  return out;
}

function buildCleanOfferPayload(liveOffer, nextPrice, nextQty, options = {}) {
  const { stripShippingOverrides = false, defaultPolicies = null } = options;
  const payload = {};
  for (const [k, v] of Object.entries(liveOffer || {})) {
    if (OFFER_READ_ONLY_FIELDS.includes(k)) continue;
    payload[k] = v;
  }
  if (liveOffer?.listingPolicies && typeof liveOffer.listingPolicies === 'object') {
    const nextPolicies = { ...liveOffer.listingPolicies };
    if (stripShippingOverrides) {
      delete nextPolicies.shippingCostOverrides;
    }
    if (defaultPolicies) {
      if (!nextPolicies.fulfillmentPolicyId && defaultPolicies.fulfillmentPolicyId) {
        nextPolicies.fulfillmentPolicyId = defaultPolicies.fulfillmentPolicyId;
      }
      if (!nextPolicies.paymentPolicyId && defaultPolicies.paymentPolicyId) {
        nextPolicies.paymentPolicyId = defaultPolicies.paymentPolicyId;
      }
      if (!nextPolicies.returnPolicyId && defaultPolicies.returnPolicyId) {
        nextPolicies.returnPolicyId = defaultPolicies.returnPolicyId;
      }
    }
    payload.listingPolicies = nextPolicies;
  } else if (defaultPolicies && (defaultPolicies.fulfillmentPolicyId || defaultPolicies.paymentPolicyId || defaultPolicies.returnPolicyId)) {
    payload.listingPolicies = {
      ...(defaultPolicies.fulfillmentPolicyId ? { fulfillmentPolicyId: defaultPolicies.fulfillmentPolicyId } : {}),
      ...(defaultPolicies.paymentPolicyId ? { paymentPolicyId: defaultPolicies.paymentPolicyId } : {}),
      ...(defaultPolicies.returnPolicyId ? { returnPolicyId: defaultPolicies.returnPolicyId } : {})
    };
  }
  payload.availableQuantity = nextQty;
  if (nextPrice != null && Number.isFinite(Number(nextPrice)) && Number(nextPrice) > 0) {
    payload.pricingSummary = {
      ...(payload.pricingSummary || {}),
      price: {
        value: Number(nextPrice).toFixed(2),
        currency: payload.pricingSummary?.price?.currency || 'USD'
      }
    };
  }
  return payload;
}

function buildCleanInventoryPayload(liveInventory, nextQty) {
  const payload = {
    availability: {
      ...(liveInventory?.availability || {}),
      shipToLocationAvailability: {
        ...(liveInventory?.availability?.shipToLocationAvailability || {}),
        quantity: nextQty
      }
    }
  };
  if (liveInventory?.condition) payload.condition = liveInventory.condition;
  if (liveInventory?.conditionDescription) payload.conditionDescription = liveInventory.conditionDescription;
  if (liveInventory?.conditionDescriptors) payload.conditionDescriptors = liveInventory.conditionDescriptors;
  if (liveInventory?.product) payload.product = liveInventory.product;
  if (liveInventory?.packageWeightAndSize) payload.packageWeightAndSize = liveInventory.packageWeightAndSize;
  return payload;
}

/**
 * POST /api/items/:id/ebay/relist
 *
 * Preview-first Inventory API relist for ended/unsold items.
 * Republishes the existing Inventory API offer via publishOffer (100% REST),
 * preserving SKU and offerId continuity, updating ebay_listing_id to the new
 * listing ID, and auto-resolving ended-listing Critical Attention items.
 */
export async function onRequestPost(context) {
  const { request, env, params } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    const userId = payload.userId;
    const actor = resolveActor(request);
    if (!env?.DB) return err('Database not available', 500);

    const url = new URL(request.url);
    const segments = url.pathname.split('/').filter(Boolean);
    const itemId = String(params?.id || (segments.length >= 3 ? segments[segments.length - 3] : '')).trim();
    if (!itemId) return err('Item ID is required.', 400);

    const rawText = await request.text();
    let body = {};
    if (rawText && rawText.trim()) {
      try {
        body = JSON.parse(rawText);
      } catch (_) {
        return err('Invalid JSON in POST /api/items/:id/ebay/relist', 400);
      }
      const keyCheck = assertAllowedKeys(body, ALLOWED_RELIST_KEYS, 'POST /api/items/:id/ebay/relist');
      if (!keyCheck.ok) return keyCheck.response;
    }

    const item = await env.DB.prepare(
      'SELECT * FROM auction_items WHERE id = ? AND user_id = ? LIMIT 1'
    ).bind(itemId, userId).first();
    if (!item) return err('Item not found.', 404);

    if (String(item.status || '').trim() === 'Sold') {
      return ok({
        success: false,
        code: 'ITEM_ALREADY_SOLD',
        error: 'Cannot relist an item marked Sold.'
      }, 409);
    }

    if (!(await hasStoredEbayWriteScope(env, userId))) {
      return ok({
        success: false,
        code: 'EBAY_WRITE_SCOPE_REQUIRED',
        error: 'eBay write permission required. Please reconnect eBay in Settings > Integrations.'
      }, 403);
    }

    let requestedQty = null;
    if (body.quantity !== undefined) {
      const parsedQty = parseInt(body.quantity, 10);
      if (!Number.isFinite(parsedQty) || parsedQty < 1) {
        return err('quantity must be an integer >= 1', 400);
      }
      requestedQty = parsedQty;
    }

    let requestedPrice = null;
    if (body.price !== undefined) {
      try {
        requestedPrice = validateNonNegativeMoney(body.price, 'price');
        if (!(requestedPrice > 0)) return err('price must be greater than 0', 400);
      } catch (e) {
        return err(e.message, 400);
      }
    }

    const isExecute = body.mode === 'execute' ||
      (body.dry_run !== true && body.mode !== 'preview' && Boolean(body.preview_token));
    const idempotencyKey = extractIdempotencyKey(request, body);
    const requestHash = await sha256Hex({
      item_id: item.id,
      preview_token: body.preview_token || null,
      price: requestedPrice,
      quantity: requestedQty
    });

    // EXECUTE MODE: idempotency check runs BEFORE eBay reads/writes
    if (isExecute && idempotencyKey) {
      const idem = await findIdempotentAudit(env, userId, SYNC_OPERATIONS.RELIST_ON_EBAY, idempotencyKey, requestHash);
      if (idem.status === 'mismatch') {
        return ok({
          success: false,
          code: 'IDEMPOTENCY_CONFLICT',
          error: 'idempotency_key already used with a different relist payload.'
        }, 409);
      }
      if (idem.status === 'replay') {
        return ok({
          success: true,
          mode: 'execute',
          idempotent_replay: true,
          operation_id: idem.row.operation_id,
          item_id: item.id,
          sku: item.sku,
          ebay_inventory_sku: item.ebay_inventory_sku || item.sku,
          ebay_listing_id: item.ebay_listing_id || idem.row.ebay_listing_id,
          ebay_offer_id: item.ebay_offer_id || idem.row.ebay_offer_id,
          status: item.status || 'Listed',
          listing_status: item.listing_status || 'Active',
          quantity: item.quantity ?? 1
        });
      }
    }

    const skuCandidates = Array.from(new Set([
      String(item.ebay_inventory_sku || '').trim(),
      String(item.sku || '').trim()
    ].filter(Boolean)));
    if (skuCandidates.length === 0 && !item.ebay_offer_id) {
      return ok({
        success: false,
        code: 'OFFER_NOT_FOUND',
        error: 'Item has no SKU or eBay Offer ID to relist via Inventory API.'
      }, 422);
    }

    let accessToken;
    try {
      accessToken = await getEbayUserToken(env, userId);
    } catch (tokenErr) {
      return err(tokenErr?.message || 'eBay account is not connected.', tokenErr?.statusCode || 401);
    }

    let liveOffer = null;
    let resolvedSku = skuCandidates[0] || null;
    for (const candidateSku of skuCandidates) {
      try {
        const offers = await getInventoryOffersBySku(env, accessToken, candidateSku);
        const list = Array.isArray(offers) ? offers : [];
        const matched = (item.ebay_offer_id && list.find(o => String(o?.offerId) === String(item.ebay_offer_id)))
          || (item.ebay_listing_id && list.find(o => String(o?.listing?.listingId || '') === String(item.ebay_listing_id)))
          || list[0]
          || null;
        if (matched?.offerId) {
          liveOffer = matched;
          resolvedSku = String(matched.sku || candidateSku).trim();
          break;
        }
      } catch (e) {
        if (e?.statusCode === 404) continue;
        return err(e?.message || 'Failed to inspect eBay offer', e?.statusCode || 502);
      }
    }

    if (!liveOffer?.offerId) {
      return ok({
        success: false,
        code: 'OFFER_NOT_FOUND',
        error: 'No existing eBay Inventory API offer found for this item. Migrate or publish the listing first.'
      }, 422);
    }

    const offerId = String(liveOffer.offerId).trim();
    const offerStatus = String(liveOffer.status || '').toUpperCase();
    const listingStatus = String(liveOffer.listing?.listingStatus || '').toUpperCase();
    if (offerStatus === 'PUBLISHED' && listingStatus === 'ACTIVE') {
      return ok({
        success: false,
        code: 'LISTING_ALREADY_ACTIVE',
        error: `Listing #${liveOffer.listing?.listingId || item.ebay_listing_id} is already Active on eBay.`
      }, 409);
    }

    let liveInventory = null;
    if (resolvedSku) {
      try {
        liveInventory = await getInventoryItemBySku(env, accessToken, resolvedSku);
      } catch (e) {
        if (e?.statusCode !== 404) {
          return err(e?.message || 'Failed to read eBay Inventory item', e?.statusCode || 502);
        }
      }
    }

    const invQty = Number(liveInventory?.availability?.shipToLocationAvailability?.quantity ?? 0);
    const offerQty = Number(liveOffer?.availableQuantity ?? 0);
    const needsInvQtyBump = requestedQty != null ? invQty !== requestedQty : invQty <= 0;
    const needsOfferQtyBump = requestedQty != null ? offerQty !== requestedQty : offerQty <= 0;
    const targetQty = requestedQty != null
      ? requestedQty
      : ((invQty <= 0 || offerQty <= 0) ? 1 : offerQty);

    const currentOfferPrice = liveOffer?.pricingSummary?.price?.value != null
      ? Number(liveOffer.pricingSummary.price.value)
      : (item.current_list_price != null ? Number(item.current_list_price) : null);
    const targetPrice = requestedPrice != null ? requestedPrice : currentOfferPrice;
    const priceChanged = requestedPrice != null && currentOfferPrice !== requestedPrice;

    const oldListingId = String(item.ebay_listing_id || liveOffer?.listing?.listingId || '').trim() || null;
    const offerHasShippingOverrides = hasShippingCostOverrides(liveOffer);
    const priorShippingOverrides = offerHasShippingOverrides ? liveOffer.listingPolicies.shippingCostOverrides : null;

    const statePayload = {
      item_id: item.id,
      old_ebay_listing_id: oldListingId,
      ebay_offer_id: offerId,
      ebay_inventory_sku: resolvedSku,
      inv_qty: invQty,
      offer_qty: offerQty,
      target_qty: targetQty,
      target_price: targetPrice,
      strip_shipping_overrides: offerHasShippingOverrides
    };
    const payloadHash = await sha256Hex(statePayload);
    const outpostHash = await sha256Hex({
      status: item.status,
      listing_status: item.listing_status,
      ebay_listing_id: item.ebay_listing_id,
      ebay_offer_id: item.ebay_offer_id,
      sku: item.sku
    });
    const ebayHash = await sha256Hex({
      offerId,
      offerStatus,
      listingStatus,
      invQty,
      offerQty,
      currentOfferPrice
    });

    const diff = [
      { field: 'ebay_listing_id', before: oldListingId, after: '(new listing ID on publish)' },
      { field: 'status', before: item.status, after: 'Listed' },
      { field: 'listing_status', before: item.listing_status || listingStatus || 'Ended', after: 'Active' },
      { field: 'sku', before: item.sku || null, after: item.sku || resolvedSku, preserved: true },
      { field: 'ebay_offer_id', before: offerId, after: offerId, preserved: true }
    ];
    if (invQty !== targetQty) {
      diff.push({ field: 'inventory_quantity', before: invQty, after: targetQty });
    }
    if (offerQty !== targetQty) {
      diff.push({ field: 'offer_quantity', before: offerQty, after: targetQty });
    }
    if (priceChanged) {
      diff.push({ field: 'current_list_price', before: currentOfferPrice, after: targetPrice });
    }
    if (offerHasShippingOverrides) {
      diff.push({
        field: 'listingPolicies.shippingCostOverrides',
        before: priorShippingOverrides,
        after: null,
        note: 'stripped before publish so the offer uses its fulfillment policy'
      });
    }

    if (!isExecute) {
      const previewToken = await createPreviewToken(env, {
        item_id: item.id,
        user_id: userId,
        actor,
        direction: 'outpost_to_ebay',
        operation: SYNC_OPERATIONS.RELIST_ON_EBAY,
        payload_hash: payloadHash,
        selected_fields: [
          'relist',
          ...(needsInvQtyBump ? ['inventory_quantity'] : []),
          ...(needsOfferQtyBump ? ['offer_quantity'] : []),
          ...(offerHasShippingOverrides ? ['shipping_cost_overrides_strip'] : [])
        ],
        outpost_hash: outpostHash,
        ebay_hash: ebayHash
      });

      const warnings = [];
      if (invQty <= 0 || offerQty <= 0) {
        warnings.push(`Quantity is 0 on eBay (inventory=${invQty}, offer=${offerQty}); relist will bump quantity to ${targetQty} before publishing.`);
      }
      if (offerHasShippingOverrides) {
        warnings.push('Offer contains listingPolicies.shippingCostOverrides, which can trigger eBay error 25006; relist will strip shippingCostOverrides before publishing so the offer uses its fulfillment policy.');
      }

      return ok({
        success: true,
        mode: 'preview',
        item_id: item.id,
        sku: item.sku || null,
        ebay_inventory_sku: resolvedSku,
        old_ebay_listing_id: oldListingId,
        ebay_offer_id: offerId,
        current_offer_status: offerStatus,
        current_listing_status: listingStatus || null,
        inventory_quantity: invQty,
        offer_quantity: offerQty,
        planned_quantity: targetQty,
        planned_quantity_bump: needsInvQtyBump || needsOfferQtyBump,
        will_strip_shipping_cost_overrides: offerHasShippingOverrides,
        price: targetPrice,
        diff,
        warnings,
        preview_token: previewToken,
        expires_at: new Date(Date.now() + PREVIEW_TOKEN_TTL_MS).toISOString()
      });
    }

    if (!body.preview_token) {
      return ok({
        success: false,
        code: 'PREVIEW_TOKEN_MISSING',
        error: 'preview_token is required. Run preview mode first.'
      }, 400);
    }

    const verified = await verifyPreviewToken(env, body.preview_token, {
      user_id: userId,
      item_id: item.id,
      actor,
      operation: SYNC_OPERATIONS.RELIST_ON_EBAY,
      payload_hash: payloadHash,
      outpost_hash: outpostHash,
      ebay_hash: ebayHash
    });

    if (!verified.ok) {
      return ok({
        success: false,
        code: verified.code,
        error: verified.error
      }, verified.code === 'PREVIEW_TOKEN_MISSING' ? 400 : 409);
    }

    const operationId = createOperationId('rel');
    await writeSyncAudit(env, {
      operation_id: operationId,
      phase: 'intent',
      user_id: userId,
      item,
      actor,
      operation: SYNC_OPERATIONS.RELIST_ON_EBAY,
      direction: 'outpost_to_ebay',
      route: 'POST /api/items/:id/ebay/relist',
      ebay_listing_id: oldListingId,
      ebay_offer_id: offerId,
      ebay_inventory_sku: resolvedSku,
      preview_token: body.preview_token,
      idempotency_key: idempotencyKey,
      payload_hash: requestHash,
      changes: diff,
      result: 'pending',
      reversible: false,
      irreversible_reason: 'Republishing creates a live eBay listing ID.'
    });

    let newListingId = null;
    let strippedShippingOverrides = false;
    let retriedAfter25006 = false;
    let normalizedPolicies = null;
    try {
      if (liveInventory && needsInvQtyBump) {
        await createOrReplaceInventoryItem(
          env,
          accessToken,
          resolvedSku,
          buildCleanInventoryPayload(liveInventory, targetQty)
        );
      }
      if (needsOfferQtyBump || priceChanged || offerHasShippingOverrides) {
        await updateOffer(
          env,
          accessToken,
          offerId,
          buildCleanOfferPayload(liveOffer, targetPrice, targetQty, {
            stripShippingOverrides: offerHasShippingOverrides
          })
        );
        if (offerHasShippingOverrides) strippedShippingOverrides = true;
      }

      let published;
      try {
        published = await publishOffer(env, accessToken, offerId);
      } catch (pubErr) {
        if (!isEbayError25006(pubErr)) throw pubErr;
        // Fallback retry once: strip shippingCostOverrides and normalize any missing policy IDs.
        const existingPolicies = liveOffer?.listingPolicies || {};
        const missingAnyPolicy = !existingPolicies.fulfillmentPolicyId
          || !existingPolicies.paymentPolicyId
          || !existingPolicies.returnPolicyId;
        const defaultPolicies = missingAnyPolicy
          ? await fetchDefaultAccountPolicies(env, accessToken)
          : null;
        if (defaultPolicies) {
          normalizedPolicies = {
            fulfillmentPolicyId: existingPolicies.fulfillmentPolicyId || defaultPolicies.fulfillmentPolicyId || null,
            paymentPolicyId: existingPolicies.paymentPolicyId || defaultPolicies.paymentPolicyId || null,
            returnPolicyId: existingPolicies.returnPolicyId || defaultPolicies.returnPolicyId || null
          };
        }
        await updateOffer(
          env,
          accessToken,
          offerId,
          buildCleanOfferPayload(liveOffer, targetPrice, targetQty, {
            stripShippingOverrides: true,
            defaultPolicies
          })
        );
        strippedShippingOverrides = true;
        retriedAfter25006 = true;
        published = await publishOffer(env, accessToken, offerId);
      }

      newListingId = String(published?.listingId || '').trim();
      if (!newListingId) {
        throw new Error('eBay publishOffer did not return a listingId.');
      }
    } catch (ebayErr) {
      const parsedErr = extractEbayError(ebayErr);
      await writeSyncAudit(env, {
        operation_id: operationId,
        phase: 'outcome',
        user_id: userId,
        item,
        actor,
        operation: SYNC_OPERATIONS.RELIST_ON_EBAY,
        direction: 'outpost_to_ebay',
        route: 'POST /api/items/:id/ebay/relist',
        ebay_listing_id: oldListingId,
        ebay_offer_id: offerId,
        ebay_inventory_sku: resolvedSku,
        preview_token: body.preview_token,
        idempotency_key: idempotencyKey,
        payload_hash: payloadHash,
        changes: [],
        result: 'failed',
        ebay_error: parsedErr,
        reversible: false,
        irreversible_reason: 'Republish failed on eBay.'
      }).catch(() => {});

      const status = ebayErr?.isTimeout ? 504 : (ebayErr?.statusCode || 502);
      return err(ebayErr?.message || 'Failed to relist item on eBay.', status, {
        code: 'EBAY_RELIST_FAILED',
        operation_id: operationId,
        ebay_errors: parsedErr?.errors || [],
        ebay_http_status: parsedErr?.http_status || status
      });
    }

    const appliedChanges = [
      { field: 'ebay_listing_id', before: oldListingId, after: newListingId },
      { field: 'status', before: item.status, after: 'Listed' },
      { field: 'listing_status', before: item.listing_status || null, after: 'Active' },
      { field: 'quantity', before: item.quantity ?? null, after: targetQty }
    ];
    if (priceChanged) {
      appliedChanges.push({ field: 'current_list_price', before: item.current_list_price ?? null, after: targetPrice });
    }
    if (strippedShippingOverrides) {
      appliedChanges.push({
        field: 'listingPolicies.shippingCostOverrides',
        before: priorShippingOverrides,
        after: null
      });
    }
    if (normalizedPolicies) {
      appliedChanges.push({
        field: 'listingPolicies.normalized',
        before: liveOffer?.listingPolicies || null,
        after: normalizedPolicies
      });
    }
    if (retriedAfter25006) {
      appliedChanges.push({
        field: 'publish_retry_25006',
        before: false,
        after: true
      });
    }

    const updateStmt = env.DB.prepare(`
      UPDATE auction_items SET
        ebay_listing_id = ?,
        ebay_offer_id = ?,
        ebay_inventory_sku = COALESCE(?, ebay_inventory_sku),
        status = 'Listed',
        listing_status = 'Active',
        quantity = ?,
        current_list_price = COALESCE(?, current_list_price),
        date_listed = COALESCE(date_listed, date('now')),
        ebay_offer_synced_at = datetime('now'),
        updated_at = datetime('now')
      WHERE id = ? AND user_id = ?
    `).bind(
      newListingId,
      offerId,
      resolvedSku || null,
      targetQty,
      targetPrice != null ? Number(targetPrice) : null,
      item.id,
      userId
    );

    const outcomeAuditStmt = buildAuditStatement(env.DB, {
      operation_id: operationId,
      phase: 'outcome',
      user_id: userId,
      item: { ...item, ebay_listing_id: newListingId, ebay_offer_id: offerId, ebay_inventory_sku: resolvedSku },
      actor,
      operation: SYNC_OPERATIONS.RELIST_ON_EBAY,
      direction: 'outpost_to_ebay',
      route: 'POST /api/items/:id/ebay/relist',
      ebay_listing_id: newListingId,
      ebay_offer_id: offerId,
      ebay_inventory_sku: resolvedSku,
      preview_token: body.preview_token,
      idempotency_key: idempotencyKey,
      payload_hash: requestHash,
      changes: appliedChanges,
      result: 'applied',
      reversible: false,
      irreversible_reason: 'Republished listing is live on eBay.'
    });

    try {
      if (typeof env.DB.batch === 'function') {
        await env.DB.batch([updateStmt, outcomeAuditStmt]);
      } else {
        await updateStmt.run();
        await outcomeAuditStmt.run();
      }
    } catch (dbErr) {
      // Adjustment 4: If publishOffer succeeded but D1 batch write fails, return new_ebay_listing_id so it is never lost.
      console.error('[relist-item] D1 batch persist failed after publishOffer succeeded:', dbErr);
      return err(
        `eBay listing was republished (#${newListingId}), but saving to Outpost failed. Save the new listing ID manually.`,
        500,
        {
          code: 'D1_PERSIST_FAILED_AFTER_PUBLISH',
          operation_id: operationId,
          new_ebay_listing_id: newListingId,
          ebay_offer_id: offerId,
          sku: resolvedSku
        }
      );
    }

    const updatedItem = {
      ...item,
      ebay_listing_id: newListingId,
      ebay_offer_id: offerId,
      ebay_inventory_sku: resolvedSku,
      status: 'Listed',
      listing_status: 'Active',
      quantity: targetQty,
      ...(targetPrice != null ? { current_list_price: Number(targetPrice) } : {})
    };
    try {
      const existingSnap = await env.DB.prepare(
        'SELECT outpost_snapshot_json, ebay_snapshot_json FROM ebay_sync_snapshots WHERE user_id = ? AND item_id = ?'
      ).bind(userId, item.id).first();
      let prevOutpostSnap = {};
      let prevEbaySnap = {};
      if (existingSnap) {
        try { prevOutpostSnap = JSON.parse(existingSnap.outpost_snapshot_json || '{}') || {}; } catch (_) {}
        try { prevEbaySnap = JSON.parse(existingSnap.ebay_snapshot_json || '{}') || {}; } catch (_) {}
        delete prevEbaySnap._meta;
        if (prevOutpostSnap.image_urls && !Array.isArray(prevOutpostSnap.image_urls) && Array.isArray(prevOutpostSnap.image_urls.ordered)) {
          prevOutpostSnap.image_urls = prevOutpostSnap.image_urls.ordered;
        }
        if (prevEbaySnap.image_urls && !Array.isArray(prevEbaySnap.image_urls) && Array.isArray(prevEbaySnap.image_urls.ordered)) {
          prevEbaySnap.image_urls = prevEbaySnap.image_urls.ordered;
        }
      }
      const nextPriceVal = targetPrice != null
        ? Number(targetPrice)
        : (item.current_list_price != null ? Number(item.current_list_price) : null);
      const sharedUpdates = {
        ebay_listing_id: newListingId,
        ebay_offer_id: offerId,
        ebay_inventory_sku: resolvedSku,
        listing_status: 'Active',
        quantity: targetQty,
        ...(nextPriceVal != null ? { current_list_price: nextPriceVal } : {})
      };
      const snapStmt = await buildEstablishBaselineStatement(
        env.DB,
        userId,
        updatedItem,
        { ...prevOutpostSnap, ...sharedUpdates },
        { ...prevEbaySnap, ...sharedUpdates },
        operationId,
        { fetch_source: 'relist_publish_offer', fetched_at: new Date().toISOString() }
      );
      if (snapStmt) await snapStmt.run();
    } catch (snapErr) {
      if (!/no such table/i.test(String(snapErr?.message || ''))) {
        console.warn('[relist-item] ebay_sync_snapshots refresh skipped:', snapErr?.message || snapErr);
      }
    }

    let attentionRefreshed = false;
    try {
      await runAttentionDetection(env, userId, {
        trigger: 'post_relist',
        actor,
        mode: 'd1_only'
      });
      attentionRefreshed = true;
    } catch (_) {}

    return ok({
      success: true,
      mode: 'execute',
      operation_id: operationId,
      item_id: item.id,
      sku: item.sku || null,
      ebay_inventory_sku: resolvedSku,
      old_ebay_listing_id: oldListingId,
      ebay_listing_id: newListingId,
      ebay_offer_id: offerId,
      status: 'Listed',
      listing_status: 'Active',
      quantity: targetQty,
      price: targetPrice,
      shipping_cost_overrides_stripped: strippedShippingOverrides,
      retried_after_25006: retriedAfter25006,
      attention_refreshed: attentionRefreshed
    });
  });
}
