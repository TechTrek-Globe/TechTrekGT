/**
 * functions/utils/shippingControl.js - Phase 2.2 Tranche 2.2A Shipping & Fulfillment
 * capability gating, carrier/tracking validation, 5-min HMAC preview tokens,
 * 10-min KV idempotency, kill switch, and redacted structured JSON logging.
 *
 * Mirrors functions/utils/buyerRequestControl.js (pure ESM, zero Node-only imports,
 * zero Trading XML, zero Marketplace Insights URLs/scopes, zero secrets/PII logged).
 */

import {
  hasSellFulfillmentReadScope,
  hasSellFulfillmentWriteScope,
  hasCommerceShippingScope
} from './ebayScopes.js';

export const SHIPPING_IDEMPOTENCY_KV_PREFIX = 'outpost_shipping_idem:v1:';
export const SHIPPING_PREVIEW_TOKEN_TTL_MS = 5 * 60 * 1000;
export const SHIPPING_IDEMPOTENCY_TTL_SEC = 600;
export const MAX_SHIPPING_SYNC_ORDERS = 6;
export const SHIPPING_PERMISSION_REQUIRED_MSG = 'Available after updating eBay permissions';
export const SHIPPING_ACTIONS_DISABLED_MSG = 'Sending shipping updates from Outpost is temporarily turned off. Nothing was sent to eBay.';
export const SHIPPING_ADAPTER_PENDING_MSG = 'Live eBay shipping tracking upload is not enabled yet. Nothing was sent to eBay.';
export const SHIPPING_LABELS_SELLER_HUB_MSG = 'Label quotes and purchases are handled in eBay Seller Hub for now.';

export const SHIPPING_CARRIER_ALLOWLIST = Object.freeze(['USPS', 'UPS', 'FEDEX', 'DHL']);
export const SHIPPING_CARRIER_LABELS = Object.freeze({
  USPS: 'USPS',
  UPS: 'UPS',
  FEDEX: 'FedEx',
  DHL: 'DHL'
});

export const ALLOWED_SHIPPING_ACTIONS = Object.freeze(['upload_tracking']);
export const CANCELLED_ORDER_STATES = new Set(['CANCELED', 'CANCELLED']);
export const CANCEL_PENDING_ORDER_STATES = new Set(['IN_PROGRESS', 'CANCEL_REQUESTED', 'CANCEL_PENDING']);

const SAFE_LOG_KEYS = new Set([
  'event',
  'scope',
  'correlation_id',
  'action',
  'carrier_code',
  'outcome',
  'ebay_http_status',
  'fetched_count',
  'duration_ms',
  'order_count',
  'label_cost_usd'
]);

const CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;
const TRACKING_ALLOWED_RE = /^[A-Za-z0-9-]+$/;
const SKU_REF_RE = /\bOP-\d{6}-[A-Z0-9]{4}\b/i;
const LOT_INVOICE_REF_RE = /(?:lot|invoice)\s*#?\s*\d{3,}/i;
const ITEM_NUM_REF_RE = /item\s*#\s*\d{5,}/i;
const PREFIX_REF_RE = /^(?:LOT|INV|INVOICE)-?\d{3,}$/i;

export function isShippingActionsEnabled(env) {
  return String(env?.EBAY_SHIPPING_ACTIONS_ENABLED || '').trim().toLowerCase() !== 'false';
}

/**
 * Token-exact capability evaluation for Shipping & Fulfillment.
 * label_quotes_live stays false until Tranche 2.2B verifies live label endpoints.
 */
export function evaluateShippingCapabilities(scopes, env) {
  return {
    fulfillment_read: hasSellFulfillmentReadScope(scopes),
    fulfillment_write: hasSellFulfillmentWriteScope(scopes),
    shipping_labels: hasCommerceShippingScope(scopes),
    label_quotes_live: false,
    actions_enabled: isShippingActionsEnabled(env)
  };
}

export function buildShippingDegradedMessages(capabilities = {}) {
  return {
    order_tracking: capabilities.fulfillment_read ? null : SHIPPING_PERMISSION_REQUIRED_MSG,
    tracking_upload: capabilities.fulfillment_write ? null : SHIPPING_PERMISSION_REQUIRED_MSG,
    shipping_labels: capabilities.shipping_labels ? null : SHIPPING_PERMISSION_REQUIRED_MSG
  };
}

