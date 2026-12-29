/**
 * ebayInsightsGuard.js - Hard structural Production block and Sandbox-only proof helper
 * for eBay Marketplace Insights.
 *
 * Policy basis (2026-12-28): Production is NOT approved for Marketplace Insights.
 * Unapproved Production calls risk developer account suspension.
 *
 * Zero external dependencies. This module is the ONLY place permitted by
 * scripts/lint-outpost.mjs to reference Marketplace Insights URLs or scopes.
 */

export const EBAY_SANDBOX_API_ORIGIN = 'https://api.sandbox.ebay.com';
export const EBAY_SANDBOX_INSIGHTS_APP_TOKEN_KV_KEY = 'ebay_app_token:v1:sbx_insights';
export const EBAY_SANDBOX_INSIGHTS_USER_TOKEN_KV_PREFIX = 'ebay_sbx_insights_user_token:v1:';
export const EBAY_BUY_INSIGHTS_SCOPE = 'https://api.ebay.com/oauth/api_scope/buy.marketplace.insights';
export const EBAY_SELL_INSIGHTS_READONLY_SCOPE = 'https://api.ebay.com/oauth/api_scope/sell.marketplace.insights.readonly';

const DEFAULT_TIMEOUT_MS = 15000;

function createCorrelationId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `mi-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function cleanValue(val) {
  if (!val) return '';
  return String(val).trim().replace(/^['"]|['"]$/g, '').trim();
}

function logGuardEvent(event) {
  const payload = {
    component: 'ebayInsightsGuard',
    ts: new Date().toISOString(),
    ...event
  };
  if (event.outcome === 'blocked' || event.outcome === 'error') {
    console.warn(JSON.stringify(payload));
  } else {
    console.info(JSON.stringify(payload));
  }
}

/**
 * Positive allow-list gate for Sandbox-only Marketplace Insights.
 * Returns allowed: true ONLY when ALL four conditions hold:
 *   1. env.EBAY_ENV === 'sandbox' (strict exact lowercase match)
 *   2. env.EBAY_MARKETPLACE_INSIGHTS_SANDBOX_ENABLED === 'true' (off by default)
 *   3. Dedicated EBAY_SANDBOX_CLIENT_ID and EBAY_SANDBOX_CLIENT_SECRET are present
 *   4. EBAY_SANDBOX_CLIENT_ID contains '-SBX-' (case-insensitive)
 *
 * Credentials are never included in the returned object.
 */
export function evaluateSandboxInsightsGate(env = {}) {
  const ebayEnv = String(env?.EBAY_ENV || '').trim().toLowerCase();
  const flag = String(env?.EBAY_MARKETPLACE_INSIGHTS_SANDBOX_ENABLED || '').trim().toLowerCase();
  const sbxClientId = cleanValue(env?.EBAY_SANDBOX_CLIENT_ID);
  const sbxClientSecret = cleanValue(env?.EBAY_SANDBOX_CLIENT_SECRET);

  if (ebayEnv !== 'sandbox') {
    return { allowed: false, reason: 'prod_env_blocked', apiBase: null };
  }
  if (flag !== 'true') {
    return { allowed: false, reason: 'flag_off', apiBase: null };
  }
  if (!sbxClientId || !sbxClientSecret) {
    return { allowed: false, reason: 'missing_sandbox_creds', apiBase: null };
  }
  if (!/-SBX-/i.test(sbxClientId)) {
    return { allowed: false, reason: 'non_sandbox_client_id', apiBase: null };
  }

  return {
    allowed: true,
    reason: 'sandbox_enabled',
    apiBase: EBAY_SANDBOX_API_ORIGIN
  };
}

/**
 * Pre-fetch hostname assertion. Throws before any network call if target URL
 * is not HTTPS on api.sandbox.ebay.com.
 */
export function assertSandboxInsightsUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch (_) {
    throw Object.assign(new Error('Invalid Sandbox Insights URL.'), {
      code: 'INSIGHTS_NON_SANDBOX_HOST',
      statusCode: 403
    });
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'api.sandbox.ebay.com') {
    throw Object.assign(new Error('Marketplace Insights is restricted strictly to api.sandbox.ebay.com.'), {
      code: 'INSIGHTS_NON_SANDBOX_HOST',
      statusCode: 403
    });
  }
  return parsed.toString();
}

function buildTimeoutSignal(timeoutMs = DEFAULT_TIMEOUT_MS) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return { signal: AbortSignal.timeout(timeoutMs), cleanup: () => {} };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
  return { signal: controller.signal, cleanup: () => clearTimeout(timer) };
}

/**
 * Mints or reads a cached Sandbox-only client_credentials token for buy.marketplace.insights.
 * Uses isolated KV key ebay_app_token:v1:sbx_insights. Never touches outpost-db.
 */
export async function getSandboxInsightsAppToken(env = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const correlationId = createCorrelationId();
  const gate = evaluateSandboxInsightsGate(env);
  if (!gate.allowed) {
    logGuardEvent({ correlation_id: correlationId, action: 'token', outcome: 'blocked', reason: gate.reason });
    throw Object.assign(new Error('Sandbox Insights proof is disabled.'), {
      code: gate.reason.toUpperCase(),
      reason: gate.reason,
      correlationId,
      statusCode: 403
    });
  }

  const now = Date.now();
  if (env?.RATE_LIMIT_KV) {
    try {
      const cached = await env.RATE_LIMIT_KV.get(EBAY_SANDBOX_INSIGHTS_APP_TOKEN_KV_KEY, { type: 'json' });
      if (cached && cached.token && Number(cached.expires_at) > now + 60 * 1000) {
        return { token: cached.token, cached: true, kvKey: EBAY_SANDBOX_INSIGHTS_APP_TOKEN_KV_KEY, correlationId, subrequests: 0 };
      }
    } catch (_) {
      // fail-open on KV read errors
    }
  }

  const clientId = cleanValue(env?.EBAY_SANDBOX_CLIENT_ID);
  const clientSecret = cleanValue(env?.EBAY_SANDBOX_CLIENT_SECRET);
  const tokenUrl = assertSandboxInsightsUrl(`${EBAY_SANDBOX_API_ORIGIN}/identity/v1/oauth2/token`);
  const credentials = btoa(`${clientId}:${clientSecret}`);
  const { signal, cleanup } = buildTimeoutSignal(timeoutMs);

  let res;
  try {
    res = await fetch(tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Authorization': `Basic ${credentials}`
      },
      body: `grant_type=client_credentials&scope=${encodeURIComponent(EBAY_BUY_INSIGHTS_SCOPE)}`,
      signal
    });
  } finally {
    cleanup();
  }

  const rawText = await res.text().catch(() => '');
  let data = null;
  try { data = rawText ? JSON.parse(rawText) : {}; } catch (_) { data = null; }

  if (!res.ok || !data?.access_token) {
    logGuardEvent({
      correlation_id: correlationId,
      action: 'token',
      outcome: 'error',
      reason: data?.error || `http_${res.status}`,
      http_status: res.status
    });
    throw Object.assign(new Error(data?.error_description || 'Sandbox Insights token request failed.'), {
      code: data?.error || `HTTP_${res.status}`,
      statusCode: res.status || 502,
      correlationId,
      subrequests: 1
    });
  }

  const ttlSeconds = Math.min(6600, Math.max(300, Number(data.expires_in || 7200) - 600));
  const expiresAt = Date.now() + ttlSeconds * 1000;
  if (env?.RATE_LIMIT_KV) {
    try {
      await env.RATE_LIMIT_KV.put(
        EBAY_SANDBOX_INSIGHTS_APP_TOKEN_KV_KEY,
        JSON.stringify({ token: data.access_token, expires_at: expiresAt }),
        { expirationTtl: ttlSeconds }
      );
    } catch (_) {
      // fail-open on KV write errors
    }
  }

  logGuardEvent({ correlation_id: correlationId, action: 'token', outcome: 'ok', reason: 'sandbox_token_minted' });
  return { token: data.access_token, cached: false, kvKey: EBAY_SANDBOX_INSIGHTS_APP_TOKEN_KV_KEY, correlationId, subrequests: 1 };
}

/**
 * Guarded Sandbox-only probe for Marketplace Insights capability.
 * In Production or when the feature flag is off, performs ZERO outbound fetch calls
 * and returns deterministic blocked status with a correlation_id.
 */
export async function probeSandboxMarketplaceInsights(env = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const correlationId = createCorrelationId();
  const gate = evaluateSandboxInsightsGate(env);

  if (!gate.allowed) {
    const capability = gate.reason === 'prod_env_blocked' ? 'blocked_unapproved_prod' : 'disabled_by_flag';
    logGuardEvent({
      correlation_id: correlationId,
      action: 'probe',
      outcome: 'blocked',
      reason: gate.reason
    });
    return {
      capability,
      reason: gate.reason,
      correlation_id: correlationId,
      http_status: null,
      error_code: gate.reason === 'prod_env_blocked' ? 'PROD_INSIGHTS_BLOCKED' : 'SANDBOX_FLAG_OFF',
      error_message: gate.reason === 'prod_env_blocked'
        ? 'Marketplace Insights is blocked in Production (not approved).'
        : 'Sandbox Marketplace Insights proof is disabled.',
      subrequests: 0
    };
  }

  let subrequests = 0;
  try {
    const tok = await getSandboxInsightsAppToken(env, timeoutMs);
    subrequests += tok.subrequests;

    const probeUrl = assertSandboxInsightsUrl(
      `${EBAY_SANDBOX_API_ORIGIN}/buy/marketplace_insights/v1_beta/item_sales/search?q=baseball&limit=1`
    );
    subrequests += 1;
    const { signal, cleanup } = buildTimeoutSignal(timeoutMs);
    let miRes;
    try {
      miRes = await fetch(probeUrl, {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${tok.token}`,
          'Accept': 'application/json',
          'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US'
        },
        signal
      });
    } finally {
      cleanup();
    }

    const miText = await miRes.text().catch(() => '');
    let miData = null;
    try { miData = miText ? JSON.parse(miText) : {}; } catch (_) { miData = null; }

    if (!miRes.ok) {
      const firstErr = Array.isArray(miData?.errors) ? miData.errors[0] : null;
      logGuardEvent({
        correlation_id: correlationId,
        action: 'probe',
        outcome: 'error',
        reason: firstErr?.errorId != null ? String(firstErr.errorId) : `http_${miRes.status}`,
        http_status: miRes.status
      });
      return {
        capability: 'unavailable',
        reason: 'sandbox_upstream_error',
        correlation_id: correlationId,
        http_status: miRes.status,
        error_code: firstErr?.errorId != null ? String(firstErr.errorId) : `HTTP_${miRes.status}`,
        error_message: firstErr?.message || 'Sandbox Marketplace Insights request did not succeed.',
        subrequests
      };
    }

    logGuardEvent({ correlation_id: correlationId, action: 'probe', outcome: 'ok', reason: 'sandbox_available' });
    return {
      capability: 'available',
      reason: 'sandbox_enabled',
      correlation_id: correlationId,
      http_status: miRes.status,
      error_code: null,
      error_message: null,
      environment: 'sandbox',
      subrequests
    };
  } catch (e) {
    logGuardEvent({
      correlation_id: correlationId,
      action: 'probe',
      outcome: 'error',
      reason: e?.code || 'sandbox_probe_failed'
    });
    return {
      capability: 'unavailable',
      reason: 'sandbox_probe_failed',
      correlation_id: correlationId,
      http_status: e?.statusCode || 502,
      error_code: e?.code || 'SANDBOX_PROBE_ERROR',
      error_message: e?.message || 'Sandbox Marketplace Insights probe failed.',
      subrequests: Number(e?.subrequests || subrequests)
    };
  }
}

