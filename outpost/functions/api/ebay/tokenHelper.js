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

import { daysBetween, markItemSold, resolveVineLandingCost, round2 } from '../../utils/auction.js';
import { sanitizeEbayDescription } from '../../../src/utils/ebayTemplate.js';
import {
  DEFAULT_PLATFORM_FEE_PCT,
  DEFAULT_PLATFORM_FLAT_FEE,
  DEFAULT_TARGET_MARGIN_PCT
} from '../../utils/constants.js';
import {
  calculateEbayCategoryFees as resolveEbayCategoryFees,
  getActiveFeeSchedule
} from '../../utils/ebayFeeSchedule.js';
import {
  INVENTORY_CONDITION_ENUMS,
  emptyConditionPolicy,
  normalizeConditionPolicy,
  resolveEbayConditionId,
  resolveInventoryConditionEnum
} from '../../utils/ebayConditionPolicy.js';
import {
  normalizeExplicitAspects,
  mergeAspectsWithDerived,
  resolveAspectFieldForName,
  resolveEffectiveItemBrand,
  isBrandRequiredByCategory
} from '../../utils/ebayAspects.js';
import { cleanBrandValue } from '../../../src/utils/ebayTemplate.js';
import { resolveSemanticAspectTarget, cleanGenreValue } from '../../../src/utils/aiGuardrails.js';
import { probeSandboxMarketplaceInsights } from '../../utils/ebayInsightsGuard.js';
import { getStoredEbayScopes, hasSellMarketingWriteScope } from '../../utils/ebayScopes.js';
import {
  fetchAllCampaignAds,
  normalizeMarketingAd,
  parseEbayBidPercentage
} from '../../utils/promotionControl.js';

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

// Shared condition mapping re-exports: canonical implementations live in
// outpost/functions/utils/ebayConditionPolicy.js. Existing tokenHelper imports keep working.
export {
  resolveEbayConditionId,
  resolveInventoryConditionEnum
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

export function getEbayOAuthUrl(env) {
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

// --- Phase 2A: eBay Sell Inventory read helpers ---

const INVENTORY_LISTING_PAGE_LIMIT = 100;
const INVENTORY_LISTING_MAX_PAGES = 5;
const INVENTORY_LISTING_MAX_ITEMS = 400;
const INVENTORY_OFFER_LOOKUP_CONCURRENCY = 4;
const INVENTORY_SUBREQUEST_BUDGET = 220;
export const MAX_BROWSE_LEGACY_FALLBACK_PER_PULL = 5;
export const BROWSE_LEGACY_FALLBACK_SUBREQUEST_CEILING = 42;

/**
 * Read-only Browse API legacy active-check for Seller Hub listings that lack
 * an Inventory API offer. Always cancels non-200 response bodies so Worker
 * connections never dangle.
 */
export async function fetchBrowseLegacyActiveListing(env, token, listingId, timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS) {
  const cleanId = String(listingId || '').trim();
  if (!/^\d{8,15}$/.test(cleanId) || !token) {
    return { live: false, status: null, rateLimited: false, listing: null };
  }
  try {
    const url = `${getEbayApiBase(env)}/buy/browse/v1/item/get_item_by_legacy_id?legacy_item_id=${encodeURIComponent(cleanId)}`;
    const res = await fetchWithTimeout(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US',
        Accept: 'application/json',
        'Content-Type': 'application/json'
      }
    }, timeoutMs);

    if (!res.ok) {
      try { await res.body?.cancel?.(); } catch (_) {}
      return {
        live: false,
        status: res.status,
        rateLimited: res.status === 429,
        listing: null
      };
    }

    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') {
      return { live: false, status: 200, rateLimited: false, listing: null };
    }

    if (data.itemEndDate) {
      const endMs = Date.parse(data.itemEndDate);
      if (Number.isFinite(endMs) && endMs < Date.now()) {
        return { live: false, status: 200, ended: true, rateLimited: false, listing: null };
      }
    }

    const availList = Array.isArray(data.estimatedAvailabilities) ? data.estimatedAvailabilities : [];
    const firstAvail = availList[0] || null;
    if (firstAvail) {
      const availStatus = String(firstAvail.estimatedAvailabilityStatus || '').toUpperCase();
      const availQty = firstAvail.estimatedAvailableQuantity != null ? Number(firstAvail.estimatedAvailableQuantity) : null;
      if (availStatus === 'OUT_OF_STOCK' || (Number.isFinite(availQty) && availQty <= 0)) {
        return { live: false, status: 200, ended: true, rateLimited: false, listing: null };
      }
    }

    const priceVal = data?.price?.value != null ? parseFloat(data.price.value) : null;
    const availQtyVal = firstAvail?.estimatedAvailableQuantity != null
      ? Number(firstAvail.estimatedAvailableQuantity)
      : NaN;
    const quantity = Number.isFinite(availQtyVal) && availQtyVal > 0 ? availQtyVal : 1;
    const imageUrl = data?.image?.imageUrl ? normalizeHttps(data.image.imageUrl) : null;

    return {
      live: true,
      status: 200,
      rateLimited: false,
      listing: {
        listing_id: cleanId,
        sku: null,
        title: data?.title || '',
        price: Number.isFinite(priceVal) ? priceVal : null,
        status: 'Active',
        ebay_status: 'Active',
        quantity,
        quantity_sold: 0,
        image_url: imageUrl,
        item_url: data?.itemWebUrl || `https://www.ebay.com/itm/${cleanId}`,
        source: 'browse_legacy_fallback'
      }
    };
  } catch (_) {
    return { live: false, status: null, rateLimited: false, listing: null };
  }
}

/**
 * GET a JSON eBay REST resource with the bearer header and a bounded timeout.
 * Rate limit (429) and unavailable (503) responses throw so callers can back off;
 * other non-2xx responses return { ok: false } for graceful degradation.
 */
async function ebayRestGetJson(url, accessToken, timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS, maxRetries = 2) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fetchWithTimeout(url, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        'Content-Type': 'application/json'
      }
    }, timeoutMs);

    if (res.status === 429 || res.status === 503) {
      await res.body?.cancel?.().catch(() => {});
      if (attempt < maxRetries) {
        const retryAfterMs = parseRetryAfterMs(res);
        await sleepMs(retryAfterMs != null ? Math.min(retryAfterMs, 2000) : 300 * (attempt + 1));
        continue;
      }
      throw buildEbayRestError(res.status, null, `eBay API rate limited or unavailable (${res.status})`);
    }
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      return { ok: false, status: res.status, data: null };
    }

    const data = await res.json().catch(() => ({}));
    return { ok: true, status: res.status, data };
  }
  throw buildEbayRestError(503, null, 'eBay API unavailable after retries');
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

/** Extracts the offending field/parameter name from an eBay REST error object. */
export function extractEbayErrorField(errObj) {
  if (!errObj || typeof errObj !== 'object') return null;
  const params = Array.isArray(errObj.parameters) ? errObj.parameters : [];
  for (const p of params) {
    if (!p || typeof p !== 'object') continue;
    if (p.value && String(p.value).trim()) return String(p.value).trim();
    if (p.name && String(p.name).trim() && !/^\d+$/.test(String(p.name).trim())) {
      return String(p.name).trim();
    }
  }
  return null;
}

/**
 * POST /sell/inventory/v1/bulk_update_price_quantity:
 * Minimally updates offer price and/or availableQuantity without sending or requiring
 * listingDescription, includeCatalogProductDetails, or full offer resource fields.
 */
export async function bulkUpdateEbayPriceQuantity(
  env,
  accessToken,
  { sku, offerId, price = null, availableQuantity = null, correlationId = null } = {},
  timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS
) {
  const cleanSku = String(sku || '').trim();
  const cleanOfferId = String(offerId || '').trim();
  if (!cleanSku) throw new Error('SKU is required for bulk_update_price_quantity');
  if (!cleanOfferId) throw new Error('offerId is required for bulk_update_price_quantity');

  const offerPatch = { offerId: cleanOfferId };
  if (price !== null && price !== undefined && price !== '') {
    const numeric = Number(price);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      throw new Error(`Invalid price: ${price}. Must be a positive number.`);
    }
    offerPatch.price = { currency: 'USD', value: numeric.toFixed(2) };
  }
  if (availableQuantity !== null && availableQuantity !== undefined && availableQuantity !== '') {
    const qtyNum = Number(availableQuantity);
    if (!Number.isFinite(qtyNum) || qtyNum < 0) {
      throw new Error(`Invalid quantity: ${availableQuantity}. Must be a non-negative integer.`);
    }
    offerPatch.availableQuantity = Math.max(0, Math.trunc(qtyNum));
  }
  if (!offerPatch.price && offerPatch.availableQuantity === undefined) {
    throw new Error('At least one of price or availableQuantity is required for bulk_update_price_quantity');
  }

  const url = `${getEbayApiBase(env)}/sell/inventory/v1/bulk_update_price_quantity`;
  const payload = {
    requests: [{
      sku: cleanSku,
      offers: [offerPatch]
    }]
  };

  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'Content-Language': 'en-US'
    },
    body: JSON.stringify(payload)
  }, timeoutMs);

  const rawText = await res.text();
  let data = null;
  try { data = rawText ? JSON.parse(rawText) : null; } catch (_) { data = null; }

  const entry = Array.isArray(data?.responses) ? data.responses[0] : null;
  const entryStatus = entry?.statusCode != null ? Number(entry.statusCode) : null;
  const entryErrors = Array.isArray(entry?.errors) ? entry.errors : [];
  const topErrors = Array.isArray(data?.errors) ? data.errors : [];
  const hasEntryFailure = Boolean(entry && ((entryStatus !== null && entryStatus >= 400) || entryErrors.length > 0));

  if (!res.ok || hasEntryFailure) {
    const primary = entryErrors[0] || topErrors[0] || null;
    const field = extractEbayErrorField(primary);
    const httpStatus = (hasEntryFailure && entryStatus) ? entryStatus : (res.status || 400);
    const msg = primary?.message || `eBay bulk_update_price_quantity failed (HTTP ${httpStatus})`;
    const err = new Error(field ? `${msg} (field: ${field})` : msg);
    err.statusCode = httpStatus;
    err.httpStatus = httpStatus;
    err.errorId = primary?.errorId ?? null;
    err.domain = primary?.domain || null;
    err.category = primary?.category || null;
    err.parameters = Array.isArray(primary?.parameters) ? primary.parameters : [];
    err.field = field;
    err.ebayErrors = entryErrors.length > 0 ? entryErrors : topErrors;
    err.ebayPayload = entry || data || rawText;
    err.correlationId = correlationId || null;
    throw err;
  }

  return {
    success: true,
    sku: cleanSku,
    offerId: cleanOfferId,
    price: offerPatch.price?.value || null,
    availableQuantity: offerPatch.availableQuantity ?? null,
    response: entry || data
  };
}

/**
 * Fetches the full buyer-facing eBay item description via Browse API
 * (`GET /buy/browse/v1/item/get_item_by_legacy_id` without COMPACT fieldgroup).
 * Never throws; returns `{ found, description, ... }` for honest read-only comparison.
 */
export async function fetchBrowseLiveDescription(env, listingId, { correlationId = null, timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS } = {}) {
  const cleanId = String(listingId || '').replace(/[^0-9]/g, '');
  if (!/^\d{8,15}$/.test(cleanId)) {
    return { found: false, description: null, rawStatus: null, title: null, price: null, quantity: null };
  }
  try {
    const token = await getEbayApplicationToken(env);
    if (!token) {
      return { found: false, description: null, rawStatus: null, title: null, price: null, quantity: null };
    }
    const url = `${getEbayApiBase(env)}/buy/browse/v1/item/get_item_by_legacy_id?legacy_item_id=${encodeURIComponent(cleanId)}`;
    const res = await fetchWithTimeout(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US',
        Accept: 'application/json'
      }
    }, timeoutMs);
    if (!res.ok) {
      try { await res.body?.cancel?.(); } catch (_) {}
      return { found: false, description: null, rawStatus: res.status, title: null, price: null, quantity: null };
    }
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') {
      return { found: false, description: null, rawStatus: 200, title: null, price: null, quantity: null };
    }
    const avail = Array.isArray(data.estimatedAvailabilities) ? data.estimatedAvailabilities[0] : null;
    const qtyVal = avail?.estimatedAvailableQuantity != null ? Number(avail.estimatedAvailableQuantity) : null;
    const priceVal = data?.price?.value != null ? Number(data.price.value) : null;
    return {
      found: true,
      rawStatus: 200,
      description: typeof data.description === 'string' && data.description.trim() ? data.description : null,
      shortDescription: typeof data.shortDescription === 'string' ? data.shortDescription : null,
      title: data.title || null,
      price: Number.isFinite(priceVal) ? priceVal : null,
      quantity: Number.isFinite(qtyVal) ? qtyVal : null,
      buyingOptions: Array.isArray(data.buyingOptions) ? data.buyingOptions : [],
      imageUrls: [
        ...(data.image?.imageUrl ? [normalizeHttps(data.image.imageUrl)] : []),
        ...(Array.isArray(data.additionalImages) ? data.additionalImages.map(i => normalizeHttps(i?.imageUrl)).filter(Boolean) : [])
      ],
      localizedAspects: Array.isArray(data.localizedAspects) ? data.localizedAspects : []
    };
  } catch (e) {
    console.warn(JSON.stringify({
      event: 'browse_live_description_failed',
      correlation_id: correlationId || null,
      listing_id: cleanId,
      error: String(e?.message || e)
    }));
    return { found: false, description: null, rawStatus: null, title: null, price: null, quantity: null };
  }
}

