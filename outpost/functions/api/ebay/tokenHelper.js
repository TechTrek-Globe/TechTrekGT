/**
 * tokenHelper.js - eBay user-level OAuth token retrieval for the Outpost Worker.
 *
 * Mirrors the getEbayUserToken function from landing/src/gateway/ebayOAuth.js,
 * operating against the Outpost's own D1 bindings.
 *
 * Eliminates the server-to-server gateway fetch pattern that caused the
 * "Endpoint not found" loopback bug in find-listings.js.
 *
 * Required env bindings: DB, TOKEN_ENCRYPTION_KEY, EBAY_CLIENT_ID, EBAY_CLIENT_SECRET
 * Optional: EBAY_ENV (set to 'sandbox' to use sandbox API URLs)
 *
 * FAIL-CLOSED: TOKEN_ENCRYPTION_KEY must be bound. JWT_SECRET is NEVER substituted.
 */

import { daysBetween, markItemSold } from '../../utils/auction.js';
import {
  DEFAULT_PLATFORM_FEE_PCT,
  DEFAULT_PLATFORM_FLAT_FEE,
  DEFAULT_TARGET_MARGIN_PCT
} from '../../utils/constants.js';
import {
  calculateEbayCategoryFees as resolveEbayCategoryFees,
  getActiveFeeSchedule
} from '../../utils/ebayFeeSchedule.js';

// --- Token Crypto (AES-GCM, re-exported from canonical outpost/functions/utils/tokenCrypto.js) ---
import {
  OLD_SALT,
  NEW_SALT,
  PBKDF2_ITERATIONS_V1,
  PBKDF2_ITERATIONS_V2,
  PBKDF2_ITERATIONS,
  PBKDF2_WORKERD_CEILING,
  deriveKey,
  decryptToken,
  encryptToken
} from '../../utils/tokenCrypto.js';

export {
  OLD_SALT,
  NEW_SALT,
  PBKDF2_ITERATIONS_V1,
  PBKDF2_ITERATIONS_V2,
  PBKDF2_ITERATIONS,
  PBKDF2_WORKERD_CEILING,
  deriveKey,
  decryptToken,
  encryptToken
};

export const DEFAULT_EXTERNAL_TIMEOUT_MS = 15000;

/**
 * Fetch wrapper that enforces a strict timeout on external requests.
 * Uses AbortSignal.timeout() when available, with fallback to AbortController.
 *
 * @param {string} url
 * @param {RequestInit} [options={}]
 * @param {number} [timeoutMs=DEFAULT_EXTERNAL_TIMEOUT_MS]
 * @returns {Promise<Response>}
 */
export async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS) {
  let timerId;
  let signal = options.signal;

  if (!signal) {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      signal = AbortSignal.timeout(timeoutMs);
    } else {
      const controller = new AbortController();
      timerId = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
      signal = controller.signal;
    }
  }

  try {
    const res = await fetch(url, { ...options, signal });
    return res;
  } catch (err) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError' || /timeout|aborted/i.test(err.message)) {
      let host = 'external service';
      try { host = new URL(url).hostname; } catch (_) {}
      const timeoutErr = new Error(`External request to ${host} timed out after ${timeoutMs}ms`);
      timeoutErr.name = 'TimeoutError';
      timeoutErr.isTimeout = true;
      timeoutErr.statusCode = 504;
      throw timeoutErr;
    }
    throw err;
  } finally {
    if (timerId) clearTimeout(timerId);
  }
}

// --- URL Normalization ---

export function normalizeHttps(url) {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  if (/^http:\/\//i.test(trimmed)) return trimmed.replace(/^http:\/\//i, 'https://');
  return trimmed;
}

// --- XML Extraction Helper (eBay Trading API) ---

/**
 * Shared XML tag extractor for eBay Trading API responses.
 * Extracts the inner text of <tag>...</tag> and unwraps CDATA if present.
 *
 * @param {string} xml - XML string or isolated XML block
 * @param {string} tag - Tag name to extract
 * @returns {string|null}
 */
export function extractXmlTag(xml, tag) {
  if (!xml || typeof xml !== 'string' || !tag) return null;
  const m = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`));
  if (!m) return null;
  const val = m[1].trim();
  const cdata = val.match(/<!\[CDATA\[([\s\S]*?)\]\]>/);
  return cdata ? cdata[1].trim() : val;
}

// --- eBay endpoint resolution ---

function getCleanCredential(val) {
  if (!val) return '';
  return String(val).trim().replace(/^['"]|['"]$/g, '').trim();
}

export function isEbaySandbox(env) {
  const clientId = getCleanCredential(env.EBAY_CLIENT_ID);
  return (
    (env.EBAY_ENV && env.EBAY_ENV.toLowerCase() === 'sandbox') ||
    clientId.toUpperCase().includes('-SBX-') ||
    clientId.toUpperCase().includes('SANDBOX')
  );
}

function getEbayOAuthUrl(env) {
  const base = isEbaySandbox(env)
    ? 'https://api.sandbox.ebay.com'
    : 'https://api.ebay.com';
  return `${base}/identity/v1/oauth2/token`;
}

export function getEbayApiBase(env) {
  return isEbaySandbox(env)
    ? 'https://api.sandbox.ebay.com'
    : 'https://api.ebay.com';
}

const EBAY_PUBLIC_SCOPE = 'https://api.ebay.com/oauth/api_scope';
const appTokenMemCache = new Map();

/**
 * Retrieves an eBay Application (Client Credentials) OAuth token with api_scope.
 * Caches in RATE_LIMIT_KV (`ebay_app_token:v1:<env>`) inside fail-open try/catch blocks
 * and falls back to an isolate-local Map when KV is unbound.
 *
 * @param {object} env
 * @returns {Promise<string>}
 */
export async function getEbayApplicationToken(env) {
  const clientId = getCleanCredential(env?.EBAY_CLIENT_ID);
  const clientSecret = getCleanCredential(env?.EBAY_CLIENT_SECRET);

  if (!clientId || !clientSecret) {
    throw Object.assign(
      new Error('EBAY_CLIENT_ID and EBAY_CLIENT_SECRET are required for eBay Application OAuth.'),
      { statusCode: 503 }
    );
  }

  const sandbox = isEbaySandbox(env);
  const envTag = sandbox ? 'sbx' : 'prod';
  const memKey = `${envTag}:${clientId.slice(-8)}`;
  const now = Date.now();

  const memCached = appTokenMemCache.get(memKey);
  if (memCached && memCached.token && memCached.expiresAt > now + 60 * 1000) {
    return memCached.token;
  }

  const kvKey = `ebay_app_token:v1:${envTag}`;
  if (env?.RATE_LIMIT_KV) {
    try {
      const kvCached = await env.RATE_LIMIT_KV.get(kvKey, { type: 'json' });
      if (kvCached && kvCached.token && Number(kvCached.expires_at) > now + 60 * 1000) {
        appTokenMemCache.set(memKey, { token: kvCached.token, expiresAt: Number(kvCached.expires_at) });
        return kvCached.token;
      }
    } catch (_) {
      // Fail-open on KV read errors
    }
  }

  const credentials = btoa(`${clientId}:${clientSecret}`);
  const res = await fetchWithTimeout(getEbayOAuthUrl(env), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Authorization': `Basic ${credentials}`
    },
    body: `grant_type=client_credentials&scope=${encodeURIComponent(EBAY_PUBLIC_SCOPE)}`
  }, 15000);

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    console.error(`[tokenHelper] eBay client_credentials failed (${res.status}):`, text.slice(0, 200));
    throw Object.assign(
      new Error(res.status === 429
        ? 'eBay OAuth rate limit exceeded. Please try again shortly.'
        : 'Failed to authenticate eBay application credentials.'),
      { statusCode: res.status === 429 ? 429 : 502 }
    );
  }

  const data = await res.json().catch(() => ({}));
  if (!data?.access_token) {
    throw Object.assign(new Error('eBay OAuth response missing access_token.'), { statusCode: 502 });
  }

  const ttlSeconds = Math.min(6600, Math.max(300, Number(data.expires_in || 7200) - 600));
  const expiresAt = Date.now() + ttlSeconds * 1000;
  appTokenMemCache.set(memKey, { token: data.access_token, expiresAt });

  if (env?.RATE_LIMIT_KV) {
    try {
      await env.RATE_LIMIT_KV.put(
        kvKey,
        JSON.stringify({ token: data.access_token, expires_at: expiresAt }),
        { expirationTtl: ttlSeconds }
      );
    } catch (_) {
      // Fail-open on KV write errors
    }
  }

  return data.access_token;
}

/**
 * Resolves a token suitable for public eBay APIs (Browse / Commerce Taxonomy).
 * Prefers Application (Client Credentials) token so Taxonomy & public Browse work even
 * before a seller connects personal eBay OAuth, falling back to User token when needed.
 *
 * @param {object} env
 * @param {string|null} [userId=null]
 * @returns {Promise<{ token: string, tokenType: 'application'|'user' }>}
 */
export async function resolveEbayPublicReadToken(env, userId = null) {
  let appErr = null;
  try {
    const token = await getEbayApplicationToken(env);
    return { token, tokenType: 'application' };
  } catch (e) {
    appErr = e;
    if (e?.statusCode === 429) throw e;
  }

  if (userId && env?.DB) {
    try {
      const userToken = await getEbayUserToken(env, userId);
      return { token: userToken, tokenType: 'user' };
    } catch (_) {}
  }

  throw appErr || Object.assign(new Error('eBay credentials unavailable.'), { statusCode: 503 });
}

// --- Token retrieval with auto-refresh ---

/**
 * Retrieves a valid user-level eBay access token for the given userId.
 * Auto-refreshes the access token if within 5 minutes of expiry.
 * Throws if:
 *   - No eBay token row exists for this user (not connected)
 *   - The refresh token has expired (user must reconnect)
 *   - Token refresh fails (eBay API error)
 *
 * @param {object} env - Worker env bindings (DB, JWT_SECRET, EBAY_CLIENT_ID, EBAY_CLIENT_SECRET)
 * @param {string} userId - Authenticated user's ID
 * @returns {Promise<string>} Plain-text eBay access token
 */
export async function getEbayUserToken(env, userId) {
  if (!env.DB) throw new Error('DB binding not available');

  if (!env.TOKEN_ENCRYPTION_KEY) {
    console.error('[tokenHelper] FATAL: TOKEN_ENCRYPTION_KEY is not bound. eBay integration unavailable.');
    throw Object.assign(
      new Error('eBay integration is temporarily unavailable due to a server configuration issue. Please contact support.'),
      { statusCode: 503 }
    );
  }
  const encKey = env.TOKEN_ENCRYPTION_KEY;

  console.log('[tokenHelper] TOKEN_ENCRYPTION_KEY binding present: yes');

  const row = await env.DB.prepare(
    'SELECT * FROM ebay_oauth_tokens WHERE user_id = ?'
  ).bind(userId).first();

  if (!row) {
    throw new Error('eBay account not connected. Go to Settings > eBay Integration to connect.');
  }

  const now = Date.now();
  const accessExp = new Date(row.access_token_exp).getTime();
  const refreshExp = new Date(row.refresh_token_exp).getTime();

  if (refreshExp < now) {
    if (env.DB) {
      await env.DB.prepare('DELETE FROM ebay_oauth_tokens WHERE user_id = ?').bind(userId).run();
    }
    throw new Error('eBay refresh token has expired. Please reconnect your eBay account in Settings.');
  }

  // Helper: decrypt and re-encrypt legacy tokens in-place to drain the v1 path
  async function decryptAndMigrate(encrypted, column) {
    const { plaintext, wasLegacy } = await decryptToken(encrypted, encKey);
    if (wasLegacy && plaintext) {
      try {
        const reencrypted = await encryptToken(plaintext, encKey);
        const stmt = column === 'access_token'
          ? env.DB.prepare('UPDATE ebay_oauth_tokens SET access_token = ? WHERE user_id = ?')
          : env.DB.prepare('UPDATE ebay_oauth_tokens SET refresh_token = ? WHERE user_id = ?');
        await stmt.bind(reencrypted, userId).run();
        console.log(`[tokenHelper] Migrated legacy ${column} to v2 envelope for user ${userId}`);
      } catch (migrateErr) {
        console.error(`[tokenHelper] Failed to persist migrated ${column}:`, migrateErr);
        // Non-fatal: continue with the decrypted plaintext
      }
    }
    return plaintext;
  }

  // Access token still valid (>5 min remaining) - return it directly
  if (accessExp > now + 5 * 60 * 1000) {
    return decryptAndMigrate(row.access_token, 'access_token');
  }

  // Access token expired or near-expiry - refresh it
  if (!env.EBAY_CLIENT_ID || !env.EBAY_CLIENT_SECRET) {
    throw new Error('EBAY_CLIENT_ID / EBAY_CLIENT_SECRET not configured on this worker. Cannot refresh token.');
  }

  const refreshToken = await decryptAndMigrate(row.refresh_token, 'refresh_token');
  const clientId = String(env.EBAY_CLIENT_ID).trim().replace(/^['"]|['"]$/g, '');
  const clientSecret = String(env.EBAY_CLIENT_SECRET).trim().replace(/^['"]|['"]$/g, '');
  const credentials = btoa(`${clientId}:${clientSecret}`);
  const oauthUrl = getEbayOAuthUrl(env);

  let res;
  try {
    res = await fetchWithTimeout(oauthUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Authorization': `Basic ${credentials}`
      },
      body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(refreshToken)}`
    }, 15000);
  } catch (fetchErr) {
    if (fetchErr.isTimeout || fetchErr.name === 'TimeoutError') {
      console.error('[tokenHelper] eBay token refresh timed out:', fetchErr);
      const err = new Error('eBay token refresh timed out. Please try again.');
      err.isTimeout = true;
      err.statusCode = 504;
      throw err;
    }
    throw fetchErr;
  }

  if (!res.ok) {
    // If refresh fails but access token is still within validity window, return existing
    if (accessExp > now) {
      const { plaintext } = await decryptToken(row.access_token, encKey);
      if (plaintext) return plaintext;
    }
    const text = await res.text().catch(() => '');
    console.error(`[tokenHelper] eBay token refresh failed (${res.status}):`, text);
    if ((res.status === 400 || res.status === 401) && env.DB) {
      await env.DB.prepare('DELETE FROM ebay_oauth_tokens WHERE user_id = ?').bind(userId).run();
    }
    const err = new Error(
      res.status === 429
        ? 'eBay API rate limit exceeded during token refresh. Please try again later.'
        : 'eBay token refresh failed. Please reconnect your eBay account.'
    );
    err.statusCode = res.status === 429 ? 429 : 401;
    throw err;
  }

  const data = await res.json();
  const newAccessToken = data.access_token;
  const newExpMs = Date.now() + (data.expires_in || 7200) * 1000;
  const newExpIso = new Date(newExpMs).toISOString();

  const encAccess = await encryptToken(newAccessToken, encKey);

  await env.DB.prepare(`
    UPDATE ebay_oauth_tokens SET
      access_token = ?,
      access_token_exp = ?,
      last_refreshed_at = datetime('now')
    WHERE user_id = ?
  `).bind(encAccess, newExpIso, userId).run();

  return newAccessToken;
}

// --- Phase 2A: eBay Sell Inventory read helpers and temporary Trading read fallback flag ---

const INVENTORY_LISTING_PAGE_LIMIT = 100;
const INVENTORY_LISTING_MAX_PAGES = 5;
const INVENTORY_LISTING_MAX_ITEMS = 400;
const INVENTORY_OFFER_LOOKUP_CONCURRENCY = 4;
const INVENTORY_SUBREQUEST_BUDGET = 220;

/**
 * Temporary Phase 2A flag. Legacy Trading API reads (GetMyeBaySelling and GetItem) stay
 * available as a fallback for listings that are not migrated to Sell Inventory offers yet.
 * Enabled by default; only an explicit 'false' value disables the fallback.
 *
 * @param {object} env
 * @returns {boolean}
 */
export function isEbayTradingReadFallbackEnabled(env) {
  const raw = env?.EBAY_TRADING_READ_FALLBACK;
  if (raw === undefined || raw === null || raw === '') return true;
  if (typeof raw === 'boolean') return raw;
  return String(raw).trim().toLowerCase() !== 'false';
}

/**
 * GET a JSON eBay REST resource with the bearer header and a bounded timeout.
 * Rate limit (429) and unavailable (503) responses throw so callers can back off;
 * other non-2xx responses return { ok: false } for graceful degradation.
 */
async function ebayRestGetJson(url, accessToken, timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS) {
  const res = await fetchWithTimeout(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      'Content-Type': 'application/json'
    }
  }, timeoutMs);

  if (res.status === 429 || res.status === 503) {
    throw buildEbayRestError(res.status, null, `eBay API rate limited or unavailable (${res.status})`);
  }
  if (!res.ok) {
    return { ok: false, status: res.status, data: null };
  }

  const data = await res.json().catch(() => ({}));
  return { ok: true, status: res.status, data };
}

/**
 * Sell Inventory API getOffers. The eBay contract requires the sku query parameter:
 * listing_id filtering and unparameterized global listing are not supported.
 */
export async function getInventoryOffersBySku(env, accessToken, sku, timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS) {
  const cleanSku = String(sku || '').trim();
  if (!cleanSku) return [];
  const url = `${getEbayApiBase(env)}/sell/inventory/v1/offer?sku=${encodeURIComponent(cleanSku)}&limit=10&offset=0`;
  const result = await ebayRestGetJson(url, accessToken, timeoutMs);
  if (!result.ok) return [];
  return Array.isArray(result.data?.offers) ? result.data.offers : [];
}

/** Sell Inventory API getInventoryItem by SKU. */
export async function getInventoryItemBySku(env, accessToken, sku, timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS) {
  const cleanSku = String(sku || '').trim();
  if (!cleanSku) return null;
  const url = `${getEbayApiBase(env)}/sell/inventory/v1/inventory_item/${encodeURIComponent(cleanSku)}`;
  const result = await ebayRestGetJson(url, accessToken, timeoutMs);
  return result.ok ? result.data : null;
}

/**
 * Resolves the local SKU for an eBay listing id from D1 (auction_items first, then the
 * ebay_active_listings cache). Fail-open: returns null when no local SKU is known.
 */
async function resolveLocalSkuForListing(env, listingId) {
  const cleanId = String(listingId || '').trim();
  if (!cleanId || !env?.DB) return null;

  try {
    const itemRow = await env.DB.prepare(
      `SELECT sku FROM auction_items WHERE ebay_listing_id = ? AND sku IS NOT NULL AND sku != '' LIMIT 1`
    ).bind(cleanId).first();
    if (itemRow?.sku) return String(itemRow.sku).trim();
  } catch (_) {}

  try {
    const cacheRow = await env.DB.prepare(
      `SELECT sku FROM ebay_active_listings WHERE ebay_listing_id = ? AND sku IS NOT NULL AND sku != '' LIMIT 1`
    ).bind(cleanId).first();
    if (cacheRow?.sku) return String(cacheRow.sku).trim();
  } catch (_) {}

  return null;
}


// --- Sell Inventory API write helpers (eBay Phase 2C) ---

export const EBAY_INVENTORY_LOCATION_KEY = 'outpost-default';
export const EBAY_BULK_MIGRATE_MAX_IDS = 5;
const EBAY_INVENTORY_REQUEST_ATTEMPTS = 3;
const EBAY_INVENTORY_LOCATION_DEFAULTS = {
  name: 'Outpost Default Location',
  addressLine1: 'Decatur, GA 30033',
  city: 'Decatur',
  stateOrProvince: 'GA',
  postalCode: '30033',
  country: 'US'
};

/**
 * Sends a JSON request to a Sell Inventory endpoint through fetchWithTimeout with 429/503 backoff.
 * Non-2xx responses throw buildEbayRestError with statusCode and ebayErrors attached.
 */
async function ebayRestSendJson(accessToken, method, url, body = null, timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS, maxAttempts = EBAY_INVENTORY_REQUEST_ATTEMPTS) {
  let lastError = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const res = await fetchWithTimeout(url, {
      method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'Content-Language': 'en-US'
      },
      body: body === null || body === undefined ? undefined : JSON.stringify(body)
    }, timeoutMs);

    if (res.status === 429 || res.status === 503) {
      const payload = await res.json().catch(() => null);
      lastError = buildEbayRestError(res.status, payload, `eBay API rate limited or unavailable (${res.status})`);
      if (attempt === maxAttempts - 1) throw lastError;
      const retryAfterMs = parseRetryAfterMs(res);
      await sleepMs(retryAfterMs != null ? retryAfterMs : Math.min(300 * (2 ** attempt), 2400));
      continue;
    }

    const rawText = await res.text().catch(() => '');
    let payload = null;
    if (rawText) {
      try { payload = JSON.parse(rawText); } catch (_) { payload = null; }
    }
    if (!res.ok) {
      const restError = buildEbayRestError(res.status, payload, `eBay ${method} request failed (${res.status})`);
      if (!payload && rawText) {
        const snippet = String(rawText).trim().slice(0, 300);
        restError.rawBodySnippet = snippet;
        if (snippet && restError.message === `eBay ${method} request failed (${res.status})`) {
          restError.message = `${restError.message}: ${snippet}`;
        }
      }
      throw restError;
    }
    return payload || {};
  }
  throw lastError || new Error('eBay API request failed');
}

/**
 * Ensures the deterministic Sell Inventory merchant location exists and is enabled.
 * Uses the existing Decatur, GA 30033 seller defaults from createEbayListing.
 */
export async function ensureInventoryLocation(env, accessToken, key = EBAY_INVENTORY_LOCATION_KEY, timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS) {
  const cleanKey = String(key || '').trim() || EBAY_INVENTORY_LOCATION_KEY;
  const base = `${getEbayApiBase(env)}/sell/inventory/v1/location/${encodeURIComponent(cleanKey)}`;
  const existing = await ebayRestGetJson(base, accessToken, timeoutMs);
  if (existing.ok) {
    return { success: true, key: cleanKey, created: false, enabled: true };
  }
  if (existing.status !== 404) {
    return { success: false, key: cleanKey, created: false, enabled: false, status: existing.status };
  }

  await ebayRestSendJson(accessToken, 'POST', base, {
    locationTypes: ['WAREHOUSE'],
    name: EBAY_INVENTORY_LOCATION_DEFAULTS.name,
    merchantLocationStatus: 'ENABLED',
    address: {
      addressLine1: EBAY_INVENTORY_LOCATION_DEFAULTS.addressLine1,
      city: EBAY_INVENTORY_LOCATION_DEFAULTS.city,
      stateOrProvince: EBAY_INVENTORY_LOCATION_DEFAULTS.stateOrProvince,
      postalCode: EBAY_INVENTORY_LOCATION_DEFAULTS.postalCode,
      country: EBAY_INVENTORY_LOCATION_DEFAULTS.country
    }
  }, timeoutMs);
  await ebayRestSendJson(accessToken, 'POST', `${base}/enable`, {}, timeoutMs);
  return { success: true, key: cleanKey, created: true, enabled: true };
}

/** PUT /sell/inventory/v1/inventory_item/{sku}: create or replace an inventory item. */
export async function createOrReplaceInventoryItem(env, accessToken, sku, payload = {}, timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS) {
  const cleanSku = String(sku || '').trim();
  if (!cleanSku) throw new Error('Inventory API SKU is required');
  const url = `${getEbayApiBase(env)}/sell/inventory/v1/inventory_item/${encodeURIComponent(cleanSku)}`;
  return ebayRestSendJson(accessToken, 'PUT', url, payload || {}, timeoutMs);
}

/** POST /sell/inventory/v1/offer: creates an unpublished offer and returns { offerId }. */
export async function createOffer(env, accessToken, payload = {}, timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS) {
  const url = `${getEbayApiBase(env)}/sell/inventory/v1/offer`;
  return ebayRestSendJson(accessToken, 'POST', url, payload || {}, timeoutMs);
}

/** PUT /sell/inventory/v1/offer/{offerId}: updates the specified offer fields. */
export async function updateOffer(env, accessToken, offerId, payload = {}, timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS) {
  const cleanOfferId = String(offerId || '').trim();
  if (!cleanOfferId) throw new Error('eBay offer ID is required');
  const url = `${getEbayApiBase(env)}/sell/inventory/v1/offer/${encodeURIComponent(cleanOfferId)}`;
  return ebayRestSendJson(accessToken, 'PUT', url, payload || {}, timeoutMs);
}

