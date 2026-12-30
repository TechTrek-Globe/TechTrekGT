/**
 * /api/attention - Unified Attention Queue endpoints:
 *   GET  /api/attention             - List filtered items, counts, oldest critical, latest run (auto-wakes expired snoozes with audit)
 *   POST /api/attention/run         - Run detection pass (mode: 'full' | 'd1_only')
 *   POST /api/attention/:id/dismiss - Dismiss with mandatory reason (both UI and muse_api) + sync_audit
 *   POST /api/attention/:id/snooze  - Snooze 7/30d or explicit timestamp (reason required for muse_api) + sync_audit
 *   POST /api/attention/:id/reopen  - Reopen snoozed or dismissed item + sync_audit
 */

import { requireAuth, withAuth, ok, err } from '../utils/guard.js';
import { resolveActor, buildAuditStatement, createOperationId } from '../utils/syncAudit.js';
import { SYNC_OPERATIONS } from '../utils/syncModel.js';
import {
  ATTENTION_RULES,
  wakeExpiredSnoozes,
  runAttentionDetection,
  getAttentionQueue
} from '../utils/attentionEngine.js';
import { getListedCountsBreakdown } from './ebay/reconcile-inventory.js';

function safeParseJson(raw, fallback = {}) {
  if (raw && typeof raw === 'object') return raw;
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    const p = JSON.parse(raw);
    return p && typeof p === 'object' ? p : fallback;
  } catch (_) {
    return fallback;
  }
}

function toSqliteUtcDateTime(isoOrDate) {
  const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
}

/**
 * GET /api/attention
 */
export async function onRequestGet(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database binding unavailable', 500);
    const actor = resolveActor(request);

    // Atomically wake expired snoozes with attention_reopened audit rows
    await wakeExpiredSnoozes(env.DB, payload.userId, actor);

    const url = new URL(request.url);
    const [queue, listedCounts] = await Promise.all([
      getAttentionQueue(env.DB, payload.userId, {
        status: url.searchParams.get('status') || 'open',
        severity: url.searchParams.get('severity') || 'all',
        rule: url.searchParams.get('rule') || '',
        item_id: url.searchParams.get('item_id') || ''
      }),
      getListedCountsBreakdown(env.DB, payload.userId).catch(() => null)
    ]);

    return ok({
      success: true,
      ...queue,
      listed_counts: listedCounts
    });
  });
}

/**
 * POST /api/attention/run
 */
export async function onRequestRun(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database binding unavailable', 500);
    const actor = resolveActor(request);

    const body = await request.json().catch(() => ({}));
    const mode = body?.mode === 'd1_only' ? 'd1_only' : 'full';

    const run = await runAttentionDetection(env, payload.userId, {
      trigger: 'manual',
      actor,
      mode
    });
    const queue = await getAttentionQueue(env.DB, payload.userId, { status: 'open' });

    return ok({
      success: run.errors.length === 0,
      run,
      counts: queue.counts,
      oldest_critical: queue.oldest_critical,
      subrequest_count: run.subrequest_count,
      errors: run.errors
    });
  });
}

/**
 * POST /api/attention/:id/dismiss
 */
export async function onRequestDismiss(context) {
  const { request, env, params } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database binding unavailable', 500);
    const actor = resolveActor(request);
    const id = String(params?.id || '').trim();
    if (!id) return err('Attention item ID is required', 400);

    const body = await request.json().catch(() => ({}));
    const reason = String(body?.reason || '').trim();
    if (reason.length < 3) {
      return err('A dismiss reason (at least 3 characters) is required.', 400);
    }
    if (reason.length > 500) {
      return err('Dismiss reason must be 500 characters or fewer.', 400);
    }

    const row = await env.DB.prepare(
      'SELECT * FROM attention_items WHERE id = ? AND user_id = ?'
    ).bind(id, payload.userId).first();
    if (!row) return err('Attention item not found', 404);

    const evidence = safeParseJson(row.evidence_json, {});
    evidence.last_dismiss_reason = reason;
    if (row.rule === ATTENTION_RULES.PRICE_BELOW_FLOOR) {
      evidence.dismiss_snapshot = {
        price: evidence.price ?? null,
        floor: evidence.floor ?? null,
        dismissed_at: new Date().toISOString().replace(/\.000Z$/, 'Z')
      };
    }

    const opId = createOperationId('attdis');
    await env.DB.batch([
      env.DB.prepare(`
        UPDATE attention_items
        SET status = 'dismissed',
            snoozed_until = NULL,
            dismissed_reason = ?,
            dismissed_by = ?,
            evidence_json = ?,
            updated_at = datetime('now')
        WHERE id = ? AND user_id = ?
      `).bind(reason, actor, JSON.stringify(evidence), id, payload.userId),
      buildAuditStatement(env.DB, {
        operation_id: opId,
        phase: 'single',
        user_id: payload.userId,
        item_id: row.item_id || null,
        actor,
        operation: SYNC_OPERATIONS.ATTENTION_DISMISSED,
        direction: 'local_only',
        route: 'POST /api/attention/:id/dismiss',
        changes: [
          { field: 'status', before: row.status, after: 'dismissed' },
          { field: 'dismissed_reason', before: row.dismissed_reason || null, after: reason }
        ],
        result: 'applied',
        reversible: true,
        notes: reason
      })
    ]);

    const queue = await getAttentionQueue(env.DB, payload.userId, { status: 'open' });
    return ok({
      success: true,
      operation_id: opId,
      id,
      status: 'dismissed',
      dismissed_by: actor,
      dismissed_reason: reason,
      dismiss_snapshot: evidence.dismiss_snapshot || null,
      counts: queue.counts
    });
  });
}