/** POST /sell/inventory/v1/offer/{offerId}/publish: publishes an offer and returns { listingId }. */
export async function publishOffer(env, accessToken, offerId, timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS) {
  const cleanOfferId = String(offerId || '').trim();
  if (!cleanOfferId) throw new Error('eBay offer ID is required');
  const url = `${getEbayApiBase(env)}/sell/inventory/v1/offer/${encodeURIComponent(cleanOfferId)}/publish`;
  return ebayRestSendJson(accessToken, 'POST', url, {}, timeoutMs);
}

/**
 * Fetches eBay Sell Metadata get_item_condition_policies for the EBAY_US marketplace.
 * 204, 404, and error 46003 return an empty fallback policy. 429 and 503 propagate as errors
 * with statusCode. All calls route through fetchWithTimeout(..., timeoutMs).
 */
export async function fetchEbayItemConditionPolicies(env, accessToken, categoryId, timeoutMs = 15000) {
  const cleanId = String(categoryId == null ? '' : categoryId).trim();
  if (!/^\d{1,14}$/.test(cleanId)) {
    throw Object.assign(new Error('Valid numeric categoryId is required'), {
      statusCode: 400,
      code: 'EBAY_CATEGORY_ID_INVALID'
    });
  }

  const filter = encodeURIComponent(`categoryIds:{${cleanId}}`);
  const url = `${getEbayApiBase(env)}/sell/metadata/v1/marketplace/EBAY_US/get_item_condition_policies?filter=${filter}`;
  const res = await fetchWithTimeout(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json'
    }
  }, timeoutMs);

  if (res.status === 204) {
    return emptyConditionPolicy(cleanId, true);
  }
  if (res.status === 404) {
    return emptyConditionPolicy(cleanId);
  }

  const payload = await res.json().catch(() => null);

  if (res.status === 429 || res.status === 503) {
    throw buildEbayRestError(res.status, payload, `eBay Metadata API rate limited or unavailable (${res.status})`);
  }

  if (!res.ok) {
    const errors = Array.isArray(payload?.errors) ? payload.errors : [];
    const noPolicyError = errors.some(e => String(e?.errorId) === '46003');
    if (noPolicyError) return emptyConditionPolicy(cleanId);
    throw buildEbayRestError(res.status, payload, `eBay condition policy lookup failed (${res.status})`);
  }

  const policy = normalizeConditionPolicy(payload);
  return { ...policy, category_id: policy.category_id || cleanId };
}

/** Resolves the Inventory condition enum for a listing payload, honoring an explicit conditionEnum. */
function resolveListingConditionEnum(listingData = {}) {
  const explicitEnum = String(listingData.conditionEnum || '').trim().toUpperCase();
  if (explicitEnum && INVENTORY_CONDITION_ENUMS.includes(explicitEnum)) return explicitEnum;
  return resolveInventoryConditionEnum(listingData.conditionId, listingData.condition);
}

/** Rejects a condition enum that is not in the category policy allow-list (HTTP 400). */
function assertConditionAllowedByPolicy(conditionEnum, { policyEnums = null, categoryId = '' } = {}) {
  if (!Array.isArray(policyEnums) || policyEnums.length === 0) return;
  const allowed = policyEnums.map(v => String(v || '').trim().toUpperCase()).filter(Boolean);
  if (allowed.length === 0) return;
  const target = String(conditionEnum || '').trim().toUpperCase();
  if (allowed.includes(target)) return;
  const categoryLabel = String(categoryId || '').trim() || 'unknown';
  const err = new Error(`Condition '${target || 'UNKNOWN'}' is not allowed for eBay category ${categoryLabel}. Allowed conditions: ${allowed.join(', ')}.`);
  err.statusCode = 400;
  err.code = 'EBAY_CONDITION_NOT_ALLOWED';
  throw err;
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

/** Builds the Sell Inventory product.aspects object from the shared item specifics list. */
export function buildInventoryAspects(listingData = {}, cleanSku = '') {
  const derived = {};
  for (const spec of buildEbayItemSpecificsList(listingData, cleanSku)) {
    const name = String(spec?.name || '').trim();
    const value = String(spec?.value || '').trim();
    if (!name || !value) continue;
    if (!derived[name]) derived[name] = [];
    if (!derived[name].includes(value)) derived[name].push(value);
  }
  // Phase 3c: explicit category-driven aspects always override heuristic-derived values.
  const explicit = normalizeExplicitAspects(listingData.aspects || listingData.ebay_aspects || {});
  const merged = mergeAspectsWithDerived(derived, explicit);
  // SYNC-019 / AI-004 / AI-008 Issue 9: complete server-side Brand & placeholder Genre omission
  const realItemBrand = resolveEffectiveItemBrand(listingData, listingData);
  const brandReq = isBrandRequiredByCategory(listingData, listingData);
  for (const key of Object.keys(merged)) {
    const kl = key.trim().toLowerCase();
    if (kl === 'brand') {
      const vals = (Array.isArray(merged[key]) ? merged[key] : [merged[key]])
        .filter(v => Boolean(cleanBrandValue(v)));
      if (!realItemBrand && !brandReq) {
        delete merged[key];
      } else if (vals.length === 0 && !brandReq) {
        delete merged[key];
      } else if (vals.length > 0) {
        merged[key] = vals;
      }
    } else if (kl === 'genre') {
      const vals = (Array.isArray(merged[key]) ? merged[key] : [merged[key]])
        .filter(v => Boolean(cleanGenreValue(v)));
      if (vals.length === 0) delete merged[key];
      else merged[key] = vals;
    }
  }
  return merged;
}

/** Outpost-specific snapshot bag for live-pulled eBay aspect data. */
function createEmptySpecifics() {
  return {
    athlete: null, cert_number: null, authenticator: null, sport: null,
    team: null, color: null, size: null, brand: null, jersey_number: null,
    card_set: null, card_year: null, card_number: null, parallel_serial: null,
    inscription: null
  };
}

/** Maps a live-pulled eBay aspect onto the snapshot specifics bag via the shared alias table. */
function applyAspectToSpecifics(specifics, name, value) {
  if (!specifics || !name || value == null) return;
  const cleanValue = String(value).trim();
  if (!cleanValue) return;
  const key = String(name).toLowerCase();
  const field = resolveAspectFieldForName(name);
  if (field === 'athlete_person') specifics.athlete = cleanValue;
  else if (field === 'cert_number') specifics.cert_number = cleanValue;
  else if (field === 'authenticator') specifics.authenticator = cleanValue;
  else if (field === 'team_or_band') specifics.team = cleanValue;
  else if (field && Object.prototype.hasOwnProperty.call(specifics, field)) specifics[field] = cleanValue;
  if (key === 'sport') specifics.sport = cleanValue;
}

/**
 * Serializes stored Outpost condition descriptor selections into the eBay Sell Inventory
 * ConditionDescriptor array sorted by numeric descriptor id. SELECTION_ONLY entries emit
 * { name, values } and FREE_TEXT entries emit { name, additionalInfo } with values omitted.
 */
export function buildInventoryConditionDescriptors(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return [];
  const valuesMap = input.values && typeof input.values === 'object' ? input.values : {};
  const infoMap = input.additional_info && typeof input.additional_info === 'object' ? input.additional_info : {};
  const ids = new Set([...Object.keys(valuesMap), ...Object.keys(infoMap)]);
  const entries = [];
  for (const rawId of ids) {
    const name = String(rawId == null ? '' : rawId).trim();
    if (!/^\d{1,14}$/.test(name)) continue;
    const rawValue = valuesMap[rawId];
    const valueList = (Array.isArray(rawValue) ? rawValue : [rawValue])
      .map(v => String(v == null ? '' : v).trim())
      .filter(Boolean)
      .slice(0, 5);
    const additionalInfo = String(infoMap[rawId] == null ? '' : infoMap[rawId]).trim().slice(0, 100);
    if (valueList.length > 0) {
      entries.push({ id: name, descriptor: { name, values: valueList } });
    } else if (additionalInfo) {
      entries.push({ id: name, descriptor: { name, additionalInfo } });
    }
  }
  entries.sort((a, b) => {
    if (a.id === b.id) return 0;
    return Number(a.id) - Number(b.id);
  });
  return entries.map(entry => entry.descriptor);
}

/** Builds the PUT /sell/inventory/v1/inventory_item/{sku} payload for a new listing. */
function buildInventoryItemPayload({ title, descriptionHtml, pictureUrls, quantity, conditionEnum, conditionDescription, aspects, conditionDescriptors }) {
  const product = { title, description: descriptionHtml };
  if (Array.isArray(pictureUrls) && pictureUrls.length > 0) product.imageUrls = pictureUrls.slice(0, 24);
  if (aspects && Object.keys(aspects).length > 0) product.aspects = aspects;
  const payload = {
    availability: { shipToLocationAvailability: { quantity } },
    condition: conditionEnum,
    product
  };
  const cleanConditionDescription = String(conditionDescription || '').trim();
  if (cleanConditionDescription) payload.conditionDescription = cleanConditionDescription.slice(0, 1000);
  if (Array.isArray(conditionDescriptors) && conditionDescriptors.length > 0) {
    payload.conditionDescriptors = conditionDescriptors;
  }
  return payload;
}

/** Maps a Sell Inventory offer status onto the Outpost listing status vocabulary. */
function mapInventoryListingStatus(offerStatus) {
  const normalized = String(offerStatus || '').trim().toUpperCase();
  if (!normalized || normalized === 'PUBLISHED') return 'Listed';
  if (normalized === 'UNPUBLISHED') return 'Unsold';
  return offerStatus;
}

/** Builds the active-listing row shape used by the Sell Inventory active listing read. */
function buildActiveInventoryListing(inv, offer, listingId) {
  const priceValue = parseFloat(offer?.pricingSummary?.price?.value || '0') || 0;
  const availabilityQty = offer?.availableQuantity ?? inv?.availability?.shipToLocationAvailability?.quantity ?? 1;
  const quantitySold = parseInt(offer?.listing?.soldQuantity ?? 0, 10) || 0;
  const imageUrl = normalizeHttps(inv?.product?.imageUrls?.[0] || null);
  const listingStatus = String(offer?.listing?.listingStatus || '').trim().toUpperCase();
  let status = mapInventoryListingStatus(offer?.status);
  if (listingStatus === 'COMPLETED' || listingStatus === 'ENDED' || listingStatus === 'OUT_OF_STOCK') {
    status = quantitySold > 0 ? 'Sold' : 'Unsold';
  }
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
    status,
    image_url: imageUrl,
    listing_url: listingId ? `https://www.ebay.com/itm/${listingId}` : null
  };
}

/**
 * Canonical single-pass Sell Inventory reader used by Reconcile, Baseline Establishment,
 * Scheduled Pull (sync-all), and Active Listings reads.
 *
 * Pages /sell/inventory/v1/inventory_item once and fetches /sell/inventory/v1/offer?sku=...
 * once per SKU (~30 subrequests for 28 listed items, well inside the 50-subrequest Worker cap),
 * retaining the FULL inventory item and offer payloads so callers never discard fields or
 * issue duplicate fetchLiveEbayState calls.
 *
 * Non-404 errors (429, 503, 504, timeout, subrequest limit) propagate instead of silently
 * degrading to stripped fallback objects.
 */