/** POST /sell/inventory/v1/offer/{offerId}/publish: publishes an offer and returns { listingId }. */
export async function publishOffer(env, accessToken, offerId, timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS) {
  const cleanOfferId = String(offerId || '').trim();
  if (!cleanOfferId) throw new Error('eBay offer ID is required');
  const url = `${getEbayApiBase(env)}/sell/inventory/v1/offer/${encodeURIComponent(cleanOfferId)}/publish`;
  return ebayRestSendJson(accessToken, 'POST', url, {}, timeoutMs);
}

/** Normalizes one eBay error object while preserving the diagnostic fields. */
function normalizeEbayError(errorItem) {
  if (!errorItem || typeof errorItem !== 'object') {
    return { errorId: null, domain: null, subdomain: null, category: null, message: String(errorItem ?? ''), longMessage: null, parameters: [] };
  }
  return {
    errorId: errorItem.errorId ?? errorItem.code ?? null,
    domain: errorItem.domain ?? null,
    subdomain: errorItem.subdomain ?? null,
    category: errorItem.category ?? null,
    message: errorItem.message ?? null,
    longMessage: errorItem.longMessage ?? null,
    parameters: Array.isArray(errorItem.parameters) ? errorItem.parameters : []
  };
}

function normalizeEbayErrors(list) {
  return (Array.isArray(list) ? list : []).map(normalizeEbayError);
}

function mergeEbayErrors(primary, secondary) {
  const merged = [];
  const seen = new Set();
  for (const errorItem of [...primary, ...secondary]) {
    const key = `${errorItem.errorId ?? ''}|${errorItem.message ?? ''}|${errorItem.longMessage ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(errorItem);
  }
  return merged;
}

/** Structured server-side diagnostics for failed bulk_migrate_listing entries (no tokens or headers). */
function logBulkMigrateFailure(listingId, statusCode, errors) {
  const list = Array.isArray(errors) ? errors : [];
  if (list.length === 0) {
    console.error(`[tokenHelper] bulk_migrate_listing failed listingId=${listingId} statusCode=${statusCode ?? 'unknown'} errorId=unknown message=unknown parameters=[]`);
    return;
  }
  for (const errorItem of list) {
    let parameters = '[]';
    try { parameters = JSON.stringify(errorItem?.parameters || []); } catch (_) { parameters = '[]'; }
    const message = String(errorItem?.longMessage || errorItem?.message || 'unknown').replace(/\s+/g, ' ').slice(0, 300);
    console.error(`[tokenHelper] bulk_migrate_listing failed listingId=${listingId} statusCode=${statusCode ?? 'unknown'} errorId=${errorItem?.errorId ?? 'unknown'} message=${message} parameters=${parameters}`);
  }
}

/**
 * Normalizes one eBay bulk_migrate_listing per-listing result while preserving the raw
 * statusCode, inventoryItems, and normalized errors (per-entry and top-level) so callers
 * can diagnose 400/409/422 failures and recover existing offers individually.
 */
function normalizeBulkMigrateEntry(listingId, entry, topLevelErrors = [], rawBodySnippet = null) {
  const entryErrors = normalizeEbayErrors(entry?.errors);
  const topErrors = normalizeEbayErrors(topLevelErrors);
  const errors = mergeEbayErrors(entryErrors, topErrors);
  const inventoryItems = Array.isArray(entry?.inventoryItems) ? entry.inventoryItems : [];
  const rawCode = entry?.statusCode;
  const statusCode = rawCode !== null && rawCode !== undefined && rawCode !== '' && Number.isFinite(Number(rawCode))
    ? Number(rawCode)
    : null;
  let status = String(entry?.status || '').trim().toUpperCase();
  if (!status) {
    if (statusCode === 200 || statusCode === 201) status = 'SUCCESS';
    else if (statusCode === 409) status = 'CONFLICT';
    else status = 'FAILURE';
  }
  const firstError = errors[0] || null;
  const firstItem = inventoryItems[0] || null;
  const itemSku = typeof firstItem === 'string'
    ? firstItem
    : (firstItem?.sku || firstItem?.inventoryItem?.sku || null);
  return {
    listingId,
    status,
    statusCode,
    message: entry?.message || firstError?.longMessage || firstError?.message || null,
    sku: entry?.sku ? String(entry.sku).trim() : (itemSku ? String(itemSku).trim() : null),
    offerId: entry?.offerId ? String(entry.offerId).trim() : null,
    inventoryItems,
    errors,
    topLevelErrors: topErrors,
    rawBodySnippet: rawBodySnippet || entry?.rawBodySnippet || null
  };
}

/**
 * POST /sell/inventory/v1/bulk_migrate_listing in chunks of at most 5 listing IDs.
 * Returns one normalized entry per listing ID:
 * { listingId, status, statusCode, message, sku, offerId, inventoryItems, errors, topLevelErrors, rawBodySnippet }.
 * Every non-2xx response body (400, 409, 422, 5xx) as well as 207 is parsed per listing instead of
 * falling back to a bare status string; per-entry responses[].errors and top-level errors[] are
 * both preserved. Failed chunk requests synthesize FAILURE entries with the parsed errors so
 * callers can diagnose them and log partial runs.
 */
export async function bulkMigrateListings(env, accessToken, listingIds = [], timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS) {
  const cleanIds = Array.from(new Set(
    (Array.isArray(listingIds) ? listingIds : []).map(id => String(id || '').trim()).filter(Boolean)
  ));
  if (cleanIds.length === 0) return [];
  const url = `${getEbayApiBase(env)}/sell/inventory/v1/bulk_migrate_listing`;
  const results = [];

  for (let i = 0; i < cleanIds.length; i += EBAY_BULK_MIGRATE_MAX_IDS) {
    const chunk = cleanIds.slice(i, i + EBAY_BULK_MIGRATE_MAX_IDS);
    let payload = null;
    let requestError = null;
    try {
      payload = await ebayRestSendJson(accessToken, 'POST', url, {
        requests: chunk.map(listingId => ({ listingId }))
      }, timeoutMs);
    } catch (e) {
      requestError = e;
      payload = e?.payload || null;
    }

    const statusFromError = requestError && Number.isFinite(Number(requestError.statusCode))
      ? Number(requestError.statusCode)
      : null;
    const responses = Array.isArray(payload?.responses) ? payload.responses : [];
    const topLevelErrors = Array.isArray(payload?.errors)
      ? payload.errors
      : (Array.isArray(requestError?.ebayErrors) ? requestError.ebayErrors : []);
    const rawBodySnippet = requestError?.rawBodySnippet || null;

    for (const listingId of chunk) {
      const entry = responses.find(r => String(r?.listingId || '').trim() === listingId) || null;
      let normalized = null;
      if (entry) {
        normalized = normalizeBulkMigrateEntry(listingId, entry, topLevelErrors, rawBodySnippet);
      } else if (requestError) {
        normalized = normalizeBulkMigrateEntry(listingId, {
          listingId,
          statusCode: statusFromError,
          errors: []
        }, topLevelErrors, rawBodySnippet);
        if (!normalized.message) normalized.message = requestError.message || null;
        if (rawBodySnippet) normalized.rawBodySnippet = rawBodySnippet;
      } else {
        normalized = {
          listingId,
          status: 'FAILURE',
          statusCode: null,
          message: 'eBay returned no migration result for this listing',
          sku: null,
          offerId: null,
          inventoryItems: [],
          errors: [],
          topLevelErrors: [],
          rawBodySnippet: null
        };
      }
      if (normalized.status !== 'SUCCESS' && normalized.status !== 'WARNING') {
        logBulkMigrateFailure(listingId, normalized.statusCode, normalized.errors);
      }
      results.push(normalized);
    }
  }
  return results;
}

/**
 * Resolves the eBay inventory SKU for a listing id: explicit hint, then D1 ebay_inventory_sku,
 * then the Outpost SKU, then the ebay_active_listings cache. Fail-open: returns null when unknown.
 */
async function resolveInventorySkuForListing(env, listingId, skuHint = null) {
  const hinted = String(skuHint || '').trim();
  if (hinted) return hinted;
  const cleanId = String(listingId || '').trim();
  if (!cleanId || !env?.DB) return null;

  try {
    const row = await env.DB.prepare(
      `SELECT ebay_inventory_sku, sku FROM auction_items WHERE ebay_listing_id = ? LIMIT 1`
    ).bind(cleanId).first();
    if (row) {
      const stored = String(row.ebay_inventory_sku || '').trim();
      if (stored) return stored;
      const local = String(row.sku || '').trim();
      if (local) return local;
    }
  } catch (_) {}

  return resolveLocalSkuForListing(env, cleanId);
}

/**
 * Resolves the Sell Inventory offer for a listing id. getOffers always requires the sku query
 * parameter (never listing_id and never an unparameterized call), then matches listingId.
 */
async function resolveOfferForListing(env, accessToken, listingId, { skuHint = null, timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS } = {}) {
  const cleanId = String(listingId || '').trim();
  const sku = await resolveInventorySkuForListing(env, cleanId, skuHint);
  if (!sku) return { sku: null, offerId: null, offers: [] };
  const offers = await getInventoryOffersBySku(env, accessToken, sku, timeoutMs);
  const matched = offers.find(o => String(o?.listing?.listingId || o?.listingId || '').trim() === cleanId) || null;
  return { sku, offerId: matched?.offerId || null, offers };
}

/**
 * Pre-flight SKU collision guard: throws a 409-style error when another listing already owns
 * an offer under this SKU. Never overwrites another listing's inventory item.
 */
async function ensureSkuNotOwnedByOtherListing(env, accessToken, sku, allowedListingId = null) {
  const cleanSku = String(sku || '').trim();
  if (!cleanSku) return;
  const cleanAllowed = String(allowedListingId || '').trim();
  const offers = await getInventoryOffersBySku(env, accessToken, cleanSku);
  const other = offers.find(o => {
    const lid = String(o?.listing?.listingId || o?.listingId || '').trim();
    return lid && lid !== cleanAllowed;
  }) || null;
  if (other) {
    const ownerId = String(other?.listing?.listingId || other?.listingId || '').trim();
    const err = new Error(`SKU '${cleanSku}' is already used by another eBay listing (#${ownerId}). Change the Outpost SKU before publishing.`);
    err.statusCode = 409;
    err.code = 'EBAY_SKU_CONFLICT';
    throw err;
  }
}

const INVENTORY_CONDITION_BY_ID = {
  '1000': 'NEW',
  '1500': 'NEW_OTHER',
  '2750': 'LIKE_NEW',
  '3000': 'USED_GOOD',
  '4000': 'USED_VERY_GOOD',
  '5000': 'USED_GOOD',
  '6000': 'USED_ACCEPTABLE',
  '7000': 'FOR_PARTS_OR_NOT_WORKING'
};

/** Maps the legacy numeric ConditionID / condition text onto a Sell Inventory condition enum. */
export function resolveInventoryConditionEnum(conditionId, conditionText) {
  const id = resolveEbayConditionId(conditionId, conditionText);
  return INVENTORY_CONDITION_BY_ID[String(id)] || 'USED_GOOD';
}

/** Builds the Sell Inventory product.aspects object from the shared item specifics list. */
function buildInventoryAspects(listingData = {}, cleanSku = '') {
  const aspects = {};
  for (const spec of buildEbayItemSpecificsList(listingData, cleanSku)) {
    const name = String(spec?.name || '').trim();
    const value = String(spec?.value || '').trim();
    if (!name || !value) continue;
    if (!aspects[name]) aspects[name] = [];
    if (!aspects[name].includes(value)) aspects[name].push(value);
  }
  return aspects;
}

/** Builds the PUT /sell/inventory/v1/inventory_item/{sku} payload for a new listing. */
function buildInventoryItemPayload({ title, descriptionHtml, pictureUrls, quantity, conditionEnum, aspects }) {
  const product = { title, description: descriptionHtml };
  if (Array.isArray(pictureUrls) && pictureUrls.length > 0) product.imageUrls = pictureUrls.slice(0, 24);
  if (aspects && Object.keys(aspects).length > 0) product.aspects = aspects;
  return {
    availability: { shipToLocationAvailability: { quantity } },
    condition: conditionEnum,
    product
  };
}

/** Maps a Sell Inventory offer status onto the Outpost listing status vocabulary. */
function mapInventoryListingStatus(offerStatus) {
  const normalized = String(offerStatus || '').trim().toUpperCase();
  if (!normalized || normalized === 'PUBLISHED') return 'Listed';
  if (normalized === 'UNPUBLISHED') return 'Unsold';
  return offerStatus;
}

/** Builds the active-listing row shape shared with the legacy Trading reader. */
function buildActiveInventoryListing(inv, offer, listingId) {
  const priceValue = parseFloat(offer?.pricingSummary?.price?.value || '0') || 0;
  const availabilityQty = offer?.availableQuantity ?? inv?.availability?.shipToLocationAvailability?.quantity ?? 1;
  const quantitySold = parseInt(offer?.listing?.soldQuantity ?? 0, 10) || 0;
  const imageUrl = normalizeHttps(inv?.product?.imageUrls?.[0] || null);
  return {
    sku: inv?.sku || offer?.sku || null,
    listing_id: listingId || null,
    title: inv?.product?.title || '',
    price: priceValue,
    quantity: parseInt(availabilityQty, 10) || 1,
    quantity_sold: quantitySold,
    buyer_shipping_cost: 0,
    is_free_shipping: true,
    condition: inv?.condition || 'Active',
    status: mapInventoryListingStatus(offer?.status),
    image_url: imageUrl,
    listing_url: listingId ? `https://www.ebay.com/itm/${listingId}` : null
  };
}

/**
 * Sell Inventory API active listing read. Pages through inventory_item in bounded pages and
 * resolves offers per SKU with bounded concurrency plus a subrequest budget guard.
 */
async function mergeInventoryActiveListings(env, accessToken, listingsMap) {
  const restBase = getEbayApiBase(env);
  const inventoryItems = [];
  let offset = 0;
  let subrequestCount = 0;

  for (let page = 0; page < INVENTORY_LISTING_MAX_PAGES; page++) {
    if (inventoryItems.length >= INVENTORY_LISTING_MAX_ITEMS) break;
    subrequestCount++;
    let pageResult = null;
    try {
      pageResult = await ebayRestGetJson(
        `${restBase}/sell/inventory/v1/inventory_item?limit=${INVENTORY_LISTING_PAGE_LIMIT}&offset=${offset}`,
        accessToken
      );
    } catch (e) {
      console.warn('[tokenHelper] Sell Inventory inventory_item page failed:', e.message || e);
      break;
    }
    if (!pageResult.ok) {
      if (pageResult.status !== 404) {
        console.warn(`[tokenHelper] Sell Inventory inventory_item page error (${pageResult.status})`);
      }
      break;
    }

    const pageItems = Array.isArray(pageResult.data?.inventoryItems) ? pageResult.data.inventoryItems : [];
    for (const inv of pageItems) {
      if (inv?.sku) inventoryItems.push(inv);
    }
    if (pageItems.length < INVENTORY_LISTING_PAGE_LIMIT) break;
    offset += INVENTORY_LISTING_PAGE_LIMIT;
  }

  if (inventoryItems.length === 0) return;

  const offersBySku = new Map();
  let cursor = 0;
  const lookupWorker = async () => {
    while (cursor < inventoryItems.length) {
      if (subrequestCount >= INVENTORY_SUBREQUEST_BUDGET) return;
      const inv = inventoryItems[cursor];
      cursor++;
      subrequestCount++;
      try {
        offersBySku.set(inv.sku, await getInventoryOffersBySku(env, accessToken, inv.sku));
      } catch (_) {
        offersBySku.set(inv.sku, []);
      }
    }
  };
  const workerCount = Math.min(INVENTORY_OFFER_LOOKUP_CONCURRENCY, inventoryItems.length);
  await Promise.all(Array.from({ length: workerCount }, () => lookupWorker()));

  for (const inv of inventoryItems) {
    const offers = offersBySku.get(inv.sku) || [];
    const listingOffers = offers
      .map(offer => ({ offer, listingId: String(offer?.listing?.listingId || offer?.listingId || '').trim() }))
      .filter(entry => entry.listingId);

    if (listingOffers.length === 0) {
      if (!listingsMap.has(inv.sku)) {
        listingsMap.set(inv.sku, buildActiveInventoryListing(inv, offers[0] || null, null));
      }
      continue;
    }

    for (const { offer, listingId } of listingOffers) {
      if (listingsMap.has(listingId)) continue;
      listingsMap.set(listingId, buildActiveInventoryListing(inv, offer, listingId));
    }
  }
}

/**
 * Legacy Trading API active listing read (GetMyeBaySelling) kept behind the temporary
 * EBAY_TRADING_READ_FALLBACK flag. Merges unmigrated legacy listings into listingsMap and
 * never overwrites rows already resolved from the Sell Inventory API.
 */
async function mergeLegacyTradingActiveListings(env, accessToken, listingsMap) {
  const isSandbox = isEbaySandbox(env);
  const tradingBase = isSandbox
    ? 'https://api.sandbox.ebay.com/ws/api.dll'
    : 'https://api.ebay.com/ws/api.dll';

  // Legacy Trading API (GetMyeBaySelling) - captures active web & app listings
  try {
    const xmlReq = `<?xml version="1.0" encoding="utf-8"?>
<GetMyeBaySellingRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <DetailLevel>ReturnAll</DetailLevel>
  <ActiveList>
    <Include>true</Include>
    <Pagination>
      <EntriesPerPage>200</EntriesPerPage>
      <PageNumber>1</PageNumber>
    </Pagination>
  </ActiveList>
</GetMyeBaySellingRequest>`;

    const tradingRes = await fetchWithTimeout(tradingBase, {
      method: 'POST',
      headers: {
        'X-EBAY-API-SITEID': '0',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
        'X-EBAY-API-CALL-NAME': 'GetMyeBaySelling',
        'X-EBAY-API-IAF-TOKEN': accessToken,
        'Content-Type': 'text/xml'
      },
      body: xmlReq
    }, 15000);

    if (tradingRes.ok) {
      const xmlText = await tradingRes.text();
      const itemBlocks = xmlText.match(/<Item[\s>][\s\S]*?<\/Item>/g) || [];

      for (const block of itemBlocks) {
        const listingId = extractXmlTag(block, 'ItemID');
        const title = extractXmlTag(block, 'Title');
        const currentPriceStr = extractXmlTag(block, 'CurrentPrice') || extractXmlTag(block, 'BuyItNowPrice') || '0';
        const qtyStr = extractXmlTag(block, 'QuantityAvailable') || extractXmlTag(block, 'Quantity') || '1';
        const qtySoldStr = extractXmlTag(block, 'QuantitySold') || '0';
        const listingStatus = extractXmlTag(block, 'ListingStatus') || 'Active';
        const sku = extractXmlTag(block, 'SKU') || null;

        // Extract shipping from block
        const freeShip = block.includes('<FreeShipping>true</FreeShipping>');
        let shipCost = 0;
        const scm = block.match(/<ShippingServiceCost[^>]*>([0-9.]+)<\/ShippingServiceCost>/i) ||
                    block.match(/<ShippingCost[^>]*>([0-9.]+)<\/ShippingCost>/i);
        if (scm) {
          shipCost = parseFloat(scm[1]) || 0;
        } else {
          const spm = block.match(/<ShippingProfileName[^>]*>(.*?)<\/ShippingProfileName>/i);
          if (spm) {
            const dm = spm[1].match(/\$([0-9]+(?:\.[0-9]{2})?)/);
            if (dm) shipCost = parseFloat(dm[1]) || 0;
          }
        }
        // Extract gallery or picture image if present
        const galleryMatch = block.match(/<GalleryURL[^>]*>(.*?)<\/GalleryURL>/i) ||
                             block.match(/<PictureURL[^>]*>(.*?)<\/PictureURL>/i) ||
                             block.match(/<PictureDetails>[\s\S]*?<PictureURL[^>]*>(.*?)<\/PictureURL>/i);
        const galleryUrl = galleryMatch ? normalizeHttps(galleryMatch[1].trim()) : null;

        if (listingId || title) {
          const key = listingId || sku || title;
          const existingByListing = listingId ? listingsMap.get(listingId) : null;
          const existingBySku = sku ? listingsMap.get(sku) : null;
          if (existingByListing || existingBySku) continue;
          listingsMap.set(key, {
            sku: sku || null,
            listing_id: listingId || null,
            title: title || '',
            price: parseFloat(currentPriceStr) || 0,
            quantity: parseInt(qtyStr, 10) || 1,
            quantity_sold: parseInt(qtySoldStr, 10) || 0,
            buyer_shipping_cost: shipCost,
            is_free_shipping: freeShip || (shipCost === 0),
            condition: 'Active',
            status: (listingStatus === 'Completed' || listingStatus === 'Ended')
              ? (parseInt(qtySoldStr, 10) > 0 ? 'Sold' : 'Unsold')
              : (listingStatus === 'Active' ? 'Listed' : listingStatus),
            image_url: galleryUrl,
            listing_url: listingId ? `https://www.ebay.com/itm/${listingId}` : null
          });
        }
      }
    } else {
      const errText = await tradingRes.text().catch(() => '');
      console.warn(`[tokenHelper] Trading API GetMyeBaySelling error (${tradingRes.status}):`, errText.slice(0, 200));
    }
  } catch (e) {
    console.warn('[tokenHelper] Trading API GetMyeBaySelling exception:', e.message || e);
  }
}

/**
 * Fetches all active eBay listings for a seller.
 * Source order:
 * 1. eBay Sell Inventory API (paginated /sell/inventory/v1/inventory_item plus per-SKU offer
 *    lookups) is primary and covers listings already backed by inventory items and offers.
 * 2. eBay Trading API (GetMyeBaySelling) stays behind the temporary EBAY_TRADING_READ_FALLBACK
 *    flag to merge legacy listings that have no inventory offer yet.
 * Results are merged and deduplicated by listing_id and sku in the same row shape.
 */
export async function fetchEbayActiveSellerListings(env, accessToken) {
  const listingsMap = new Map();

  // 1. Sell Inventory API first
  await mergeInventoryActiveListings(env, accessToken, listingsMap);

  // 2. Legacy Trading API fallback while the temporary read flag is enabled (default on)
  if (isEbayTradingReadFallbackEnabled(env)) {
    await mergeLegacyTradingActiveListings(env, accessToken, listingsMap);
  }

  return Array.from(listingsMap.values());
}

/**
 * Calculates eBay category-specific final value fee rate and flat fee.
 *
 * T-10 item 8: the rates and category IDs now live in the versioned schedule at
 * utils/ebayFeeSchedule.js. This function is kept as the module-local entry
 * point so existing callers do not change, and it now also returns which
 * schedule produced the numbers, so an estimate can be audited later.
 *
 * @param {string|null} categoryId
 * @param {string|null} categoryName
 * @param {number} currentPrice
 * @returns {{ fee_pct: number, flat_fee: number, category_tier: string,
 *             category_tier_id: string, schedule_version: string,
 *             schedule_effective_date: string }}
 */
export function calculateEbayCategoryFees(categoryId, categoryName, currentPrice = 0) {
  return resolveEbayCategoryFees(categoryId, categoryName, currentPrice, {
    defaultFeePct: DEFAULT_PLATFORM_FEE_PCT
  });
}

/**
 * Returns the eBay fee schedule in force today. Exposed so operators can see
 * which version produced recent estimates.
 */
export { getActiveFeeSchedule };

// --- Phase 2A: Sell Inventory, Browse, Marketing, Account and Taxonomy read helpers ---

const EBAY_TAXONOMY_TREE_CACHE_KEY = 'ebay_taxonomy_tree:v1:0';
const EBAY_TAXONOMY_TREE_TTL_SECONDS = 604800;
const taxonomyTreeMemCache = new Map();

const INVENTORY_CONDITION_LABELS = {
  NEW: 'New',
  LIKE_NEW: 'Like New',
  NEW_OTHER: 'New other',
  NEW_WITH_DEFECTS: 'New with defects',
  MANUFACTURER_REFURBISHED: 'Manufacturer refurbished',
  CERTIFIED_REFURBISHED: 'Certified refurbished',
  EXCELLENT_REFURBISHED: 'Excellent refurbished',
  VERY_GOOD_REFURBISHED: 'Very good refurbished',
  GOOD_REFURBISHED: 'Good refurbished',
  REFURBISHED: 'Refurbished',
  USED_EXCELLENT: 'Used - Excellent',
  USED_VERY_GOOD: 'Used - Very Good',
  USED_GOOD: 'Used - Good',
  USED_ACCEPTABLE: 'Used - Acceptable',
  FOR_PARTS_OR_NOT_WORKING: 'For parts or not working'
};

function labelInventoryCondition(value) {
  const key = String(value || '').trim().toUpperCase();
  if (!key) return null;
  return INVENTORY_CONDITION_LABELS[key] || value;
}

/**
 * Loads the EBAY_US Commerce Taxonomy category tree (category_tree_id 0) with a 7-day
 * RATE_LIMIT_KV cache plus isolate memory reuse. Fail-open: returns null on any error.
 */
async function loadEbayCategoryTree(env, accessToken) {
  const envTag = isEbaySandbox(env) ? 'sbx' : 'prod';
  const memCached = taxonomyTreeMemCache.get(envTag);
  if (memCached && memCached.length > 0) return memCached;

  const kv = env?.RATE_LIMIT_KV;
  if (kv) {
    try {
      const kvCached = await kv.get(EBAY_TAXONOMY_TREE_CACHE_KEY, { type: 'json' });
      if (kvCached && Array.isArray(kvCached.categories) && kvCached.categories.length > 0) {
        taxonomyTreeMemCache.set(envTag, kvCached.categories);
        return kvCached.categories;
      }
    } catch (_) {
      // Fail-open on KV read errors
    }
  }

  try {
    const res = await fetchWithTimeout(`${getEbayApiBase(env)}/commerce/taxonomy/v1/category_tree/0`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' }
    }, DEFAULT_EXTERNAL_TIMEOUT_MS);
    if (!res.ok) return null;

    const data = await res.json().catch(() => ({}));
    const categories = [];
    const walk = (node, parentNodeId) => {
      if (!node) return;
      const nodeId = node.categoryTreeNodeId != null ? String(node.categoryTreeNodeId) : null;
      const resolvedParent = node.parentCategoryTreeNodeId != null ? String(node.parentCategoryTreeNodeId) : parentNodeId;
      if (node.category) {
        categories.push({
          categoryId: String(node.category.categoryId || ''),
          categoryName: String(node.category.categoryName || ''),
          nodeId,
          parentNodeId: resolvedParent || null
        });
      }
      const children = Array.isArray(node.childCategoryTreeNodes) ? node.childCategoryTreeNodes : [];
      for (const child of children) walk(child, nodeId);
    };
    walk(data?.rootCategoryNode, null);
    if (categories.length === 0) return null;

    taxonomyTreeMemCache.set(envTag, categories);
    if (kv) {
      try {
        await kv.put(EBAY_TAXONOMY_TREE_CACHE_KEY, JSON.stringify({ categories }), {
          expirationTtl: EBAY_TAXONOMY_TREE_TTL_SECONDS
        });
      } catch (_) {
        // Fail-open on KV write errors
      }
    }
    return categories;
  } catch (_) {
    return null;
  }
}

