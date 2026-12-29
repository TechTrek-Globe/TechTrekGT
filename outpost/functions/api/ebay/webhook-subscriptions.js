/**
 * functions/api/ebay/webhook-subscriptions.js - Session-authenticated webhook pause toggle
 * and eBay Commerce Notification subscription read/preview/apply handlers.
 *
 * Security & Guardrails:
 *   - Every handler requires session auth via requireAuth(request, env).
 *   - Subscription routes require token-exact commerce.notification.subscription scope.
 *   - Zero outbound eBay calls when ungranted (returns plain-English message).
 *   - Zero live writes on GET /subscriptions or POST /subscriptions/preview.
 *   - POST /subscriptions/apply requires explicit confirmed: true, valid 5-min user-bound
 *     HMAC preview_token, and 10-min KV idempotency_key.
 *   - MARKETPLACE_ACCOUNT_DELETION is strictly read-only (cannot be disabled or deleted).
 *   - Optional kill switch: env.EBAY_WEBHOOK_SUBSCRIPTIONS_ENABLED === 'false' blocks apply.
 *   - All outbound fetches enforce AbortSignal.timeout(15000).
 *   - Zero Marketplace Insights URLs, scopes, or imports.
 */

import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import {
  fetchWithTimeout,
  getEbayApiBase,
  getEbayUserToken
} from './tokenHelper.js';
import {
  getStoredEbayScopes,
  hasCommerceNotificationSubscriptionScope
} from '../../utils/ebayScopes.js';
import {
  WEBHOOK_TOPIC_CATALOG,
  getAllowedTopicMeta,
  normalizeWebhookTopicKey,
  setWebhookControlState,
  createSubscriptionPreviewToken,
  verifySubscriptionPreviewToken,
  readSubscriptionIdempotency,
  writeSubscriptionIdempotency
} from '../../utils/webhookControl.js';
import { SYNC_OPERATIONS } from '../../utils/syncModel.js';
import { resolveActor, createOperationId, writeSyncAuditSafe } from '../../utils/syncAudit.js';

const CANONICAL_WEBHOOK_ENDPOINT = 'https://techtrekgt.com/outpost/api/v1/ebay/webhook';
const PERMISSION_REQUIRED_MSG = 'Available after updating eBay permissions';

