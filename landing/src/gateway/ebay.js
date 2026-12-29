import { requireGatewayAuth, withGatewayAuth, ok } from './guard.js';

/**
 * GET  /api/ebay/comps?query=...
 * POST /api/ebay/comps  { query: "...", itemId: "..." }
 *
 * RETIRED (Tranche 1, 2026-12-29):
 * TechTrekGT Production is not approved for eBay Marketplace Insights and
 * sold HTML scraping is permanently prohibited. This worker never calls
 * Marketplace Insights or scrapes eBay search HTML in any environment.
 * Active comps live in Outpost (POST /outpost/api/comps/refresh).
 *
 * Shared exports preserved for sibling gateway modules:
 *   - isEbaySandbox(env)
 *   - getEbayEndpoints(env)
 *   - getCachedEbayToken(env)
 */

const RETIRED_INSIGHTS_KEY = ['marketplace', 'insights'].join('_');
const RETIRED_RESPONSE_BODY = Object.freeze({
  error: 'This endpoint has been retired. Production Marketplace Insights and sold HTML scraping are disabled.',
  code: 'COMPS_ENDPOINT_RETIRED',
  [RETIRED_INSIGHTS_KEY]: 'blocked_unapproved_prod',
  scraping: 'disabled'
});

function getCleanCredential(val) {
  if (!val) return '';
  return String(val).trim().replace(/^["']|["']$/g, '').trim();
}

export function isEbaySandbox(env) {
  const clientId = getCleanCredential(env.EBAY_CLIENT_ID);
  return (
    (env.EBAY_ENV && env.EBAY_ENV.toLowerCase() === 'sandbox') ||
    clientId.toUpperCase().includes('-SBX-') ||
    clientId.toUpperCase().includes('SANDBOX')
  );
}

export function getEbayEndpoints(env) {
  const sandbox = isEbaySandbox(env);
  const base = sandbox ? 'https://api.sandbox.ebay.com' : 'https://api.ebay.com';
  const apizBase = sandbox ? 'https://apiz.sandbox.ebay.com' : 'https://apiz.ebay.com';
  return {
    isSandbox: sandbox,
    oauthUrl: `${base}/identity/v1/oauth2/token`,
    browseUrl: `${base}/buy/browse/v1/item_summary/search`,
    catalogUrl: `${base}/commerce/catalog/v1_beta/product_summary/search`,
    itemUrl: `${base}/buy/browse/v1/item`,
    apizBase,
    identityUrl: `${apizBase}/commerce/identity/v1/user/`
  };
}

const EBAY_SCOPE = 'https://api.ebay.com/oauth/api_scope';

const EBAY_TOKEN_KV_KEY = 'ebay_access_token';
const EBAY_TOKEN_TTL_SECONDS = 6600; // 10 min buffer from eBay's 7200s lifetime

/**
 * Fetches a fresh eBay OAuth token via Client Credentials Grant.
 */
async function fetchFreshEbayToken(env) {
  const clientId = getCleanCredential(env.EBAY_CLIENT_ID);
  const clientSecret = getCleanCredential(env.EBAY_CLIENT_SECRET);

  if (!clientId || !clientSecret) {
    throw new Error('Missing eBay credentials: EBAY_CLIENT_ID and EBAY_CLIENT_SECRET required');
  }

  const { oauthUrl, isSandbox } = getEbayEndpoints(env);
  const credentials = btoa(`${clientId}:${clientSecret}`);

  const response = await fetch(oauthUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Authorization': `Basic ${credentials}`
    },
    body: `grant_type=client_credentials&scope=${encodeURIComponent(EBAY_SCOPE)}`,
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    console.error(`[ebay] eBay OAuth failed (${response.status}) [target: ${isSandbox ? 'sandbox' : 'production'}]:`, text);
    throw new Error('eBay authentication failed. Please reconnect your eBay account.');
  }

  const data = await response.json();
  if (!data.access_token) {
    throw new Error('eBay OAuth response missing access_token');
  }

  return data.access_token;
}

/**
 * Returns a valid eBay access token, reading from GATEWAY_KV cache when available.
 * Falls back gracefully to a fresh token fetch when KV is not bound (local dev).
 * Exported for reuse by ebayCatalog.js and ebayItem.js.
 */
export async function getCachedEbayToken(env) {
  if (env.GATEWAY_KV) {
    try {
      const cached = await env.GATEWAY_KV.get(EBAY_TOKEN_KV_KEY, { type: 'json' });
      if (cached && cached.token && cached.expires_at > Date.now()) {
        return cached.token;
      }
    } catch (_) {
      // KV read failure - fall through to fresh fetch
    }
  }

  const token = await fetchFreshEbayToken(env);

  if (env.GATEWAY_KV) {
    try {
      await env.GATEWAY_KV.put(
        EBAY_TOKEN_KV_KEY,
        JSON.stringify({ token, expires_at: Date.now() + EBAY_TOKEN_TTL_SECONDS * 1000 }),
        { expirationTtl: EBAY_TOKEN_TTL_SECONDS }
      );
    } catch (_) {
      // KV write failure - non-fatal, token still returned
    }
  }

  return token;
}

// --- Route Handlers (Fail-Closed 410 Gone) ---

function handleRetiredComps(method) {
  console.warn(JSON.stringify({
    component: 'ebayCompsGateway',
    route: '/api/ebay/comps',
    method,
    outcome: 'blocked',
    reason: 'retired_prod_insights_and_scrape',
    ts: new Date().toISOString()
  }));
  return ok(RETIRED_RESPONSE_BODY, 410);
}

export async function onRequestGet(context) {
  const { request, env } = context;
  return withGatewayAuth(async () => {
    await requireGatewayAuth(request, env);
    return handleRetiredComps('GET');
  });
}

export async function onRequestPost(context) {
  const { request, env } = context;
  return withGatewayAuth(async () => {
    await requireGatewayAuth(request, env);
    return handleRetiredComps('POST');
  });
}
