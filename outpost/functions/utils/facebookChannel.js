/**
 * facebookChannel.js - Pure helpers for Facebook Marketplace channel tracking (Rec #6).
 *
 * Design invariants:
 *   - Pure ESM (zero Node-only imports): safe in Cloudflare Workers and unit tests.
 *   - Zero scraping, zero Meta API calls, zero eBay write calls.
 *   - Matches D2: 0% ($0 flat) local pickup vs 5% ($0 flat) shipped.
 *   - Matches D3: 14-day renewal stale threshold.
 *   - Zero em dashes in comments or strings.
 */

import { round2 } from './auction.js';
import { computeFeeBreakdown } from '../../src/utils/feeEngine.js';

export const FACEBOOK_CHANNEL = 'facebook_marketplace';
export const FB_LEGACY_PLATFORM_NAME = 'Facebook';
export const FB_LOCAL_FEE_PCT = 0;
export const FB_LOCAL_FLAT_FEE = 0;
export const FB_SHIPPED_FEE_PCT = 0.05;
export const FB_SHIPPED_FLAT_FEE = 0;
export const FB_RENEW_STALE_DAYS = 14;

export const FB_CHANNEL_STATUSES = Object.freeze([
  'draft',
  'active',
  'pending_pickup',
  'needs_delist',
  'sold',
  'ended'
]);

export const FB_CHANNEL_STATUS_SET = new Set(FB_CHANNEL_STATUSES);

export const FB_DELIVERY_MODES = Object.freeze([
  'local_pickup',
  'shipping',
  'local_and_shipping'
]);

export const FB_DELIVERY_MODE_SET = new Set(FB_DELIVERY_MODES);

export const FB_LIVE_STATUS_SET = new Set([
  'active',
  'pending_pickup',
  'needs_delist'
]);

export const FB_CHANNEL_STATUS_LABELS = Object.freeze({
  draft: 'Draft',
  active: 'Active',
  pending_pickup: 'Pending Pickup',
  needs_delist: 'Needs Delist',
  sold: 'Sold',
  ended: 'Ended'
});

/**
 * Maps channel_listings.channel_status to legacy auction_item_platform_listings.status.
 */
export function mapChannelStatusToLegacy(channelStatus) {
  switch (String(channelStatus || '').trim().toLowerCase()) {
    case 'active':
    case 'pending_pickup':
      return 'Listed';
    case 'needs_delist':
      return 'Needs Delist';
    case 'sold':
      return 'Sold';
    case 'ended':
      return 'Ended';
    case 'draft':
    default:
      return 'Draft';
  }
}

/**
 * Validates optional Facebook listing URL (https:// or http:// only, max 500 chars).
 */