/** Resolves a category name and full ancestor path from the cached Taxonomy tree. */
async function resolveEbayCategoryNameAndPath(env, accessToken, categoryId) {
  const cleanId = String(categoryId || '').trim();
  if (!cleanId) return null;
  const categories = await loadEbayCategoryTree(env, accessToken);
  if (!Array.isArray(categories) || categories.length === 0) return null;

  const target = categories.find(c => c.categoryId === cleanId);
  if (!target) return null;
  const byNodeId = new Map();
  for (const c of categories) {
    if (c.nodeId) byNodeId.set(c.nodeId, c);
  }

  const names = [];
  let cursor = target;
  let guard = 0;
  while (cursor && guard < 15) {
    if (cursor.categoryName) names.unshift(cursor.categoryName);
    cursor = cursor.parentNodeId ? byNodeId.get(cursor.parentNodeId) : null;
    guard++;
  }
  if (names.length === 0) return null;
  return { name: names.join(':'), path: names.join(' > ') };
}

/** Reads buyer-facing item details from the Browse API for a legacy listing id. */
async function fetchBrowseListingDetails(env, accessToken, listingId, timeoutMs = 8000) {
  const cleanId = String(listingId || '').trim();
  if (!cleanId) return null;
  try {
    const url = `${getEbayApiBase(env)}/buy/browse/v1/item/get_item_by_legacy_id?legacy_item_id=${encodeURIComponent(cleanId)}`;
    const res = await fetchWithTimeout(url, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US',
        Accept: 'application/json',
        'Content-Type': 'application/json'
      }
    }, timeoutMs);
    if (!res.ok) return null;
    return await res.json().catch(() => null);
  } catch (_) {
    return null;
  }
}

/** Resolves buyer shipping cost from the Sell Account fulfillment policy when missing. */
async function resolveFulfillmentPolicyShipping(env, accessToken, fulfillmentPolicyId = null) {
  try {
    const res = await fetchWithTimeout(
      `${getEbayApiBase(env)}/sell/account/v1/fulfillment_policy?marketplace_id=EBAY_US`,
      { headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json', 'Content-Type': 'application/json' } },
      8000
    );
    if (!res.ok) return null;
    const data = await res.json().catch(() => ({}));
    const policies = Array.isArray(data?.fulfillmentPolicies) ? data.fulfillmentPolicies : [];
    const candidates = fulfillmentPolicyId
      ? policies.filter(p => String(p?.fulfillmentPolicyId) === String(fulfillmentPolicyId))
      : policies;
    for (const pol of candidates) {
      const service = pol?.shippingOptions?.[0]?.shippingServices?.[0];
      const costVal = service?.shippingCost?.value;
      const parsed = costVal != null ? parseFloat(costVal) : NaN;
      if (Number.isFinite(parsed) && parsed >= 0) return { cost: parsed };
      const dm = typeof pol?.name === 'string' ? pol.name.match(/\$([0-9]+(?:\.[0-9]{2})?)/) : null;
      if (dm) return { cost: parseFloat(dm[1]) || 0 };
    }
  } catch (_) {}
  return null;
}

/**
 * Discovers the active Promoted Listings Standard ad rate for a listing through the eBay
 * Marketing API. Campaign and per-campaign ad lookups are memoized in the shared
 * campaignCache map for the duration of a sync run (HIGH-8).
 *
 * @returns {Promise<{ rate: number|null, source: string|null }>}
 */
async function discoverPromotedRateViaMarketing(env, accessToken, listingId, campaignCache = null) {
  const cleanId = String(listingId || '').trim();
  if (!cleanId) return { rate: null, source: null };

  let autoPromotedRate = null;
  let promotedRateSource = null;

  try {
    const mktBase = getEbayApiBase(env);
    if (!campaignCache) campaignCache = new Map();

    let campaigns = null;
    let campPromise = campaignCache.get('__campaigns__');
    if (campPromise) {
      campaigns = campPromise instanceof Promise ? await campPromise : campPromise;
    } else {
      const fetchCamp = (async () => {
        const campRes = await fetchWithTimeout(`${mktBase}/sell/marketing/v1/ad_campaign?limit=50`, {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: 'application/json',
            'Content-Type': 'application/json'
          }
        }, 8000);

        if (campRes.ok) {
          const campData = await campRes.json();
          return campData.campaigns || [];
        }
        return [];
      })();

      campaignCache.set('__campaigns__', fetchCamp);
      campaigns = await fetchCamp;
      campaignCache.set('__campaigns__', campaigns);
    }

    if (campaigns && campaigns.length > 0) {
      for (const camp of campaigns) {
        if (!camp.campaignId) continue;

        // Check in-memory campaignCache first for this campaignId (HIGH-8)
        if (campaignCache.has(camp.campaignId)) {
          let cachedVal = campaignCache.get(camp.campaignId);
          if (cachedVal instanceof Promise) {
            cachedVal = await cachedVal;
          }
          const cachedRate = (typeof cachedVal === 'object' && cachedVal.adsByListing && cachedVal.adsByListing[cleanId])
            ? cachedVal.adsByListing[cleanId]
            : (typeof cachedVal === 'object' ? cachedVal.promotedRate : cachedVal);
          if (cachedRate != null && cachedRate > 0) {
            autoPromotedRate = cachedRate;
            promotedRateSource = (typeof cachedVal === 'object' && cachedVal.promotedRateSource) || 'ad_level';
            break;
          }
        }

        // In-flight deduplication / discovery promise for this campaign
        const discoverAdPromise = (async () => {
          let foundRate = null;
          let foundSource = null;
          const adsByListing = {};

          // 1. Query campaign ads specifically for this listing ID (using singular listing_id query parameter)
          try {
            const adRes = await fetchWithTimeout(`${mktBase}/sell/marketing/v1/ad_campaign/${camp.campaignId}/ad?listing_id=${cleanId}`, {
              headers: {
                Authorization: `Bearer ${accessToken}`,
                Accept: 'application/json',
                'Content-Type': 'application/json'
              }
            }, 8000);
            if (adRes.ok) {
              const adData = await adRes.json();
              const ads = adData.ads || [];
              for (const a of ads) {
                if (a.listingId && a.bidPercentage) {
                  const r = parseFloat(a.bidPercentage);
                  if (r > 0) adsByListing[String(a.listingId).trim()] = r;
                }
              }
              const matchedAd = ads.find(a => String(a.listingId) === cleanId || String(a.listingId).includes(cleanId));
              if (matchedAd?.bidPercentage) {
                const r = parseFloat(matchedAd.bidPercentage);
                if (r > 0) {
                  foundRate = r;
                  foundSource = 'ad_level';
                }
              }
            }
          } catch (_) {}

          // 2. Also check campaign ads collection up to limit 200
          if (foundRate == null) {
            try {
              const checkAds = await fetchWithTimeout(`${mktBase}/sell/marketing/v1/ad_campaign/${camp.campaignId}/ad?limit=200`, {
                headers: {
                  Authorization: `Bearer ${accessToken}`,
                  Accept: 'application/json',
                  'Content-Type': 'application/json'
                }
              }, 8000);
              if (checkAds.ok) {
                const checkData = await checkAds.json();
                const ads = checkData.ads || [];
                for (const a of ads) {
                  if (a.listingId && a.bidPercentage) {
                    const rate = parseFloat(a.bidPercentage);
                    if (rate > 0) adsByListing[String(a.listingId).trim()] = rate;
                  }
                }
                const specificAd = ads.find(a => String(a.listingId) === cleanId || String(a.listingId).includes(cleanId));
                if (specificAd?.bidPercentage) {
                  const r = parseFloat(specificAd.bidPercentage);
                  if (r > 0) {
                    foundRate = r;
                    foundSource = 'ad_level';
                  }
                } else if (Object.keys(adsByListing).length > 0) {
                  foundRate = Object.values(adsByListing)[0];
                  foundSource = 'ad_level';
                }
              }
            } catch (_) {}
          }

          // 3. Fallback to campaign funding strategy bidPercentage (e.g. campaign-level 7.0%)
          if (foundRate == null && camp.fundingStrategy?.bidPercentage) {
            const r = parseFloat(camp.fundingStrategy.bidPercentage);
            if (r > 0) {
              foundRate = r;
              foundSource = 'campaign_default';
            }
          }

          return {
            promotedRate: foundRate,
            promotedRateSource: foundSource,
            adsByListing
          };
        })();


        campaignCache.set(camp.campaignId, discoverAdPromise);
        const result = await discoverAdPromise;
        campaignCache.set(camp.campaignId, result);

        const chosenRate = (result.adsByListing && result.adsByListing[cleanId])
          ? result.adsByListing[cleanId]
          : result.promotedRate;

        if (chosenRate != null && chosenRate > 0) {
          autoPromotedRate = chosenRate;
          promotedRateSource = result.promotedRateSource || 'ad_level';
          break;
        }
      }

      // If still null and there's exactly 1 campaign with a valid fundingStrategy rate, use it
      if (autoPromotedRate == null && campaigns.length > 0) {
        const candidate = campaigns.find(c => c.fundingStrategy?.bidPercentage && parseFloat(c.fundingStrategy.bidPercentage) > 0);
        if (candidate) {
          autoPromotedRate = parseFloat(candidate.fundingStrategy.bidPercentage);
          promotedRateSource = 'campaign_default';
          if (candidate.campaignId) {
            const existing = campaignCache.get(candidate.campaignId) || {};
            const adsByListing = (typeof existing === 'object' && existing.adsByListing) ? { ...existing.adsByListing } : {};
            campaignCache.set(candidate.campaignId, { promotedRate: autoPromotedRate, promotedRateSource: 'campaign_default', adsByListing });
          }
        }
      }
    }
  } catch (mktErr) {
    console.warn('[tokenHelper] Marketing API query exception:', mktErr);
  }

  return { rate: autoPromotedRate, source: promotedRateSource };
}

/**
 * Reads a single listing from the Sell Inventory API. Requires a local SKU (passed in or
 * resolved from D1) because getOffers requires the sku query parameter and does not support
 * listing_id or an unparameterized global listing. Enriches the inventory item and offer
 * with Browse, Marketing, Account and Taxonomy data. Returns null when no offer matches the
 * listing id so callers can fall back to other read sources.
 */
async function fetchSingleListingFromInventory(env, accessToken, { listingId, skuHint = null, campaignCache = null } = {}) {
  const cleanId = String(listingId || '').trim();
  if (!cleanId) return null;

  const localSku = skuHint ? String(skuHint).trim() : await resolveLocalSkuForListing(env, cleanId);
  if (!localSku) return null;

  let offers = [];
  try {
    offers = await getInventoryOffersBySku(env, accessToken, localSku);
  } catch (e) {
    console.warn('[tokenHelper] Sell Inventory offer lookup failed:', e.message || e);
    return null;
  }
  const matchedOffer = offers.find(o => String(o?.listing?.listingId || o?.listingId || '').trim() === cleanId);
  if (!matchedOffer) return null;

  const offerSku = String(matchedOffer.sku || localSku).trim();
  let invItem = null;
  try {
    invItem = await getInventoryItemBySku(env, accessToken, offerSku);
  } catch (_) {}

  const browseData = await fetchBrowseListingDetails(env, accessToken, cleanId, 8000);

  const price = parseFloat(matchedOffer?.pricingSummary?.price?.value || '0') || 0;
  const availabilityQty = matchedOffer?.availableQuantity ?? invItem?.availability?.shipToLocationAvailability?.quantity ?? 1;
  const quantity = parseInt(availabilityQty, 10) || 1;
  const quantitySold = parseInt(matchedOffer?.listing?.soldQuantity ?? 0, 10) || 0;

  const listingStatusRaw = String(matchedOffer?.listing?.listingStatus || '').trim();
  const normalizedListingStatus = listingStatusRaw.toUpperCase();
  let rawStatus = 'Active';
  let status = 'Listed';
  if (normalizedListingStatus === 'COMPLETED') {
    rawStatus = 'Completed';
    status = quantitySold > 0 ? 'Sold' : 'Unsold';
  } else if (normalizedListingStatus === 'ENDED' || normalizedListingStatus === 'OUT_OF_STOCK') {
    rawStatus = 'Ended';
    status = quantitySold > 0 ? 'Sold' : 'Unsold';
  }

  const pictureUrls = [];
  for (const rawUrl of (invItem?.product?.imageUrls || [])) {
    const normalized = normalizeHttps(rawUrl);
    if (normalized && !pictureUrls.includes(normalized)) pictureUrls.push(normalized);
  }
  if (pictureUrls.length === 0 && browseData?.image?.imageUrl) {
    const normalized = normalizeHttps(browseData.image.imageUrl);
    if (normalized) pictureUrls.push(normalized);
  }

  const specifics = { athlete: null, cert_number: null, authenticator: null, sport: null };
  const localizedAspects = [];
  const aspectSource = (invItem?.product?.aspects && typeof invItem.product.aspects === 'object')
    ? Object.entries(invItem.product.aspects)
    : [];
  for (const [name, values] of aspectSource) {
    const value = Array.isArray(values) ? values.filter(Boolean).join(', ') : String(values || '');
    if (!name || !value) continue;
    localizedAspects.push({ name, value });
    const key = name.toLowerCase();
    if (key === 'athlete' || key.includes('player')) specifics.athlete = value;
    if (key.includes('cert') || key.includes('certification number')) specifics.cert_number = value;
    if (key.includes('authenticator') || key.includes('professional grader')) specifics.authenticator = value;
    if (key === 'sport') specifics.sport = value;
  }
  if (localizedAspects.length === 0 && Array.isArray(browseData?.localizedAspects)) {
    for (const aspect of browseData.localizedAspects) {
      if (!aspect?.name || aspect.value == null) continue;
      localizedAspects.push({ name: String(aspect.name).trim(), value: String(aspect.value).trim() });
    }
  }

  let isFreeShipping = false;
  let buyerShippingCost = 0;
  let shippingService = 'Standard Shipping';
  const firstShip = Array.isArray(browseData?.shippingOptions) ? browseData.shippingOptions[0] : null;
  if (firstShip) {
    const sc = firstShip.shippingCost?.value != null ? parseFloat(firstShip.shippingCost.value) : null;
    if (firstShip.shippingCostType === 'FREE' || (Number.isFinite(sc) && sc === 0)) {
      isFreeShipping = true;
      buyerShippingCost = 0;
    } else if (Number.isFinite(sc) && sc > 0) {
      buyerShippingCost = sc;
      isFreeShipping = false;
    }
    if (firstShip.shippingServiceCode) shippingService = firstShip.shippingServiceCode;
  }
  if (!isFreeShipping && buyerShippingCost === 0) {
    const policyShipping = await resolveFulfillmentPolicyShipping(
      env,
      accessToken,
      matchedOffer?.listingPolicies?.fulfillmentPolicyId || null
    );
    if (policyShipping) {
      buyerShippingCost = policyShipping.cost;
      isFreeShipping = policyShipping.cost === 0;
    }
  }

  const categoryId = matchedOffer?.categoryId
    ? String(matchedOffer.categoryId)
    : (browseData?.categoryId ? String(browseData.categoryId) : null);
  let categoryName = browseData?.categoryPath || null;
  let categoryPath = browseData?.categoryPath || null;
  if (categoryId && !categoryName) {
    const taxonomyCategory = await resolveEbayCategoryNameAndPath(env, accessToken, categoryId);
    if (taxonomyCategory) {
      categoryName = taxonomyCategory.name;
      categoryPath = taxonomyCategory.path;
    }
  }

  const marketingRate = await discoverPromotedRateViaMarketing(env, accessToken, cleanId, campaignCache);
  const feeStructure = calculateEbayCategoryFees(categoryId, categoryName, price);
  const listingStartDate = matchedOffer?.listing?.listingStartDate || null;
  const listingTypeRaw = String(matchedOffer?.format || 'FIXED_PRICE').toUpperCase();

  return {
    source: 'inventory',
    listing_id: cleanId,
    title: invItem?.product?.title || matchedOffer?.listingDescription || '',
    price,
    date_listed: listingStartDate ? String(listingStartDate).slice(0, 10) : new Date().toISOString().split('T')[0],
    status,
    raw_status: rawStatus,
    quantity,
    quantity_sold: quantitySold,
    sku: invItem?.sku || offerSku,
    listing_type: listingTypeRaw === 'FIXED_PRICE' ? 'FixedPriceItem' : (matchedOffer?.format || 'FixedPriceItem'),
    promoted_rate: marketingRate.rate,
    promoted_rate_source: marketingRate.source,
    category_id: categoryId,
    category_name: categoryName,
    category_path: categoryPath,
    condition: browseData?.condition || labelInventoryCondition(invItem?.condition),
    condition_description: browseData?.conditionDescription || invItem?.conditionDescription || null,
    platform_fee_pct: feeStructure.fee_pct,
    platform_flat_fee: feeStructure.flat_fee,
    category_tier: feeStructure.category_tier,
    is_free_shipping: isFreeShipping,
    buyer_shipping_cost: buyerShippingCost,
    shipping_service: shippingService,
    specifics,
    localized_aspects: localizedAspects,
    image_url: pictureUrls[0] || null,
    picture_urls: pictureUrls,
    listing_url: `https://www.ebay.com/itm/${cleanId}`
  };
}

/** Builds the single-listing detail object from Browse API data when Trading reads are disabled. */
async function buildSingleListingFromBrowse(env, accessToken, listingId, campaignCache = null) {
  const cleanId = String(listingId || '').trim();
  const browseData = await fetchBrowseListingDetails(env, accessToken, cleanId, 8000);
  if (!browseData || (!browseData.title && !browseData.itemId)) return null;

  const price = browseData?.price?.value != null ? (parseFloat(browseData.price.value) || 0) : 0;
  const categoryId = browseData?.categoryId ? String(browseData.categoryId) : null;
  let categoryName = browseData?.categoryPath || null;
  let categoryPath = browseData?.categoryPath || null;
  if (categoryId && !categoryName) {
    const taxonomyCategory = await resolveEbayCategoryNameAndPath(env, accessToken, categoryId);
    if (taxonomyCategory) {
      categoryName = taxonomyCategory.name;
      categoryPath = taxonomyCategory.path;
    }
  }

  const pictureUrls = [];
  const imageCandidates = [browseData?.image?.imageUrl, ...((browseData?.additionalImages || []).map(i => i?.imageUrl))];
  for (const candidate of imageCandidates) {
    const normalized = normalizeHttps(candidate);
    if (normalized && !pictureUrls.includes(normalized)) pictureUrls.push(normalized);
  }

  const firstShip = Array.isArray(browseData?.shippingOptions) ? browseData.shippingOptions[0] : null;
  const shipCostVal = firstShip?.shippingCost?.value != null ? parseFloat(firstShip.shippingCost.value) : null;
  const isFreeShipping = Boolean(firstShip?.shippingCostType === 'FREE' || (Number.isFinite(shipCostVal) && shipCostVal === 0));
  const buyerShippingCost = Number.isFinite(shipCostVal) ? shipCostVal : 0;

  const localizedAspects = Array.isArray(browseData?.localizedAspects)
    ? browseData.localizedAspects
      .filter(a => a && a.name && a.value != null && String(a.value).trim() !== '')
      .map(a => ({ name: String(a.name).trim(), value: String(a.value).trim() }))
    : [];

  const specifics = { athlete: null, cert_number: null, authenticator: null, sport: null };
  for (const aspect of localizedAspects) {
    const key = aspect.name.toLowerCase();
    if (key === 'athlete' || key.includes('player')) specifics.athlete = aspect.value;
    if (key.includes('cert') || key.includes('certification number')) specifics.cert_number = aspect.value;
    if (key.includes('authenticator') || key.includes('professional grader')) specifics.authenticator = aspect.value;
    if (key === 'sport') specifics.sport = aspect.value;
  }

  const marketingRate = await discoverPromotedRateViaMarketing(env, accessToken, cleanId, campaignCache);
  const feeStructure = calculateEbayCategoryFees(categoryId, categoryName, price);

  return {
    source: 'browse',
    listing_id: browseData?.legacyItemId || cleanId,
    title: browseData?.title || '',
    price,
    date_listed: new Date().toISOString().split('T')[0],
    status: 'Listed',
    raw_status: 'Active',
    quantity: 1,
    quantity_sold: 0,
    sku: null,
    listing_type: 'FixedPriceItem',
    promoted_rate: marketingRate.rate,
    promoted_rate_source: marketingRate.source,
    category_id: categoryId,
    category_name: categoryName,
    category_path: categoryPath,
    condition: browseData?.condition || null,
    condition_description: browseData?.conditionDescription || null,
    platform_fee_pct: feeStructure.fee_pct,
    platform_flat_fee: feeStructure.flat_fee,
    category_tier: feeStructure.category_tier,
    is_free_shipping: isFreeShipping,
    buyer_shipping_cost: buyerShippingCost,
    shipping_service: firstShip?.shippingServiceCode || 'Standard Shipping',
    specifics,
    localized_aspects: localizedAspects,
    image_url: pictureUrls[0] || null,
    picture_urls: pictureUrls,
    listing_url: browseData?.itemWebUrl || `https://www.ebay.com/itm/${cleanId}`
  };
}

