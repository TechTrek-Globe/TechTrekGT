/**
 * syncLogger.js - Sync history logging and sync settings persistence for Outpost.
 *
 * Provides atomic tracking of platform sync runs (eBay, VineScout, Amazon, Webhooks).
 * Records failure states, error messages, and partial-sync item breakdowns to
 * outpost_sync_history and keeps outpost_sync_settings synchronized so the UI
 * can accurately inform the user of sync status.
 */

const initializedDbs = new WeakSet();

/**
 * Ensures the outpost_sync_history table exists once per database instance.
 *
 * @param {object} db - Cloudflare D1 database binding
 */
export async function ensureSyncHistoryTable(db) {
  if (!db || initializedDbs.has(db)) return;
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS outpost_sync_history (
        id              TEXT PRIMARY KEY,
        user_id         TEXT NOT NULL,
        sync_type       TEXT NOT NULL,
        status          TEXT NOT NULL,
        items_total     INTEGER NOT NULL DEFAULT 0,
        items_synced    INTEGER NOT NULL DEFAULT 0,
        items_failed    INTEGER NOT NULL DEFAULT 0,
        error_message   TEXT,
        details         TEXT,
        started_at      TEXT NOT NULL DEFAULT (datetime('now')),
        completed_at    TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `).run();
    await db.prepare(
      'CREATE INDEX IF NOT EXISTS idx_sync_history_user ON outpost_sync_history(user_id, started_at DESC)'
    ).run();
    initializedDbs.add(db);
  } catch (_) {}
}

/**
 * Records a sync run result in outpost_sync_history and updates outpost_sync_settings.
 *
 * @param {object} env - Cloudflare Worker environment with DB binding
 * @param {string} userId - Authenticated user ID
 * @param {object} params
 * @param {string} [params.syncType='ebay'] - 'ebay' | 'vscout' | 'webhook' | 'amazon'
 * @param {string} [params.status='success'] - 'success' | 'partial' | 'failed'
 * @param {number} [params.itemsTotal=0] - Total items targeted for sync
 * @param {number} [params.itemsSynced=0] - Number of items successfully synced
 * @param {number} [params.itemsFailed=0] - Number of items that failed
 * @param {string|null} [params.errorMessage=null] - Top-level error description
 * @param {object|array|null} [params.details=null] - Item-level failure breakdowns
 * @param {string} [params.startedAt] - ISO timestamp when sync run began
 * @returns {Promise<{ runId: string }>}
 */
export async function recordSyncRun(env, userId, {
  syncType = 'ebay',
  status = 'success',
  itemsTotal = 0,
  itemsSynced = 0,
  itemsFailed = 0,
  errorMessage = null,
  details = null,
  startedAt = new Date().toISOString()
}) {
  if (!env || !env.DB || !userId) return { runId: null };

  const runId = `sync_${crypto.randomUUID()}`;
  const completedAt = new Date().toISOString();
  const detailsJson = details ? JSON.stringify(details).slice(0, 10000) : null;
  const cleanErrMsg = errorMessage ? String(errorMessage).slice(0, 1000) : null;

  // 1. Log run to outpost_sync_history
  try {
    await ensureSyncHistoryTable(env.DB);
    await env.DB.prepare(`
      INSERT INTO outpost_sync_history
        (id, user_id, sync_type, status, items_total, items_synced, items_failed, error_message, details, started_at, completed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      runId,
      userId,
      syncType,
      status,
      itemsTotal,
      itemsSynced,
      itemsFailed,
      cleanErrMsg,
      detailsJson,
      startedAt,
      completedAt
    ).run();
  } catch (err) {
    console.error('[syncLogger] Failed to write to outpost_sync_history:', err);
  }

  // 2. Update outpost_sync_settings
  try {
    const isEbay = syncType === 'ebay';
    const isVscout = syncType === 'vscout';

    if (isEbay) {
      if (status === 'success') {
        // ACTUAL SUCCESS: stamp last_ebay_sync_at, status='success', clear error
        await env.DB.prepare(`
          INSERT INTO outpost_sync_settings
            (user_id, ebay_auto_sync, ebay_sync_interval_m, vscout_auto_sync, vscout_sync_interval_m, last_ebay_sync_at, last_ebay_sync_status, last_ebay_sync_error, updated_at)
          VALUES (
            ?,
            COALESCE((SELECT ebay_auto_sync FROM outpost_sync_settings WHERE user_id = ?), 0),
            COALESCE((SELECT ebay_sync_interval_m FROM outpost_sync_settings WHERE user_id = ?), 30),
            COALESCE((SELECT vscout_auto_sync FROM outpost_sync_settings WHERE user_id = ?), 0),
            COALESCE((SELECT vscout_sync_interval_m FROM outpost_sync_settings WHERE user_id = ?), 60),
            datetime('now'),
            'success',
            NULL,
            datetime('now')
          )
          ON CONFLICT(user_id) DO UPDATE SET
            last_ebay_sync_at = datetime('now'),
            last_ebay_sync_status = 'success',
            last_ebay_sync_error = NULL,
            updated_at = datetime('now')
        `).bind(userId, userId, userId, userId, userId).run();
      } else if (status === 'partial') {
        // PARTIAL: preserve existing last_ebay_sync_at, document status='partial' and error
        await env.DB.prepare(`
          INSERT INTO outpost_sync_settings
            (user_id, ebay_auto_sync, ebay_sync_interval_m, vscout_auto_sync, vscout_sync_interval_m, last_ebay_sync_status, last_ebay_sync_error, updated_at)
          VALUES (
            ?,
            COALESCE((SELECT ebay_auto_sync FROM outpost_sync_settings WHERE user_id = ?), 0),
            COALESCE((SELECT ebay_sync_interval_m FROM outpost_sync_settings WHERE user_id = ?), 30),
            COALESCE((SELECT vscout_auto_sync FROM outpost_sync_settings WHERE user_id = ?), 0),
            COALESCE((SELECT vscout_sync_interval_m FROM outpost_sync_settings WHERE user_id = ?), 60),
            'partial',
            ?,
            datetime('now')
          )
          ON CONFLICT(user_id) DO UPDATE SET
            last_ebay_sync_status = 'partial',
            last_ebay_sync_error = ?,
            updated_at = datetime('now')
        `).bind(userId, userId, userId, userId, userId, cleanErrMsg, cleanErrMsg).run();
      } else {
        // FAILED: NEVER stamp last_ebay_sync_at! Document failure and error message.
        await env.DB.prepare(`
          INSERT INTO outpost_sync_settings
            (user_id, ebay_auto_sync, ebay_sync_interval_m, vscout_auto_sync, vscout_sync_interval_m, last_ebay_sync_status, last_ebay_sync_error, updated_at)
          VALUES (
            ?,
            COALESCE((SELECT ebay_auto_sync FROM outpost_sync_settings WHERE user_id = ?), 0),
            COALESCE((SELECT ebay_sync_interval_m FROM outpost_sync_settings WHERE user_id = ?), 30),
            COALESCE((SELECT vscout_auto_sync FROM outpost_sync_settings WHERE user_id = ?), 0),
            COALESCE((SELECT vscout_sync_interval_m FROM outpost_sync_settings WHERE user_id = ?), 60),
            'failed',
            ?,
            datetime('now')
          )
          ON CONFLICT(user_id) DO UPDATE SET
            last_ebay_sync_status = 'failed',
            last_ebay_sync_error = ?,
            updated_at = datetime('now')
        `).bind(userId, userId, userId, userId, userId, cleanErrMsg, cleanErrMsg).run();
      }
    } else if (isVscout) {
      if (status === 'success') {
        await env.DB.prepare(`
          INSERT INTO outpost_sync_settings
            (user_id, ebay_auto_sync, ebay_sync_interval_m, vscout_auto_sync, vscout_sync_interval_m, last_vscout_sync_at, last_vscout_sync_status, last_vscout_sync_error, updated_at)
          VALUES (
            ?,
            COALESCE((SELECT ebay_auto_sync FROM outpost_sync_settings WHERE user_id = ?), 0),
            COALESCE((SELECT ebay_sync_interval_m FROM outpost_sync_settings WHERE user_id = ?), 30),
            COALESCE((SELECT vscout_auto_sync FROM outpost_sync_settings WHERE user_id = ?), 0),
            COALESCE((SELECT vscout_sync_interval_m FROM outpost_sync_settings WHERE user_id = ?), 60),
            datetime('now'),
            'success',
            NULL,
            datetime('now')
          )
          ON CONFLICT(user_id) DO UPDATE SET
            last_vscout_sync_at = datetime('now'),
            last_vscout_sync_status = 'success',
            last_vscout_sync_error = NULL,
            updated_at = datetime('now')
        `).bind(userId, userId, userId, userId, userId).run();
      } else {
        await env.DB.prepare(`
          INSERT INTO outpost_sync_settings
            (user_id, ebay_auto_sync, ebay_sync_interval_m, vscout_auto_sync, vscout_sync_interval_m, last_vscout_sync_status, last_vscout_sync_error, updated_at)
          VALUES (
            ?,
            COALESCE((SELECT ebay_auto_sync FROM outpost_sync_settings WHERE user_id = ?), 0),
            COALESCE((SELECT ebay_sync_interval_m FROM outpost_sync_settings WHERE user_id = ?), 30),
            COALESCE((SELECT vscout_auto_sync FROM outpost_sync_settings WHERE user_id = ?), 0),
            COALESCE((SELECT vscout_sync_interval_m FROM outpost_sync_settings WHERE user_id = ?), 60),
            ?,
            ?,
            datetime('now')
          )
          ON CONFLICT(user_id) DO UPDATE SET
            last_vscout_sync_status = ?,
            last_vscout_sync_error = ?,
            updated_at = datetime('now')
        `).bind(userId, userId, userId, userId, userId, status, cleanErrMsg, status, cleanErrMsg).run();
      }
    }
  } catch (err) {
    console.error('[syncLogger] Failed to update outpost_sync_settings:', err);
  }

  return { runId };
}