export function validateListingUrl(rawUrl) {
  if (rawUrl === undefined || rawUrl === null || String(rawUrl).trim() === '') {
    return { valid: true, value: null };
  }
  const trimmed = String(rawUrl).trim();
  if (trimmed.length > 500) {
    return { valid: false, error: 'listing_url must be 500 characters or fewer' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return { valid: false, error: 'listing_url must be a valid URL starting with http:// or https://' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { valid: false, error: 'listing_url must start with http:// or https://' };
  }
  return { valid: true, value: trimmed };
}

/**
 * Extracts a safe external listing ID from input or URL, falling back to deterministic manual ID.
 */
export function resolveFacebookExternalId(externalId, listingUrl, itemId) {
  const cleanId = String(externalId || '').trim();
  if (cleanId) return cleanId.slice(0, 120);
  if (listingUrl) {
    const match = String(listingUrl).match(/\/marketplace\/item\/(\d+)/i);
    if (match && match[1]) return `fb-${match[1]}`.slice(0, 120);
  }
  return `manual-facebook-${String(itemId || '').slice(-8)}`;
}

/**
 * Computes effective break-even floor price for a Facebook channel listing based on delivery mode.
 * - local_pickup: 0% fee, $0 shipping -> landedCost
 * - shipping / local_and_shipping: 5% seller fee ($0 flat) + est_shipping_cost
 */
export function computeFacebookChannelFloor(item = {}, channelRow = {}) {
  const landedCost = Math.max(0, round2(Number(item?.true_total_cost || item?.unit_price || 0) || 0));
  const deliveryMode = String(channelRow?.delivery_mode || 'local_pickup').trim().toLowerCase();
  if (deliveryMode === 'local_pickup') {
    return landedCost;
  }
  const estShip = Math.max(0, round2(Number(channelRow?.est_shipping_cost ?? item?.est_shipping_cost ?? 0) || 0));
  if (landedCost <= 0 && estShip <= 0) return 0;
  // Break-even: price * (1 - 0.05) = landedCost + estShip
  return round2((landedCost + estShip) / (1 - FB_SHIPPED_FEE_PCT));
}

/**
 * Evaluates full Facebook channel economics breakdown for both Local (0%) and Shipped (5%).
 */
export function evaluateFacebookListingEconomics(item = {}, channelRow = {}) {
  const landedCost = Math.max(0, round2(Number(item?.true_total_cost || item?.unit_price || 0) || 0));
  const listPrice = Math.max(0, round2(Number(channelRow?.list_price || item?.current_list_price || 0) || 0));
  const estShip = Math.max(0, round2(Number(channelRow?.est_shipping_cost ?? item?.est_shipping_cost ?? 0) || 0));
  const floorLocal = landedCost;
  const floorShipped = computeFacebookChannelFloor(item, { delivery_mode: 'shipping', est_shipping_cost: estShip });

  const localBreakdown = computeFeeBreakdown({
    sellPrice: listPrice,
    cogs: landedCost,
    platform_fee_pct: FB_LOCAL_FEE_PCT,
    platform_flat_fee: FB_LOCAL_FLAT_FEE,
    ebay_promoted_rate: 0,
    buyer_shipping_cost: 0,
    est_shipping_cost: 0
  });

  const shippedBreakdown = computeFeeBreakdown({
    sellPrice: listPrice,
    cogs: landedCost,
    platform_fee_pct: FB_SHIPPED_FEE_PCT,
    platform_flat_fee: FB_SHIPPED_FLAT_FEE,
    ebay_promoted_rate: 0,
    buyer_shipping_cost: 0,
    est_shipping_cost: estShip
  });

  return {
    landed_cost: landedCost,
    list_price: listPrice,
    est_shipping_cost: estShip,
    local: {
      fee_pct: FB_LOCAL_FEE_PCT,
      flat_fee: FB_LOCAL_FLAT_FEE,
      floor_price: floorLocal,
      platform_fees: localBreakdown.totalFees ?? localBreakdown.finalValueFee ?? 0,
      net_proceeds: localBreakdown.netProceeds,
      net_profit: landedCost > 0 ? localBreakdown.netProfit : null
    },
    shipped: {
      fee_pct: FB_SHIPPED_FEE_PCT,
      flat_fee: FB_SHIPPED_FLAT_FEE,
      floor_price: floorShipped,
      platform_fees: shippedBreakdown.totalFees ?? shippedBreakdown.finalValueFee ?? 0,
      est_shipping_cost: estShip,
      net_proceeds: shippedBreakdown.netProceeds,
      net_profit: landedCost > 0 ? shippedBreakdown.netProfit : null
    }
  };
}

/**
 * Evaluates bidirectional double-sell risk between Outpost/eBay and Facebook channel state.
 */
export function evaluateDoubleSellFlags(item = {}, fbRow = null) {
  const itemStatus = String(item?.status || '').trim();
  const itemListingStatus = String(item?.listing_status || '').trim().toLowerCase();
  const hasEbayListingId = Boolean(String(item?.ebay_listing_id || '').trim());
  const fbStatus = String(fbRow?.channel_status || '').trim().toLowerCase();

  const fbActiveWhileSold = Boolean(
    itemStatus === 'Sold' &&
    FB_LIVE_STATUS_SET.has(fbStatus)
  );

  const ebayActiveWhileFbSold = Boolean(
    itemStatus !== 'Sold' &&
    fbStatus === 'sold' &&
    hasEbayListingId &&
    itemListingStatus === 'active'
  );

  return {
    fb_active_while_sold: fbActiveWhileSold,
    ebay_active_while_fb_sold: ebayActiveWhileFbSold,
    has_double_sell_risk: fbActiveWhileSold || ebayActiveWhileFbSold
  };
}

/**
 * Determines whether a Facebook channel row is stale and due for renewal (>= 14 days).
 */
export function isFacebookRenewalStale(fbRow, nowMs = Date.now(), staleDays = FB_RENEW_STALE_DAYS) {
  if (!fbRow || String(fbRow.channel_status || '').trim().toLowerCase() !== 'active') {
    return false;
  }
  const ref = fbRow.last_renewed_at || fbRow.posted_at || fbRow.updated_at || fbRow.created_at;
  if (!ref) return false;
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(String(ref).trim())
    ? `${String(ref).trim().replace(' ', 'T')}Z`
    : String(ref).trim();
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return false;
  const ageDays = Math.floor((nowMs - ts) / (24 * 60 * 60 * 1000));
  return ageDays >= staleDays;
}

/**
 * Validates and normalizes PUT /api/items/:id/channels/facebook payload.
 */
export function validateFacebookChannelInput(body = {}, existingRow = null, item = {}) {
  const status = String(body.channel_status ?? existingRow?.channel_status ?? 'draft').trim().toLowerCase();
  if (!FB_CHANNEL_STATUS_SET.has(status)) {
    return { valid: false, error: `channel_status must be one of: ${FB_CHANNEL_STATUSES.join(', ')}` };
  }

  const deliveryMode = String(body.delivery_mode ?? existingRow?.delivery_mode ?? 'local_pickup').trim().toLowerCase();
  if (!FB_DELIVERY_MODE_SET.has(deliveryMode)) {
    return { valid: false, error: `delivery_mode must be one of: ${FB_DELIVERY_MODES.join(', ')}` };
  }

  const urlCheck = validateListingUrl(
    body.listing_url !== undefined ? body.listing_url : existingRow?.listing_url
  );
  if (!urlCheck.valid) return urlCheck;

  let listPrice = existingRow?.list_price ?? null;
  if (body.list_price !== undefined) {
    if (body.list_price === null || body.list_price === '') {
      listPrice = null;
    } else {
      const n = Number(body.list_price);
      if (!Number.isFinite(n) || n < 0) {
        return { valid: false, error: 'list_price must be a non-negative number' };
      }
      listPrice = round2(n);
    }
  }

  let estShippingCost = existingRow?.est_shipping_cost ?? 0;
  if (body.est_shipping_cost !== undefined) {
    if (body.est_shipping_cost === null || body.est_shipping_cost === '') {
      estShippingCost = 0;
    } else {
      const n = Number(body.est_shipping_cost);
      if (!Number.isFinite(n) || n < 0) {
        return { valid: false, error: 'est_shipping_cost must be a non-negative number' };
      }
      estShippingCost = round2(n);
    }
  }

  let soldPrice = existingRow?.sold_price ?? null;
  if (body.sold_price !== undefined) {
    if (body.sold_price === null || body.sold_price === '') {
      soldPrice = null;
    } else {
      const n = Number(body.sold_price);
      if (!Number.isFinite(n) || n < 0) {
        return { valid: false, error: 'sold_price must be a non-negative number' };
      }
      soldPrice = round2(n);
    }
  }

  const rawExternalId = body.external_id !== undefined ? body.external_id : existingRow?.external_id;
  const externalId = resolveFacebookExternalId(rawExternalId, urlCheck.value, item?.id);

  const pickupArea = body.pickup_area !== undefined
    ? (body.pickup_area ? String(body.pickup_area).trim().slice(0, 200) : null)
    : (existingRow?.pickup_area ?? null);

  const notes = body.notes !== undefined
    ? (body.notes ? String(body.notes).trim().slice(0, 1000) : null)
    : (existingRow?.notes ?? null);

  const nowIso = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const postedAt = body.posted_at !== undefined
    ? (body.posted_at ? String(body.posted_at).trim() : null)
    : (existingRow?.posted_at || (status === 'active' ? nowIso : null));
  const lastRenewedAt = body.last_renewed_at !== undefined
    ? (body.last_renewed_at ? String(body.last_renewed_at).trim() : null)
    : (existingRow?.last_renewed_at || (status === 'active' ? postedAt : null));
  const endedAt = status === 'ended'
    ? (existingRow?.ended_at || nowIso)
    : (status === 'active' || status === 'draft' ? null : (existingRow?.ended_at || null));
  const soldAt = status === 'sold'
    ? (body.sold_at ? String(body.sold_at).trim() : (existingRow?.sold_at || nowIso))
    : (existingRow?.sold_at || null);

  return {
    valid: true,
    value: {
      channel: FACEBOOK_CHANNEL,
      channel_status: status,
      external_id: externalId,
      listing_url: urlCheck.value,
      delivery_mode: deliveryMode,
      list_price: listPrice,
      est_shipping_cost: estShippingCost,
      pickup_area: pickupArea,
      notes,
      posted_at: postedAt,
      last_renewed_at: lastRenewedAt,
      ended_at: endedAt,
      sold_at: soldAt,
      sold_price: soldPrice
    }
  };
}

/**
 * Checks whether an error indicates missing table (rolling deploy / minimal mock schema guard).
 */
export function isMissingChannelTableError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  return msg.includes('no such table') && msg.includes('channel_listings');
}