/**
 * Single-listing read used when the temporary Trading read fallback is disabled: Browse API
 * details first, then the Inventory-first active listings collection.
 */
async function fetchSingleListingWithoutTrading(env, accessToken, listingId, campaignCache = null) {
  const cleanId = String(listingId || '').trim();
  const browseListing = await buildSingleListingFromBrowse(env, accessToken, cleanId, campaignCache);
  if (browseListing) return browseListing;

  const allListings = await fetchEbayActiveSellerListings(env, accessToken);
  const found = allListings.find(l => String(l.listing_id) === cleanId || String(l.sku) === cleanId);
  if (!found) return null;

  const feeStructure = calculateEbayCategoryFees(null, found.title, found.price || 0);
  return {
    source: 'inventory',
    listing_id: found.listing_id || cleanId,
    title: found.title || '',
    price: found.price || 0,
    date_listed: new Date().toISOString().split('T')[0],
    status: (found.status === 'Completed' || found.status === 'Ended')
      ? (found.quantity_sold > 0 ? 'Sold' : 'Unsold')
      : (found.status === 'Active' ? 'Listed' : (found.status || 'Listed')),
    quantity: found.quantity || 1,
    quantity_sold: found.quantity_sold || 0,
    sku: found.sku || null,
    listing_type: 'FixedPriceItem',
    category_id: null,
    category_name: null,
    platform_fee_pct: feeStructure.fee_pct,
    platform_flat_fee: feeStructure.flat_fee,
    category_tier: feeStructure.category_tier,
    is_free_shipping: found.is_free_shipping !== false,
    buyer_shipping_cost: found.buyer_shipping_cost || 0,
    shipping_service: 'Standard',
    specifics: {},
    listing_url: found.listing_url || `https://www.ebay.com/itm/${cleanId}`
  };
}

/**
 * Fetches expanded details for a single eBay listing by its 12-digit ItemID.
 * Source order: Sell Inventory API (offer plus inventory_item when a local SKU is known),
 * then the legacy Trading API GetItem path while the temporary EBAY_TRADING_READ_FALLBACK
 * flag is enabled, then Browse API details when Trading reads are disabled.
 *
 * @param {object} env
 * @param {string} accessToken
 * @param {string} listingId - 12-digit eBay ItemID
 * @param {Map|null} [campaignCache=null]
 * @param {string|null} [skuHint=null] - Optional local SKU for the Inventory API offer lookup
 * @returns {Promise<object|null>} Expanded listing details object
 */
export async function fetchSingleEbayListing(env, accessToken, listingId, campaignCache = null, skuHint = null) {
  if (!listingId) return null;
  const cleanId = String(listingId).trim();
  const isSandbox = isEbaySandbox(env);
  const tradingBase = isSandbox
    ? 'https://api.sandbox.ebay.com/ws/api.dll'
    : 'https://api.ebay.com/ws/api.dll';

  // Phase 2A: Sell Inventory API read first when a local SKU is known (passed in or in D1)
  try {
    const inventoryListing = await fetchSingleListingFromInventory(env, accessToken, {
      listingId: cleanId,
      skuHint,
      campaignCache
    });
    if (inventoryListing) return inventoryListing;
  } catch (invErr) {
    console.warn(`[tokenHelper] Sell Inventory read for ${cleanId} failed:`, invErr.message || invErr);
  }

  // Legacy Trading GetItem XML stays behind the temporary read fallback flag (default on)
  if (!isEbayTradingReadFallbackEnabled(env)) {
    return await fetchSingleListingWithoutTrading(env, accessToken, cleanId, campaignCache);
  }

  try {
    const xmlReq = `<?xml version="1.0" encoding="utf-8"?>
<GetItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <ItemID>${cleanId}</ItemID>
  <DetailLevel>ReturnAll</DetailLevel>
</GetItemRequest>`;

    const res = await fetchWithTimeout(tradingBase, {
      method: 'POST',
      headers: {
        'X-EBAY-API-SITEID': '0',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
        'X-EBAY-API-CALL-NAME': 'GetItem',
        'X-EBAY-API-IAF-TOKEN': accessToken,
        'Content-Type': 'text/xml'
      },
      body: xmlReq
    }, 10000);

    if (res.ok) {
      const xmlText = await res.text();
      const itemId = extractXmlTag(xmlText, 'ItemID');
      const title = extractXmlTag(xmlText, 'Title');
      const currentPriceStr = extractXmlTag(xmlText, 'CurrentPrice') || extractXmlTag(xmlText, 'BuyItNowPrice') || '0';
      const price = parseFloat(currentPriceStr) || 0;
      const startTime = extractXmlTag(xmlText, 'StartTime');
      const listingStatus = extractXmlTag(xmlText, 'ListingStatus') || 'Active';
      const qtyStr = extractXmlTag(xmlText, 'QuantityAvailable') || extractXmlTag(xmlText, 'Quantity') || '1';
      const qtySoldStr = extractXmlTag(xmlText, 'QuantitySold') || '0';
      const sku = extractXmlTag(xmlText, 'SKU') || null;
      const listingType = extractXmlTag(xmlText, 'ListingType') || 'FixedPriceItem';

      // Picture / Image details
      const galleryUrl = normalizeHttps(extractXmlTag(xmlText, 'GalleryURL'));
      const pictureUrls = [];
      const picRegex = /<PictureURL[^>]*>(.*?)<\/PictureURL>/g;
      let pMatch;
      while ((pMatch = picRegex.exec(xmlText)) !== null) {
        if (pMatch[1] && pMatch[1].trim()) {
          const norm = normalizeHttps(pMatch[1].trim());
          if (norm) pictureUrls.push(norm);
        }
      }
      const imageUrl = pictureUrls[0] || galleryUrl || null;

      // Category & Condition details
      const categoryId = extractXmlTag(xmlText, 'CategoryID');
      const categoryName = extractXmlTag(xmlText, 'CategoryName');
      const conditionDisplayName = extractXmlTag(xmlText, 'ConditionDisplayName') || null;
      const conditionDescription = extractXmlTag(xmlText, 'ConditionDescription') || null;
      const feeStructure = calculateEbayCategoryFees(categoryId, categoryName, price);

      // Shipping details (Free shipping vs Buyer pays flat/calculated)
      let isFreeShipping = false;
      let buyerShippingCost = 0;
      let shippingService = 'Standard Shipping';

      // 1. Direct FreeShipping boolean tag
      const freeShippingMatch = xmlText.match(/<FreeShipping[^>]*>(.*?)<\/FreeShipping>/i);
      if (freeShippingMatch && freeShippingMatch[1].trim().toLowerCase() === 'true') {
        isFreeShipping = true;
      }

      // 2. Direct ShippingServiceCost tags (e.g. <ShippingServiceCost currencyID="USD">15.95</ShippingServiceCost>)
      const shippingCostMatch = xmlText.match(/<ShippingServiceCost[^>]*>([0-9.]+)<\/ShippingServiceCost>/i) ||
                                xmlText.match(/<ShippingCost[^>]*>([0-9.]+)<\/ShippingCost>/i) ||
                                xmlText.match(/<FlatShippingRate[^>]*>([0-9.]+)<\/FlatShippingRate>/i);
      if (shippingCostMatch) {
        const parsedCost = parseFloat(shippingCostMatch[1]);
        if (parsedCost > 0) {
          buyerShippingCost = parsedCost;
          isFreeShipping = false;
        } else if (parsedCost === 0) {
          isFreeShipping = true;
        }
      }

      // 3. Business Policies Shipping Profile Name (e.g. "Flat Rate $15.95 (2 listings)" or "$15.95 Flat")
      const profileNameMatch = xmlText.match(/<ShippingProfileName[^>]*>(.*?)<\/ShippingProfileName>/i) ||
                               xmlText.match(/<SellerShippingProfile[^>]*>[\s\S]*?<ShippingProfileName[^>]*>(.*?)<\/ShippingProfileName>/i);
      if (profileNameMatch) {
        const pName = profileNameMatch[1].trim();
        if (pName.toLowerCase().includes('free')) {
          isFreeShipping = true;
          buyerShippingCost = 0;
        } else {
          const dollarMatch = pName.match(/\$([0-9]+(?:\.[0-9]{2})?)/) || pName.match(/(?:^|\s)([0-9]+(?:\.[0-9]{2}))(?:\s|$)/);
          if (dollarMatch) {
            const val = parseFloat(dollarMatch[1]);
            if (val > 0) {
              buyerShippingCost = val;
              isFreeShipping = false;
            }
          }
        }
      }

      // 4. Any ShippingDetails block containing currency/price
      if (buyerShippingCost === 0 && !isFreeShipping) {
        const shipBlockMatch = xmlText.match(/<ShippingDetails[\s>][\s\S]*?<\/ShippingDetails>/i);
        if (shipBlockMatch) {
          const block = shipBlockMatch[0];
          const costInBlock = block.match(/<ShippingServiceCost[^>]*>([0-9.]+)<\/ShippingServiceCost>/i) ||
                              block.match(/>\$?([0-9]+\.[0-9]{2})</);
          if (costInBlock) {
            const val = parseFloat(costInBlock[1]);
            if (val > 0) {
              buyerShippingCost = val;
              isFreeShipping = false;
            }
          }
        }
      }

      // 5. Try Browse API for exact buyer-facing shipping cost if not yet found
      if (buyerShippingCost === 0 && !isFreeShipping) {
        try {
          const browseUrl = isSandbox
            ? `https://api.sandbox.ebay.com/buy/browse/v1/item/v1|${cleanId}|0`
            : `https://api.ebay.com/buy/browse/v1/item/v1|${cleanId}|0`;
          const browseRes = await fetchWithTimeout(browseUrl, {
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US',
              'Content-Type': 'application/json'
            }
          }, 8000);
          if (browseRes.ok) {
            const bData = await browseRes.json();
            if (bData.shippingOptions && bData.shippingOptions.length > 0) {
              const shipOpt = bData.shippingOptions[0];
              if (shipOpt.shippingCost?.value) {
                const sc = parseFloat(shipOpt.shippingCost.value);
                if (sc > 0) {
                  buyerShippingCost = sc;
                  isFreeShipping = false;
                } else if (sc === 0 || shipOpt.shippingCostType === 'FREE') {
                  isFreeShipping = true;
                }
              }
            }
          }
        } catch (_) {}
      }

      // 6. Try Sell Account Fulfillment Policy API if buyer shipping cost still 0
      if (buyerShippingCost === 0 && !isFreeShipping) {
        try {
          const policyUrl = isSandbox
            ? `https://api.sandbox.ebay.com/sell/account/v1/fulfillment_policy?marketplace_id=EBAY_US`
            : `https://api.ebay.com/sell/account/v1/fulfillment_policy?marketplace_id=EBAY_US`;
          const polRes = await fetchWithTimeout(policyUrl, {
            headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' }
          }, 8000);
          if (polRes.ok) {
            const polData = await polRes.json();
            const policies = polData.fulfillmentPolicies || [];
            const profileIdMatch = xmlText.match(/<ShippingProfileID[^>]*>([0-9]+)<\/ShippingProfileID>/i);
            const profileId = profileIdMatch ? profileIdMatch[1] : null;

            for (const pol of policies) {
              if (profileId && pol.fulfillmentPolicyId === profileId) {
                const costVal = pol.shippingOptions?.[0]?.shippingServices?.[0]?.shippingCost?.value;
                if (costVal && parseFloat(costVal) > 0) {
                  buyerShippingCost = parseFloat(costVal);
                  isFreeShipping = false;
                  break;
                }
              }
              if (pol.name && (pol.name.includes('Flat Rate') || pol.name.includes('$'))) {
                const dm = pol.name.match(/\$([0-9]+(?:\.[0-9]{2})?)/);
                if (dm && parseFloat(dm[1]) > 0) {
                  const costVal = pol.shippingOptions?.[0]?.shippingServices?.[0]?.shippingCost?.value || dm[1];
                  if (costVal && parseFloat(costVal) > 0) {
                    buyerShippingCost = parseFloat(costVal);
                    isFreeShipping = false;
                    break;
                  }
                }
              }
            }
          }
        } catch (_) {}
      }

      const serviceMatch = xmlText.match(/<ShippingService[^>]*>(.*?)<\/ShippingService>/i);
      if (serviceMatch) {
        shippingService = serviceMatch[1].trim();
      }

      // Item Specifics (Athlete, Cert Number, Grader/Authenticator, Sport)
      const specifics = {};
      const localizedAspects = [];
      let athlete = null;
      let certNumber = null;
      let authenticator = null;
      let sport = null;

      const nvRegex = /<NameValueList>([\s\S]*?)<\/NameValueList>/g;
      let nvMatch;
      while ((nvMatch = nvRegex.exec(xmlText)) !== null) {
        const block = nvMatch[1];
        const n = extractXmlTag(block, 'Name');
        const v = extractXmlTag(block, 'Value');
        if (n && v) {
          const cleanName = n.trim();
          const cleanVal = v.trim();
          const key = cleanName.toLowerCase();
          specifics[key] = cleanVal;
          localizedAspects.push({ name: cleanName, value: cleanVal });
          
          if (key === 'athlete' || key.includes('player')) athlete = cleanVal;
          if (key.includes('cert') || key.includes('certification number')) certNumber = cleanVal;
          if (key.includes('authenticator') || key.includes('professional grader')) authenticator = cleanVal;
          if (key === 'sport') sport = cleanVal;
        }
      }

      // Auto-detect active Promoted Listings ad rate (Trading API XML + Marketing API)
      let autoPromotedRate = null;
      let promotedRateSource = null;

      // 1. Check Trading API response XML for any embedded ad rate / promoted rate tags
      const xmlRateMatch = xmlText.match(/<(?:BidPercentage|AdRate|PromotedRate|AdPercentage)[^>]*>([0-9.]+)<\/(?:BidPercentage|AdRate|PromotedRate|AdPercentage)>/i) ||
                           xmlText.match(/<PromotedListing[^>]*>[\s\S]*?<BidPercentage[^>]*>([0-9.]+)<\/BidPercentage>/i);
      if (xmlRateMatch) {
        const r = parseFloat(xmlRateMatch[1]);
        if (r > 0) {
          autoPromotedRate = r;
          promotedRateSource = 'trading_xml';
        }
      }

      // 2. Query eBay Marketing API (Promoted Listings Standard)
      const marketingRate = await discoverPromotedRateViaMarketing(env, accessToken, cleanId, campaignCache);
      if (autoPromotedRate == null && marketingRate.rate != null && marketingRate.rate > 0) {
        autoPromotedRate = marketingRate.rate;
        promotedRateSource = marketingRate.source;
      }

      if (itemId || title) {
        return {
          listing_id: itemId || cleanId,
          title: title || '',
          price: price,
          date_listed: startTime ? startTime.slice(0, 10) : new Date().toISOString().split('T')[0],
          status: (listingStatus === 'Completed' || listingStatus === 'Ended')
            ? ((parseInt(qtySoldStr, 10) || 0) > 0 ? 'Sold' : 'Unsold')
            : (listingStatus === 'Active' ? 'Listed' : 'Listed'),
          raw_status: listingStatus,
          quantity: parseInt(qtyStr, 10) || 1,
          quantity_sold: parseInt(qtySoldStr, 10) || 0,
          sku: sku,
          listing_type: listingType,
          promoted_rate: autoPromotedRate,
          promoted_rate_source: promotedRateSource,
          // Expanded Category & Fees
          category_id: categoryId,
          category_name: categoryName,
          category_path: categoryName,
          condition: conditionDisplayName,
          condition_description: conditionDescription,
          platform_fee_pct: feeStructure.fee_pct,
          platform_flat_fee: feeStructure.flat_fee,
          category_tier: feeStructure.category_tier,
          // Expanded Shipping
          is_free_shipping: isFreeShipping,
          buyer_shipping_cost: buyerShippingCost,
          shipping_service: shippingService,
          // Expanded Specifics
          specifics: {
            athlete,
            cert_number: certNumber,
            authenticator,
            sport
          },
          localized_aspects: localizedAspects,
          image_url: imageUrl,
          picture_urls: pictureUrls,
          listing_url: `https://www.ebay.com/itm/${itemId || cleanId}`
        };
      }
    }
  } catch (e) {
    console.warn(`[tokenHelper] GetItem for ${cleanId} failed:`, e);
  }

  // Fallback: Check if item is in the active listings collection
  const allListings = await fetchEbayActiveSellerListings(env, accessToken);
  const found = allListings.find(l => String(l.listing_id) === cleanId || String(l.sku) === cleanId);
  if (found) {
    const feeStructure = calculateEbayCategoryFees(null, found.title, found.price || 0);
    return {
      listing_id: found.listing_id || cleanId,
      title: found.title || '',
      price: found.price || 0,
      date_listed: new Date().toISOString().split('T')[0],
      status: (found.status === 'Completed' || found.status === 'Ended')
        ? (found.quantity_sold > 0 ? 'Sold' : 'Unsold')
        : (found.status === 'Active' ? 'Listed' : (found.status || 'Listed')),
      quantity: found.quantity || 1,
      quantity_sold: 0,
      sku: found.sku,
      listing_type: 'FixedPriceItem',
      category_id: null,
      category_name: null,
      platform_fee_pct: feeStructure.fee_pct,
      platform_flat_fee: feeStructure.flat_fee,
      category_tier: feeStructure.category_tier,
      is_free_shipping: true,
      buyer_shipping_cost: 0,
      shipping_service: 'Standard',
      specifics: {},
      listing_url: found.listing_url || `https://www.ebay.com/itm/${cleanId}`
    };
  }

  return null;
}

export function xmlEscape(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Updates the Custom Label (SKU) on an existing eBay listing using Trading API ReviseFixedPriceItem / ReviseItem.
 *
 * Sends a SKU-only <Item> payload (ItemID + SKU). Besides the updateEbayListingSku Trading fallback,
 * migrate-listings uses this to backfill missing SKUs on live legacy listings before
 * POST /sell/inventory/v1/bulk_migrate_listing, which accepts only listingId (no sku field) and
 * fails with errorId 25002 when the listing SKU is null or empty.
 *
 * @param {object} env - Cloudflare Worker env
 * @param {string} accessToken - eBay user OAuth access token
 * @param {string} listingId - eBay Item ID (12 digits)
 * @param {string} sku - Custom Label / SKU string (max 50 chars)
 * @returns {Promise<{ success: boolean, message?: string, ack?: string }>}
 */
export async function updateEbayListingSkuViaTrading(env, accessToken, listingId, sku) {
  const cleanId = String(listingId).replace(/[^0-9]/g, '');
  if (!cleanId) throw new Error('Invalid eBay Listing ID');
  const cleanSku = String(sku || '').trim().slice(0, 50);
  if (!cleanSku) throw new Error('SKU cannot be empty');

  const isSandbox = isEbaySandbox(env);
  const tradingEndpoint = isSandbox
    ? 'https://api.sandbox.ebay.com/ws/api.dll'
    : 'https://api.ebay.com/ws/api.dll';

  const makeXml = (callName) => `<?xml version="1.0" encoding="utf-8"?>
<${callName}Request xmlns="urn:ebay:apis:eBLBaseComponents">
  <RequesterCredentials>
    <eBayAuthToken>${xmlEscape(accessToken)}</eBayAuthToken>
  </RequesterCredentials>
  <ErrorLanguage>en_US</ErrorLanguage>
  <WarningLevel>High</WarningLevel>
  <Item>
    <ItemID>${xmlEscape(cleanId)}</ItemID>
    <SKU>${xmlEscape(cleanSku)}</SKU>
  </Item>
</${callName}Request>`;

  // 1. Try ReviseFixedPriceItem first
  let res = await fetchWithTimeout(tradingEndpoint, {
    method: 'POST',
    headers: {
      'X-EBAY-API-SITEID': '0',
      'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
      'X-EBAY-API-CALL-NAME': 'ReviseFixedPriceItem',
      'X-EBAY-API-IAF-TOKEN': accessToken,
      'Content-Type': 'text/xml'
    },
    body: makeXml('ReviseFixedPriceItem')
  }, 15000);

  let text = await res.text();
  let ack = extractXmlTag(text, 'Ack') || 'Failure';

  // 2. If item is an Auction format, try ReviseItem
  if (ack !== 'Success' && ack !== 'Warning') {
    res = await fetchWithTimeout(tradingEndpoint, {
      method: 'POST',
      headers: {
        'X-EBAY-API-SITEID': '0',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
        'X-EBAY-API-CALL-NAME': 'ReviseItem',
        'X-EBAY-API-IAF-TOKEN': accessToken,
        'Content-Type': 'text/xml'
      },
      body: makeXml('ReviseItem')
    }, 15000);
    text = await res.text();
    ack = extractXmlTag(text, 'Ack') || 'Failure';
  }

  const errMsg = extractXmlTag(text, 'LongMessage') ||
                 extractXmlTag(text, 'ShortMessage') || null;

  if (ack === 'Success' || ack === 'Warning') {
    return { success: true, message: `SKU '${cleanSku}' successfully pushed to eBay listing #${cleanId}`, ack };
  } else {
    throw new Error(errMsg || `eBay returned Ack=${ack} when updating SKU`);
  }
}

/**
 * Updates the Custom Label (SKU) on an existing eBay listing through the Sell Inventory API.
 * Ensures a Sell Inventory offer exists (single-listing bulk migration when missing), blocks SKU
 * collisions with another listing or inventory item, copies the inventory item to the new SKU,
 * and reassigns the offer SKU. Falls back to Trading only for unmigrated/ineligible listings
 * while EBAY_TRADING_READ_FALLBACK is enabled.
 *
 * @returns {Promise<{ success: boolean, message?: string, ack?: string, inventory_sku?: string, offer_id?: string }>}
 */
export async function updateEbayListingSku(env, accessToken, listingId, sku, currentSkuHint = null) {
  const cleanId = String(listingId).replace(/[^0-9]/g, '');
  if (!cleanId) throw new Error('Invalid eBay Listing ID');
  const cleanSku = String(sku || '').trim().slice(0, 50);
  if (!cleanSku) throw new Error('SKU cannot be empty');

  let offer = await resolveOfferForListing(env, accessToken, cleanId, { skuHint: currentSkuHint });
  if (!offer.offerId) {
    const migrateResults = await bulkMigrateListings(env, accessToken, [cleanId]);
    const entry = migrateResults[0] || null;
    if (entry && (entry.status === 'SUCCESS' || entry.status === 'WARNING')) {
      offer = await resolveOfferForListing(env, accessToken, cleanId, { skuHint: entry.sku || currentSkuHint || null });
    }
    if (!offer.offerId) {
      if (isEbayTradingReadFallbackEnabled(env)) {
        return updateEbayListingSkuViaTrading(env, accessToken, listingId, sku);
      }
      const reason = entry?.message || 'no Sell Inventory offer exists and migration was rejected';
      const err = new Error(`Listing #${cleanId} cannot be updated through the eBay Sell Inventory API (${reason}). Auction, variation, or ineligible listings cannot be revised.`);
      err.statusCode = 409;
      err.code = 'EBAY_LISTING_NOT_MIGRATED';
      throw err;
    }
  }

  const currentInventorySku = String(offer.sku || currentSkuHint || '').trim();
  if (currentInventorySku === cleanSku) {
    return {
      success: true,
      message: `SKU '${cleanSku}' is already set on eBay listing #${cleanId}`,
      ack: 'Success',
      inventory_sku: cleanSku,
      offer_id: offer.offerId
    };
  }

  // Collision guard: never overwrite an inventory item or offer that belongs to another listing
  const existingOffers = await getInventoryOffersBySku(env, accessToken, cleanSku);
  const otherListing = existingOffers.find(o => {
    const lid = String(o?.listing?.listingId || o?.listingId || '').trim();
    return lid && lid !== cleanId;
  }) || null;
  if (otherListing) {
    const ownerId = String(otherListing?.listing?.listingId || otherListing?.listingId || '').trim();
    const err = new Error(`SKU '${cleanSku}' is already used by another eBay listing (#${ownerId}). Choose a different SKU.`);
    err.statusCode = 409;
    err.code = 'EBAY_SKU_CONFLICT';
    throw err;
  }
  const existingItem = await getInventoryItemBySku(env, accessToken, cleanSku);
  if (existingItem) {
    const err = new Error(`SKU '${cleanSku}' already exists as an eBay inventory item. Choose a different SKU.`);
    err.statusCode = 409;
    err.code = 'EBAY_SKU_CONFLICT';
    throw err;
  }

  const sourceItem = currentInventorySku ? await getInventoryItemBySku(env, accessToken, currentInventorySku) : null;
  if (!sourceItem) {
    const err = new Error(`eBay inventory item for SKU '${currentInventorySku || 'unknown'}' was not found. Run Sync or migrate the listing first.`);
    err.statusCode = 404;
    err.code = 'EBAY_INVENTORY_ITEM_NOT_FOUND';
    throw err;
  }
  const copiedItem = { ...sourceItem };
  delete copiedItem.sku;
  await createOrReplaceInventoryItem(env, accessToken, cleanSku, copiedItem);

  try {
    await updateOffer(env, accessToken, offer.offerId, { sku: cleanSku });
  } catch (e) {
    // Compensating cleanup: delete the copied inventory item when the offer reassignment fails
    try {
      const deleteUrl = `${getEbayApiBase(env)}/sell/inventory/v1/inventory_item/${encodeURIComponent(cleanSku)}`;
      await fetchWithTimeout(deleteUrl, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' }
      }, DEFAULT_EXTERNAL_TIMEOUT_MS);
    } catch (_) {}
    if (isEbayTradingReadFallbackEnabled(env)) {
      return updateEbayListingSkuViaTrading(env, accessToken, listingId, sku);
    }
    throw e;
  }

  return {
    success: true,
    message: `SKU '${cleanSku}' successfully pushed to eBay listing #${cleanId}`,
    ack: 'Success',
    inventory_sku: cleanSku,
    offer_id: offer.offerId
  };
}