function logSubEvent(level, payload) {
  const line = JSON.stringify(payload);
  if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

function getCorrelationId(request) {
  return request?.correlationId || request?.headers?.get?.('x-correlation-id') || crypto.randomUUID();
}

function getExpectedEndpointUrl(env) {
  return (env?.EBAY_WEBHOOK_ENDPOINT_URL || '').trim() || CANONICAL_WEBHOOK_ENDPOINT;
}

function resolveFetch(context) {
  if (typeof context?.fetchImpl === 'function') {
    return (url, opts) => context.fetchImpl(url, {
      ...opts,
      signal: opts?.signal || (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(15000)
        : undefined)
    });
  }
  return (url, opts) => fetchWithTimeout(url, opts, 15000);
}

async function resolveUserToken(context, env, userId) {
  if (typeof context?.getToken === 'function') {
    return context.getToken(env, userId);
  }
  return getEbayUserToken(env, userId);
}

function findMatchingDestination(destinations, expectedUrl) {
  const target = String(expectedUrl || '').trim().replace(/\/+$/, '').toLowerCase();
  const list = Array.isArray(destinations) ? destinations : [];
  return list.find(d => {
    const endpoint = String(d?.deliveryConfig?.endpoint || '').trim().replace(/\/+$/, '').toLowerCase();
    return endpoint === target && String(d?.status || '').toUpperCase() === 'ENABLED';
  }) || list.find(d => {
    const endpoint = String(d?.deliveryConfig?.endpoint || '').trim().replace(/\/+$/, '').toLowerCase();
    return endpoint === target;
  }) || null;
}

function extractTopicSchemaVersion(topicObj) {
  const versions = Array.isArray(topicObj?.supportedPayloads) ? topicObj.supportedPayloads : [];
  for (const p of versions) {
    if (Array.isArray(p?.schemaVersion) && p.schemaVersion.length > 0) {
      return String(p.schemaVersion[p.schemaVersion.length - 1]);
    }
    if (typeof p?.schemaVersion === 'string' && p.schemaVersion.trim()) {
      return p.schemaVersion.trim();
    }
  }
  return '1.0';
}

/**
 * PUT /api/webhooks/pause (& /api/v1/webhooks/pause)
 * Toggles per-user automatic store update pause state in RATE_LIMIT_KV.
 */
export async function onRequestPutPause(context) {
  const { request, env } = context;
  const correlationId = getCorrelationId(request);
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);

    let body = null;
    try {
      body = await request.json();
    } catch (_) {
      return err('Invalid JSON request body.', 400);
    }

    if (!body || typeof body.paused !== 'boolean') {
      return err('Field "paused" must be a boolean.', 400);
    }

    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 200) : null;
    const actor = resolveActor(request);

    let pauseState;
    try {
      pauseState = await setWebhookControlState(env, userId, {
        paused: body.paused,
        pausedBy: actor,
        reason,
        correlationId
      });
    } catch (e) {
      logSubEvent('warn', {
        event: 'webhook_pause_changed',
        correlation_id: correlationId,
        outcome: 'error',
        user_id: userId,
        paused: body.paused,
        reason_present: Boolean(reason)
      });
      return err(e?.message || 'Could not update pause setting right now.', e?.statusCode || 500);
    }

    await writeSyncAuditSafe(env, {
      operation_id: createOperationId('whkp'),
      phase: 'single',
      user_id: userId,
      actor,
      operation: SYNC_OPERATIONS.WEBHOOK_PAUSE_UPDATED,
      direction: 'local_only',
      route: '/api/webhooks/pause',
      changes: [{ field: 'webhooks_paused', before: !body.paused, after: body.paused }],
      result: 'applied',
      reversible: true,
      notes: body.paused ? (reason || 'Paused automatic store updates') : 'Resumed automatic store updates'
    });

    logSubEvent('info', {
      event: 'webhook_pause_changed',
      correlation_id: correlationId,
      outcome: body.paused ? 'paused' : 'resumed',
      user_id: userId,
      paused: body.paused,
      reason_present: Boolean(reason)
    });

    return ok({ pause_state: pauseState });
  });
}

/**
 * GET /api/webhooks/subscriptions (& /api/v1/webhooks/subscriptions)
 * On-demand read-only listing of allowlisted eBay notification topics and current status.
 * Zero outbound eBay calls when commerce.notification.subscription scope is ungranted.
 */
