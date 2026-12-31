import { requireAuth, withAuth, ok, err, isValidPrefixedId } from '../../utils/guard.js';
import { getEbayUserToken, fetchBrowseLiveDescription } from './tokenHelper.js';
import { hasStoredEbayWriteScope } from '../../utils/ebayScopes.js';
import {
  SYNC_OPERATIONS,
  OUTPOST_ONLY_SET,
  canonicalizeSelectedFields,
  checkDuplicateItemConflicts,
  sha256Hex,
  verifyPreviewToken,
  valuesEqual
} from '../../utils/syncModel.js';
import {
  resolveActor,
  createOperationId,
  buildAuditStatement,
  findIdempotentAudit,
  extractIdempotencyKey
} from '../../utils/syncAudit.js';
import {
  SNAPSHOT_FIELDS,
  advanceBaselineSafe,
  normalizeSnapshotFieldValue,
  getHashPayloadForField,
  valuesEqualNormalized
} from '../../utils/syncSnapshot.js';
import { canonicalizeJson } from '../../utils/syncModel.js';
import {
  detectPlaceholderInCopyWhenCertExists,
  evaluateDescriptionDowngrade,
  enforceWriteTimeAspectSemantics,
  isPullPendingReviewRequired
} from '../../../src/utils/aiGuardrails.js';
import { detectAspectValueCorruption } from '../../../src/utils/ebayAspectsForm.js';
import { isBrandRequiredByCategory } from '../../utils/ebayAspects.js';
import { supersedeReconcileItemAfterApply } from './reconcile-inventory.js';
import { runAttentionDetection } from '../../utils/attentionEngine.js';
import {
  parseAttributesObject,
  buildOutpostComparableState,
  buildEbayComparableState,
  fetchLiveEbayState,
  computeSideHashes,
  buildPullPreview,
  buildPushPreview,
  executePushWrite,
  extractPushPatchFromBody,
  resolveCanonicalPushPatch,
  normalizePatchForHash,
  PULL_ALLOWED_DIRECT_FIELDS
} from '../../utils/syncPreview.js';

/**
 * Builds D1 UPDATE statements to apply selected Pull or Undo-Pull field changes
 * strictly without touching any Outpost-only fields.
 */