/**
 * Local/dev-only Sandbox item sales search helper.
 * Never writes to outpost-db (ebay_oauth_tokens, market_comps, or item_comp_snapshots).
 */
export async function searchSandboxMarketplaceInsights(env = {}, {
  query = 'baseball',
  limit = 5,
  timeoutMs = DEFAULT_TIMEOUT_MS
} = {}) {
  const correlationId = createCorrelationId();
  const gate = evaluateSandboxInsightsGate(env);
  if (!gate.allowed) {
    logGuardEvent({ correlation_id: correlationId, action: 'search', outcome: 'blocked', reason: gate.reason });
    return {
      ok: false,
      environment: 'blocked',
      outcome: 'blocked',
      reason: gate.reason,
      correlation_id: correlationId,
      items: [],
      subrequests: 0
    };
  }

  const cleanQuery = String(query || '').trim();
  const safeLimit = Math.min(20, Math.max(1, Number(limit) || 5));
  if (!cleanQuery) {
    return {
      ok: false,
      environment: 'sandbox',
      outcome: 'invalid_query',
      reason: 'empty_query',
      correlation_id: correlationId,
      items: [],
      subrequests: 0
    };
  }

  const tok = await getSandboxInsightsAppToken(env, timeoutMs);
  const params = new URLSearchParams({ q: cleanQuery, limit: String(safeLimit) });
  const targetUrl = assertSandboxInsightsUrl(
    `${EBAY_SANDBOX_API_ORIGIN}/buy/marketplace_insights/v1_beta/item_sales/search?${params.toString()}`
  );
  const { signal, cleanup } = buildTimeoutSignal(timeoutMs);
  let res;
  try {
    res = await fetch(targetUrl, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${tok.token}`,
        'Accept': 'application/json',
        'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US'
      },
      signal
    });
  } finally {
    cleanup();
  }

  const rawText = await res.text().catch(() => '');
  let data = null;
  try { data = rawText ? JSON.parse(rawText) : {}; } catch (_) { data = null; }

  const items = Array.isArray(data?.itemSales) ? data.itemSales : [];
  logGuardEvent({
    correlation_id: correlationId,
    action: 'search',
    outcome: res.ok ? 'ok' : 'error',
    reason: res.ok ? 'sandbox_search_ok' : `http_${res.status}`,
    result_count: items.length
  });

  return {
    ok: res.ok,
    environment: 'sandbox',
    outcome: res.ok ? 'ok' : 'error',
    http_status: res.status,
    correlation_id: correlationId,
    items,
    total: Number(data?.total || items.length || 0),
    subrequests: tok.subrequests + 1
  };
}
