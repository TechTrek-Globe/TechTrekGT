/**
 * functions/utils/offerControl.js - Phase 2.1A Offers capability gating, preview
 * financial ledger, HMAC preview tokens, KV idempotency, and safe structured logging.
 *
 * Mirrors functions/utils/webhookControl.js (pure ESM, zero Node-only imports).
 * Zero Trading XML, zero Marketplace Insights imports/URLs, zero secrets or PII logged.
 */

import { computeFeeBreakdown } from '../../src/utils/feeEngine.js';
import { round2 } from './auction.js';
import { hasSellOfferScope, hasSellInventoryWriteScope } from './ebayScopes.js';

export const OFFER_IDEMPOTENCY_KV_PREFIX = 'outpost_offer_idem:v1:';
export const OFFER_ELIGIBLE_WATCHERS_KV_PREFIX = 'outpost_offer_eligible_watchers:v1:';
export const OFFER_PREVIEW_TOKEN_TTL_MS = 5 * 60 * 1000;
export const OFFER_IDEMPOTENCY_TTL_SEC = 600;
export const OFFER_ELIGIBLE_WATCHERS_TTL_SEC = 1800;
export const OFFER_PERMISSION_REQUIRED_MSG = 'Available after updating eBay permissions';
export const OFFER_ACTIONS_DISABLED_MSG = 'Responding to offers from Outpost is temporarily turned off. Nothing was sent to eBay.';
export const OFFER_WATCHER_UNAVAILABLE_MSG = 'Sending offers to watchers is not available yet.';
export const OFFER_NEGOTIATION_UNAVAILABLE_MSG = 'Checking eligible listings for watcher offers is not available right now.';
export const OFFER_MESSAGE_MAX_CHARS = 250;

export const ALLOWED_OFFER_ACTIONS = new Set([
  'accept',
  'counter',
  'decline',
  'send_watcher_offer'
]);

export const CLOSED_OFFER_STATUSES = new Set([
  'accepted',
  'declined',
  'expired',
  'withdrawn'
]);

const SAFE_LOG_KEYS = new Set([
  'event',
  'scope',
  'correlation_id',
  'action',
  'outcome',
  'below_floor',
  'ebay_http_status',
  'duration_ms',
  'offer_count',
  'adapter',
  'eligible_count',
  'graphql_gated'
]);

export function isOfferActionsEnabled(env) {
  return String(env?.EBAY_OFFERS_ACTIONS_ENABLED || '').trim().toLowerCase() !== 'false';
}

export function isOffersLiveGraphqlEnabled(env) {
  return String(env?.EBAY_OFFERS_LIVE_GRAPHQL_ENABLED || '').trim().toLowerCase() === 'true';
}

export function isWatcherOfferSendEnabled(env) {
  return String(env?.EBAY_WATCHER_OFFER_SEND_ENABLED || '').trim().toLowerCase() === 'true';
}

/**
 * Token-exact offer capability check (Phase 2.1A contract shape preserved).
 * Keeps sell.offer strictly separate from legacy sell.negotiation; watcher_offers
 * reflects explicit send flag (default false).
 */
export function evaluateOfferCapabilities(scopes, env) {
  return {
    offers: hasSellOfferScope(scopes),
    watcher_offers: isWatcherOfferSendEnabled(env),
    actions_enabled: isOfferActionsEnabled(env)
  };
}

/**
 * Extended Tranche 2.1B adapter capability evaluator.
 * Production /sell/negotiation/v1/find_eligible_items works under the 18-scope
 * token with zero sell.negotiation scope required; writes remain gated separately.
 */
export function evaluateOfferAdapterCapabilities(scopes, env) {
  const base = evaluateOfferCapabilities(scopes, env);
  return {
    ...base,
    watcher_offers_read: Boolean(hasSellInventoryWriteScope(scopes) || hasSellOfferScope(scopes)),
    graphql_enabled: isOffersLiveGraphqlEnabled(env)
  };
}

function resolveSameOriginNextUrl(nextRaw, baseOrigin, apiBase) {
  if (!nextRaw || typeof nextRaw !== 'string') return null;
  try {
    const resolved = new URL(nextRaw, apiBase);
    if (resolved.origin !== baseOrigin) return null;
    return resolved.toString();
  } catch (_) {
    return null;
  }
}

