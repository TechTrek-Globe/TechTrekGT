import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { ensureSyncHistoryTable, readPipelineFreshness } from '../../utils/syncLogger.js';
import { resolveActor } from '../../utils/syncAudit.js';
import { runAttentionDetection } from '../../utils/attentionEngine.js';
import { getListedCountsBreakdown } from '../ebay/reconcile-inventory.js';
import { MIN_SYNC_INTERVAL_M, MAX_SYNC_INTERVAL_M } from '../../utils/constants.js';

const DEFAULTS = {
  ebay_auto_sync: 0,
  ebay_sync_interval_m: 30,
  vscout_auto_sync: 0,
  vscout_sync_interval_m: 60,
  track_shipping_package: 1,
  track_storage_location: 1,
  last_ebay_sync_at: null,
  last_vscout_sync_at: null,
  last_ebay_sync_status: null,
  last_ebay_sync_error: null,
  last_vscout_sync_status: null,
  last_vscout_sync_error: null
};

function normalizeToggle(raw, fallback = 1) {
  if (raw === undefined || raw === null) return fallback;
  return Number(raw) ? 1 : 0;
}

export function validateSyncIntervalMinutes(raw) {
  if (raw === '' || raw === null || raw === undefined || typeof raw === 'boolean') {
    return { ok: false, error: `Poll interval must be an integer between ${MIN_SYNC_INTERVAL_M} and ${MAX_SYNC_INTERVAL_M} minutes.` };
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < MIN_SYNC_INTERVAL_M || num > MAX_SYNC_INTERVAL_M) {
    return { ok: false, error: `Poll interval must be an integer between ${MIN_SYNC_INTERVAL_M} and ${MAX_SYNC_INTERVAL_M} minutes.` };
  }
  return { ok: true, value: num };
}

export function clampSyncIntervalMinutes(raw, fallback = 30) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  const rounded = Math.round(num);
  return Math.min(MAX_SYNC_INTERVAL_M, Math.max(MIN_SYNC_INTERVAL_M, rounded));
}

/**
 * GET /api/sync/settings
 * Returns the user sync automation preferences.
 * If no row exists, returns defaults without writing.
 * Read-only clamp protects UI against legacy out-of-range DB values (e.g. 5000 -> 600).
 */
export async function onRequestGet(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database binding unavailable', 500);

    await ensureSyncHistoryTable(env.DB);

    const row = await env.DB.prepare(
      'SELECT * FROM outpost_sync_settings WHERE user_id = ?'
    ).bind(userId).first();

    const historyRows = await env.DB.prepare(
      'SELECT * FROM outpost_sync_history WHERE user_id = ? ORDER BY started_at DESC LIMIT 10'
    ).bind(userId).all().catch(() => ({ results: [] }));

    let intervalClamped = false;
    const rawEbayInterval = row?.ebay_sync_interval_m ?? DEFAULTS.ebay_sync_interval_m;
    const rawVscoutInterval = row?.vscout_sync_interval_m ?? DEFAULTS.vscout_sync_interval_m;
    const clampedEbayInterval = clampSyncIntervalMinutes(rawEbayInterval, DEFAULTS.ebay_sync_interval_m);
    const clampedVscoutInterval = clampSyncIntervalMinutes(rawVscoutInterval, DEFAULTS.vscout_sync_interval_m);
    if (Number(rawEbayInterval) !== clampedEbayInterval || Number(rawVscoutInterval) !== clampedVscoutInterval) {
      intervalClamped = true;
    }

    const settings = row ? {
      ebay_auto_sync: row.ebay_auto_sync ?? DEFAULTS.ebay_auto_sync,
      ebay_sync_interval_m: clampedEbayInterval,
      vscout_auto_sync: row.vscout_auto_sync ?? DEFAULTS.vscout_auto_sync,
      vscout_sync_interval_m: clampedVscoutInterval,
      track_shipping_package: normalizeToggle(row.track_shipping_package, DEFAULTS.track_shipping_package),
      track_storage_location: normalizeToggle(row.track_storage_location, DEFAULTS.track_storage_location),
      last_ebay_sync_at: row.last_ebay_sync_at ?? null,
      last_vscout_sync_at: row.last_vscout_sync_at ?? null,
      last_ebay_sync_status: row.last_ebay_sync_status ?? null,
      last_ebay_sync_error: row.last_ebay_sync_error ?? null,
      last_vscout_sync_status: row.last_vscout_sync_status ?? null,
      last_vscout_sync_error: row.last_vscout_sync_error ?? null,
      updated_at: row.updated_at ?? null,
      ...(intervalClamped ? { interval_clamped: true } : {})
    } : { ...DEFAULTS };

    const listedCounts = await getListedCountsBreakdown(env.DB, userId).catch(() => null);
    const freshness = await readPipelineFreshness(env.DB, userId).catch(() => null);
    return ok({ settings, sync_history: historyRows.results || [], listed_counts: listedCounts, freshness });
  });
}

/**
 * PUT /api/sync/settings
 * Upserts the user sync automation preferences using differential ON CONFLICT DO UPDATE
 * so Migration 0030 pipeline freshness columns are preserved.
 * Enforces integer poll intervals in [5, 600] minutes.
 */