/**
 * Updates the Buy-It-Now or Start Price on an active eBay listing via the eBay Trading API
 * (ReviseFixedPriceItem / ReviseItem).
 *
 * @param {object} env
 * @param {string} accessToken
 * @param {string} listingId - 12-digit numeric eBay Item ID
 * @param {number|string} newPrice - Target price in USD
 * @returns {Promise<{ success: boolean, message?: string, ack?: string, price: string }>}
 */
async function updateEbayListingPriceViaTrading(env, accessToken, listingId, newPrice) {
  const cleanId = String(listingId).replace(/[^0-9]/g, '');
  if (!cleanId) throw new Error('Invalid eBay Listing ID');
  const numPrice = Number(newPrice);
  if (isNaN(numPrice) || numPrice <= 0) throw new Error('Price must be a positive number');
  const formattedPrice = numPrice.toFixed(2);

  const isSandbox = isEbaySandbox(env);
  const tradingEndpoint = isSandbox
    ? 'https://api.sandbox.ebay.com/ws/api.dll'
    : 'https://api.ebay.com/ws/api.dll';

  const makePriceXml = (callName) => `<?xml version="1.0" encoding="utf-8"?>
<${callName}Request xmlns="urn:ebay:apis:eBLBaseComponents">
  <RequesterCredentials>
    <eBayAuthToken>${xmlEscape(accessToken)}</eBayAuthToken>
  </RequesterCredentials>
  <ErrorLanguage>en_US</ErrorLanguage>
  <WarningLevel>High</WarningLevel>
  <Item>
    <ItemID>${xmlEscape(cleanId)}</ItemID>
    <StartPrice currencyID="USD">${formattedPrice}</StartPrice>
  </Item>
</${callName}Request>`;

  // 1. Try ReviseFixedPriceItem first
  let res = await fetchWithTimeout(tradingEndpoint, {
    method: 'POST',
    headers: {
      'X-EBAY-API-SITEID': '0',
      'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
      'X-EBAY-API-CALL-NAME': 'ReviseFixedPriceItem',
      'X-EBAY-API-IAF-TOKEN': accessToken,
      'Content-Type': 'text/xml'
    },
    body: makePriceXml('ReviseFixedPriceItem')
  }, 15000);

  let text = await res.text();
  let ack = extractXmlTag(text, 'Ack') || 'Failure';

  // 2. Fallback to ReviseItem if listing format is auction
  if (ack !== 'Success' && ack !== 'Warning') {
    res = await fetchWithTimeout(tradingEndpoint, {
      method: 'POST',
      headers: {
        'X-EBAY-API-SITEID': '0',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
        'X-EBAY-API-CALL-NAME': 'ReviseItem',
        'X-EBAY-API-IAF-TOKEN': accessToken,
        'Content-Type': 'text/xml'
      },
      body: makePriceXml('ReviseItem')
    }, 15000);
    text = await res.text();
    ack = extractXmlTag(text, 'Ack') || 'Failure';
  }

  const errMsg = extractXmlTag(text, 'LongMessage') ||
                 extractXmlTag(text, 'ShortMessage') || null;

  if (ack === 'Success' || ack === 'Warning') {
    return { success: true, message: `Price successfully updated to $${formattedPrice} on eBay listing #${cleanId}`, ack, price: formattedPrice };
  } else {
    throw new Error(errMsg || `eBay returned Ack=${ack} when revising price`);
  }
}

/**
 * Updates the Buy-It-Now / listing price on an active eBay listing through the Sell Inventory API
 * by updating pricingSummary.price on the offer. Resolves the offer from D1 / getOffers by SKU,
 * migrating a single legacy listing when needed. Falls back to Trading only for unmigrated or
 * ineligible listings while EBAY_TRADING_READ_FALLBACK is enabled.
 *
 * @returns {Promise<{ success: boolean, message?: string, ack?: string, price: string, offer_id?: string }>}
 */
export async function updateEbayListingPrice(env, accessToken, listingId, newPrice, skuHint = null) {
  const cleanId = String(listingId).replace(/[^0-9]/g, '');
  if (!cleanId) throw new Error('Invalid eBay Listing ID');
  const numPrice = Number(newPrice);
  if (isNaN(numPrice) || numPrice <= 0) throw new Error('Price must be a positive number');
  const formattedPrice = numPrice.toFixed(2);

  let offer = await resolveOfferForListing(env, accessToken, cleanId, { skuHint });
  if (!offer.offerId) {
    const migrateResults = await bulkMigrateListings(env, accessToken, [cleanId]);
    const entry = migrateResults[0] || null;
    if (entry && (entry.status === 'SUCCESS' || entry.status === 'WARNING')) {
      offer = await resolveOfferForListing(env, accessToken, cleanId, { skuHint: entry.sku || skuHint || null });
    }
    if (!offer.offerId) {
      if (isEbayTradingReadFallbackEnabled(env)) {
        return updateEbayListingPriceViaTrading(env, accessToken, listingId, newPrice);
      }
      const reason = entry?.message || 'no Sell Inventory offer exists and migration was rejected';
      const err = new Error(`Listing #${cleanId} cannot be repriced through the eBay Sell Inventory API (${reason}). Auction, variation, or ineligible listings cannot be revised.`);
      err.statusCode = 409;
      err.code = 'EBAY_LISTING_NOT_MIGRATED';
      throw err;
    }
  }

  await updateOffer(env, accessToken, offer.offerId, {
    pricingSummary: { price: { currency: 'USD', value: formattedPrice } }
  });

  return {
    success: true,
    message: `Price successfully updated to $${formattedPrice} on eBay listing #${cleanId}`,
    ack: 'Success',
    price: formattedPrice,
    offer_id: offer.offerId
  };
}

/**
 * Creates a new fixed-price Buy-It-Now listing on eBay via Trading API (AddFixedPriceItem).
 *
 * @param {object} env - Cloudflare Worker env
 * @param {string} accessToken - eBay user OAuth access token
 * @param {object} listingData - Listing parameters:
 *   - title: string (max 80 chars)
 *   - descriptionHtml: string (HTML body)
 *   - price: number|string
 *   - sku?: string
 *   - categoryId?: string
 *   - conditionId?: string|number
 *   - condition?: string
 *   - imageUrl?: string (or pictureUrls?: string[])
 *   - isFreeShipping?: boolean
 *   - buyerShippingCost?: number
 *   - postalCode?: string
 *   - quantity?: number
 *   - brand?: string
 *   - specifics?: Array<{ name: string, value: string }> | object
 * @returns {Promise<{ success: boolean, listing_id: string, ebay_url: string, price: string, title: string, ack: string }>}
 */
/**
 * Truncates a raw listing title to eBay's 80-character limit at word boundaries.
 */
function normalizeTradingTitle(rawTitle) {
  let title = String(rawTitle || '').trim();
  if (title.length > 80) {
    const truncated = title.substring(0, 80);
    const lastSpace = truncated.lastIndexOf(' ');
    title = (lastSpace > 40 ? truncated.substring(0, lastSpace) : truncated).trim();
  }
  return title;
}

/**
 * Resolves numeric eBay ConditionID from explicit ID or human-readable condition text.
 */
export function resolveEbayConditionId(explicitId, conditionText) {
  if (explicitId) return String(explicitId);
  const c = String(conditionText || '').toLowerCase();
  if (
    c.includes('authentic used') ||
    c.includes('game-used') ||
    c.includes('game used') ||
    c.includes('game-worn') ||
    c.includes('game worn') ||
    c.includes('stage-played') ||
    c.includes('stage played') ||
    c.includes('stage-used') ||
    c.includes('actual played') ||
    c === 'used'
  ) {
    return '3000';
  }
  if (c.includes('like new') || c.includes('near mint') || c.includes('mint')) {
    return '2750';
  }
  if (c.includes('brand new') || c === 'new' || c.includes('unopened') || c.includes('in box')) {
    return '1000';
  }
  if (c.includes('open box')) return '1500';
  if (c.includes('very good')) return '4000';
  if (c.includes('good')) return '5000';
  if (c.includes('acceptable')) return '6000';
  if (c.includes('part') || c.includes('repair')) return '7000';
  return c.includes('used') ? '3000' : '1000';
}

/**
 * Builds ItemSpecifics XML from core listing attributes and custom specifics pairs.
 */
function resolveEbayObjectType(listingData = {}) {
  const explicit = String(listingData.objectType || listingData.object_type || '').trim();
  if (explicit) return explicit;

  const text = `${listingData.productType || ''} ${listingData.title || ''} ${listingData.category || ''}`;
  const patterns = [
    [/\bjersey\b/i, 'Jersey'],
    [/\b(?:guitar|pickguard)\b/i, 'Guitar'],
    [/\bhelmet\b/i, 'Helmet'],
    [/\b(?:photo|photograph|8x10|11x14|16x20)\b/i, 'Photo'],
    [/\bfootball\b/i, 'Football'],
    [/\bbasketball\b/i, 'Basketball'],
    [/\bbaseball\b/i, 'Baseball'],
    [/\bbat\b/i, 'Bat'],
    [/\bpuck\b/i, 'Puck'],
    [/\b(?:trading\s*card|card)\b/i, 'Trading Card'],
    [/\b(?:poster|print|lithograph)\b/i, 'Poster'],
    [/\b(?:vinyl|record|lp|album)\b/i, 'Record'],
    [/\bcd\b/i, 'CD'],
    [/\b(?:hat|cap)\b/i, 'Hat'],
    [/\bglove\b/i, 'Glove'],
    [/\bdrumhead\b/i, 'Drumhead'],
    [/\bbook\b/i, 'Book'],
    [/\bmagazine\b/i, 'Magazine'],
    [/\b(?:funko|figure)\b/i, 'Figure']
  ];
  for (const [re, label] of patterns) {
    if (re.test(text)) return label;
  }

  const pt = String(listingData.productType || '').trim();
  if (pt && !/^(?:general|memorabilia|autographs?|collectibles?|other)$/i.test(pt)) {
    return pt;
  }
  if (listingData.authenticator || /\b(?:signed|autograph|autographed)\b/i.test(text)) {
    return 'Other';
  }
  return '';
}

function buildEbayItemSpecificsList(listingData = {}, cleanSku = '') {
  const specificsList = [];
  const brandVal = listingData.brand || 'Unbranded';
  specificsList.push({ name: 'Brand', value: brandVal });
  if (cleanSku) specificsList.push({ name: 'MPN', value: cleanSku });
  if (listingData.productType) specificsList.push({ name: 'Type', value: listingData.productType });
  const objectType = resolveEbayObjectType(listingData);
  if (objectType) specificsList.push({ name: 'Object Type', value: objectType });
  if (listingData.sport) specificsList.push({ name: 'Sport', value: listingData.sport });
  if (listingData.athlete) specificsList.push({ name: 'Player/Athlete', value: listingData.athlete });
  if (listingData.team) specificsList.push({ name: 'Team', value: listingData.team });
  if (listingData.size) specificsList.push({ name: 'Size', value: listingData.size });
  if (listingData.authenticator) {
    specificsList.push({ name: 'Autograph Authentication', value: listingData.authenticator });
    specificsList.push({ name: 'Professional Grader', value: listingData.authenticator });
  }
  if (listingData.authType) specificsList.push({ name: 'Autograph Format', value: listingData.authType });
  if (listingData.certNumber) specificsList.push({ name: 'Certification Number', value: String(listingData.certNumber) });
  if (listingData.framingStatus && listingData.framingStatus !== 'Unframed') {
    specificsList.push({ name: 'Framed', value: /^framed/i.test(listingData.framingStatus) ? 'Yes' : listingData.framingStatus });
  }
  if (listingData.color) specificsList.push({ name: 'Color', value: listingData.color });
  if (listingData.inkColor) specificsList.push({ name: 'Ink Color', value: listingData.inkColor });
  if (listingData.cardYear) specificsList.push({ name: 'Season', value: String(listingData.cardYear) });
  if (listingData.cardNumber) specificsList.push({ name: 'Card Number', value: String(listingData.cardNumber) });
  if (listingData.cardGrade) specificsList.push({ name: 'Grade', value: String(listingData.cardGrade) });

  if (Array.isArray(listingData.specifics)) {
    for (const spec of listingData.specifics) {
      if (spec?.name && spec?.value) {
        if (!specificsList.some(s => s.name.toLowerCase() === spec.name.toLowerCase())) {
          specificsList.push({ name: spec.name, value: spec.value });
        }
      } else if (spec?.label && spec?.value) {
        if (!specificsList.some(s => s.name.toLowerCase() === spec.label.toLowerCase())) {
          specificsList.push({ name: spec.label, value: spec.value });
        }
      }
    }
  } else if (listingData.specifics && typeof listingData.specifics === 'object') {
    for (const [k, v] of Object.entries(listingData.specifics)) {
      if (k && v && !specificsList.some(s => s.name.toLowerCase() === k.toLowerCase())) {
        specificsList.push({ name: k, value: String(v) });
      }
    }
  }

  return specificsList;
}

function buildEbayItemSpecificsXml(listingData = {}, cleanSku = '') {
  const specificsList = buildEbayItemSpecificsList(listingData, cleanSku);
  if (specificsList.length === 0) return '';
  return `
    <ItemSpecifics>
      ${specificsList.map(s => `<NameValueList><Name>${xmlEscape(s.name)}</Name><Value>${xmlEscape(s.value)}</Value></NameValueList>`).join('\n      ')}
    </ItemSpecifics>`;
}

/**
 * Extracts the highest-severity Trading API ErrorCode and LongMessage from XML response.
 */
function extractTradingApiError(xmlText, fallbackMsg) {
  const errBlocks = xmlText.match(/<Errors[\s>][\s\S]*?<\/Errors>/gi) || [];
  let chosenBlock = errBlocks.find(b => /<SeverityCode>\s*Error\s*<\/SeverityCode>/i.test(b)) || errBlocks[0] || xmlText;
  const errCode = extractXmlTag(chosenBlock, 'ErrorCode') || extractXmlTag(xmlText, 'ErrorCode');
  const errMsg = extractXmlTag(chosenBlock, 'LongMessage') ||
                 extractXmlTag(chosenBlock, 'ShortMessage') ||
                 extractXmlTag(xmlText, 'LongMessage') ||
                 extractXmlTag(xmlText, 'ShortMessage') ||
                 fallbackMsg;
  return { errCode, errMsg };
}

/**
 * Resolves Business Policies (Shipping, Return, Payment) via eBay Sell Account API.
 * Returns null if seller is not opted into Business Policies or policies are incomplete.
 */
async function resolveSellerBusinessProfiles(env, accessToken, { isFreeShipping, buyerShippingCost }) {
  const restBase = getEbayApiBase(env);
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
    'Content-Type': 'application/json'
  };

  try {
    const [fulfillRes, returnRes, paymentRes] = await Promise.allSettled([
      fetchWithTimeout(`${restBase}/sell/account/v1/fulfillment_policy?marketplace_id=EBAY_US`, { headers }, 6000),
      fetchWithTimeout(`${restBase}/sell/account/v1/return_policy?marketplace_id=EBAY_US`, { headers }, 6000),
      fetchWithTimeout(`${restBase}/sell/account/v1/payment_policy?marketplace_id=EBAY_US`, { headers }, 6000)
    ]);

    const parseJsonSafe = async (settled) => {
      if (settled.status !== 'fulfilled' || !settled.value?.ok) return null;
      const text = await settled.value.text().catch(() => '');
      if (!text || text.trim().startsWith('<')) return null;
      try { return JSON.parse(text); } catch (_) { return null; }
    };

    const [fulfillData, returnData, paymentData] = await Promise.all([
      parseJsonSafe(fulfillRes),
      parseJsonSafe(returnRes),
      parseJsonSafe(paymentRes)
    ]);

    const excludeMotorsOnly = (list) => {
      const filtered = (list || []).filter(p => !(p.categoryTypes || []).every(c => c.name === 'MOTORS_VEHICLES'));
      return filtered.length > 0 ? filtered : (list || []);
    };

    const fulfillPolicies = excludeMotorsOnly(fulfillData?.fulfillmentPolicies);
    const returnPolicies = excludeMotorsOnly(returnData?.returnPolicies);
    const paymentPolicies = excludeMotorsOnly(paymentData?.paymentPolicies);

    if (fulfillPolicies.length === 0 || returnPolicies.length === 0 || paymentPolicies.length === 0) {
      return null;
    }

    // Filter out freight-only fulfillment policies and locate domestic option
    const domesticPolicies = fulfillPolicies.filter(p =>
      !p.freightShipping &&
      (p.shippingOptions || []).some(o => o.optionType === 'DOMESTIC')
    );
    const candidateFulfill = domesticPolicies.length > 0 ? domesticPolicies : fulfillPolicies;

    const getDomesticOption = (p) => (p.shippingOptions || []).find(o => o.optionType === 'DOMESTIC') || p.shippingOptions?.[0];
    const getFirstServiceCost = (p) => {
      const dom = getDomesticOption(p);
      const svc = dom?.shippingServices?.[0];
      if (!svc) return null;
      if (svc.freeShipping === true) return 0;
      const val = parseFloat(svc.shippingCost?.value);
      return Number.isFinite(val) ? val : null;
    };
    const isFlatRate = (p) => getDomesticOption(p)?.costType === 'FLAT_RATE';

    let chosenFulfill = null;
    if (isFreeShipping) {
      chosenFulfill = candidateFulfill.find(p => {
        const dom = getDomesticOption(p);
        const svc = dom?.shippingServices?.[0];
        return svc?.freeShipping === true || getFirstServiceCost(p) === 0 || /\bfree\b/i.test(p.name || '');
      });
    } else if (buyerShippingCost > 0) {
      const targetStr = `$${Number(buyerShippingCost).toFixed(2)}`;
      chosenFulfill = candidateFulfill.find(p => {
        const cost = getFirstServiceCost(p);
        return isFlatRate(p) && ((cost != null && Math.abs(cost - buyerShippingCost) <= 0.05) || (p.name || '').includes(targetStr));
      });
    }

    if (!chosenFulfill) {
      chosenFulfill = candidateFulfill.find(p => isFlatRate(p) && (p.categoryTypes || []).some(c => c.default))
        || candidateFulfill.find(p => isFlatRate(p))
        || candidateFulfill.find(p => (p.categoryTypes || []).some(c => c.default))
        || candidateFulfill[0];
    }

    const chosenReturn = returnPolicies.find(p => (p.categoryTypes || []).some(c => c.default)) || returnPolicies[0];
    const chosenPayment = paymentPolicies.find(p => p.immediatePay === true && (p.categoryTypes || []).some(c => c.default))
      || paymentPolicies.find(p => p.immediatePay === true)
      || paymentPolicies.find(p => (p.categoryTypes || []).some(c => c.default))
      || paymentPolicies[0];

    if (!chosenFulfill?.fulfillmentPolicyId || !chosenReturn?.returnPolicyId || !chosenPayment?.paymentPolicyId) {
      return null;
    }

    const domOpt = getDomesticOption(chosenFulfill);
    return {
      shipping: {
        id: chosenFulfill.fulfillmentPolicyId,
        name: chosenFulfill.name || 'Default Shipping',
        isCalculated: domOpt?.costType === 'CALCULATED'
      },
      returnPolicy: {
        id: chosenReturn.returnPolicyId,
        name: chosenReturn.name || 'Default Returns'
      },
      payment: {
        id: chosenPayment.paymentPolicyId,
        name: chosenPayment.name || 'Default Payment'
      }
    };
  } catch (e) {
    console.warn('[tokenHelper] Business Policies lookup fallback:', e.message || e);
    return null;
  }
}

/**
 * Queries eBay Trading API GeteBayDetails for a currently active domestic Flat-rate ShippingService.
 */
async function discoverTradingFlatShippingService(tradingEndpoint, accessToken) {
  try {
    const detailsXml = `<?xml version="1.0" encoding="utf-8"?>
<GeteBayDetailsRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <RequesterCredentials>
    <eBayAuthToken>${xmlEscape(accessToken)}</eBayAuthToken>
  </RequesterCredentials>
  <DetailName>ShippingServiceDetails</DetailName>
</GeteBayDetailsRequest>`;

    const res = await fetchWithTimeout(tradingEndpoint, {
      method: 'POST',
      headers: {
        'X-EBAY-API-SITEID': '0',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
        'X-EBAY-API-CALL-NAME': 'GeteBayDetails',
        'X-EBAY-API-IAF-TOKEN': accessToken,
        'Content-Type': 'text/xml'
      },
      body: detailsXml
    }, 10000);

    if (!res.ok) return null;
    const xml = await res.text();
    const blocks = xml.match(/<ShippingServiceDetails[\s>][\s\S]*?<\/ShippingServiceDetails>/gi) || [];
    const candidates = [];
    for (const b of blocks) {
      const valid = /<ValidForSellingFlow>\s*true\s*<\/ValidForSellingFlow>/i.test(b);
      const isIntl = /<InternationalService>\s*true\s*<\/InternationalService>/i.test(b);
      const isFlat = /<ServiceType>\s*Flat\s*<\/ServiceType>/i.test(b);
      if (!valid || isIntl || !isFlat) continue;
      const code = extractXmlTag(b, 'ShippingService');
      const desc = extractXmlTag(b, 'Description') || '';
      if (code) candidates.push({ code, desc });
    }
    if (candidates.length === 0) return null;
    const preferred =
      candidates.find(c => /ground\s*advantage/i.test(c.desc) || c.code === 'USPSGroundAdvantage') ||
      candidates.find(c => c.code === 'ShippingMethodStandard') ||
      candidates.find(c => c.code === 'USPSPriority') ||
      candidates.find(c => c.code === 'USPSParcel') ||
      candidates[0];
    return preferred.code;
  } catch (_) {
    return null;
  }
}

/**
 * Revises an existing active eBay listing via Trading API (ReviseFixedPriceItem / ReviseItem).
 * Preserves existing live photos and shipping configuration unless explicitly requested.
 *
 * @param {object} env - Cloudflare Worker env
 * @param {string} accessToken - eBay user OAuth access token
 * @param {string} listingId - Existing 12-digit eBay ItemID
 * @param {object} listingData - Updated listing fields
 * @returns {Promise<{ success: boolean, action: string, listing_id: string, ebay_url: string, price: string, title: string, ack: string }>}
 */