/**
 * Normalizes a single item returned by GET /sell/negotiation/v1/find_eligible_items.
 * Strictly strips any buyer PII and builds a safe Seller Hub link.
 */
export function normalizeEligibleWatcherItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const listingId = String(raw.listingId || raw.ebay_listing_id || '').trim();
  if (!listingId) return null;
  const priceVal = raw.listingPrice?.value ?? raw.price?.value ?? raw.listing_price ?? null;
  const parsedPrice = priceVal !== null && priceVal !== undefined && priceVal !== ''
    ? round2(Number(priceVal))
    : null;
  const discountPctRaw = raw.discountPercentage ?? raw.minimumDiscountPercentage ?? null;
  const parsedDiscount = discountPctRaw !== null && discountPctRaw !== undefined && discountPctRaw !== ''
    ? Number(discountPctRaw)
    : null;
  const title = raw.title ? String(raw.title).replace(/\u2014/g, '-').trim().slice(0, 120) : null;
  const interestedCountRaw = raw.interestedBuyerCount ?? raw.watchCount ?? null;
  const interestedCount = interestedCountRaw !== null && Number.isFinite(Number(interestedCountRaw))
    ? Math.max(0, parseInt(String(interestedCountRaw), 10))
    : null;

  return {
    ebay_listing_id: listingId,
    title,
    list_price: Number.isFinite(parsedPrice) ? parsedPrice : null,
    min_discount_pct: Number.isFinite(parsedDiscount) ? parsedDiscount : null,
    interested_count: interestedCount,
    seller_hub_url: `https://www.ebay.com/sh/lst/active?keyword=${encodeURIComponent(listingId)}`
  };
}

/**
 * Read-only fetch against GET /sell/negotiation/v1/find_eligible_items.
 * Follows same-origin `next` pagination links with a cycle guard and AbortSignal.timeout.
 * Requires zero sell.negotiation scope under the verified Production 18-scope token.
 * Zero retries on 401/403/429/timeout.
 */