export function buildOutpostFieldUpdateStatements(db, userId, item, attrsParsed, fieldValuesMap) {
  const columnUpdates = [];
  const columnBinds = [];
  const nextAttrs = { ...(attrsParsed.value || {}) };
  let attrsChanged = false;
  let primaryImgToSync = null;
  let galleryUrlsToSync = null;

  for (const [field, val] of Object.entries(fieldValuesMap)) {
    if (OUTPOST_ONLY_SET.has(field)) continue;
    if (field === 'listing_status') {
      columnUpdates.push('listing_status = ?');
      columnBinds.push(val ?? null);
    } else if (field === 'quantity') {
      columnUpdates.push('quantity = ?');
      columnBinds.push(val != null ? Number(val) : null);
    } else if (field === 'ebay_offer_id') {
      columnUpdates.push('ebay_offer_id = ?');
      columnBinds.push(val ?? null);
    } else if (field === 'ebay_listing_id') {
      columnUpdates.push('ebay_listing_id = ?');
      columnBinds.push(val ?? null);
    } else if (field === 'ebay_inventory_sku') {
      columnUpdates.push('ebay_inventory_sku = ?');
      columnBinds.push(val ?? null);
    } else if (field === 'ebay_promoted_rate') {
      const rate = val != null ? Number(val) : 0;
      columnUpdates.push('ebay_promoted_rate = ?');
      columnBinds.push(rate);
      columnUpdates.push('boost_pct = ?');
      columnBinds.push(rate > 0 ? rate / 100 : 0);
    } else if (field === 'boost_pct') {
      columnUpdates.push('boost_pct = ?');
      columnBinds.push(val != null ? Number(val) : 0);
    } else if (field === 'condition') {
      columnUpdates.push('item_condition = ?');
      columnBinds.push(val ?? null);
    } else if (field === 'cert_number') {
      columnUpdates.push('cert_number = ?');
      columnBinds.push(val ?? null);
    } else if (field === 'authenticator') {
      columnUpdates.push('authenticator = ?');
      columnBinds.push(val ?? null);
    } else if (field === 'athlete_person') {
      columnUpdates.push('athlete_person = ?');
      columnBinds.push(val ?? null);
    } else if (field === 'sport_genre') {
      columnUpdates.push('sport_genre = ?');
      columnBinds.push(val ?? null);
    } else if (field === 'current_list_price') {
      columnUpdates.push('current_list_price = ?');
      columnBinds.push(val != null ? Number(val) : null);
    } else if (field === 'buyer_shipping_cost') {
      columnUpdates.push('buyer_shipping_cost = ?');
      columnBinds.push(val != null ? Number(val) : 0);
    } else if (field === 'title') {
      nextAttrs.ebay_title = val ?? null;
      attrsChanged = true;
    } else if (field === 'subtitle') {
      nextAttrs.ebay_subtitle = val != null && String(val).trim() !== '' ? String(val).trim() : null;
      attrsChanged = true;
    } else if (field === 'description') {
      nextAttrs.ebay_description = val ?? null;
      attrsChanged = true;
    } else if (field === 'condition_description') {
      columnUpdates.push('condition_notes = ?');
      columnBinds.push(val != null && String(val).trim() !== '' ? String(val).trim() : null);
    } else if (field === 'aspects') {
      nextAttrs.ebay_aspects = val ?? null;
      attrsChanged = true;
    } else if (field === 'category_id') {
      nextAttrs.category_id = val ?? null;
      attrsChanged = true;
    } else if (field === 'size') {
      nextAttrs.size = val ?? null;
      attrsChanged = true;
    } else if (field === 'image_urls') {
      const urls = Array.isArray(val) ? val.filter(Boolean) : [];
      nextAttrs.image_urls = urls;
      if (urls[0]) nextAttrs.ebay_image_url = urls[0];
      primaryImgToSync = urls[0] || null;
      galleryUrlsToSync = urls;
      attrsChanged = true;
      columnUpdates.push('image_url = ?');
      columnBinds.push(urls[0] || null);
    }
  }

  if (attrsChanged && attrsParsed.ok) {
    columnUpdates.push('attributes = ?');
    columnBinds.push(JSON.stringify(nextAttrs));
  }

  const stmts = [];
  if (columnUpdates.length > 0) {
    columnUpdates.push("updated_at = datetime('now')");
    const updateSql = 'UPDATE auction_items SET ' + columnUpdates.join(', ') + ' WHERE id = ? AND user_id = ?';
    stmts.push(
      db.prepare(updateSql).bind(...columnBinds, item.id, userId)
    );
  }
  if (galleryUrlsToSync && primaryImgToSync) {
    stmts.push(
      db.prepare(
        `INSERT INTO auction_item_images (item_id, user_id, sort_order, image_url, is_primary)
         VALUES (?, ?, 0, ?, 1)
         ON CONFLICT(item_id, sort_order) DO UPDATE SET image_url = excluded.image_url, is_primary = 1`
      ).bind(item.id, userId, primaryImgToSync)
    );
  }
  return stmts;
}