export async function onRequestPut(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);
    if (!env.DB) return err('Database binding unavailable', 500);

    await ensureSyncHistoryTable(env.DB);

    let body = {};
    try { body = await request.json(); } catch (_) {}

    const patch = {};
    for (const toggleKey of ['ebay_auto_sync', 'vscout_auto_sync', 'track_shipping_package', 'track_storage_location']) {
      if (body[toggleKey] !== undefined) {
        patch[toggleKey] = body[toggleKey] ? 1 : 0;
      }
    }
    for (const intervalKey of ['ebay_sync_interval_m', 'vscout_sync_interval_m']) {
      if (body[intervalKey] !== undefined) {
        const checked = validateSyncIntervalMinutes(body[intervalKey]);
        if (!checked.ok) {
          return err(checked.error, 400);
        }
        patch[intervalKey] = checked.value;
      }
    }

    const existing = await env.DB.prepare(
      'SELECT * FROM outpost_sync_settings WHERE user_id = ?'
    ).bind(userId).first() || {};

    const prevTrackPkg = normalizeToggle(existing.track_shipping_package, DEFAULTS.track_shipping_package);
    const prevTrackStorage = normalizeToggle(existing.track_storage_location, DEFAULTS.track_storage_location);

    const merged = {
      user_id: userId,
      ebay_auto_sync: patch.ebay_auto_sync ?? existing.ebay_auto_sync ?? DEFAULTS.ebay_auto_sync,
      ebay_sync_interval_m: patch.ebay_sync_interval_m ?? clampSyncIntervalMinutes(existing.ebay_sync_interval_m ?? DEFAULTS.ebay_sync_interval_m, DEFAULTS.ebay_sync_interval_m),
      vscout_auto_sync: patch.vscout_auto_sync ?? existing.vscout_auto_sync ?? DEFAULTS.vscout_auto_sync,
      vscout_sync_interval_m: patch.vscout_sync_interval_m ?? clampSyncIntervalMinutes(existing.vscout_sync_interval_m ?? DEFAULTS.vscout_sync_interval_m, DEFAULTS.vscout_sync_interval_m),
      track_shipping_package: patch.track_shipping_package ?? prevTrackPkg,
      track_storage_location: patch.track_storage_location ?? prevTrackStorage
    };

    try {
      await env.DB.prepare(`
        INSERT INTO outpost_sync_settings
          (user_id, ebay_auto_sync, ebay_sync_interval_m, vscout_auto_sync, vscout_sync_interval_m, track_shipping_package, track_storage_location, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(user_id) DO UPDATE SET
          ebay_auto_sync = excluded.ebay_auto_sync,
          ebay_sync_interval_m = excluded.ebay_sync_interval_m,
          vscout_auto_sync = excluded.vscout_auto_sync,
          vscout_sync_interval_m = excluded.vscout_sync_interval_m,
          track_shipping_package = excluded.track_shipping_package,
          track_storage_location = excluded.track_storage_location,
          updated_at = datetime('now')
      `).bind(
        merged.user_id,
        merged.ebay_auto_sync,
        merged.ebay_sync_interval_m,
        merged.vscout_auto_sync,
        merged.vscout_sync_interval_m,
        merged.track_shipping_package,
        merged.track_storage_location
      ).run();
    } catch (upsertErr) {
      const msg = String(upsertErr?.message || '');
      const touchedTracking = patch.track_shipping_package !== undefined || patch.track_storage_location !== undefined;
      if (!touchedTracking && msg.includes('no such column')) {
        await env.DB.prepare(`
          INSERT INTO outpost_sync_settings
            (user_id, ebay_auto_sync, ebay_sync_interval_m, vscout_auto_sync, vscout_sync_interval_m, updated_at)
          VALUES (?, ?, ?, ?, ?, datetime('now'))
          ON CONFLICT(user_id) DO UPDATE SET
            ebay_auto_sync = excluded.ebay_auto_sync,
            ebay_sync_interval_m = excluded.ebay_sync_interval_m,
            vscout_auto_sync = excluded.vscout_auto_sync,
            vscout_sync_interval_m = excluded.vscout_sync_interval_m,
            updated_at = datetime('now')
        `).bind(
          merged.user_id,
          merged.ebay_auto_sync,
          merged.ebay_sync_interval_m,
          merged.vscout_auto_sync,
          merged.vscout_sync_interval_m
        ).run();
      } else {
        throw upsertErr;
      }
    }

    const trackingChanged = (
      (patch.track_shipping_package !== undefined && merged.track_shipping_package !== prevTrackPkg) ||
      (patch.track_storage_location !== undefined && merged.track_storage_location !== prevTrackStorage)
    );
    if (trackingChanged) {
      try {
        const actor = resolveActor(request);
        await runAttentionDetection(env, userId, { trigger: 'manual', actor, mode: 'd1_only' });
      } catch (attErr) {
        console.warn('[sync/settings] d1_only attention refresh after toggle failed:', attErr?.message || attErr);
      }
    }

    const updated = await env.DB.prepare(
      'SELECT * FROM outpost_sync_settings WHERE user_id = ?'
    ).bind(userId).first();

    return ok({
      settings: updated ? {
        ...updated,
        track_shipping_package: normalizeToggle(updated.track_shipping_package, DEFAULTS.track_shipping_package),
        track_storage_location: normalizeToggle(updated.track_storage_location, DEFAULTS.track_storage_location)
      } : { ...merged }
    });
  });
}
