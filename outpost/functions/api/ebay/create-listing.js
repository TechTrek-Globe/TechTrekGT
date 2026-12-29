import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { getEbayUserToken, createEbayListing } from './tokenHelper.js';
import { hasStoredEbayWriteScope, getStoredEbayScopes, hasSellMarketingWriteScope } from '../../utils/ebayScopes.js';
import { isPromotionsActionsEnabled } from '../../utils/promotionControl.js';
import { generateUniqueSku } from '../utils/sku.js';
import { generateAiListingDetails } from '../ai/generate-ebay-details.js';
import { enforceWriteTimeAspectSemantics } from '../../../src/utils/aiGuardrails.js';
import { isBrandRequiredByCategory } from '../../utils/ebayAspects.js';
import { generateEbayListingHtml, sanitizeEbayDescription, cleanBrandValue } from '../../../src/utils/ebayTemplate.js';
import { generateEbayCopy } from '../../../src/utils/listingCopyGenerator.js';
import { resolveDefaultItemCondition, resolveDefaultConditionNotes } from '../../../src/utils/itemCategories.js';
import { INVENTORY_CONDITION_ENUMS } from '../../utils/ebayConditionPolicy.js';
import {
  normalizeExplicitAspects,
  mergeAspectsWithDerived,
  findMissingRequiredAspects
} from '../../utils/ebayAspects.js';
import { SYNC_OPERATIONS, checkDuplicateItemConflicts, sha256Hex } from '../../utils/syncModel.js';
import {
  resolveActor,
  createOperationId,
  writeSyncAudit,
  buildAuditStatement,
  findIdempotentAudit,
  extractIdempotencyKey,
  extractEbayError
} from '../../utils/syncAudit.js';

const DESCRIPTOR_ID_PATTERN = /^\d{1,14}$/;
const MAX_DESCRIPTOR_ENTRIES = 12;
const MAX_DESCRIPTOR_VALUES = 5;
const MAX_DESCRIPTOR_TEXT = 200;

/**
 * Validates the modal condition descriptor payload { condition_id, values, additional_info }.
 * Returns the pruned object, or null when any descriptor id or value is invalid.
 */
function sanitizeConditionDescriptors(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawValues = raw.values == null ? {} : raw.values;
  const rawInfo = raw.additional_info == null ? {} : raw.additional_info;
  if (typeof rawValues !== 'object' || Array.isArray(rawValues)) return null;
  if (typeof rawInfo !== 'object' || Array.isArray(rawInfo)) return null;

  const values = {};
  const additionalInfo = {};
  for (const [key, value] of Object.entries(rawValues)) {
    const id = String(key == null ? '' : key).trim();
    if (!DESCRIPTOR_ID_PATTERN.test(id)) return null;
    if (Array.isArray(value)) {
      if (value.length > MAX_DESCRIPTOR_VALUES) return null;
      const list = value.map(v => String(v == null ? '' : v).trim()).filter(Boolean);
      if (list.length === 0) continue;
      if (list.some(v => v.length > MAX_DESCRIPTOR_TEXT)) return null;
      values[id] = list;
    } else {
      if (value != null && typeof value === 'object') return null;
      const text = String(value == null ? '' : value).trim();
      if (!text) continue;
      if (text.length > MAX_DESCRIPTOR_TEXT) return null;
      values[id] = text;
    }
  }
  for (const [key, value] of Object.entries(rawInfo)) {
    const id = String(key == null ? '' : key).trim();
    if (!DESCRIPTOR_ID_PATTERN.test(id)) return null;
    if (value != null && typeof value === 'object') return null;
    const text = String(value == null ? '' : value).trim();
    if (!text) continue;
    if (text.length > MAX_DESCRIPTOR_TEXT) return null;
    additionalInfo[id] = text;
  }

  const descriptorIds = new Set([...Object.keys(values), ...Object.keys(additionalInfo)]);
  if (descriptorIds.size > MAX_DESCRIPTOR_ENTRIES) return null;
  const cleanConditionId = String(raw.condition_id == null ? '' : raw.condition_id).trim();
  if (cleanConditionId && !DESCRIPTOR_ID_PATTERN.test(cleanConditionId)) return null;
  const sanitized = { values, additional_info: additionalInfo };
  if (cleanConditionId) sanitized.condition_id = cleanConditionId;
  return sanitized;
}

