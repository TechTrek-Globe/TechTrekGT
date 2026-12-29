/**
 * functions/api/ebay/webhook-status.js - Read-only webhook health & recent deliveries endpoint.
 * Pure D1 read (0 external subrequests), redacted metadata only (zero secrets or raw payloads).
 */

import { ok, err, requireAuth } from '../../utils/guard.js';
import {
  WEBHOOK_DELETION_FLOOD_THRESHOLD_15M,
  WEBHOOK_DELETION_FLOOD_THRESHOLD_60M
} from '../../utils/constants.js';
import {
  WEBHOOK_DELIVERY_ERROR_THRESHOLD,
  getWebhookControlState
} from '../../utils/webhookControl.js';
import {
  getStoredEbayScopes,
  hasCommerceNotificationSubscriptionScope
} from '../../utils/ebayScopes.js';

function isNoSuchTableError(e) {
  return /no such table/i.test(String(e?.message || e || ''));
}

function buildDeletionAnomalyAlert(count15m, count60m) {
  const c15 = Number(count15m || 0);
  const c60 = Number(count60m || 0);
  if (c15 < WEBHOOK_DELETION_FLOOD_THRESHOLD_15M && c60 < WEBHOOK_DELETION_FLOOD_THRESHOLD_60M) {
    return null;
  }
  const rate15 = Math.round((c15 / 15) * 100) / 100;
  const rate60 = Math.round((c60 / 60) * 100) / 100;
  return {
    active: true,
    code: 'WEBHOOK_ACCOUNT_DELETION_FLOOD',
    severity: 'warning',
    topic: 'MARKETPLACE_ACCOUNT_DELETION',
    count_15m: c15,
    count_60m: c60,
    rate_per_min_15m: rate15,
    rate_per_min_60m: rate60,
    threshold_15m: WEBHOOK_DELETION_FLOOD_THRESHOLD_15M,
    threshold_60m: WEBHOOK_DELETION_FLOOD_THRESHOLD_60M,
    message: `Anomalous MARKETPLACE_ACCOUNT_DELETION volume detected: ${c15} in 15m (${rate15}/min), ${c60} in 60m (${rate60}/min). Check eBay Portal notification endpoint configuration.`
  };
}

function parseUtcMs(raw) {
  if (!raw) return NaN;
  const s = String(raw).trim();
  if (!s) return NaN;
  const hasTz = /[zZ]$|[+-]\d{2}:?\d{2}$/.test(s);
  const iso = hasTz ? s.replace(' ', 'T') : `${s.replace(' ', 'T')}Z`;
  return new Date(iso).getTime();
}

function formatPlainEastern(raw) {
  const ms = parseUtcMs(raw);
  if (!Number.isFinite(ms)) return null;
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short'
    }).format(new Date(ms));
  } catch (_) {
    return new Date(ms).toISOString();
  }
}