export async function fetchCanonicalInventorySnapshots(env, accessToken, options = {}) {
  const restBase = getEbayApiBase(env);
  const fetchedAt = new Date().toISOString().replace(/\.000Z$/, 'Z');
  const strict = options.strict === true;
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
      if (strict) throw e;
      console.warn('[tokenHelper] Sell Inventory inventory_item page failed:', e.message || e);
      break;
    }
    if (!pageResult.ok) {
      if (strict && pageResult.status !== 404) {
        throw buildEbayRestError(pageResult.status, null, `Sell Inventory inventory_item page error (${pageResult.status})`);
      }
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

  // Deterministic SKU ordering prevents run-to-run variance on back-to-back Reconcile scans
  inventoryItems.sort((a, b) => String(a.sku || '').localeCompare(String(b.sku || '')));
  if (options.targetSkus) {
    const targetSet = options.targetSkus instanceof Set
      ? new Set(Array.from(options.targetSkus, s => String(s || '').trim().toLowerCase()).filter(Boolean))
      : new Set((Array.isArray(options.targetSkus) ? options.targetSkus : []).map(s => String(s || '').trim().toLowerCase()).filter(Boolean));
    if (targetSet.size > 0) {
      inventoryItems.sort((a, b) => {
        const aHit = targetSet.has(String(a.sku || '').trim().toLowerCase()) ? 0 : 1;
        const bHit = targetSet.has(String(b.sku || '').trim().toLowerCase()) ? 0 : 1;
        if (aHit !== bHit) return aHit - bHit;
        return String(a.sku || '').localeCompare(String(b.sku || ''));
      });
    }
  }

  const offersBySku = new Map();
  const offerErrorsBySku = new Map();
  let cursor = 0;
  const lookupWorker = async () => {
    while (cursor < inventoryItems.length) {
      if (subrequestCount >= INVENTORY_SUBREQUEST_BUDGET) {
        if (strict) {
          throw new Error(`Subrequest budget (${INVENTORY_SUBREQUEST_BUDGET}) exceeded while fetching eBay offers`);
        }
        return;
      }
      const inv = inventoryItems[cursor];
      cursor++;
      subrequestCount++;
      try {
        const cleanSku = String(inv.sku || '').trim();
        const url = `${restBase}/sell/inventory/v1/offer?sku=${encodeURIComponent(cleanSku)}&limit=10&offset=0`;
        const res = await ebayRestGetJson(url, accessToken);
        if (!res.ok) {
          if (res.status === 404) {
            offersBySku.set(inv.sku, []);
          } else {
            offerErrorsBySku.set(inv.sku, `HTTP ${res.status}`);
            offersBySku.set(inv.sku, null);
          }
        } else {
          offersBySku.set(inv.sku, Array.isArray(res.data?.offers) ? res.data.offers : []);
        }
      } catch (e) {
        offerErrorsBySku.set(inv.sku, e?.message || 'Offer fetch failed');
        offersBySku.set(inv.sku, null);
      }
    }
  };
  if (inventoryItems.length > 0) {
    const workerCount = Math.min(INVENTORY_OFFER_LOOKUP_CONCURRENCY, inventoryItems.length);
    await Promise.all(Array.from({ length: workerCount }, () => lookupWorker()));
  }

  const listingsMap = new Map();
  const rawBySku = new Map();
  const rawByListingId = new Map();

  for (const inv of inventoryItems) {
    const skuKey = String(inv.sku || '').trim().toLowerCase();
    const rawOffers = offersBySku.get(inv.sku);
    const offerError = offerErrorsBySku.get(inv.sku) || null;
    const offers = (Array.isArray(rawOffers) ? [...rawOffers] : []).sort((a, b) => {
      const rankStatus = (o) => {
        const st = String(o?.status || '').toUpperCase();
        const lst = String(o?.listing?.listingStatus || '').toUpperCase();
        if (lst === 'ACTIVE' || st === 'PUBLISHED') return 0;
        if (lst === 'OUT_OF_STOCK') return 1;
        if (st === 'UNPUBLISHED') return 2;
        return 3;
      };
      const rDiff = rankStatus(a) - rankStatus(b);
      if (rDiff !== 0) return rDiff;
      const aHasId = String(a?.listing?.listingId || a?.listingId || '').trim() ? 0 : 1;
      const bHasId = String(b?.listing?.listingId || b?.listingId || '').trim() ? 0 : 1;
      if (aHasId !== bHasId) return aHasId - bHasId;
      return String(a?.offerId || '').localeCompare(String(b?.offerId || ''));
    });

    const listingOffers = offers
      .map(offer => ({ offer, listingId: String(offer?.listing?.listingId || offer?.listingId || '').trim() }))
      .filter(entry => entry.listingId);

    const primaryOffer = listingOffers[0]?.offer || offers[0] || null;
    const primaryListingId = listingOffers[0]?.listingId || null;
    const activeListing = buildActiveInventoryListing(inv, primaryOffer, primaryListingId);
    const fetchSource = primaryOffer
      ? 'sell_inventory_item_and_offer'
      : (offerError ? 'sell_inventory_item_offer_error' : 'sell_inventory_item_only');

    const rawRecord = {
      liveInventory: inv,
      liveOffer: primaryOffer,
      liveOffers: offers,
      activeListing,
      offerError,
      fetchSource,
      fetchedAt
    };
    if (skuKey) rawBySku.set(skuKey, rawRecord);

    if (listingOffers.length === 0) {
      if (!listingsMap.has(inv.sku)) listingsMap.set(inv.sku, activeListing);
      continue;
    }

    for (const { offer, listingId } of listingOffers) {
      const entryListing = buildActiveInventoryListing(inv, offer, listingId);
      if (!listingsMap.has(listingId)) listingsMap.set(listingId, entryListing);
      if (!rawByListingId.has(listingId)) {
        rawByListingId.set(listingId, {
          liveInventory: inv,
          liveOffer: offer,
          liveOffers: offers,
          activeListing: entryListing,
          offerError,
          fetchSource: 'sell_inventory_item_and_offer',
          fetchedAt
        });
      }
    }
  }

  // Bounded read-only Browse API fallback for Listed Seller Hub items with numeric
  // ebay_listing_id and no Inventory API offer (capped at max 5 per pull).
  const legacyCandidatesInput = Array.isArray(options.legacyFallbackCandidates)
    ? options.legacyFallbackCandidates
    : [];
  let browseFallbackChecked = 0;
  let browseFallbackLive = 0;
  let browseFallbackSkippedCap = 0;

  if (legacyCandidatesInput.length > 0) {
    const eligibleLegacyIds = [];
    const seenLegacyIds = new Set();
    for (const it of legacyCandidatesInput) {
      if (String(it?.status || '').trim() !== 'Listed') continue;
      const lid = String(it?.ebay_listing_id || '').trim();
      if (!/^\d{8,15}$/.test(lid)) continue;
      if (String(it?.ebay_offer_id || '').trim()) continue;
      if (rawByListingId.has(lid) || seenLegacyIds.has(lid)) continue;
      const invSkuKey = String(it?.ebay_inventory_sku || '').trim().toLowerCase();
      const skuKey = String(it?.sku || '').trim().toLowerCase();
      const matchedBySku = (invSkuKey && rawBySku.get(invSkuKey)?.activeListing?.listing_id === lid) ||
                           (skuKey && rawBySku.get(skuKey)?.activeListing?.listing_id === lid);
      if (matchedBySku) continue;
      seenLegacyIds.add(lid);
      eligibleLegacyIds.push(lid);
    }

    const fallbackCap = Math.max(
      0,
      Math.min(
        Number(options.maxLegacyFallback ?? MAX_BROWSE_LEGACY_FALLBACK_PER_PULL),
        MAX_BROWSE_LEGACY_FALLBACK_PER_PULL
      )
    );
    const subrequestCeiling = Number(options.subrequestCeiling ?? BROWSE_LEGACY_FALLBACK_SUBREQUEST_CEILING);

    if (eligibleLegacyIds.length > 0 && fallbackCap > 0 && subrequestCount < subrequestCeiling) {
      let browseToken = accessToken;
      try {
        const resolved = await resolveEbayPublicReadToken(env, options.userId || null);
        if (resolved?.token) browseToken = resolved.token;
      } catch (_) {
        browseToken = accessToken;
      }

      for (let i = 0; i < eligibleLegacyIds.length; i++) {
        if (browseFallbackChecked >= fallbackCap || subrequestCount >= subrequestCeiling) {
          browseFallbackSkippedCap += eligibleLegacyIds.length - i;
          break;
        }
        const lid = eligibleLegacyIds[i];
        subrequestCount++;
        browseFallbackChecked++;
        const browseRes = await fetchBrowseLegacyActiveListing(env, browseToken, lid, DEFAULT_EXTERNAL_TIMEOUT_MS);
        if (browseRes.rateLimited) {
          browseFallbackSkippedCap += eligibleLegacyIds.length - i - 1;
          break;
        }
        if (browseRes.live && browseRes.listing) {
          browseFallbackLive++;
          listingsMap.set(lid, browseRes.listing);
          rawByListingId.set(lid, {
            liveInventory: null,
            liveOffer: null,
            liveOffers: [],
            activeListing: browseRes.listing,
            offerError: null,
            fetchSource: 'browse_legacy_fallback',
            source: 'browse_legacy_fallback',
            fetchedAt
          });
        }
      }
    } else if (eligibleLegacyIds.length > 0) {
      browseFallbackSkippedCap = eligibleLegacyIds.length;
    }
  }

  return {
    activeListings: Array.from(listingsMap.values()),
    rawBySku,
    rawByListingId,
    fetchedAt,
    stats: {
      inventory_items: inventoryItems.length,
      offer_errors: offerErrorsBySku.size,
      subrequests: subrequestCount,
      browse_fallback_checked: browseFallbackChecked,
      browse_fallback_live: browseFallbackLive,
      browse_fallback_skipped_cap: browseFallbackSkippedCap
    }
  };
}

/**
 * Sell Inventory API active listing read. Reuses fetchCanonicalInventorySnapshots so all
 * callers share one source order and payload construction path.
 */
async function mergeInventoryActiveListings(env, accessToken, listingsMap) {
  const canonical = await fetchCanonicalInventorySnapshots(env, accessToken, { strict: false });
  for (const row of canonical.activeListings) {
    const key = row.listing_id || row.sku;
    if (key && !listingsMap.has(key)) listingsMap.set(key, row);
  }
}

/**
 * Fetches all active eBay listings for a seller from the eBay Sell Inventory API:
 * paginated /sell/inventory/v1/inventory_item plus per-SKU offer lookups.
 * Results are merged and deduplicated by listing_id and sku in the same row shape.
 */