/**
 * POST /api/ebay/create-listing
 *
 * 1-Click "Create / Publish on eBay" Engine.
 * Creates an active fixed-price listing directly on eBay using the user's OAuth access token
 * and the Sell Inventory API REST sequence (inventory item -> offer -> publish). Integrates
 * Gemini AI to generate context-aware listing cards, combines with Outpost's dark-theme HTML
 * template, maps item aspects, and atomically persists the newly generated eBay listing ID,
 * offer ID, and inventory SKU back to Cloudflare D1.
 *
 * Headers:
 *   Cookie: auth_token=...
 *
 * Body (JSON):
 *   item_id: string (required) - auction_items.id
 *   price?: number|string - list price in USD (defaults to current_list_price or min_sell_price)
 *   title?: string - custom title (max 80 chars, defaults to optimized eBay title)
 *   description_html?: string - custom HTML description (if omitted, generated via Gemini AI + template)
 *   use_ai?: boolean - whether to invoke Gemini AI for Condition & Key Details cards (default true)
 *   shipping_cost?: number - buyer shipping charge
 *   free_shipping?: boolean - whether shipping is free
 *   condition?: string - Outpost condition label override from the listing modal
 *   condition_id?: string - numeric eBay condition id (for example '3000')
 *   condition_enum?: string - Sell Inventory condition enum (for example USED_EXCELLENT)
 *   condition_description?: string - buyer-facing condition description (max 1000 chars)
 *   condition_policy_allowed?: string[] - Inventory enums allowed by the category condition policy
 *   condition_descriptors?: object|null - modal eBay condition descriptor selections
 *   condition_descriptor_required_ids?: string[] - descriptor ids required by the matched option
 */
