import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { executeEbayPull } from '../ebay/sync-all.js';
import { pullEbayOperations } from '../../utils/ebayOperations.js';
import { executeReconcileInventory } from '../ebay/reconcile-inventory.js';
import { reconcileSoldEbaySales, repairStaleSoldListingStatus } from '../../utils/soldReconciliation.js';
import { runAttentionDetection } from '../../utils/attentionEngine.js';
import { SYNC_OPERATIONS } from '../../utils/syncModel.js';
import { resolveActor, createOperationId, writeSyncAuditSafe } from '../../utils/syncAudit.js';
import { stampPipelineFreshness, readPipelineFreshness } from '../../utils/syncLogger.js';

const WORKER_SUBREQUEST_CEILING = 50;
const OPS_BUDGET_SAFETY_FLOOR = 44;

/**
 * Runs the full 5-step Outpost sync pipeline in order while sharing one canonical
 * eBay inventory + orders fetch so total subrequests stay safely under 50:
 *   1. Listing Pull (executeEbayPull)
 *   2. Operations Pull (pullEbayOperations, reusing accessToken + bounded tracking)
 *   3. Reconcile (executeReconcileInventory, 0 extra eBay subrequests)
 *   4. Sold-Item Fee/Label Reconciliation (reconcileSoldEbaySales, read-only Orders/Finances)
 *   5. Attention Detection (runAttentionDetection mode='full', 0 extra eBay subrequests)
 */
