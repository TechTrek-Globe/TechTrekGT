/**
 * functions/utils/webhookControl.js - Encapsulated KV pause state, topic allowlist,
 * signed preview tokens, and idempotency helpers for eBay webhooks.
 *
 * Pure ESM (zero Node-only imports). Zero secrets, tokens, cookies, or PII logged.
 */

export const WEBHOOK_CONTROL_KV_PREFIX = 'outpost_webhook_control:v1:';
export const WEBHOOK_SUBSCRIPTION_IDEMPOTENCY_PREFIX = 'outpost_webhook_sub_idem:v1:';
export const WEBHOOK_PREVIEW_TOKEN_TTL_MS = 5 * 60 * 1000;
export const WEBHOOK_IDEMPOTENCY_TTL_SEC = 600;
export const WEBHOOK_DELIVERY_ERROR_THRESHOLD = 3;

export const WEBHOOK_TOPIC_CATALOG = Object.freeze({
  MARKETPLACE_ACCOUNT_DELETION: Object.freeze({
    topic_key: 'MARKETPLACE_ACCOUNT_DELETION',
    label: 'Privacy notices (required by eBay)',
    editable: false,
    required: true,
    effect_summary: 'Required for eBay account privacy compliance. Always on.'
  }),
  ITEM_SOLD: Object.freeze({
    topic_key: 'ITEM_SOLD',
    label: 'Item sold notices',
    editable: true,
    required: false,
    effect_summary: 'Flags matching items to remove from other marketplaces right away.'
  }),
  ORDER_PAYMENT_STATUS: Object.freeze({
    topic_key: 'ORDER_PAYMENT_STATUS',
    label: 'Payment received updates',
    editable: true,
    required: false,
    effect_summary: 'Records exact paid orders automatically unless automatic updates are paused.'
  })
});

export function getAllowedTopicMeta(topicKey) {
  const normalized = normalizeWebhookTopicKey(topicKey);
  if (!normalized) return null;
  return WEBHOOK_TOPIC_CATALOG[normalized] || null;
}

export function normalizeWebhookTopicKey(topic) {
  return String(topic || '').trim().toUpperCase().replace(/\./g, '_');
}