export function normalizeCarrierCode(raw) {
  const clean = String(raw || '').trim().toUpperCase();
  if (!clean || !SHIPPING_CARRIER_ALLOWLIST.includes(clean)) {
    return {
      ok: false,
      code: 'INVALID_CARRIER',
      error: 'Choose a supported carrier: USPS, UPS, FedEx, or DHL.'
    };
  }
  return {
    ok: true,
    carrier_code: clean,
    carrier_label: SHIPPING_CARRIER_LABELS[clean] || clean
  };
}

export function validateTrackingNumber(raw) {
  if (raw === null || raw === undefined) {
    return { ok: false, code: 'TRACKING_REQUIRED', error: 'Enter a tracking number.' };
  }
  const str = String(raw);
  if (CONTROL_CHAR_RE.test(str)) {
    return { ok: false, code: 'TRACKING_INVALID_CHARS', error: 'Tracking number contains unsupported characters.' };
  }
  const trimmed = str.trim();
  if (!trimmed) {
    return { ok: false, code: 'TRACKING_REQUIRED', error: 'Enter a tracking number.' };
  }
  if (
    SKU_REF_RE.test(trimmed) ||
    LOT_INVOICE_REF_RE.test(trimmed) ||
    ITEM_NUM_REF_RE.test(trimmed) ||
    PREFIX_REF_RE.test(trimmed)
  ) {
    return {
      ok: false,
      code: 'TRACKING_INTERNAL_REF_BLOCKED',
      error: 'Enter the carrier tracking number, not an internal SKU, lot, or invoice number.'
    };
  }
  if (trimmed.length < 6 || trimmed.length > 50) {
    return {
      ok: false,
      code: 'TRACKING_INVALID_LENGTH',
      error: 'Tracking number must be between 6 and 50 characters.'
    };
  }
  if (!TRACKING_ALLOWED_RE.test(trimmed)) {
    return {
      ok: false,
      code: 'TRACKING_INVALID_CHARS',
      error: 'Tracking number may only contain letters, numbers, and hyphens.'
    };
  }
  return { ok: true, tracking_number: trimmed.toUpperCase() };
}

export function maskTrackingNumber(tracking) {
  const clean = String(tracking || '').trim();
  if (!clean) return '';
  if (clean.length <= 4) return '****';
  return `****${clean.slice(-4)}`;
}

async function sha256Hex(input) {
  const bytes = new TextEncoder().encode(String(input || ''));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function hashTrackingNumber(tracking) {
  return sha256Hex(String(tracking || '').trim().toUpperCase());
}

export async function hashShippingOrderState(orderRow, existingShipments = []) {
  const stateObj = {
    order_row_id: String(orderRow?.id || ''),
    order_fulfillment_status: String(orderRow?.order_fulfillment_status || '').toUpperCase(),
    cancel_state: String(orderRow?.cancel_state || '').toUpperCase(),
    tracking_synced_at: orderRow?.tracking_synced_at || null,
    existing_tracking_count: Array.isArray(existingShipments)
      ? existingShipments.filter(s => s?.tracking_number && String(s.tracking_number).trim() !== '').length
      : 0
  };
  return sha256Hex(JSON.stringify(stateObj));
}

function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str) {
  const padded = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const mod = padded.length % 4;
  const full = mod ? padded + '='.repeat(4 - mod) : padded;
  const binary = atob(full);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function importPreviewHmacKey(secret) {
  if (!secret || typeof secret !== 'string') {
    throw new Error('Server misconfiguration: missing signing secret for preview token');
  }
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

/**
 * Creates a stateless 5-min HMAC-SHA256 preview token bound to user_id, order_row_id,
 * ebay_order_id, action, carrier_code, tracking_hash, shipped_date, estimated_cost_usd,
 * and state_hash. Raw tracking numbers are never stored inside the token.
 */
export async function createShippingPreviewToken(env, claims, ttlMs = SHIPPING_PREVIEW_TOKEN_TTL_MS) {
  const now = Date.now();
  const payload = {
    v: 1,
    kind: 'ebay_shipping_preview',
    user_id: String(claims.userId || ''),
    order_row_id: String(claims.orderRowId || ''),
    ebay_order_id: String(claims.ebayOrderId || ''),
    action: String(claims.action || 'upload_tracking'),
    carrier_code: String(claims.carrierCode || ''),
    tracking_hash: String(claims.trackingHash || ''),
    shipped_date: claims.shippedDate ? String(claims.shippedDate) : null,
    estimated_cost_usd: Number(claims.estimatedCostUsd ?? 0),
    state_hash: String(claims.stateHash || ''),
    iat: now,
    exp: now + ttlMs
  };
  const payloadB64 = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await importPreviewHmacKey(env?.JWT_SECRET);
  const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64));
  return {
    token: `${payloadB64}.${toBase64Url(new Uint8Array(sigBuf))}`,
    expires_at: new Date(payload.exp).toISOString()
  };
}