/**
 * POST /api/attention/:id/snooze
 */
export async function onRequestSnooze(context) {
  const { request, env, params } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database binding unavailable', 500);
    const actor = resolveActor(request);
    const id = String(params?.id || '').trim();
    if (!id) return err('Attention item ID is required', 400);

    const body = await request.json().catch(() => ({}));
    const rawReason = String(body?.reason || '').trim();
    if (actor === 'muse_api' && rawReason.length < 3) {
      return err('A snooze reason (at least 3 characters) is required for muse_api.', 400);
    }

    let wakeDate = null;
    if (body?.snoozed_until) {
      const parsed = new Date(body.snoozed_until);
      if (Number.isNaN(parsed.getTime())) {
        return err('Invalid snoozed_until timestamp.', 400);
      }
      wakeDate = parsed;
    } else {
      const days = parseInt(body?.days, 10) || 7;
      if (days < 1 || days > 90) {
        return err('Snooze days must be between 1 and 90.', 400);
      }
      wakeDate = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    }

    const nowMs = Date.now();
    if (wakeDate.getTime() <= nowMs) {
      return err('Snooze wake time must be in the future.', 400);
    }
    if (wakeDate.getTime() > nowMs + 91 * 24 * 60 * 60 * 1000) {
      return err('Snooze cannot exceed 90 days.', 400);
    }

    const row = await env.DB.prepare(
      'SELECT * FROM attention_items WHERE id = ? AND user_id = ?'
    ).bind(id, payload.userId).first();
    if (!row) return err('Attention item not found', 404);

    const sqliteWake = toSqliteUtcDateTime(wakeDate);
    const isoWake = wakeDate.toISOString().replace(/\.\d{3}Z$/, 'Z');
    const reason = rawReason || `Snoozed until ${isoWake}`;
    const evidence = safeParseJson(row.evidence_json, {});
    evidence.snooze_reason = reason;
    evidence.last_snooze_reason = reason;
    const opId = createOperationId('attsnz');

    await env.DB.batch([
      env.DB.prepare(`
        UPDATE attention_items
        SET status = 'snoozed',
            snoozed_until = ?,
            evidence_json = ?,
            updated_at = datetime('now')
        WHERE id = ? AND user_id = ?
      `).bind(sqliteWake, JSON.stringify(evidence), id, payload.userId),
      buildAuditStatement(env.DB, {
        operation_id: opId,
        phase: 'single',
        user_id: payload.userId,
        item_id: row.item_id || null,
        actor,
        operation: SYNC_OPERATIONS.ATTENTION_SNOOZED,
        direction: 'local_only',
        route: 'POST /api/attention/:id/snooze',
        changes: [
          { field: 'status', before: row.status, after: 'snoozed' },
          { field: 'snoozed_until', before: row.snoozed_until || null, after: isoWake }
        ],
        result: 'applied',
        reversible: true,
        notes: reason
      })
    ]);

    const queue = await getAttentionQueue(env.DB, payload.userId, { status: 'open' });
    return ok({
      success: true,
      operation_id: opId,
      id,
      status: 'snoozed',
      snoozed_until: isoWake,
      counts: queue.counts
    });
  });
}

/**
 * POST /api/attention/:id/reopen
 */
export async function onRequestReopen(context) {
  const { request, env, params } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database binding unavailable', 500);
    const actor = resolveActor(request);
    const id = String(params?.id || '').trim();
    if (!id) return err('Attention item ID is required', 400);

    const body = await request.json().catch(() => ({}));
    const reason = String(body?.reason || '').trim() || 'Reopened manually';

    const row = await env.DB.prepare(
      'SELECT * FROM attention_items WHERE id = ? AND user_id = ?'
    ).bind(id, payload.userId).first();
    if (!row) return err('Attention item not found', 404);

    const evidence = safeParseJson(row.evidence_json, {});
    if (evidence.dismiss_snapshot) delete evidence.dismiss_snapshot;
    if (row.dismissed_reason && !evidence.last_dismiss_reason) {
      evidence.last_dismiss_reason = row.dismissed_reason;
    }
    if (evidence.snooze_reason && !evidence.last_snooze_reason) {
      evidence.last_snooze_reason = evidence.snooze_reason;
    }
    delete evidence.snooze_reason;

    const opId = createOperationId('attrop');
    await env.DB.batch([
      env.DB.prepare(`
        UPDATE attention_items
        SET status = 'open',
            snoozed_until = NULL,
            dismissed_reason = NULL,
            dismissed_by = NULL,
            resolved_at = NULL,
            resolution_evidence = NULL,
            evidence_json = ?,
            updated_at = datetime('now')
        WHERE id = ? AND user_id = ?
      `).bind(JSON.stringify(evidence), id, payload.userId),
      buildAuditStatement(env.DB, {
        operation_id: opId,
        phase: 'single',
        user_id: payload.userId,
        item_id: row.item_id || null,
        actor,
        operation: SYNC_OPERATIONS.ATTENTION_REOPENED,
        direction: 'local_only',
        route: 'POST /api/attention/:id/reopen',
        changes: [{ field: 'status', before: row.status, after: 'open' }],
        result: 'applied',
        reversible: true,
        notes: reason
      })
    ]);

    const queue = await getAttentionQueue(env.DB, payload.userId, { status: 'open' });
    return ok({
      success: true,
      operation_id: opId,
      id,
      status: 'open',
      counts: queue.counts
    });
  });
}
