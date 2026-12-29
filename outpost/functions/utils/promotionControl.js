/**
 * functions/utils/promotionControl.js - Phase 2.4 Tranche 2.4A Promoted Listings
 * capability gating, rate validation, profit-vs-floor waterfall preview, 5-min HMAC
 * preview tokens, 10-min KV idempotency, kill switch, and redacted structured JSON logging.
 *
 * Mirrors functions/utils/shippingControl.js and functions/utils/offerControl.js
 * (pure ESM, zero Node-only imports, zero Trading XML, zero Marketplace Insights URLs/scopes,
 * zero secrets/PII logged). Checks token-exact sell.marketing only (zero sell.marketing.readonly
 * assumptions).
 */

import { computeFeeBreakdown } from '../../src/utils/feeEngine.js';
import { round2 } from './auction.js';
import { hasSellMarketingWriteScope } from './ebayScopes.js';

export const PROMOTIONS_IDEMPOTENCY_KV_PREFIX = 'outpost_promo_idem:v1:';
export const PROMOTIONS_PREVIEW_TOKEN_TTL_MS = 5 * 60 * 1000;
export const PROMOTIONS_IDEMPOTENCY_TTL_SEC = 600;
export const MAX_PROMOTIONS_BATCH_ITEMS = 25;
export const PROMOTIONS_SOFT_WARN_RATE_PCT = 15;
export const PROMOTIONS_HARD_CAP_RATE_PCT = 20;
export const PROMOTIONS_MIN_ENROLL_RATE_PCT = 2;

export const PROMOTIONS_PERMISSION_REQUIRED_MSG = 'Available after updating eBay permissions';
export const PROMOTIONS_ACTIONS_DISABLED_MSG = 'Updating promoted ad rates from Outpost is temporarily turned off. Nothing was sent to eBay.';
export const PROMOTIONS_ADAPTER_PENDING_MSG = 'Live eBay ad rate updates are not enabled yet. Nothing was sent to eBay.';
export const PROMOTIONS_BELOW_FLOOR_WARNING = 'This ad rate drops your profit below your break-even floor.';
export const PROMOTIONS_SOFT_RATE_WARNING = 'Ad rates above 15% can reduce your profit significantly.';

export const ALLOWED_PROMOTION_ACTIONS = Object.freeze(['set_rate', 'enroll', 'remove']);
export const LOCKED_PROMOTION_STATUSES = new Set(['Sold', 'Returned', 'Returned / Refunded']);

const SAFE_LOG_KEYS = new Set([
  'event',
  'scope',
  'correlation_id',
  'action',
  'outcome',
  'below_floor',
  'item_count',
  'ebay_http_status',
  'duration_ms'
]);

function round1(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON * Math.sign(num)) * 10) / 10;
}

function normalizeRatePercent(rawRate) {
  if (rawRate == null || rawRate === '') return 0;
  const num = Number(rawRate);
  if (!Number.isFinite(num) || num <= 0) return 0;
  // Values in (0, 1) stored as legacy fractions (e.g. 0.05) convert to percent (5.0).
  return num > 0 && num < 1 ? round2(num * 100) : round2(num);
}

/**
 * Kill switch helper matching shippingControl.js, offerControl.js, and buyerRequestControl.js.
 * wrangler.jsonc explicitly sets "EBAY_PROMOTIONS_ACTIONS_ENABLED": "false".
 */
export function isPromotionsActionsEnabled(env) {
  return String(env?.EBAY_PROMOTIONS_ACTIONS_ENABLED || '').trim().toLowerCase() !== 'false';
}

/**
 * Token-exact capability evaluation for Promoted Listings.
 * Requires full sell.marketing (zero sell.marketing.readonly assumptions).
 * live_adapter_ready remains false until Tranche 2.4B verifies live write payloads.
 */
export function evaluatePromotionCapabilities(scopes, env) {
  const hasWrite = hasSellMarketingWriteScope(scopes);
  return {
    promotions_read: hasWrite,
    promotions_write: hasWrite,
    actions_enabled: isPromotionsActionsEnabled(env),
    live_adapter_ready: false
  };
}

export function buildPromotionDegradedMessages(capabilities = {}) {
  return {
    promotions: capabilities.promotions_write ? null : PROMOTIONS_PERMISSION_REQUIRED_MSG
  };
}

/**
 * Validates promotion action and proposed ad rate percentage.
 * - remove: always resolves to proposed_rate_pct 0
 * - set_rate / enroll: finite number in [0, 20], soft warning above 15%
 */