export async function fetchNegotiationEligibleItems({
  apiBase = 'https://api.ebay.com',
  accessToken,
  fetchFn = fetch,
  limit = 25,
  maxPages = 8,
  timeoutMs = 15000
} = {}) {
  const cleanBase = String(apiBase || 'https://api.ebay.com').replace(/\/+$/, '');
  if (!accessToken || typeof accessToken !== 'string') {
    return {
      ok: false,
      http_status: null,
      outcome: 'ungranted',
      items: [],
      pages_fetched: 0,
      truncated: false,
      message: OFFER_NEGOTIATION_UNAVAILABLE_MSG
    };
  }

  let baseOrigin;
  try {
    baseOrigin = new URL(cleanBase).origin;
  } catch (_) {
    return {
      ok: false,
      http_status: null,
      outcome: 'error',
      items: [],
      pages_fetched: 0,
      truncated: false,
      message: OFFER_NEGOTIATION_UNAVAILABLE_MSG
    };
  }

  const safeLimit = Math.max(1, Math.min(200, parseInt(String(limit || 25), 10) || 25));
  const safeMaxPages = Math.max(1, Math.min(20, parseInt(String(maxPages || 8), 10) || 8));
  const seenUrls = new Set();
  const seenListings = new Set();
  const items = [];
  let nextUrl = `${cleanBase}/sell/negotiation/v1/find_eligible_items?limit=${safeLimit}`;
  let pagesFetched = 0;
  let lastStatus = null;

  while (nextUrl && pagesFetched < safeMaxPages) {
    if (seenUrls.has(nextUrl)) {
      break;
    }
    seenUrls.add(nextUrl);
    pagesFetched++;

    let res;
    try {
      res = await fetchFn(nextUrl, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US',
          Accept: 'application/json'
        },
        signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(timeoutMs)
          : undefined
      });
    } catch (e) {
      const isTimeout = Boolean(e?.isTimeout || e?.name === 'TimeoutError' || e?.name === 'AbortError');
      return {
        ok: false,
        http_status: isTimeout ? 504 : null,
        outcome: isTimeout ? 'timeout' : 'error',
        items,
        pages_fetched: pagesFetched,
        truncated: false,
        message: isTimeout
          ? 'eBay took too long to respond while checking eligible listings.'
          : OFFER_NEGOTIATION_UNAVAILABLE_MSG
      };
    }

    lastStatus = Number(res?.status || 0);
    if (lastStatus === 401 || lastStatus === 403) {
      return {
        ok: false,
        http_status: lastStatus,
        outcome: 'ungranted',
        items: [],
        pages_fetched: pagesFetched,
        truncated: false,
        message: OFFER_WATCHER_UNAVAILABLE_MSG
      };
    }
    if (!res?.ok) {
      return {
        ok: false,
        http_status: lastStatus || 502,
        outcome: lastStatus === 429 ? 'rate_limited' : 'error',
        items: [],
        pages_fetched: pagesFetched,
        truncated: false,
        message: OFFER_NEGOTIATION_UNAVAILABLE_MSG
      };
    }

    let data;
    try {
      data = await res.json();
    } catch (_) {
      return {
        ok: false,
        http_status: lastStatus || 502,
        outcome: 'error',
        items,
        pages_fetched: pagesFetched,
        truncated: false,
        message: OFFER_NEGOTIATION_UNAVAILABLE_MSG
      };
    }

    const pageItems = Array.isArray(data?.eligibleItems) ? data.eligibleItems : [];
    for (const raw of pageItems) {
      const normalized = normalizeEligibleWatcherItem(raw);
      if (!normalized || seenListings.has(normalized.ebay_listing_id)) continue;
      seenListings.add(normalized.ebay_listing_id);
      items.push(normalized);
    }

    const safeNext = resolveSameOriginNextUrl(data?.next, baseOrigin, cleanBase);
    if (!safeNext || seenUrls.has(safeNext)) {
      nextUrl = null;
    } else {
      nextUrl = safeNext;
    }
  }

  const truncated = Boolean(nextUrl && pagesFetched >= safeMaxPages);
  return {
    ok: true,
    http_status: lastStatus || 200,
    outcome: 'ok',
    items,
    pages_fetched: pagesFetched,
    truncated,
    message: null
  };
}

export async function readEligibleWatcherItemsSnapshot(env, userId) {
  if (!env?.RATE_LIMIT_KV || !userId) return [];
  try {
    const cached = await env.RATE_LIMIT_KV.get(
      `${OFFER_ELIGIBLE_WATCHERS_KV_PREFIX}${String(userId).trim()}`,
      { type: 'json' }
    );
    return Array.isArray(cached?.items) ? cached.items : [];
  } catch (_) {
    return [];
  }
}

export async function writeEligibleWatcherItemsSnapshot(env, userId, items) {
  if (!env?.RATE_LIMIT_KV || !userId) return;
  try {
    await env.RATE_LIMIT_KV.put(
      `${OFFER_ELIGIBLE_WATCHERS_KV_PREFIX}${String(userId).trim()}`,
      JSON.stringify({
        items: Array.isArray(items) ? items : [],
        synced_at: new Date().toISOString()
      }),
      { expirationTtl: OFFER_ELIGIBLE_WATCHERS_TTL_SEC }
    );
  } catch (_) {
    // Fail-open on snapshot cache writes
  }
}

/**
 * Sanitizes an optional buyer message: trims, strips control chars and literal
 * em dashes, truncates to 250 chars, and returns '' when blank.
 */
export function sanitizeOfferMessage(raw) {
  if (raw === null || raw === undefined) return '';
  const cleaned = String(raw)
    .replace(/\u2014/g, '-')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .trim();
  if (!cleaned) return '';
  return cleaned.slice(0, OFFER_MESSAGE_MAX_CHARS);
}

/**
 * Computes a SHA-256 hex digest of the sanitized message so preview tokens bind
 * to the exact message without storing raw text in tokens or logs.
 */
