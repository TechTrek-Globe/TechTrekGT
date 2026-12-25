import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { getEbayUserToken } from './tokenHelper.js';
import { hasStoredEbayWriteScope } from '../../utils/ebayScopes.js';
import { SYNC_OPERATIONS, sha256Hex, verifyPreviewToken } from '../../utils/syncModel.js';
import {
  resolveActor,
  createOperationId,
  buildAuditStatement,
  findIdempotentAudit,
  extractIdempotencyKey
} from '../../utils/syncAudit.js';
import { advanceBaselineSafe } from '../../utils/syncSnapshot.js';
import {
  parseAttributesObject,
  buildOutpostComparableState,
  previewUndoOperation,
  executePushWrite
} from '../../utils/syncPreview.js';
import { buildOutpostFieldUpdateStatements } from './sync-apply.js';

/**
 * POST /api/ebay/sync-undo
 *
 * Guarded undo for Pull from eBay, Push to eBay, and reversible local edits.
 *   - dry_run: true => previews undo and returns preview_token + confirm_summary (or 409 conflict diff).
 *   - dry_run: false => requires preview_token (400 if missing), re-checks live drift,
 *     restores prior values (internal preview + audit, never a bypass), records undo_of.
 */
export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const actor = resolveActor(request);

    const parsedBody = await request.json().catch(() => ({}));
    const body = parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody) ? parsedBody : {};

    const targetOpId = typeof body.operation_id === 'string' ? body.operation_id.trim() : '';
    const dryRun = body.dry_run === true;
    const previewToken = typeof body.preview_token === 'string' ? body.preview_token.trim() : '';
    const idempotencyKey = extractIdempotencyKey(request, body);

    if (!targetOpId) return err('operation_id is required', 400);

    const payloadHash = await sha256Hex({ action: 'undo', operation_id: targetOpId });
    if (!dryRun && idempotencyKey) {
      const idem = await findIdempotentAudit(env, payload.userId, SYNC_OPERATIONS.UNDO, idempotencyKey, payloadHash);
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
          message: 'Idempotent replay: undo already applied.'
        });
      }
    }

    // Try to resolve eBay access token when undoing an Outpost -> eBay push
    let accessToken = null;
    try {
      accessToken = await getEbayUserToken(env, payload.userId);
    } catch (_) {
      accessToken = null;
    }

    const preview = await previewUndoOperation({
      env,
      userId: payload.userId,
      actor,
      operationId: targetOpId,
      accessToken
    });

    if (!preview.ok) {
      return ok({
        success: false,
        code: preview.code,
        error: preview.error,
        conflicts: preview.conflicts || [],
        diff: preview.diff || []
      }, preview.httpStatus || 409);
    }

    if (dryRun) {
      return ok({
        success: true,
        dry_run: true,
        mode: preview.mode,
        undo_of: targetOpId,
        item_id: preview.item.id,
        ebay_listing_id: preview.original.ebay_listing_id || preview.item.ebay_listing_id || null,
        changes: preview.changes,
        preview_token: preview.preview_token,
        confirm_summary: preview.confirm_summary
      });
    }

    if (!previewToken) {
      return ok({
        success: false,
        code: 'PREVIEW_TOKEN_MISSING',
        error: 'preview_token is required. Run POST /api/ebay/sync-undo with dry_run: true first.'
      }, 400);
    }

    if (preview.mode === 'outpost_restore') {
      const attrsParsed = parseAttributesObject(preview.item.attributes);
      const currentOutpost = buildOutpostComparableState(preview.item, attrsParsed.value);
      const verified = await verifyPreviewToken(env, previewToken, {
        user_id: payload.userId,
        item_id: preview.item.id,
        actor,
        operation: SYNC_OPERATIONS.UNDO,
        payload_hash: preview.payload_hash,
        selected_fields: preview.changes.map(c => c.field),
        outpost_hash: await sha256Hex(currentOutpost),
        ebay_hash: 'none'
      });
      if (!verified.ok) {
        return ok({
          success: false,
          code: verified.code,
          mismatch_component: verified.mismatch_component || null,
          error: verified.error,
          diff: preview.changes.map(c => ({
            field: c.field,
            outpost_value: c.before,
            ebay_value: null,
            proposed_value: c.after,
            winning_side: 'conflict',
            changed: true,
            conflict: true
          })),
          preview_token: preview.preview_token
        }, 409);
      }

      const restoreMap = {};
      for (const ch of preview.changes) restoreMap[ch.field] = ch.after;

      const undoOpId = createOperationId('undo');
      const stmts = buildOutpostFieldUpdateStatements(env.DB, payload.userId, preview.item, attrsParsed, restoreMap);
      stmts.push(
        buildAuditStatement(env.DB, {
          operation_id: undoOpId,
          phase: 'single',
          user_id: payload.userId,
          item: preview.item,
          actor,
          operation: SYNC_OPERATIONS.UNDO,
          direction: 'local_only',
          route: '/api/ebay/sync-undo',
          preview_token: previewToken,
          idempotency_key: idempotencyKey,
          payload_hash: payloadHash,
          changes: preview.changes,
          result: 'applied',
          reversible: true,
          undo_of: targetOpId,
          notes: `Undid ${preview.original.operation} (${targetOpId})`
        })
      );

      await env.DB.batch(stmts);
      const updatedItem = await env.DB.prepare('SELECT * FROM auction_items WHERE id = ? AND user_id = ?')
        .bind(preview.item.id, payload.userId).first();
      // Return existing snapshot baseline fields to the restored pre-change value
      const baselineUpdates = preview.changes.map(ch => ({ field: ch.field, outpostValue: ch.after, ebayValue: ch.after }));
      await advanceBaselineSafe(env.DB, payload.userId, updatedItem || preview.item, baselineUpdates, undoOpId);
      return ok({
        success: true,
        operation_id: undoOpId,
        undo_of: targetOpId,
        changed: preview.changes.map(c => c.field),
        changes: preview.changes,
        item: updatedItem,
        message: `Undid ${preview.changes.length} field(s) in Outpost.`
      });
    }

    // eBay push restore (generates its own internal preview verification and writes intent + outcome audit)
    if (!(await hasStoredEbayWriteScope(env, payload.userId))) {
      return ok({
        success: false,
        code: 'EBAY_WRITE_SCOPE_REQUIRED',
        error: 'eBay write permission required. Please reconnect eBay in Settings > Integrations.'
      }, 403);
    }

    const pushResult = await executePushWrite({
      env,
      userId: payload.userId,
      actor,
      item: preview.item,
      accessToken,
      liveInventory: preview.liveInventory,
      liveOffer: preview.liveOffer,
      ebayListingId: String(preview.original.ebay_listing_id || preview.item.ebay_listing_id || '').trim(),
      ebayOfferId: String(preview.original.ebay_offer_id || preview.item.ebay_offer_id || '').trim(),
      ebayInventorySku: String(preview.original.ebay_inventory_sku || preview.item.ebay_inventory_sku || '').trim(),
      selectedFields: preview.changes.map(c => c.field),
      patch: preview.restorePatch,
      previewToken,
      payloadHash: preview.payload_hash,
      idempotencyKey,
      route: '/api/ebay/sync-undo',
      operation: SYNC_OPERATIONS.UNDO,
      undoOf: targetOpId
    });

    if (!pushResult.ok) {
      return ok({
        success: false,
        operation_id: pushResult.operation_id || null,
        code: pushResult.code,
        error: pushResult.error,
        ebay_http_status: pushResult.ebay_http_status || null,
        ebay_errors: pushResult.ebay_errors || []
      }, pushResult.httpStatus || 502);
    }

    return ok({
      success: true,
      operation_id: pushResult.operation_id,
      undo_of: targetOpId,
      changed: pushResult.changed,
      changes: pushResult.changes,
      d1_updated: pushResult.d1_updated,
      ebay_listing_id: preview.original.ebay_listing_id || preview.item.ebay_listing_id,
      ebay: {
        inventory_item: pushResult.inventory,
        offer: pushResult.offer
      },
      message: `Undo complete: restored ${pushResult.changed.join(', ')} on eBay listing ${preview.original.ebay_listing_id || preview.item.ebay_listing_id}.`
    });
  });
}
