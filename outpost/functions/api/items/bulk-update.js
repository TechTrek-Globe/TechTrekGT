import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { chunkedBatch } from '../../utils/d1Batch.js';
import { CHUNK_SIZE } from '../../utils/constants.js';
import { resolveItemType } from '../../utils/itemTypeSchema.js';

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
 */
export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const body = await request.json().catch(() => ({}));
    const rawIds = Array.isArray(body.item_ids) ? body.item_ids : [];
    const itemIds = Array.from(new Set(rawIds.map(id => String(id || '').trim()).filter(Boolean)));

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
      'SELECT id, item_name, category, is_vinescout, item_type, storage_location, prep_status, source_vendor, reprice_locked, status FROM auction_items WHERE user_id = ?'
    ).bind(payload.userId).all();

    const existingMap = new Map();
    for (const row of (ownedRes?.results || [])) {
      if (idSet.has(row.id)) existingMap.set(row.id, row);
    }

    if (existingMap.size === 0) {
      return err('No matching user-owned items found', 404);
    }

    const statements = [];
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
    }

    await chunkedBatch(env.DB, statements, CHUNK_SIZE);

    return ok({
      success: true,
      updated_count: statements.length,
      skipped_count: itemIds.length - statements.length
    });
  });
}