export async function onRequestGetSubscriptions(context) {
  const { request, env } = context;
  const correlationId = getCorrelationId(request);
  const startedMs = Date.now();
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);

    const scopes = await getStoredEbayScopes(env, userId);
    if (!hasCommerceNotificationSubscriptionScope(scopes)) {
      logSubEvent('info', {
        event: 'webhook_subscription_call',
        correlation_id: correlationId,
        outcome: 'ungranted',
        action: 'list',
        topic_key: null,
        duration_ms: Date.now() - startedMs
      });
      return ok({
        available: false,
        reason: 'missing_permission',
        message: PERMISSION_REQUIRED_MSG,
        subscriptions: []
      });
    }

    let accessToken;
    try {
      accessToken = await resolveUserToken(context, env, userId);
    } catch (e) {
      logSubEvent('warn', {
        event: 'webhook_subscription_call',
        correlation_id: correlationId,
        outcome: 'error',
        action: 'list',
        topic_key: null,
        duration_ms: Date.now() - startedMs
      });
      return err('eBay account is not connected or needs reconnecting.', 401);
    }

    const doFetch = resolveFetch(context);
    const base = getEbayApiBase(env);
    const headers = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' };

    let destRes;
    let topicRes;
    let subRes;
    try {
      [destRes, topicRes, subRes] = await Promise.all([
        doFetch(`${base}/commerce/notification/v1/destination`, { method: 'GET', headers }),
        doFetch(`${base}/commerce/notification/v1/topic`, { method: 'GET', headers }),
        doFetch(`${base}/commerce/notification/v1/subscription`, { method: 'GET', headers })
      ]);
    } catch (_) {
      logSubEvent('warn', {
        event: 'webhook_subscription_call',
        correlation_id: correlationId,
        outcome: 'error',
        action: 'list',
        topic_key: null,
        duration_ms: Date.now() - startedMs
      });
      return err('Could not reach eBay to check update topics. Please try again.', 504);
    }

    if (!destRes.ok || !topicRes.ok || !subRes.ok) {
      const status = !subRes.ok ? subRes.status : (!topicRes.ok ? topicRes.status : destRes.status);
      logSubEvent('warn', {
        event: 'webhook_subscription_call',
        correlation_id: correlationId,
        outcome: 'error',
        action: 'list',
        topic_key: null,
        ebay_http_status: status,
        duration_ms: Date.now() - startedMs
      });
      return err('Could not load update topics from eBay right now.', 502);
    }

    const destJson = await destRes.json().catch(() => ({}));
    const topicJson = await topicRes.json().catch(() => ({}));
    const subJson = await subRes.json().catch(() => ({}));

    const expectedUrl = getExpectedEndpointUrl(env);
    const matchedDest = findMatchingDestination(destJson?.destinations, expectedUrl);
    const destinationReady = Boolean(
      matchedDest?.destinationId && String(matchedDest?.status || '').toUpperCase() === 'ENABLED'
    );

    const topicsByKey = new Map();
    for (const t of (Array.isArray(topicJson?.topics) ? topicJson.topics : [])) {
      const key = normalizeWebhookTopicKey(t?.topicId);
      if (key) topicsByKey.set(key, t);
    }

    const subsByKey = new Map();
    for (const s of (Array.isArray(subJson?.subscriptions) ? subJson.subscriptions : [])) {
      const key = normalizeWebhookTopicKey(s?.topicId);
      if (!key) continue;
      if (!subsByKey.has(key) || (matchedDest?.destinationId && s?.destinationId === matchedDest.destinationId)) {
        subsByKey.set(key, s);
      }
    }

    const subscriptions = Object.values(WEBHOOK_TOPIC_CATALOG).map(meta => {
      const existingSub = subsByKey.get(meta.topic_key) || null;
      const topicObj = topicsByKey.get(meta.topic_key) || null;
      const rawStatus = String(existingSub?.status || '').toUpperCase();
      const status = existingSub
        ? (rawStatus === 'ENABLED' ? 'ENABLED' : 'DISABLED')
        : 'NOT_CREATED';
      return {
        topic_key: meta.topic_key,
        label: meta.label,
        editable: meta.editable,
        required: meta.required,
        effect_summary: meta.effect_summary,
        subscription_id: existingSub?.subscriptionId || null,
        status,
        schema_version: extractTopicSchemaVersion(topicObj)
      };
    });

    logSubEvent('info', {
      event: 'webhook_subscription_call',
      correlation_id: correlationId,
      outcome: 'ok',
      action: 'list',
      topic_key: null,
      duration_ms: Date.now() - startedMs
    });

    return ok({
      available: true,
      destination_ready: destinationReady,
      destination_id: matchedDest?.destinationId || null,
      subscriptions
    });
  });
}

/**
 * POST /api/webhooks/subscriptions/preview (& /api/v1/webhooks/subscriptions/preview)
 * Zero live writes. Validates request and returns a short-lived signed preview_token.
 */