export function validatePromotionActionAndRate(action, rawRate) {
  const cleanAction = String(action || '').trim().toLowerCase();
  if (!ALLOWED_PROMOTION_ACTIONS.includes(cleanAction)) {
    return {
      ok: false,
      code: 'INVALID_PROMOTION_ACTION',
      error: 'Choose a valid ad rate action: set rate, promote, or remove.'
    };
  }

  if (cleanAction === 'remove') {
    if (rawRate !== undefined && rawRate !== null && rawRate !== '' && Number(rawRate) !== 0) {
      return {
        ok: false,
        code: 'INVALID_AD_RATE',
        error: 'Removing promotion requires an ad rate of 0%.'
      };
    }
    return {
      ok: true,
      action: cleanAction,
      proposed_rate_pct: 0,
      soft_warning: null
    };
  }

  if (rawRate === undefined || rawRate === null || rawRate === '') {
    return {
      ok: false,
      code: 'INVALID_AD_RATE',
      error: 'Enter an ad rate between 0% and 20%.'
    };
  }

  const num = Number(rawRate);
  if (!Number.isFinite(num) || num < 0) {
    return {
      ok: false,
      code: 'INVALID_AD_RATE',
      error: 'Enter a valid non-negative ad rate percentage.'
    };
  }

  if (num > PROMOTIONS_HARD_CAP_RATE_PCT) {
    return {
      ok: false,
      code: 'RATE_ABOVE_HARD_CAP',
      error: `Ad rate cannot exceed ${PROMOTIONS_HARD_CAP_RATE_PCT}%. Lower the rate and preview again.`
    };
  }

  const rounded = round1(num);
  if (cleanAction === 'enroll' && rounded > 0 && rounded < PROMOTIONS_MIN_ENROLL_RATE_PCT) {
    return {
      ok: false,
      code: 'RATE_BELOW_MIN_ENROLL',
      error: `Promoted listings require at least ${PROMOTIONS_MIN_ENROLL_RATE_PCT}% when turned on.`
    };
  }

  return {
    ok: true,
    action: cleanAction,
    proposed_rate_pct: rounded,
    soft_warning: rounded > PROMOTIONS_SOFT_WARN_RATE_PCT ? PROMOTIONS_SOFT_RATE_WARNING : null
  };
}

/**
 * Computes exact current vs proposed ad spend and profit-vs-floor waterfall for an item
 * anchored strictly to computeFeeBreakdown (src/utils/feeEngine.js).
 */
export function buildPromotionItemPreview(item, proposedRatePct) {
  const listPrice = round2(Math.max(0, Number(item?.current_list_price ?? item?.suggested_list_price ?? 0) || 0));
  const cogs = round2(Math.max(0, Number(item?.true_total_cost ?? item?.unit_price ?? 0) || 0));
  const currentRatePct = normalizeRatePercent(item?.ebay_promoted_rate ?? item?.boost_pct ?? 0);
  const nextRatePct = round1(Math.max(0, Number(proposedRatePct) || 0));

  const sharedParams = {
    sellPrice: listPrice,
    cogs,
    platform_fee_pct: item?.platform_fee_pct,
    platform_flat_fee: item?.platform_flat_fee,
    buyer_shipping_cost: item?.buyer_shipping_cost ?? 0,
    est_shipping_cost: item?.est_shipping_cost ?? 0
  };

  const currentBreakdown = computeFeeBreakdown({
    ...sharedParams,
    ebay_promoted_rate: currentRatePct
  });
  const proposedBreakdown = computeFeeBreakdown({
    ...sharedParams,
    ebay_promoted_rate: nextRatePct
  });

  const floorVal = Number(item?.floor_price || 0) > 0
    ? round2(Number(item.floor_price))
    : (Number(item?.min_sell_price || 0) > 0
      ? round2(Number(item.min_sell_price))
      : round2(proposedBreakdown.breakEvenFloor || 0));

  const currentAdSpend = round2(currentBreakdown.promotedFee || 0);
  const projectedAdSpend = round2(proposedBreakdown.promotedFee || 0);
  const adSpendDelta = round2(projectedAdSpend - currentAdSpend);
  const projectedNetProfit = round2(proposedBreakdown.netProfit || 0);
  const profitVsFloor = floorVal > 0 ? round2(listPrice - floorVal) : projectedNetProfit;
  const belowFloor = projectedNetProfit < 0 || (floorVal > 0 && listPrice > 0 && listPrice < floorVal);

  return {
    item_id: item?.id || null,
    sku: item?.sku || null,
    item_name: item?.item_name || null,
    ebay_listing_id: item?.ebay_listing_id || null,
    list_price_usd: listPrice,
    current_rate_pct: currentRatePct,
    proposed_rate_pct: nextRatePct,
    current_ad_spend_usd: currentAdSpend,
    projected_ad_spend_usd: projectedAdSpend,
    ad_spend_delta_usd: adSpendDelta,
    ebay_selling_fee_usd: round2(proposedBreakdown.finalValueFee || 0),
    platform_flat_fee_usd: round2(proposedBreakdown.platformFlatFee || 0),
    shipping_label_estimate_usd: round2(proposedBreakdown.shippingCost || 0),
    cogs_landed_cost_usd: cogs,
    projected_net_proceeds_usd: round2(proposedBreakdown.netProceeds || 0),
    projected_net_profit_usd: projectedNetProfit,
    projected_margin_pct: proposedBreakdown.marginPct,
    projected_roi_pct: proposedBreakdown.roiPct,
    floor_price_usd: floorVal,
    profit_vs_floor_usd: profitVsFloor,
    below_floor: belowFloor,
    below_floor_warning: belowFloor ? PROMOTIONS_BELOW_FLOOR_WARNING : null
  };
}

