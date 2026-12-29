import { requireAuth, withAuth, ok, err, isValidPrefixedId } from '../../../utils/guard.js';
import { getItemHistory } from '../../../utils/syncAudit.js';
import { buildUnifiedItemTimeline, normalizeTimelineSourceFilter } from '../../../../src/utils/itemTimeline.js';

/**
 * GET /api/items/:id/history
 *
 * Unified per-item chronological timeline merging Activity, Sync Audit (append-only,
 * survives item deletion), and Price/Comp snapshot history (item_comp_snapshots).
 * Optional query params: actor, direction, operation, source (activity|sync_audit|price_comp), limit.
 * Strictly read-only: preserves legacy `records` and `total` fields alongside `timeline`.
 */
export async function onRequestGet(context) {
  const { request, env, params } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const itemId = String(params?.id || '').trim();
    if (!itemId || !isValidPrefixedId(itemId, 'item')) return err('Valid item ID required', 400);

    const url = new URL(request.url);
    const actor = (url.searchParams.get('actor') || '').trim();
    const direction = (url.searchParams.get('direction') || '').trim();
    const operation = (url.searchParams.get('operation') || '').trim();
    const sourceFilter = normalizeTimelineSourceFilter(url.searchParams.get('source') || '');
    const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') || '100', 10) || 100));

    const records = await getItemHistory(env.DB, payload.userId, itemId, {
      actor,
      direction,
      operation,
      limit
    });

    // Load Price/Comp snapshot history for the unified timeline (skip when filtered strictly by audit-only direction/operation)
    let compSnapshots = [];
    if (!direction && !operation) {
      try {
        const snapRes = await env.DB.prepare(`
          SELECT id, item_id, source, status, query_text, category_id, http_status,
                 error_code, error_message, entries_count, valid_count,
                 min_landed, p25_landed, median_landed, p75_landed, max_landed,
                 item_price_at_fetch, item_floor_at_fetch, actor, fetched_at, created_at
          FROM item_comp_snapshots
          WHERE user_id = ? AND item_id = ?
            AND (? = '' OR actor = ?)
          ORDER BY fetched_at DESC, rowid DESC
          LIMIT ?
        `).bind(payload.userId, itemId, actor, actor, limit).all();
        compSnapshots = snapRes?.results || [];
      } catch (e) {
        if (!String(e?.message || '').includes('no such table')) throw e;
      }
    }

    const unified = buildUnifiedItemTimeline({
      auditRecords: records,
      compSnapshots,
      source: sourceFilter
    });

    return ok({
      success: true,
      item_id: itemId,
      records,
      total: records.length,
      comp_snapshots: compSnapshots,
      timeline: unified.entries,
      timeline_total: unified.entries.length,
      source_counts: unified.source_counts
    });
  });
}