export async function onRequestPostPreview(context) {
  const { request, env } = context;
  const correlationId = getCorrelationId(request);
  const startedMs = Date.now();
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);

    const scopes = await getStoredEbayScopes(env, userId);
    if (!hasCommerceNotificationSubscriptionScope(scopes)) {
      logSubEvent('info', {
        event: 'webhook_subscription_call',
        correlation_id: correlationId,
        outcome: 'ungranted',
        action: 'preview',
        topic_key: null,
        duration_ms: Date.now() - startedMs
      });
      return err(PERMISSION_REQUIRED_MSG, 403, { code: 'WEBHOOK_SCOPE_REQUIRED' });
    }

    let body = null;
    try {
      body = await request.json();
    } catch (_) {
      return err('Invalid JSON request body.', 400);
    }

    const action = String(body?.action || '').trim().toLowerCase();
    if (!['create', 'enable', 'disable'].includes(action)) {
      return err('Action must be create, enable, or disable.', 400);
    }

    const topicMeta = getAllowedTopicMeta(body?.topic_key);
    if (!topicMeta) {
      return err('This update topic is not supported.', 400);
    }

    if (topicMeta.required || !topicMeta.editable) {
      return err('Privacy notices are required by eBay and cannot be changed.', 400, {
        code: 'REQUIRED_TOPIC_IMMUTABLE'
      });
    }

    let subscriptionId = body?.subscription_id ? String(body.subscription_id).trim() : null;
    let destinationId = null;
    let schemaVersion = '1.0';

    if ((action === 'enable' || action === 'disable') && !subscriptionId) {
      return err('A subscription ID is required to turn this topic on or off.', 400);
    }

    if (action === 'create') {
      let accessToken;
      try {
        accessToken = await resolveUserToken(context, env, userId);
      } catch (_) {
        return err('eBay account is not connected or needs reconnecting.', 401);
      }

      const doFetch = resolveFetch(context);
      const base = getEbayApiBase(env);
      const headers = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' };
      let destRes;
      let topicRes;
      try {
        [destRes, topicRes] = await Promise.all([
          doFetch(`${base}/commerce/notification/v1/destination`, { method: 'GET', headers }),
          doFetch(`${base}/commerce/notification/v1/topic/${encodeURIComponent(topicMeta.topic_key)}`, { method: 'GET', headers })
        ]);
      } catch (_) {
        return err('Could not reach eBay to verify your update address. Please try again.', 504);
      }

      if (!destRes.ok) {
        return err('Could not verify your update address with eBay right now.', 502);
      }

      const destJson = await destRes.json().catch(() => ({}));
      const matchedDest = findMatchingDestination(destJson?.destinations, getExpectedEndpointUrl(env));
      if (!matchedDest?.destinationId || String(matchedDest?.status || '').toUpperCase() !== 'ENABLED') {
        return err('Your eBay update address is not active yet. Enable it in your eBay account first.', 400, {
          code: 'DESTINATION_NOT_READY'
        });
      }
      destinationId = matchedDest.destinationId;

      if (topicRes.ok) {
        const topicObj = await topicRes.json().catch(() => ({}));
        schemaVersion = extractTopicSchemaVersion(topicObj);
      }
    }

    let signed;
    try {
      signed = await createSubscriptionPreviewToken(env, {
        userId,
        action,
        topicKey: topicMeta.topic_key,
        subscriptionId,
        destinationId,
        schemaVersion
      });
    } catch (e) {
      return err(e?.message || 'Could not create preview.', 500);
    }

    const impactSummary = action === 'disable'
      ? `Turn off ${topicMeta.label.toLowerCase()}. Outpost will stop receiving these instant notices until turned back on.`
      : action === 'enable'
        ? `Turn on ${topicMeta.label.toLowerCase()}. ${topicMeta.effect_summary}`
        : `Set up ${topicMeta.label.toLowerCase()}. ${topicMeta.effect_summary}`;

    logSubEvent('info', {
      event: 'webhook_subscription_call',
      correlation_id: correlationId,
      outcome: 'previewed',
      action,
      topic_key: topicMeta.topic_key,
      duration_ms: Date.now() - startedMs
    });

    return ok({
      preview_token: signed.token,
      expires_at: signed.expires_at,
      action,
      topic_key: topicMeta.topic_key,
      topic_label: topicMeta.label,
      subscription_id: subscriptionId,
      destination_id: destinationId,
      impact_summary: impactSummary,
      cost_usd: 0,
      requires_confirmation: true
    });
  });
}