export async function executeSyncAllPipeline(env, userId, options = {}) {
  if (!env?.DB) {
    return { httpStatus: 500, body: { success: false, error: 'Database not available' } };
  }
  if (!userId) {
    return { httpStatus: 400, body: { success: false, error: 'Missing userId' } };
  }

  const isAutoPoll = Boolean(options.isAutoPoll);
  const actor = options.actor || (isAutoPoll ? 'system_job' : 'jon_ui');
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const forceAnalytics = Boolean(options.forceAnalytics);
  const operationId = createOperationId('syncall');

  const steps = {
    listing_pull: { status: 'skipped', subrequest_count: 0 },
    operations_pull: { status: 'skipped', subrequest_count: 0 },
    reconcile: { status: 'skipped', subrequest_count: 0 },
    sold_reconciliation: { status: 'skipped', subrequest_count: 0 },
    auto_repair: { status: 'skipped', subrequest_count: 0 },
    attention: { status: 'skipped', subrequest_count: 0 }
  };

  let subrequestsUsed = 0;
  let pipelineCtx = {};

  // Step 1: Listing Pull
  try {
    const pullRes = await executeEbayPull(env, userId, {
      actor,
      isAutoPoll,
      forceAnalytics,
      skipPostPullAttention: true,
      cooldownMs: isAutoPoll ? (options.cooldownMs ?? 3 * 60 * 1000) : 0,
      nowMs
    });
    pipelineCtx = pullRes?._pipelineContext || {};
    const pullSubreqs = Number(pipelineCtx.subrequestCount ?? pullRes?.body?.subrequest_count ?? 0);
    subrequestsUsed += pullSubreqs;
    steps.listing_pull = {
      status: pullRes?.body?.skipped ? 'skipped' : (pullRes?.body?.status || (pullRes?.httpStatus === 200 ? 'success' : 'failed')),
      subrequest_count: pullSubreqs,
      updated_count: pullRes?.body?.updated_count ?? 0,
      sold_recorded_count: pullRes?.body?.sold_recorded_count ?? 0,
      conflict_count: pullRes?.body?.conflict_count ?? 0,
      error: pullRes?.httpStatus !== 200 ? (pullRes?.body?.error || 'Listing pull failed') : undefined
    };
  } catch (e) {
    steps.listing_pull = {
      status: 'failed',
      subrequest_count: 0,
      error: e?.message || 'Listing pull failed'
    };
  }

  // Step 2: Operations Pull (reuses accessToken and caps tracking fetches to stay under 50 subrequests)
  const remainingForOps = Math.max(0, OPS_BUDGET_SAFETY_FLOOR - subrequestsUsed - 5);
  const maxTrackingFetches = Math.min(6, remainingForOps);
  try {
    const opsRes = await pullEbayOperations(env, userId, {
      actor,
      accessToken: pipelineCtx.accessToken || null,
      maxTrackingFetches,
      skipAttentionRefresh: true
    });
    const opsSubreqs = Number(opsRes?.subrequest_count || 0);
    subrequestsUsed += opsSubreqs;
    steps.operations_pull = {
      status: opsRes?.status || (opsRes?.success ? 'success' : 'failed'),
      subrequest_count: opsSubreqs,
      orders: opsRes?.pillar_status?.orders?.count ?? 0,
      tracking_fetched: opsRes?.pillar_status?.tracking?.fetched ?? 0,
      transactions: opsRes?.pillar_status?.finances_transactions?.count ?? 0,
      staged_sales: opsRes?.pillar_status?.finances_transactions?.staged_sales ?? 0,
      skipped_partial_window: opsRes?.pillar_status?.finances_transactions?.skipped_partial_window ?? 0,
      skipped_partial_window_orders: opsRes?.pillar_status?.finances_transactions?.skipped_partial_window_orders ?? [],
      payouts: opsRes?.pillar_status?.payouts?.count ?? 0,
      pillar_status: opsRes?.pillar_status || null
    };
  } catch (e) {
    steps.operations_pull = {
      status: 'failed',
      subrequest_count: 0,
      error: e?.message || 'Operations pull failed'
    };
  }

  // Step 3: Reconcile (reuses preloadedCanonical & recentOrders -> 0 extra eBay subrequests)
  try {
    const recRes = await executeReconcileInventory(env, userId, {
      actor,
      accessToken: pipelineCtx.accessToken || null,
      preloadedCanonical: pipelineCtx.preloadedCanonical || null,
      preloadedOrders: pipelineCtx.recentOrders || null,
      deep: true
    });
    const recSubreqs = Number(recRes?.body?.subrequest_count || 0);
    subrequestsUsed += recSubreqs;
    steps.reconcile = {
      status: recRes?.httpStatus === 200 ? 'success' : 'failed',
      subrequest_count: recSubreqs,
      run_id: recRes?.body?.run_id || null,
      counts: recRes?.body?.counts || null,
      error: recRes?.httpStatus !== 200 ? (recRes?.body?.error || 'Reconcile failed') : undefined
    };
  } catch (e) {
    steps.reconcile = {
      status: 'failed',
      subrequest_count: 0,
      error: e?.message || 'Reconcile failed'
    };
  }

  // Step 4: Sold-Item Fee/Label Reconciliation (read-only Orders/Finances, skips manual sales)
  const remainingForSoldRecon = Math.max(0, OPS_BUDGET_SAFETY_FLOOR - subrequestsUsed);
  try {
    const soldReconRes = await reconcileSoldEbaySales(env, userId, {
      actor,
      accessToken: pipelineCtx.accessToken || null,
      preloadedOrders: pipelineCtx.recentOrders || null,
      maxSubrequests: Math.min(8, remainingForSoldRecon),
      nowMs
    });
    const soldReconSubreqs = Number(soldReconRes?.subrequest_count || 0);
    subrequestsUsed += soldReconSubreqs;
    steps.sold_reconciliation = {
      status: soldReconRes?.status || 'success',
      subrequest_count: soldReconSubreqs,
      checked: soldReconRes?.checked ?? 0,
      updated: soldReconRes?.updated ?? 0,
      pending_label: soldReconRes?.pending_label ?? 0,
      errors: soldReconRes?.errors ?? 0
    };
  } catch (e) {
    steps.sold_reconciliation = {
      status: 'failed',
      subrequest_count: 0,
      error: e?.message || 'Sold-item reconciliation failed'
    };
  }

  // Step 4b: Local-only auto-repair of stale listing_status='Active' on Sold items where live_ebay_active is false
  let autoRepairedItemIds = [];
  try {
    const repairRes = await repairStaleSoldListingStatus(env, userId, {
      actor,
      preloadedCanonical: pipelineCtx.preloadedCanonical || null,
      route: isAutoPoll ? 'cron:sync_all' : 'POST /api/sync/all'
    });
    autoRepairedItemIds = Array.isArray(repairRes?.repaired_item_ids) ? repairRes.repaired_item_ids : [];
    steps.auto_repair = {
      status: repairRes?.status || 'success',
      subrequest_count: 0,
      repaired: repairRes?.repaired ?? 0,
      skipped_live: repairRes?.skipped_live ?? 0,
      skipped_unknown: repairRes?.skipped_unknown ?? 0,
      repaired_skus: repairRes?.repaired_skus ?? [],
      errors: repairRes?.errors ?? 0
    };
  } catch (e) {
    steps.auto_repair = {
      status: 'failed',
      subrequest_count: 0,
      error: e?.message || 'Auto-repair failed'
    };
  }

  // Step 5: Full Attention Detection (reuses preloadedCanonical -> 0 extra eBay subrequests)
  try {
    const attRes = await runAttentionDetection(env, userId, {
      trigger: isAutoPoll ? 'cron_sync_all' : 'manual_sync_all',
      actor,
      mode: 'full',
      preloadedCanonical: pipelineCtx.preloadedCanonical || null,
      autoRepairedItemIds,
      nowMs
    });
    const attSubreqs = Number(attRes?.subrequest_count || 0);
    subrequestsUsed += attSubreqs;
    steps.attention = {
      status: (attRes?.errors?.length || 0) > 0 ? 'partial' : 'success',
      subrequest_count: attSubreqs,
      run_id: attRes?.run_id || null,
      items_opened: attRes?.items_opened ?? 0,
      items_updated: attRes?.items_updated ?? 0,
      items_auto_resolved: attRes?.items_auto_resolved ?? 0
    };
  } catch (e) {
    steps.attention = {
      status: 'failed',
      subrequest_count: 0,
      error: e?.message || 'Attention detection failed'
    };
  }

  const stepStatuses = Object.values(steps).map(s => s.status);
  const overallStatus = stepStatuses.every(s => s === 'failed')
    ? 'failed'
    : (stepStatuses.some(s => s === 'failed' || s === 'partial') ? 'partial' : 'success');

  await stampPipelineFreshness(env, userId, 'sync_all', overallStatus).catch(() => {});

  await writeSyncAuditSafe(env, {
    operation_id: operationId,
    phase: 'single',
    user_id: userId,
    item_id: null,
    actor,
    operation: SYNC_OPERATIONS.SYNC_ALL,
    direction: 'ebay_to_outpost',
    route: 'POST /api/sync/all',
    changes: [{
      field: 'sync_all_pipeline',
      before: null,
      after: {
        status: overallStatus,
        total_subrequests: subrequestsUsed,
        listing_pull: steps.listing_pull.status,
        operations_pull: steps.operations_pull.status,
        skipped_partial_window: steps.operations_pull.skipped_partial_window ?? 0,
        reconcile: steps.reconcile.status,
        sold_reconciliation: steps.sold_reconciliation.status,
        attention: steps.attention.status
      }
    }],
    result: overallStatus === 'failed' ? 'failed' : 'applied',
    reversible: false,
    irreversible_reason: 'Sync All orchestrates read/sync pipelines.'
  });

  const freshness = await readPipelineFreshness(env.DB, userId).catch(() => null);

  return {
    httpStatus: 200,
    body: {
      success: overallStatus !== 'failed',
      operation: SYNC_OPERATIONS.SYNC_ALL,
      operation_id: operationId,
      status: overallStatus,
      total_subrequests: subrequestsUsed,
      subrequest_ceiling: WORKER_SUBREQUEST_CEILING,
      steps,
      freshness
    }
  };
}

/**
 * POST /api/sync/all  (& /api/v1/sync/all)
 * Runs the 5-step pipeline (Listing Pull -> Operations Pull -> Reconcile -> Sold-Item Reconciliation -> Attention).
 */
export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const body = await request.json().catch(() => ({}));
    const actor = resolveActor(request);
    const res = await executeSyncAllPipeline(env, payload.userId, {
      actor,
      isAutoPoll: false,
      forceAnalytics: body?.force_analytics === true
    });
    if (res.httpStatus !== 200) {
      return err(res.body?.error || 'Sync All failed', res.httpStatus);
    }
    return ok(res.body);
  });
}