export async function onRequestPost(context) {
  const { request, env } = context;

  return withAuth(async () => {
    // 1. Authenticate user session
    const payload = await requireAuth(request, env);
    const userId = payload.userId;
    const actor = resolveActor(request);

    const body = await request.json().catch(() => ({}));
    const itemId = String(body.item_id || body.id || '').trim();
    if (!itemId) {
      return err('item_id is required', 400);
    }
    const idempotencyKey = extractIdempotencyKey(request, body);
    const forceNew = body.force_new === true;
    const confirmDuplicateListingId = String(body.confirm_duplicate_listing_id || '').trim();

    // 2. Fetch inventory item from D1
    const item = await env.DB.prepare(
      'SELECT * FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(itemId, userId).first();

    if (!item) {
      return err('Item not found in inventory', 404);
    }

    // Split Publish vs Push: existing listing ID must go through Push to eBay preview path,
    // or require explicit confirm_duplicate_listing_id matching the existing listing ID.
    const preExistingEbayId = item.ebay_listing_id ? String(item.ebay_listing_id).trim() : '';
    if (preExistingEbayId) {
      if (!forceNew) {
        return ok({
          success: false,
          code: 'LISTING_ALREADY_EXISTS',
          ebay_listing_id: preExistingEbayId,
          error: `Item is already published as eBay listing ${preExistingEbayId}. Use Push to eBay (POST /api/ebay/sync-preview + POST /api/ebay/sync-apply or POST /api/ebay/revise-item with dry_run: true) to edit a live listing.`
        }, 409);
      }
      if (confirmDuplicateListingId !== preExistingEbayId) {
        return ok({
          success: false,
          code: 'DUPLICATE_LISTING_CONFIRM_REQUIRED',
          ebay_listing_id: preExistingEbayId,
          error: `Refusing to publish a duplicate listing: existing listing ID is ${preExistingEbayId}. Re-submit with confirm_duplicate_listing_id: "${preExistingEbayId}" to explicitly confirm creating a second listing.`
        }, 409);
      }
    }

    // Duplicate record guard across other items (same cert, listing ID, or SKU)
    const dupCheck = await checkDuplicateItemConflicts(env.DB, userId, item);
    if (dupCheck.blocked && !forceNew) {
      return ok({
        success: false,
        code: 'DUPLICATE_RECORD_BLOCKED',
        error: dupCheck.conflicts.map(c => c.message).join(' '),
        conflicts: dupCheck.conflicts
      }, 409);
    }

    // Idempotency check
    const payloadHash = await sha256Hex({
      operation: SYNC_OPERATIONS.PUBLISH_TO_EBAY,
      item_id: itemId,
      force_new: forceNew,
      confirm_duplicate_listing_id: confirmDuplicateListingId || null,
      title: body.title || null,
      price: body.price ?? null,
      category_id: body.category_id || null
    });
    if (idempotencyKey) {
      const idem = await findIdempotentAudit(env, userId, SYNC_OPERATIONS.PUBLISH_TO_EBAY, idempotencyKey, payloadHash);
      if (idem.status === 'mismatch') {
        return ok({
          success: false,
          code: 'IDEMPOTENCY_KEY_CONFLICT',
          error: 'idempotency_key was already used with a different payload.'
        }, 409);
      }
      if (idem.status === 'replay') {
        return ok({
          success: true,
          no_changes: true,
          idempotent_replay: true,
          operation_id: idem.row.operation_id,
          listing_id: idem.row.ebay_listing_id,
          message: 'Idempotent replay: listing was already published with this idempotency key.'
        });
      }
    }

    // 3. Resolve eBay OAuth access token
    let accessToken;
    try {
      accessToken = await getEbayUserToken(env, userId);
    } catch (tokenErr) {
      const status = tokenErr.statusCode || 400;
      return err(tokenErr.message || 'eBay account is not connected. Please connect eBay in Settings.', status);
    }

    // 3b. Phase 2B preflight: require sell.inventory write scope before eBay listing writes
    if (!(await hasStoredEbayWriteScope(env, userId))) {
      return ok({
        success: false,
        error: 'eBay write permission required. Please reconnect eBay in Settings > Integrations.',
        code: 'EBAY_WRITE_SCOPE_REQUIRED'
      }, 403);
    }

    // 4. Resolve Listing Price (must be > 0)
    const rawPrice = body.price != null ? body.price : (item.current_list_price || item.suggested_list_price || item.min_sell_price || item.unit_price);
    const listingPrice = Number(rawPrice);
    if (!listingPrice || isNaN(listingPrice) || listingPrice <= 0) {
      return err('A valid listing price greater than $0.00 is required to list on eBay.', 400);
    }

    // 5. Parse item attributes if JSON + load bundled children & gallery images
    let attrs = {};
    if (typeof item.attributes === 'string') {
      try {
        attrs = JSON.parse(item.attributes);
      } catch (_) {}
    } else if (item.attributes && typeof item.attributes === 'object') {
      attrs = item.attributes;
    }

    // 5a. Phase 3c: category-driven eBay Item Specifics (aspects). Persisted values load first,
    // body.aspects from the listing modal overrides per name, and required names are enforced
    // before any eBay call so the 1-Click path cannot bypass the gate.
    const persistedAspects = normalizeExplicitAspects(attrs.ebay_aspects);
    const bodyAspects = normalizeExplicitAspects(body.aspects);
    const effectiveAspects = mergeAspectsWithDerived(persistedAspects, bodyAspects);
    const specAspectMap = {};
    for (const line of String(attrs.specs || '').split('\n')) {
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const specName = line.slice(0, idx).trim();
      const specValue = line.slice(idx + 1).trim();
      if (specName && specValue) specAspectMap[specName] = [specValue];
    }
    const requiredAspectNames = Array.from(new Set([
      ...(Array.isArray(attrs.ebay_aspects_required) ? attrs.ebay_aspects_required : []),
      ...(Array.isArray(body.required_aspects) ? body.required_aspects : [])
    ].map(v => String(v == null ? '' : v).trim()).filter(Boolean)));

    let bundleChildren = [];
    let dbImages = [];
    try {
      const bcRes = await env.DB.prepare(
        'SELECT id, item_name, category, authenticator, cert_number, item_condition FROM auction_items WHERE bundle_parent_id = ? AND user_id = ? ORDER BY created_at ASC'
      ).bind(itemId, userId).all();
      bundleChildren = bcRes?.results || [];
      const imgRes = await env.DB.prepare(
        'SELECT image_url FROM auction_item_images WHERE item_id = ? AND user_id = ? ORDER BY sort_order ASC'
      ).bind(itemId, userId).all();
      dbImages = (imgRes?.results || []).map(r => r.image_url).filter(Boolean);
    } catch (_) {}

    // 5b. Phase 2C: Sell Inventory API requires at least one real image URL (no placeholder image)
    const attrPictures = Array.isArray(attrs.image_urls)
      ? attrs.image_urls
      : (Array.isArray(attrs.picture_urls) ? attrs.picture_urls : []);
    const pictureUrls = Array.from(new Set([
      ...(dbImages || []),
      ...attrPictures,
      item.image_url,
      attrs.ebay_image_url,
      attrs.image_url
    ].map(u => String(u || '').trim()).filter(Boolean)));

    // 5c. Ensure the item has an Outpost SKU before eBay writes (Inventory API requires a SKU)
    let itemSku = String(item.sku || '').trim();
    if (!itemSku) {
      itemSku = await generateUniqueSku(env.DB, userId, item.date_acquired || new Date(), 5);
      await env.DB.prepare(
        "UPDATE auction_items SET sku = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ? AND (sku IS NULL OR sku = '')"
      ).bind(itemSku, itemId, userId).run();
    }

    // 5d. Optional modal condition edits (unsaved modal edits are never stale on publish)
    const bodyCondition = String(body.condition || '').trim();
    const rawConditionId = body.condition_id == null ? '' : String(body.condition_id).trim();
    if (rawConditionId && !/^\d{1,14}$/.test(rawConditionId)) {
      return err('condition_id must be a numeric eBay condition id.', 400);
    }
    const rawConditionEnum = String(body.condition_enum || '').trim().toUpperCase();
    if (rawConditionEnum && !INVENTORY_CONDITION_ENUMS.includes(rawConditionEnum)) {
      return err('Invalid condition_enum.', 400);
    }
    const bodyConditionDescription = String(body.condition_description || '').trim().slice(0, 1000);
    const conditionPolicyEnums = Array.isArray(body.condition_policy_allowed)
      ? Array.from(new Set(body.condition_policy_allowed
        .map(v => String(v || '').trim().toUpperCase())
        .filter(v => INVENTORY_CONDITION_ENUMS.includes(v)))).slice(0, 50)
      : [];

    // 5e. Phase 3b: optional eBay condition descriptor selections (Graded 2750 / Ungraded 4000)
    const hasBodyDescriptors = Object.prototype.hasOwnProperty.call(body, 'condition_descriptors');
    const rawBodyDescriptors = hasBodyDescriptors ? body.condition_descriptors : undefined;
    if (rawBodyDescriptors !== null && rawBodyDescriptors !== undefined
      && (typeof rawBodyDescriptors !== 'object' || Array.isArray(rawBodyDescriptors))) {
      return err('condition_descriptors must be an object of descriptor ids to values, or null.', 400);
    }
    const sanitizedBodyDescriptors = rawBodyDescriptors && typeof rawBodyDescriptors === 'object'
      ? sanitizeConditionDescriptors(rawBodyDescriptors)
      : null;
    if (rawBodyDescriptors && typeof rawBodyDescriptors === 'object' && !sanitizedBodyDescriptors) {
      return err('condition_descriptors contains an invalid descriptor id or value.', 400);
    }
    const requiredDescriptorIds = Array.isArray(body.condition_descriptor_required_ids)
      ? Array.from(new Set(body.condition_descriptor_required_ids
        .map(v => String(v == null ? '' : v).trim())
        .filter(v => DESCRIPTOR_ID_PATTERN.test(v)))).slice(0, MAX_DESCRIPTOR_ENTRIES)
      : (Array.isArray(attrs.condition_descriptor_required_ids)
        ? Array.from(new Set(attrs.condition_descriptor_required_ids
          .map(v => String(v == null ? '' : v).trim())
          .filter(v => DESCRIPTOR_ID_PATTERN.test(v)))).slice(0, MAX_DESCRIPTOR_ENTRIES)
        : []);
    const persistedBodyDescriptors = !hasBodyDescriptors
      && attrs.condition_descriptors && typeof attrs.condition_descriptors === 'object'
      && !Array.isArray(attrs.condition_descriptors)
      ? sanitizeConditionDescriptors(attrs.condition_descriptors)
      : null;
    const effectiveDescriptors = hasBodyDescriptors ? sanitizedBodyDescriptors : persistedBodyDescriptors;
    if (requiredDescriptorIds.length > 0) {
      const presentValues = effectiveDescriptors ? effectiveDescriptors.values : {};
      const presentInfo = effectiveDescriptors ? effectiveDescriptors.additional_info : {};
      const missingDescriptorIds = requiredDescriptorIds.filter(id => {
        const rawValue = presentValues[id];
        const hasValue = Array.isArray(rawValue)
          ? rawValue.some(v => String(v || '').trim())
          : Boolean(String(rawValue == null ? '' : rawValue).trim());
        const hasInfo = Boolean(String(presentInfo[id] == null ? '' : presentInfo[id]).trim());
        return !hasValue && !hasInfo;
      });
      if (missingDescriptorIds.length > 0) {
        return ok({
          success: false,
          error: `Missing required eBay condition details for descriptor ids: ${missingDescriptorIds.join(', ')}.`,
          code: 'EBAY_CONDITION_DESCRIPTORS_REQUIRED',
          missing_descriptor_ids: missingDescriptorIds
        }, 400);
      }
    }

    // 6. Resolve HTML Description & Title
    let descriptionHtml = sanitizeEbayDescription(String(body.description_html || '').trim());
    const useAi = body.use_ai !== false;
    const effectiveCondition = bodyCondition || item.item_condition || item.condition || attrs.condition || resolveDefaultItemCondition(item) || '';

    // If description not provided, generate via Gemini AI + HTML template
    if (!descriptionHtml) {
      let aiMiddleSection = '';
      const isStrictBrandNew = /^(?:new|brand new|new \/ unopened)$/i.test(effectiveCondition.trim());
      if (useAi) {
        try {
          const aiRes = await generateAiListingDetails(env, {
            title: body.title || item.item_name,
            brand: item.brand || attrs.brand || '',
            model: item.model || attrs.model || '',
            productType: item.category || attrs.product_type || '',
            itemSubtype: item.item_subtype || '',
            itemType: item.item_type || '',
            color: attrs.color || attrs.colorway || '',
            condition: effectiveCondition,
            conditionHeader: isStrictBrandNew ? 'BRAND NEW IN ORIGINAL UNOPENED BOX' : '',
            conditionSubheader: item.condition_notes || attrs.condition_subheader || resolveDefaultConditionNotes(item) || '',
            authType: item.auth_type || '',
            authenticator: item.authenticator || attrs.authenticator || '',
            certNumber: item.cert_number || attrs.cert_number || '',
            athletePerson: item.athlete_person || attrs.athlete_person || '',
            teamOrBand: attrs.team_or_band || '',
            inscription: attrs.inscription || '',
            size: attrs.size || '',
            jerseyStyle: attrs.jersey_style || '',
            jerseyNumber: attrs.jersey_number || '',
            equipmentModel: attrs.equipment_model || '',
            guitarType: attrs.guitar_type || '',
            instrumentFinish: attrs.instrument_finish || '',
            mediaFormat: attrs.media_format || '',
            albumTitle: attrs.album_title || '',
            photoFinish: attrs.photo_finish || '',
            cardYear: attrs.card_year || '',
            cardSet: attrs.card_set || '',
            cardNumber: attrs.card_number || '',
            parallelSerial: attrs.parallel_serial || '',
            cardGrade: attrs.card_grade || '',
            autoGrade: attrs.auto_grade || '',
            signedSurface: attrs.signed_surface || '',
            signatureLocation: attrs.signature_location || '',
            caseIncluded: Boolean(attrs.case_included),
            includedInSale: attrs.included_in_sale || '',
            upc: attrs.upc || '',
            ean: attrs.ean || '',
            framingStatus: item.framing_status || '',
            frameDimensions: attrs.frame_dimensions || '',
            inkColor: attrs.ink_color || '',
            dimensions: attrs.dimensions || '',
            bundleItems: bundleChildren,
            notes: item.condition_notes || item.notes || resolveDefaultConditionNotes(item) || '',
            specs: attrs.specs || '',
            features: attrs.features || ''
          });
          if (aiRes?.html) {
            aiMiddleSection = aiRes.html;
          }
        } catch (aiErr) {
          console.warn('[create-listing] Gemini AI generation warning (falling back to static template):', aiErr.message || aiErr);
        }
      }

      descriptionHtml = sanitizeEbayDescription(generateEbayListingHtml({
        ...item,
        ...attrs,
        included_in_sale: attrs.included_in_sale || (bundleChildren.length > 0 ? `Includes ${[item.item_name, ...bundleChildren.map(b => b.item_name)].join(' + ')}` : ''),
        title: body.title || item.item_name,
        aiGeneratedMiddleSection: aiMiddleSection
      }));
    }

    // 7. Resolve Optimized eBay Title (<= 80 chars)
    let listingTitle = String(body.title || '').trim();
    if (!listingTitle) {
      const generatedCopy = generateEbayCopy(item, {
        ...attrs,
        brand: item.brand,
        category: item.category,
        title: item.item_name
      });
      listingTitle = generatedCopy?.title || item.item_name || 'Authentic Item';
    }

    if (listingTitle.length > 80) {
      const truncated = listingTitle.substring(0, 80);
      const lastSpace = truncated.lastIndexOf(' ');
      listingTitle = (lastSpace > 40 ? truncated.substring(0, lastSpace) : truncated).trim();
    }

    // 8. Shipping details
    const isFreeShipping = body.free_shipping !== undefined
      ? Boolean(body.free_shipping)
      : (item.buyer_shipping_cost == null || item.buyer_shipping_cost === 0);

    const buyerShippingCost = body.shipping_cost !== undefined
      ? Number(body.shipping_cost)
      : (item.buyer_shipping_cost != null ? item.buyer_shipping_cost : 0);

    // 9. Revise existing active listing when ebay_listing_id is present (creates a new listing when none exists)
    const listingPayload = {
      title: listingTitle,
      descriptionHtml,
      price: listingPrice,
      sku: itemSku,
      condition: effectiveCondition || undefined,
      conditionId: rawConditionId || undefined,
      conditionEnum: rawConditionEnum || undefined,
      conditionDescription: bodyConditionDescription || String(item.condition_notes || '').trim() || String(attrs.condition_subheader || '').trim() || undefined,
      conditionPolicyEnums: conditionPolicyEnums.length > 0 ? conditionPolicyEnums : undefined,
      conditionDescriptors: hasBodyDescriptors
        ? sanitizedBodyDescriptors
        : (attrs.condition_descriptors === undefined || attrs.condition_descriptors === null
          ? undefined
          : attrs.condition_descriptors),
      category: item.category,
      categoryId: body.category_id || item.category_id || attrs.category_id,
      imageUrl: pictureUrls[0] || null,
      pictureUrls,
      brand: (attrs.is_custom_jersey || attrs.is_pickguard_guitar) ? '' : cleanBrandValue(item.brand || attrs.brand),
      productType: item.item_subtype || item.category || attrs.product_type,
      sport: item.sport_genre || attrs.sport,
      athlete: item.athlete_person || attrs.athlete,
      team: attrs.team_or_band || '',
      size: attrs.is_wearable ? (attrs.size || '') : '',
      authenticator: item.authenticator || attrs.authenticator,
      authType: item.auth_type || '',
      certNumber: item.cert_number || attrs.cert_number,
      framingStatus: item.framing_status || '',
      color: attrs.color || attrs.colorway || attrs.instrument_finish || '',
      inkColor: attrs.ink_color || '',
      cardYear: attrs.card_year || '',
      cardNumber: attrs.card_number || '',
      cardGrade: attrs.card_grade || '',
      isFreeShipping,
      buyerShippingCost,
      specs: attrs.specs,
      aspects: effectiveAspects
    };

    const existingEbayId = item.ebay_listing_id ? String(item.ebay_listing_id).trim() : '';

    if (pictureUrls.length === 0) {
      return err('At least one item photo is required before publishing to eBay. Add an image to this item and try again.', 400);
    }

    // 9a. Required category aspects gate: fail closed before any eBay call so the 1-Click
    // publish path cannot bypass required Item Specifics captured by the listing modal.
    const guardAspectsAll = mergeAspectsWithDerived(specAspectMap, effectiveAspects);
    if (requiredAspectNames.length > 0) {
      const missingAspects = findMissingRequiredAspects(requiredAspectNames, guardAspectsAll);
      if (missingAspects.length > 0) {
        return err(
          `Missing required eBay item specifics: ${missingAspects.join(', ')}. Fill them in in the Multi-Channel Listing Creator before publishing.`,
          400,
          { code: 'EBAY_ASPECTS_REQUIRED', missing: missingAspects }
        );
      }
    }
    // AI-008 Issue 9: block semantic Sport/Team/League pollution before calling eBay
    const publishSemCheck = enforceWriteTimeAspectSemantics({
      item,
      attrs,
      aspects: guardAspectsAll,
      brandRequired: isBrandRequiredByCategory(item, attrs)
    });
    if (!publishSemCheck.ok) {
      return err(
        `Cannot publish with polluted item specifics: ${publishSemCheck.blockingErrors.map(e => e.message).join(' ')}`,
        409,
        {
          code: 'SEMANTIC_ASPECT_POLLUTION',
          blocking_errors: publishSemCheck.blockingErrors,
          suggested_aspects: publishSemCheck.suggestedAspects
        }
      );
    }
    listingPayload.aspects = publishSemCheck.cleanedAspects;

    const operationId = createOperationId('pub');
    // Audit INTENT before calling eBay Publish API
    await writeSyncAudit(env, {
      operation_id: operationId,
      phase: 'intent',
      user_id: userId,
      item,
      actor,
      operation: SYNC_OPERATIONS.PUBLISH_TO_EBAY,
      direction: 'outpost_to_ebay',
      route: '/api/ebay/create-listing',
      ebay_listing_id: existingEbayId || null,
      idempotency_key: idempotencyKey,
      payload_hash: payloadHash,
      changes: [
        { field: 'title', before: null, after: listingTitle },
        { field: 'current_list_price', before: null, after: listingPrice }
      ],
      result: 'pending',
      reversible: false,
      irreversible_reason: 'Publishing a new eBay listing cannot be undone automatically.'
    });

    let listingResult = null;
    try {
      listingResult = await createEbayListing(env, accessToken, listingPayload);
    } catch (ebayErr) {
      console.error('[create-listing] eBay API publish failed:', ebayErr);
      const ebayErrorObj = extractEbayError(ebayErr);
      await writeSyncAudit(env, {
        operation_id: operationId,
        phase: 'outcome',
        user_id: userId,
        item,
        actor,
        operation: SYNC_OPERATIONS.PUBLISH_TO_EBAY,
        direction: 'outpost_to_ebay',
        route: '/api/ebay/create-listing',
        ebay_listing_id: existingEbayId || null,
        idempotency_key: idempotencyKey,
        payload_hash: payloadHash,
        changes: [
          { field: 'title', before: null, after: listingTitle },
          { field: 'current_list_price', before: null, after: listingPrice }
        ],
        result: 'failed',
        ebay_error: ebayErrorObj,
        reversible: false,
        irreversible_reason: 'Publish failed on eBay.'
      }).catch(() => {});
      const upstreamStatus = Number(ebayErr?.statusCode);
      const status = [400, 409, 422].includes(upstreamStatus) ? upstreamStatus : 502;
      const rawEbayErrors = Array.isArray(ebayErr?.ebayErrors) ? ebayErr.ebayErrors : [];
      const ebayErrors = rawEbayErrors.slice(0, 5).map(entry => {
        const params = Array.isArray(entry?.parameters) ? entry.parameters : [];
        const aspectParam = params.find(p => /^(aspectName|aspect)$/i.test(String(p?.name || '')));
        return {
          errorId: entry?.errorId ?? entry?.code ?? null,
          domain: entry?.domain || null,
          category: entry?.category || null,
          message: entry?.message || '',
          longMessage: entry?.longMessage || '',
          aspectName: aspectParam ? String(aspectParam.value || '').trim() : ''
        };
      });
      return err(
        ebayErr.message || 'Failed to publish listing on eBay.',
        status,
        ebayErrors.length > 0
          ? { code: 'EBAY_PUBLISH_FAILED', operation_id: operationId, details: { ebayErrors } }
          : { code: 'EBAY_PUBLISH_FAILED', operation_id: operationId }
      );
    }

    const newEbayId = listingResult.listing_id;
    const ebayUrl = listingResult.ebay_url;
    const offerId = listingResult.offer_id ? String(listingResult.offer_id) : null;
    const inventorySku = listingResult.inventory_sku || itemSku || null;
    const defaultPromotedRate = body.promoted_rate != null
      ? Number(body.promoted_rate)
      : (item.ebay_promoted_rate != null ? Number(item.ebay_promoted_rate) : 2);
    const safePromotedRate = Number.isFinite(defaultPromotedRate) && defaultPromotedRate >= 0 ? defaultPromotedRate : 2;
    const safeBoostPct = Math.round((safePromotedRate / 100) * 10000) / 10000;

    // Opt-in only: enroll new listing in active eBay Promoted Listings campaign when
    // explicit opt-in (enroll_promoted === true), kill switch enabled, and sell.marketing granted.
    const wantsPromoEnroll = body.enroll_promoted === true;
    const promoActionsEnabled = isPromotionsActionsEnabled(env);
    const hasPromoScope = wantsPromoEnroll && promoActionsEnabled
      ? hasSellMarketingWriteScope(await getStoredEbayScopes(env, userId))
      : false;
    if (wantsPromoEnroll && promoActionsEnabled && hasPromoScope && safePromotedRate > 0 && listingResult.action !== 'revised' && env?.EBAY_CLIENT_ID) {
      try {
        const mktHost = String(env?.EBAY_ENV || '').toLowerCase() === 'sandbox'
          ? 'https://api.sandbox.ebay.com'
          : 'https://api.ebay.com';
        const campRes = await fetch(`${mktHost}/sell/marketing/v1/ad_campaign?limit=25`, {
          headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
          signal: AbortSignal.timeout(15000)
        });
        if (campRes.ok) {
          const campData = await campRes.json().catch(() => ({}));
          const runningCamp = (campData?.campaigns || []).find(
            c => c.campaignStatus === 'RUNNING' && c.fundingStrategy?.fundingModel === 'COST_PER_SALE'
          );
          if (runningCamp?.campaignId) {
            await fetch(`${mktHost}/sell/marketing/v1/ad_campaign/${runningCamp.campaignId}/ad`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
                Accept: 'application/json'
              },
              body: JSON.stringify({
                listingId: String(newEbayId),
                bidPercentage: safePromotedRate.toFixed(1)
              }),
              signal: AbortSignal.timeout(15000)
            }).catch(() => {});
          }
        }
      } catch (_) {}
    }

    // 10. Atomically update D1: auction_items, ebay_active_listings, auction_item_platform_listings
    try {
      await env.DB.batch([
        // Update auction_items
        env.DB.prepare(`
          UPDATE auction_items SET
            ebay_listing_id = ?,
            ebay_offer_id = COALESCE(?, ebay_offer_id),
            ebay_inventory_sku = COALESCE(?, ebay_inventory_sku),
            ebay_offer_synced_at = CASE WHEN ? IS NOT NULL THEN datetime('now') ELSE ebay_offer_synced_at END,
            status = 'Listed',
            listing_status = 'Active',
            platform = 'eBay',
            current_list_price = ?,
            ebay_promoted_rate = COALESCE(ebay_promoted_rate, ?),
            boost_pct = COALESCE(boost_pct, ?),
            date_listed = COALESCE(date_listed, date('now')),
            updated_at = datetime('now')
          WHERE id = ? AND user_id = ?
        `).bind(newEbayId, offerId, inventorySku, offerId, listingPrice, safePromotedRate, safeBoostPct, itemId, userId),

        // Upsert into ebay_active_listings cache
        env.DB.prepare(`
          INSERT INTO ebay_active_listings (
            ebay_listing_id, user_id, sku, title, price, quantity,
            quantity_sold, buyer_shipping_cost, is_free_shipping,
            condition, status, image_url, listing_url, synced_at
          ) VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?, ?, 'Active', ?, ?, datetime('now'))
          ON CONFLICT(ebay_listing_id) DO UPDATE SET
            title = excluded.title,
            price = excluded.price,
            status = excluded.status,
            synced_at = datetime('now')
        `).bind(
          newEbayId,
          userId,
          inventorySku,
          listingTitle,
          listingPrice,
          buyerShippingCost,
          isFreeShipping ? 1 : 0,
          item.condition || 'Active',
          item.image_url || null,
          ebayUrl
        ),

        // Upsert into auction_item_platform_listings
        env.DB.prepare(`
          INSERT INTO auction_item_platform_listings (
            item_id, user_id, platform_name, external_listing_id,
            listing_url, status, synced_at
          ) VALUES (?, ?, 'eBay', ?, ?, 'Listed', datetime('now'))
          ON CONFLICT(item_id, platform_name) DO UPDATE SET
            external_listing_id = excluded.external_listing_id,
            listing_url = excluded.listing_url,
            status = excluded.status,
            synced_at = datetime('now')
        `).bind(
          itemId,
          userId,
          newEbayId,
          ebayUrl
        ),

        // Outcome audit row committed atomically with D1 updates
        buildAuditStatement(env.DB, {
          operation_id: operationId,
          phase: 'outcome',
          user_id: userId,
          item,
          actor,
          operation: SYNC_OPERATIONS.PUBLISH_TO_EBAY,
          direction: 'outpost_to_ebay',
          route: '/api/ebay/create-listing',
          ebay_listing_id: newEbayId,
          ebay_offer_id: offerId,
          ebay_inventory_sku: inventorySku,
          idempotency_key: idempotencyKey,
          payload_hash: payloadHash,
          changes: [
            { field: 'ebay_listing_id', before: existingEbayId || null, after: newEbayId },
            { field: 'title', before: null, after: listingTitle },
            { field: 'current_list_price', before: item.current_list_price, after: listingPrice }
          ],
          result: 'applied',
          reversible: false,
          irreversible_reason: 'Published eBay listing cannot be automatically un-published via undo.'
        })
      ]);
    } catch (dbErr) {
      console.error('[create-listing] D1 persistence error after eBay listing created:', dbErr);
      await writeSyncAudit(env, {
        operation_id: operationId,
        phase: 'outcome',
        user_id: userId,
        item,
        actor,
        operation: SYNC_OPERATIONS.PUBLISH_TO_EBAY,
        direction: 'outpost_to_ebay',
        route: '/api/ebay/create-listing',
        ebay_listing_id: newEbayId,
        ebay_offer_id: offerId,
        ebay_inventory_sku: inventorySku,
        idempotency_key: idempotencyKey,
        payload_hash: payloadHash,
        changes: [
          { field: 'ebay_listing_id', before: existingEbayId || null, after: newEbayId },
          { field: 'title', before: null, after: listingTitle },
          { field: 'current_list_price', before: item.current_list_price, after: listingPrice }
        ],
        result: 'partial',
        ebay_error: { message: dbErr?.message || 'D1 persistence error after eBay listing created' },
        reversible: false,
        irreversible_reason: 'Listing is live on eBay but D1 sync failed; resolve divergence before retrying.'
      }).catch(() => {});
      return ok({
        success: false,
        partial_failure: true,
        operation_id: operationId,
        code: 'D1_SYNC_FAILED',
        listing_id: newEbayId,
        ebay_url: ebayUrl,
        error: `Listing ${newEbayId} was published on eBay, but saving to Outpost D1 failed (${dbErr?.message || 'database error'}). Recorded as partial failure in audit log.`
      }, 500);
    }

    const updatedItem = await env.DB.prepare(
      'SELECT * FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(itemId, userId).first();

    return ok({
      success: true,
      operation: SYNC_OPERATIONS.PUBLISH_TO_EBAY,
      operation_id: operationId,
      direction: 'publish',
      action: listingResult.action || 'created',
      listing_id: newEbayId,
      ebay_url: ebayUrl,
      price: listingResult.price || listingPrice.toFixed(2),
      title: listingResult.title || listingTitle,
      item: updatedItem
    });
  });
}