function buildFreshness({
  pauseState,
  lastVerifiedReceivedAt = null,
  lastStoreEventAt = null,
  lastOutcome = null,
  errors60m = 0,
  skippedPaused7d = 0,
  syncRow = null
}) {
  const intervalM = Math.max(5, Number(syncRow?.ebay_sync_interval_m || 30));
  const staleThresholdM = (2 * intervalM) + 15;
  const autoSyncOn = Number(syncRow?.ebay_auto_sync || 0) === 1;
  const lastScheduledPullAt = syncRow?.last_ebay_sync_at || null;
  const lastPullMs = parseUtcMs(lastScheduledPullAt);
  const pullAgeM = Number.isFinite(lastPullMs) ? (Date.now() - lastPullMs) / 60000 : Infinity;
  const isPullStale = autoSyncOn && (!Number.isFinite(lastPullMs) || pullAgeM > staleThresholdM);

  const referenceTime = lastVerifiedReceivedAt || lastScheduledPullAt;
  const formattedRef = referenceTime ? formatPlainEastern(referenceTime) : null;

  let state = 'healthy';
  let summaryText = formattedRef
    ? `Last checked: ${formattedRef}, everything up to date`
    : 'Everything up to date';

  if (pauseState?.paused) {
    state = 'paused';
    const pausedTime = pauseState.paused_at ? formatPlainEastern(pauseState.paused_at) : null;
    summaryText = pausedTime
      ? `Paused since ${pausedTime}. Automatic item updates are on hold.`
      : 'Paused';
  } else if (Number(errors60m || 0) >= WEBHOOK_DELIVERY_ERROR_THRESHOLD) {
    state = 'attention';
    summaryText = formattedRef
      ? `Some recent updates needed attention (last checked: ${formattedRef}).`
      : 'Some recent updates needed attention.';
  } else if (isPullStale) {
    state = 'stale';
    summaryText = formattedRef
      ? `Updates may be behind (last checked: ${formattedRef}).`
      : 'Updates may be behind. Run a quick check or open Attention.';
  } else if (!lastVerifiedReceivedAt && !lastScheduledPullAt) {
    state = 'waiting';
    summaryText = 'Waiting for your first store update.';
  }

  return {
    state,
    last_verified_received_at: lastVerifiedReceivedAt || null,
    last_store_event_at: lastStoreEventAt || null,
    last_outcome: lastOutcome || null,
    last_scheduled_pull_at: lastScheduledPullAt,
    scheduled_interval_minutes: intervalM,
    stale_threshold_minutes: staleThresholdM,
    errors_60m: Number(errors60m || 0),
    skipped_paused_7d: Number(skippedPaused7d || 0),
    summary_text: summaryText
  };
}