async function reviseEbayListingViaTrading(env, accessToken, listingId, listingData = {}) {
  if (!accessToken) throw new Error('eBay access token is required');
  const cleanId = String(listingId || '').replace(/[^0-9]/g, '');
  if (!cleanId) throw new Error('Invalid eBay Listing ID');

  const title = listingData.title ? normalizeTradingTitle(listingData.title) : '';
  const numPrice = listingData.price != null ? Number(listingData.price) : null;
  if (numPrice !== null && (isNaN(numPrice) || numPrice <= 0)) {
    throw new Error('Listing price must be a positive number');
  }
  const formattedPrice = numPrice !== null ? numPrice.toFixed(2) : null;
  const cleanSku = String(listingData.sku || '').trim().slice(0, 50);

  const rawHtml = listingData.descriptionHtml || listingData.htmlBody || listingData.description || '';
  const cleanCdataHtml = rawHtml ? String(rawHtml).replace(/\]\]>/g, ']]&gt;') : '';

  const titleXml = title ? `<Title>${xmlEscape(title)}</Title>` : '';
  const descXml = cleanCdataHtml ? `<Description><![CDATA[${cleanCdataHtml}]]></Description>` : '';
  const priceXml = formattedPrice ? `<StartPrice currencyID="USD">${formattedPrice}</StartPrice>` : '';
  const conditionXml = (listingData.conditionId || listingData.condition)
    ? `<ConditionID>${resolveEbayConditionId(listingData.conditionId, listingData.condition)}</ConditionID>`
    : '';
  const explicitCategoryId = String(listingData.categoryId || listingData.category_id || '').trim();
  const categoryXml = explicitCategoryId
    ? `<PrimaryCategory><CategoryID>${xmlEscape(explicitCategoryId)}</CategoryID></PrimaryCategory>`
    : '';
  const skuXml = cleanSku ? `<SKU>${xmlEscape(cleanSku)}</SKU>` : '';
  const specificsXml = buildEbayItemSpecificsXml(listingData, cleanSku);

  const isSandbox = isEbaySandbox(env);
  const tradingEndpoint = isSandbox
    ? 'https://api.sandbox.ebay.com/ws/api.dll'
    : 'https://api.ebay.com/ws/api.dll';

  const buildReviseXml = (callName, includeSpecifics = true) => `<?xml version="1.0" encoding="utf-8"?>
<${callName}Request xmlns="urn:ebay:apis:eBLBaseComponents">
  <RequesterCredentials>
    <eBayAuthToken>${xmlEscape(accessToken)}</eBayAuthToken>
  </RequesterCredentials>
  <ErrorLanguage>en_US</ErrorLanguage>
  <WarningLevel>High</WarningLevel>
  <Item>
    <ItemID>${xmlEscape(cleanId)}</ItemID>
    ${titleXml}
    ${descXml}
    ${priceXml}
    ${conditionXml}
    ${categoryXml}
    ${skuXml}${includeSpecifics ? specificsXml : ''}
  </Item>
</${callName}Request>`;

  const sendReviseCall = async (callName, includeSpecifics = true) => {
    const r = await fetchWithTimeout(tradingEndpoint, {
      method: 'POST',
      headers: {
        'X-EBAY-API-SITEID': '0',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
        'X-EBAY-API-CALL-NAME': callName,
        'X-EBAY-API-IAF-TOKEN': accessToken,
        'Content-Type': 'text/xml'
      },
      body: buildReviseXml(callName, includeSpecifics)
    }, 20000);
    const bodyText = await r.text();
    return { text: bodyText, ack: extractXmlTag(bodyText, 'Ack') || 'Failure' };
  };

  let activeCallName = 'ReviseFixedPriceItem';
  let { text, ack } = await sendReviseCall(activeCallName, true);

  // Fallback to ReviseItem if existing listing is an Auction-format item
  if (ack !== 'Success' && ack !== 'Warning') {
    const firstErr = extractTradingApiError(text, '');
    if (/auction|fixed\s*price|ReviseItem/i.test(firstErr.errMsg || '')) {
      activeCallName = 'ReviseItem';
      ({ text, ack } = await sendReviseCall(activeCallName, true));
    }
  }

  // If a category-specific required ItemSpecific (e.g. 21919303) is still rejected,
  // retry without <ItemSpecifics> so the existing live eBay specifics are preserved.
  if (ack !== 'Success' && ack !== 'Warning' && specificsXml) {
    const specErr = extractTradingApiError(text, '');
    if (String(specErr.errCode) === '21919303') {
      ({ text, ack } = await sendReviseCall(activeCallName, false));
    }
  }

  if (ack === 'Success' || ack === 'Warning') {
    const returnedId = extractXmlTag(text, 'ItemID') || cleanId;
    return {
      success: true,
      action: 'revised',
      listing_id: returnedId,
      ebay_url: `https://www.ebay.com/itm/${returnedId}`,
      price: formattedPrice || '',
      title: title,
      ack
    };
  }

  const { errCode, errMsg } = extractTradingApiError(text, 'eBay returned an unknown error revising listing');
  const err = new Error(`[eBay ${errCode || 'Error'}] ${errMsg}`);
  err.ebayErrorCode = errCode;
  throw err;
}

/**
 * Merges listing revisions into the existing Sell Inventory item and replaces it by SKU.
 * Retries without product.aspects when eBay rejects a category-specific aspect payload.
 */
async function updateInventoryItemForRevise(env, accessToken, inventorySku, { title, descriptionHtml, pictureUrls, quantity, conditionEnum, aspects }) {
  const existing = await getInventoryItemBySku(env, accessToken, inventorySku);
  if (!existing) {
    const err = new Error(`eBay inventory item for SKU '${inventorySku}' was not found. Run Sync or migrate the listing first.`);
    err.statusCode = 404;
    err.code = 'EBAY_INVENTORY_ITEM_NOT_FOUND';
    throw err;
  }

  const existingProduct = existing.product || {};
  const mergedProduct = { ...existingProduct };
  if (title) mergedProduct.title = title;
  if (descriptionHtml) mergedProduct.description = descriptionHtml;
  if (Array.isArray(pictureUrls) && pictureUrls.length > 0) mergedProduct.imageUrls = pictureUrls.slice(0, 24);
  if (aspects && Object.keys(aspects).length > 0) {
    mergedProduct.aspects = { ...(existingProduct.aspects || {}), ...aspects };
  }

  const payload = { ...existing, product: mergedProduct };
  delete payload.sku;
  if (conditionEnum) payload.condition = conditionEnum;
  if (quantity != null) {
    payload.availability = {
      ...(existing.availability || {}),
      shipToLocationAvailability: {
        ...(existing.availability?.shipToLocationAvailability || {}),
        quantity
      }
    };
  }

  try {
    await createOrReplaceInventoryItem(env, accessToken, inventorySku, payload);
  } catch (e) {
    const hasAspects = Boolean(mergedProduct.aspects && Object.keys(mergedProduct.aspects).length > 0);
    if (hasAspects && /aspect/i.test(e?.message || '')) {
      const retryPayload = { ...payload, product: { ...mergedProduct } };
      delete retryPayload.product.aspects;
      await createOrReplaceInventoryItem(env, accessToken, inventorySku, retryPayload);
      return;
    }
    throw e;
  }
}

/**
 * Revises an existing active eBay listing through the Sell Inventory API: updates the inventory
 * item (title, description, aspects, condition, images, quantity) and the offer (price,
 * description, quantity, category). Migrates a single legacy listing when no offer exists.
 * Falls back to Trading only for unmigrated or ineligible listings while
 * EBAY_TRADING_READ_FALLBACK is enabled.
 *
 * @returns {Promise<{ success: boolean, action: string, listing_id: string, ebay_url: string, price: string, title: string, ack: string, offer_id?: string, inventory_sku?: string }>}
 */
export async function reviseEbayListing(env, accessToken, listingId, listingData = {}) {
  if (!accessToken) throw new Error('eBay access token is required');
  const cleanId = String(listingId || '').replace(/[^0-9]/g, '');
  if (!cleanId) throw new Error('Invalid eBay Listing ID');

  const title = listingData.title ? normalizeTradingTitle(listingData.title) : '';
  const numPrice = listingData.price != null ? Number(listingData.price) : null;
  if (numPrice !== null && (isNaN(numPrice) || numPrice <= 0)) {
    throw new Error('Listing price must be a positive number');
  }
  const formattedPrice = numPrice !== null ? numPrice.toFixed(2) : null;
  const cleanSku = String(listingData.sku || '').trim().slice(0, 50);
  const rawHtml = listingData.descriptionHtml || listingData.htmlBody || listingData.description || '';
  const descriptionHtml = rawHtml ? String(rawHtml) : '';
  const quantity = listingData.quantity != null ? Math.max(1, parseInt(listingData.quantity, 10) || 1) : null;

  let pictureUrls = [];
  if (Array.isArray(listingData.pictureUrls) && listingData.pictureUrls.length > 0) {
    pictureUrls = listingData.pictureUrls.map(u => String(u).trim()).filter(Boolean);
  } else if (listingData.imageUrl || listingData.image_url) {
    pictureUrls = [String(listingData.imageUrl || listingData.image_url).trim()].filter(Boolean);
  }

  let offer = await resolveOfferForListing(env, accessToken, cleanId, { skuHint: cleanSku || null });
  if (!offer.offerId) {
    const migrateResults = await bulkMigrateListings(env, accessToken, [cleanId]);
    const entry = migrateResults[0] || null;
    if (entry && (entry.status === 'SUCCESS' || entry.status === 'WARNING')) {
      offer = await resolveOfferForListing(env, accessToken, cleanId, { skuHint: entry.sku || cleanSku || null });
    }
    if (!offer.offerId) {
      if (isEbayTradingReadFallbackEnabled(env)) {
        return reviseEbayListingViaTrading(env, accessToken, listingId, listingData);
      }
      const reason = entry?.message || 'no Sell Inventory offer exists and migration was rejected';
      const err = new Error(`Listing #${cleanId} cannot be revised through the eBay Sell Inventory API (${reason}). Auction, variation, or ineligible listings cannot be revised.`);
      err.statusCode = 409;
      err.code = 'EBAY_LISTING_NOT_MIGRATED';
      throw err;
    }
  }

  const inventorySku = String(offer.sku || cleanSku || '').trim();
  if (!inventorySku) {
    const err = new Error(`Unable to resolve the eBay inventory SKU for listing #${cleanId}.`);
    err.statusCode = 422;
    err.code = 'EBAY_INVENTORY_SKU_MISSING';
    throw err;
  }

  const conditionEnum = (listingData.conditionId != null || listingData.condition)
    ? resolveInventoryConditionEnum(listingData.conditionId, listingData.condition)
    : null;
  const aspects = buildInventoryAspects(listingData, inventorySku);

  await updateInventoryItemForRevise(env, accessToken, inventorySku, {
    title,
    descriptionHtml,
    pictureUrls,
    quantity,
    conditionEnum,
    aspects
  });

  const explicitCategoryId = String(listingData.categoryId || listingData.category_id || '').trim();
  const offerUpdate = {};
  if (formattedPrice) offerUpdate.pricingSummary = { price: { currency: 'USD', value: formattedPrice } };
  if (descriptionHtml) offerUpdate.listingDescription = descriptionHtml;
  if (quantity != null) offerUpdate.availableQuantity = quantity;
  if (explicitCategoryId) offerUpdate.categoryId = explicitCategoryId;
  if (Object.keys(offerUpdate).length > 0) {
    await updateOffer(env, accessToken, offer.offerId, offerUpdate);
  }

  return {
    success: true,
    action: 'revised',
    listing_id: cleanId,
    ebay_url: `https://www.ebay.com/itm/${cleanId}`,
    price: formattedPrice || '',
    title: title,
    ack: 'Success',
    offer_id: offer.offerId,
    inventory_sku: inventorySku
  };
}

async function suggestEbayLeafCategory(tradingEndpoint, accessToken, query, isSandbox = false) {
  const cleanQuery = String(query || '')
    .replace(/["'🖋️🏆🎸⚾🏈🏀🏒]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
  if (!cleanQuery) return null;

  // 1. Primary: eBay Commerce Taxonomy API (returns guaranteed leaf categories)
  try {
    const taxonomyHost = isSandbox ? 'https://api.sandbox.ebay.com' : 'https://api.ebay.com';
    const taxUrl = `${taxonomyHost}/commerce/taxonomy/v1/category_tree/0/get_category_suggestions?q=${encodeURIComponent(cleanQuery)}`;
    const taxRes = await fetchWithTimeout(taxUrl, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Accept': 'application/json'
      }
    }, 6000);
    if (taxRes.ok) {
      const data = await taxRes.json().catch(() => ({}));
      const suggestions = Array.isArray(data?.categorySuggestions) ? data.categorySuggestions : [];
      for (const s of suggestions) {
        const cid = String(s?.category?.categoryId || '').trim();
        if (cid && /^\d+$/.test(cid)) {
          return cid;
        }
      }
    }
  } catch (_) {}

  // 2. Fallback: Trading API GetSuggestedCategories
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<GetSuggestedCategoriesRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <RequesterCredentials>
    <eBayAuthToken>${xmlEscape(accessToken)}</eBayAuthToken>
  </RequesterCredentials>
  <Query>${xmlEscape(cleanQuery)}</Query>
</GetSuggestedCategoriesRequest>`;
  try {
    const res = await fetchWithTimeout(tradingEndpoint, {
      method: 'POST',
      headers: {
        'X-EBAY-API-SITEID': '0',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
        'X-EBAY-API-CALL-NAME': 'GetSuggestedCategories',
        'X-EBAY-API-IAF-TOKEN': accessToken,
        'Content-Type': 'text/xml'
      },
      body: xml
    }, 6000);
    const text = await res.text();
    const blockMatch = text.match(/<SuggestedCategory>([\s\S]*?)<\/SuggestedCategory>/i);
    if (blockMatch) {
      const catId = extractXmlTag(blockMatch[1], 'CategoryID');
      if (catId && /^\d+$/.test(catId.trim())) {
        return catId.trim();
      }
    }
  } catch (_) {}
  return null;
}

/**
 * Creates a new fixed-price Buy-It-Now listing through the eBay Sell Inventory API:
 * ensure location -> resolve Business Policies -> resolve leaf category -> inventory item ->
 * offer -> publish. Requires a SKU and at least one real image URL.
 *
 * @param {object} env - Cloudflare Worker env
 * @param {string} accessToken - eBay user OAuth access token
 * @param {object} listingData - Listing parameters
 * @returns {Promise<{ success: boolean, action: string, listing_id: string, ebay_url: string, price: string, title: string, ack: string, offer_id: string, inventory_sku: string }>}
 */
export async function createEbayListing(env, accessToken, listingData = {}) {
  if (!accessToken) throw new Error('eBay access token is required');

  const rawTitle = String(listingData.title || '').trim();
  if (!rawTitle) throw new Error('Listing title is required');

  const title = normalizeTradingTitle(rawTitle);

  const numPrice = Number(listingData.price);
  if (isNaN(numPrice) || numPrice <= 0) {
    throw new Error('Listing price must be a positive number');
  }
  const formattedPrice = numPrice.toFixed(2);

  const cleanSku = String(listingData.sku || '').trim().slice(0, 50);
  if (!cleanSku) {
    throw new Error('A SKU is required to publish a listing through the eBay Sell Inventory API');
  }

  // The Sell Inventory API requires at least one real image URL; no placeholder image URL
  let pictureUrls = [];
  if (Array.isArray(listingData.pictureUrls) && listingData.pictureUrls.length > 0) {
    pictureUrls = listingData.pictureUrls.map(u => String(u).trim()).filter(Boolean);
  } else if (listingData.imageUrl || listingData.image_url) {
    pictureUrls = [String(listingData.imageUrl || listingData.image_url).trim()].filter(Boolean);
  }
  if (pictureUrls.length === 0) {
    const imgErr = new Error('At least one item photo is required to publish to eBay. Add an image to this item and try again.');
    imgErr.statusCode = 400;
    imgErr.code = 'EBAY_IMAGES_REQUIRED';
    throw imgErr;
  }

  // Category resolution: explicit id, else Taxonomy leaf suggestion, else local heuristics
  let categoryId = String(listingData.categoryId || listingData.category_id || '').trim();
  if (!categoryId) {
    const isSandbox = isEbaySandbox(env);
    const tradingEndpoint = isSandbox ? 'https://api.sandbox.ebay.com/ws/api.dll' : 'https://api.ebay.com/ws/api.dll';
    categoryId = await suggestEbayLeafCategory(tradingEndpoint, accessToken, `${listingData.category || ''} ${title}`.trim(), isSandbox) || '';
  }
  if (!categoryId) {
    const cat = String(listingData.category || '').toLowerCase();
    const ttl = title.toLowerCase();
    if (cat.includes('card') || ttl.includes('card') || ttl.includes('psa') || ttl.includes('bgs') || ttl.includes('beckett')) {
      categoryId = '213';
    } else if (cat.includes('media') || cat.includes('book') || cat.includes('dvd')) {
      categoryId = '267';
    } else if (cat.includes('electronic') || cat.includes('computer')) {
      categoryId = '9355';
    } else {
      categoryId = '212';
    }
  }

  const descriptionHtml = String(listingData.descriptionHtml || listingData.htmlBody || listingData.description || `<p>${title}</p>`);
  const quantity = Math.max(1, parseInt(listingData.quantity, 10) || 1);

  // Shipping & Policies: Sell Inventory offers require Business Policies
  const parsedShippingCost = Number(listingData.buyerShippingCost);
  const isFreeShipping = Boolean(
    listingData.isFreeShipping ||
    (Number.isFinite(parsedShippingCost) && parsedShippingCost <= 0)
  );
  const sellerProfiles = await resolveSellerBusinessProfiles(env, accessToken, {
    isFreeShipping,
    buyerShippingCost: Number.isFinite(parsedShippingCost) && parsedShippingCost > 0 ? parsedShippingCost : 4.95
  });
  if (!sellerProfiles) {
    const policyErr = new Error('eBay Business Policies are required for Sell Inventory listings. Opt in and create Payment, Return, and Shipping policies in eBay Seller Hub, then retry.');
    policyErr.statusCode = 400;
    policyErr.code = 'EBAY_BUSINESS_POLICIES_REQUIRED';
    throw policyErr;
  }

  // SKU collision pre-check: never overwrite another listing's inventory item
  await ensureSkuNotOwnedByOtherListing(env, accessToken, cleanSku, listingData.ebayListingId || null);

  // Inventory location prerequisite (deterministic key outpost-default)
  const location = await ensureInventoryLocation(env, accessToken, listingData.merchantLocationKey || EBAY_INVENTORY_LOCATION_KEY);
  if (!location.success) {
    const locErr = new Error('eBay inventory location outpost-default is unavailable. Reconnect eBay or verify Seller Hub location settings.');
    locErr.statusCode = location.status || 502;
    locErr.code = 'EBAY_LOCATION_UNAVAILABLE';
    throw locErr;
  }

  const conditionEnum = resolveInventoryConditionEnum(listingData.conditionId, listingData.condition);
  const aspects = buildInventoryAspects(listingData, cleanSku);

  await createOrReplaceInventoryItem(env, accessToken, cleanSku, buildInventoryItemPayload({
    title,
    descriptionHtml,
    pictureUrls,
    quantity,
    conditionEnum,
    aspects
  }));

  const createdOffer = await createOffer(env, accessToken, {
    sku: cleanSku,
    marketplaceId: 'EBAY_US',
    format: 'FIXED_PRICE',
    availableQuantity: quantity,
    categoryId,
    merchantLocationKey: location.key,
    listingDescription: descriptionHtml,
    listingDuration: 'GTC',
    listingPolicies: {
      fulfillmentPaymentPolicyId: sellerProfiles.payment.id,
      fulfillmentShippingPolicyId: sellerProfiles.shipping.id,
      returnPolicyId: sellerProfiles.returnPolicy.id
    },
    pricingSummary: { price: { currency: 'USD', value: formattedPrice } }
  });
  const offerId = createdOffer?.offerId ? String(createdOffer.offerId) : '';
  if (!offerId) {
    throw new Error('eBay did not return an offer ID when creating the Sell Inventory offer');
  }

  const published = await publishOffer(env, accessToken, offerId);
  const itemId = published?.listingId ? String(published.listingId) : '';
  if (!itemId) {
    throw new Error('eBay did not return a listing ID when publishing the Sell Inventory offer');
  }

  return {
    success: true,
    action: 'created',
    listing_id: itemId,
    ebay_url: `https://www.ebay.com/itm/${itemId}`,
    price: formattedPrice,
    title: title,
    ack: 'Success',
    offer_id: offerId,
    inventory_sku: cleanSku
  };
}


/**
 * Creates a new fixed-price Buy-It-Now listing on eBay via Trading API (AddFixedPriceItem).
 * Automatically resolves seller Business Policies (SellerProfiles) when opted in, or uses
 * compliant inline flat-rate shipping with GeteBayDetails fallback on Error 37.
 *
 * @param {object} env - Cloudflare Worker env
 * @param {string} accessToken - eBay user OAuth access token
 * @param {object} listingData - Listing parameters
 * @returns {Promise<{ success: boolean, action: string, listing_id: string, ebay_url: string, price: string, title: string, ack: string }>}
 */
