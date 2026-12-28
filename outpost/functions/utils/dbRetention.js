/**
 * dbRetention.js - D1 storage health telemetry and bounded retention pruning.
 *
 * Pure ESM (zero Node-only imports): shared between Cloudflare Workers, admin endpoints,
 * scheduled crons, and tests.
 *
 * Guarantees:
 *   - Static positional `?` bindings only (zero SQL string interpolation).
 *   - NEVER deletes owner inventory, sales, invoices, comps, orders, payouts,
 *     fee reconciliations, immutable sync_audit rows, or ebay_sync_snapshots baselines.
 *   - GET health checks are strictly read-only (zero writes, no DDL).
 */

export const D1_FREE_TIER_LIMIT_BYTES = 500_000_000;
export const DB_WARN_THRESHOLD_PCT = 70;
export const DB_CRITICAL_THRESHOLD_PCT = 85;

export const RETENTION_POLICY = Object.freeze({
  reconcile_keep_runs: 10,
  reconcile_full_diff_runs: 5,
  reconcile_max_age_days: 7,
  webhook_deletion_processed_days: 7,
  webhook_other_days: 30,
  sync_history_days: 30,
  detection_runs_days: 30,
  attention_closed_days: 90,
  never_pruned: Object.freeze([
    'sync_audit',
    'ebay_sync_snapshots',
    'auction_items',
    'auction_sales',
    'auction_invoices',
    'auction_comps',
    'market_comps',
    'listing_traffic',
    'ebay_orders',
    'ebay_order_fulfillments',
    'ebay_payouts',
    'ebay_post_order_cases',
    'ebay_fee_reconciliations',
    'ebay_reconciliation_fee_lines'
  ])
});

function isNoSuchTableError(err) {
  return /no such table/i.test(String(err?.message || err || ''));
}