export async function hashOfferMessage(message) {
  const bytes = new TextEncoder().encode(String(message || ''));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Anchors preview financials strictly to computeFeeBreakdown (src/utils/feeEngine.js)
 * and canonical floor precedence (item.floor_price -> item.min_sell_price -> breakEvenFloor).
 */
export function buildOfferPreviewFinancials({ effectivePrice, item } = {}) {
  const price = round2(Math.max(0, Number(effectivePrice || 0)));

  if (!item) {
    return {
      gross_item_price: price,
      buyer_shipping_paid: 0,
      gross_sale_total: price,
      ebay_selling_fee: null,
      platform_flat_fee: null,
      promoted_ad_fee: null,
      shipping_label_estimate: null,
      total_fees: null,
      cogs_landed_cost: null,
      net_proceeds: null,
      net_profit: null,
      margin_pct: null,
      roi_pct: null,
      break_even_floor: null,
      floor_delta: null,
      below_floor: false,
      item_linked: false,
      warning_badge: 'Cost estimate incomplete'
    };
  }

  const cogs = Math.max(0, Number(item.true_total_cost || item.unit_price || 0));
  const breakdown = computeFeeBreakdown({
    sellPrice: price,
    cogs,
    platform_fee_pct: item.platform_fee_pct,
    platform_flat_fee: item.platform_flat_fee,
    ebay_promoted_rate: item.ebay_promoted_rate ?? item.boost_pct ?? 0,
    buyer_shipping_cost: item.buyer_shipping_cost ?? 0,
    est_shipping_cost: item.est_shipping_cost ?? 0
  });

  const floorVal = Number(item.floor_price || 0) > 0
    ? round2(Number(item.floor_price))
    : (Number(item.min_sell_price || 0) > 0
        ? round2(Number(item.min_sell_price))
        : round2(breakdown.breakEvenFloor || 0));

  const belowFloor = floorVal > 0 && price < floorVal;
  const floorDelta = round2(price - floorVal);

  return {
    gross_item_price: price,
    buyer_shipping_paid: round2(breakdown.shippingCharged),
    gross_sale_total: round2(breakdown.grossRevenue),
    ebay_selling_fee: round2(breakdown.finalValueFee),
    platform_flat_fee: round2(breakdown.platformFlatFee),
    promoted_ad_fee: round2(breakdown.promotedFee),
    shipping_label_estimate: round2(breakdown.shippingCost),
    total_fees: round2(breakdown.totalFees),
    cogs_landed_cost: round2(cogs),
    net_proceeds: round2(breakdown.netProceeds),
    net_profit: round2(breakdown.netProfit),
    margin_pct: breakdown.marginPct,
    roi_pct: breakdown.roiPct,
    break_even_floor: floorVal,
    floor_delta: floorDelta,
    below_floor: belowFloor,
    item_linked: true
  };
}

function fmtUsd(val) {
  const num = Number(val || 0);
  const abs = Math.abs(num).toFixed(2);
  return num < 0 ? `-$${abs}` : `$${abs}`;
}

export function buildOfferPreviewSummary({ action, effectivePrice, financials }) {
  const price = round2(Math.max(0, Number(effectivePrice || 0)));
  const isLinked = Boolean(financials?.item_linked);
  const belowFloor = Boolean(financials?.below_floor);
  const warningBadge = belowFloor
    ? 'Below your break-even floor'
    : (!isLinked ? 'Cost estimate incomplete' : null);

  let impactSummary;
  if (!isLinked) {
    if (action === 'decline') {
      impactSummary = `Decline this offer for ${fmtUsd(price)}. Cost to send this response is $0.00.`;
    } else if (action === 'counter') {
      impactSummary = `Send a counteroffer of ${fmtUsd(price)}. Cost and fee estimate incomplete because this offer is not linked to an inventory item.`;
    } else {
      impactSummary = `Accept this offer for ${fmtUsd(price)}. Cost and fee estimate incomplete because this offer is not linked to an inventory item.`;
    }
  } else if (action === 'decline') {
    impactSummary = `Decline this offer for ${fmtUsd(price)}. Cost to decline is $0.00.`;
  } else if (belowFloor) {
    const shortfall = Math.abs(Number(financials.floor_delta || 0));
    const profit = Number(financials.net_profit || 0);
    const outcomeText = profit < 0
      ? `an estimated loss of ${fmtUsd(Math.abs(profit))}`
      : `an estimated net profit of ${fmtUsd(profit)}`;
    const verb = action === 'counter' ? 'Countering at' : 'Accepting';
    impactSummary = `This price is ${fmtUsd(shortfall)} below your break-even floor. ${verb} ${fmtUsd(price)} would result in ${outcomeText}.`;
  } else if (action === 'counter') {
    impactSummary = `Send a counteroffer of ${fmtUsd(price)}. If accepted, estimated net profit is ${fmtUsd(financials.net_profit)} after eBay fees, ad fee, shipping estimate, and item cost.`;
  } else {
    impactSummary = `Accept this offer for ${fmtUsd(price)}. Estimated net profit is ${fmtUsd(financials.net_profit)} after eBay fees, ad fee, shipping estimate, and item cost.`;
  }

  return {
    action_fee_usd: 0.00,
    warning_badge: warningBadge,
    impact_summary: impactSummary,
    requires_confirmation: true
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
 * Creates a stateless 5-min HMAC-SHA256 preview token bound to user_id, offer_id,
 * external_offer_id, ebay_listing_id, action, effective_price, quantity, below_floor,
 * and message_hash.
 */
export async function createOfferPreviewToken(env, claims, ttlMs = OFFER_PREVIEW_TOKEN_TTL_MS) {
  const now = Date.now();
  const payload = {
    v: 1,
    kind: 'ebay_offer_preview',
    user_id: String(claims.userId || ''),
    offer_id: String(claims.offerId || ''),
    external_offer_id: claims.externalOfferId ? String(claims.externalOfferId).trim() : null,
    ebay_listing_id: claims.ebayListingId ? String(claims.ebayListingId).trim() : null,
    action: String(claims.action || ''),
    effective_price: round2(Number(claims.effectivePrice || 0)),
    quantity: Math.max(1, parseInt(claims.quantity || '1', 10) || 1),
    below_floor: Boolean(claims.belowFloor),
    message_hash: String(claims.messageHash || ''),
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
 * Verifies an offer preview token against signature, kind, expiry, and owning userId.
 */
export async function verifyOfferPreviewToken(env, token, { userId } = {}) {
  if (!token || typeof token !== 'string' || !token.includes('.')) {
    return {
      ok: false,
      code: 'PREVIEW_TOKEN_MISSING',
      error: 'Please review the offer summary before sending your response.'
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

  if (!claims || claims.v !== 1 || claims.kind !== 'ebay_offer_preview') {
    return { ok: false, code: 'PREVIEW_TOKEN_INVALID', error: 'Unsupported preview token.' };
  }
  if (typeof claims.exp !== 'number' || Date.now() > claims.exp) {
    return {
      ok: false,
      code: 'PREVIEW_TOKEN_EXPIRED',
      error: 'This preview expired. Please preview the offer again before confirming.'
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

export async function readOfferIdempotency(env, userId, idempotencyKey) {
  const cleanKey = String(idempotencyKey || '').trim();
  if (!env?.RATE_LIMIT_KV || !userId || !cleanKey) return null;
  try {
    const cached = await env.RATE_LIMIT_KV.get(
      `${OFFER_IDEMPOTENCY_KV_PREFIX}${String(userId).trim()}:${cleanKey}`,
      { type: 'json' }
    );
    return cached && typeof cached === 'object' ? cached : null;
  } catch (_) {
    return null;
  }
}

export async function writeOfferIdempotency(env, userId, idempotencyKey, body) {
  const cleanKey = String(idempotencyKey || '').trim();
  if (!env?.RATE_LIMIT_KV || !userId || !cleanKey) return;
  try {
    await env.RATE_LIMIT_KV.put(
      `${OFFER_IDEMPOTENCY_KV_PREFIX}${String(userId).trim()}:${cleanKey}`,
      JSON.stringify(body),
      { expirationTtl: OFFER_IDEMPOTENCY_TTL_SEC }
    );
  } catch (_) {
    // Fail-open on idempotency cache write errors
  }
}

/**
 * Emits a structured single-line JSON log containing ONLY allowlisted fields.
 * Never logs buyer_handle, message text, tokens, cookies, or preview_token.
 */
export function logOfferEvent(level, payload = {}) {
  const safe = {
    event: 'ebay_offer_action',
    scope: 'ebay_offers'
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