async function createEbayListingViaTrading(env, accessToken, listingData = {}) {
  if (!accessToken) throw new Error('eBay access token is required');

  const rawTitle = String(listingData.title || '').trim();
  if (!rawTitle) throw new Error('Listing title is required');

  const title = normalizeTradingTitle(rawTitle);

  const numPrice = Number(listingData.price);
  if (isNaN(numPrice) || numPrice <= 0) {
    throw new Error('Listing price must be a positive number');
  }
  const formattedPrice = numPrice.toFixed(2);

  const cleanSku = String(listingData.sku || '').trim().slice(0, 50);
  const conditionId = resolveEbayConditionId(listingData.conditionId, listingData.condition);

  const isSandbox = isEbaySandbox(env);
  const tradingEndpoint = isSandbox
    ? 'https://api.sandbox.ebay.com/ws/api.dll'
    : 'https://api.ebay.com/ws/api.dll';

  // Category ID resolution: local category heuristics first; if eBay rejects with Error 87
  // (non-leaf), createEbayListing automatically queries GetSuggestedCategories and retries.
  let categoryId = String(listingData.categoryId || listingData.category_id || '').trim();
  if (!categoryId) {
    const cat = String(listingData.category || '').toLowerCase();
    const ttl = title.toLowerCase();
    if (cat.includes('card') || ttl.includes('card') || ttl.includes('psa') || ttl.includes('bgs') || ttl.includes('beckett')) {
      categoryId = '213';
    } else if (cat.includes('media') || cat.includes('book') || cat.includes('dvd')) {
      categoryId = '267';
    } else if (cat.includes('electronic') || cat.includes('computer')) {
      categoryId = '9355';
    } else {
      categoryId = '212';
    }
  }

  // Picture handling - eBay requires at least one PictureURL
  let pictureUrls = [];
  if (Array.isArray(listingData.pictureUrls) && listingData.pictureUrls.length > 0) {
    pictureUrls = listingData.pictureUrls.map(u => String(u).trim()).filter(Boolean);
  } else if (listingData.imageUrl || listingData.image_url) {
    pictureUrls = [String(listingData.imageUrl || listingData.image_url).trim()];
  }
  if (pictureUrls.length === 0) {
    pictureUrls = ['https://i.ebayimg.com/images/g/fe4AAeSwSO1q8G1~/s-l1600.webp'];
  }

  // Description handling - CDATA with safe closing tag escaping
  const rawHtml = listingData.descriptionHtml || listingData.htmlBody || listingData.description || `<p>${xmlEscape(title)}</p>`;
  const cleanCdataHtml = String(rawHtml).replace(/\]\]>/g, ']]&gt;');

  // Shipping & Policies
  const parsedShippingCost = Number(listingData.buyerShippingCost);
  const isFreeShipping = Boolean(
    listingData.isFreeShipping ||
    (Number.isFinite(parsedShippingCost) && parsedShippingCost <= 0)
  );
  const shippingCost = isFreeShipping
    ? '0.00'
    : (Number.isFinite(parsedShippingCost) && parsedShippingCost > 0 ? parsedShippingCost : 4.95).toFixed(2);
  const postalCode = listingData.postalCode || '30033';
  const itemLocation = listingData.location || 'Decatur, GA';
  const quantity = Math.max(1, parseInt(listingData.quantity, 10) || 1);

  const picturesXml = pictureUrls
    .map(url => `<PictureURL>${xmlEscape(url)}</PictureURL>`)
    .join('\n      ');

  const specificsXml = buildEbayItemSpecificsXml(listingData, cleanSku);
  const skuXml = cleanSku ? `<SKU>${xmlEscape(cleanSku)}</SKU>` : '';

  // Detect seller Business Policies via Account API before building XML
  const sellerProfiles = await resolveSellerBusinessProfiles(env, accessToken, {
    isFreeShipping,
    buyerShippingCost: Number(shippingCost)
  });

  const buildAddXml = ({ useProfiles = Boolean(sellerProfiles), shippingService = 'ShippingMethodStandard', overrideCategoryId = null } = {}) => {
    const policySectionXml = useProfiles && sellerProfiles
      ? `${sellerProfiles.shipping.isCalculated ? `
    <ShippingPackageDetails>
      <MeasurementUnit>English</MeasurementUnit>
      <WeightMajor unit="lbs">1</WeightMajor>
      <WeightMinor unit="oz">0</WeightMinor>
      <PackageDepth>2</PackageDepth>
      <PackageLength>12</PackageLength>
      <PackageWidth>10</PackageWidth>
      <ShippingPackage>PackageThickEnvelope</ShippingPackage>
    </ShippingPackageDetails>` : ''}
    <SellerProfiles>
      <SellerShippingProfile>
        <ShippingProfileID>${xmlEscape(sellerProfiles.shipping.id)}</ShippingProfileID>
        <ShippingProfileName>${xmlEscape(sellerProfiles.shipping.name)}</ShippingProfileName>
      </SellerShippingProfile>
      <SellerReturnProfile>
        <ReturnProfileID>${xmlEscape(sellerProfiles.returnPolicy.id)}</ReturnProfileID>
        <ReturnProfileName>${xmlEscape(sellerProfiles.returnPolicy.name)}</ReturnProfileName>
      </SellerReturnProfile>
      <SellerPaymentProfile>
        <PaymentProfileID>${xmlEscape(sellerProfiles.payment.id)}</PaymentProfileID>
        <PaymentProfileName>${xmlEscape(sellerProfiles.payment.name)}</PaymentProfileName>
      </SellerPaymentProfile>
    </SellerProfiles>`
      : `
    <DispatchTimeMax>1</DispatchTimeMax>
    <ReturnPolicy>
      <ReturnsAcceptedOption>ReturnsAccepted</ReturnsAcceptedOption>
      <RefundOption>MoneyBack</RefundOption>
      <ReturnsWithinOption>Days_30</ReturnsWithinOption>
      <ShippingCostPaidByOption>Buyer</ShippingCostPaidByOption>
    </ReturnPolicy>
    <ShippingDetails>
      <ShippingType>Flat</ShippingType>
      <ShippingServiceOptions>
        <ShippingServicePriority>1</ShippingServicePriority>
        <ShippingService>${xmlEscape(shippingService)}</ShippingService>
        <ShippingServiceCost currencyID="USD">${shippingCost}</ShippingServiceCost>${isFreeShipping ? '\n        <FreeShipping>true</FreeShipping>' : ''}
      </ShippingServiceOptions>
    </ShippingDetails>`;

    return `<?xml version="1.0" encoding="utf-8"?>
<AddFixedPriceItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <RequesterCredentials>
    <eBayAuthToken>${xmlEscape(accessToken)}</eBayAuthToken>
  </RequesterCredentials>
  <ErrorLanguage>en_US</ErrorLanguage>
  <WarningLevel>High</WarningLevel>
  <Item>
    <Title>${xmlEscape(title)}</Title>
    <Description><![CDATA[${cleanCdataHtml}]]></Description>
    <PrimaryCategory>
      <CategoryID>${xmlEscape(overrideCategoryId || categoryId)}</CategoryID>
    </PrimaryCategory>
    <CategoryMappingAllowed>true</CategoryMappingAllowed>
    <StartPrice currencyID="USD">${formattedPrice}</StartPrice>
    <ConditionID>${conditionId}</ConditionID>
    <Country>US</Country>
    <Currency>USD</Currency>
    <AutoPay>true</AutoPay>
    <Location>${xmlEscape(itemLocation)}</Location>
    <ListingDuration>GTC</ListingDuration>
    <ListingType>FixedPriceItem</ListingType>
    <Quantity>${quantity}</Quantity>
    ${skuXml}
    <PictureDetails>
      ${picturesXml}
    </PictureDetails>
    <PostalCode>${xmlEscape(postalCode)}</PostalCode>${policySectionXml}${specificsXml}
  </Item>
</AddFixedPriceItemRequest>`;
  };

  const postAddRequest = async (xmlBody) => {
    const res = await fetchWithTimeout(tradingEndpoint, {
      method: 'POST',
      headers: {
        'X-EBAY-API-SITEID': '0',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
        'X-EBAY-API-CALL-NAME': 'AddFixedPriceItem',
        'X-EBAY-API-IAF-TOKEN': accessToken,
        'Content-Type': 'text/xml'
      },
      body: xmlBody
    }, 20000);
    return res.text();
  };

  let text = await postAddRequest(buildAddXml({ useProfiles: Boolean(sellerProfiles), shippingService: 'ShippingMethodStandard' }));
  let ack = extractXmlTag(text, 'Ack') || 'Failure';
  let itemId = extractXmlTag(text, 'ItemID');

  // Automatic fallback if Error 87 occurs (non-leaf CategoryID)
  if (ack !== 'Success' && ack !== 'Warning') {
    const catErr = extractTradingApiError(text, '');
    if (catErr.errCode === '87' || /not a leaf category/i.test(catErr.errMsg || '')) {
      const suggestedCat = await suggestEbayLeafCategory(tradingEndpoint, accessToken, `${listingData.category || ''} ${title}`, isSandbox);
      const retryCat = (suggestedCat && suggestedCat !== categoryId) ? suggestedCat : '212';
      text = await postAddRequest(buildAddXml({ useProfiles: Boolean(sellerProfiles), shippingService: 'ShippingMethodStandard', overrideCategoryId: retryCat }));
      ack = extractXmlTag(text, 'Ack') || 'Failure';
      itemId = extractXmlTag(text, 'ItemID');
    }
  }

  // Automatic fallback if Error 37 occurs on inline ShippingDetails / ShippingService
  if (ack !== 'Success' && ack !== 'Warning' && !sellerProfiles) {
    const firstErr = extractTradingApiError(text, '');
    if (firstErr.errCode === '37' || /ShippingDetails|ShippingService/i.test(firstErr.errMsg || '')) {
      const discoveredService = await discoverTradingFlatShippingService(tradingEndpoint, accessToken);
      if (discoveredService && discoveredService !== 'ShippingMethodStandard') {
        text = await postAddRequest(buildAddXml({ useProfiles: false, shippingService: discoveredService }));
        ack = extractXmlTag(text, 'Ack') || 'Failure';
        itemId = extractXmlTag(text, 'ItemID');
      }
    }
  } else if (ack !== 'Success' && ack !== 'Warning' && sellerProfiles) {
    const firstErr = extractTradingApiError(text, '');
    if (/SellerProfiles|not opted into business policies/i.test(firstErr.errMsg || '')) {
      text = await postAddRequest(buildAddXml({ useProfiles: false, shippingService: 'ShippingMethodStandard' }));
      ack = extractXmlTag(text, 'Ack') || 'Failure';
      itemId = extractXmlTag(text, 'ItemID');
    }
  }

  if ((ack === 'Success' || ack === 'Warning') && itemId) {
    return {
      success: true,
      action: 'created',
      listing_id: itemId,
      ebay_url: `https://www.ebay.com/itm/${itemId}`,
      price: formattedPrice,
      title: title,
      ack: ack
    };
  }

  const { errCode, errMsg } = extractTradingApiError(text, 'eBay returned an unknown error creating listing');
  const err = new Error(`[eBay ${errCode || 'Error'}] ${errMsg}`);
  err.ebayErrorCode = errCode;
  throw err;
}

/**
 * Fetches recent seller orders from the eBay Fulfillment API (/sell/fulfillment/v1/order).
 * Returns an array of up to limit order objects.
 *
 * @param {object} env
 * @param {string} accessToken
 * @param {number} [limit=100]
 * @returns {Promise<Array<object>>}
 */
export async function fetchEbayRecentOrders(env, accessToken, limit = 100) {
  const isSandbox = isEbaySandbox(env);
  const restBase = isSandbox
    ? 'https://api.sandbox.ebay.com'
    : 'https://api.ebay.com';

  try {
    const res = await fetchWithTimeout(`${restBase}/sell/fulfillment/v1/order?limit=${limit}`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US'
      }
    }, 15000);

    if (res.ok) {
      const data = await res.json();
      return data.orders || [];
    } else {
      const errText = await res.text().catch(() => '');
      console.warn(`[tokenHelper] fetchEbayRecentOrders status ${res.status}:`, errText.slice(0, 200));
    }
  } catch (e) {
    console.warn('[tokenHelper] fetchEbayRecentOrders exception:', e);
  }
  return [];
}

// --- eBay order ID dual-format helpers (migration 0019) ---

/**
 * Trims an eBay order ID value into a comparable string.
 * @param {*} value
 * @returns {string|null}
 */
export function normalizeEbayOrderId(value) {
  if (value == null) return null;
  const trimmed = String(value).trim();
  return trimmed ? trimmed : null;
}

/**
 * Builds alias keys for a stored or incoming eBay order ID so modern Fulfillment
 * orderId values can match legacy Trading values and synthetic IDs:
 * - canonical hyphenated order IDs (for example 12-12345-67890)
 * - synthetic `${listingId}-sale` IDs written by the retired Trading fallbacks
 * - OrderLineItemID values (`${itemId}-${transactionId}`)
 * @param {*} value
 * @returns {string[]}
 */
export function getEbayOrderIdAliases(value) {
  const base = normalizeEbayOrderId(value);
  if (!base) return [];
  const aliases = new Set([base, base.toUpperCase()]);
  const synthetic = base.match(/^(\d{9,15})-sale$/i);
  if (synthetic) aliases.add(synthetic[1]);
  const orderLineItem = base.match(/^(\d{9,15})-\d+$/);
  if (orderLineItem) aliases.add(orderLineItem[1]);
  return Array.from(aliases);
}

/**
 * Returns true when two order ID values refer to the same eBay order in any
 * legacy, synthetic, or modern format.
 * @param {*} a
 * @param {*} b
 * @returns {boolean}
 */
export function ebayOrderIdsEquivalent(a, b) {
  const left = new Set(getEbayOrderIdAliases(a).map(v => v.toUpperCase()));
  if (left.size === 0) return false;
  for (const alias of getEbayOrderIdAliases(b)) {
    if (left.has(alias.toUpperCase())) return true;
  }
  return false;
}

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function parseRetryAfterMs(res) {
  const raw = res?.headers?.get?.('Retry-After');
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs > 0) return Math.min(secs * 1000, 3000);
  const dt = Date.parse(raw);
  if (Number.isFinite(dt)) return Math.max(0, Math.min(dt - Date.now(), 3000));
  return null;
}

function buildEbayRestError(status, payload, fallbackMsg) {
  const errors = Array.isArray(payload?.errors) ? payload.errors : [];
  const first = errors[0] || null;
  const message = first?.longMessage || first?.message || fallbackMsg || `eBay API returned ${status}`;
  const err = new Error(message);
  err.statusCode = status;
  err.ebayErrors = errors;
  err.payload = payload || null;
  return err;
}

async function fetchFulfillmentOrdersPage(env, accessToken, { limit, offset, filter }) {
  const restBase = getEbayApiBase(env);
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US'
  };
  const buildUrl = (withFilter) => {
    const qs = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    if (withFilter && filter) qs.set('filter', filter);
    return `${restBase}/sell/fulfillment/v1/order?${qs.toString()}`;
  };

  const fetchWithBackoff = async (withFilter) => {
    let lastRes = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const res = await fetchWithTimeout(buildUrl(withFilter), { headers }, 15000);
      if (res.ok) return res;
      lastRes = res;
      if (res.status === 429 || res.status === 503) {
        const retryMs = parseRetryAfterMs(res) ?? (300 * Math.pow(2, attempt - 1));
        await sleepMs(Math.min(retryMs, 3000));
        continue;
      }
      return res;
    }
    return lastRes;
  };

  let res = await fetchWithBackoff(true);
  if (res && res.status === 400 && filter) {
    // Filter syntax rejected by eBay; retry once without the date filter.
    res = await fetchWithBackoff(false);
  }
  if (!res) throw buildEbayRestError(503, null, 'eBay Fulfillment API unavailable');
  if (!res.ok) {
    const payload = await res.json().catch(() => null);
    throw buildEbayRestError(res.status, payload, `eBay Fulfillment API returned ${res.status}`);
  }
  return await res.json().catch(() => ({ orders: [] }));
}

/**
 * Scans Sell Fulfillment API orders with limit/offset pagination and optional
 * lastmodifieddate filtering. Replaces the retired Trading XML order fallbacks.
 * @param {object} env
 * @param {string} accessToken
 * @param {{ limit?: number, maxPages?: number, sinceDays?: number }} [options]
 * @returns {Promise<Array<object>>}
 */
export async function scanFulfillmentOrders(env, accessToken, { limit = 200, maxPages = 10, sinceDays = 30 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 200, 1), 200);
  const safeMaxPages = Math.min(Math.max(Number(maxPages) || 10, 1), 25);
  const filter = sinceDays > 0
    ? `lastmodifieddate:[${new Date(Date.now() - sinceDays * 86400000).toISOString()}..]`
    : null;
  const orders = [];
  let offset = 0;
  for (let page = 0; page < safeMaxPages; page++) {
    const data = await fetchFulfillmentOrdersPage(env, accessToken, { limit: safeLimit, offset, filter });
    const pageOrders = Array.isArray(data?.orders) ? data.orders : [];
    orders.push(...pageOrders);
    const total = Number(data?.total);
    offset += pageOrders.length;
    if (pageOrders.length < safeLimit) break;
    if (Number.isFinite(total) && total > 0 && offset >= total) break;
  }
  return orders;
}

function matchFulfillmentOrderLine(orders, cleanId, cleanSku, cleanTitle) {
  for (const order of orders || []) {
    const lineItems = order.lineItems || [];
    let isExactMatch = false;
    const matchedLine = lineItems.find(li => {
      const lineItemIdMatch = cleanId && (
        String(li.legacyItemId) === cleanId ||
        String(li.lineItemId || '').includes(cleanId) ||
        String(li.itemId || '') === cleanId
      );
      const lineSkuMatch = cleanSku && (String(li.sku || '').toLowerCase() === cleanSku.toLowerCase());
      if (lineItemIdMatch || lineSkuMatch) {
        isExactMatch = true;
        return true;
      }
      const lineTitle = String(li.title || '').toLowerCase();
      const titleMatch = cleanTitle && (
        lineTitle === cleanTitle ||
        (cleanTitle.length >= 20 && (lineTitle.includes(cleanTitle) || cleanTitle.includes(lineTitle)))
      );
      if (titleMatch) {
        isExactMatch = false;
        return true;
      }
      return false;
    });

    if (!matchedLine) continue;

    const orderId = order.orderId;
    const creationDate = order.creationDate || null;
    const saleDate = creationDate ? creationDate.split('T')[0] : new Date().toISOString().split('T')[0];
    const buyerHandle = order.buyer?.username || '';
    const orderStatus = order.orderPaymentStatus || order.orderFulfillmentStatus || 'PAID';
    const lineItemCost = parseFloat(matchedLine.lineItemCost?.value || '0');
    const deliveryCost = parseFloat(matchedLine.deliveryCost?.shippingCost?.value || order.pricingSummary?.deliveryCost?.value || '0');

    return {
      orderId,
      legacyOrderId: order.legacyOrderId || null,
      creationDate,
      saleDate,
      buyerHandle,
      orderStatus,
      salePrice: lineItemCost,
      lineItemCost,
      deliveryCost,
      matchedLine,
      rawOrder: order,
      isExactMatch,
      source: 'fulfillment_api'
    };
  }
  return null;
}

/**
 * Fetches the eBay order corresponding to an eBay listing ID, SKU, or Title.
 * Uses the Sell Fulfillment API only:
 * 1. GET /sell/fulfillment/v1/order (recent orders, limit 100)
 * 2. GET /sell/fulfillment/v1/order (paginated 30-day lastmodifieddate scan)
 *
 * @param {object} env
 * @param {string} accessToken
 * @param {string|null} listingId - eBay 12-digit ItemID
 * @param {string|null} [sku] - Item SKU if available
 * @param {string|null} [title] - Item name / title if available
 * @returns {Promise<object|null>} Order metadata or null
 */
export async function fetchEbayOrderForListing(env, accessToken, listingId, sku = null, title = null) {
  const cleanId = listingId ? String(listingId).trim() : null;
  const cleanSku = sku ? String(sku).trim() : null;
  const cleanTitle = title ? String(title).trim().toLowerCase() : null;
  // 1. Try eBay Fulfillment API (/sell/fulfillment/v1/order), recent orders
  try {
    const orders = await fetchEbayRecentOrders(env, accessToken, 100);
    const match = matchFulfillmentOrderLine(orders, cleanId, cleanSku, cleanTitle);
    if (match) return match;
  } catch (e) {
    console.warn('[tokenHelper] Fulfillment API fetch order exception:', e);
  }

  // 2. Fallback: paginated 30-day Fulfillment API scan (replaces the retired
  // Trading XML order fallbacks)
  try {
    const scannedOrders = await scanFulfillmentOrders(env, accessToken, {
      limit: 200,
      maxPages: 10,
      sinceDays: 30
    });
    const scanMatch = matchFulfillmentOrderLine(scannedOrders, cleanId, cleanSku, cleanTitle);
    if (scanMatch) {
      return { ...scanMatch, source: 'fulfillment_api_paginated' };
    }
  } catch (scanErr) {
    console.warn('[tokenHelper] Fulfillment order scan fallback exception:', scanErr);
    if (scanErr?.ebayErrors?.length) {
      console.warn('[tokenHelper] Fulfillment order scan errors:', JSON.stringify(scanErr.ebayErrors));
    }
  }

  return null;
}

/**
 * Fetches transaction and fee breakdown details for an eBay order from the Finances API.
 * Endpoint: GET /sell/finances/v1/transaction?orderId={orderId}&limit=100
 *
 * @param {object} env
 * @param {string} accessToken
 * @param {string} orderId
 * @returns {Promise<object>} Financial fee breakdown
 */
export async function fetchEbayOrderFinances(env, accessToken, orderId) {
  if (!orderId) return { finances_available: false, error: 'Order ID is required' };
  const cleanOrderId = String(orderId).trim();
  const isSandbox = isEbaySandbox(env);
  const financesBase = isSandbox
    ? 'https://apiz.sandbox.ebay.com'
    : 'https://apiz.ebay.com';

  try {
    const res = await fetchWithTimeout(`${financesBase}/sell/finances/v1/transaction?filter=orderId:{${encodeURIComponent(cleanOrderId)}}&limit=100`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US'
      }
    }, 15000);

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      if (res.status === 403) {
        console.warn('[tokenHelper] Finances API 403 - scope pending approval');
        return {
          finances_available: false,
          pending_scope_approval: true,
          message: 'eBay Finances API access requires sell.finances scope approval.'
        };
      }
      if (res.status === 429) {
        console.warn('[tokenHelper] Finances API 429 - rate limit exceeded');
        return {
          finances_available: false,
          rate_limited: true,
          error: 'eBay Finances API rate limit exceeded. Please try again later.'
        };
      }
      console.warn(`[tokenHelper] Finances API error (${res.status}):`, text);
      return { finances_available: false, error: 'eBay Finances request failed. Please check your eBay connection.' };
    }

    const data = await res.json();
    const transactions = data.transactions || [];

    let finalValueFee = 0;
    let promotedListingFee = 0;
    let shippingLabelCost = 0;
    let paymentProcessingFee = 0;
    let regulatoryFee = 0;
    let promotedListingRate = null;
    let promotedListingActive = false;
    let grossSaleAmount = 0;

    for (const txn of transactions) {
      const type = (txn.transactionType || '').toUpperCase();
      const amount = Math.abs(parseFloat(txn.amount?.value || '0'));

      if (type === 'SALE') {
        const basis = parseFloat(txn.totalFeeBasisAmount?.value || txn.orderLineItems?.[0]?.feeBasisAmount?.value || txn.amount?.value || '0');
        if (basis > 0) grossSaleAmount = basis;

        // Parse order line item marketplace fees
        const orderLineItems = txn.orderLineItems || [];
        for (const oli of orderLineItems) {
          if (oli.promotedListingRate) {
            promotedListingRate = parseFloat(oli.promotedListingRate);
            promotedListingActive = true;
          }
          const mpFees = oli.marketplaceFees || [];
          for (const mf of mpFees) {
            const fType = (mf.feeType || '').toUpperCase();
            const fAmount = Math.abs(parseFloat(mf.amount?.value || '0'));
            if (fType.includes('FINAL_VALUE')) {
              finalValueFee += fAmount;
            } else if (fType.includes('AD_FEE') || fType.includes('PROMOTED')) {
              promotedListingFee += fAmount;
              promotedListingActive = true;
            } else if (fType.includes('REGULATORY')) {
              regulatoryFee += fAmount;
            } else {
              paymentProcessingFee += fAmount;
            }
          }
        }

        // Fallback: If no marketplaceFees breakdown but totalFeeAmount is provided
        if (finalValueFee === 0 && txn.totalFeeAmount?.value) {
          finalValueFee = Math.abs(parseFloat(txn.totalFeeAmount.value));
        }
      } else if (type === 'SHIPPING_LABEL') {
        shippingLabelCost += amount;
      } else if (type === 'NON_SALE_CHARGE') {
        const feeType = (txn.feeType || txn.orderLineItems?.[0]?.feeType || '').toUpperCase();
        if (feeType.includes('FINAL_VALUE')) {
          finalValueFee += amount;
        } else if (feeType.includes('AD_FEE') || feeType.includes('PROMOTED')) {
          promotedListingFee += amount;
          promotedListingActive = true;
          if (txn.orderLineItems?.[0]?.promotedListingRate) {
            promotedListingRate = parseFloat(txn.orderLineItems[0].promotedListingRate);
          }
        } else if (feeType.includes('REGULATORY')) {
          regulatoryFee += amount;
        } else {
          paymentProcessingFee += amount;
        }
      }
    }

    const totalEbayFees = finalValueFee + promotedListingFee + shippingLabelCost + paymentProcessingFee + regulatoryFee;

    return {
      finances_available: true,
      order_id: cleanOrderId,
      gross_sale_amount: parseFloat(grossSaleAmount.toFixed(2)),
      final_value_fee: parseFloat(finalValueFee.toFixed(2)),
      promoted_listing_fee: parseFloat(promotedListingFee.toFixed(2)),
      shipping_label_cost: parseFloat(shippingLabelCost.toFixed(2)),
      payment_processing_fee: parseFloat(paymentProcessingFee.toFixed(2)),
      regulatory_fee: parseFloat(regulatoryFee.toFixed(2)),
      total_ebay_fees: parseFloat(totalEbayFees.toFixed(2)),
      promoted_listing_rate: promotedListingRate,
      promoted_listing_active: promotedListingActive,
      transaction_count: transactions.length,
      raw: transactions
    };
  } catch (e) {
    if (e?.isTimeout || e?.name === 'TimeoutError') {
      console.warn(`[tokenHelper] Finances API timeout for order ${cleanOrderId}`);
      return { finances_available: false, timeout: true, error: 'eBay Finances request timed out. Please try again.' };
    }
    console.warn('[tokenHelper] Finances API exception:', e);
    return { finances_available: false, error: 'Failed to retrieve eBay finances data.' };
  }
}

/**
 * Minimizes eBay finances transaction data into a bounded, structured summary
 * containing only the financial audit fields used by Outpost, preventing
 * raw PII retention liability and ensuring valid parseable JSON (PRIV-002 / FUNC-020).
 *
 * @param {Array} rawTransactions - Raw transaction list from eBay Finances API
 * @param {number} retentionDays - Retention period in days (default: 90)
 * @returns {string} Serialized valid JSON summary
 */