function toSqliteUtc(ms) {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

function toIsoUtcCutoff(ms) {
  return new Date(ms).toISOString();
}

function roundTo(val, digits = 2) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

/**
 * Computes standardized DB health status, usage percentage, and headroom bytes.
 */
export function buildDbHealthPayload({
  sizeBytes = null,
  limitBytes = D1_FREE_TIER_LIMIT_BYTES,
  tables = [],
  policy = RETENTION_POLICY
} = {}) {
  const validSize = Number.isFinite(Number(sizeBytes)) && Number(sizeBytes) >= 0
    ? Number(sizeBytes)
    : null;
  const limit = Number.isFinite(Number(limitBytes)) && Number(limitBytes) > 0
    ? Number(limitBytes)
    : D1_FREE_TIER_LIMIT_BYTES;
  const usagePct = validSize !== null ? roundTo((validSize / limit) * 100, 1) : null;
  const headroomBytes = validSize !== null ? Math.max(0, limit - validSize) : null;

  let status = 'unknown';
  let warningMessage = null;
  if (usagePct !== null) {
    if (usagePct >= DB_CRITICAL_THRESHOLD_PCT) {
      status = 'critical';
      warningMessage = `Database usage is ${usagePct}% (${roundTo(validSize / 1_000_000, 2)} MB / ${roundTo(limit / 1_000_000, 0)} MB). Run retention prune immediately.`;
    } else if (usagePct >= DB_WARN_THRESHOLD_PCT) {
      status = 'warning';
      warningMessage = `Database usage is ${usagePct}% (${roundTo(validSize / 1_000_000, 2)} MB / ${roundTo(limit / 1_000_000, 0)} MB). Approaching storage limit.`;
    } else {
      status = 'ok';
    }
  }

  return {
    status,
    database_size_bytes: validSize,
    database_size_mb: validSize !== null ? roundTo(validSize / 1_000_000, 2) : null,
    limit_bytes: limit,
    limit_mb: roundTo(limit / 1_000_000, 2),
    headroom_bytes: headroomBytes,
    headroom_mb: headroomBytes !== null ? roundTo(headroomBytes / 1_000_000, 2) : null,
    usage_pct: usagePct,
    warn_threshold_pct: DB_WARN_THRESHOLD_PCT,
    critical_threshold_pct: DB_CRITICAL_THRESHOLD_PCT,
    warning_message: warningMessage,
    tables,
    retention_policy: policy
  };
}

const TABLE_STATS_SPECS = Object.freeze([
  {
    name: 'sync_reconcile_items',
    category: 'retention',
    sql: "SELECT COUNT(*) AS cnt, ROUND(COALESCE(SUM(LENGTH(COALESCE(diff_json,'')) + LENGTH(COALESCE(field_summary_json,''))),0)/1048576.0, 2) AS payload_mb FROM sync_reconcile_items"
  },
  {
    name: 'sync_reconcile_runs',
    category: 'retention',
    sql: "SELECT COUNT(*) AS cnt, ROUND(COALESCE(SUM(LENGTH(COALESCE(summary_json,''))),0)/1048576.0, 2) AS payload_mb FROM sync_reconcile_runs"
  },
  {
    name: 'webhook_events',
    category: 'retention',
    sql: "SELECT COUNT(*) AS cnt, ROUND(COALESCE(SUM(LENGTH(COALESCE(error_message,'')) + 200),0)/1048576.0, 2) AS payload_mb FROM webhook_events"
  },
  {
    name: 'ebay_webhook_events',
    category: 'retention',
    sql: "SELECT COUNT(*) AS cnt, ROUND(COALESCE(SUM(LENGTH(COALESCE(raw_payload,''))),0)/1048576.0, 2) AS payload_mb FROM ebay_webhook_events"
  },
  {
    name: 'outpost_sync_history',
    category: 'retention',
    sql: "SELECT COUNT(*) AS cnt, ROUND(COALESCE(SUM(LENGTH(COALESCE(details,''))),0)/1048576.0, 2) AS payload_mb FROM outpost_sync_history"
  },
  {
    name: 'detection_runs',
    category: 'retention',
    sql: "SELECT COUNT(*) AS cnt, ROUND(COALESCE(SUM(LENGTH(COALESCE(errors_json,'')) + 120),0)/1048576.0, 2) AS payload_mb FROM detection_runs"
  },
  {
    name: 'attention_items',
    category: 'retention_closed_only',
    sql: "SELECT COUNT(*) AS cnt, ROUND(COALESCE(SUM(LENGTH(COALESCE(evidence_json,''))),0)/1048576.0, 2) AS payload_mb FROM attention_items"
  },
  {
    name: 'sync_audit',
    category: 'immutable',
    sql: "SELECT COUNT(*) AS cnt, ROUND(COALESCE(SUM(LENGTH(COALESCE(changes_json,'')) + LENGTH(COALESCE(ebay_error_json,''))),0)/1048576.0, 2) AS payload_mb FROM sync_audit"
  },
  {
    name: 'ebay_sync_snapshots',
    category: 'baseline',
    sql: "SELECT COUNT(*) AS cnt, ROUND(COALESCE(SUM(LENGTH(COALESCE(outpost_snapshot_json,'')) + LENGTH(COALESCE(ebay_snapshot_json,''))),0)/1048576.0, 2) AS payload_mb FROM ebay_sync_snapshots"
  },
  {
    name: 'auction_items',
    category: 'owner_data',
    sql: "SELECT COUNT(*) AS cnt, 0 AS payload_mb FROM auction_items"
  },
  {
    name: 'auction_sales',
    category: 'owner_data',
    sql: "SELECT COUNT(*) AS cnt, 0 AS payload_mb FROM auction_sales"
  },
  {
    name: 'auction_invoices',
    category: 'owner_data',
    sql: "SELECT COUNT(*) AS cnt, 0 AS payload_mb FROM auction_invoices"
  }
]);

/**
 * Read-only database health and table size inspection for Admin/health endpoints.
 * Executes zero writes and zero DDL. Gracefully skips unmigrated tables.
 */
export async function getDbHealthStats(db, options = {}) {
  const limitBytes = options.limitBytes || D1_FREE_TIER_LIMIT_BYTES;
  if (!db) {
    return buildDbHealthPayload({ sizeBytes: null, limitBytes, tables: [] });
  }

  let sizeBytes = Number.isFinite(Number(options.sizeBytes)) ? Number(options.sizeBytes) : null;
  const tables = [];

  for (const spec of TABLE_STATS_SPECS) {
    try {
      const res = await db.prepare(spec.sql).all();
      const row = res?.results?.[0] || {};
      const metaSize = res?.meta?.size_after;
      if (Number.isFinite(Number(metaSize)) && Number(metaSize) >= 0) {
        sizeBytes = Number(metaSize);
      }
      tables.push({
        table: spec.name,
        category: spec.category,
        row_count: Number(row.cnt || 0),
        payload_mb: roundTo(row.payload_mb || 0, 2)
      });
    } catch (e) {
      if (!isNoSuchTableError(e)) {
        tables.push({
          table: spec.name,
          category: spec.category,
          row_count: null,
          payload_mb: null,
          error: 'query_failed'
        });
      }
    }
  }

  tables.sort((a, b) => (Number(b.payload_mb || 0) - Number(a.payload_mb || 0)) || (Number(b.row_count || 0) - Number(a.row_count || 0)));

  return buildDbHealthPayload({ sizeBytes, limitBytes, tables });
}

/**
 * Runs bounded, safe retention pruning across operational tables.
 * NEVER touches sync_audit, ebay_sync_snapshots, or any owner inventory/sales/financial table.
 */
export async function pruneDatabaseRetention(db, options = {}) {
  if (!db) {
    return { ok: false, skipped: true, reason: 'no_db', pruned: {}, skipped_tables: [] };
  }

  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const maxReconcileRuns = Math.max(1, Math.min(25, Number(options.maxReconcileRunsPerBatch ?? 10)));
  const maxRowsPerTable = Math.max(1, Math.min(500, Number(options.maxRowsPerTable ?? 250)));

  const policy = {
    ...RETENTION_POLICY,
    ...(options.policy && typeof options.policy === 'object' ? options.policy : {})
  };

  const reconcileCutoff = toSqliteUtc(nowMs - policy.reconcile_max_age_days * 86400_000);
  const webhookDelCutoff = toSqliteUtc(nowMs - policy.webhook_deletion_processed_days * 86400_000);
  const webhookOtherCutoff = toSqliteUtc(nowMs - policy.webhook_other_days * 86400_000);
  const syncHistoryCutoffIso = toIsoUtcCutoff(nowMs - policy.sync_history_days * 86400_000);
  const detectionRunsCutoffIso = toIsoUtcCutoff(nowMs - policy.detection_runs_days * 86400_000);
  const attentionCutoff = toSqliteUtc(nowMs - policy.attention_closed_days * 86400_000);

  const pruned = {
    sync_reconcile_runs: 0,
    sync_reconcile_items: 0,
    sync_reconcile_diffs_stripped: 0,
    webhook_events_deletion: 0,
    webhook_events_other: 0,
    ebay_webhook_events_deletion: 0,
    ebay_webhook_events_other: 0,
    outpost_sync_history: 0,
    detection_runs: 0,
    attention_items_closed: 0
  };
  const skippedTables = [];
  let sizeAfterBytes = null;

  const trackMeta = (res) => {
    const s = res?.meta?.size_after;
    if (Number.isFinite(Number(s)) && Number(s) >= 0) sizeAfterBytes = Number(s);
    return Number(res?.meta?.changes || 0);
  };

  // 1. Prune sync_reconcile_runs + child sync_reconcile_items older than reconcile_max_age_days,
  //    ALWAYS preserving at least reconcile_keep_runs most recent runs.
  try {
    const oldRunsRes = await db.prepare(`
      SELECT id
      FROM sync_reconcile_runs
      WHERE started_at < ?
        AND id NOT IN (
          SELECT id FROM sync_reconcile_runs
          ORDER BY started_at DESC, rowid DESC
          LIMIT ?
        )
      ORDER BY started_at ASC, rowid ASC
      LIMIT ?
    `).bind(reconcileCutoff, policy.reconcile_keep_runs, maxReconcileRuns).all();
    const oldRunIds = (oldRunsRes?.results || []).map(r => r?.id).filter(Boolean);
    trackMeta(oldRunsRes);

    for (const runId of oldRunIds) {
      const delItems = await db.prepare('DELETE FROM sync_reconcile_items WHERE run_id = ?').bind(runId).run();
      pruned.sync_reconcile_items += trackMeta(delItems);
      const delRun = await db.prepare('DELETE FROM sync_reconcile_runs WHERE id = ?').bind(runId).run();
      pruned.sync_reconcile_runs += trackMeta(delRun);
    }

    // 1b. Strip heavy diff_json payloads beyond the latest reconcile_full_diff_runs runs
    const stripRes = await db.prepare(`
      UPDATE sync_reconcile_items
      SET diff_json = NULL
      WHERE rowid IN (
        SELECT rowid FROM sync_reconcile_items
        WHERE diff_json IS NOT NULL
          AND run_id NOT IN (
            SELECT id FROM sync_reconcile_runs
            ORDER BY started_at DESC, rowid DESC
            LIMIT ?
          )
        LIMIT ?
      )
    `).bind(policy.reconcile_full_diff_runs, maxRowsPerTable).run();
    pruned.sync_reconcile_diffs_stripped += trackMeta(stripRes);
  } catch (e) {
    if (isNoSuchTableError(e)) skippedTables.push('sync_reconcile_runs');
    else throw e;
  }

  // 2. webhook_events: 7d for verified processed/test account deletions, 30d for all others
  try {
    const whDel = await db.prepare(`
      DELETE FROM webhook_events
      WHERE rowid IN (
        SELECT rowid FROM webhook_events
        WHERE provider = 'ebay'
          AND topic = 'MARKETPLACE_ACCOUNT_DELETION'
          AND verification_status = 'verified'
          AND processing_outcome IN ('processed', 'test_notification_ok')
          AND received_at < ?
        ORDER BY received_at ASC
        LIMIT ?
      )
    `).bind(webhookDelCutoff, maxRowsPerTable).run();
    pruned.webhook_events_deletion += trackMeta(whDel);

    const whOther = await db.prepare(`
      DELETE FROM webhook_events
      WHERE rowid IN (
        SELECT rowid FROM webhook_events
        WHERE received_at < ?
        ORDER BY received_at ASC
        LIMIT ?
      )
    `).bind(webhookOtherCutoff, maxRowsPerTable).run();
    pruned.webhook_events_other += trackMeta(whOther);
  } catch (e) {
    if (isNoSuchTableError(e)) skippedTables.push('webhook_events');
    else throw e;
  }

  // 3. ebay_webhook_events (legacy): 7d for processed account deletions, 30d for all others
  try {
    const legDel = await db.prepare(`
      DELETE FROM ebay_webhook_events
      WHERE rowid IN (
        SELECT rowid FROM ebay_webhook_events
        WHERE event_type = 'MARKETPLACE_ACCOUNT_DELETION'
          AND processed = 1
          AND received_at < ?
        ORDER BY received_at ASC
        LIMIT ?
      )
    `).bind(webhookDelCutoff, maxRowsPerTable).run();
    pruned.ebay_webhook_events_deletion += trackMeta(legDel);

    const legOther = await db.prepare(`
      DELETE FROM ebay_webhook_events
      WHERE rowid IN (
        SELECT rowid FROM ebay_webhook_events
        WHERE received_at < ?
        ORDER BY received_at ASC
        LIMIT ?
      )
    `).bind(webhookOtherCutoff, maxRowsPerTable).run();
    pruned.ebay_webhook_events_other += trackMeta(legOther);
  } catch (e) {
    if (isNoSuchTableError(e)) skippedTables.push('ebay_webhook_events');
    else throw e;
  }

  // 4. outpost_sync_history: 30d (ISO timestamps)
  try {
    const histDel = await db.prepare(`
      DELETE FROM outpost_sync_history
      WHERE rowid IN (
        SELECT rowid FROM outpost_sync_history
        WHERE started_at < ?
        ORDER BY started_at ASC
        LIMIT ?
      )
    `).bind(syncHistoryCutoffIso, maxRowsPerTable).run();
    pruned.outpost_sync_history += trackMeta(histDel);
  } catch (e) {
    if (isNoSuchTableError(e)) skippedTables.push('outpost_sync_history');
    else throw e;
  }

  // 5. detection_runs: 30d (ISO timestamps)
  try {
    const detDel = await db.prepare(`
      DELETE FROM detection_runs
      WHERE rowid IN (
        SELECT rowid FROM detection_runs
        WHERE started_at < ?
        ORDER BY started_at ASC
        LIMIT ?
      )
    `).bind(detectionRunsCutoffIso, maxRowsPerTable).run();
    pruned.detection_runs += trackMeta(detDel);
  } catch (e) {
    if (isNoSuchTableError(e)) skippedTables.push('detection_runs');
    else throw e;
  }

  // 6. attention_items: ONLY resolved/dismissed older than 90d (never open or snoozed)
  try {
    const attDel = await db.prepare(`
      DELETE FROM attention_items
      WHERE rowid IN (
        SELECT rowid FROM attention_items
        WHERE status IN ('resolved', 'dismissed')
          AND COALESCE(resolved_at, updated_at, last_seen_at) < ?
        ORDER BY COALESCE(resolved_at, updated_at, last_seen_at) ASC
        LIMIT ?
      )
    `).bind(attentionCutoff, maxRowsPerTable).run();
    pruned.attention_items_closed += trackMeta(attDel);
  } catch (e) {
    if (isNoSuchTableError(e)) skippedTables.push('attention_items');
    else throw e;
  }

  const health = buildDbHealthPayload({
    sizeBytes: sizeAfterBytes,
    limitBytes: options.limitBytes || D1_FREE_TIER_LIMIT_BYTES,
    tables: [],
    policy
  });

  if (health.status === 'warning' || health.status === 'critical') {
    console.warn(JSON.stringify({
      event: 'db_storage_warning',
      status: health.status,
      usage_pct: health.usage_pct,
      database_size_bytes: health.database_size_bytes,
      headroom_bytes: health.headroom_bytes,
      limit_bytes: health.limit_bytes,
      pruned
    }));
  }

  return {
    ok: true,
    skipped: false,
    pruned,
    size_after_bytes: sizeAfterBytes,
    db_health: health,
    skipped_tables: skippedTables
  };
}