/**
 * POST /api/ebay/sync-apply
 *
 * Applies a previously previewed Pull from eBay or Push to eBay operation.
 * Requirements enforced:
 *   - preview_token is mandatory (400 if missing).
 *   - Re-fetches BOTH Outpost and live eBay state and verifies token hashes (409 + fresh diff if stale).
 *   - Checks idempotency_key scoped by user + operation + idempotency_key (+ payload_hash mismatch => 409).
 *   - Blocks pull and push on duplicate cert, listing ID, or SKU.
 *   - Never overwrites Outpost-only fields on pull.
 *   - Never auto-creates or deletes sales.
 *   - Writes intent + outcome audit records for eBay pushes; atomic D1 batch + audit for pulls.
 */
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

    const itemId = typeof body.item_id === 'string' ? body.item_id.trim() : '';
    const direction = typeof body.direction === 'string' ? body.direction.trim().toLowerCase() : '';
    const previewToken = typeof body.preview_token === 'string' ? body.preview_token.trim() : '';
    const idempotencyKey = extractIdempotencyKey(request, body);
    const logApply = (outcome, fields = []) => {
      console.log(JSON.stringify({
        scope: 'ebay_sync',
        correlation_id,
        route: '/api/ebay/sync-apply',
        direction: direction || null,
        actor,
        item_id: itemId || null,
        selected_fields: fields,
        outcome,
        duration_ms: Date.now() - startedAt
      }));
    };

    if (!itemId) return err('item_id is required', 400);
    if (direction !== 'pull' && direction !== 'push') {
      return err('direction must be "pull" or "push"', 400);
    }
    if (!previewToken) {
      return ok({
        success: false,
        code: 'PREVIEW_TOKEN_MISSING',
        error: 'preview_token is required. Call POST /api/ebay/sync-preview first.'
      }, 400);
    }
    if (!isValidPrefixedId(itemId, 'item')) return err('Item not found', 404);

    const selectedFields = canonicalizeSelectedFields(body.selected_fields) || [];

    const operation = direction === 'pull' ? SYNC_OPERATIONS.PULL_FROM_EBAY : SYNC_OPERATIONS.PUSH_TO_EBAY;

    // Validate explicit patch for push (supports description/ebay_description, aspects/ebay_aspects, title/ebay_title, price/current_list_price)
    let explicitPatch = {};
    if (direction === 'push') {
      const parsedPatch = extractPushPatchFromBody(body);
      if (!parsedPatch.ok) return err(parsedPatch.error, 400);
      explicitPatch = parsedPatch.patch;
    }

    const item = await env.DB.prepare(
      'SELECT * FROM auction_items WHERE id = ? AND user_id = ?'
    ).bind(itemId, payload.userId).first();
    if (!item) return err('Item not found', 404);

    const attrsParsed = parseAttributesObject(item.attributes);
    const outpostState = buildOutpostComparableState(item, attrsParsed.value);
    const effectivePatch = direction === 'push'
      ? resolveCanonicalPushPatch({ selectedFields, explicitPatch, outpostState })
      : {};

    const payloadHash = direction === 'pull'
      ? await sha256Hex({ direction: 'pull', selected_fields: selectedFields })
      : await sha256Hex({ direction: 'push', item_id: itemId, patch: normalizePatchForHash(effectivePatch) });

    // Idempotency check BEFORE external calls
    if (idempotencyKey) {
      const idem = await findIdempotentAudit(env, payload.userId, operation, idempotencyKey, payloadHash);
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
          no_changes: true,
          idempotent_replay: true,
          operation_id: idem.row.operation_id,
          previous_result: idem.row.result,
          message: 'Idempotent replay: operation already applied with this idempotency key.'
        });
      }
      if (idem.status === 'in_progress') {
        return ok({
          success: false,
          code: 'OPERATION_IN_PROGRESS',
          error: 'An operation with this idempotency key has a pending intent record without an outcome. Verify live eBay state before retrying.',
          operation_id: idem.row.operation_id
        }, 409);
      }
    }

    // Duplicate record guard (blocks pull and push)
    const dupCheck = await checkDuplicateItemConflicts(env.DB, payload.userId, item);
    if (dupCheck.blocked) {
      return ok({
        success: false,
        code: 'DUPLICATE_RECORD_BLOCKED',
        error: dupCheck.conflicts.map(c => c.message).join(' '),
        conflicts: dupCheck.conflicts
      }, 409);
    }

    let accessToken;
    try {
      accessToken = await getEbayUserToken(env, payload.userId);
    } catch (e) {
      if (e?.statusCode === 503) return err(e.message, 503);
      return err('eBay authentication failed. Please reconnect your eBay account.', 401);
    }

    if (direction === 'push' && !(await hasStoredEbayWriteScope(env, payload.userId))) {
      return ok({
        success: false,
        error: 'eBay write permission required. Please reconnect eBay in Settings > Integrations.',
        code: 'EBAY_WRITE_SCOPE_REQUIRED'
      }, 403);
    }

    // Re-fetch live eBay state (preview alone is never trusted!)
    let liveState;
    try {
      liveState = await fetchLiveEbayState(env, accessToken, item);
    } catch (e) {
      const status = e?.isTimeout || e?.statusCode === 504 ? 504 : (e?.statusCode === 429 ? 429 : 502);
      return ok({
        success: false,
        error: e?.message || 'Failed to fetch live eBay listing state.',
        code: 'EBAY_API_ERROR',
        ebay_http_status: e?.statusCode || null,
        ebay_errors: Array.isArray(e?.ebayErrors) ? e.ebayErrors : []
      }, status);
    }

    if (!liveState.liveInventory && !liveState.liveOffer) {
      return ok({
        success: false,
        code: 'EBAY_INVENTORY_ITEM_NOT_FOUND',
        error: 'Live eBay inventory item or offer could not be found.'
      }, 409);
    }

    if (direction === 'pull') {
      // AI-008 Issue 20: Pending review guard (including BottleBuddies OP-261023-JMXA)
      if (isPullPendingReviewRequired(item, attrsParsed?.value || {}) && body.acknowledge_pending_review !== true) {
        return ok({
          success: false,
          code: 'PULL_PENDING_REVIEW_REQUIRED',
          sku: item.sku || null,
          error: `Pull blocked: item ${item.sku || item.id} requires explicit manual review acknowledgement before pulling from eBay.`
        }, 409);
      }
      const ebayState = buildEbayComparableState(liveState.liveInventory, liveState.liveOffer);
      const { outpostHash, ebayHash } = await computeSideHashes(outpostState, ebayState);

      const verified = await verifyPreviewToken(env, previewToken, {
        user_id: payload.userId,
        item_id: item.id,
        actor,
        direction: 'pull',
        operation: SYNC_OPERATIONS.PULL_FROM_EBAY,
        payload_hash: payloadHash,
        selected_fields: selectedFields,
        outpost_hash: outpostHash,
        ebay_hash: ebayHash
      });

      if (!verified.ok) {
        const freshPreview = await buildPullPreview({
          env,
          userId: payload.userId,
          actor,
          item,
          liveInventory: liveState.liveInventory,
          liveOffer: liveState.liveOffer,
          selectedFields
        });
        return ok({
          success: false,
          code: verified.code,
          mismatch_component: verified.mismatch_component || null,
          error: verified.error,
          diff: freshPreview.fields,
          preview_token: freshPreview.preview_token,
          fresh_preview: freshPreview
        }, 409);
      }

      // Filter strictly to allowed non-Outpost-only fields
      const blockedOutpostFields = selectedFields.filter(f => OUTPOST_ONLY_SET.has(f));
      if (blockedOutpostFields.length > 0) {
        return err(`Cannot pull Outpost-only protected field(s): ${blockedOutpostFields.join(', ')}`, 400);
      }

      const fieldValuesMap = {};
      const changes = [];
      for (const field of selectedFields) {
        if (!PULL_ALLOWED_DIRECT_FIELDS.has(field)) continue;
        const before = outpostState[field] ?? null;
        const after = ebayState[field] ?? null;
        if (valuesEqualNormalized(field, before, after)) continue;
        fieldValuesMap[field] = after;
        changes.push({ field, before, after });
      }

      const operationId = createOperationId('pull');
      if (changes.length === 0) {
        await env.DB.batch([
          buildAuditStatement(env.DB, {
            operation_id: operationId,
            phase: 'single',
            user_id: payload.userId,
            item,
            actor,
            operation: SYNC_OPERATIONS.PULL_FROM_EBAY,
            direction: 'ebay_to_outpost',
            route: '/api/ebay/sync-apply',
            preview_token: previewToken,
            idempotency_key: idempotencyKey,
            payload_hash: payloadHash,
            changes: [],
            result: 'no_changes',
            reversible: false,
            irreversible_reason: 'No fields changed'
          })
        ]);
        const convergedPullUpdates = [];
        for (const field of selectedFields) {
          if (!SNAPSHOT_FIELDS.includes(field)) continue;
          const normO = getHashPayloadForField(field, normalizeSnapshotFieldValue(field, outpostState[field]));
          const normE = getHashPayloadForField(field, normalizeSnapshotFieldValue(field, ebayState[field]));
          if (canonicalizeJson(normO) === canonicalizeJson(normE)) {
            convergedPullUpdates.push({ field, outpostValue: outpostState[field], ebayValue: ebayState[field] });
          }
        }
        if (convergedPullUpdates.length > 0) {
          await advanceBaselineSafe(env.DB, payload.userId, item, convergedPullUpdates, operationId, ebayState._fetch_meta || null);
        }
        await supersedeReconcileItemAfterApply(env.DB, payload.userId, {
          itemId: item.id,
          appliedFields: selectedFields,
          applyStatus: 'no_changes',
          operationId
        }).catch(() => {});
        return ok({
          success: true,
          operation_id: operationId,
          no_changes: true,
          changed: [],
          message: 'No changes required: Outpost already matches the selected eBay fields.'
        });
      }

      const updateStmts = buildOutpostFieldUpdateStatements(env.DB, payload.userId, item, attrsParsed, fieldValuesMap);
      updateStmts.push(
        buildAuditStatement(env.DB, {
          operation_id: operationId,
          phase: 'single',
          user_id: payload.userId,
          item,
          actor,
          operation: SYNC_OPERATIONS.PULL_FROM_EBAY,
          direction: 'ebay_to_outpost',
          route: '/api/ebay/sync-apply',
          ebay_listing_id: ebayState.ebay_listing_id || item.ebay_listing_id,
          ebay_offer_id: ebayState.ebay_offer_id || item.ebay_offer_id,
          ebay_inventory_sku: ebayState.ebay_inventory_sku || item.ebay_inventory_sku,
          preview_token: previewToken,
          idempotency_key: idempotencyKey,
          payload_hash: payloadHash,
          changes,
          result: 'applied',
          reversible: true
        })
      );

      await env.DB.batch(updateStmts);
      const updatedItem = await env.DB.prepare('SELECT * FROM auction_items WHERE id = ? AND user_id = ?').bind(item.id, payload.userId).first();
      // Advance existing snapshot baseline ONLY for fields applied in this pull
      const baselineUpdates = changes.map(ch => ({ field: ch.field, outpostValue: ch.after, ebayValue: ch.after }));
      await advanceBaselineSafe(env.DB, payload.userId, updatedItem || item, baselineUpdates, operationId);
      await supersedeReconcileItemAfterApply(env.DB, payload.userId, {
        itemId: item.id,
        appliedFields: changes.map(c => c.field),
        applyStatus: 'applied',
        operationId
      }).catch(() => {});
      await runAttentionDetection(env, payload.userId, {
        mode: 'd1_only',
        trigger: 'sync_apply',
        actor
      }).catch(() => {});
      logApply('applied', changes.map(c => c.field));
      return ok({
        success: true,
        correlation_id,
        operation_id: operationId,
        no_changes: false,
        changed: changes.map(c => c.field),
        changes,
        item: updatedItem,
        message: `Pull from eBay: Updated ${changes.length} field(s) on "${item.item_name}". Outpost-only fields were untouched.`
      });
    }

    // PUSH apply
    if (item.status !== 'Listed') {
      return ok({
        success: false,
        code: 'ITEM_NOT_LISTED',
        error: `Item status is "${item.status}"; push requires status "Listed".`
      }, 409);
    }

    const sellOfferDescMissing = !(typeof liveState.liveOffer?.listingDescription === 'string' && liveState.liveOffer.listingDescription.trim());
    const sellInvDescMissing = !(typeof liveState.liveInventory?.product?.description === 'string' && liveState.liveInventory.product.description.trim());
    let browseLiveDesc = null;
    if (sellOfferDescMissing && sellInvDescMissing && item.ebay_listing_id) {
      const browseRes = await fetchBrowseLiveDescription(env, item.ebay_listing_id, { correlationId: correlation_id });
      browseLiveDesc = browseRes?.description || null;
    }
    const confirmDescReplace = Boolean(body.confirm_description_replacement || explicitPatch?.confirm_description_replacement);

    const ebayState = buildEbayComparableState(liveState.liveInventory, liveState.liveOffer, null, {
      browseLiveDescription: browseLiveDesc,
      listingId: item?.ebay_listing_id
    });
    const { outpostHash, ebayHash } = await computeSideHashes(outpostState, ebayState);

    const verified = await verifyPreviewToken(env, previewToken, {
      user_id: payload.userId,
      item_id: item.id,
      actor,
      direction: 'push',
      operation: SYNC_OPERATIONS.PUSH_TO_EBAY,
      payload_hash: payloadHash,
      selected_fields: selectedFields,
      outpost_hash: outpostHash,
      ebay_hash: ebayHash
    });

    if (!verified.ok) {
      const freshPreview = await buildPushPreview({
        env,
        userId: payload.userId,
        actor,
        item,
        liveInventory: liveState.liveInventory,
        liveOffer: liveState.liveOffer,
        patch: explicitPatch,
        selectedFields,
        browseLiveDescription: browseLiveDesc,
        confirmDescriptionReplacement: confirmDescReplace
      });
      return ok({
        success: false,
        code: verified.code,
        mismatch_component: verified.mismatch_component || null,
        error: verified.error,
        diff: freshPreview.fields,
        preview_token: freshPreview.preview_token,
        fresh_preview: freshPreview
      }, 409);
    }

    // AI-008 Issue 6: server-side push guardrails (re-evaluated independently of client preview)
    if (selectedFields.includes('description')) {
      if (ebayState._managed_status === 'unmanaged') {
        return ok({
          success: false,
          code: 'UNMANAGED_LISTING_ADOPT_REQUIRED',
          field: 'description',
          error: 'Description push is suppressed on unmanaged listings until adopted into Sell Inventory.',
          unchanged_note: `Outpost and live eBay listing #${item.ebay_listing_id || 'unknown'} were not changed.`,
          next_step: 'Open Adopt listing preview (Fix now) to adopt this listing in place before pushing description changes.'
        }, 409);
      }
      if (ebayState._description_omitted && !confirmDescReplace) {
        return ok({
          success: false,
          code: 'DESCRIPTION_REPLACEMENT_CONFIRM_REQUIRED',
          field: 'description',
          error: ebayState._description_source === 'browse_live'
            ? 'Sell Inventory API omitted listingDescription. Confirm the side-by-side replacement preview before pushing description.'
            : 'Not returned by eBay API. Confirm the side-by-side replacement preview before replacing the live listing description.',
          unchanged_note: `Outpost and live eBay listing #${item.ebay_listing_id || 'unknown'} were not changed.`,
          next_step: 'Review the side-by-side description comparison, check the replacement confirmation box, and retry with a fresh preview.'
        }, 409);
      }
      const liveDescApply = String(ebayState.description || '');
      const outboundDescApply = String(
        effectivePatch?.description !== undefined
          ? effectivePatch.description
          : (outpostState.description || '')
      );
      const placeholderCheck = detectPlaceholderInCopyWhenCertExists(item, attrsParsed.value, outboundDescApply);
      if (placeholderCheck.blocked) {
        return ok({
          success: false,
          code: 'CERT_PRESENT_PLACEHOLDER_COPY',
          matches: placeholderCheck.matches,
          error: placeholderCheck.message
        }, 409);
      }
      const downgradeCheck = evaluateDescriptionDowngrade(liveDescApply, outboundDescApply, {
        item,
        attrs: attrsParsed.value
      });
      if (downgradeCheck.downgrade_detected && body.acknowledge_description_downgrade !== true) {
        return ok({
          success: false,
          code: 'DESCRIPTION_DOWNGRADE_ACK_REQUIRED',
          live_plain_len: downgradeCheck.live_plain_len,
          next_plain_len: downgradeCheck.next_plain_len,
          char_loss_pct: downgradeCheck.char_loss_pct,
          dropped_live_tokens: downgradeCheck.dropped_live_tokens,
          error: downgradeCheck.message
        }, 409);
      }
    }

    // AI-008 Issues 7, 9, 13: server-side corrupt aspect, semantic pollution, and bulk push warning guards
    const isBulkPush = body.bulk === true || String(idempotencyKey || '').startsWith('rec_bulk_');
    if (selectedFields.includes('aspects')) {
      const outboundAspects = (effectivePatch?.aspects && typeof effectivePatch.aspects === 'object' && !Array.isArray(effectivePatch.aspects))
        ? effectivePatch.aspects
        : (outpostState.aspects || {});
      const corruptHits = [];
      for (const [aName, aVal] of Object.entries(outboundAspects)) {
        const kLow = String(aName || '').trim().toLowerCase();
        const recVal = (kLow === 'player' || kLow === 'player/athlete' || kLow === 'athlete' || kLow === 'signer')
          ? String(item?.athlete_person || attrsParsed.value?.athlete_person || '')
          : ((kLow === 'color' || kLow === 'colour')
            ? String(attrsParsed.value?.color || item?.color || '')
            : ((kLow === 'brand')
              ? String(attrsParsed.value?.brand || item?.brand || '')
              : ((kLow === 'team' || kLow === 'band' || kLow === 'franchise')
                ? String(attrsParsed.value?.team_or_band || item?.team_or_band || '')
                : '')));
        const hits = detectAspectValueCorruption(aName, aVal, { recordValue: recVal });
        if (hits.length > 0) corruptHits.push(...hits);
      }
      if (corruptHits.length > 0 && (isBulkPush || body.acknowledge_corrupt_aspects !== true)) {
        return ok({
          success: false,
          code: isBulkPush ? 'BULK_PUSH_BLOCKED_BY_WARNING' : 'ASPECT_VALUE_CORRUPT',
          corrupt_aspects: corruptHits,
          error: `Corrupt aspect value(s) blocked from push: ${corruptHits.map(c => `${c.aspect}="${c.value}" -> "${c.suggested_fix}"`).join('; ')}.`
        }, 409);
      }
      const semCheck = enforceWriteTimeAspectSemantics({
        item,
        attrs: attrsParsed.value,
        aspects: outboundAspects,
        brandRequired: isBrandRequiredByCategory(item, attrsParsed.value)
      });
      if (!semCheck.ok) {
        return ok({
          success: false,
          code: isBulkPush ? 'BULK_PUSH_BLOCKED_BY_WARNING' : 'SEMANTIC_ASPECT_POLLUTION',
          blocking_errors: semCheck.blockingErrors,
          suggested_aspects: semCheck.suggestedAspects,
          error: `Polluted aspects blocked from push: ${semCheck.blockingErrors.map(e => e.message).join(' ')}`
        }, 409);
      }
    }
    if (isBulkPush) {
      const bulkPreview = await buildPushPreview({
        env,
        userId: payload.userId,
        actor,
        item,
        liveInventory: liveState.liveInventory,
        liveOffer: liveState.liveOffer,
        patch: effectivePatch,
        selectedFields
      });
      const bulkWarnings = Array.isArray(bulkPreview?.classification?.warnings) ? bulkPreview.classification.warnings : [];
      if (bulkWarnings.length > 0 || bulkPreview?.blocked_by_guard) {
        return ok({
          success: false,
          code: 'BULK_PUSH_BLOCKED_BY_WARNING',
          warnings: bulkWarnings,
          error: 'Item has warning(s) requiring individual review and cannot be included in bulk push.'
        }, 409);
      }
    }

    const pushResult = await executePushWrite({
      env,
      userId: payload.userId,
      actor,
      item,
      accessToken,
      liveInventory: liveState.liveInventory,
      liveOffer: liveState.liveOffer,
      ebayListingId: String(ebayState.ebay_listing_id || item.ebay_listing_id || '').trim(),
      ebayOfferId: String(ebayState.ebay_offer_id || item.ebay_offer_id || '').trim(),
      ebayInventorySku: String(ebayState.ebay_inventory_sku || item.ebay_inventory_sku || '').trim(),
      browseLiveDescription: browseLiveDesc,
      selectedFields,
      patch: effectivePatch,
      previewToken,
      payloadHash,
      idempotencyKey,
      route: '/api/ebay/sync-apply',
      operation: SYNC_OPERATIONS.PUSH_TO_EBAY,
      aiSourcedFields: Array.isArray(body.ai_sourced_fields)
        ? body.ai_sourced_fields.map(f => String(f || '').trim()).filter(Boolean)
        : [],
      forceSkipTokenVerify: true
    });

    if (!pushResult.ok) {
      return ok({
        success: false,
        status: pushResult.status || 'failed',
        operation_id: pushResult.operation_id || null,
        code: pushResult.code,
        error: pushResult.error,
        ebay_http_status: pushResult.ebay_http_status || null,
        ebay_errors: pushResult.ebay_errors || [],
        applied_fields: pushResult.applied_fields || [],
        failed_fields: pushResult.failed_fields || [],
        unpersisted_fields: pushResult.unpersisted_fields || [],
        per_field_status: pushResult.per_field_status || {},
        retry_guidance: pushResult.retry_guidance || []
      }, pushResult.httpStatus || 502);
    }

    const finalPushStatus = pushResult.no_changes
      ? 'no_changes'
      : (pushResult.status === 'partial' || (pushResult.failed_fields || []).length > 0 || (pushResult.unpersisted_fields || []).length > 0
        ? 'partial'
        : 'applied');

    await supersedeReconcileItemAfterApply(env.DB, payload.userId, {
      itemId: item.id,
      appliedFields: pushResult.no_changes
        ? selectedFields
        : (Array.isArray(pushResult.applied_fields) && pushResult.applied_fields.length > 0 ? pushResult.applied_fields : pushResult.changed),
      applyStatus: finalPushStatus,
      operationId: pushResult.operation_id
    }).catch(() => {});
    if (finalPushStatus === 'applied' || finalPushStatus === 'partial') {
      await runAttentionDetection(env, payload.userId, {
        mode: 'd1_only',
        trigger: 'sync_apply',
        actor
      }).catch(() => {});
    }
    logApply(finalPushStatus, pushResult.applied_fields || pushResult.changed || selectedFields);

    return ok({
      success: true,
      correlation_id,
      status: finalPushStatus,
      partial: finalPushStatus === 'partial',
      operation_id: pushResult.operation_id,
      no_changes: pushResult.no_changes,
      changed: pushResult.changed,
      changes: pushResult.changes,
      applied_fields: pushResult.applied_fields || [],
      failed_fields: pushResult.failed_fields || [],
      unpersisted_fields: pushResult.unpersisted_fields || [],
      per_field_status: pushResult.per_field_status || {},
      retry_guidance: pushResult.retry_guidance || [],
      d1_updated: pushResult.d1_updated,
      warnings: pushResult.warnings,
      ebay_listing_id: ebayState.ebay_listing_id || item.ebay_listing_id,
      message: pushResult.no_changes
        ? 'No changes required: live eBay listing already matches.'
        : (finalPushStatus === 'partial'
          ? `Partial Push to eBay on listing ${ebayState.ebay_listing_id || item.ebay_listing_id}: applied [${(pushResult.applied_fields || []).join(', ')}], failed/unpersisted [${[...(pushResult.failed_fields || []).map(f => f.field), ...(pushResult.unpersisted_fields || []).map(u => u.field)].join(', ')}].`
          : `Push to eBay: Updated ${pushResult.changed.join(', ')} on listing ${ebayState.ebay_listing_id || item.ebay_listing_id}.`)
    }, finalPushStatus === 'partial' ? 207 : 200);
  });
}
