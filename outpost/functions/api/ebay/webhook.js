/**
 * functions/api/ebay/webhook.js - eBay Notification Service Webhook handler for Outpost
 *
 * Routes:
 *   GET  /api/ebay/webhook  (& /api/v1/ebay/webhook) - eBay challenge handshake
 *   POST /api/ebay/webhook  (& /api/v1/ebay/webhook) - Receive, cryptographically verify, and dispatch notification events
 *
 * Security:
 *   Dual-mode cryptographic verification on every POST request:
 *   1. eBay Commerce Notification asymmetric ECDSA/RSA signature (X-EBAY-SIGNATURE Base64 JSON { alg, kid, signature, digest })
 *   2. HMAC-SHA256 signature using EBAY_WEBHOOK_SECRET / EBAY_NOTIFICATION_SECRET
 *   Enforces replay window (15m max age, 5m future skew) when event timestamps are present.
 *   Never uses caller-supplied notificationId or payload hash as delivery_id on rejected rows.
 *
 * eBay SLA:
 *   Returns 200 within 3 seconds. Background work scheduled via ctx.waitUntil when available.
 */

import { ok, err } from '../../utils/guard.js';
import { markItemSold } from '../../utils/auction.js';
import { SYNC_OPERATIONS } from '../../utils/syncModel.js';
import { createOperationId, writeSyncAuditSafe } from '../../utils/syncAudit.js';
import {
  sha256Hex,
  parseEbaySignatureHeader,
  verifyEbayAsymmetricSignature
} from '../../utils/ebayWebhookCrypto.js';
import {
  WEBHOOK_DELETION_FLOOD_WINDOW_MINUTES,
  WEBHOOK_DELETION_FLOOD_THRESHOLD_15M
} from '../../utils/constants.js';
import { isWebhooksPaused } from '../../utils/webhookControl.js';

