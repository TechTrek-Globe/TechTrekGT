import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { chunkedBatch } from '../../utils/d1Batch.js';
import { CHUNK_SIZE } from '../../utils/constants.js';
import { resolveItemType } from '../../utils/itemTypeSchema.js';
import { SYNC_OPERATIONS } from '../../utils/syncModel.js';
import { resolveActor, createOperationId, buildAuditStatement } from '../../utils/syncAudit.js';
import { buildLocalDiff } from '../../utils/syncPreview.js';

const ALLOWED_STATUSES = new Set(['Available', 'Listed', 'Unsold', 'Returned', 'Draft']);
const ALLOWED_PATCH_KEYS = new Set([
  'storage_location',
  'prep_status',
  'source_vendor',
  'category',
  'item_type',
  'reprice_locked',
  'status'
]);

/**
 * POST /api/items/bulk-update
 * Batch-updates non-financial operational fields across 1..100 user-owned items.
 * Supports `dry_run: true` returning unified diff shape, and commits append-only
 * `sync_audit` records atomically with updates.
 */
export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const actor = resolveActor(request);

    const body = await request.json().catch(() => ({}));
    const rawIds = Array.isArray(body.item_ids) ? body.item_ids : [];
    const itemIds = Array.from(new Set(rawIds.map(id => String(id || '').trim()).filter(Boolean)));
    const dryRun = body.dry_run === true;

    if (itemIds.length === 0) {
      return err('item_ids must contain at least 1 item ID', 400);
    }
    if (itemIds.length > 100) {
      return err('Cannot bulk update more than 100 items at once', 400);
    }

    const patch = body.patch && typeof body.patch === 'object' ? body.patch : {};
    const providedKeys = Object.keys(patch).filter(k => ALLOWED_PATCH_KEYS.has(k) && patch[k] !== undefined);
    if (providedKeys.length === 0) {
      return err('No valid patch fields provided', 400);
    }

    if (patch.status !== undefined) {
      const st = String(patch.status || '').trim();
      if (st === 'Sold') {
        return err('Bulk status update to Sold is blocked; use Log Sale so accounting and fees are recorded accurately.', 400);
      }
      if (!ALLOWED_STATUSES.has(st)) {
        return err(`Invalid status "${st}". Allowed: ${Array.from(ALLOWED_STATUSES).join(', ')}`, 400);
      }
    }

    const idSet = new Set(itemIds);
    const ownedRes = await env.DB.prepare(
      'SELECT id, item_name, sku, ebay_listing_id, ebay_offer_id, ebay_inventory_sku, category, is_vinescout, item_type, storage_location, prep_status, source_vendor, reprice_locked, status FROM auction_items WHERE user_id = ?'
    ).bind(payload.userId).all();

    const existingMap = new Map();
    for (const row of (ownedRes?.results || [])) {
      if (idSet.has(row.id)) existingMap.set(row.id, row);
    }

    if (existingMap.size === 0) {
      return err('No matching user-owned items found', 404);
    }

    const statements = [];
    const previewItems = [];
    const operationIds = [];
    const batchOpId = createOperationId('bulk');

    for (const id of itemIds) {
      const existing = existingMap.get(id);
      if (!existing) continue;

      const nextStorage = patch.storage_location !== undefined
        ? (patch.storage_location ? String(patch.storage_location).trim().slice(0, 120) : null)
        : existing.storage_location;
      const nextPrep = patch.prep_status !== undefined
        ? (patch.prep_status ? String(patch.prep_status).trim().slice(0, 60) : null)
        : existing.prep_status;
      const nextVendor = patch.source_vendor !== undefined
        ? (patch.source_vendor ? String(patch.source_vendor).trim().slice(0, 120) : null)
        : existing.source_vendor;
      const nextCategory = patch.category !== undefined
        ? (patch.category ? String(patch.category).trim().slice(0, 80) : existing.category)
        : existing.category;
      const nextItemType = patch.item_type !== undefined
        ? (patch.item_type ? String(patch.item_type).trim().slice(0, 60) : null)
        : (patch.category !== undefined
            ? resolveItemType(nextCategory, existing.item_name, Boolean(existing.is_vinescout))
            : existing.item_type);
      const nextLocked = patch.reprice_locked !== undefined
        ? (patch.reprice_locked ? 1 : 0)
        : (existing.reprice_locked ? 1 : 0);
      const nextStatus = patch.status !== undefined
        ? String(patch.status).trim()
        : existing.status;

      const beforeObj = {
        storage_location: existing.storage_location,
        prep_status: existing.prep_status,
        source_vendor: existing.source_vendor,
        category: existing.category,
        item_type: existing.item_type,
        reprice_locked: existing.reprice_locked ? 1 : 0,
        status: existing.status
      };
      const afterObj = {
        storage_location: nextStorage,
        prep_status: nextPrep,
        source_vendor: nextVendor,
        category: nextCategory,
        item_type: nextItemType,
        reprice_locked: nextLocked,
        status: nextStatus
      };
      const diffFields = buildLocalDiff(beforeObj, afterObj, Array.from(ALLOWED_PATCH_KEYS), 'local_only');
      const changed = diffFields.filter(f => f.changed);

      if (dryRun) {
        previewItems.push({
          item_id: id,
          sku: existing.sku || null,
          title: existing.item_name || null,
          changed: changed.map(c => c.field),
          fields: diffFields,
          no_changes: changed.length === 0
        });
        continue;
      }

      if (changed.length === 0) continue;

      const itemOpId = createOperationId('bulk');
      operationIds.push(itemOpId);

      statements.push(
        env.DB.prepare(`
          UPDATE auction_items SET
            storage_location = ?,
            prep_status = ?,
            source_vendor = ?,
            category = ?,
            item_type = ?,
            reprice_locked = ?,
            status = ?,
            updated_at = datetime('now')
          WHERE id = ? AND user_id = ?
        `).bind(
          nextStorage,
          nextPrep,
          nextVendor,
          nextCategory,
          nextItemType,
          nextLocked,
          nextStatus,
          id,
          payload.userId
        )
      );

      statements.push(
        buildAuditStatement(env.DB, {
          operation_id: itemOpId,
          phase: 'single',
          user_id: payload.userId,
          item: existing,
          actor,
          operation: SYNC_OPERATIONS.BULK_UPDATE,
          direction: 'local_only',
          route: '/api/items/bulk-update',
          changes: changed.map(c => ({ field: c.field, before: c.outpost_value, after: c.proposed_value })),
          result: 'applied',
          reversible: true,
          notes: `Bulk batch ${batchOpId}`
        })
      );
    }

    if (dryRun) {
      return ok({
        success: true,
        dry_run: true,
        operation: SYNC_OPERATIONS.BULK_UPDATE,
        direction: 'local_only',
        items: previewItems,
        would_update_count: previewItems.filter(p => !p.no_changes).length,
        skipped_count: itemIds.length - previewItems.length
      });
    }

    if (statements.length > 0) {
      await chunkedBatch(env.DB, statements, CHUNK_SIZE);
    }

    return ok({
      success: true,
      operation_id: batchOpId,
      operation_ids: operationIds,
      updated_count: operationIds.length,
      no_changes: operationIds.length === 0,
      skipped_count: itemIds.length - existingMap.size
    });
  });
}