export async function onRequestGet(context) {
  const { env, request } = context;

  let userId = context?.payload?.userId || context?.userId || null;
  if (!userId && request) {
    try {
      const auth = await requireAuth(request, env);
      userId = auth?.userId || null;
    } catch (_) {
      userId = null;
    }
  }

  const pauseState = userId
    ? await getWebhookControlState(env, userId)
    : { paused: false, paused_at: null, paused_by: null, reason: null, correlation_id: null };

  let webhooksCapability = false;
  if (userId) {
    try {
      const storedScopes = await getStoredEbayScopes(env, userId);
      webhooksCapability = hasCommerceNotificationSubscriptionScope(storedScopes);
    } catch (_) {
      webhooksCapability = false;
    }
  }

  const config = {
    webhook_secret_configured: Boolean((env?.EBAY_WEBHOOK_SECRET || env?.EBAY_NOTIFICATION_SECRET || '').trim()),
    ebay_app_creds_configured: Boolean((env?.EBAY_CLIENT_ID || '').trim() && (env?.EBAY_CLIENT_SECRET || '').trim()),
    endpoints: {
      v1: '/outpost/api/v1/ebay/webhook',
      legacy: '/outpost/api/ebay/webhook'
    }
  };

  if (!env?.DB) {
    return err('Database binding unavailable', 500);
  }

  let syncRow = null;
  if (userId) {
    try {
      syncRow = await env.DB.prepare(
        'SELECT ebay_auto_sync, ebay_sync_interval_m, last_ebay_sync_at FROM outpost_sync_settings WHERE user_id = ?'
      ).bind(userId).first();
    } catch (_) {
      syncRow = null;
    }
  }

  try {
    const [countsRow, deliveriesRes, floodRowRes, freshnessRowRes] = await env.DB.batch([
      env.DB.prepare(`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN verification_status = 'verified' THEN 1 ELSE 0 END) AS verified,
          SUM(CASE WHEN verification_status = 'rejected_signature' THEN 1 ELSE 0 END) AS rejected_signature,
          SUM(CASE WHEN verification_status = 'rejected_replay' THEN 1 ELSE 0 END) AS rejected_replay,
          SUM(CASE WHEN verification_status = 'rejected_payload' THEN 1 ELSE 0 END) AS rejected_payload,
          SUM(CASE WHEN processing_outcome = 'parked' THEN 1 ELSE 0 END) AS parked,
          SUM(CASE WHEN processing_outcome = 'failed' THEN 1 ELSE 0 END) AS failed,
          SUM(CASE WHEN processing_outcome = 'skipped_paused' THEN 1 ELSE 0 END) AS skipped_paused
        FROM webhook_events
        WHERE provider = 'ebay'
          AND received_at >= datetime('now', '-7 days')
      `),
      env.DB.prepare(`
        SELECT
          id,
          provider,
          delivery_id,
          topic,
          api_version,
          signature_scheme,
          verification_status,
          processing_outcome,
          http_status,
          ebay_item_id,
          ebay_order_id,
          event_timestamp,
          error_message,
          received_at,
          processed_at
        FROM webhook_events
        WHERE provider = 'ebay'
        ORDER BY received_at DESC
        LIMIT 25
      `),
      env.DB.prepare(`
        SELECT
          SUM(CASE WHEN received_at >= datetime('now', '-15 minutes') THEN 1 ELSE 0 END) AS count_15m,
          SUM(CASE WHEN received_at >= datetime('now', '-60 minutes') THEN 1 ELSE 0 END) AS count_60m
        FROM webhook_events
        WHERE provider = 'ebay'
          AND topic = 'MARKETPLACE_ACCOUNT_DELETION'
          AND verification_status = 'verified'
          AND received_at >= datetime('now', '-60 minutes')
      `),
      env.DB.prepare(`
        SELECT
          MAX(CASE WHEN verification_status = 'verified' THEN received_at ELSE NULL END) AS last_verified_received_at,
          MAX(CASE WHEN verification_status = 'verified' AND topic != 'MARKETPLACE_ACCOUNT_DELETION' THEN received_at ELSE NULL END) AS last_store_event_at,
          SUM(CASE WHEN received_at >= datetime('now', '-60 minutes') AND (verification_status LIKE 'rejected%' OR processing_outcome = 'failed') THEN 1 ELSE 0 END) AS errors_60m
        FROM webhook_events
        WHERE provider = 'ebay'
      `)
    ]);

    const rawCounts = countsRow?.results?.[0] || {};
    const floodCounts = floodRowRes?.results?.[0] || {};
    const freshnessCounts = freshnessRowRes?.results?.[0] || {};
    const deliveries = deliveriesRes?.results || [];
    const anomalyAlert = buildDeletionAnomalyAlert(floodCounts.count_15m, floodCounts.count_60m);
    const freshness = buildFreshness({
      pauseState,
      lastVerifiedReceivedAt: freshnessCounts.last_verified_received_at || null,
      lastStoreEventAt: freshnessCounts.last_store_event_at || null,
      lastOutcome: deliveries[0]?.processing_outcome || null,
      errors60m: Number(freshnessCounts.errors_60m || 0),
      skippedPaused7d: Number(rawCounts.skipped_paused || 0),
      syncRow
    });

    return ok({
      schema_ready: true,
      config,
      pause_state: pauseState,
      capabilities: { webhooks: webhooksCapability },
      freshness,
      anomaly_alert: anomalyAlert,
      counts_7d: {
        total: Number(rawCounts.total || 0),
        verified: Number(rawCounts.verified || 0),
        rejected_signature: Number(rawCounts.rejected_signature || 0),
        rejected_replay: Number(rawCounts.rejected_replay || 0),
        rejected_payload: Number(rawCounts.rejected_payload || 0),
        parked: Number(rawCounts.parked || 0),
        failed: Number(rawCounts.failed || 0),
        skipped_paused: Number(rawCounts.skipped_paused || 0)
      },
      deliveries
    });
  } catch (e) {
    if (!isNoSuchTableError(e)) {
      console.error('[webhook-status] D1 query error:', e?.message || e);
      return err('Failed to load webhook status', 500);
    }

    // Graceful fallback before Migration 0029 is applied
    try {
      const [legacyCountRow, legacyRows, legacyFloodRow, legacyFreshnessRow] = await env.DB.batch([
        env.DB.prepare(`
          SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN processed = 1 THEN 1 ELSE 0 END) AS verified,
            SUM(CASE WHEN processed = 2 THEN 1 ELSE 0 END) AS failed
          FROM ebay_webhook_events
          WHERE received_at >= datetime('now', '-7 days')
        `),
        env.DB.prepare(`
          SELECT
            id,
            event_type AS topic,
            ebay_item_id,
            ebay_order_id,
            processed,
            error_message,
            received_at,
            processed_at
          FROM ebay_webhook_events
          ORDER BY received_at DESC
          LIMIT 25
        `),
        env.DB.prepare(`
          SELECT
            SUM(CASE WHEN received_at >= datetime('now', '-15 minutes') THEN 1 ELSE 0 END) AS count_15m,
            SUM(CASE WHEN received_at >= datetime('now', '-60 minutes') THEN 1 ELSE 0 END) AS count_60m
          FROM ebay_webhook_events
          WHERE event_type = 'MARKETPLACE_ACCOUNT_DELETION'
            AND received_at >= datetime('now', '-60 minutes')
        `),
        env.DB.prepare(`
          SELECT
            MAX(received_at) AS last_verified_received_at,
            MAX(CASE WHEN event_type != 'MARKETPLACE_ACCOUNT_DELETION' THEN received_at ELSE NULL END) AS last_store_event_at,
            SUM(CASE WHEN processed = 2 AND received_at >= datetime('now', '-60 minutes') THEN 1 ELSE 0 END) AS errors_60m
          FROM ebay_webhook_events
        `)
      ]);

      const rawCounts = legacyCountRow?.results?.[0] || {};
      const floodCounts = legacyFloodRow?.results?.[0] || {};
      const freshnessCounts = legacyFreshnessRow?.results?.[0] || {};
      const anomalyAlert = buildDeletionAnomalyAlert(floodCounts.count_15m, floodCounts.count_60m);
      const deliveries = (legacyRows?.results || []).map(row => ({
        id: row.id,
        provider: 'ebay',
        delivery_id: row.id,
        topic: row.topic,
        api_version: 'legacy',
        signature_scheme: 'hmac_sha256',
        verification_status: 'verified',
        processing_outcome: Number(row.processed) === 2 ? 'failed' : (Number(row.processed) === 1 ? 'processed' : 'received'),
        http_status: 200,
        ebay_item_id: row.ebay_item_id || null,
        ebay_order_id: row.ebay_order_id || null,
        event_timestamp: null,
        error_message: row.error_message || null,
        received_at: row.received_at,
        processed_at: row.processed_at || null
      }));
      const freshness = buildFreshness({
        pauseState,
        lastVerifiedReceivedAt: freshnessCounts.last_verified_received_at || null,
        lastStoreEventAt: freshnessCounts.last_store_event_at || null,
        lastOutcome: deliveries[0]?.processing_outcome || null,
        errors60m: Number(freshnessCounts.errors_60m || 0),
        skippedPaused7d: 0,
        syncRow
      });

      return ok({
        schema_ready: false,
        config,
        pause_state: pauseState,
        capabilities: { webhooks: webhooksCapability },
        freshness,
        anomaly_alert: anomalyAlert,
        counts_7d: {
          total: Number(rawCounts.total || 0),
          verified: Number(rawCounts.verified || 0),
          rejected_signature: 0,
          rejected_replay: 0,
          rejected_payload: 0,
          parked: 0,
          failed: Number(rawCounts.failed || 0),
          skipped_paused: 0
        },
        deliveries
      });
    } catch (fallbackErr) {
      console.error('[webhook-status] fallback error:', fallbackErr?.message || fallbackErr);
      return err('Failed to load webhook status', 500);
    }
  }
}