function logWebhookEvent(level, payload) {
  const line = JSON.stringify(payload);
  if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export const WEBHOOK_MAX_AGE_MS = 15 * 60 * 1000;
export const WEBHOOK_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

function isNoSuchTableError(e) {
  return /no such table/i.test(String(e?.message || e || ''));
}

/**
 * Timing-safe string comparison to mitigate timing attacks.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function timingSafeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Converts ArrayBuffer or Uint8Array to lowercase Hex string.
 * @param {ArrayBuffer|Uint8Array} buf
 * @returns {string}
 */
export function bufferToHex(buf) {
  const bytes = new Uint8Array(buf);
  return Array.from(bytes)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Converts ArrayBuffer or Uint8Array to Base64 string.
 * @param {ArrayBuffer|Uint8Array} buf
 * @returns {string}
 */
export function bufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * Computes the HMAC-SHA256 signature buffer of raw request bytes using the secret.
 * @param {ArrayBuffer|Uint8Array|string} rawBody
 * @param {string} secret
 * @returns {Promise<ArrayBuffer>}
 */
export async function computeWebhookSignature(rawBody, secret) {
  if (!secret) throw new Error('Missing webhook secret for signature computation');
  const enc = new TextEncoder();
  const keyBytes = typeof secret === 'string' ? enc.encode(secret) : secret;
  const rawBytes = typeof rawBody === 'string'
    ? enc.encode(rawBody)
    : (rawBody instanceof ArrayBuffer ? new Uint8Array(rawBody) : rawBody);

  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );

  return crypto.subtle.sign('HMAC', key, rawBytes);
}

/**
 * Extracts signature header across common variations.
 * @param {Request} request
 * @returns {string}
 */
export function getSignatureHeader(request) {
  if (!request || !request.headers) return '';
  return (
    request.headers.get('X-EBAY-SIGNATURE') ||
    request.headers.get('x-ebay-signature') ||
    request.headers.get('X-Signature') ||
    request.headers.get('x-signature') ||
    request.headers.get('X-Hub-Signature-256') ||
    request.headers.get('x-hub-signature-256') ||
    request.headers.get('X-Webhook-Signature') ||
    request.headers.get('x-webhook-signature') ||
    ''
  ).trim();
}

/**
 * Cryptographically validates the HMAC-SHA256 signature against the raw request body.
 * Supports Base64, Hex, and "sha256=" prefixed hex signatures.
 * Returns true if valid, false if invalid, empty, or on error.
 *
 * @param {ArrayBuffer|Uint8Array|string} rawBody
 * @param {string} signatureHeader
 * @param {string} secret
 * @returns {Promise<boolean>}
 */
export async function verifyWebhookSignature(rawBody, signatureHeader, secret) {
  if (!signatureHeader || !secret) return false;

  const rawBytes = typeof rawBody === 'string'
    ? new TextEncoder().encode(rawBody)
    : (rawBody instanceof ArrayBuffer ? new Uint8Array(rawBody) : rawBody);

  try {
    const expectedSigBuffer = await computeWebhookSignature(rawBytes, secret);
    const expectedHex = bufferToHex(expectedSigBuffer);
    const expectedBase64 = bufferToBase64(expectedSigBuffer);

    let candidate = signatureHeader.trim();
    if (candidate.toLowerCase().startsWith('sha256=')) {
      candidate = candidate.slice(7).trim();
    }

    if (candidate.length === expectedHex.length && timingSafeEqualString(candidate.toLowerCase(), expectedHex.toLowerCase())) {
      return true;
    }

    if (candidate.length === expectedBase64.length && timingSafeEqualString(candidate, expectedBase64)) {
      return true;
    }

    try {
      const decodedRaw = atob(candidate);
      const decodedBuf = new Uint8Array(decodedRaw.length);
      for (let i = 0; i < decodedRaw.length; i++) decodedBuf[i] = decodedRaw.charCodeAt(i);

      if (decodedBuf.length === 32) {
        const key = await crypto.subtle.importKey(
          'raw',
          new TextEncoder().encode(secret),
          { name: 'HMAC', hash: 'SHA-256' },
          false,
          ['verify']
        );
        const verified = await crypto.subtle.verify('HMAC', key, decodedBuf, rawBytes);
        if (verified) return true;
      }
    } catch (_) {
      // not valid base64
    }

    return false;
  } catch (e) {
    console.error('[verifyWebhookSignature] validation error:', e);
    return false;
  }
}

/**
 * Computes the eBay challenge response for GET verification handshake:
 * SHA-256(challengeCode + notificationSecret + endpointUrl)
 * returned as a lowercase hex string.
 *
 * @param {string} challengeCode
 * @param {string} secret
 * @param {string} endpointUrl
 * @returns {Promise<string>}
 */
export async function buildChallengeResponse(challengeCode, secret, endpointUrl) {
  const payload = challengeCode + secret + endpointUrl;
  const hashBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
  return bufferToHex(hashBuf);
}

/**
 * Validates an optional webhook event timestamp against the replay window.
 * Returns { valid: true, timestamp: string|null } or { valid: false, timestamp: string, reason: string }.
 *
 * @param {object|null} payload
 * @param {Request} request
 * @param {number} [nowMs=Date.now()]
 */
export function validateReplayTimestamp(payload, request, nowMs = Date.now()) {
  const rawTs = (
    payload?.notification?.eventDate ||
    payload?.notification?.publishDate ||
    payload?.metadata?.publishDate ||
    request?.headers?.get?.('X-Webhook-Timestamp') ||
    ''
  );
  const trimmed = typeof rawTs === 'string' ? rawTs.trim() : '';
  if (!trimmed) {
    return { valid: true, timestamp: null };
  }

  const tsMs = Date.parse(trimmed);
  if (!Number.isFinite(tsMs)) {
    return { valid: false, timestamp: trimmed, reason: 'Unparseable webhook event timestamp' };
  }
  if (nowMs - tsMs > WEBHOOK_MAX_AGE_MS) {
    return { valid: false, timestamp: trimmed, reason: 'Webhook event timestamp is older than 15 minutes' };
  }
  if (tsMs - nowMs > WEBHOOK_MAX_FUTURE_SKEW_MS) {
    return { valid: false, timestamp: trimmed, reason: 'Webhook event timestamp is too far in the future' };
  }
  return { valid: true, timestamp: new Date(tsMs).toISOString() };
}

async function logRejectedWebhookReceipt(env, {
  topic = 'UNKNOWN',
  apiVersion = 'legacy',
  signatureScheme = 'unknown',
  verificationStatus,
  httpStatus,
  payloadSha256,
  eventTimestamp = null,
  errorMessage = null
}) {
  if (!env?.DB) return;
  const syntheticId = `rej:${crypto.randomUUID()}`;
  try {
    await env.DB.prepare(`
      INSERT INTO webhook_events (
        id, provider, delivery_id, topic, api_version, signature_scheme,
        verification_status, processing_outcome, http_status, payload_sha256,
        event_timestamp, error_message, processed_at
      ) VALUES (?, 'ebay', ?, ?, ?, ?, ?, 'rejected', ?, ?, ?, ?, datetime('now'))
    `).bind(
      `whk_${crypto.randomUUID()}`,
      syntheticId,
      String(topic || 'UNKNOWN').slice(0, 120),
      String(apiVersion || 'legacy').slice(0, 16),
      String(signatureScheme || 'unknown').slice(0, 32),
      String(verificationStatus),
      Number(httpStatus || 401),
      String(payloadSha256 || ''),
      eventTimestamp,
      errorMessage ? String(errorMessage).slice(0, 500) : null
    ).run();
  } catch (e) {
    if (!isNoSuchTableError(e)) {
      console.error('[ebayWebhook] failed to log rejected receipt:', e?.message || e);
    }
  }
}

async function updateWebhookOutcome(env, deliveryId, outcome, errorMessage = null) {
  if (!env?.DB || !deliveryId) return;
  try {
    await env.DB.prepare(`
      UPDATE webhook_events
      SET processing_outcome = ?,
          error_message = COALESCE(?, error_message),
          processed_at = datetime('now')
      WHERE provider = 'ebay' AND delivery_id = ?
    `).bind(
      String(outcome),
      errorMessage ? String(errorMessage).slice(0, 500) : null,
      String(deliveryId)
    ).run();
  } catch (e) {
    if (!isNoSuchTableError(e)) {
      console.error('[ebayWebhook] failed to update webhook_events outcome:', e?.message || e);
    }
  }
}

async function parkPendingSaleMatch(env, item, amount, ebayOrderId, eventId, reason) {
  const existingAlert = await env.DB.prepare(
    `SELECT id FROM auction_market_alerts WHERE user_id = ? AND item_id = ? AND alert_type = 'PENDING_SALE_MATCH' AND is_read = 0 LIMIT 1`
  ).bind(item.user_id, item.id).first().catch(() => null);

  if (!existingAlert?.id) {
    await env.DB.prepare(`
      INSERT INTO auction_market_alerts (id, user_id, item_id, alert_type, old_value, new_value, percentage_change, is_read, created_at)
      VALUES (?, ?, ?, 'PENDING_SALE_MATCH', ?, ?, 0, 0, datetime('now'))
    `).bind(
      `alt_${crypto.randomUUID()}`,
      item.user_id,
      item.id,
      Number(item.current_list_price || 0),
      Number.isFinite(amount) && amount > 0 ? amount : 0
    ).run().catch(() => {});
  }

  await writeSyncAuditSafe(env, {
    operation_id: createOperationId('whk'),
    phase: 'single',
    user_id: item.user_id,
    item,
    actor: 'ebay_webhook',
    operation: SYNC_OPERATIONS.PULL_FROM_EBAY,
    direction: 'ebay_to_outpost',
    route: '/api/ebay/webhook',
    changes: [],
    result: 'conflict',
    reversible: false,
    irreversible_reason: reason,
    notes: `Order ${ebayOrderId || 'unknown'} event ${eventId}`
  });
}

/**
 * Dispatches a validated webhook event to the appropriate D1 tables.
 *
 * @param {string} eventType
 * @param {object} payload
 * @param {string} eventId
 * @param {object} env
 * @param {{ deliveryId?: string }} [options]
 */
export async function dispatchWebhookEvent(eventType, payload, eventId, env, options = {}) {
  const now = new Date().toISOString();
  const safePayload = (payload && typeof payload === 'object') ? payload : {};
  const deliveryId = options?.deliveryId || null;
  const correlationId = options?.correlationId || crypto.randomUUID();

  try {
    if (!env || !env.DB) {
      console.warn('[ebayWebhook] DB binding not available for event dispatch:', eventId);
      return;
    }

    if (eventType === 'MARKETPLACE_ACCOUNT_DELETION') {
      const ebayUserId = safePayload.userId || safePayload.UserId || safePayload.user?.userId;
      if (ebayUserId) {
        await env.DB.prepare(
          'DELETE FROM ebay_oauth_tokens WHERE ebay_user_id = ?'
        ).bind(String(ebayUserId)).run();
      }
      await env.DB.prepare(
        'UPDATE ebay_webhook_events SET processed = 1, processed_at = ? WHERE id = ?'
      ).bind(now, eventId).run();
      await updateWebhookOutcome(env, deliveryId, 'processed');
      return;
    }

    const ebayItemId = (
      safePayload.ItemID || safePayload.itemId ||
      safePayload.item?.itemId ||
      safePayload.notification?.data?.itemId ||
      null
    );
    const ebayOrderId = (
      safePayload.OrderID || safePayload.orderId ||
      safePayload.order?.orderId ||
      safePayload.notification?.data?.orderId ||
      null
    );

    if (eventType === 'ITEM_SOLD' && ebayItemId) {
      const targetItem = await env.DB.prepare(
        "SELECT id, user_id, sku, item_name, status, ebay_listing_id, ebay_offer_id, ebay_inventory_sku FROM auction_items WHERE ebay_listing_id = ? AND status IN ('Listed', 'Available') LIMIT 1"
      ).bind(String(ebayItemId)).first().catch(() => null);

      if (targetItem?.user_id && await isWebhooksPaused(env, targetItem.user_id)) {
        await env.DB.prepare(
          'UPDATE ebay_webhook_events SET processed = 1, processed_at = ?, error_message = ? WHERE id = ?'
        ).bind(now, 'Skipped while automatic updates paused', eventId).run();
        await updateWebhookOutcome(env, deliveryId, 'skipped_paused', null);
        logWebhookEvent('info', {
          event: 'webhook_skipped_paused',
          correlation_id: correlationId,
          outcome: 'skipped_paused',
          topic_key: eventType,
          user_id: targetItem.user_id,
          delivery_id: deliveryId,
          paused: true,
          http_status: 200
        });
        return;
      }

      await env.DB.prepare(`
        UPDATE auction_items SET
          status = 'delist_pending',
          updated_at = datetime('now')
        WHERE ebay_listing_id = ?
          AND status IN ('Listed', 'Available')
      `).bind(String(ebayItemId)).run();

      if (targetItem) {
        await writeSyncAuditSafe(env, {
          operation_id: createOperationId('whk'),
          phase: 'single',
          user_id: targetItem.user_id,
          item: targetItem,
          actor: 'ebay_webhook',
          operation: SYNC_OPERATIONS.PULL_FROM_EBAY,
          direction: 'ebay_to_outpost',
          route: '/api/ebay/webhook',
          changes: [{ field: 'status', before: targetItem.status, after: 'delist_pending' }],
          result: 'applied',
          reversible: true,
          notes: `ITEM_SOLD webhook event ${eventId}`
        });
      }

      await env.DB.prepare(
        'UPDATE ebay_webhook_events SET processed = 1, processed_at = ? WHERE id = ?'
      ).bind(now, eventId).run();
      await updateWebhookOutcome(env, deliveryId, 'processed');
      return;
    }

    if (eventType === 'ORDER_PAYMENT_STATUS') {
      const paymentStatus = (
        safePayload.PaymentStatus || safePayload.paymentStatus ||
        safePayload.notification?.data?.paymentStatus || ''
      ).toUpperCase();

      let outcome = 'processed';

      if (paymentStatus === 'PAID' && ebayItemId) {
        const matchedItemsRes = await env.DB.prepare(
          "SELECT * FROM auction_items WHERE ebay_listing_id = ? AND status IN ('delist_pending', 'Listed', 'Available') LIMIT 2"
        ).bind(String(ebayItemId)).all();
        const matchedItems = matchedItemsRes?.results || [];

        const ownerUserId = matchedItems[0]?.user_id || null;
        if (ownerUserId && await isWebhooksPaused(env, ownerUserId)) {
          await env.DB.prepare(
            'UPDATE ebay_webhook_events SET processed = 1, processed_at = ?, error_message = ? WHERE id = ?'
          ).bind(now, 'Skipped while automatic updates paused', eventId).run();
          await updateWebhookOutcome(env, deliveryId, 'skipped_paused', null);
          logWebhookEvent('info', {
            event: 'webhook_skipped_paused',
            correlation_id: correlationId,
            outcome: 'skipped_paused',
            topic_key: eventType,
            user_id: ownerUserId,
            delivery_id: deliveryId,
            paused: true,
            http_status: 200
          });
          return;
        }

        const rawAmount = safePayload.Price ?? safePayload.price ?? safePayload.notification?.data?.amount;
        const parsedAmount = rawAmount !== undefined && rawAmount !== null && rawAmount !== '' ? parseFloat(rawAmount) : NaN;

        if (matchedItems.length > 1) {
          outcome = 'parked';
          await parkPendingSaleMatch(
            env,
            matchedItems[0],
            parsedAmount,
            ebayOrderId,
            eventId,
            'ORDER_PAYMENT_STATUS matched multiple Outpost items for the same eBay listing ID; parked PENDING_SALE_MATCH.'
          );
        } else if (matchedItems.length === 1) {
          const item = matchedItems[0];
          const rawCancel = (
            safePayload.cancelStatus ||
            safePayload.CancelStatus ||
            safePayload.notification?.data?.cancelStatus ||
            ''
          ).toString().trim().toUpperCase();
          const isCanceled = Boolean(rawCancel && !['NONE_REQUESTED', 'NOT_CANCELLED', 'NONE'].includes(rawCancel));

          const hasRealPrice = Number.isFinite(parsedAmount) && parsedAmount > 0;
          const rawSaleDate = safePayload.saleDate || safePayload.SaleDate || safePayload.orderDate ||
            safePayload.creationDate || safePayload.notification?.data?.saleDate ||
            safePayload.notification?.data?.orderDate || '';
          const saleDateMatch = String(rawSaleDate || '').trim().match(/^(\d{4}-\d{2}-\d{2})/);
          const hasRealDate = Boolean(saleDateMatch);

          const itemQty = Number(item.quantity || 1);
          const rawSoldQty = safePayload.quantitySold ?? safePayload.quantity ?? safePayload.notification?.data?.quantitySold ?? safePayload.notification?.data?.quantity;
          const soldQty = rawSoldQty !== undefined && rawSoldQty !== null && rawSoldQty !== '' ? Number(rawSoldQty) : NaN;
          const isPartialMultiQty = itemQty > 1 && (!Number.isFinite(soldQty) || soldQty < itemQty);

          if (isCanceled) {
            outcome = 'parked';
            await parkPendingSaleMatch(
              env,
              item,
              parsedAmount,
              ebayOrderId,
              eventId,
              `ORDER_PAYMENT_STATUS had non-clear cancelStatus (${rawCancel}); parked PENDING_SALE_MATCH.`
            );
          } else if (isPartialMultiQty) {
            outcome = 'parked';
            await parkPendingSaleMatch(
              env,
              item,
              parsedAmount,
              ebayOrderId,
              eventId,
              `ORDER_PAYMENT_STATUS partial multi-quantity order (item qty ${itemQty}, sold qty ${Number.isFinite(soldQty) ? soldQty : 'unknown'}); parked PENDING_SALE_MATCH.`
            );
          } else if (!hasRealPrice || !hasRealDate) {
            outcome = 'parked';
            await parkPendingSaleMatch(
              env,
              item,
              parsedAmount,
              ebayOrderId,
              eventId,
              'ORDER_PAYMENT_STATUS webhook lacked real sale price or date; parked PENDING_SALE_MATCH instead of guessing.'
            );
          } else {
            const saleDate = saleDateMatch[1];
            const grossPrice = parsedAmount;

            await env.DB.prepare(`
              UPDATE auction_items SET
                status = 'Sold',
                actual_sell_price = ?,
                date_sold = ?,
                updated_at = datetime('now')
              WHERE id = ?
            `).bind(grossPrice, saleDate, item.id).run();

            const existing = await env.DB.prepare(
              'SELECT id, ebay_order_id FROM auction_sales WHERE item_id = ? AND user_id = ?'
            ).bind(item.id, item.user_id).first();

            if (!existing) {
              try {
                await markItemSold(env, item.user_id, item, {
                  sale_date: saleDate,
                  platform: item.platform || 'eBay',
                  gross_sale_price: grossPrice,
                  ebay_order_id: ebayOrderId || null
                });
                await writeSyncAuditSafe(env, {
                  operation_id: createOperationId('whk'),
                  phase: 'single',
                  user_id: item.user_id,
                  item,
                  actor: 'ebay_webhook',
                  operation: SYNC_OPERATIONS.SALE_CREATE,
                  direction: 'ebay_to_outpost',
                  route: '/api/ebay/webhook',
                  changes: [
                    { field: 'status', before: item.status, after: 'Sold' },
                    { field: 'actual_sell_price', before: item.actual_sell_price, after: grossPrice },
                    { field: 'date_sold', before: item.date_sold, after: saleDate }
                  ],
                  result: 'applied',
                  reversible: false,
                  irreversible_reason: 'Sale creation cannot be undone automatically.'
                });
              } catch (saleErr) {
                console.error(`[ebayWebhook] Failed to mark sale for item ${item.id}, reverting item status:`, saleErr);
                await env.DB.prepare(`
                  UPDATE auction_items SET
                    status = ?,
                    actual_sell_price = ?,
                    date_sold = ?,
                    updated_at = datetime('now')
                  WHERE id = ?
                `).bind(item.status, item.actual_sell_price, item.date_sold, item.id).run().catch(() => {});
                throw saleErr;
              }
            } else if (ebayOrderId && !existing.ebay_order_id) {
              await env.DB.prepare(
                'UPDATE auction_sales SET ebay_order_id = ? WHERE id = ? AND ebay_order_id IS NULL'
              ).bind(ebayOrderId, existing.id).run();
            }
          }
        }
      }

      await env.DB.prepare(
        'UPDATE ebay_webhook_events SET processed = 1, processed_at = ? WHERE id = ?'
      ).bind(now, eventId).run();
      await updateWebhookOutcome(env, deliveryId, outcome);
      return;
    }

    // All other commerce/order/item/return topics are audit-only (zero mutations, zero outbound subrequests)
    await env.DB.prepare(
      'UPDATE ebay_webhook_events SET processed = 1, processed_at = ? WHERE id = ?'
    ).bind(now, eventId).run();
    await updateWebhookOutcome(env, deliveryId, 'logged_only');
  } catch (e) {
    console.error(`[ebayWebhook] dispatch error for event ${eventId}:`, e.message);
    if (env?.DB) {
      await env.DB.prepare(
        'UPDATE ebay_webhook_events SET processed = 2, error_message = ? WHERE id = ?'
      ).bind((e.message || 'Dispatch error').slice(0, 500), eventId).run().catch(() => {});
      await updateWebhookOutcome(env, deliveryId, 'failed', e.message || 'Dispatch error');
    }
  }
}

/**
 * GET /api/ebay/webhook (& /api/v1/ebay/webhook)
 * eBay challenge handshake - unauthenticated endpoint called by eBay during endpoint registration.
 */
export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const challengeCode = url.searchParams.get('challenge_code');

  if (!challengeCode) {
    return ok({ status: 'webhook endpoint active' });
  }

  const secret = env.EBAY_WEBHOOK_SECRET || env.EBAY_NOTIFICATION_SECRET;
  if (!secret) {
    console.error('[ebayWebhook] Missing EBAY_WEBHOOK_SECRET / EBAY_NOTIFICATION_SECRET for challenge');
    return err('Server misconfiguration: missing webhook secret', 500);
  }

  const endpointUrl = (env.EBAY_WEBHOOK_ENDPOINT_URL || '').trim() || `${url.origin}${url.pathname}`;
  const challengeResponse = await buildChallengeResponse(challengeCode, secret, endpointUrl);

  return ok({ challengeResponse });
}

