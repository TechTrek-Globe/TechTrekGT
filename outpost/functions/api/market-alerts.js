import { requireAuth, withAuth, ok, err } from '../utils/guard.js';
import { resolveActor } from '../utils/syncAudit.js';
import { runBoundedCompRefreshBatch } from './comps/pricing.js';
import { COMP_BATCH_MAX_ITEMS, COMP_BATCH_SUBREQUEST_CEILING } from '../utils/constants.js';

/**
 * Pure filter excluding non-market conflict alerts (PENDING_SALE_MATCH) and
 * nonsensical 0% drop / $0.00 New Avg alerts from the Market Value Alerts feed.
 */
export function isActionableMarketAlert(alert) {
  if (!alert || typeof alert !== 'object') return false;
  const type = String(alert.alert_type || '').trim().toUpperCase();
  if (type === 'PENDING_SALE_MATCH') return false;
  const oldVal = Number(alert.old_value);
  const newVal = Number(alert.new_value);
  const pct = Number(alert.percentage_change);
  if (!Number.isFinite(oldVal) || !Number.isFinite(newVal) || !Number.isFinite(pct)) return false;
  if (oldVal <= 0 || newVal <= 0) return false;
  if (Math.abs(pct) < 0.01) return false;
  if (Math.abs(newVal - oldVal) < 0.01) return false;
  return true;
}

/**
 * GET /api/market-alerts
 *
 * Returns recent unread actionable market alerts for the user's active inventory.
 */
export async function onRequestGet(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const rows = await env.DB.prepare(`
      SELECT a.*, i.item_name
      FROM auction_market_alerts a
      JOIN auction_items i ON a.item_id = i.id
      WHERE a.user_id = ?
        AND a.is_read = 0
        AND a.alert_type != 'PENDING_SALE_MATCH'
        AND a.old_value > 0
        AND a.new_value > 0
        AND ABS(a.percentage_change) >= 0.01
      ORDER BY a.created_at DESC
      LIMIT 50
    `).bind(userId).all();

    const alerts = (rows.results || []).filter(isActionableMarketAlert);
    return ok({ alerts });
  });
}

/**
 * PUT /api/market-alerts/:id
 *
 * Marks a specific alert as read (or unread if is_read=0 is passed).
 */
export async function onRequestPut(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const url = new URL(request.url);
    const parts = url.pathname.split('/');
    const alertId = parts[parts.length - 1];

    if (!alertId || alertId === 'market-alerts') {
      return err('Alert ID is required', 400);
    }

    const body = await request.json().catch(() => ({}));
    const isRead = body.is_read !== undefined ? (body.is_read ? 1 : 0) : 1;

    await env.DB.prepare(`
      UPDATE auction_market_alerts
      SET is_read = ?
      WHERE id = ? AND user_id = ?
    `).bind(isRead, alertId, userId).run();

    return ok({ success: true });
  });
}

/**
 * POST /api/market-alerts/refresh-all
 *
 * Decision D2 (Option A): Rewired from unbounded landing-gateway loop to the
 * bounded native Browse API batch refresh (mode: 'stalest', max 10 items, max 25 subrequests).
 * Zero scraping, zero waitUntil runaway loops.
 */
export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const actor = resolveActor(request);

    const batchRes = await runBoundedCompRefreshBatch(env, userId, {
      mode: 'stalest',
      actor,
      maxItems: COMP_BATCH_MAX_ITEMS,
      maxSubrequests: COMP_BATCH_SUBREQUEST_CEILING
    });

    if (!batchRes.ok) {
      return ok({
        success: false,
        error: batchRes.error,
        cooldown_active: Boolean(batchRes.cooldown_active),
        subrequest_count: batchRes.subrequest_count,
        subrequest_ceiling: batchRes.subrequest_ceiling
      }, batchRes.httpStatus || 502);
    }

    return ok({
      success: true,
      message: `Refreshed ${batchRes.refreshed} stale item(s) via native Browse API (${batchRes.subrequest_count} subrequests).`,
      ...batchRes
    });
  });
}
