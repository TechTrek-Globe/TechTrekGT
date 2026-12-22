import { requireAuth, withAuth, ok, err, isValidPrefixedId } from '../../../utils/guard.js';
import { getItemHistory } from '../../../utils/syncAudit.js';

/**
 * GET /api/items/:id/history
 *
 * Per-item append-only audit log history with optional actor, direction, and operation filters.
 * Survives item deletion (sync_audit has no cascading FK).
 */
export async function onRequestGet(context) {
  const { request, env, params } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const itemId = String(params?.id || '').trim();
    if (!itemId || !isValidPrefixedId(itemId, 'item')) return err('Valid item ID required', 400);

    const url = new URL(request.url);
    const records = await getItemHistory(env.DB, payload.userId, itemId, {
      actor: (url.searchParams.get('actor') || '').trim(),
      direction: (url.searchParams.get('direction') || '').trim(),
      operation: (url.searchParams.get('operation') || '').trim(),
      limit: url.searchParams.get('limit') || 100
    });

    return ok({
      success: true,
      item_id: itemId,
      records,
      total: records.length
    });
  });
}