/**
 * POST /api/ebay/webhook (& /api/v1/ebay/webhook)
 * Receives and cryptographically validates eBay notification events.
 */
export async function onRequestPost(context) {
  const { request, env, ctx } = context;
  const apiVersionLabel = context?.isVersionedPath ? 'v1' : 'legacy';
  const correlationId = request?.correlationId || request?.headers?.get?.('x-correlation-id') || crypto.randomUUID();
  const startedMs = Date.now();

  // 1. Read raw body BEFORE any parsing (signature covers raw payload bytes)
  let rawBody;
  try {
    rawBody = await request.arrayBuffer();
  } catch (_) {
    return err('Bad Request: failed to read payload body', 400);
  }

  const payloadSha256 = await sha256Hex(rawBody);
  const signature = getSignatureHeader(request);
  const parsedAsym = parseEbaySignatureHeader(signature);
  const secret = env?.EBAY_WEBHOOK_SECRET || env?.EBAY_NOTIFICATION_SECRET;

  // 2. If HMAC mode will be used and secret is missing, return 500 (preserves crit-002 contract)
  if (!parsedAsym && !secret) {
    console.error('[ebayWebhook] Webhook secret not configured in environment');
    return err('Server misconfiguration: missing webhook secret', 500);
  }

  // 3. Require signature header
  if (!signature) {
    console.warn('[ebayWebhook] Missing signature header on incoming webhook');
    await logRejectedWebhookReceipt(env, {
      apiVersion: apiVersionLabel,
      signatureScheme: 'none',
      verificationStatus: 'rejected_signature',
      httpStatus: 401,
      payloadSha256,
      errorMessage: 'Missing webhook signature header'
    });
    logWebhookEvent('warn', {
      event: 'webhook_received',
      correlation_id: correlationId,
      outcome: 'rejected_signature',
      topic_key: 'UNKNOWN',
      api_version: apiVersionLabel,
      signature_scheme: 'none',
      http_status: 401,
      duration_ms: Date.now() - startedMs
    });
    return err('Unauthorized: missing webhook signature header', 401);
  }

  // 4. Dual-mode cryptographic signature verification
  let signatureScheme = 'hmac_sha256';
  let signatureValid = false;
  let verificationError = 'Invalid webhook signature';

  if (parsedAsym) {
    const asymRes = await verifyEbayAsymmetricSignature(rawBody, parsedAsym, env, {
      fetchPublicKey: context?.fetchPublicKey
    });
    signatureScheme = asymRes.scheme || 'ebay_ecdsa';
    signatureValid = Boolean(asymRes.valid);
    if (asymRes.error) verificationError = asymRes.error;
  } else {
    signatureScheme = 'hmac_sha256';
    signatureValid = await verifyWebhookSignature(rawBody, signature, secret);
  }

  if (!signatureValid) {
    console.warn('[ebayWebhook] Cryptographic signature validation failed - rejecting with 401');
    await logRejectedWebhookReceipt(env, {
      apiVersion: apiVersionLabel,
      signatureScheme,
      verificationStatus: 'rejected_signature',
      httpStatus: 401,
      payloadSha256,
      errorMessage: verificationError
    });
    logWebhookEvent('warn', {
      event: 'webhook_received',
      correlation_id: correlationId,
      outcome: 'rejected_signature',
      topic_key: 'UNKNOWN',
      api_version: apiVersionLabel,
      signature_scheme: signatureScheme,
      http_status: 401,
      duration_ms: Date.now() - startedMs
    });
    return err('Unauthorized: invalid webhook signature', 401);
  }

  // 5. Parse JSON payload
  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(rawBody));
  } catch (_) {
    await logRejectedWebhookReceipt(env, {
      apiVersion: apiVersionLabel,
      signatureScheme,
      verificationStatus: 'rejected_payload',
      httpStatus: 400,
      payloadSha256,
      errorMessage: 'Invalid JSON payload'
    });
    logWebhookEvent('warn', {
      event: 'webhook_received',
      correlation_id: correlationId,
      outcome: 'rejected_payload',
      topic_key: 'UNKNOWN',
      api_version: apiVersionLabel,
      signature_scheme: signatureScheme,
      http_status: 400,
      duration_ms: Date.now() - startedMs
    });
    return err('Bad Request: invalid JSON payload', 400);
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    await logRejectedWebhookReceipt(env, {
      apiVersion: apiVersionLabel,
      signatureScheme,
      verificationStatus: 'rejected_payload',
      httpStatus: 400,
      payloadSha256,
      errorMessage: 'Invalid JSON payload structure'
    });
    logWebhookEvent('warn', {
      event: 'webhook_received',
      correlation_id: correlationId,
      outcome: 'rejected_payload',
      topic_key: 'UNKNOWN',
      api_version: apiVersionLabel,
      signature_scheme: signatureScheme,
      http_status: 400,
      duration_ms: Date.now() - startedMs
    });
    return err('Bad Request: invalid JSON payload structure', 400);
  }

  const hasRecognizedShape = Boolean(
    payload.metadata?.topic ||
    payload.notification?.data ||
    payload.eventType ||
    payload.topic ||
    payload.ItemID ||
    payload.itemId ||
    payload.OrderID ||
    payload.orderId ||
    payload.userId ||
    payload.UserId ||
    payload.user?.userId
  );

  if (!hasRecognizedShape) {
    console.warn('[ebayWebhook] Rejected unrecognized webhook payload shape');
    await logRejectedWebhookReceipt(env, {
      apiVersion: apiVersionLabel,
      signatureScheme,
      verificationStatus: 'rejected_payload',
      httpStatus: 400,
      payloadSha256,
      errorMessage: 'Unrecognized webhook payload shape'
    });
    logWebhookEvent('warn', {
      event: 'webhook_received',
      correlation_id: correlationId,
      outcome: 'rejected_payload',
      topic_key: 'UNKNOWN',
      api_version: apiVersionLabel,
      signature_scheme: signatureScheme,
      http_status: 400,
      duration_ms: Date.now() - startedMs
    });
    return err('Bad Request: unrecognized webhook payload shape', 400);
  }

  const eventType = (
    payload.metadata?.topic ||
    payload.eventType ||
    payload.topic ||
    'UNKNOWN'
  ).toUpperCase().replace(/\./g, '_');

  // 6. Detect eBay Portal MARKETPLACE_ACCOUNT_DELETION test notification (strictly AFTER signature verification)
  const rawEventTimestamp = (
    payload.notification?.eventDate ||
    payload.notification?.publishDate ||
    payload.metadata?.publishDate ||
    request.headers.get('X-Webhook-Timestamp') ||
    ''
  ).toString().trim();
  const isAccountDeletionTest = (
    eventType === 'MARKETPLACE_ACCOUNT_DELETION' &&
    (
      payload.notification?.data?.username === 'test_user' ||
      rawEventTimestamp === '2021-03-19T20:43:59.462Z'
    )
  );

  // Replay protection window check (bypassed strictly for signature-verified eBay test notification)
  const replayCheck = isAccountDeletionTest
    ? { valid: true, timestamp: rawEventTimestamp || null }
    : validateReplayTimestamp(payload, request);
  if (!replayCheck.valid) {
    await logRejectedWebhookReceipt(env, {
      topic: eventType,
      apiVersion: apiVersionLabel,
      signatureScheme,
      verificationStatus: 'rejected_replay',
      httpStatus: 401,
      payloadSha256,
      eventTimestamp: replayCheck.timestamp,
      errorMessage: replayCheck.reason
    });
    logWebhookEvent('warn', {
      event: 'webhook_received',
      correlation_id: correlationId,
      outcome: 'rejected_replay',
      topic_key: eventType,
      api_version: apiVersionLabel,
      signature_scheme: signatureScheme,
      http_status: 401,
      duration_ms: Date.now() - startedMs
    });
    return err(`Unauthorized: ${replayCheck.reason}`, 401, { code: 'WEBHOOK_REPLAY_REJECTED' });
  }

  const ebayItemId = payload.notification?.data?.itemId || payload.ItemID || payload.itemId || null;
  const ebayOrderId = payload.notification?.data?.orderId || payload.OrderID || payload.orderId || null;
  const rawNotifId = payload.notification?.notificationId || payload.metadata?.notificationId || payload.notificationId || null;
  const headerDeliveryId = (request.headers.get('X-Webhook-Delivery-Id') || '').trim();
  const deliveryId = rawNotifId
    ? String(rawNotifId).trim()
    : (headerDeliveryId || `sha256:${payloadSha256}`);
  const eventId = rawNotifId
    ? `ebw_${String(rawNotifId).trim()}`
    : `ebw_${payloadSha256.slice(0, 32)}`;

  // 7. Idempotent event logging to D1 (webhook_events + legacy ebay_webhook_events)
  let isDuplicate = false;
  let webhookEventsTableAvailable = false;

  if (env?.DB) {
    try {
      const initialOutcome = isAccountDeletionTest ? 'test_notification_ok' : 'received';
      const processedAtValue = isAccountDeletionTest ? new Date().toISOString() : null;
      const whInsert = await env.DB.prepare(`
        INSERT OR IGNORE INTO webhook_events (
          id, provider, delivery_id, topic, api_version, signature_scheme,
          verification_status, processing_outcome, http_status, payload_sha256,
          ebay_item_id, ebay_order_id, event_timestamp, processed_at
        ) VALUES (?, 'ebay', ?, ?, ?, ?, 'verified', ?, 200, ?, ?, ?, ?, ?)
      `).bind(
        `whk_${crypto.randomUUID()}`,
        deliveryId,
        eventType,
        apiVersionLabel,
        signatureScheme,
        initialOutcome,
        payloadSha256,
        ebayItemId ? String(ebayItemId) : null,
        ebayOrderId ? String(ebayOrderId) : null,
        replayCheck.timestamp,
        processedAtValue
      ).run();
      webhookEventsTableAvailable = true;
      if (whInsert?.meta?.changes === 0) {
        isDuplicate = true;
      }
    } catch (e) {
      if (!isNoSuchTableError(e)) {
        console.error('[ebayWebhook] failed to log event to webhook_events:', e?.message || e);
      }
    }

    try {
      const legacyInsert = await env.DB.prepare(`
        INSERT OR IGNORE INTO ebay_webhook_events (id, event_type, ebay_item_id, ebay_order_id, raw_payload, processed, processed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).bind(
        eventId,
        eventType,
        ebayItemId,
        ebayOrderId,
        JSON.stringify(payload).slice(0, 65535),
        isAccountDeletionTest ? 1 : 0,
        isAccountDeletionTest ? new Date().toISOString() : null
      ).run();

      if (!webhookEventsTableAvailable && rawNotifId && legacyInsert?.meta?.changes === 0) {
        isDuplicate = true;
      }
    } catch (e) {
      console.error('[ebayWebhook] failed to log event to ebay_webhook_events:', e?.message || e);
    }
  }

  // 7.1 Structured logging & anomaly detection for MARKETPLACE_ACCOUNT_DELETION volume (zero secrets/PII)
  if (eventType === 'MARKETPLACE_ACCOUNT_DELETION') {
    console.warn(JSON.stringify({
      event: 'webhook_account_deletion',
      topic: eventType,
      delivery_id: deliveryId,
      is_test: isAccountDeletionTest,
      is_duplicate: isDuplicate,
      verification_status: 'verified',
      api_version: apiVersionLabel
    }));

    if (env?.DB && !isDuplicate) {
      try {
        const floodRow = await env.DB.prepare(`
          SELECT COUNT(*) AS count_15m
          FROM webhook_events
          WHERE provider = 'ebay'
            AND topic = 'MARKETPLACE_ACCOUNT_DELETION'
            AND verification_status = 'verified'
            AND received_at >= datetime('now', '-15 minutes')
        `).first();
        const count15m = Number(floodRow?.count_15m || 0);
        if (count15m >= WEBHOOK_DELETION_FLOOD_THRESHOLD_15M) {
          console.warn(JSON.stringify({
            event: 'webhook_anomaly_flood',
            topic: 'MARKETPLACE_ACCOUNT_DELETION',
            window_minutes: WEBHOOK_DELETION_FLOOD_WINDOW_MINUTES,
            count_15m: count15m,
            rate_per_min: Math.round((count15m / WEBHOOK_DELETION_FLOOD_WINDOW_MINUTES) * 100) / 100,
            threshold_15m: WEBHOOK_DELETION_FLOOD_THRESHOLD_15M
          }));
        }
      } catch (floodErr) {
        if (!isNoSuchTableError(floodErr)) {
          console.warn('[ebayWebhook] flood check skipped:', floodErr?.message || floodErr);
        }
      }
    }
  }

  if (isAccountDeletionTest) {
    logWebhookEvent('info', {
      event: 'webhook_received',
      correlation_id: correlationId,
      outcome: isDuplicate ? 'duplicate' : 'test_ok',
      topic_key: eventType,
      api_version: apiVersionLabel,
      signature_scheme: signatureScheme,
      http_status: 200,
      duration_ms: Date.now() - startedMs
    });
    return ok({
      success: true,
      testNotification: true,
      ...(isDuplicate ? { duplicate: true } : {}),
      eventId,
      deliveryId,
      eventType: 'MARKETPLACE_ACCOUNT_DELETION'
    });
  }

  if (isDuplicate) {
    logWebhookEvent('info', {
      event: 'webhook_received',
      correlation_id: correlationId,
      outcome: 'duplicate',
      topic_key: eventType,
      api_version: apiVersionLabel,
      signature_scheme: signatureScheme,
      http_status: 200,
      duration_ms: Date.now() - startedMs
    });
    return ok({ success: true, duplicate: true, eventId, deliveryId, eventType });
  }

  logWebhookEvent('info', {
    event: 'webhook_received',
    correlation_id: correlationId,
    outcome: 'verified',
    topic_key: eventType,
    api_version: apiVersionLabel,
    signature_scheme: signatureScheme,
    http_status: 200,
    duration_ms: Date.now() - startedMs
  });

  // 8. Dispatch event processing asynchronously (non-blocking for SLA)
  const dispatchPromise = dispatchWebhookEvent(
    eventType,
    payload.notification?.data || payload,
    eventId,
    env,
    { deliveryId, correlationId }
  );
  if (ctx?.waitUntil) {
    ctx.waitUntil(dispatchPromise);
  } else {
    await dispatchPromise;
  }

  return ok({ success: true, eventId, deliveryId, eventType });
}
