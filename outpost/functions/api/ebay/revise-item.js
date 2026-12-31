import { requireAuth, withAuth, ok, err, isValidPrefixedId } from '../../utils/guard.js';
import {
  getEbayUserToken,
  getInventoryItemBySku,
  getInventoryOffersBySku,
  fetchBrowseLiveDescription
} from './tokenHelper.js';
import { hasStoredEbayWriteScope } from '../../utils/ebayScopes.js';
import {
  SYNC_OPERATIONS,
  canonicalizeJson,
  checkDuplicateItemConflicts,
  sha256Hex
} from '../../utils/syncModel.js';
import {
  resolveActor,
  findIdempotentAudit,
  extractIdempotencyKey
} from '../../utils/syncAudit.js';
import {
  normalizeRequestedAspects,
  normalizeAspectsMapForHash,
  normalizePatchForHash,
  parseAttributesObject,
  buildPushPreview,
  executePushWrite
} from '../../utils/syncPreview.js';
import { EBAY_FIELD_LIMITS } from '../../../src/utils/ebayFieldLimits.js';
import { enforceWriteTimeAspectSemantics } from '../../../src/utils/aiGuardrails.js';
import { isBrandRequiredByCategory } from '../../utils/ebayAspects.js';

/**
 * POST /api/ebay/revise-item
 *
 * Push to eBay path for live Sell Inventory listings: title, description, and item aspects.
 * Price, quantity, shipping, category, condition, and photos are push-protected and never
 * written here, and publishOffer is never called.
 *
 * Strict preview_token enforcement:
 *   - dry_run: true => returns unified diff preview + signed 15-min preview_token.
 *   - dry_run: false => idempotency check first, then requires preview_token (400 if missing,
 *     409 with fresh diff if expired, mismatched, or either side drifted since preview).
 *   - Actor (jon_ui / muse_api) is resolved strictly from auth, never from request body.
 */
const ASPECTS_INVALID_ERROR = 'aspects must be an object of aspect name to string or string[] values';