const PIPELINE_UPSERT_SQL = Object.freeze({
  operations: `
    INSERT INTO outpost_sync_settings (
      user_id, ebay_auto_sync, ebay_sync_interval_m, vscout_auto_sync, vscout_sync_interval_m,
      last_operations_sync_at, last_operations_sync_status, updated_at
    ) VALUES (
      ?,
      COALESCE((SELECT ebay_auto_sync FROM outpost_sync_settings WHERE user_id = ?), 0),
      COALESCE((SELECT ebay_sync_interval_m FROM outpost_sync_settings WHERE user_id = ?), 30),
      COALESCE((SELECT vscout_auto_sync FROM outpost_sync_settings WHERE user_id = ?), 0),
      COALESCE((SELECT vscout_sync_interval_m FROM outpost_sync_settings WHERE user_id = ?), 60),
      datetime('now'),
      ?,
      datetime('now')
    )
    ON CONFLICT(user_id) DO UPDATE SET
      last_operations_sync_at = datetime('now'),
      last_operations_sync_status = ?,
      updated_at = datetime('now')
  `,
  reconcile: `
    INSERT INTO outpost_sync_settings (
      user_id, ebay_auto_sync, ebay_sync_interval_m, vscout_auto_sync, vscout_sync_interval_m,
      last_reconcile_at, last_reconcile_status, updated_at
    ) VALUES (
      ?,
      COALESCE((SELECT ebay_auto_sync FROM outpost_sync_settings WHERE user_id = ?), 0),
      COALESCE((SELECT ebay_sync_interval_m FROM outpost_sync_settings WHERE user_id = ?), 30),
      COALESCE((SELECT vscout_auto_sync FROM outpost_sync_settings WHERE user_id = ?), 0),
      COALESCE((SELECT vscout_sync_interval_m FROM outpost_sync_settings WHERE user_id = ?), 60),
      datetime('now'),
      ?,
      datetime('now')
    )
    ON CONFLICT(user_id) DO UPDATE SET
      last_reconcile_at = datetime('now'),
      last_reconcile_status = ?,
      updated_at = datetime('now')
  `,
  attention: `
    INSERT INTO outpost_sync_settings (
      user_id, ebay_auto_sync, ebay_sync_interval_m, vscout_auto_sync, vscout_sync_interval_m,
      last_attention_run_at, last_attention_run_status, updated_at
    ) VALUES (
      ?,
      COALESCE((SELECT ebay_auto_sync FROM outpost_sync_settings WHERE user_id = ?), 0),
      COALESCE((SELECT ebay_sync_interval_m FROM outpost_sync_settings WHERE user_id = ?), 30),
      COALESCE((SELECT vscout_auto_sync FROM outpost_sync_settings WHERE user_id = ?), 0),
      COALESCE((SELECT vscout_sync_interval_m FROM outpost_sync_settings WHERE user_id = ?), 60),
      datetime('now'),
      ?,
      datetime('now')
    )
    ON CONFLICT(user_id) DO UPDATE SET
      last_attention_run_at = datetime('now'),
      last_attention_run_status = ?,
      updated_at = datetime('now')
  `,
  sync_all: `
    INSERT INTO outpost_sync_settings (
      user_id, ebay_auto_sync, ebay_sync_interval_m, vscout_auto_sync, vscout_sync_interval_m,
      last_sync_all_at, last_sync_all_status, updated_at
    ) VALUES (
      ?,
      COALESCE((SELECT ebay_auto_sync FROM outpost_sync_settings WHERE user_id = ?), 0),
      COALESCE((SELECT ebay_sync_interval_m FROM outpost_sync_settings WHERE user_id = ?), 30),
      COALESCE((SELECT vscout_auto_sync FROM outpost_sync_settings WHERE user_id = ?), 0),
      COALESCE((SELECT vscout_sync_interval_m FROM outpost_sync_settings WHERE user_id = ?), 60),
      datetime('now'),
      ?,
      datetime('now')
    )
    ON CONFLICT(user_id) DO UPDATE SET
      last_sync_all_at = datetime('now'),
      last_sync_all_status = ?,
      updated_at = datetime('now')
  `
});