export async function fetchEbayActiveSellerListings(env, accessToken) {
  const listingsMap = new Map();
  await mergeInventoryActiveListings(env, accessToken, listingsMap);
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

const EBAY_TAXONOMY_TREE_CACHE_KEY = 'ebay_taxonomy_tree:v2:0';
const EBAY_TAXONOMY_TREE_TTL_SECONDS = 604800;
const taxonomyTreeMemCache = new Map();
const taxonomyTreeInFlight = new Map();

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

  const pending = taxonomyTreeInFlight.get(envTag);
  if (pending) return pending;

  const loader = (async () => {
    const kv = env?.RATE_LIMIT_KV;
    if (kv) {
      try {
        const kvCached = await kv.get(EBAY_TAXONOMY_TREE_CACHE_KEY, { type: 'json' });
        if (
          kvCached &&
          Array.isArray(kvCached.categories) &&
          kvCached.categories.length > 0 &&
          (kvCached.categories.length === 1 || kvCached.categories.some(c => c?.parentNodeId))
        ) {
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
      const parseParentIdFromHref = (href) => {
        if (!href || typeof href !== 'string') return null;
        const m = href.match(/[?&]category_id=([^&]+)/);
        return m ? decodeURIComponent(m[1]) : null;
      };
      const categories = [];
      const walk = (node, parentNodeId) => {
        if (!node) return;
        const catId = node.category?.categoryId != null ? String(node.category.categoryId) : '';
        const nodeId = node.categoryTreeNodeId != null
          ? String(node.categoryTreeNodeId)
          : (catId || null);
        const resolvedParent = node.parentCategoryTreeNodeId != null
          ? String(node.parentCategoryTreeNodeId)
          : (parentNodeId != null ? String(parentNodeId) : parseParentIdFromHref(node.parentCategoryTreeNodeHref));
        if (node.category) {
          categories.push({
            categoryId: catId,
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
  })();

  taxonomyTreeInFlight.set(envTag, loader);
  try {
    return await loader;
  } finally {
    if (taxonomyTreeInFlight.get(envTag) === loader) {
      taxonomyTreeInFlight.delete(envTag);
    }
  }
}

/** Resolves a category name and full ancestor path from the cached Taxonomy tree. */
export async function resolveEbayCategoryNameAndPath(env, accessToken, categoryId) {
  const cleanId = String(categoryId || '').trim();
  if (!cleanId) return null;
  const categories = await loadEbayCategoryTree(env, accessToken);
  if (!Array.isArray(categories) || categories.length === 0) return null;

  const target = categories.find(c => c.categoryId === cleanId);
  if (!target) return null;
  const byNodeId = new Map();
  for (const c of categories) {
    const key = c.nodeId || c.categoryId;
    if (key) byNodeId.set(key, c);
  }

  const names = [];
  const visited = new Set();
  let cursor = target;
  let guard = 0;
  while (cursor && guard < 15) {
    const cursorKey = cursor.nodeId || cursor.categoryId;
    if (cursorKey) {
      if (visited.has(cursorKey)) break;
      visited.add(cursorKey);
    }
    if (cursor.categoryName && cursor.categoryId !== '0') names.unshift(cursor.categoryName);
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
 * Tranche 2.4B contract (Dec 29 2026 probe):
 * - Follows `next` pagination on campaigns and campaign ads (no truncation past 200).
 * - Parses string bidPercentage values (e.g. "2.0", "9.0") and tolerates absent adStatus.
 * - Strictly separates per-ad override rates from campaign fundingStrategy.bidPercentage
 *   (never returns a campaign default or sibling ad rate as a listing's ad rate).
 *
 * @returns {Promise<{ rate: number|null, source: string|null, campaignDefaultRate: number|null }>}
 */
export async function discoverPromotedRateViaMarketing(env, accessToken, listingId, campaignCache = null, options = {}) {
  const cleanId = String(listingId || '').trim();
  if (!cleanId) return { rate: null, source: null, campaignDefaultRate: null };

  // Token-exact sell.marketing guard when scopes or userId are provided.
  // Preserves compatibility for unit tests calling without options.
  if (options?.scopes !== undefined) {
    if (!hasSellMarketingWriteScope(options.scopes)) {
      return { rate: null, source: null, campaignDefaultRate: null };
    }
  } else if (options?.userId && env?.DB) {
    const storedScopes = await getStoredEbayScopes(env, options.userId);
    if (!hasSellMarketingWriteScope(storedScopes)) {
      return { rate: null, source: null, campaignDefaultRate: null };
    }
  }

  let autoPromotedRate = null;
  let promotedRateSource = null;
  let firstCampaignDefaultRate = null;

  try {
    const mktBase = getEbayApiBase(env);
    if (!campaignCache) campaignCache = new Map();

    let campaigns = null;
    let campPromise = campaignCache.get('__campaigns__');
    if (campPromise) {
      campaigns = campPromise instanceof Promise ? await campPromise : campPromise;
    } else {
      const fetchCamp = (async () => {
        const baseOrigin = new URL(mktBase).origin;
        const seenUrls = new Set();
        const collected = [];
        let nextUrl = `${mktBase}/sell/marketing/v1/ad_campaign?limit=50`;
        let pages = 0;

        while (nextUrl && pages < 10) {
          if (seenUrls.has(nextUrl)) break;
          seenUrls.add(nextUrl);

          const campRes = await fetchWithTimeout(nextUrl, {
            headers: {
              Authorization: `Bearer ${accessToken}`,
              Accept: 'application/json',
              'Content-Type': 'application/json'
            }
          }, 15000);
          pages += 1;

          if (!campRes.ok) break;
          const campData = await campRes.json().catch(() => ({}));
          if (Array.isArray(campData?.campaigns)) {
            collected.push(...campData.campaigns);
          }

          if (campData?.next && typeof campData.next === 'string') {
            try {
              const resolved = new URL(campData.next, mktBase);
              nextUrl = resolved.origin === baseOrigin && !seenUrls.has(resolved.toString())
                ? resolved.toString()
                : null;
            } catch (_) {
              nextUrl = null;
            }
          } else {
            nextUrl = null;
          }
        }
        return collected;
      })();

      campaignCache.set('__campaigns__', fetchCamp);
      campaigns = await fetchCamp;
      campaignCache.set('__campaigns__', campaigns);
    }

    if (campaigns && campaigns.length > 0) {
      for (const camp of campaigns) {
        if (!camp.campaignId) continue;

        const campDefault = parseEbayBidPercentage(camp.fundingStrategy?.bidPercentage);
        if (firstCampaignDefaultRate === null && campDefault !== null) {
          firstCampaignDefaultRate = campDefault;
        }

        // Check in-memory campaignCache strictly for THIS listing ID (never sibling fallback)
        if (campaignCache.has(camp.campaignId)) {
          let cachedVal = campaignCache.get(camp.campaignId);
          if (cachedVal instanceof Promise) {
            cachedVal = await cachedVal;
          }
          const cachedAdRate = (cachedVal && typeof cachedVal === 'object' && cachedVal.adsByListing)
            ? cachedVal.adsByListing[cleanId]
            : null;
          if (cachedAdRate != null && cachedAdRate > 0) {
            autoPromotedRate = cachedAdRate;
            promotedRateSource = 'ad_level';
            break;
          }
          if (cachedVal && typeof cachedVal === 'object' && cachedVal.fullAdsLoaded) {
            continue;
          }
        }

        // In-flight deduplication / discovery promise for this campaign
        const discoverAdPromise = (async () => {
          const priorCache = campaignCache.get(camp.campaignId);
          const adsByListing = (priorCache && typeof priorCache === 'object' && priorCache.adsByListing && !(priorCache instanceof Promise))
            ? { ...priorCache.adsByListing }
            : {};
          let matchedAdRate = null;
          let fullAdsLoaded = false;

          // 1. Targeted query for this listing ID (singular listing_id query parameter)
          try {
            const adRes = await fetchWithTimeout(`${mktBase}/sell/marketing/v1/ad_campaign/${encodeURIComponent(camp.campaignId)}/ad?listing_id=${encodeURIComponent(cleanId)}`, {
              headers: {
                Authorization: `Bearer ${accessToken}`,
                Accept: 'application/json',
                'Content-Type': 'application/json'
              }
            }, 15000);
            if (adRes.ok) {
              const adData = await adRes.json().catch(() => ({}));
              const ads = Array.isArray(adData?.ads) ? adData.ads : [];
              for (const rawAd of ads) {
                const normalized = normalizeMarketingAd(rawAd);
                if (!normalized || !normalized.listingId) continue;
                if (normalized.bidPercentage != null && normalized.bidPercentage > 0) {
                  adsByListing[normalized.listingId] = normalized.bidPercentage;
                }
                if (normalized.listingId === cleanId && normalized.bidPercentage != null && normalized.bidPercentage > 0) {
                  matchedAdRate = normalized.bidPercentage;
                }
              }
            }
          } catch (_) {}

          // 2. Paginated full campaign ad fetch via `next` (no silent truncation past 200 ads)
          if (matchedAdRate == null) {
            try {
              const fullRes = await fetchAllCampaignAds({
                mktBase,
                accessToken,
                campaignId: camp.campaignId,
                fetchFn: (url, opts) => fetchWithTimeout(url, opts, 15000),
                limit: 200,
                timeoutMs: 15000
              });
              if (fullRes.ok) {
                fullAdsLoaded = !fullRes.truncated;
                for (const [lid, entry] of Object.entries(fullRes.adsByListing || {})) {
                  if (entry?.bidPercentage != null && entry.bidPercentage > 0) {
                    adsByListing[lid] = entry.bidPercentage;
                  }
                }
                if (adsByListing[cleanId] != null && adsByListing[cleanId] > 0) {
                  matchedAdRate = adsByListing[cleanId];
                }
              }
            } catch (_) {}
          }

          return {
            adsByListing,
            campaignDefaultRate: campDefault,
            fullAdsLoaded
          };
        })();

        campaignCache.set(camp.campaignId, discoverAdPromise);
        const result = await discoverAdPromise;
        campaignCache.set(camp.campaignId, result);

        const chosenRate = result.adsByListing && result.adsByListing[cleanId]
          ? result.adsByListing[cleanId]
          : null;

        if (chosenRate != null && chosenRate > 0) {
          autoPromotedRate = chosenRate;
          promotedRateSource = 'ad_level';
          break;
        }
      }
    }
  } catch (mktErr) {
    console.warn('[tokenHelper] Marketing API query exception:', mktErr);
  }

  return {
    rate: autoPromotedRate,
    source: promotedRateSource,
    campaignDefaultRate: firstCampaignDefaultRate
  };
}

/**
 * Reads a single listing from the Sell Inventory API. Requires a local SKU (passed in or
 * resolved from D1) because getOffers requires the sku query parameter and does not support
 * listing_id or an unparameterized global listing. Enriches the inventory item and offer
 * with Browse, Marketing, Account and Taxonomy data. Returns null when no offer matches the
 * listing id so callers can fall back to other read sources.
 */
async function fetchSingleListingFromInventory(env, accessToken, { listingId, skuHint = null, campaignCache = null, options = {} } = {}) {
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

  const specifics = createEmptySpecifics();
  const localizedAspects = [];
  const aspectSource = (invItem?.product?.aspects && typeof invItem.product.aspects === 'object')
    ? Object.entries(invItem.product.aspects)
    : [];
  for (const [name, values] of aspectSource) {
    const value = Array.isArray(values) ? values.filter(Boolean).join(', ') : String(values || '');
    if (!name || !value) continue;
    localizedAspects.push({ name, value });
    applyAspectToSpecifics(specifics, name, value);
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

  const marketingRate = await discoverPromotedRateViaMarketing(env, accessToken, cleanId, campaignCache, options);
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

/** Builds the single-listing detail object from Browse API data. */
async function buildSingleListingFromBrowse(env, accessToken, listingId, campaignCache = null, options = {}) {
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

  const specifics = createEmptySpecifics();
  for (const aspect of localizedAspects) {
    applyAspectToSpecifics(specifics, aspect.name, aspect.value);
  }

  const marketingRate = await discoverPromotedRateViaMarketing(env, accessToken, cleanId, campaignCache, options);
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
 * Single-listing read fallback: Browse API details first, then the Inventory-first active
 * listings collection.
 */
async function resolveSingleListingFromBrowseOrActive(env, accessToken, listingId, campaignCache = null, options = {}) {
  const cleanId = String(listingId || '').trim();
  const browseListing = await buildSingleListingFromBrowse(env, accessToken, cleanId, campaignCache, options);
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
 * then Browse API details and the Inventory-first active listings collection.
 *
 * @param {object} env
 * @param {string} accessToken
 * @param {string} listingId - 12-digit eBay ItemID
 * @param {Map|null} [campaignCache=null]
 * @param {string|null} [skuHint=null] - Optional local SKU for the Inventory API offer lookup
 * @returns {Promise<object|null>} Expanded listing details object
 */
export async function fetchSingleEbayListing(env, accessToken, listingId, campaignCache = null, skuHint = null, options = {}) {
  if (!listingId) return null;
  const cleanId = String(listingId).trim();

  // Phase 2A: Sell Inventory API read first when a local SKU is known (passed in or in D1)
  try {
    const inventoryListing = await fetchSingleListingFromInventory(env, accessToken, {
      listingId: cleanId,
      skuHint,
      campaignCache,
      options
    });
    if (inventoryListing) return inventoryListing;
  } catch (invErr) {
    console.warn(`[tokenHelper] Sell Inventory read for ${cleanId} failed:`, invErr.message || invErr);
  }

  return await resolveSingleListingFromBrowseOrActive(env, accessToken, cleanId, campaignCache, options);
}

/**
 * Updates the Custom Label (SKU) on an existing eBay listing through the Sell Inventory API.
 * Ensures a Sell Inventory offer exists (single-listing bulk migration when missing), blocks SKU
 * collisions with another listing or inventory item, copies the inventory item to the new SKU,
 * and reassigns the offer SKU.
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

/** Offer fields eBay does not accept back on a PUT offer (mirrors the revise-item replay strip). */
const OFFER_READ_ONLY_FIELDS = ['offerId', 'sku', 'marketplaceId', 'format', 'status', 'listing'];

/** Parses an eBay money field that may be a number, numeric string, or { value } object. */
function parseEbayMoneyValue(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(typeof raw === 'object' ? (raw.value ?? raw.amount) : raw);
  if (!Number.isFinite(n)) return null;
  return round2(n);
}

/** Extracts the live Buy It Now price from a Sell Inventory offer object. */
export function extractEbayOfferPrice(offer) {
  if (!offer || typeof offer !== 'object') return null;
  const candidates = [
    offer?.pricingSummary?.price?.value,
    offer?.pricingSummary?.price?.amount,
    offer?.pricingSummary?.price,
    offer?.price?.value,
    offer?.price
  ];
  for (const candidate of candidates) {
    const value = parseEbayMoneyValue(candidate);
    if (value !== null && value > 0) return value;
  }
  return null;
}

/**
 * GET /sell/inventory/v1/offer/{offerId}: full offer including listingPolicies.bestOfferTerms.
 * Best effort: returns null on any non-OK or unparseable response.
 */
async function getEbayOfferById(env, accessToken, offerId) {
  const cleanOfferId = String(offerId || '').trim();
  if (!cleanOfferId) return null;
  const url = `${getEbayApiBase(env)}/sell/inventory/v1/offer/${encodeURIComponent(cleanOfferId)}`;
  const result = await ebayRestGetJson(url, accessToken);
  return result?.ok ? result.data : null;
}

/**
 * Computes the Best Offer Auto Accept coordination plan for a new BIN price.
 * eBay rejects with error 25002 when Best Offer Auto Accept is at or above the new
 * Buy It Now price, so auto accept is lowered to one cent below the new BIN.
 * Auto decline is lowered below auto accept only when it would otherwise collide.
 * Pure function: never mutates the offer and never throws.
 */
export function computeBestOfferAutoAcceptPlan(offer, newPrice) {
  const numNew = Number(newPrice);
  if (!offer || typeof offer !== 'object' || !Number.isFinite(numNew) || numNew <= 0) return null;
  const bo = offer?.listingPolicies?.bestOfferTerms || null;
  if (!bo || typeof bo !== 'object') return null;
  const autoAccept = parseEbayMoneyValue(bo.autoAcceptPrice);
  const autoDecline = parseEbayMoneyValue(bo.autoDeclinePrice);
  const enabled = bo.bestOfferEnabled === true || autoAccept !== null || autoDecline !== null;
  if (!enabled) return null;

  const targetPrice = round2(numNew);
  const willAdjustAutoAccept = autoAccept !== null && autoAccept >= targetPrice;
  const proposedAutoAccept = willAdjustAutoAccept
    ? round2(Math.max(0.01, targetPrice - 0.01))
    : autoAccept;
  let proposedAutoDecline = autoDecline;
  if (willAdjustAutoAccept && autoDecline !== null && autoDecline >= proposedAutoAccept) {
    proposedAutoDecline = round2(Math.max(0.01, proposedAutoAccept - 0.01));
  }
  const descriptionPresent = typeof offer.listingDescription === 'string' && offer.listingDescription.trim().length > 0;
  const blockedReason = (willAdjustAutoAccept && !descriptionPresent)
    ? 'Automatic Best Offer adjustment is blocked because eBay Sell Inventory omitted listingDescription on this offer. Lower Auto Accept/Decline in eBay Seller Hub or confirm a description replacement first.'
    : null;
  return {
    best_offer_enabled: true,
    auto_accept_price: autoAccept,
    proposed_auto_accept_price: proposedAutoAccept,
    auto_decline_price: autoDecline,
    proposed_auto_decline_price: proposedAutoDecline,
    will_adjust_auto_accept: willAdjustAutoAccept,
    will_adjust_auto_decline: proposedAutoDecline !== autoDecline,
    listing_description_present: descriptionPresent,
    coordination_supported: descriptionPresent,
    blocked_reason: blockedReason
  };
}

function buildUnavailableBestOfferPreview(reason, { offerId = null, sku = null } = {}) {
  return {
    offer_id: offerId,
    sku,
    live_price: null,
    status: 'unavailable',
    best_offer_enabled: null,
    auto_accept_price: null,
    proposed_auto_accept_price: null,
    auto_decline_price: null,
    proposed_auto_decline_price: null,
    will_adjust_auto_accept: false,
    will_adjust_auto_decline: false,
    listing_description_present: false,
    coordination_supported: false,
    blocked_reason: reason,
    unavailable_reason: reason
  };
}

/**
 * Read-only Best Offer preview for a listing. Resolves the offer by offer id or
 * listing/SKU, reads the full offer, and returns the auto accept/decline plan for newPrice.
 * Never writes to eBay or D1 and never throws; returns status='unavailable' with an explicit
 * reason when live offer data cannot be verified.
 */
export async function previewEbayPriceCoordination(
  env,
  accessToken,
  { listingId = null, skuHint = null, offerId = null, newPrice = null } = {}
) {
  if (!accessToken) {
    return buildUnavailableBestOfferPreview(
      'eBay account token unavailable; live Best Offer thresholds could not be verified.'
    );
  }
  try {
    let targetOfferId = String(offerId || '').trim();
    let resolvedSku = String(skuHint || '').trim() || null;
    if (!targetOfferId) {
      const resolved = await resolveOfferForListing(env, accessToken, listingId, { skuHint: resolvedSku });
      targetOfferId = String(resolved?.offerId || '').trim();
      resolvedSku = resolvedSku || String(resolved?.sku || '').trim() || null;
    }
    if (!targetOfferId) {
      return buildUnavailableBestOfferPreview(
        'No eBay Sell Inventory offer ID found for this listing; Best Offer thresholds could not be verified.',
        { sku: resolvedSku }
      );
    }
    let liveOffer = await getEbayOfferById(env, accessToken, targetOfferId);
    if (!liveOffer && listingId) {
      const resolved = await resolveOfferForListing(env, accessToken, listingId, { skuHint: resolvedSku });
      const fallbackOfferId = String(resolved?.offerId || '').trim();
      if (fallbackOfferId) {
        targetOfferId = fallbackOfferId;
        resolvedSku = resolvedSku || String(resolved?.sku || '').trim() || null;
        liveOffer = await getEbayOfferById(env, accessToken, targetOfferId);
      }
    }
    if (!liveOffer || typeof liveOffer !== 'object') {
      return buildUnavailableBestOfferPreview(
        `Could not read live eBay offer ${targetOfferId}; Best Offer thresholds could not be verified.`,
        { offerId: targetOfferId, sku: resolvedSku }
      );
    }
    const plan = computeBestOfferAutoAcceptPlan(liveOffer, newPrice);
    return {
      offer_id: targetOfferId,
      sku: resolvedSku,
      live_price: extractEbayOfferPrice(liveOffer),
      status: plan ? 'enabled' : 'disabled',
      best_offer_enabled: plan ? plan.best_offer_enabled : false,
      auto_accept_price: plan ? plan.auto_accept_price : null,
      proposed_auto_accept_price: plan ? plan.proposed_auto_accept_price : null,
      auto_decline_price: plan ? plan.auto_decline_price : null,
      proposed_auto_decline_price: plan ? plan.proposed_auto_decline_price : null,
      will_adjust_auto_accept: plan ? plan.will_adjust_auto_accept : false,
      will_adjust_auto_decline: plan ? plan.will_adjust_auto_decline : false,
      listing_description_present: plan ? plan.listing_description_present : false,
      coordination_supported: plan ? plan.coordination_supported : false,
      blocked_reason: plan ? plan.blocked_reason : null,
      unavailable_reason: null
    };
  } catch (_) {
    return buildUnavailableBestOfferPreview(
      'Live eBay offer lookup failed; Best Offer thresholds could not be verified.'
    );
  }
}

/**
 * Reads the live Buy It Now price back from eBay after a write.
 * Tries GET /offer/{offerId} first, then falls back to GET /offer?sku=...
 * Never throws; returns { ok: false, price: null } when no price can be read.
 */
export async function readBackEbayListingPrice(
  env,
  accessToken,
  { offerId = null, listingId = null, skuHint = null } = {}
) {
  if (!accessToken) return { ok: false, price: null, offer_id: null };
  const cleanOfferId = String(offerId || '').trim();
  const cleanListingId = String(listingId || '').trim();
  let resolvedSku = String(skuHint || '').trim() || null;
  let resolvedOfferId = cleanOfferId || null;
  let offer = null;
  try {
    if (cleanOfferId) {
      offer = await getEbayOfferById(env, accessToken, cleanOfferId);
    }
    let price = extractEbayOfferPrice(offer);
    if (price === null) {
      if (!resolvedSku && cleanListingId) {
        const resolved = await resolveOfferForListing(env, accessToken, cleanListingId, { skuHint: resolvedSku });
        resolvedSku = String(resolved?.sku || '').trim() || null;
        resolvedOfferId = resolvedOfferId || String(resolved?.offerId || '').trim() || null;
      }
      if (resolvedSku) {
        const offers = await getInventoryOffersBySku(env, accessToken, resolvedSku);
        const list = Array.isArray(offers) ? offers : [];
        const matched = list.find(o => String(o?.offerId || '') === String(resolvedOfferId || ''))
          || list.find(o => String(o?.listing?.listingId || o?.listingId || '').trim() === cleanListingId)
          || null;
        const matchedPrice = extractEbayOfferPrice(matched);
        if (matchedPrice !== null) {
          price = matchedPrice;
          offer = matched;
          resolvedOfferId = resolvedOfferId || String(matched?.offerId || '') || null;
        }
      }
    }
    return {
      ok: price !== null,
      price,
      offer_id: resolvedOfferId || String(offer?.offerId || '') || null
    };
  } catch (_) {
    return { ok: false, price: null, offer_id: resolvedOfferId };
  }
}

/**
 * eBay error 25002 means the Best Offer Auto Accept price is at or above the new Buy It Now price.
 * This coordinates a lower auto accept price in the SAME update by replaying the live offer with
 * only pricingSummary.price and listingPolicies.bestOfferTerms.autoAcceptPrice changed.
 *
 * Returns null (never throws) when coordination is unnecessary or unsafe:
 *  - offer has no Best Offer terms, best offer disabled, or auto accept already below the new BIN
 *  - the live Sell Inventory offer omits listingDescription (partial_detached): a full-offer PUT
 *    would fail with 25016 or blank the public description, so the caller surfaces the exact 25002
 */
async function tryCoordinateBestOfferAutoAccept(env, accessToken, offerId, newPrice, correlationId = null) {
  const liveOffer = await getEbayOfferById(env, accessToken, offerId);
  if (!liveOffer || typeof liveOffer !== 'object') return null;
  const plan = computeBestOfferAutoAcceptPlan(liveOffer, newPrice);
  if (!plan || !plan.will_adjust_auto_accept) return null;
  if (!plan.listing_description_present) {
    console.warn(JSON.stringify({
      scope: 'ebay_reprice',
      correlation_id: correlationId,
      offer_id: offerId,
      outcome: 'best_offer_coordination_skipped',
      reason: 'listing_description_omitted'
    }));
    return null;
  }

  const body = { ...liveOffer };
  for (const key of OFFER_READ_ONLY_FIELDS) delete body[key];
  const price = { currency: 'USD', value: Number(newPrice).toFixed(2) };
  body.pricingSummary = {
    ...(body.pricingSummary && typeof body.pricingSummary === 'object' ? body.pricingSummary : {}),
    price
  };
  const nextBestOfferTerms = {
    ...(body.listingPolicies?.bestOfferTerms || {}),
    autoAcceptPrice: plan.proposed_auto_accept_price
  };
  if (plan.will_adjust_auto_decline) {
    nextBestOfferTerms.autoDeclinePrice = plan.proposed_auto_decline_price;
  }
  body.listingPolicies = {
    ...(body.listingPolicies && typeof body.listingPolicies === 'object' ? body.listingPolicies : {}),
    bestOfferTerms: nextBestOfferTerms
  };

  try {
    await updateOffer(env, accessToken, offerId, body);
  } catch (e) {
    // Never mask the original 25002 cause with a coordination-side error.
    console.warn(JSON.stringify({
      scope: 'ebay_reprice',
      correlation_id: correlationId,
      offer_id: offerId,
      outcome: 'best_offer_coordination_failed',
      reason: String(e?.message || 'offer update failed')
    }));
    return null;
  }
  return {
    auto_accept_before: plan.auto_accept_price,
    auto_accept_after: plan.proposed_auto_accept_price,
    auto_decline_before: plan.auto_decline_price,
    auto_decline_after: plan.proposed_auto_decline_price
  };
}

/**
 * Updates the Buy-It-Now / listing price on an active eBay listing through the Sell Inventory API
 * by updating pricingSummary.price on the offer. Resolves the offer from D1 / getOffers by SKU,
 * migrating a single legacy listing when needed.
 *
 * When eBay rejects the price with error 25002 (Best Offer Auto Accept at or above the new BIN),
 * the same update retries with a coordinated auto accept price lowered below the new BIN.
 *
 * @returns {Promise<{ success: boolean, message?: string, ack?: string, price: string, offer_id?: string, coordinated_best_offer?: object }>}
 */
export async function updateEbayListingPrice(env, accessToken, listingId, newPrice, skuHint = null, options = {}) {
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
      const reason = entry?.message || 'no Sell Inventory offer exists and migration was rejected';
      const err = new Error(`Listing #${cleanId} cannot be repriced through the eBay Sell Inventory API (${reason}). Auction, variation, or ineligible listings cannot be revised.`);
      err.statusCode = 409;
      err.code = 'EBAY_LISTING_NOT_MIGRATED';
      throw err;
    }
  }

  const resolvedSku = String(offer.sku || skuHint || '').trim();
  let coordinatedBestOffer = null;
  try {
    if (resolvedSku) {
      await bulkUpdateEbayPriceQuantity(env, accessToken, {
        sku: resolvedSku,
        offerId: offer.offerId,
        price: formattedPrice,
        correlationId: options?.correlationId || null
      });
    } else {
      await updateOffer(env, accessToken, offer.offerId, {
        pricingSummary: { price: { currency: 'USD', value: formattedPrice } }
      });
    }
  } catch (priceErr) {
    if (Number(priceErr?.errorId) === 25002) {
      const coordinated = await tryCoordinateBestOfferAutoAccept(
        env,
        accessToken,
        offer.offerId,
        numPrice,
        options?.correlationId || null
      );
      if (coordinated) {
        coordinatedBestOffer = coordinated;
      } else {
        throw priceErr;
      }
    } else {
      throw priceErr;
    }
  }

  // Read-back verification: the baseline may only advance after eBay confirms the new BIN price.
  const readBack = await readBackEbayListingPrice(env, accessToken, {
    offerId: offer.offerId,
    listingId: cleanId,
    skuHint: resolvedSku || skuHint || null
  });
  if (!readBack.ok || Math.abs(Number(readBack.price) - numPrice) >= 0.005) {
    const readBackLabel = readBack.price != null ? `$${Number(readBack.price).toFixed(2)}` : 'no price';
    const err = new Error(
      `eBay price read-back mismatch on listing #${cleanId}: expected $${formattedPrice}, eBay shows ${readBackLabel}. Outpost was not changed.`
    );
    err.statusCode = 409;
    err.code = 'EBAY_PRICE_NOT_PERSISTED';
    err.expected_price = formattedPrice;
    err.ebay_read_back_price = readBack.price;
    err.correlationId = options?.correlationId || null;
    throw err;
  }

  if (coordinatedBestOffer) {
    return {
      success: true,
      message: `Price successfully updated to $${formattedPrice} on eBay listing #${cleanId}. Best Offer auto accept was lowered from $${coordinatedBestOffer.auto_accept_before.toFixed(2)} to $${coordinatedBestOffer.auto_accept_after.toFixed(2)} (below the new Buy It Now price).`,
      ack: 'Success',
      price: formattedPrice,
      offer_id: offer.offerId,
      sku: resolvedSku || null,
      method: 'coordinated_offer_update',
      read_back_price: readBack.price,
      verified: true,
      coordinated_best_offer: coordinatedBestOffer
    };
  }

  return {
    success: true,
    message: `Price successfully updated to $${formattedPrice} on eBay listing #${cleanId}`,
    ack: 'Success',
    price: formattedPrice,
    offer_id: offer.offerId,
    sku: resolvedSku || null,
    method: resolvedSku ? 'bulk_update_price_quantity' : 'update_offer',
    read_back_price: readBack.price,
    verified: true
  };
}

/**
 * Truncates a raw listing title to eBay's 80-character limit at word boundaries.
 */
function normalizeEbayListingTitle(rawTitle) {
  let title = String(rawTitle || '').trim();
  if (title.length > 80) {
    const truncated = title.substring(0, 80);
    const lastSpace = truncated.lastIndexOf(' ');
    title = (lastSpace > 40 ? truncated.substring(0, lastSpace) : truncated).trim();
  }
  return title;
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

export function buildEbayItemSpecificsList(listingData = {}, cleanSku = '') {
  const specificsList = [];
  const brandVal = resolveEffectiveItemBrand(listingData, listingData);
  if (brandVal) specificsList.push({ name: 'Brand', value: brandVal });
  if (cleanSku) specificsList.push({ name: 'MPN', value: cleanSku });
  if (listingData.productType) specificsList.push({ name: 'Type', value: listingData.productType });
  const objectType = resolveEbayObjectType(listingData);
  if (objectType) specificsList.push({ name: 'Object Type', value: objectType });
  if (listingData.sport) {
    const sportTarget = resolveSemanticAspectTarget(
      'sport_genre',
      { category: listingData.productType, sport_genre: listingData.sport, item_name: listingData.title },
      { team_or_band: listingData.team }
    );
    const sportVal = sportTarget.key === 'Genre' ? cleanGenreValue(sportTarget.value) : sportTarget.value;
    if (sportVal) specificsList.push({ name: sportTarget.key, value: sportVal });
  }
  if (listingData.athlete) specificsList.push({ name: 'Player/Athlete', value: listingData.athlete });
  if (listingData.team) {
    const teamTarget = resolveSemanticAspectTarget(
      'team_or_band',
      { category: listingData.productType, sport_genre: listingData.sport, item_name: listingData.title },
      { team_or_band: listingData.team }
    );
    if (teamTarget.value) specificsList.push({ name: teamTarget.key, value: teamTarget.value });
  }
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
 * Merges listing revisions into the existing Sell Inventory item and replaces it by SKU.
 * Retries without product.aspects when eBay rejects a category-specific aspect payload.
 */
async function updateInventoryItemForRevise(env, accessToken, inventorySku, { title, descriptionHtml, pictureUrls, quantity, conditionEnum, conditionDescription, aspects, conditionDescriptors }) {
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
  if (descriptionHtml) mergedProduct.description = sanitizeEbayDescription(descriptionHtml);
  if (Array.isArray(pictureUrls) && pictureUrls.length > 0) mergedProduct.imageUrls = pictureUrls.slice(0, 24);
  if (aspects && Object.keys(aspects).length > 0) {
    mergedProduct.aspects = { ...(existingProduct.aspects || {}), ...aspects };
  }

  const payload = { ...existing, product: mergedProduct };
  delete payload.sku;
  if (conditionEnum) payload.condition = conditionEnum;
  const cleanConditionDescription = String(conditionDescription || '').trim();
  if (cleanConditionDescription) payload.conditionDescription = cleanConditionDescription.slice(0, 1000);
  if (quantity != null) {
    payload.availability = {
      ...(existing.availability || {}),
      shipToLocationAvailability: {
        ...(existing.availability?.shipToLocationAvailability || {}),
        quantity
      }
    };
  }
  // Condition descriptor tri-state: array sets, empty array or explicit null clears a stale
  // descriptor set, undefined leaves the existing inventory item field untouched.
  if (Array.isArray(conditionDescriptors)) {
    if (conditionDescriptors.length > 0) {
      payload.conditionDescriptors = conditionDescriptors;
    } else {
      delete payload.conditionDescriptors;
    }
  } else if (conditionDescriptors === null) {
    delete payload.conditionDescriptors;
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
 *
 * @returns {Promise<{ success: boolean, action: string, listing_id: string, ebay_url: string, price: string, title: string, ack: string, offer_id?: string, inventory_sku?: string }>}
 */
export async function reviseEbayListing(env, accessToken, listingId, listingData = {}) {
  if (!accessToken) throw new Error('eBay access token is required');
  const cleanId = String(listingId || '').replace(/[^0-9]/g, '');
  if (!cleanId) throw new Error('Invalid eBay Listing ID');

  const title = listingData.title ? normalizeEbayListingTitle(listingData.title) : '';
  const numPrice = listingData.price != null ? Number(listingData.price) : null;
  if (numPrice !== null && (isNaN(numPrice) || numPrice <= 0)) {
    throw new Error('Listing price must be a positive number');
  }
  const formattedPrice = numPrice !== null ? numPrice.toFixed(2) : null;
  const cleanSku = String(listingData.sku || '').trim().slice(0, 50);
  const rawHtml = listingData.descriptionHtml || listingData.htmlBody || listingData.description || '';
  const descriptionHtml = rawHtml ? sanitizeEbayDescription(String(rawHtml)) : '';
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

  const explicitCategoryId = String(listingData.categoryId || listingData.category_id || '').trim();
  const conditionEnum = (listingData.conditionId != null || listingData.condition || listingData.conditionEnum)
    ? resolveListingConditionEnum(listingData)
    : null;
  assertConditionAllowedByPolicy(conditionEnum, {
    policyEnums: listingData.conditionPolicyEnums,
    categoryId: explicitCategoryId
  });
  const aspects = buildInventoryAspects(listingData, inventorySku);
  const rawConditionDescriptors = listingData.conditionDescriptors;
  const conditionDescriptors = rawConditionDescriptors === null
    ? null
    : (rawConditionDescriptors === undefined ? undefined : buildInventoryConditionDescriptors(rawConditionDescriptors));

  await updateInventoryItemForRevise(env, accessToken, inventorySku, {
    title,
    descriptionHtml,
    pictureUrls,
    quantity,
    conditionEnum,
    conditionDescription: listingData.conditionDescription,
    aspects,
    conditionDescriptors
  });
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

async function suggestEbayLeafCategory(env, accessToken, query) {
  const cleanQuery = String(query || '')
    .replace(/["'🖋️🏆🎸⚾🏈🏀🏒]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
  if (!cleanQuery) return null;

  // eBay Commerce Taxonomy API (returns guaranteed leaf categories)
  try {
    const taxUrl = `${getEbayApiBase(env)}/commerce/taxonomy/v1/category_tree/0/get_category_suggestions?q=${encodeURIComponent(cleanQuery)}`;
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

  const title = normalizeEbayListingTitle(rawTitle);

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
    categoryId = await suggestEbayLeafCategory(env, accessToken, `${listingData.category || ''} ${title}`.trim()) || '';
  }
  if (!categoryId) {
    const cat = String(listingData.category || '').toLowerCase();
    const ttl = title.toLowerCase();
    if (cat.includes('card') || ttl.includes('card') || ttl.includes('psa') || ttl.includes('bgs') || ttl.includes('beckett')) {
      // Leaf category "Trading Card Singles"; non-leaf 213 makes Taxonomy aspects return HTTP 400.
      categoryId = '261328';
    } else if (cat.includes('media') || cat.includes('book') || cat.includes('dvd')) {
      categoryId = '267';
    } else if (cat.includes('electronic') || cat.includes('computer')) {
      categoryId = '9355';
    } else {
      categoryId = '212';
    }
  }

  const descriptionHtml = sanitizeEbayDescription(String(listingData.descriptionHtml || listingData.htmlBody || listingData.description || `<p>${title}</p>`));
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

  const conditionEnum = resolveListingConditionEnum(listingData);
  assertConditionAllowedByPolicy(conditionEnum, {
    policyEnums: listingData.conditionPolicyEnums,
    categoryId
  });
  const aspects = buildInventoryAspects(listingData, cleanSku);
  const conditionDescriptors = buildInventoryConditionDescriptors(listingData.conditionDescriptors);

  await createOrReplaceInventoryItem(env, accessToken, cleanSku, buildInventoryItemPayload({
    title,
    descriptionHtml,
    pictureUrls,
    quantity,
    conditionEnum,
    conditionDescription: listingData.conditionDescription,
    aspects,
    conditionDescriptors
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
    const summary = summarizeOrderFinancesTransactions(cleanOrderId, transactions);

    console.log(JSON.stringify({
      event: 'ebay_finances_fetch',
      order_id: cleanOrderId,
      transaction_count: summary.transaction_count,
      seller_gross_amount: summary.seller_gross_amount,
      ebay_collected_tax: summary.ebay_collected_tax,
      final_value_fee: summary.final_value_fee,
      shipping_label_debits: summary.shipping_label_debits,
      shipping_label_credits: summary.shipping_label_credits,
      shipping_label_cost: summary.shipping_label_cost,
      has_shipping_label_txns: summary.has_shipping_label_txns,
      outcome: 'ok'
    }));

    return summary;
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
      const refs = Array.isArray(t.references)
        ? t.references
            .filter(r => r && (r.referenceId || r.referenceType))
            .slice(0, 10)
            .map(r => ({
              referenceId: r.referenceId || null,
              referenceType: r.referenceType || null
            }))
        : undefined;
      return {
        transactionId: t.transactionId || null,
        transactionType: t.transactionType || null,
        bookingEntry: t.bookingEntry || null,
        transactionDate: t.transactionDate || null,
        amount: t.amount?.value ? parseFloat(t.amount.value) : (typeof t.amount === 'number' ? t.amount : null),
        feeBasisAmount: t.totalFeeBasisAmount?.value
          ? parseFloat(t.totalFeeBasisAmount.value)
          : (orderLineItems[0]?.feeBasisAmount?.value ? parseFloat(orderLineItems[0].feeBasisAmount.value) : null),
        feeType: t.feeType || orderLineItems[0]?.feeType || null,
        references: refs && refs.length > 0 ? refs : undefined,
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
  } else {
    const finSellerGross = financeData?.seller_gross_amount ?? financeData?.gross_sale_amount ?? 0;
    if (finSellerGross > 0) {
      if (buyerShippingPaid > 0 && finSellerGross > buyerShippingPaid) {
        grossSalePrice = round2(finSellerGross - buyerShippingPaid);
      } else {
        grossSalePrice = round2(finSellerGross);
      }
    } else if (item.current_list_price && item.current_list_price > 0) {
      grossSalePrice = item.current_list_price;
    } else if (item.actual_sell_price && item.actual_sell_price > 0) {
      grossSalePrice = item.actual_sell_price;
    }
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
    finalValueFee = round2(financeData.final_value_fee || 0);
    promotedListingFee = round2(financeData.promoted_listing_fee || 0);
    shippingLabelCost = financeData.has_shipping_label_txns
      ? round2(financeData.shipping_label_cost || 0)
      : (Number(financeData.shipping_label_cost || 0) > 0
        ? round2(financeData.shipping_label_cost)
        : (item.est_shipping_cost || 0));
    paymentProcessingFee = round2(financeData.payment_processing_fee || 0);
    regulatoryFee = round2(financeData.regulatory_fee || 0);
    totalEbayFees = round2(finalValueFee + promotedListingFee + shippingLabelCost + paymentProcessingFee + regulatoryFee);
    promotedRate = financeData.promoted_listing_rate ?? promotedRate;
    promotedActive = Boolean(financeData.promoted_listing_active || promotedListingFee > 0);
  } else {
    finalValueFee = parseFloat((grossSalePrice * feePct + flatFee).toFixed(2));
    promotedListingFee = promotedRate > 0 ? parseFloat((grossSalePrice * (promotedRate / 100)).toFixed(2)) : 0;
    shippingLabelCost = item.est_shipping_cost || 0;
    totalEbayFees = parseFloat((finalValueFee + promotedListingFee + shippingLabelCost).toFixed(2));
    promotedActive = promotedListingFee > 0;
  }

  // Canonical fee split: platform_fees_amt holds FVF + regulatory ONLY.
  // promoted_listing_fee and payment_processing_amt live in their own columns (zero double-counting).
  const platformFeesAmt = round2(finalValueFee + regulatoryFee);
  const actualShippingCost = round2(shippingLabelCost);
  const netProceeds = round2(grossSalePrice + buyerShippingPaid - platformFeesAmt - promotedListingFee - paymentProcessingFee - actualShippingCost);
  let bundleChildrenCost = 0;
  if (env?.DB && item?.id) {
    const bRow = await env.DB.prepare(
      'SELECT COALESCE(SUM(true_total_cost), 0) AS c FROM auction_items WHERE bundle_parent_id = ? AND user_id = ?'
    ).bind(item.id, userId).first().catch(() => null);
    bundleChildrenCost = Number(bRow?.c || 0);
  }
  const vineCost = resolveVineLandingCost(item);
  const baseItemCost = vineCost ? vineCost.trueTotalCost : (item.true_total_cost || (item.unit_price || 0));
  const trueCost = round2(baseItemCost + bundleChildrenCost);
  const netProfit = round2(netProceeds - trueCost);
  // T-09 item 2: roi_pct is NOT computed here. normalizeSaleInput derives it from
  // computeSaleMetrics using the same net_proceeds and true_total_cost, so this
  // path cannot drift from the other three.

  // T-11 item 8: daysBetween returns null for an invalid ordering (sale date
  // before acquisition). That null is passed straight through so the row is
  // EXCLUDED from AVG(days_to_sell) instead of contributing a phantom zero.
  const startDate = item.date_listed || item.date_acquired;
  const daysToSell = daysBetween(startDate, saleDate);

  const priorSale = await env.DB.prepare(
    'SELECT id, listing_price_at_sale FROM auction_sales WHERE item_id = ? AND user_id = ?'
  ).bind(item.id, userId).first();

  const preservedListingPriceAtSale =
    (priorSale?.listing_price_at_sale != null && Number(priorSale.listing_price_at_sale) > 0)
      ? Number(priorSale.listing_price_at_sale)
      : (item.current_list_price != null && Number(item.current_list_price) > 0
        ? Number(item.current_list_price)
        : null);
  const salePriceSource = (orderData?.lineItemCost > 0 || financeData?.finances_available)
    ? 'ebay_order'
    : 'legacy';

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
    listing_price_at_sale: preservedListingPriceAtSale,
    sale_price_source: salePriceSource,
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
      const actualPlatformFees = parseFloat((finalValueFee + promotedListingFee + paymentProcessingFee + regulatoryFee).toFixed(2));
      const feeDelta = parseFloat((actualPlatformFees - estimatedFees).toFixed(4));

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
 * Inventory API using the local SKU.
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

  // Fallback after a Browse 404/400/403 (ended, draft, or private seller listing):
  // Sell Inventory API offer plus inventory_item lookup when a local SKU exists in D1.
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
            condition: inventoryData.condition || null,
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

    }
  }

  if (browseStatus === 404) {
    const hint = userTokenMissing
      ? ' Connect your eBay account in Settings to pull ended or draft seller listings from the eBay Sell Inventory API.'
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

// ============================================================
// Recommendation #3 (Phase 3A): Operations REST Helpers
// Pure REST JSON only, AbortSignal.timeout(15000) via fetchWithTimeout.
// ============================================================

function getEbayFinancesBase(env) {
  return isEbaySandbox(env)
    ? 'https://apiz.sandbox.ebay.com'
    : 'https://apiz.ebay.com';
}

/**
 * Extracts normalized, deterministic ebay_reconciliation_fee_lines rows from a
 * list of eBay Finances API transactions for a single order/reconciliation.
 */
export function extractFeeLinesFromTransactions(rawTransactions, meta = {}) {
  const { reconciliationId, saleId, userId, ebayOrderId } = meta;
  if (!reconciliationId || !saleId || !userId || !ebayOrderId) return [];
  const txns = Array.isArray(rawTransactions) ? rawTransactions : [];
  const lines = [];
  let idx = 0;

  const pushLine = (txnType, feeType, amount, description, occurredAt, bookingEntry = null) => {
    const num = Number(amount);
    if (!Number.isFinite(num) || num === 0) return;
    const isCredit = String(bookingEntry || '').toUpperCase() === 'CREDIT' || String(txnType || '').toUpperCase() === 'CREDIT';
    const mag = parseFloat(Math.abs(num).toFixed(2));
    if (mag === 0) return;
    const signed = isCredit && String(txnType || '').toUpperCase() !== 'SALE' ? -mag : mag;
    lines.push({
      id: `fl-${reconciliationId}-${idx++}`,
      reconciliation_id: reconciliationId,
      sale_id: saleId,
      user_id: userId,
      ebay_order_id: ebayOrderId,
      transaction_type: String(txnType || 'UNKNOWN').toUpperCase(),
      fee_type: String(feeType || 'OTHER').toUpperCase(),
      amount: signed,
      description: description ? String(description).slice(0, 240) : null,
      occurred_at: occurredAt || null
    });
  };

  for (const txn of txns) {
    const type = String(txn?.transactionType || '').toUpperCase();
    const bookingEntry = txn?.bookingEntry || null;
    const occurredAt = txn?.transactionDate || null;
    const txnAmt = parseFloat(txn?.amount?.value || '0');
    const memo = txn?.transactionMemo || null;

    if (type === 'SALE') {
      let sawMarketplaceFee = false;
      const orderLineItems = Array.isArray(txn?.orderLineItems) ? txn.orderLineItems : [];
      for (const oli of orderLineItems) {
        const mpFees = Array.isArray(oli?.marketplaceFees) ? oli.marketplaceFees : [];
        for (const mf of mpFees) {
          const fAmt = parseFloat(mf?.amount?.value || '0');
          if (fAmt !== 0) {
            sawMarketplaceFee = true;
            pushLine(type, mf?.feeType || 'FINAL_VALUE_FEE', fAmt, mf?.memo || memo, occurredAt, 'DEBIT');
          }
        }
      }
      if (!sawMarketplaceFee && txn?.totalFeeAmount?.value) {
        pushLine(type, 'FINAL_VALUE_FEE', parseFloat(txn.totalFeeAmount.value), memo, occurredAt, 'DEBIT');
      }
    } else if (type === 'SHIPPING_LABEL') {
      pushLine(type, 'SHIPPING_LABEL', txnAmt, memo || 'eBay shipping label', occurredAt, bookingEntry);
    } else if (type === 'NON_SALE_CHARGE') {
      const fType = String(txn?.feeType || txn?.orderLineItems?.[0]?.feeType || 'NON_SALE_CHARGE').toUpperCase();
      pushLine(type, fType, txnAmt, memo, occurredAt, bookingEntry);
    } else if (type === 'REFUND' || type === 'DISPUTE' || type === 'CREDIT') {
      pushLine(type, type, txnAmt, memo, occurredAt, bookingEntry);
    }
  }
  return lines;
}

function isShippingLabelAdjustmentTxn(txn) {
  const type = String(txn?.transactionType || '').toUpperCase();
  if (type === 'SHIPPING_LABEL') return true;
  if (type !== 'CREDIT' && type !== 'REFUND') return false;
  const feeType = String(txn?.feeType || txn?.orderLineItems?.[0]?.feeType || '').toUpperCase();
  const memo = String(txn?.transactionMemo || '').toUpperCase();
  const refs = Array.isArray(txn?.references)
    ? txn.references.map(r => `${r?.referenceType || ''} ${r?.referenceId || ''}`).join(' ').toUpperCase()
    : '';
  const combined = `${feeType} ${memo} ${refs}`;
  return combined.includes('SHIPPING_LABEL') || combined.includes('SHIPPING LABEL') || (combined.includes('VOID') && combined.includes('LABEL'));
}

/**
 * Parses a group of Finances API transactions for a single order into the
 * exact summary structure stored in ebay_fee_reconciliations.
 *
 * Canonical rules:
 *   - Honor bookingEntry (CREDIT reduces expense, DEBIT increases expense).
 *   - Net SHIPPING_LABEL debits and credits (voided/refunded labels).
 *   - Track has_shipping_label_txns so $0.00 voided-label orders are distinct from unposted labels.
 *   - Exclude pass-through eBay-collected sales tax from seller_gross_amount / gross_sale_amount.
 */
export function summarizeOrderFinancesTransactions(orderId, rawTransactions = []) {
  const transactions = Array.isArray(rawTransactions) ? rawTransactions : [];
  let finalValueFee = 0;
  let promotedListingFee = 0;
  let shippingLabelDebits = 0;
  let shippingLabelCredits = 0;
  let shippingLabelTxnCount = 0;
  let paymentProcessingFee = 0;
  let regulatoryFee = 0;
  let refundTotal = 0;
  let disputeTotal = 0;
  let promotedListingRate = null;
  let promotedListingActive = false;
  let sellerGrossAmount = 0;
  let ebayCollectedTax = 0;

  for (const txn of transactions) {
    const type = String(txn?.transactionType || '').toUpperCase();
    const bookingEntry = String(txn?.bookingEntry || '').toUpperCase();
    const isCredit = bookingEntry === 'CREDIT';
    const amount = Math.abs(parseFloat(txn?.amount?.value || '0') || 0);

    if (type === 'SALE') {
      const feeBasis = Math.abs(parseFloat(txn?.totalFeeBasisAmount?.value || txn?.orderLineItems?.[0]?.feeBasisAmount?.value || '0') || 0);
      let txnFvf = 0;
      let txnPromoted = 0;
      let txnReg = 0;
      let txnProc = 0;

      const orderLineItems = Array.isArray(txn?.orderLineItems) ? txn.orderLineItems : [];
      for (const oli of orderLineItems) {
        if (oli?.promotedListingRate) {
          promotedListingRate = parseFloat(oli.promotedListingRate);
          promotedListingActive = true;
        }
        const mpFees = Array.isArray(oli?.marketplaceFees) ? oli.marketplaceFees : [];
        for (const mf of mpFees) {
          const fType = String(mf?.feeType || '').toUpperCase();
          const fAmount = Math.abs(parseFloat(mf?.amount?.value || '0') || 0);
          if (fType.includes('FINAL_VALUE')) {
            txnFvf += fAmount;
          } else if (fType.includes('AD_FEE') || fType.includes('PROMOTED')) {
            txnPromoted += fAmount;
            promotedListingActive = true;
          } else if (fType.includes('REGULATORY')) {
            txnReg += fAmount;
          } else {
            txnProc += fAmount;
          }
        }
      }
      if (txnFvf === 0 && txn?.totalFeeAmount?.value != null) {
        txnFvf = Math.abs(parseFloat(txn.totalFeeAmount.value) || 0);
      }
      finalValueFee += txnFvf;
      promotedListingFee += txnPromoted;
      regulatoryFee += txnReg;
      paymentProcessingFee += txnProc;

      const saleTotalFee = txn?.totalFeeAmount?.value != null
        ? Math.abs(parseFloat(txn.totalFeeAmount.value) || 0)
        : (txnFvf + txnPromoted + txnReg + txnProc);
      const saleCreditAmount = bookingEntry !== 'DEBIT' ? amount : 0;
      const sellerGrossFromSale = saleCreditAmount > 0
        ? round2(saleCreditAmount + saleTotalFee)
        : round2(feeBasis);
      const taxFromSale = feeBasis > sellerGrossFromSale ? round2(feeBasis - sellerGrossFromSale) : 0;
      sellerGrossAmount += sellerGrossFromSale;
      ebayCollectedTax += taxFromSale;
    } else if (isShippingLabelAdjustmentTxn(txn)) {
      shippingLabelTxnCount += 1;
      if (isCredit || (type === 'CREDIT' && bookingEntry !== 'DEBIT')) {
        shippingLabelCredits += amount;
      } else {
        shippingLabelDebits += amount;
      }
    } else if (type === 'NON_SALE_CHARGE' || type === 'CREDIT') {
      const sign = (isCredit || (type === 'CREDIT' && bookingEntry !== 'DEBIT')) ? -1 : 1;
      const feeType = String(txn?.feeType || txn?.orderLineItems?.[0]?.feeType || '').toUpperCase();
      if (feeType.includes('FINAL_VALUE')) {
        finalValueFee += sign * amount;
      } else if (feeType.includes('AD_FEE') || feeType.includes('PROMOTED')) {
        promotedListingFee += sign * amount;
        if (sign > 0) promotedListingActive = true;
        if (txn?.orderLineItems?.[0]?.promotedListingRate) {
          promotedListingRate = parseFloat(txn.orderLineItems[0].promotedListingRate);
        }
      } else if (feeType.includes('REGULATORY')) {
        regulatoryFee += sign * amount;
      } else if (type === 'NON_SALE_CHARGE' || feeType) {
        paymentProcessingFee += sign * amount;
      }
    } else if (type === 'REFUND') {
      refundTotal += amount;
    } else if (type === 'DISPUTE') {
      disputeTotal += amount;
    }
  }

  finalValueFee = round2(Math.max(0, finalValueFee));
  promotedListingFee = round2(Math.max(0, promotedListingFee));
  regulatoryFee = round2(Math.max(0, regulatoryFee));
  paymentProcessingFee = round2(Math.max(0, paymentProcessingFee));
  shippingLabelDebits = round2(Math.max(0, shippingLabelDebits));
  shippingLabelCredits = round2(Math.max(0, shippingLabelCredits));
  const shippingLabelCost = round2(Math.max(0, shippingLabelDebits - shippingLabelCredits));
  const hasShippingLabelTxns = shippingLabelTxnCount > 0;
  sellerGrossAmount = round2(Math.max(0, sellerGrossAmount));
  ebayCollectedTax = round2(Math.max(0, ebayCollectedTax));

  const totalEbayFees = round2(finalValueFee + promotedListingFee + shippingLabelCost + paymentProcessingFee + regulatoryFee);
  return {
    finances_available: true,
    order_id: String(orderId || '').trim(),
    gross_sale_amount: sellerGrossAmount,
    seller_gross_amount: sellerGrossAmount,
    ebay_collected_tax: ebayCollectedTax,
    final_value_fee: finalValueFee,
    promoted_listing_fee: promotedListingFee,
    shipping_label_debits: shippingLabelDebits,
    shipping_label_credits: shippingLabelCredits,
    shipping_label_cost: shippingLabelCost,
    has_shipping_label_txns: hasShippingLabelTxns,
    payment_processing_fee: paymentProcessingFee,
    regulatory_fee: regulatoryFee,
    refund_total: round2(refundTotal),
    dispute_total: round2(disputeTotal),
    total_ebay_fees: totalEbayFees,
    promoted_listing_rate: promotedListingRate,
    promoted_listing_active: promotedListingActive,
    transaction_count: transactions.length,
    raw: transactions
  };
}

/**
 * GET /sell/fulfillment/v1/order/{orderId}
 * Fetches detailed order metadata (used boundedly when cancelRequests is empty on bulk getOrders).
 */
export async function fetchEbayOrderById(env, accessToken, orderId, timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS) {
  const cleanId = normalizeEbayOrderId(orderId);
  if (!cleanId) return { ok: false, status: 400, order: null, error: 'orderId is required', subrequests: 0 };
  const restBase = getEbayApiBase(env);
  try {
    const res = await fetchWithTimeout(`${restBase}/sell/fulfillment/v1/order/${encodeURIComponent(cleanId)}`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US'
      }
    }, timeoutMs);
    if (!res.ok) {
      const payload = await res.json().catch(() => null);
      const errObj = buildEbayRestError(res.status, payload, `eBay getOrder returned ${res.status}`);
      return { ok: false, status: res.status, order: null, error: errObj.message, subrequests: 1 };
    }
    const order = await res.json().catch(() => null);
    return { ok: true, status: res.status, order, subrequests: 1 };
  } catch (e) {
    return { ok: false, status: e?.isTimeout ? 504 : 502, order: null, error: e?.message || 'getOrder failed', subrequests: 1 };
  }
}

/**
 * GET /sell/fulfillment/v1/order/{orderId}/shipping_fulfillment
 */
export async function fetchEbayOrderShippingFulfillments(env, accessToken, orderId, timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS) {
  const cleanId = normalizeEbayOrderId(orderId);
  if (!cleanId) return { ok: false, status: 400, fulfillments: [], error: 'orderId is required', subrequests: 0 };
  const restBase = getEbayApiBase(env);
  try {
    const res = await fetchWithTimeout(
      `${restBase}/sell/fulfillment/v1/order/${encodeURIComponent(cleanId)}/shipping_fulfillment`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US'
        }
      },
      timeoutMs
    );
    if (!res.ok) {
      const payload = await res.json().catch(() => null);
      const errObj = buildEbayRestError(res.status, payload, `eBay shipping_fulfillment returned ${res.status}`);
      return { ok: false, status: res.status, fulfillments: [], error: errObj.message, subrequests: 1 };
    }
    const data = await res.json().catch(() => ({}));
    return {
      ok: true,
      status: res.status,
      fulfillments: Array.isArray(data?.fulfillments) ? data.fulfillments : [],
      subrequests: 1
    };
  } catch (e) {
    return {
      ok: false,
      status: e?.isTimeout ? 504 : 502,
      fulfillments: [],
      error: e?.message || 'shipping_fulfillment failed',
      subrequests: 1
    };
  }
}

/**
 * GET /sell/finances/v1/transaction with UTC transactionDate range filter.
 * Bounded pagination (maxPages default 2, limit default 200) to avoid subrequest storms.
 */
export async function fetchEbayFinancesTransactionsRange(
  env,
  accessToken,
  { sinceDays = 90, limit = 200, maxPages = 2, timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS } = {}
) {
  const financesBase = getEbayFinancesBase(env);
  const safeLimit = Math.min(Math.max(Number(limit) || 200, 1), 200);
  const safeMaxPages = Math.min(Math.max(Number(maxPages) || 2, 1), 3);
  const endIso = new Date().toISOString();
  const startIso = new Date(Date.now() - sinceDays * 86400000).toISOString();
  const dateFilter = `transactionDate:[${startIso}..${endIso}]`;
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US'
  };

  const transactions = [];
  let offset = 0;
  let subrequests = 0;
  let useFilter = true;

  for (let page = 0; page < safeMaxPages; page++) {
    const qs = new URLSearchParams({ limit: String(safeLimit), offset: String(offset) });
    if (useFilter && sinceDays > 0) qs.set('filter', dateFilter);
    const url = `${financesBase}/sell/finances/v1/transaction?${qs.toString()}`;
    let res;
    try {
      subrequests++;
      res = await fetchWithTimeout(url, { headers }, timeoutMs);
    } catch (e) {
      return {
        ok: false,
        status: e?.isTimeout ? 504 : 502,
        transactions,
        error: e?.message || 'Finances transactions fetch failed',
        subrequests
      };
    }

    if (res.status === 400 && useFilter && page === 0) {
      // Retry once without date filter if eBay rejects range syntax
      useFilter = false;
      page--;
      continue;
    }

    if (res.status === 204) {
      break;
    }

    if (!res.ok) {
      const payload = await res.json().catch(() => null);
      const errObj = buildEbayRestError(res.status, payload, `eBay Finances transaction returned ${res.status}`);
      return {
        ok: false,
        status: res.status,
        transactions: [],
        pending_scope_approval: res.status === 403,
        error: errObj.message,
        subrequests
      };
    }

    const data = await res.json().catch(() => ({}));
    const pageTxns = Array.isArray(data?.transactions) ? data.transactions : [];
    transactions.push(...pageTxns);
    const total = Number(data?.total);
    offset += pageTxns.length;
    if (pageTxns.length < safeLimit) break;
    if (Number.isFinite(total) && total > 0 && offset >= total) break;
  }

  return { ok: true, status: 200, transactions, subrequests };
}

/**
 * GET /sell/finances/v1/payout
 */
export async function fetchEbayPayouts(
  env,
  accessToken,
  { limit = 50, timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS } = {}
) {
  const financesBase = getEbayFinancesBase(env);
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  try {
    const res = await fetchWithTimeout(
      `${financesBase}/sell/finances/v1/payout?limit=${safeLimit}&sort=payoutDate`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US'
        }
      },
      timeoutMs
    );
    if (res.status === 204) {
      return { ok: true, status: 204, payouts: [], subrequests: 1 };
    }
    if (!res.ok) {
      const payload = await res.json().catch(() => null);
      const errObj = buildEbayRestError(res.status, payload, `eBay Finances payout returned ${res.status}`);
      return {
        ok: false,
        status: res.status,
        payouts: [],
        pending_scope_approval: res.status === 403,
        error: errObj.message,
        subrequests: 1
      };
    }
    const data = await res.json().catch(() => ({}));
    return {
      ok: true,
      status: res.status,
      payouts: Array.isArray(data?.payouts) ? data.payouts : [],
      subrequests: 1
    };
  } catch (e) {
    return {
      ok: false,
      status: e?.isTimeout ? 504 : 502,
      payouts: [],
      error: e?.message || 'Finances payouts fetch failed',
      subrequests: 1
    };
  }
}

/**
 * GET /sell/finances/v1/seller_funds_summary
 */
export async function fetchEbaySellerFundsSummary(env, accessToken, timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS) {
  const financesBase = getEbayFinancesBase(env);
  try {
    const res = await fetchWithTimeout(
      `${financesBase}/sell/finances/v1/seller_funds_summary`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US'
        }
      },
      timeoutMs
    );
    if (!res.ok) {
      const payload = await res.json().catch(() => null);
      const errObj = buildEbayRestError(res.status, payload, `eBay seller_funds_summary returned ${res.status}`);
      return {
        ok: false,
        status: res.status,
        summary: null,
        pending_scope_approval: res.status === 403,
        error: errObj.message,
        subrequests: 1
      };
    }
    const data = await res.json().catch(() => null);
    return {
      ok: true,
      status: res.status,
      summary: {
        available_funds: parseFloat(data?.availableFunds?.value || '0') || 0,
        processing_funds: parseFloat(data?.processingFunds?.value || '0') || 0,
        funds_on_hold: parseFloat(data?.fundsOnHold?.value || '0') || 0,
        total_funds: parseFloat(data?.totalFunds?.value || '0') || 0,
        currency: data?.totalFunds?.currency || data?.availableFunds?.currency || 'USD'
      },
      subrequests: 1
    };
  } catch (e) {
    return {
      ok: false,
      status: e?.isTimeout ? 504 : 502,
      summary: null,
      error: e?.message || 'seller_funds_summary fetch failed',
      subrequests: 1
    };
  }
}

/**
 * GET /post-order/v2/return/search (Conditional Post-Order API v2 probe).
 * IMPORTANT: Post-Order API v2 requires `Authorization: IAF <user_token>` (NOT Bearer)
 * and may return 401/403 depending on eBay keyset provisioning. Never swallows failure.
 */
export async function fetchEbayPostOrderReturnsProbe(
  env,
  accessToken,
  { sinceDays = 90, limit = 50, timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS } = {}
) {
  const restBase = getEbayApiBase(env);
  const fromIso = new Date(Date.now() - sinceDays * 86400000).toISOString();
  const qs = new URLSearchParams({
    creation_date_range_from: fromIso,
    limit: String(Math.min(Math.max(Number(limit) || 50, 1), 200))
  });
  try {
    const res = await fetchWithTimeout(
      `${restBase}/post-order/v2/return/search?${qs.toString()}`,
      {
        headers: {
          Authorization: `IAF ${accessToken}`,
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US'
        }
      },
      timeoutMs
    );
    if (res.status === 401 || res.status === 403) {
      const text = await res.text().catch(() => '');
      return {
        available: false,
        ok: false,
        status: res.status,
        capability: 'unavailable_scope_or_app_approval',
        returns: [],
        error: `Post-Order API v2 returned HTTP ${res.status}${text ? `: ${text.slice(0, 180)}` : ''}`,
        subrequests: 1
      };
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return {
        available: false,
        ok: false,
        status: res.status,
        capability: 'error',
        returns: [],
        error: `Post-Order API v2 returned HTTP ${res.status}${text ? `: ${text.slice(0, 180)}` : ''}`,
        subrequests: 1
      };
    }
    const data = await res.json().catch(() => ({}));
    const members = Array.isArray(data?.members)
      ? data.members
      : (Array.isArray(data?.returns) ? data.returns : []);
    return {
      available: true,
      ok: true,
      status: res.status,
      capability: 'available',
      returns: members,
      error: null,
      subrequests: 1
    };
  } catch (e) {
    return {
      available: false,
      ok: false,
      status: e?.isTimeout ? 504 : 502,
      capability: e?.isTimeout ? 'timeout' : 'error',
      returns: [],
      error: e?.message || 'Post-Order API v2 probe failed',
      subrequests: 1
    };
  }
}

// =========================================================================
// RECOMMENDATION #4: PRICING COMPS (REST JSON ONLY, ZERO SCRAPING)
// =========================================================================

/**
 * Searches active eBay fixed-price US listings via Browse API item_summary/search.
 * Uses the application client_credentials token (api_scope). Never swallows errors.
 */
export async function searchEbayActiveComps(env, appToken, {
  query,
  categoryId = null,
  limit = 50,
  timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS
} = {}) {
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) {
    return { ok: false, status: 400, data: null, errorCode: 'EMPTY_QUERY', errorMessage: 'Search query is required.' };
  }

  const params = new URLSearchParams({
    q: cleanQuery,
    limit: String(Math.min(100, Math.max(1, Number(limit) || 50))),
    filter: 'buyingOptions:{FIXED_PRICE},priceCurrency:USD,itemLocationCountry:US'
  });
  if (categoryId && /^\d+$/.test(String(categoryId).trim())) {
    params.set('category_ids', String(categoryId).trim());
  }

  const url = `${getEbayApiBase(env)}/buy/browse/v1/item_summary/search?${params.toString()}`;
  try {
    const res = await fetchWithTimeout(url, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${appToken}`,
        'Accept': 'application/json',
        'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US'
      }
    }, timeoutMs);

    const text = await res.text().catch(() => '');
    let data = null;
    try { data = text ? JSON.parse(text) : {}; } catch (_) { data = null; }

    if (!res.ok) {
      const firstErr = Array.isArray(data?.errors) ? data.errors[0] : null;
      return {
        ok: false,
        status: res.status,
        data: null,
        errorCode: firstErr?.errorId != null ? String(firstErr.errorId) : `HTTP_${res.status}`,
        errorMessage: firstErr?.message || firstErr?.longMessage || text.slice(0, 240) || `Browse API HTTP ${res.status}`
      };
    }

    return {
      ok: true,
      status: res.status,
      data: data || {},
      errorCode: null,
      errorMessage: null
    };
  } catch (e) {
    return {
      ok: false,
      status: e?.isTimeout ? 504 : 502,
      data: null,
      errorCode: e?.isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
      errorMessage: e?.message || 'Browse API request failed'
    };
  }
}

/**
 * Guarded capability probe for Marketplace Insights.
 * Production is structurally blocked (0 outbound requests) via ebayInsightsGuard.js.
 */
export async function probeMarketplaceInsightsCapability(env, timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS) {
  return probeSandboxMarketplaceInsights(env, timeoutMs);
}