export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const correlation_id = crypto.randomUUID();
    const startedAt = Date.now();
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const actor = resolveActor(request);

    const parsedBody = await request.json().catch(() => ({}));
    const body = parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody) ? parsedBody : {};

    // --- Request shape validation (pure, no I/O) ---
    const itemId = typeof body.item_id === 'string' ? body.item_id.trim() : '';
    if (!itemId) return err('item_id is required', 400);

    const hasTitle = body.title !== undefined || body.ebay_title !== undefined;
    const hasDescription = body.description !== undefined || body.ebay_description !== undefined;
    const hasDescriptionReplace = body.description_replace !== undefined;
    const hasAspects = body.aspects !== undefined || body.ebay_aspects !== undefined;
    const hasCondition = body.condition !== undefined || body.ebay_condition !== undefined;

    if (hasDescription && hasDescriptionReplace) {
      return err('Provide either description or description_replace, not both.', 400);
    }

    let requestedTitle = null;
    if (hasTitle) {
      if (body.title !== undefined && body.ebay_title !== undefined) {
        if (typeof body.title !== 'string' || typeof body.ebay_title !== 'string') {
          return err(`title must be 1-${EBAY_FIELD_LIMITS.title} characters`, 400);
        }
        if (body.title.trim() !== body.ebay_title.trim()) {
          return err('Conflicting values provided for title and ebay_title.', 400);
        }
      }
      const rawTitle = body.title !== undefined ? body.title : body.ebay_title;
      if (typeof rawTitle !== 'string') return err(`title must be 1-${EBAY_FIELD_LIMITS.title} characters`, 400);
      requestedTitle = rawTitle.trim();
      if (requestedTitle.length < 1 || requestedTitle.length > EBAY_FIELD_LIMITS.title) {
        return err(`title must be 1-${EBAY_FIELD_LIMITS.title} characters`, 400);
      }
    }

    let requestedCondition = null;
    if (hasCondition) {
      if (body.condition !== undefined && body.ebay_condition !== undefined) {
        if (typeof body.condition !== 'string' || typeof body.ebay_condition !== 'string') {
          return err(`condition must be a string`, 400);
        }
        if (body.condition.trim() !== body.ebay_condition.trim()) {
          return err('Conflicting values provided for condition and ebay_condition.', 400);
        }
      }
      const rawCondition = body.condition !== undefined ? body.condition : body.ebay_condition;
      if (typeof rawCondition !== 'string') return err(`condition must be a string`, 400);
      requestedCondition = rawCondition.trim();
      if (!requestedCondition) return err('condition must not be empty', 400);
    }

    let requestedDescription = null;
    if (hasDescription) {
      if (body.description !== undefined && body.ebay_description !== undefined) {
        if (typeof body.description !== 'string' || typeof body.ebay_description !== 'string') {
          return err('description must be a string', 400);
        }
        if (body.description !== body.ebay_description) {
          return err('Conflicting values provided for description and ebay_description.', 400);
        }
      }
      const rawDesc = body.description !== undefined ? body.description : body.ebay_description;
      if (typeof rawDesc !== 'string') return err('description must be a string', 400);
      requestedDescription = rawDesc;
    }

    let replacePairs = null;
    if (hasDescriptionReplace) {
      if (!Array.isArray(body.description_replace)) {
        return err('description_replace must be an array of { find, replace } pairs', 400);
      }
      for (let i = 0; i < body.description_replace.length; i++) {
        const pair = body.description_replace[i];
        const validPair = Boolean(pair) && typeof pair === 'object' && !Array.isArray(pair) &&
          typeof pair.find === 'string' && pair.find.length > 0 &&
          typeof pair.replace === 'string';
        if (!validPair) {
          return err(`description_replace[${i}] must have a non-empty string find and a string replace`, 400);
        }
      }
      replacePairs = body.description_replace.map(pair => ({ find: pair.find, replace: pair.replace }));
    }

    let requestedAspects = null;
    if (hasAspects) {
      let normCanon = null;
      let normAlias = null;
      if (body.aspects !== undefined) {
        normCanon = normalizeRequestedAspects(body.aspects);
        if (!normCanon) return err(ASPECTS_INVALID_ERROR, 400);
      }
      if (body.ebay_aspects !== undefined) {
        normAlias = normalizeRequestedAspects(body.ebay_aspects);
        if (!normAlias) return err(ASPECTS_INVALID_ERROR, 400);
      }
      if (normCanon && normAlias) {
        if (canonicalizeJson(normalizeAspectsMapForHash(normCanon)) !== canonicalizeJson(normalizeAspectsMapForHash(normAlias))) {
          return err('Conflicting values provided for aspects and ebay_aspects.', 400);
        }
      }
      requestedAspects = normCanon || normAlias;
    }

    if (!hasTitle && !hasDescription && !hasDescriptionReplace && !hasAspects && !hasCondition) {
      return err('No revision fields supplied: provide at least one of title, description, description_replace, aspects, or condition.', 400);
    }

    const dryRun = body.dry_run === true;
    const previewToken = typeof body.preview_token === 'string' ? body.preview_token.trim() : '';
    const idempotencyKey = extractIdempotencyKey(request, body);

    const patch = {};
    if (hasTitle) patch.title = requestedTitle;
    if (hasDescription) patch.description = requestedDescription;
    if (hasDescriptionReplace) patch.description_replace = replacePairs;
    if (hasAspects) patch.aspects = requestedAspects;
    if (hasCondition) patch.condition = requestedCondition;

    const payloadHash = await sha256Hex({
      direction: 'push',
      item_id: itemId,
      patch: normalizePatchForHash(patch)
    });

    // Strict idempotency replay check BEFORE token/live eBay calls so repeating an applied push is always a clean no-op
    if (!dryRun && idempotencyKey) {
      const idem = await findIdempotentAudit(env, payload.userId, SYNC_OPERATIONS.PUSH_TO_EBAY, idempotencyKey, payloadHash);
      if (idem.status === 'mismatch') {
        return ok({
          success: false,
          code: 'IDEMPOTENCY_KEY_CONFLICT',
          error: 'idempotency_key was already used with a different payload.',
          operation_id: idem.row.operation_id
        }, 409);
      }
      if (idem.status === 'replay') {
        return ok({
          success: true,
          operation: SYNC_OPERATIONS.PUSH_TO_EBAY,
          direction: 'push',
          dry_run: false,
          no_changes: true,
          idempotent_replay: true,
          operation_id: idem.row.operation_id,
          item_id: itemId,
          changed: [],
          d1_updated: false,
          message: 'No changes required: idempotent replay of an already-applied Push to eBay.'
        });
      }
      if (idem.status === 'in_progress') {
        return ok({
          success: false,
          code: 'OPERATION_IN_PROGRESS',
          error: 'A Push to eBay with this idempotency key is pending without an outcome. Verify live eBay before retrying.',
          operation_id: idem.row.operation_id
        }, 409);
      }
    }

    // --- Owner-scoped item lookup ---
    if (!isValidPrefixedId(itemId, 'item')) return err('Item not found', 404);

    const item = await env.DB.prepare(
      'SELECT * FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(itemId, payload.userId).first();
    if (!item) return err('Item not found', 404);

    // --- Preconditions ---
    if (item.status !== 'Listed') {
      return ok({
        success: false,
        error: `Item status is "${item.status}"; Push to eBay (revise-item) requires status "Listed".`,
        code: 'ITEM_NOT_LISTED',
        field: 'status'
      }, 409);
    }

    const ebayListingId = String(item.ebay_listing_id || '').trim();
    const ebayInventorySku = String(item.ebay_inventory_sku || '').trim();
    const ebayOfferId = String(item.ebay_offer_id || '').trim();
    const missingFields = [];
    if (!ebayListingId) missingFields.push('ebay_listing_id');
    if (!ebayInventorySku) missingFields.push('ebay_inventory_sku');
    if (!ebayOfferId) missingFields.push('ebay_offer_id');
    if (missingFields.length > 0) {
      return ok({
        success: false,
        error: `Item is missing required eBay link fields: ${missingFields.join(', ')}`,
        code: 'EBAY_LINK_FIELDS_MISSING',
        missing_fields: missingFields
      }, 409);
    }

    // Duplicate record guard
    const dupCheck = await checkDuplicateItemConflicts(env.DB, payload.userId, item);
    if (dupCheck.blocked && !dryRun) {
      return ok({
        success: false,
        code: 'DUPLICATE_RECORD_BLOCKED',
        error: dupCheck.conflicts.map(c => c.message).join(' '),
        conflicts: dupCheck.conflicts
      }, 409);
    }

    // --- eBay auth + write-scope preflight ---
    let accessToken;
    try {
      accessToken = await getEbayUserToken(env, payload.userId);
    } catch (e) {
      console.error('[revise-item] eBay authentication failed:', e);
      if (e?.statusCode === 503) return err(e.message, 503);
      return err('eBay authentication failed. Please reconnect your eBay account.', 401);
    }

    if (!(await hasStoredEbayWriteScope(env, payload.userId))) {
      return ok({
        success: false,
        error: 'eBay write permission required. Please reconnect eBay in Settings > Integrations.',
        code: 'EBAY_WRITE_SCOPE_REQUIRED'
      }, 403);
    }

    // Require preview_token strictly on live calls after preconditions (zero eBay API calls on missing token)
    if (!dryRun && !previewToken) {
      return ok({
        success: false,
        code: 'PREVIEW_TOKEN_MISSING',
        error: 'preview_token is required for live Push to eBay calls. Run POST /api/ebay/revise-item with dry_run: true first to inspect the diff and obtain a preview_token.'
      }, 400);
    }

    // --- Live read phase (GET only; re-fetched on every dry_run AND every apply) ---
    let liveInventory = null;
    let liveOffers = [];
    try {
      liveInventory = await getInventoryItemBySku(env, accessToken, ebayInventorySku);
      liveOffers = await getInventoryOffersBySku(env, accessToken, ebayInventorySku);
    } catch (e) {
      console.error('[revise-item] eBay read failed:', e?.message || e);
      const statusCode = Number(e?.statusCode || 0) || null;
      const ebayErrors = Array.isArray(e?.ebayErrors) ? e.ebayErrors : [];
      const message = String(e?.message || 'eBay API request failed');
      let httpStatus = 502;
      if (e?.isTimeout || statusCode === 504) httpStatus = 504;
      else if (statusCode === 400 || statusCode === 409 || statusCode === 422 || statusCode === 429) httpStatus = statusCode;
      return ok({
        success: false,
        error: message,
        code: 'EBAY_API_ERROR',
        ebay_http_status: statusCode,
        ebay_errors: ebayErrors
      }, httpStatus);
    }

    if (!liveInventory || typeof liveInventory !== 'object') {
      return ok({
        success: false,
        error: `eBay inventory item for SKU "${ebayInventorySku}" was not found. Pull from eBay or migrate the listing first.`,
        code: 'EBAY_INVENTORY_ITEM_NOT_FOUND'
      }, 409);
    }

    const liveOffer = (Array.isArray(liveOffers) ? liveOffers : [])
      .find(o => String(o?.offerId) === ebayOfferId) || null;
    if (!liveOffer) {
      return ok({
        success: false,
        error: `eBay offer ${ebayOfferId} for SKU "${ebayInventorySku}" was not found.`,
        code: 'EBAY_OFFER_NOT_FOUND'
      }, 409);
    }

    const liveOfferListingId = String(liveOffer?.listing?.listingId || '').trim();
    if (liveOfferListingId && liveOfferListingId !== ebayListingId) {
      return ok({
        success: false,
        error: `eBay offer ${ebayOfferId} is linked to listing ${liveOfferListingId}, which does not match the item's listing ID ${ebayListingId}.`,
        code: 'EBAY_LISTING_ID_MISMATCH'
      }, 409);
    }

    // --- Unified preview diff ---
    const sellOfferDescMissing = !(typeof liveOffer?.listingDescription === 'string' && liveOffer.listingDescription.trim());
    const sellInvDescMissing = !(typeof liveInventory?.product?.description === 'string' && liveInventory.product.description.trim());
    let browseLiveDesc = null;
    if ((hasDescription || hasDescriptionReplace) && sellOfferDescMissing && sellInvDescMissing && ebayListingId) {
      const browseRes = await fetchBrowseLiveDescription(env, ebayListingId, { correlationId: correlation_id });
      browseLiveDesc = browseRes?.description || null;
    }
    const confirmDescReplace = Boolean(body.confirm_description_replacement);

    const preview = await buildPushPreview({
      env,
      userId: payload.userId,
      actor,
      item,
      liveInventory,
      liveOffer,
      patch,
      browseLiveDescription: browseLiveDesc,
      confirmDescriptionReplacement: confirmDescReplace
    });

    if (preview.revise_diff.description.changed && preview.revise_diff.description.to_length === 0) {
      return err('description must be at least 1 character', 400);
    }

    const changed = [];
    if (preview.revise_diff.title.from !== preview.revise_diff.title.to) changed.push('title');
    if (preview.revise_diff.description.changed) changed.push('description');
    if (preview.changed_fields.some(f => f.field === 'aspects')) changed.push('aspects');
    if (preview.changed_fields.some(f => f.field === 'condition')) changed.push('condition');

    const basePayload = {
      success: true,
      correlation_id,
      operation: SYNC_OPERATIONS.PUSH_TO_EBAY,
      direction: 'push',
      actor,
      item_id: item.id,
      ebay_listing_id: ebayListingId,
      ebay_offer_id: ebayOfferId,
      ebay_inventory_sku: ebayInventorySku,
      changed,
      diff: preview.revise_diff,
      fields: preview.fields,
      changed_fields: preview.changed_fields,
      unchanged_fields: preview.unchanged_fields,
      risk_flags: preview.risk_flags,
      blocked_by_duplicate: preview.blocked_by_duplicate,
      duplicate_conflicts: preview.duplicate_conflicts,
      confirm_summary: preview.confirm_summary,
      preview_token: preview.preview_token,
      payload_hash: preview.payload_hash,
      description_matches: preview.description_matches,
      warnings: preview.warnings,
      aspects_merged: preview.aspects_merged
    };

    if (dryRun || changed.length === 0) {
      console.log(JSON.stringify({
        scope: 'ebay_sync',
        correlation_id,
        route: '/api/ebay/revise-item',
        direction: 'push',
        actor,
        item_id: item.id,
        selected_fields: changed,
        outcome: changed.length === 0 ? 'no_changes' : 'dry_run',
        duration_ms: Date.now() - startedAt
      }));
      return ok({
        ...basePayload,
        dry_run: dryRun,
        no_changes: changed.length === 0,
        d1_updated: false,
        ebay: {
          inventory_item: liveInventory,
          offer: liveOffer,
          snapshot: null,
          snapshot_error: null
        },
        message: changed.length === 0
          ? 'No changes required: live eBay state already matches the requested revision.'
          : preview.confirm_summary
      });
    }

    // AI-008 Issue 9: block polluted Sport/Team/League aspects before live revise write
    if (changed.includes('aspects') && preview.aspects_merged && typeof preview.aspects_merged === 'object') {
      const attrsParsed = parseAttributesObject(item.attributes);
      const semCheck = enforceWriteTimeAspectSemantics({
        item,
        attrs: attrsParsed.value || {},
        aspects: preview.aspects_merged,
        brandRequired: isBrandRequiredByCategory(item, attrsParsed.value || {})
      });
      if (!semCheck.ok) {
        return ok({
          success: false,
          code: 'SEMANTIC_ASPECT_POLLUTION',
          blocking_errors: semCheck.blockingErrors,
          suggested_aspects: semCheck.suggestedAspects,
          error: `Polluted aspects blocked from revise: ${semCheck.blockingErrors.map(e => e.message).join(' ')}`
        }, 409);
      }
    }

    if (changed.includes('description') && sellOfferDescMissing && sellInvDescMissing && !confirmDescReplace) {
      return ok({
        success: false,
        code: 'DESCRIPTION_REPLACEMENT_CONFIRM_REQUIRED',
        field: 'description',
        error: browseLiveDesc
          ? 'Sell Inventory API omitted listingDescription. Confirm the side-by-side replacement preview before pushing description.'
          : 'Not returned by eBay API. Confirm the side-by-side replacement preview before replacing the live listing description.',
        unchanged_note: `Outpost and live eBay listing #${ebayListingId} were not changed.`,
        next_step: 'Review the side-by-side description comparison and pass confirm_description_replacement: true with a fresh preview_token.'
      }, 409);
    }

    // --- Live write via shared executePushWrite (verifies preview_token against live hashes!) ---
    const pushResult = await executePushWrite({
      env,
      userId: payload.userId,
      actor,
      item,
      accessToken,
      liveInventory,
      liveOffer,
      ebayListingId,
      ebayOfferId,
      ebayInventorySku,
      selectedFields: changed,
      patch,
      previewToken,
      payloadHash: preview.payload_hash,
      idempotencyKey,
      route: '/api/ebay/revise-item',
      operation: SYNC_OPERATIONS.PUSH_TO_EBAY,
      descriptionMatches: preview.description_matches,
      warnings: preview.warnings,
      browseLiveDescription: browseLiveDesc
    });

    if (!pushResult.ok) {
      if (pushResult.httpStatus === 409 && ['STALE_PREVIEW', 'PREVIEW_TOKEN_EXPIRED', 'PREVIEW_TOKEN_MISMATCH', 'PREVIEW_TOKEN_INVALID'].includes(pushResult.code)) {
        return ok({
          success: false,
          code: pushResult.code,
          mismatch_component: pushResult.mismatch_component || null,
          error: pushResult.error,
          diff: preview.revise_diff,
          fields: preview.fields,
          preview_token: preview.preview_token,
          fresh_preview: preview
        }, 409);
      }
      return ok({
        success: false,
        status: pushResult.status || 'failed',
        operation_id: pushResult.operation_id || null,
        error: pushResult.error,
        code: pushResult.code,
        ebay_http_status: pushResult.ebay_http_status || null,
        ebay_errors: pushResult.ebay_errors || [],
        applied_fields: pushResult.applied_fields || [],
        failed_fields: pushResult.failed_fields || [],
        unpersisted_fields: pushResult.unpersisted_fields || [],
        per_field_status: pushResult.per_field_status || {},
        retry_guidance: pushResult.retry_guidance || []
      }, pushResult.httpStatus || 502);
    }

    const reviseStatus = pushResult.no_changes
      ? 'no_changes'
      : (pushResult.status === 'partial' || (pushResult.failed_fields || []).length > 0 || (pushResult.unpersisted_fields || []).length > 0
        ? 'partial'
        : 'applied');

    console.log(JSON.stringify({
      scope: 'ebay_sync',
      correlation_id,
      route: '/api/ebay/revise-item',
      direction: 'push',
      actor,
      item_id: item.id,
      selected_fields: changed,
      outcome: reviseStatus,
      duration_ms: Date.now() - startedAt
    }));

    return ok({
      ...basePayload,
      status: reviseStatus,
      partial: reviseStatus === 'partial',
      operation_id: pushResult.operation_id,
      dry_run: false,
      no_changes: pushResult.no_changes,
      d1_updated: pushResult.d1_updated,
      applied_fields: pushResult.applied_fields || [],
      failed_fields: pushResult.failed_fields || [],
      unpersisted_fields: pushResult.unpersisted_fields || [],
      per_field_status: pushResult.per_field_status || {},
      retry_guidance: pushResult.retry_guidance || [],
      warnings: pushResult.warnings,
      ebay: {
        inventory_item: pushResult.inventory,
        offer: pushResult.offer,
        snapshot: pushResult.snapshot,
        snapshot_error: pushResult.snapshot_error
      },
      message: pushResult.no_changes
        ? 'No changes required: live eBay state already matches the requested revision.'
        : (reviseStatus === 'partial'
          ? `Partial Push to eBay on listing ${ebayListingId}: applied [${(pushResult.applied_fields || []).join(', ')}], failed/unpersisted [${[...(pushResult.failed_fields || []).map(f => f.field), ...(pushResult.unpersisted_fields || []).map(u => u.field)].join(', ')}].`
          : `Push to eBay: Revised ${changed.join(', ')} on eBay listing ${ebayListingId}`)
    }, reviseStatus === 'partial' ? 207 : 200);
  });
}