/**
 * Stamps per-pipeline freshness timestamps on outpost_sync_settings.
 * NEVER touches last_ebay_sync_at (which is reserved strictly for 100% listing pull success).
 */
export async function stampPipelineFreshness(env, userId, pipeline, status = 'success') {
  if (!env?.DB || !userId) return;
  const sql = PIPELINE_UPSERT_SQL[pipeline];
  if (!sql) return;
  await ensureSyncHistoryTable(env.DB);
  const cleanStatus = String(status || 'success').slice(0, 40);
  try {
    await env.DB.prepare(sql).bind(userId, userId, userId, userId, userId, cleanStatus, cleanStatus).run();
  } catch (err) {
    const msg = String(err?.message || '');
    if (!msg.includes('no such column')) {
      console.warn(`[syncLogger] stampPipelineFreshness(${pipeline}) failed:`, msg);
    }
  }
}

/**
 * Reads unified per-pipeline freshness timestamps for dashboard and settings views,
 * with fallbacks to existing operational tables if Migration 0030 columns are null/absent.
 */
export async function readPipelineFreshness(db, userId) {
  const out = {
    last_listing_pull_at: null,
    last_listing_pull_status: null,
    last_operations_pull_at: null,
    last_operations_pull_status: null,
    last_reconcile_at: null,
    last_reconcile_status: null,
    last_attention_run_at: null,
    last_attention_run_status: null,
    last_sync_all_at: null,
    last_sync_all_status: null,
    cron_interval_minutes: 30,
    server_side_cron: true,
    ebay_auto_sync: 0
  };
  if (!db || !userId) return out;

  try {
    const row = await db.prepare('SELECT * FROM outpost_sync_settings WHERE user_id = ?').bind(userId).first();
    if (row) {
      out.ebay_auto_sync = Number(row.ebay_auto_sync || 0);
      out.cron_interval_minutes = Math.max(5, Number(row.ebay_sync_interval_m || 30));
      out.last_listing_pull_at = row.last_ebay_sync_at || null;
      out.last_listing_pull_status = row.last_ebay_sync_status || null;
      out.last_operations_pull_at = row.last_operations_sync_at || null;
      out.last_operations_pull_status = row.last_operations_sync_status || null;
      out.last_reconcile_at = row.last_reconcile_at || null;
      out.last_reconcile_status = row.last_reconcile_status || null;
      out.last_attention_run_at = row.last_attention_run_at || null;
      out.last_attention_run_status = row.last_attention_run_status || null;
      out.last_sync_all_at = row.last_sync_all_at || null;
      out.last_sync_all_status = row.last_sync_all_status || null;
    }
  } catch (_) {}

  if (!out.last_operations_pull_at) {
    try {
      const snap = await db.prepare(
        'SELECT synced_at, last_pull_status FROM ebay_funds_snapshots WHERE user_id = ? LIMIT 1'
      ).bind(userId).first();
      if (snap?.synced_at) {
        out.last_operations_pull_at = snap.synced_at;
        out.last_operations_pull_status = out.last_operations_pull_status || snap.last_pull_status || 'success';
      }
    } catch (_) {}
  }

  if (!out.last_reconcile_at) {
    try {
      const rec = await db.prepare(
        'SELECT completed_at, status FROM sync_reconcile_runs WHERE user_id = ? ORDER BY completed_at DESC LIMIT 1'
      ).bind(userId).first();
      if (rec?.completed_at) {
        out.last_reconcile_at = rec.completed_at;
        out.last_reconcile_status = out.last_reconcile_status || rec.status || 'reviewed';
      }
    } catch (_) {}
  }

  if (!out.last_attention_run_at) {
    try {
      const det = await db.prepare(
        'SELECT completed_at, status FROM detection_runs WHERE user_id = ? ORDER BY completed_at DESC LIMIT 1'
      ).bind(userId).first();
      if (det?.completed_at) {
        out.last_attention_run_at = det.completed_at;
        out.last_attention_run_status = out.last_attention_run_status || det.status || 'success';
      }
    } catch (_) {}
  }

  return out;
}