export function formatWebhookTopicPlainLabel(topic) {
  const key = normalizeWebhookTopicKey(topic);
  if (!key) return 'Store update';
  if (WEBHOOK_TOPIC_CATALOG[key]) return WEBHOOK_TOPIC_CATALOG[key].label;
  if (key === 'UNKNOWN') return 'Store update';
  return key
    .toLowerCase()
    .split('_')
    .filter(Boolean)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function defaultControlState() {
  return {
    paused: false,
    paused_at: null,
    paused_by: null,
    reason: null,
    correlation_id: null
  };
}

/**
 * Reads per-user webhook pause state from RATE_LIMIT_KV.
 * Fails open to unpaused with a structured warning on transient KV read errors.
 */
export async function getWebhookControlState(env, userId) {
  if (!userId || !env?.RATE_LIMIT_KV) {
    return defaultControlState();
  }
  const key = `${WEBHOOK_CONTROL_KV_PREFIX}${String(userId).trim()}`;
  try {
    const raw = await env.RATE_LIMIT_KV.get(key, { type: 'json' });
    if (!raw || typeof raw !== 'object') {
      return defaultControlState();
    }
    return {
      paused: Boolean(raw.paused),
      paused_at: raw.paused ? (raw.paused_at || null) : null,
      paused_by: raw.paused ? (raw.paused_by || null) : null,
      reason: raw.paused ? (raw.reason || null) : null,
      correlation_id: raw.correlation_id || null
    };
  } catch (_) {
    console.warn(JSON.stringify({
      event: 'webhook_control_kv_read_error',
      user_id: String(userId),
      outcome: 'fail_open'
    }));
    return defaultControlState();
  }
}

export async function isWebhooksPaused(env, userId) {
  const state = await getWebhookControlState(env, userId);
  return Boolean(state.paused);
}

/**
 * Persists per-user webhook pause state to RATE_LIMIT_KV.
 */
export async function setWebhookControlState(env, userId, {
  paused,
  pausedBy = null,
  reason = null,
  correlationId = null
} = {}) {
  if (!env?.RATE_LIMIT_KV) {
    throw Object.assign(new Error('Storage binding unavailable for webhook pause state'), { statusCode: 503 });
  }
  const cleanUserId = String(userId || '').trim();
  if (!cleanUserId) {
    throw Object.assign(new Error('Missing userId'), { statusCode: 400 });
  }

  const isPaused = Boolean(paused);
  const nowIso = new Date().toISOString();
  const cleanReason = isPaused && typeof reason === 'string' && reason.trim()
    ? reason.trim().slice(0, 200)
    : null;

  const record = {
    paused: isPaused,
    paused_at: isPaused ? nowIso : null,
    paused_by: isPaused ? (pausedBy || null) : null,
    reason: cleanReason,
    correlation_id: correlationId || null,
    updated_at: nowIso
  };

  await env.RATE_LIMIT_KV.put(
    `${WEBHOOK_CONTROL_KV_PREFIX}${cleanUserId}`,
    JSON.stringify(record)
  );

  return {
    paused: record.paused,
    paused_at: record.paused_at,
    paused_by: record.paused_by,
    reason: record.reason,
    correlation_id: record.correlation_id
  };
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
 * Creates a stateless HMAC-SHA256 preview token bound to userId, action, topicKey,
 * subscriptionId, and destinationId with a 5-minute TTL.
 */
export async function createSubscriptionPreviewToken(env, claims, ttlMs = WEBHOOK_PREVIEW_TOKEN_TTL_MS) {
  const now = Date.now();
  const payload = {
    v: 1,
    kind: 'webhook_sub_preview',
    user_id: String(claims.userId || ''),
    action: String(claims.action || ''),
    topic_key: normalizeWebhookTopicKey(claims.topicKey),
    subscription_id: claims.subscriptionId ? String(claims.subscriptionId).trim() : null,
    destination_id: claims.destinationId ? String(claims.destinationId).trim() : null,
    schema_version: claims.schemaVersion ? String(claims.schemaVersion).trim() : null,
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
 * Verifies a subscription preview token against signature, expiry, and owning userId.
 */
export async function verifySubscriptionPreviewToken(env, token, { userId } = {}) {
  if (!token || typeof token !== 'string' || !token.includes('.')) {
    return {
      ok: false,
      code: 'PREVIEW_TOKEN_MISSING',
      error: 'A valid preview token is required before applying changes.'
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

  if (!claims || claims.v !== 1 || claims.kind !== 'webhook_sub_preview') {
    return { ok: false, code: 'PREVIEW_TOKEN_INVALID', error: 'Unsupported preview token.' };
  }
  if (typeof claims.exp !== 'number' || Date.now() > claims.exp) {
    return {
      ok: false,
      code: 'PREVIEW_TOKEN_EXPIRED',
      error: 'Preview expired. Please preview the change again before confirming.'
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

export async function readSubscriptionIdempotency(env, userId, idempotencyKey) {
  const cleanKey = String(idempotencyKey || '').trim();
  if (!env?.RATE_LIMIT_KV || !userId || !cleanKey) return null;
  try {
    const cached = await env.RATE_LIMIT_KV.get(
      `${WEBHOOK_SUBSCRIPTION_IDEMPOTENCY_PREFIX}${String(userId).trim()}:${cleanKey}`,
      { type: 'json' }
    );
    return cached && typeof cached === 'object' ? cached : null;
  } catch (_) {
    return null;
  }
}

export async function writeSubscriptionIdempotency(env, userId, idempotencyKey, body) {
  const cleanKey = String(idempotencyKey || '').trim();
  if (!env?.RATE_LIMIT_KV || !userId || !cleanKey) return;
  try {
    await env.RATE_LIMIT_KV.put(
      `${WEBHOOK_SUBSCRIPTION_IDEMPOTENCY_PREFIX}${String(userId).trim()}:${cleanKey}`,
      JSON.stringify(body),
      { expirationTtl: WEBHOOK_IDEMPOTENCY_TTL_SEC }
    );
  } catch (_) {
    // Fail-open on idempotency cache write errors
  }
}