/**
 * Verifies a shipping preview token against signature, kind, expiry, and owning userId.
 */
export async function verifyShippingPreviewToken(env, token, { userId } = {}) {
  if (!token || typeof token !== 'string' || !token.includes('.')) {
    return {
      ok: false,
      code: 'PREVIEW_TOKEN_MISSING',
      error: 'Please review the tracking preview before confirming.'
    };
  }
  const parts = token.split('.');
  if (parts.length !== 2) {
    return { ok: false, code: 'PREVIEW_TOKEN_INVALID', error: 'Invalid preview token.' };
  }
  const [payloadB64, sigB64] = parts;
  let key;
  try {
    key = await importPreviewHmacKey(env?.JWT_SECRET);
  } catch (e) {
    return { ok: false, code: 'SERVER_CONFIG_ERROR', error: e.message };
  }

  const expectedSigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64));
  const expectedSigB64 = toBase64Url(new Uint8Array(expectedSigBuf));
  if (!constantTimeEqual(sigB64, expectedSigB64)) {
    return { ok: false, code: 'PREVIEW_TOKEN_INVALID', error: 'Invalid preview token signature.' };
  }

  let claims;
  try {
    claims = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64)));
  } catch (_) {
    return { ok: false, code: 'PREVIEW_TOKEN_INVALID', error: 'Unreadable preview token.' };
  }

  if (!claims || claims.v !== 1 || claims.kind !== 'ebay_shipping_preview') {
    return { ok: false, code: 'PREVIEW_TOKEN_INVALID', error: 'Unsupported preview token.' };
  }
  if (typeof claims.exp !== 'number' || Date.now() > claims.exp) {
    return {
      ok: false,
      code: 'PREVIEW_TOKEN_EXPIRED',
      error: 'This preview expired. Please preview the tracking update again before confirming.'
    };
  }
  if (userId && claims.user_id !== String(userId)) {
    return {
      ok: false,
      code: 'PREVIEW_TOKEN_MISMATCH',
      error: 'Preview token does not belong to this account.'
    };
  }

  return { ok: true, claims };
}

export async function readShippingIdempotency(env, userId, idempotencyKey) {
  const cleanKey = String(idempotencyKey || '').trim();
  if (!env?.RATE_LIMIT_KV || !userId || !cleanKey) return null;
  try {
    const cached = await env.RATE_LIMIT_KV.get(
      `${SHIPPING_IDEMPOTENCY_KV_PREFIX}${String(userId).trim()}:${cleanKey}`,
      { type: 'json' }
    );
    return cached && typeof cached === 'object' ? cached : null;
  } catch (_) {
    return null;
  }
}

export async function writeShippingIdempotency(env, userId, idempotencyKey, body) {
  const cleanKey = String(idempotencyKey || '').trim();
  if (!env?.RATE_LIMIT_KV || !userId || !cleanKey) return;
  try {
    await env.RATE_LIMIT_KV.put(
      `${SHIPPING_IDEMPOTENCY_KV_PREFIX}${String(userId).trim()}:${cleanKey}`,
      JSON.stringify(body),
      { expirationTtl: SHIPPING_IDEMPOTENCY_TTL_SEC }
    );
  } catch (_) {
    // Fail-open on idempotency cache write errors
  }
}

/**
 * Emits a single-line structured JSON log containing ONLY allowlisted fields.
 * Never logs buyer_handle, buyer name, address, full tracking numbers, tokens,
 * cookies, or preview_token.
 */
export function logShippingEvent(level, payload = {}) {
  const safe = {
    event: 'ebay_shipping_action',
    scope: 'ebay_shipping'
  };
  for (const [k, v] of Object.entries(payload || {})) {
    if (!SAFE_LOG_KEYS.has(k)) continue;
    safe[k] = v;
  }
  const line = JSON.stringify(safe);
  if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}
