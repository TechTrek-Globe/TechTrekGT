/**
 * functions/api/ebay/webhook-status.js - Read-only webhook health & recent deliveries endpoint.
 * Pure D1 read (0 external subrequests), redacted metadata only (zero secrets or raw payloads).
 */

import { ok, err } from '../../utils/guard.js';
import {
  WEBHOOK_DELETION_FLOOD_THRESHOLD_15M,
  WEBHOOK_DELETION_FLOOD_THRESHOLD_60M
} from '../../utils/constants.js';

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

export async function onRequestGet(context) {
  const { env } = context;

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

  try {
    const [countsRow, deliveriesRes, floodRowRes] = await env.DB.batch([
      env.DB.prepare(`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN verification_status = 'verified' THEN 1 ELSE 0 END) AS verified,
          SUM(CASE WHEN verification_status = 'rejected_signature' THEN 1 ELSE 0 END) AS rejected_signature,
          SUM(CASE WHEN verification_status = 'rejected_replay' THEN 1 ELSE 0 END) AS rejected_replay,
          SUM(CASE WHEN verification_status = 'rejected_payload' THEN 1 ELSE 0 END) AS rejected_payload,
          SUM(CASE WHEN processing_outcome = 'parked' THEN 1 ELSE 0 END) AS parked,
          SUM(CASE WHEN processing_outcome = 'failed' THEN 1 ELSE 0 END) AS failed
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
          AND received_at >= datetime('now', '-60 minutes')
      `)
    ]);

    const rawCounts = countsRow?.results?.[0] || {};
    const floodCounts = floodRowRes?.results?.[0] || {};
    const anomalyAlert = buildDeletionAnomalyAlert(floodCounts.count_15m, floodCounts.count_60m);

    return ok({
      schema_ready: true,
      config,
      anomaly_alert: anomalyAlert,
      counts_7d: {
        total: Number(rawCounts.total || 0),
        verified: Number(rawCounts.verified || 0),
        rejected_signature: Number(rawCounts.rejected_signature || 0),
        rejected_replay: Number(rawCounts.rejected_replay || 0),
        rejected_payload: Number(rawCounts.rejected_payload || 0),
        parked: Number(rawCounts.parked || 0),
        failed: Number(rawCounts.failed || 0)
      },
      deliveries: deliveriesRes?.results || []
    });
  } catch (e) {
    if (!isNoSuchTableError(e)) {
      console.error('[webhook-status] D1 query error:', e?.message || e);
      return err('Failed to load webhook status', 500);
    }

    // Graceful fallback before Migration 0029 is applied
    try {
      const [legacyCountRow, legacyRows, legacyFloodRow] = await env.DB.batch([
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
        `)
      ]);

      const rawCounts = legacyCountRow?.results?.[0] || {};
      const floodCounts = legacyFloodRow?.results?.[0] || {};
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

      return ok({
        schema_ready: false,
        config,
        anomaly_alert: anomalyAlert,
        counts_7d: {
          total: Number(rawCounts.total || 0),
          verified: Number(rawCounts.verified || 0),
          rejected_signature: 0,
          rejected_replay: 0,
          rejected_payload: 0,
          parked: 0,
          failed: Number(rawCounts.failed || 0)
        },
        deliveries
      });
    } catch (fallbackErr) {
      console.error('[webhook-status] fallback error:', fallbackErr?.message || fallbackErr);
      return err('Failed to load webhook status', 500);
    }
  }
}