export function buildFinancesSummary(rawTransactions, retentionDays = 90) {
  const transactions = Array.isArray(rawTransactions) ? rawTransactions : [];
  const now = new Date();
  const retentionUntil = new Date(now.getTime() + retentionDays * 86400000).toISOString();

  const summary = {
    version: '1.0',
    reconciled_at: now.toISOString(),
    retention_days: retentionDays,
    retention_until: retentionUntil,
    transaction_count: transactions.length,
    transactions: transactions.slice(0, 50).map(t => {
      const fees = [];
      const orderLineItems = Array.isArray(t.orderLineItems) ? t.orderLineItems : [];
      for (const oli of orderLineItems) {
        if (Array.isArray(oli.marketplaceFees)) {
          for (const mf of oli.marketplaceFees) {
            fees.push({
              feeType: mf.feeType || null,
              amount: mf.amount?.value ? parseFloat(mf.amount.value) : null
            });
          }
        }
      }
      return {
        transactionId: t.transactionId || null,
        transactionType: t.transactionType || null,
        transactionDate: t.transactionDate || null,
        amount: t.amount?.value ? parseFloat(t.amount.value) : (typeof t.amount === 'number' ? t.amount : null),
        feeBasisAmount: t.totalFeeBasisAmount?.value
          ? parseFloat(t.totalFeeBasisAmount.value)
          : (orderLineItems[0]?.feeBasisAmount?.value ? parseFloat(orderLineItems[0].feeBasisAmount.value) : null),
        feeType: t.feeType || orderLineItems[0]?.feeType || null,
        fees: fees.length > 0 ? fees : undefined
      };
    })
  };

  return JSON.stringify(summary);
}

/**
 * Reconciles and atomically saves a completed eBay sale into Cloudflare D1.
 * Upserts auction_sales, ebay_fee_reconciliations, and updates auction_items.
 *
 * @param {object} env
 * @param {string} userId
 * @param {object} item - auction_items row
 * @param {object|null} orderData - Result from fetchEbayOrderForListing
 * @param {object|null} financeData - Result from fetchEbayOrderFinances
 * @returns {Promise<{ sale: object, reconciliation: object, item: object }>}
 */
export async function reconcileAndSaveEbaySale(env, userId, item, orderData = null, financeData = null) {
  const saleDate = orderData?.saleDate || item.date_sold || new Date().toISOString().split('T')[0];
  const buyerHandle = orderData?.buyerHandle || '';
  const ebayOrderId = orderData?.orderId || financeData?.order_id || null;

  const buyerShippingPaid = orderData?.deliveryCost != null
    ? orderData.deliveryCost
    : (item.buyer_shipping_cost || 0);

  let grossSalePrice = 0;
  if (orderData?.lineItemCost && orderData.lineItemCost > 0) {
    grossSalePrice = orderData.lineItemCost;
  } else if (financeData?.gross_sale_amount && financeData.gross_sale_amount > 0) {
    if (buyerShippingPaid > 0 && financeData.gross_sale_amount > buyerShippingPaid) {
      grossSalePrice = parseFloat((financeData.gross_sale_amount - buyerShippingPaid).toFixed(2));
    } else {
      grossSalePrice = financeData.gross_sale_amount;
    }
  } else if (item.current_list_price && item.current_list_price > 0) {
    grossSalePrice = item.current_list_price;
  } else if (item.actual_sell_price && item.actual_sell_price > 0) {
    grossSalePrice = item.actual_sell_price;
  }

  let finalValueFee = 0;
  let promotedListingFee = 0;
  let shippingLabelCost = 0;
  let paymentProcessingFee = 0;
  let regulatoryFee = 0;
  let totalEbayFees = 0;
  let promotedRate = item.ebay_promoted_rate || (item.boost_pct ? item.boost_pct * 100 : 0);
  let promotedActive = false;

  // T-10 item 3: one fee default, hoisted so both the estimate branch and the
  // reconciliation estimate below read the same numbers.
  const feePct = item.platform_fee_pct ?? DEFAULT_PLATFORM_FEE_PCT;
  const flatFee = item.platform_flat_fee ?? DEFAULT_PLATFORM_FLAT_FEE;

  if (financeData?.finances_available) {
    finalValueFee = financeData.final_value_fee || 0;
    promotedListingFee = financeData.promoted_listing_fee || 0;
    shippingLabelCost = financeData.shipping_label_cost || (item.est_shipping_cost || 0);
    paymentProcessingFee = financeData.payment_processing_fee || 0;
    regulatoryFee = financeData.regulatory_fee || 0;
    totalEbayFees = financeData.total_ebay_fees || (finalValueFee + promotedListingFee + shippingLabelCost + paymentProcessingFee + regulatoryFee);
    promotedRate = financeData.promoted_listing_rate ?? promotedRate;
    promotedActive = Boolean(financeData.promoted_listing_active || promotedListingFee > 0);
  } else {
    finalValueFee = parseFloat((grossSalePrice * feePct + flatFee).toFixed(2));
    promotedListingFee = promotedRate > 0 ? parseFloat((grossSalePrice * (promotedRate / 100)).toFixed(2)) : 0;
    shippingLabelCost = item.est_shipping_cost || 0;
    totalEbayFees = parseFloat((finalValueFee + promotedListingFee + shippingLabelCost).toFixed(2));
    promotedActive = promotedListingFee > 0;
  }

  const platformFeesAmt = parseFloat((finalValueFee + promotedListingFee + paymentProcessingFee + regulatoryFee).toFixed(2));
  const actualShippingCost = shippingLabelCost;
  const netProceeds = parseFloat((grossSalePrice + buyerShippingPaid - platformFeesAmt - actualShippingCost).toFixed(2));
  let bundleChildrenCost = 0;
  if (env?.DB && item?.id) {
    const bRow = await env.DB.prepare(
      'SELECT COALESCE(SUM(true_total_cost), 0) AS c FROM auction_items WHERE bundle_parent_id = ? AND user_id = ?'
    ).bind(item.id, userId).first().catch(() => null);
    bundleChildrenCost = Number(bRow?.c || 0);
  }
  const trueCost = parseFloat(((item.true_total_cost || (item.unit_price || 0)) + bundleChildrenCost).toFixed(2));
  const netProfit = parseFloat((netProceeds - trueCost).toFixed(2));
  // T-09 item 2: roi_pct is NOT computed here. normalizeSaleInput derives it from
  // computeSaleMetrics using the same net_proceeds and true_total_cost, so this
  // path cannot drift from the other three.

  // T-11 item 8: daysBetween returns null for an invalid ordering (sale date
  // before acquisition). That null is passed straight through so the row is
  // EXCLUDED from AVG(days_to_sell) instead of contributing a phantom zero.
  const startDate = item.date_listed || item.date_acquired;
  const daysToSell = daysBetween(startDate, saleDate);

  const priorSale = await env.DB.prepare(
    'SELECT id FROM auction_sales WHERE item_id = ? AND user_id = ?'
  ).bind(item.id, userId).first();

  let savedSale = await markItemSold(env, userId, item, {
    sale_date: saleDate,
    platform: 'eBay',
    buyer_handle: buyerHandle || null,
    ebay_order_id: ebayOrderId || null,
    gross_sale_price: grossSalePrice,
    buyer_shipping_paid: buyerShippingPaid,
    actual_shipping_cost: actualShippingCost,
    platform_fee_pct: feePct,
    platform_flat_fee: flatFee,
    platform_fees_amt: platformFeesAmt,
    payment_processing_amt: paymentProcessingFee,
    promoted_listing_fee: promotedListingFee,
    net_proceeds: netProceeds,
    true_total_cost: trueCost,
    days_to_sell: daysToSell,
    // T-12 item 1: the flag must describe what actually happened. The estimate
    // branch above (finances_available false) derives fees from platform_fee_pct
    // and never contacts the Finances API, so nothing was reconciled. Stamping
    // fee_reconciled_at there marked a row as verified while the
    // ebay_fee_reconciliations insert below was skipped, producing a reconciled
    // timestamp with no reconciliation record and no order id.
    fee_reconciled: Boolean(financeData?.finances_available)
  });
  let saleId = savedSale.id;

  // Migration 0019: additive dual-format order ID columns. Best-effort so a
  // database that has not applied 0019 yet (or a minimal test schema) keeps working.
  try {
    const orderIdSource = ebayOrderId
      ? (orderData?.source || 'fulfillment_api')
      : (financeData ? 'finances_api' : null);
    const legacyOrderId = orderData?.legacyOrderId && orderData.legacyOrderId !== ebayOrderId
      ? orderData.legacyOrderId
      : null;
    await env.DB.prepare(
      `UPDATE auction_sales
       SET ebay_order_id_source = COALESCE(ebay_order_id_source, ?),
           ebay_order_id_legacy = COALESCE(ebay_order_id_legacy, ?)
       WHERE id = ? AND user_id = ?`
    ).bind(orderIdSource, legacyOrderId, saleId, userId).run();
  } catch (metaErr) {
    console.warn('[tokenHelper] Order ID metadata update skipped:', metaErr?.message || metaErr);
  }

  // Upsert ebay_fee_reconciliations if ebayOrderId is known. T-12 item 2: an
  // order id alone is not enough, because without Finances API data this row
  // would store estimate-derived fees in a table whose every other row holds
  // eBay-verified amounts.
  let reconRow = null;
  try {
    if (ebayOrderId && financeData?.finances_available) {
      const reconId = `recon-${crypto.randomUUID()}`;
      const estimatedFees = parseFloat((item.platform_fees_amt || (grossSalePrice * feePct + flatFee)).toFixed(2));
      const feeDelta = parseFloat((totalEbayFees - estimatedFees).toFixed(4));

      await env.DB.prepare(`
        INSERT INTO ebay_fee_reconciliations (
          id, sale_id, user_id, ebay_order_id,
          final_value_fee, promoted_listing_fee, shipping_label_cost,
          payment_processing_fee, regulatory_fee,
          total_ebay_fees, estimated_fees, fee_delta, reconciled_net_profit,
          promoted_listing_rate, promoted_listing_active, finances_api_raw,
          reconciled_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(sale_id) DO UPDATE SET
          ebay_order_id           = excluded.ebay_order_id,
          final_value_fee         = excluded.final_value_fee,
          promoted_listing_fee    = excluded.promoted_listing_fee,
          shipping_label_cost     = excluded.shipping_label_cost,
          payment_processing_fee  = excluded.payment_processing_fee,
          regulatory_fee          = excluded.regulatory_fee,
          total_ebay_fees         = excluded.total_ebay_fees,
          estimated_fees          = excluded.estimated_fees,
          fee_delta               = excluded.fee_delta,
          reconciled_net_profit   = excluded.reconciled_net_profit,
          promoted_listing_rate   = excluded.promoted_listing_rate,
          promoted_listing_active = excluded.promoted_listing_active,
          finances_api_raw        = excluded.finances_api_raw,
          reconciled_at           = datetime('now')
      `).bind(
        reconId,
        saleId,
        userId,
        ebayOrderId,
        finalValueFee,
        promotedListingFee,
        shippingLabelCost,
        paymentProcessingFee,
        regulatoryFee,
        totalEbayFees,
        estimatedFees,
        feeDelta,
        netProfit,
        promotedRate,
        promotedActive ? 1 : 0,
        buildFinancesSummary(financeData?.raw || [])
      ).run();

      reconRow = {
        id: reconId,
        sale_id: saleId,
        ebay_order_id: ebayOrderId,
        final_value_fee: finalValueFee,
        promoted_listing_fee: promotedListingFee,
        shipping_label_cost: shippingLabelCost,
        payment_processing_fee: paymentProcessingFee,
        regulatory_fee: regulatoryFee,
        total_ebay_fees: totalEbayFees,
        reconciled_net_profit: netProfit,
        fee_delta: feeDelta
      };
    }

    // Update auction_items status & pricing
    await env.DB.prepare(`
      UPDATE auction_items SET
        status = 'Sold',
        actual_sell_price = ?,
        date_sold = ?,
        days_on_market = ?,
        updated_at = datetime('now')
      WHERE id = ? AND user_id = ?
    `).bind(
      grossSalePrice,
      saleDate,
      daysToSell,
      item.id,
      userId
    ).run();
  } catch (postSaleErr) {
    console.error(`[reconcileAndSaveEbaySale] Error updating reconciliations or item for item ${item.id}:`, postSaleErr);
    await env.DB.prepare('DELETE FROM ebay_fee_reconciliations WHERE sale_id = ? AND user_id = ?').bind(saleId, userId).run().catch(() => {});
    if (!priorSale) {
      await env.DB.prepare('DELETE FROM auction_sales WHERE id = ? AND user_id = ?').bind(saleId, userId).run().catch(() => {});
    }
    await env.DB.prepare(`
      UPDATE auction_items SET
        status = ?, actual_sell_price = ?, date_sold = ?, days_on_market = ?, updated_at = datetime('now')
      WHERE id = ? AND user_id = ?
    `).bind(item.status, item.actual_sell_price, item.date_sold, item.days_on_market, item.id, userId).run().catch(() => {});
    throw postSaleErr;
  }

  const updatedItem = await env.DB.prepare(
    'SELECT * FROM auction_items WHERE id = ? AND user_id = ?'
  ).bind(item.id, userId).first();

  savedSale = await env.DB.prepare(
    'SELECT * FROM auction_sales WHERE id = ? AND user_id = ?'
  ).bind(saleId, userId).first();

  return {
    item: updatedItem,
    sale: savedSale,
    reconciliation: reconRow
  };
}

/**
 * Normalizes a raw eBay Item ID, REST ID (`v1|123456789012|0`), or eBay URL into
 * a legacy 12-digit ItemID and/or REST ItemID.
 */
export function parseEbayListingIdentifier(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) return { raw: '', legacyId: null, restId: null };
  const urlMatch = raw.match(/(?:itm\/|item=|v1\||[/?&=]|^)(\d{12})(?:\||$|\b)/);
  const digitsOnly = /^\d{9,14}$/.test(raw) ? raw : null;
  const legacyId = urlMatch ? urlMatch[1] : digitsOnly;
  const restId = /^v\d+\|[^|]+\|\d+$/i.test(raw) ? raw : null;
  return { raw, legacyId, restId };
}

/**
 * Fetches a normalized eBay listing snapshot using Browse API first. When Browse returns
 * 404/400/403 (e.g. ended, unsold, or seller draft listings) it falls back to the Sell
 * Inventory API using the local SKU, and only then to Trading API GetItem while the
 * temporary EBAY_TRADING_READ_FALLBACK flag is enabled.
 *
 * @param {object} env
 * @param {object} params
 * @param {string} params.listingId
 * @param {string|null} [params.userId=null]
 * @returns {Promise<object>}
 */
export async function fetchEbayItemSnapshot(env, { listingId, userId = null } = {}) {
  const { raw, legacyId, restId } = parseEbayListingIdentifier(listingId);
  const targetLookupId = legacyId || restId || raw;
  if (!targetLookupId) {
    throw Object.assign(new Error('listing_id is required'), { statusCode: 400 });
  }

  const restBase = getEbayApiBase(env);
  let browseStatus = null;
  let browseErrMsg = '';
  let tokenType = null;

  try {
    const resolved = await resolveEbayPublicReadToken(env, userId);
    tokenType = resolved.tokenType;
    const targetUrl = legacyId && !restId
      ? `${restBase}/buy/browse/v1/item/get_item_by_legacy_id?legacy_item_id=${encodeURIComponent(legacyId)}&fieldgroups=PRODUCT,COMPACT`
      : `${restBase}/buy/browse/v1/item/${encodeURIComponent(restId || raw)}?fieldgroups=PRODUCT,COMPACT`;

    const browseRes = await fetchWithTimeout(targetUrl, {
      headers: {
        Authorization: `Bearer ${resolved.token}`,
        'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US',
        Accept: 'application/json'
      }
    }, 15000);

    browseStatus = browseRes.status;
    if (browseRes.status === 429) {
      throw Object.assign(
        new Error('eBay API rate limit reached. Please try again in a moment.'),
        { statusCode: 429 }
      );
    }

    if (browseRes.ok) {
      const data = await browseRes.json().catch(() => ({}));
      const priceVal = data?.price?.value != null ? parseFloat(data.price.value) : null;
      const imageSet = new Set();
      if (data?.image?.imageUrl) imageSet.add(normalizeHttps(data.image.imageUrl));
      for (const img of (data?.additionalImages || [])) {
        if (img?.imageUrl) imageSet.add(normalizeHttps(img.imageUrl));
      }
      for (const thumb of (data?.thumbnailImages || [])) {
        if (thumb?.imageUrl && imageSet.size === 0) imageSet.add(normalizeHttps(thumb.imageUrl));
      }
      const images = Array.from(imageSet).filter(Boolean);
      const firstShip = Array.isArray(data?.shippingOptions) ? data.shippingOptions[0] : null;
      const shipCostVal = firstShip?.shippingCost?.value != null ? parseFloat(firstShip.shippingCost.value) : null;
      const isFreeShipping = Boolean(
        firstShip?.shippingCostType === 'FREE' ||
        (Number.isFinite(shipCostVal) && shipCostVal === 0)
      );
      const finalLegacyId = legacyId || data?.legacyItemId || null;
      const normalizedAspects = Array.isArray(data?.localizedAspects)
        ? data.localizedAspects
          .filter(a => a && a.name && a.value != null && String(a.value).trim() !== '')
          .map(a => ({ name: String(a.name).trim(), value: String(a.value).trim() }))
        : [];

      return {
        success: true,
        source: 'browse',
        token_type: tokenType,
        itemId: data?.itemId || finalLegacyId || targetLookupId,
        legacyItemId: finalLegacyId,
        title: data?.title || '',
        price: Number.isFinite(priceVal) ? priceVal : null,
        price_formatted: Number.isFinite(priceVal) ? `$${priceVal.toFixed(2)}` : null,
        condition: data?.condition || null,
        conditionDescription: data?.conditionDescription || null,
        categoryId: data?.categoryId ? String(data.categoryId) : null,
        categoryPath: data?.categoryPath || null,
        localizedAspects: normalizedAspects,
        shortDescription: data?.shortDescription || null,
        image_url: images[0] || null,
        images,
        is_free_shipping: isFreeShipping,
        buyer_shipping_cost: Number.isFinite(shipCostVal) ? shipCostVal : (isFreeShipping ? 0 : null),
        shipping_service: firstShip?.shippingServiceCode || null,
        item_url: data?.itemWebUrl || (finalLegacyId ? `https://www.ebay.com/itm/${finalLegacyId}` : null),
        status: 'Listed'
      };
    }

    const errText = await browseRes.text().catch(() => '');
    browseErrMsg = errText.slice(0, 200);
  } catch (err) {
    if (err?.statusCode === 429 || err?.isTimeout || err?.statusCode === 504) {
      throw err;
    }
    browseErrMsg = err?.message || 'Browse lookup failed';
  }

  // Fallback order after a Browse 404/400/403 (ended, draft, or private seller listing):
  // 1. Sell Inventory API offer plus inventory_item lookup when a local SKU exists in D1.
  // 2. Legacy Trading GetItem only while the temporary read fallback flag is enabled.
  const shouldFallbackToSellerApis =
    (browseStatus === 404 || browseStatus === 400 || browseStatus === 403 || browseStatus === null) &&
    Boolean(legacyId) &&
    Boolean(userId) &&
    Boolean(env?.DB);

  let userTokenMissing = false;
  if (shouldFallbackToSellerApis) {
    let userToken = null;
    try {
      userToken = await getEbayUserToken(env, userId);
    } catch (tokenErr) {
      if (tokenErr?.statusCode === 429 || tokenErr?.isTimeout || tokenErr?.statusCode === 504) {
        throw tokenErr;
      }
      if (/not connected|expired/i.test(tokenErr?.message || '')) {
        userTokenMissing = true;
      }
    }

    if (userToken) {
      try {
        const inventoryData = await fetchSingleListingFromInventory(env, userToken, { listingId: legacyId });
        if (inventoryData) {
          const invPrice = Number.isFinite(Number(inventoryData.price)) ? Number(inventoryData.price) : null;
          const invImages = Array.isArray(inventoryData.picture_urls) && inventoryData.picture_urls.length > 0
            ? inventoryData.picture_urls
            : (inventoryData.image_url ? [inventoryData.image_url] : []);
          return {
            success: true,
            source: 'inventory',
            fallback_reason: browseStatus === 404 ? 'browse_404_ended_or_draft' : 'browse_unavailable',
            itemId: inventoryData.listing_id || legacyId,
            legacyItemId: inventoryData.listing_id || legacyId,
            title: inventoryData.title || '',
            price: invPrice,
            price_formatted: invPrice != null ? `$${invPrice.toFixed(2)}` : null,
            condition: inventoryData.condition || inventoryData.raw_status || null,
            conditionDescription: inventoryData.condition_description || null,
            categoryId: inventoryData.category_id ? String(inventoryData.category_id) : null,
            categoryPath: inventoryData.category_path || inventoryData.category_name || null,
            localizedAspects: Array.isArray(inventoryData.localized_aspects) ? inventoryData.localized_aspects : [],
            shortDescription: null,
            image_url: inventoryData.image_url || invImages[0] || null,
            images: invImages,
            is_free_shipping: Boolean(inventoryData.is_free_shipping),
            buyer_shipping_cost: inventoryData.buyer_shipping_cost != null ? Number(inventoryData.buyer_shipping_cost) : null,
            shipping_service: inventoryData.shipping_service || null,
            item_url: inventoryData.listing_url || `https://www.ebay.com/itm/${legacyId}`,
            status: inventoryData.status || null,
            raw_status: inventoryData.raw_status || null,
            sku: inventoryData.sku || null
          };
        }
      } catch (invErr) {
        if (invErr?.statusCode === 429 || invErr?.isTimeout || invErr?.statusCode === 504) {
          throw invErr;
        }
      }

      if (isEbayTradingReadFallbackEnabled(env)) {
        try {
          const tradingData = await fetchSingleEbayListing(env, userToken, legacyId);
          if (tradingData) {
            const priceNum = Number.isFinite(Number(tradingData.price)) ? Number(tradingData.price) : null;
            const images = Array.isArray(tradingData.picture_urls) && tradingData.picture_urls.length > 0
              ? tradingData.picture_urls
              : (tradingData.image_url ? [tradingData.image_url] : []);
            return {
              success: true,
              source: 'trading',
              fallback_reason: browseStatus === 404 ? 'browse_404_ended_or_draft' : 'browse_unavailable',
              itemId: tradingData.listing_id || legacyId,
              legacyItemId: tradingData.listing_id || legacyId,
              title: tradingData.title || '',
              price: priceNum,
              price_formatted: priceNum != null ? `$${priceNum.toFixed(2)}` : null,
              condition: tradingData.condition || tradingData.raw_status || null,
              conditionDescription: tradingData.condition_description || null,
              categoryId: tradingData.category_id ? String(tradingData.category_id) : null,
              categoryPath: tradingData.category_path || tradingData.category_name || null,
              localizedAspects: Array.isArray(tradingData.localized_aspects) ? tradingData.localized_aspects : [],
              shortDescription: null,
              image_url: tradingData.image_url || images[0] || null,
              images,
              is_free_shipping: Boolean(tradingData.is_free_shipping),
              buyer_shipping_cost: tradingData.buyer_shipping_cost != null ? Number(tradingData.buyer_shipping_cost) : null,
              shipping_service: tradingData.shipping_service || null,
              item_url: tradingData.listing_url || `https://www.ebay.com/itm/${legacyId}`,
              status: tradingData.status || null,
              raw_status: tradingData.raw_status || null,
              sku: tradingData.sku || null
            };
          }
        } catch (tradingErr) {
          if (tradingErr?.statusCode === 429 || tradingErr?.isTimeout || tradingErr?.statusCode === 504) {
            throw tradingErr;
          }
        }
      }
    }
  }

  if (browseStatus === 404) {
    const hint = userTokenMissing
      ? ' Connect your eBay account in Settings to pull ended or draft seller listings via Trading API.'
      : '';
    throw Object.assign(
      new Error(`eBay listing #${legacyId || targetLookupId} was not found or has ended.${hint}`),
      { statusCode: 404 }
    );
  }

  throw Object.assign(
    new Error(`Failed to fetch eBay listing snapshot (${browseStatus || 'error'}): ${browseErrMsg || 'unavailable'}`),
    { statusCode: browseStatus && browseStatus >= 400 ? browseStatus : 502 }
  );
}