async function sha256Hex(input) {
  const bytes = new TextEncoder().encode(String(input || ''));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function hashPromotionItemIds(itemIds = []) {
  const sorted = Array.from(new Set(itemIds.map(id => String(id || '').trim()).filter(Boolean))).sort();
  return sha256Hex(JSON.stringify(sorted));
}

export async function hashPromotionItemsState(items = []) {
  const normalized = items
    .map(it => ([
      String(it?.id || ''),
      String(it?.status || ''),
      String(it?.ebay_listing_id || ''),
      round2(Number(it?.current_list_price ?? 0)),
      round2(Number(it?.ebay_promoted_rate ?? 0))
    ]))
    .sort((a, b) => a[0].localeCompare(b[0]));
  return sha256Hex(JSON.stringify(normalized));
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
 * Signs a stateless 5-min user-bound HMAC-SHA256 preview token for ad-rate actions.
 * Never embeds secrets, OAuth tokens, cookies, or buyer PII.
 */
export async function createPromotionPreviewToken(env, claims, ttlMs = PROMOTIONS_PREVIEW_TOKEN_TTL_MS) {
  const now = Date.now();
  const payload = {
    v: 1,
    kind: 'ebay_promotion_preview',
    user_id: String(claims.userId || ''),
    action: String(claims.action || 'set_rate'),
    campaign_id: claims.campaignId ? String(claims.campaignId) : null,
    proposed_rate_pct: round1(claims.proposedRatePct ?? 0),
    item_ids_hash: String(claims.itemIdsHash || ''),
    projected_ad_spend_usd: round2(claims.projectedAdSpendUsd ?? 0),
    below_floor: Boolean(claims.belowFloor),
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
 * Verifies a promotion preview token against signature, kind, 5-min expiry, and owning userId.
 */
export async function verifyPromotionPreviewToken(env, token, { userId } = {}) {
  if (!token || typeof token !== 'string' || !token.includes('.')) {
    return {
      ok: false,
      code: 'PREVIEW_TOKEN_MISSING',
      error: 'Please preview the ad rate change before confirming.'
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

  if (!claims || claims.v !== 1 || claims.kind !== 'ebay_promotion_preview') {
    return { ok: false, code: 'PREVIEW_TOKEN_INVALID', error: 'Unsupported preview token.' };
  }
  if (typeof claims.exp !== 'number' || Date.now() > claims.exp) {
    return {
      ok: false,
      code: 'PREVIEW_TOKEN_EXPIRED',
      error: 'This preview expired. Please preview the ad rate change again before confirming.'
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

export async function readPromotionIdempotency(env, userId, idempotencyKey) {
  const cleanKey = String(idempotencyKey || '').trim();
  if (!env?.RATE_LIMIT_KV || !userId || !cleanKey) return null;
  try {
    const cached = await env.RATE_LIMIT_KV.get(
      `${PROMOTIONS_IDEMPOTENCY_KV_PREFIX}${String(userId).trim()}:${cleanKey}`,
      { type: 'json' }
    );
    return cached && typeof cached === 'object' ? cached : null;
  } catch (_) {
    return null;
  }
}

export async function writePromotionIdempotency(env, userId, idempotencyKey, body) {
  const cleanKey = String(idempotencyKey || '').trim();
  if (!env?.RATE_LIMIT_KV || !userId || !cleanKey) return;
  try {
    await env.RATE_LIMIT_KV.put(
      `${PROMOTIONS_IDEMPOTENCY_KV_PREFIX}${String(userId).trim()}:${cleanKey}`,
      JSON.stringify(body),
      { expirationTtl: PROMOTIONS_IDEMPOTENCY_TTL_SEC }
    );
  } catch (_) {
    // Fail-open on idempotency cache write errors
  }
}

/**
 * Emits a single-line structured JSON log containing ONLY allowlisted fields.
 * Never logs tokens, cookies, preview_token, idempotency_key, or buyer PII.
 */
export function logPromotionEvent(level, payload = {}) {
  const safe = {
    event: 'ebay_promotions_action',
    scope: 'ebay_promotions'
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