/**
 * POST /api/webhooks/subscriptions/apply (& /api/v1/webhooks/subscriptions/apply)
 * Executes a single confirmed subscription mutation on eBay using a valid preview_token
 * and idempotency_key.
 */
export async function onRequestPostApply(context) {
  const { request, env } = context;
  const correlationId = getCorrelationId(request);
  const startedMs = Date.now();
  return withAuth(async () => {
    const { userId } = await requireAuth(request, env);

    if (String(env?.EBAY_WEBHOOK_SUBSCRIPTIONS_ENABLED || '').trim().toLowerCase() === 'false') {
      logSubEvent('warn', {
        event: 'webhook_subscription_call',
        correlation_id: correlationId,
        outcome: 'error',
        action: 'apply',
        topic_key: null,
        duration_ms: Date.now() - startedMs
      });
      return err('Topic subscription changes are temporarily turned off.', 503, {
        code: 'WEBHOOK_SUBSCRIPTIONS_DISABLED'
      });
    }

    const scopes = await getStoredEbayScopes(env, userId);
    if (!hasCommerceNotificationSubscriptionScope(scopes)) {
      logSubEvent('info', {
        event: 'webhook_subscription_call',
        correlation_id: correlationId,
        outcome: 'ungranted',
        action: 'apply',
        topic_key: null,
        duration_ms: Date.now() - startedMs
      });
      return err(PERMISSION_REQUIRED_MSG, 403, { code: 'WEBHOOK_SCOPE_REQUIRED' });
    }

    let body = null;
    try {
      body = await request.json();
    } catch (_) {
      return err('Invalid JSON request body.', 400);
    }

    if (body?.confirmed !== true) {
      return err('Explicit confirmation is required before applying this change.', 400, {
        code: 'CONFIRMATION_REQUIRED'
      });
    }

    const idempotencyKey = typeof body?.idempotency_key === 'string' ? body.idempotency_key.trim() : '';
    if (!idempotencyKey || idempotencyKey.length > 128) {
      return err('A valid idempotency_key is required.', 400, {
        code: 'IDEMPOTENCY_KEY_REQUIRED'
      });
    }

    const tokenCheck = await verifySubscriptionPreviewToken(env, body?.preview_token, { userId });
    if (!tokenCheck.ok) {
      const statusCode = tokenCheck.code === 'PREVIEW_TOKEN_EXPIRED' ? 409 : (tokenCheck.code === 'SERVER_CONFIG_ERROR' ? 500 : 400);
      return err(tokenCheck.error, statusCode, { code: tokenCheck.code });
    }

    const { claims } = tokenCheck;
    const topicMeta = getAllowedTopicMeta(claims.topic_key);
    if (!topicMeta || topicMeta.required || !topicMeta.editable) {
      return err('Privacy notices are required by eBay and cannot be changed.', 400, {
        code: 'REQUIRED_TOPIC_IMMUTABLE'
      });
    }

    const cached = await readSubscriptionIdempotency(env, userId, idempotencyKey);
    if (cached) {
      logSubEvent('info', {
        event: 'webhook_subscription_call',
        correlation_id: correlationId,
        outcome: 'idempotent_replay',
        action: claims.action,
        topic_key: topicMeta.topic_key,
        duration_ms: Date.now() - startedMs
      });
      return ok({ ...cached, idempotent_replay: true });
    }

    let accessToken;
    try {
      accessToken = await resolveUserToken(context, env, userId);
    } catch (_) {
      return err('eBay account is not connected or needs reconnecting.', 401);
    }

    const doFetch = resolveFetch(context);
    const base = getEbayApiBase(env);
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      'Content-Type': 'application/json'
    };

    let url;
    let fetchBody;
    if (claims.action === 'create') {
      url = `${base}/commerce/notification/v1/subscription`;
      fetchBody = JSON.stringify({
        topicId: topicMeta.topic_key,
        destinationId: claims.destination_id,
        status: 'ENABLED',
        payload: {
          deliveryProtocol: 'HTTPS',
          format: 'JSON',
          schemaVersion: claims.schema_version || '1.0'
        }
      });
    } else if (claims.action === 'enable') {
      url = `${base}/commerce/notification/v1/subscription/${encodeURIComponent(claims.subscription_id)}/enable`;
      fetchBody = undefined;
    } else if (claims.action === 'disable') {
      url = `${base}/commerce/notification/v1/subscription/${encodeURIComponent(claims.subscription_id)}/disable`;
      fetchBody = undefined;
    } else {
      return err('Unsupported subscription action.', 400);
    }

    let ebayRes;
    try {
      ebayRes = await doFetch(url, {
        method: 'POST',
        headers,
        ...(fetchBody !== undefined ? { body: fetchBody } : {})
      });
    } catch (_) {
      logSubEvent('warn', {
        event: 'webhook_subscription_call',
        correlation_id: correlationId,
        outcome: 'error',
        action: claims.action,
        topic_key: topicMeta.topic_key,
        duration_ms: Date.now() - startedMs
      });
      return err('Request to eBay timed out. Please refresh and check the topic status before trying again.', 504);
    }

    if (!ebayRes.ok) {
      logSubEvent('warn', {
        event: 'webhook_subscription_call',
        correlation_id: correlationId,
        outcome: 'error',
        action: claims.action,
        topic_key: topicMeta.topic_key,
        ebay_http_status: ebayRes.status,
        duration_ms: Date.now() - startedMs
      });
      return err('eBay could not complete this update right now. Nothing was changed.', 502);
    }

    let createdId = claims.subscription_id || null;
    if (claims.action === 'create') {
      const location = ebayRes.headers?.get?.('location') || '';
      const fromLocation = location ? location.split('/').filter(Boolean).pop() : null;
      const json = await ebayRes.json().catch(() => null);
      createdId = json?.subscriptionId || fromLocation || createdId;
    }

    const nextStatus = claims.action === 'disable' ? 'DISABLED' : 'ENABLED';
    const resultPayload = {
      applied: true,
      action: claims.action,
      topic_key: topicMeta.topic_key,
      topic_label: topicMeta.label,
      subscription_id: createdId,
      status: nextStatus
    };

    await writeSubscriptionIdempotency(env, userId, idempotencyKey, resultPayload);

    await writeSyncAuditSafe(env, {
      operation_id: createOperationId('whks'),
      phase: 'single',
      user_id: userId,
      actor: resolveActor(request),
      operation: SYNC_OPERATIONS.WEBHOOK_SUBSCRIPTION_UPDATED,
      direction: 'outpost_to_ebay',
      route: '/api/webhooks/subscriptions/apply',
      changes: [{ field: topicMeta.topic_key, before: null, after: nextStatus }],
      result: 'applied',
      reversible: true,
      notes: `${claims.action} ${topicMeta.label} ($0.00)`
    });

    logSubEvent('info', {
      event: 'webhook_subscription_call',
      correlation_id: correlationId,
      outcome: 'applied',
      action: claims.action,
      topic_key: topicMeta.topic_key,
      ebay_http_status: ebayRes.status,
      duration_ms: Date.now() - startedMs
    });

    return ok(resultPayload);
  });
}
