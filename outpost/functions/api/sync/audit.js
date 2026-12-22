import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { getGlobalActivity } from '../../utils/syncAudit.js';

/**
 * GET /api/sync/audit
 *
 * Global append-only recent-activity feed across all items (survives item deletion).
 * Query params: actor, direction, operation, item_id, limit, offset
 * NOTE: Strictly read-only. No PUT, PATCH, or DELETE methods exist on this resource.
 */
export async function onRequestGet(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const url = new URL(request.url);
    const result = await getGlobalActivity(env.DB, payload.userId, {
      actor: (url.searchParams.get('actor') || '').trim(),
      direction: (url.searchParams.get('direction') || '').trim(),
      operation: (url.searchParams.get('operation') || '').trim(),
      itemId: (url.searchParams.get('item_id') || '').trim(),
      limit: url.searchParams.get('limit') || 100,
      offset: url.searchParams.get('offset') || 0
    });

    return ok({ success: true, ...result });
  });
}
