/**
 * attentionEngine.js - Unified Attention Queue detection engine & lifecycle manager.
 *
 * Design invariants:
 *   - Pure ESM, positional ? SQLite bindings only, env.DB.batch() for atomic mutations.
 *   - Reuses canonical single-pass fetchCanonicalInventorySnapshots() (zero per-item eBay loops).
 *   - Never auto-fixes inventory/eBay data; only auto-resolves items when condition verifiably clears.
 *   - Every dismiss, snooze, wakeup, reopen, member-clear, and auto-resolve writes sync_audit.
 *   - Zero em dashes in titles, descriptions, or comments.
 */

import { fetchCanonicalInventorySnapshots } from '../api/ebay/tokenHelper.js';
import { getEbayAnalyticsQuota } from '../api/ebay/analytics.js';
import { SYNC_OPERATIONS, resolveItemEffectiveFloor, canonicalizeJson } from './syncModel.js';
import { buildAuditStatement, createOperationId } from './syncAudit.js';
import { stampPipelineFreshness } from './syncLogger.js';
import {
  normalizeAuthenticatorForSnapshot,
  normalizeListingStatusForSnapshot,
  normalizeSnapshotFieldValue,
  getHashPayloadForField
} from './syncSnapshot.js';
import { parseAttributesObject, buildEbayComparableState, buildOutpostComparableState } from './syncPreview.js';
import { toIsoUtc, parseUtcDate } from '../../src/utils/dateFormat.js';
import {
  computeListingCompleteness,
  resolveItemPhotoInfo,
  getNonOverlappingSpecificsDetails,
  getAttentionHealthAlerts,
  isListedPhotoUnder4
} from './listingCompleteness.js';
import { isNonNumberedAuthenticator } from './authenticatorPolicy.js';
import { findDuplicatePrimaryPhotos, reconstructEbayDisplayUrl } from './photoVerification.js';
import { evaluatePricingGuidance } from './pricingComps.js';
import {
  COMP_STALE_RULE_MIN_PRICE,
  COMP_STALE_DAYS,
  WEBHOOK_DELETION_FLOOD_THRESHOLD_15M,
  WEBHOOK_DELETION_FLOOD_THRESHOLD_60M
} from './constants.js';
import {
  WEBHOOK_DELIVERY_ERROR_THRESHOLD,
  isWebhooksPaused
} from './webhookControl.js';
import {
  classifySaleFeeDiscrepancy,
  loadSaleAuditDiscrepancyContext,
  formatAutoCheckExplanation
} from './feeDiscrepancy.js';
import {
  FACEBOOK_CHANNEL,
  FB_LIVE_STATUS_SET,
  FB_RENEW_STALE_DAYS,
  computeFacebookChannelFloor,
  isFacebookRenewalStale,
  isMissingChannelTableError
} from './facebookChannel.js';

export const ATTENTION_RULES = Object.freeze({
  // Critical
  SCHEDULED_PULL_OVERDUE: 'scheduled_pull_overdue',
  RECONCILE_CONFLICT_OR_ERROR: 'reconcile_conflict_or_error',
  RECONCILE_STALE: 'reconcile_stale',
  SOLD_OUTPOST_ACTIVE_EBAY: 'sold_outpost_active_ebay',
  EBAY_ACTIVE_ZERO_QTY: 'ebay_active_zero_qty',
  EBAY_ACTIVE_NO_OUTPOST: 'ebay_active_no_outpost',
  OUTPOST_LISTED_MISSING_ON_EBAY: 'outpost_listed_missing_on_ebay',
  DUPLICATE_EXACT_LISTING_ID: 'duplicate_exact_listing_id',
  DUPLICATE_EXACT_SKU: 'duplicate_exact_sku',
  DUPLICATE_EXACT_CERT: 'duplicate_exact_cert',
  DETECTION_RUN_FAILED: 'detection_run_failed',
  // Warning
  LISTED_WITHOUT_EBAY_ID: 'listed_without_ebay_id',
  STATUS_MISMATCH_SOLD_ACTIVE: 'status_mismatch_sold_active',
  STATUS_MISMATCH_LISTED_ENDED_OR_DRAFT: 'status_mismatch_listed_ended_or_draft',
  STATUS_MISMATCH_AVAILABLE_WITH_LISTING_ID: 'status_mismatch_available_with_listing_id',
  PRICE_BELOW_FLOOR: 'price_below_floor',
  PRICE_ZERO_OR_MISSING: 'price_zero_or_missing',
  CERT_UNVERIFIED_AGED: 'cert_unverified_aged',
  CERT_OR_AUTH_RECONCILE_MISMATCH: 'cert_or_auth_reconcile_mismatch',
  DUPLICATE_FUZZY_CANDIDATE: 'duplicate_fuzzy_candidate',
  EBAY_REFRESH_TOKEN_EXPIRING: 'ebay_refresh_token_expiring',
  EBAY_ANALYTICS_QUOTA_HIGH: 'ebay_analytics_quota_high',
  EBAY_LAST_PULL_ERROR: 'ebay_last_pull_error',
  // Info
  MISSING_PACKAGE_WEIGHT_DIMS: 'missing_package_weight_dims',
  MISSING_STORAGE_LOCATION: 'missing_storage_location',
  AGING_LISTED_180D: 'aging_listed_180d',
  AGING_LISTED_90D: 'aging_listed_90d',
  MISSING_CERT_ON_SIGNED: 'missing_cert_on_signed',
  MISSING_EBAY_TITLE: 'missing_ebay_title',
  OUTPOST_DESCRIPTION_EMPTY_EBAY_PRESENT: 'outpost_description_empty_ebay_present',
  // Recommendation #3 (Offers, Shipping, Returns, Fees)
  ORDER_SHIP_BY_OVERDUE: 'order_ship_by_overdue',
  ORDER_SHIP_BY_SOON: 'order_ship_by_soon',
  ORDER_SHIPPED_MISSING_TRACKING: 'order_shipped_missing_tracking',
  OPEN_RETURN_OR_CANCEL_ACTION: 'open_return_or_cancel_action',
  BUYER_REQUEST_DEADLINE_OVERDUE: 'buyer_request_deadline_overdue',
  BUYER_REQUEST_DEADLINE_SOON: 'buyer_request_deadline_soon',
  REFUND_NOT_REFLECTED_IN_OUTPOST: 'refund_not_reflected_in_outpost',
  OFFER_EXPIRING_SOON: 'offer_expiring_soon',
  SALE_FEE_DISCREPANCY: 'sale_fee_discrepancy',
  UNMATCHED_EBAY_ORDER: 'unmatched_ebay_order',
  // Recommendation #4 (Pricing Comps & Listing Completeness - tier 'actionable')
  PRICE_ABOVE_MARKET: 'price_above_market',
  PRICE_BELOW_MARKET: 'price_below_market',
  COMP_SNAPSHOT_STALE: 'comp_snapshot_stale',
  LISTING_SPECIFICS_INCOMPLETE: 'listing_specifics_incomplete',
  LISTED_PHOTOS_UNDER_4: 'listed_photos_under_4',
  // Recommendation #5 (Photo Verification - all D1-only, +0 nightly subrequests)
  PHOTO_URL_BROKEN: 'photo_url_broken',
  PHOTO_DUPLICATE_ACROSS_ITEMS: 'photo_duplicate_across_items',
  PHOTO_EBAY_PARITY_DRIFT: 'photo_ebay_parity_drift',
  PHOTO_HOLOGRAM_MISMATCH: 'photo_hologram_mismatch',
  // Recommendation #6 (Facebook Marketplace Channel - all D1-only, +0 nightly subrequests)
  CROSS_LIST_DOUBLE_SELL_FB_ACTIVE: 'cross_list_double_sell_fb_active',
  CROSS_LIST_DOUBLE_SELL_EBAY_ACTIVE: 'cross_list_double_sell_ebay_active',
  FB_LISTING_PRICE_BELOW_FLOOR: 'fb_listing_price_below_floor',
  FB_LISTING_STALE_NEEDS_RENEW: 'fb_listing_stale_needs_renew',
  // Tranche 1 / #9 (Webhook anomaly alerting - D1-only, +0 subrequests)
  WEBHOOK_ACCOUNT_DELETION_FLOOD: 'webhook_account_deletion_flood',
  // Phase 2.5 (Automatic update delivery error alerting - D1-only, +0 subrequests)
  WEBHOOK_DELIVERY_ERRORS: 'webhook_delivery_errors'
});

export const RULE_LABELS = Object.freeze({
  [ATTENTION_RULES.SCHEDULED_PULL_OVERDUE]: 'Scheduled Pull Overdue',
  [ATTENTION_RULES.RECONCILE_CONFLICT_OR_ERROR]: 'Reconcile Conflict or Error',
  [ATTENTION_RULES.RECONCILE_STALE]: 'Reconcile Run Stale',
  [ATTENTION_RULES.SOLD_OUTPOST_ACTIVE_EBAY]: 'Sold in Outpost, Active on eBay',
  [ATTENTION_RULES.EBAY_ACTIVE_ZERO_QTY]: 'Active on eBay with Zero Quantity',
  [ATTENTION_RULES.EBAY_ACTIVE_NO_OUTPOST]: 'Active on eBay Without Outpost Record',
  [ATTENTION_RULES.OUTPOST_LISTED_MISSING_ON_EBAY]: 'Listed in Outpost, Absent on eBay',
  [ATTENTION_RULES.DUPLICATE_EXACT_LISTING_ID]: 'Exact Duplicate eBay Listing ID',
  [ATTENTION_RULES.DUPLICATE_EXACT_SKU]: 'Exact Duplicate SKU',
  [ATTENTION_RULES.DUPLICATE_EXACT_CERT]: 'Exact Duplicate Cert Number',
  [ATTENTION_RULES.DETECTION_RUN_FAILED]: 'Detection Run Failed',
  [ATTENTION_RULES.LISTED_WITHOUT_EBAY_ID]: 'Listed Without eBay Link IDs',
  [ATTENTION_RULES.STATUS_MISMATCH_SOLD_ACTIVE]: 'Status Mismatch: Sold + Active',
  [ATTENTION_RULES.STATUS_MISMATCH_LISTED_ENDED_OR_DRAFT]: 'Status Mismatch: Listed + Ended/Draft',
  [ATTENTION_RULES.STATUS_MISMATCH_AVAILABLE_WITH_LISTING_ID]: 'Status Mismatch: Available with eBay ID',
  [ATTENTION_RULES.PRICE_BELOW_FLOOR]: 'Price Below Floor',
  [ATTENTION_RULES.PRICE_ZERO_OR_MISSING]: 'Price Zero or Missing',
  [ATTENTION_RULES.CERT_UNVERIFIED_AGED]: 'Cert Unverified > 14 Days',
  [ATTENTION_RULES.CERT_OR_AUTH_RECONCILE_MISMATCH]: 'Cert / Authenticator Mismatch',
  [ATTENTION_RULES.DUPLICATE_FUZZY_CANDIDATE]: 'Fuzzy Duplicate Candidate',
  [ATTENTION_RULES.EBAY_REFRESH_TOKEN_EXPIRING]: 'eBay Refresh Token Expiring',
  [ATTENTION_RULES.EBAY_ANALYTICS_QUOTA_HIGH]: 'eBay Analytics Quota High',
  [ATTENTION_RULES.EBAY_LAST_PULL_ERROR]: 'Last eBay Pull Error',
  [ATTENTION_RULES.MISSING_PACKAGE_WEIGHT_DIMS]: 'Missing Package Weight / Dimensions',
  [ATTENTION_RULES.MISSING_STORAGE_LOCATION]: 'Missing Storage Location',
  [ATTENTION_RULES.AGING_LISTED_180D]: 'Listed > 180 Days',
  [ATTENTION_RULES.AGING_LISTED_90D]: 'Listed > 90 Days',
  [ATTENTION_RULES.MISSING_CERT_ON_SIGNED]: 'Missing Cert on Signed Item',
  [ATTENTION_RULES.MISSING_EBAY_TITLE]: 'Missing eBay Title',
  [ATTENTION_RULES.OUTPOST_DESCRIPTION_EMPTY_EBAY_PRESENT]: 'Outpost Description Empty, eBay Has One',
  [ATTENTION_RULES.ORDER_SHIP_BY_OVERDUE]: 'Order Ship-By Deadline Overdue',
  [ATTENTION_RULES.ORDER_SHIP_BY_SOON]: 'Order Ship-By Deadline Soon (<24h)',
  [ATTENTION_RULES.ORDER_SHIPPED_MISSING_TRACKING]: 'Shipped Order Missing Tracking',
  [ATTENTION_RULES.OPEN_RETURN_OR_CANCEL_ACTION]: 'Open Return / Cancellation Action Needed',
  [ATTENTION_RULES.BUYER_REQUEST_DEADLINE_OVERDUE]: 'Buyer Request Response Overdue',
  [ATTENTION_RULES.BUYER_REQUEST_DEADLINE_SOON]: 'Buyer Request Response Due Soon (<24h)',
  [ATTENTION_RULES.REFUND_NOT_REFLECTED_IN_OUTPOST]: 'Refund / Cancel Not Reflected in Outpost',
  [ATTENTION_RULES.OFFER_EXPIRING_SOON]: 'Buyer Offer Expiring Soon (<12h)',
  [ATTENTION_RULES.SALE_FEE_DISCREPANCY]: 'eBay Sale Fee or Label Discrepancy',
  [ATTENTION_RULES.UNMATCHED_EBAY_ORDER]: 'Unmatched Paid eBay Order',
  [ATTENTION_RULES.PRICE_ABOVE_MARKET]: 'Priced Above Market Comps',
  [ATTENTION_RULES.PRICE_BELOW_MARKET]: 'Priced Below Market Comps',
  [ATTENTION_RULES.COMP_SNAPSHOT_STALE]: 'Stale or Missing Pricing Comps',
  [ATTENTION_RULES.LISTING_SPECIFICS_INCOMPLETE]: 'Listing Specifics Incomplete',
  [ATTENTION_RULES.LISTED_PHOTOS_UNDER_4]: 'Listed Photos Under 4',
  [ATTENTION_RULES.PHOTO_URL_BROKEN]: 'Broken Listing Photo URL',
  [ATTENTION_RULES.PHOTO_DUPLICATE_ACROSS_ITEMS]: 'Duplicate Primary Photo Across Items',
  [ATTENTION_RULES.PHOTO_EBAY_PARITY_DRIFT]: 'Outpost vs eBay Photo Parity Drift',
  [ATTENTION_RULES.PHOTO_HOLOGRAM_MISMATCH]: 'Photo Hologram / Cert Mismatch Flagged',
  [ATTENTION_RULES.CROSS_LIST_DOUBLE_SELL_FB_ACTIVE]: 'Double-Sell Risk: Sold in Outpost, Active on Facebook',
  [ATTENTION_RULES.CROSS_LIST_DOUBLE_SELL_EBAY_ACTIVE]: 'Double-Sell Risk: Sold on Facebook, Active on eBay',
  [ATTENTION_RULES.FB_LISTING_PRICE_BELOW_FLOOR]: 'Facebook Listing Price Below Floor',
  [ATTENTION_RULES.FB_LISTING_STALE_NEEDS_RENEW]: 'Facebook Listing Due for Renew (>14d)',
  [ATTENTION_RULES.WEBHOOK_ACCOUNT_DELETION_FLOOD]: 'eBay Account Deletion Webhook Flood',
  [ATTENTION_RULES.WEBHOOK_DELIVERY_ERRORS]: 'Automatic Update Delivery Errors'
});

const GROUPED_MEMBER_RULES = new Set([
  ATTENTION_RULES.MISSING_PACKAGE_WEIGHT_DIMS,
  ATTENTION_RULES.MISSING_STORAGE_LOCATION,
  ATTENTION_RULES.AGING_LISTED_180D,
  ATTENTION_RULES.AGING_LISTED_90D,
  ATTENTION_RULES.MISSING_CERT_ON_SIGNED,
  ATTENTION_RULES.MISSING_EBAY_TITLE,
  ATTENTION_RULES.OUTPOST_DESCRIPTION_EMPTY_EBAY_PRESENT,
  ATTENTION_RULES.COMP_SNAPSHOT_STALE,
  ATTENTION_RULES.LISTING_SPECIFICS_INCOMPLETE,
  ATTENTION_RULES.LISTED_PHOTOS_UNDER_4,
  ATTENTION_RULES.PHOTO_URL_BROKEN,
  ATTENTION_RULES.PHOTO_EBAY_PARITY_DRIFT,
  ATTENTION_RULES.FB_LISTING_STALE_NEEDS_RENEW
]);

export const ACTIONABLE_RULES = new Set([
  ATTENTION_RULES.LISTED_WITHOUT_EBAY_ID,
  ATTENTION_RULES.AGING_LISTED_180D,
  ATTENTION_RULES.AGING_LISTED_90D,
  ATTENTION_RULES.PRICE_ABOVE_MARKET,
  ATTENTION_RULES.PRICE_BELOW_MARKET,
  ATTENTION_RULES.LISTED_PHOTOS_UNDER_4,
  ATTENTION_RULES.LISTING_SPECIFICS_INCOMPLETE,
  ATTENTION_RULES.COMP_SNAPSHOT_STALE
]);

export const STORE_REPORT_RULES = new Set([
  ATTENTION_RULES.MISSING_PACKAGE_WEIGHT_DIMS,
  ATTENTION_RULES.MISSING_STORAGE_LOCATION
]);

const STORE_REPORT_BASIS = Object.freeze({
  [ATTENTION_RULES.MISSING_PACKAGE_WEIGHT_DIMS]: 'Passive packaging reference report with no immediate listing blocker.',
  [ATTENTION_RULES.MISSING_STORAGE_LOCATION]: 'Passive storage bin reference report with no immediate listing blocker.'
});

export function resolveAttentionTier(rowOrRule, severityOpt = null) {
  const rule = typeof rowOrRule === 'object' && rowOrRule !== null
    ? String(rowOrRule.rule || '')
    : String(rowOrRule || '');
  const severity = String(
    severityOpt ?? (typeof rowOrRule === 'object' && rowOrRule !== null ? rowOrRule.severity : 'info')
  ).toLowerCase();
  if (severity === 'critical') return 'critical';
  if (severity === 'warning') return 'warning';
  if (ACTIONABLE_RULES.has(rule)) return 'actionable';
  return 'info';
}

const D1_ONLY_RULES = new Set([
  ATTENTION_RULES.SCHEDULED_PULL_OVERDUE,
  ATTENTION_RULES.RECONCILE_CONFLICT_OR_ERROR,
  ATTENTION_RULES.RECONCILE_STALE,
  ATTENTION_RULES.DUPLICATE_EXACT_LISTING_ID,
  ATTENTION_RULES.DUPLICATE_EXACT_SKU,
  ATTENTION_RULES.DUPLICATE_EXACT_CERT,
  ATTENTION_RULES.LISTED_WITHOUT_EBAY_ID,
  ATTENTION_RULES.STATUS_MISMATCH_LISTED_ENDED_OR_DRAFT,
  ATTENTION_RULES.STATUS_MISMATCH_AVAILABLE_WITH_LISTING_ID,
  ATTENTION_RULES.PRICE_BELOW_FLOOR,
  ATTENTION_RULES.PRICE_ZERO_OR_MISSING,
  ATTENTION_RULES.CERT_UNVERIFIED_AGED,
  ATTENTION_RULES.DUPLICATE_FUZZY_CANDIDATE,
  ATTENTION_RULES.EBAY_REFRESH_TOKEN_EXPIRING,
  ATTENTION_RULES.EBAY_ANALYTICS_QUOTA_HIGH,
  ATTENTION_RULES.EBAY_LAST_PULL_ERROR,
  ATTENTION_RULES.MISSING_PACKAGE_WEIGHT_DIMS,
  ATTENTION_RULES.MISSING_STORAGE_LOCATION,
  ATTENTION_RULES.AGING_LISTED_180D,
  ATTENTION_RULES.AGING_LISTED_90D,
  ATTENTION_RULES.MISSING_CERT_ON_SIGNED,
  ATTENTION_RULES.MISSING_EBAY_TITLE,
  ATTENTION_RULES.ORDER_SHIP_BY_OVERDUE,
  ATTENTION_RULES.ORDER_SHIP_BY_SOON,
  ATTENTION_RULES.ORDER_SHIPPED_MISSING_TRACKING,
  ATTENTION_RULES.OPEN_RETURN_OR_CANCEL_ACTION,
  ATTENTION_RULES.BUYER_REQUEST_DEADLINE_OVERDUE,
  ATTENTION_RULES.BUYER_REQUEST_DEADLINE_SOON,
  ATTENTION_RULES.REFUND_NOT_REFLECTED_IN_OUTPOST,
  ATTENTION_RULES.OFFER_EXPIRING_SOON,
  ATTENTION_RULES.SALE_FEE_DISCREPANCY,
  ATTENTION_RULES.UNMATCHED_EBAY_ORDER,
  ATTENTION_RULES.PRICE_ABOVE_MARKET,
  ATTENTION_RULES.PRICE_BELOW_MARKET,
  ATTENTION_RULES.COMP_SNAPSHOT_STALE,
  ATTENTION_RULES.LISTING_SPECIFICS_INCOMPLETE,
  ATTENTION_RULES.LISTED_PHOTOS_UNDER_4,
  ATTENTION_RULES.PHOTO_URL_BROKEN,
  ATTENTION_RULES.PHOTO_DUPLICATE_ACROSS_ITEMS,
  ATTENTION_RULES.PHOTO_EBAY_PARITY_DRIFT,
  ATTENTION_RULES.PHOTO_HOLOGRAM_MISMATCH,
  ATTENTION_RULES.CROSS_LIST_DOUBLE_SELL_FB_ACTIVE,
  ATTENTION_RULES.CROSS_LIST_DOUBLE_SELL_EBAY_ACTIVE,
  ATTENTION_RULES.FB_LISTING_PRICE_BELOW_FLOOR,
  ATTENTION_RULES.FB_LISTING_STALE_NEEDS_RENEW,
  ATTENTION_RULES.WEBHOOK_DELIVERY_ERRORS
]);

const POST_PULL_EBAY_RULES = new Set([
  ATTENTION_RULES.SOLD_OUTPOST_ACTIVE_EBAY,
  ATTENTION_RULES.EBAY_ACTIVE_ZERO_QTY,
  ATTENTION_RULES.EBAY_ACTIVE_NO_OUTPOST,
  ATTENTION_RULES.OUTPOST_LISTED_MISSING_ON_EBAY,
  ATTENTION_RULES.STATUS_MISMATCH_SOLD_ACTIVE,
  ATTENTION_RULES.CERT_OR_AUTH_RECONCILE_MISMATCH
]);

const FULL_EBAY_RULES = new Set([
  ...POST_PULL_EBAY_RULES,
  ATTENTION_RULES.OUTPOST_DESCRIPTION_EMPTY_EBAY_PRESENT
]);

const UNCERTIFIED_AUTH_SET = new Set(['', 'none', 'raw', 'uncertified', 'n/a', 'na', 'unlabeled']);
const ENDED_OR_DRAFT_STATUSES = new Set(['ended', 'draft', 'unsold', 'completed', 'out_of_stock', 'out of stock', 'unpublished']);
const GROUP_SWITCH_THRESHOLD = 5;

function normalizeImageUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  if (/^http:\/\//i.test(trimmed)) return trimmed.replace(/^http:\/\//i, 'https://');
  return /^https:\/\//i.test(trimmed) ? trimmed : null;
}

function extractSnapshotPrimaryImage(snapshotJson) {
  const snap = safeJsonParse(snapshotJson, null);
  const field = snap?.image_urls;
  if (!field) return null;
  let candidate = null;
  if (Array.isArray(field)) {
    candidate = field.find(u => typeof u === 'string' && u.trim() !== '') || null;
  } else if (typeof field === 'object') {
    if (typeof field.cover === 'string' && field.cover.trim() !== '') {
      candidate = field.cover;
    } else if (Array.isArray(field.ordered)) {
      candidate = field.ordered.find(u => typeof u === 'string' && u.trim() !== '') || null;
    } else if (Array.isArray(field.set)) {
      candidate = field.set.find(u => typeof u === 'string' && u.trim() !== '') || null;
    }
  }
  if (!candidate) return null;
  const trimmed = candidate.trim();
  if (trimmed.startsWith('ebayimg:/images/g/')) {
    return reconstructEbayDisplayUrl(trimmed);
  }
  return trimmed;
}

export function resolvePrimaryImageUrl(item, snapshotJson = null) {
  if (!item || typeof item !== 'object') {
    return snapshotJson ? normalizeImageUrl(extractSnapshotPrimaryImage(snapshotJson)) : null;
  }
  let raw = item.image_url || item.ebay_image_url || null;
  if (!raw && item.attributes) {
    const attrs = parseAttributesObject(item.attributes).value || {};
    raw = attrs.ebay_image_url || attrs.image_url || null;
    if (!raw && Array.isArray(attrs.image_urls) && typeof attrs.image_urls[0] === 'string') {
      raw = attrs.image_urls[0];
    } else if (!raw && typeof attrs.image_urls === 'string') {
      try {
        const parsed = JSON.parse(attrs.image_urls);
        if (Array.isArray(parsed) && typeof parsed[0] === 'string') raw = parsed[0];
      } catch (_) {}
    }
    if (!raw && Array.isArray(attrs.images) && typeof attrs.images[0] === 'string') {
      raw = attrs.images[0];
    }
  }
  if (!raw && item.notes) {
    const m = String(item.notes).match(/Image:\s*(https?:\/\/[^\s\n\r|]+)/i) ||
      String(item.notes).match(/(https?:\/\/(?:m\.media-amazon\.com|i\.ebayimg\.com)[^\s\n\r|]+)/i);
    if (m && m[1]) raw = m[1];
  }
  if (!raw && snapshotJson) {
    raw = extractSnapshotPrimaryImage(snapshotJson);
  }
  return normalizeImageUrl(raw);
}

function shortItemName(name, maxLen = 48) {
  const s = String(name || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen).replace(/\s+\S*$/, '').trim();
  return cut.length >= 16 ? `${cut}...` : `${s.slice(0, maxLen).trim()}...`;
}

function formatItemTitlePrefix(sku, itemName, maxLen = 48) {
  const parts = [];
  if (sku && String(sku).trim()) parts.push(String(sku).trim());
  const short = shortItemName(itemName, maxLen);
  if (short) parts.push(short);
  return parts.length > 0 ? `${parts.join(' ')}: ` : '';
}

function safeJsonParse(raw, fallback = {}) {
  if (raw && typeof raw === 'object') return raw;
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch (_) {
    return fallback;
  }
}

function normTokenKey(raw) {
  return String(raw || '').trim().toUpperCase();
}

function normTitleTokens(title) {
  const tokens = String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return Array.from(new Set(tokens)).sort().join(' ');
}

function tokenOverlapRatio(a, b) {
  const setA = new Set(String(a || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(t => t.length > 2));
  const setB = new Set(String(b || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(t => t.length > 2));
  if (setA.size === 0 || setB.size === 0) return 0;
  let shared = 0;
  for (const t of setA) if (setB.has(t)) shared++;
  return shared / Math.min(setA.size, setB.size);
}

function levenshtein(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  if (s === t) return 0;
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  const dp = new Array(t.length + 1);
  for (let j = 0; j <= t.length; j++) dp[j] = j;
  for (let i = 1; i <= s.length; i++) {
    let prev = i - 1;
    dp[0] = i;
    for (let j = 1; j <= t.length; j++) {
      const tmp = dp[j];
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = tmp;
    }
  }
  return dp[t.length];
}

function daysSince(rawDate, nowMs) {
  if (!rawDate) return 0;
  const parsed = parseUtcDate(rawDate);
  if (!parsed) return 0;
  return Math.max(0, Math.floor((nowMs - parsed.getTime()) / (24 * 60 * 60 * 1000)));
}

function isLiveActiveStatus(rawStatus) {
  const norm = normalizeListingStatusForSnapshot(rawStatus);
  return norm === 'active';
}

function extractAspectValue(aspects, aliases) {
  if (!aspects || typeof aspects !== 'object') return null;
  const aliasSet = new Set(aliases.map(a => a.toLowerCase()));
  for (const [k, v] of Object.entries(aspects)) {
    if (!aliasSet.has(String(k || '').trim().toLowerCase())) continue;
    const val = Array.isArray(v) ? v[0] : v;
    if (val != null && String(val).trim() !== '') return String(val).trim();
  }
  return null;
}

function buildCanonicalLookup(canonical) {
  const byListingId = new Map();
  const bySku = new Map();
  const activeListings = Array.isArray(canonical?.activeListings) ? canonical.activeListings : [];
  if (canonical?.rawByListingId instanceof Map) {
    for (const [k, v] of canonical.rawByListingId.entries()) {
      byListingId.set(String(k).trim(), v);
    }
  }
  if (canonical?.rawBySku instanceof Map) {
    for (const [k, v] of canonical.rawBySku.entries()) {
      bySku.set(String(k).trim().toLowerCase(), v);
    }
  }
  return { byListingId, bySku, activeListings };
}

function getLiveRecordForItem(lookup, item) {
  if (!lookup) return null;
  const lid = String(item.ebay_listing_id || '').trim();
  const invSku = String(item.ebay_inventory_sku || '').trim().toLowerCase();
  const sku = String(item.sku || '').trim().toLowerCase();
  return (lid && lookup.byListingId.get(lid))
    || (invSku && lookup.bySku.get(invSku))
    || (sku && lookup.bySku.get(sku))
    || null;
}

function isBundlePair(a, b) {
  return (a.bundle_parent_id && a.bundle_parent_id === b.id) ||
    (b.bundle_parent_id && b.bundle_parent_id === a.id);
}

/**
 * Compares a current Outpost comparable field value against a stored eBay snapshot value.
 * Snapshot values are already normalized (price in integer cents), so only the local
 * value is normalized before comparison.
 */
function isCurrentOutpostValueEqualToSnapshot(field, localValue, snapshotValue) {
  if (localValue === null || localValue === undefined) return false;
  if (snapshotValue === null || snapshotValue === undefined) return false;
  try {
    const localNorm = normalizeSnapshotFieldValue(field, localValue);
    if (field === 'image_urls') {
      return canonicalizeJson(getHashPayloadForField(field, localNorm))
        === canonicalizeJson(getHashPayloadForField(field, snapshotValue));
    }
    return canonicalizeJson(localNorm) === canonicalizeJson(snapshotValue);
  } catch (_) {
    return false;
  }
}

/** Compares two stored raw three-way values using snapshot normalization. */
function storedConflictValuesEqual(field, a, b) {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  try {
    return canonicalizeJson(normalizeSnapshotFieldValue(field, a))
      === canonicalizeJson(normalizeSnapshotFieldValue(field, b));
  } catch (_) {
    return false;
  }
}

/**
 * Pure rule evaluator: converts loaded D1 + optional canonical eBay state into
 * candidate attention findings plus the set of evaluated rule IDs.
 */
export function evaluateAttentionRules({
  items = [],
  sales = [],
  syncSettings = null,
  latestReconcileRun = null,
  reconcileItems = [],
  oauthToken = null,
  analyticsQuota = null,
  canonical = null,
  canonicalError = null,
  opsOrders = [],
  opsFulfillments = [],
  opsCases = [],
  opsOffers = [],
  opsRecons = [],
  saleAuditCtx = null,
  opsTablesAvailable = false,
  opsRefreshError = null,
  compSnapshots = [],
  marketComps = [],
  syncSnapshots = [],
  compsTablesAvailable = false,
  photoVerifications = [],
  photoVerifTableAvailable = false,
  channelListings = [],
  channelListingsTableAvailable = false,
  webhookFloodStats = null,
  webhookDeliveryHealth = null,
  mode = 'full',
  nowMs = Date.now()
}) {
  const findings = [];
  const evaluatedRules = new Set();
  const hasCanonical = Boolean(canonical && !canonicalError);

  const salesByItem = new Map();
  for (const s of sales) {
    if (s?.item_id && !salesByItem.has(s.item_id)) salesByItem.set(s.item_id, s);
  }
  const itemsById = new Map();
  for (const it of items) {
    if (it?.id) itemsById.set(it.id, it);
  }
  const itemSnapRawById = new Map();
  if (Array.isArray(syncSnapshots)) {
    for (const ss of syncSnapshots) {
      if (ss?.item_id && ss?.ebay_snapshot_json && !itemSnapRawById.has(ss.item_id)) {
        itemSnapRawById.set(ss.item_id, ss.ebay_snapshot_json);
      }
    }
  }
  const photoVerifByItem = new Map();
  if (Array.isArray(photoVerifications)) {
    for (const vr of photoVerifications) {
      if (vr?.item_id) photoVerifByItem.set(vr.item_id, vr);
    }
  }
  const trackShippingPackage = Number(syncSettings?.track_shipping_package ?? 1) !== 0;
  const trackStorageLocation = Number(syncSettings?.track_storage_location ?? 1) !== 0;
  const completenessByItemId = new Map();
  const getSharedCompleteness = (it) => {
    if (it?.id && completenessByItemId.has(it.id)) return completenessByItemId.get(it.id);
    const photoInfo = resolveItemPhotoInfo(it, itemSnapRawById.get(it.id) || null);
    const comp = computeListingCompleteness(it, {
      ...photoInfo,
      photoVerification: photoVerifByItem.get(it.id) || null,
      trackShippingPackage,
      trackStorageLocation,
      nowIso: new Date(nowMs).toISOString().replace(/\.000Z$/, 'Z')
    });
    if (it?.id) completenessByItemId.set(it.id, comp);
    return comp;
  };
  const getItemImageUrl = (item) => {
    if (!item || !item.id) return resolvePrimaryImageUrl(item, null);
    return resolvePrimaryImageUrl(item, itemSnapRawById.get(item.id) || null);
  };

  const lookup = hasCanonical ? buildCanonicalLookup(canonical) : null;
  const listedItems = items.filter(it => it.status === 'Listed');
  const activeOrAvailable = items.filter(it => it.status === 'Listed' || it.status === 'Available');

  const pushFinding = (f) => findings.push(f);

  // ------------------------------------------------------------------
  // 1. PIPELINE HEALTH RULES
  // ------------------------------------------------------------------
  if (mode === 'full' || mode === 'd1_only' || mode === 'post_pull') {
    // Scheduled pull overdue
    evaluatedRules.add(ATTENTION_RULES.SCHEDULED_PULL_OVERDUE);
    const autoSyncOn = Boolean(Number(syncSettings?.ebay_auto_sync || 0));
    if (autoSyncOn) {
      const intervalM = Math.max(5, Number(syncSettings?.ebay_sync_interval_m || 30));
      const thresholdM = (2 * intervalM) + 15;
      const lastSyncIso = syncSettings?.last_ebay_sync_at ? toIsoUtc(syncSettings.last_ebay_sync_at) : null;
      const lastSyncDate = lastSyncIso ? parseUtcDate(lastSyncIso) : null;
      const ageM = lastSyncDate ? (nowMs - lastSyncDate.getTime()) / 60000 : Infinity;
      if (!lastSyncDate || ageM > thresholdM) {
        const ageDisplay = Number.isFinite(ageM) ? `${Math.round(ageM)} min` : 'never';
        pushFinding({
          rule: ATTENTION_RULES.SCHEDULED_PULL_OVERDUE,
          severity: 'critical',
          fingerprint: `pipeline:${ATTENTION_RULES.SCHEDULED_PULL_OVERDUE}`,
          item_id: null,
          title: `Scheduled Pull overdue (${ageDisplay} since last success, threshold ${thresholdM} min)`,
          evidence: {
            ebay_auto_sync: 1,
            interval_minutes: intervalM,
            overdue_threshold_minutes: thresholdM,
            last_ebay_sync_at: lastSyncIso,
            elapsed_minutes: Number.isFinite(ageM) ? Math.round(ageM) : null,
            last_ebay_sync_status: syncSettings?.last_ebay_sync_status || null,
            clears_when: 'Next successful Pull from eBay completes or Scheduled Pull is turned off.'
          }
        });
      }
    }

    // Last pull error / partial
    evaluatedRules.add(ATTENTION_RULES.EBAY_LAST_PULL_ERROR);
    const lastPullStatus = String(syncSettings?.last_ebay_sync_status || '').toLowerCase();
    if (lastPullStatus === 'failed' || lastPullStatus === 'partial') {
      pushFinding({
        rule: ATTENTION_RULES.EBAY_LAST_PULL_ERROR,
        severity: 'warning',
        fingerprint: `pipeline:${ATTENTION_RULES.EBAY_LAST_PULL_ERROR}`,
        item_id: null,
        title: `Last Pull from eBay ended with status "${lastPullStatus}"`,
        evidence: {
          last_ebay_sync_status: lastPullStatus,
          last_ebay_sync_error: syncSettings?.last_ebay_sync_error || null,
          last_ebay_sync_at: syncSettings?.last_ebay_sync_at ? toIsoUtc(syncSettings.last_ebay_sync_at) : null,
          clears_when: 'Next Pull from eBay succeeds with zero item errors.'
        }
      });
    }

    // Reconcile conflict or error (excludes items whose only conflict is known condition_description non-persistence)
    evaluatedRules.add(ATTENTION_RULES.RECONCILE_CONFLICT_OR_ERROR);
    if (latestReconcileRun) {
      let conflicts = Number(latestReconcileRun.conflict_count || 0);
      const errors = Number(latestReconcileRun.error_count || 0);
      const conflictDetails = [];
      const formatConflictVal = (v) => {
        if (v === null || v === undefined || v === '') return '(blank)';
        if (typeof v === 'string') return v.length > 80 ? `${v.slice(0, 80)}...` : v;
        if (Array.isArray(v)) return `${v.length} item(s)`;
        if (typeof v === 'object') {
          try {
            const s = JSON.stringify(v);
            return s.length > 80 ? `${s.slice(0, 80)}...` : s;
          } catch (_) {
            return '[object]';
          }
        }
        return String(v);
      };
      const lookupLocalFallbackValue = (it, field) => {
        if (!it) return null;
        if (field === 'condition') return it.item_condition || it.condition || null;
        if (field === 'title') return it.item_name || null;
        if (field === 'current_list_price') return it.current_list_price ?? null;
        if (field === 'quantity') return it.quantity ?? null;
        if (field === 'listing_status') return it.listing_status || null;
        if (field === 'status') return it.status || null;
        if (field === 'cert_number') return it.cert_number || null;
        if (field === 'authenticator') return it.authenticator || null;
        return null;
      };

      if (Array.isArray(reconcileItems) && reconcileItems.length > 0) {
        const conflictRows = reconcileItems.filter(ri => ri?.outcome === 'conflict');
        if (conflicts > 0 && conflictRows.length > 0) {
          let effectiveConflicts = 0;
          for (const ri of conflictRows) {
            const parsedDiff = safeJsonParse(ri.diff_json, {});
            const parsedSummary = parsedDiff?.field_summary || {};
            const cFields = Array.isArray(parsedSummary.conflict_fields) ? parsedSummary.conflict_fields : [];
            const npFields = new Set(
              (Array.isArray(parsedSummary.known_non_persistence) ? parsedSummary.known_non_persistence : [])
                .map(np => (typeof np === 'string' ? np : np?.field))
                .filter(Boolean)
            );
            const realFields = cFields.filter(f => !npFields.has(f));
            const hasRealConflict = cFields.length === 0 ? true : realFields.length > 0;
            if (!hasRealConflict) continue;

            const liveItem = ri.item_id ? itemsById.get(ri.item_id) : null;
            const sku = ri.sku_snapshot || liveItem?.sku || ri.item_id || 'Unknown SKU';
            const itemName = ri.title_snapshot || liveItem?.item_name || null;
            const ebayListingId = ri.ebay_listing_id || liveItem?.ebay_listing_id || null;
            const threeWayList = Array.isArray(parsedDiff?.three_way_fields) ? parsedDiff.three_way_fields : [];
            const threeWayMap = new Map(threeWayList.map(tw => [tw?.field, tw]));
            const snapObj = ri.item_id ? safeJsonParse(itemSnapRawById.get(ri.item_id), {}) : {};

            // Reconcile auto-clear: when the current Outpost value now equals the known eBay snapshot
            // value (normalized), the stored conflict on that field is stale and must not keep firing.
            let localComparable = null;
            if (liveItem) {
              try {
                localComparable = buildOutpostComparableState(
                  liveItem,
                  parseAttributesObject(liveItem.attributes).value
                );
              } catch (_) {
                localComparable = null;
              }
            }
            const unresolvedFields = realFields.filter((field) => {
              if (localComparable && Object.prototype.hasOwnProperty.call(snapObj, field)) {
                return !isCurrentOutpostValueEqualToSnapshot(field, localComparable[field], snapObj[field]);
              }
              const tw = threeWayMap.get(field) || {};
              return !storedConflictValuesEqual(field, tw.outpost_value, tw.ebay_value);
            });
            if (realFields.length > 0 && unresolvedFields.length === 0) {
              continue;
            }

            effectiveConflicts += 1;

            if (realFields.length > 0) {
              for (const field of unresolvedFields) {
                const tw = threeWayMap.get(field) || {};
                const hasStoredLocal = Object.prototype.hasOwnProperty.call(tw, 'outpost_value') && tw.outpost_value !== undefined;
                const hasStoredEbay = Object.prototype.hasOwnProperty.call(tw, 'ebay_value') && tw.ebay_value !== undefined;
                const rawLocal = hasStoredLocal ? tw.outpost_value : lookupLocalFallbackValue(liveItem, field);
                const rawEbay = hasStoredEbay
                  ? tw.ebay_value
                  : (tw.ebay_len === 0 ? '' : (snapObj?.[field] ?? null));
                conflictDetails.push({
                  item_id: ri.item_id || null,
                  sku,
                  item_name: itemName,
                  ebay_listing_id: ebayListingId,
                  field,
                  local_value: formatConflictVal(rawLocal),
                  ebay_value: formatConflictVal(rawEbay),
                  winner: tw.winner || 'none',
                  reason: tw.reason || 'Both Outpost and eBay changed since the last sync, so neither source won automatically.'
                });
              }
            } else if (Array.isArray(parsedDiff?.conflicts) && parsedDiff.conflicts.length > 0) {
              for (const cf of parsedDiff.conflicts) {
                conflictDetails.push({
                  item_id: ri.item_id || null,
                  sku,
                  item_name: itemName,
                  ebay_listing_id: ebayListingId,
                  field: cf.field || cf.type || 'status',
                  local_value: formatConflictVal(cf.local_value ?? lookupLocalFallbackValue(liveItem, cf.field || 'status')),
                  ebay_value: formatConflictVal(cf.ebay_value ?? parsedDiff?.sale_conflict?.ebay_order_id ?? null),
                  winner: 'none',
                  reason: cf.message || 'Owner review required before updating either source.'
                });
              }
            } else if (parsedDiff?.sale_conflict) {
              conflictDetails.push({
                item_id: ri.item_id || null,
                sku,
                item_name: itemName,
                ebay_listing_id: ebayListingId,
                field: 'status',
                local_value: formatConflictVal(liveItem?.status || 'Listed'),
                ebay_value: formatConflictVal(parsedDiff.sale_conflict.ebay_order_id ? `Order ${parsedDiff.sale_conflict.ebay_order_id}` : 'Ended or sold'),
                winner: 'none',
                reason: parsedDiff.sale_conflict.message || 'Confirm real sale data before changing item status.'
              });
            } else {
              conflictDetails.push({
                item_id: ri.item_id || null,
                sku,
                item_name: itemName,
                ebay_listing_id: ebayListingId,
                field: 'listing_review',
                local_value: formatConflictVal(liveItem?.status || null),
                ebay_value: '(review diff)',
                winner: 'none',
                reason: 'Reconcile flagged this item for review.'
              });
            }
          }
          conflicts = effectiveConflicts;
        }

        if (errors > 0) {
          for (const ri of reconcileItems.filter(r => r?.outcome === 'error')) {
            const liveItem = ri.item_id ? itemsById.get(ri.item_id) : null;
            conflictDetails.push({
              item_id: ri.item_id || null,
              sku: ri.sku_snapshot || liveItem?.sku || ri.item_id || 'Unknown SKU',
              item_name: ri.title_snapshot || liveItem?.item_name || null,
              ebay_listing_id: ri.ebay_listing_id || liveItem?.ebay_listing_id || null,
              field: 'sync_error',
              local_value: 'Review needed',
              ebay_value: 'Error',
              winner: 'none',
              reason: ri.error_message || 'Reconcile encountered an error reading this listing.'
            });
          }
        }
      }

      if (conflicts > 0 || errors > 0) {
        const first = conflictDetails[0] || null;
        const uniqueItemIds = Array.from(new Set(conflictDetails.map(d => d.item_id).filter(Boolean)));
        const extraCount = Math.max(0, conflictDetails.length - 1);
        const title = first
          ? `${first.sku}${extraCount > 0 ? ` (+${extraCount} more)` : ''}: Reconcile ${first.field === 'sync_error' ? 'error' : `conflict on ${first.field}`}`
          : `Reconcile run ${latestReconcileRun.id} needs review (${conflicts} conflict, ${errors} error)`;
        const sigParts = conflictDetails
          .map(d => `${d.sku}|${d.field}|${d.local_value}|${d.ebay_value}|${d.reason}`)
          .sort();
        const conflictSignature = sigParts.length > 0
          ? sigParts.join(';;')
          : `run:${latestReconcileRun.id}:${conflicts}:${errors}`;

        pushFinding({
          rule: ATTENTION_RULES.RECONCILE_CONFLICT_OR_ERROR,
          severity: 'critical',
          fingerprint: `pipeline:${ATTENTION_RULES.RECONCILE_CONFLICT_OR_ERROR}`,
          item_id: uniqueItemIds.length === 1 ? uniqueItemIds[0] : null,
          title,
          evidence: {
            run_id: latestReconcileRun.id,
            completed_at: toIsoUtc(latestReconcileRun.completed_at || latestReconcileRun.started_at),
            conflict_count: conflicts,
            error_count: errors,
            first_conflict_sku: first?.sku || null,
            conflict_signature: conflictSignature,
            conflict_details: conflictDetails,
            sku: uniqueItemIds.length === 1 ? (first?.sku || null) : null,
            item_name: uniqueItemIds.length === 1 ? (first?.item_name || null) : null,
            ebay_listing_id: uniqueItemIds.length === 1 ? (first?.ebay_listing_id || null) : null,
            source: 'reconcile',
            clears_when: 'Resolve the conflict in Review Diff or run Reconcile again once both sides match.'
          }
        });
      }
    }

    // Reconcile stale (> 48h while listed items exist)
    evaluatedRules.add(ATTENTION_RULES.RECONCILE_STALE);
    if (listedItems.length > 0) {
      const runIso = latestReconcileRun ? toIsoUtc(latestReconcileRun.completed_at || latestReconcileRun.started_at) : null;
      const runDate = runIso ? parseUtcDate(runIso) : null;
      const ageHours = runDate ? (nowMs - runDate.getTime()) / 3600000 : Infinity;
      if (!runDate || ageHours > 48) {
        pushFinding({
          rule: ATTENTION_RULES.RECONCILE_STALE,
          severity: 'critical',
          fingerprint: `pipeline:${ATTENTION_RULES.RECONCILE_STALE}`,
          item_id: null,
          title: runDate
            ? `Reconcile stale (${Math.round(ageHours)}h since last run)`
            : 'Reconcile has never run while listed items exist',
          evidence: {
            last_run_id: latestReconcileRun?.id || null,
            last_run_at: runIso,
            elapsed_hours: Number.isFinite(ageHours) ? Math.round(ageHours * 10) / 10 : null,
            threshold_hours: 48,
            listed_items_count: listedItems.length,
            source: 'reconcile',
            clears_when: 'Run Reconcile completes successfully within 48 hours.'
          }
        });
      }
    }

    // Webhook MARKETPLACE_ACCOUNT_DELETION flood anomaly (D1-only, +0 subrequests)
    evaluatedRules.add(ATTENTION_RULES.WEBHOOK_ACCOUNT_DELETION_FLOOD);
    if (webhookFloodStats) {
      const c15 = Number(webhookFloodStats.count_15m || 0);
      const c60 = Number(webhookFloodStats.count_60m || 0);
      if (c15 >= WEBHOOK_DELETION_FLOOD_THRESHOLD_15M || c60 >= WEBHOOK_DELETION_FLOOD_THRESHOLD_60M) {
        const rate15 = Math.round((c15 / 15) * 100) / 100;
        const rate60 = Math.round((c60 / 60) * 100) / 100;
        pushFinding({
          rule: ATTENTION_RULES.WEBHOOK_ACCOUNT_DELETION_FLOOD,
          severity: 'warning',
          fingerprint: `pipeline:${ATTENTION_RULES.WEBHOOK_ACCOUNT_DELETION_FLOOD}`,
          item_id: null,
          title: `Anomalous MARKETPLACE_ACCOUNT_DELETION webhook volume (${c15}/15m, ${c60}/60m)`,
          evidence: {
            topic: 'MARKETPLACE_ACCOUNT_DELETION',
            count_15m: c15,
            count_60m: c60,
            rate_per_min_15m: rate15,
            rate_per_min_60m: rate60,
            threshold_15m: WEBHOOK_DELETION_FLOOD_THRESHOLD_15M,
            threshold_60m: WEBHOOK_DELETION_FLOOD_THRESHOLD_60M,
            source: 'webhooks',
            clears_when: `MARKETPLACE_ACCOUNT_DELETION delivery rate drops below ${WEBHOOK_DELETION_FLOOD_THRESHOLD_15M} per 15m and ${WEBHOOK_DELETION_FLOOD_THRESHOLD_60M} per 60m.`
          }
        });
      }
    }

    // Automatic update delivery errors (>= 3 in last 60m while NOT paused, D1-only, +0 subrequests)
    evaluatedRules.add(ATTENTION_RULES.WEBHOOK_DELIVERY_ERRORS);
    if (webhookDeliveryHealth && !webhookDeliveryHealth.paused) {
      const errCount60 = Number(webhookDeliveryHealth.errors_60m || 0);
      if (errCount60 >= WEBHOOK_DELIVERY_ERROR_THRESHOLD) {
        pushFinding({
          rule: ATTENTION_RULES.WEBHOOK_DELIVERY_ERRORS,
          severity: 'warning',
          fingerprint: `pipeline:${ATTENTION_RULES.WEBHOOK_DELIVERY_ERRORS}`,
          item_id: null,
          title: `Automatic store updates had ${errCount60} error(s) in the last hour`,
          evidence: {
            errors_60m: errCount60,
            threshold_60m: WEBHOOK_DELIVERY_ERROR_THRESHOLD,
            source: 'webhooks',
            clears_when: `Error count in the last 60 minutes drops below ${WEBHOOK_DELIVERY_ERROR_THRESHOLD} or automatic updates are paused.`
          }
        });
      }
    }

    // OAuth refresh token expiry (< 30 days)
    evaluatedRules.add(ATTENTION_RULES.EBAY_REFRESH_TOKEN_EXPIRING);
    if (oauthToken?.refresh_token_exp) {
      const expIso = toIsoUtc(oauthToken.refresh_token_exp);
      const expDate = expIso ? parseUtcDate(expIso) : null;
      if (expDate) {
        const daysLeft = Math.floor((expDate.getTime() - nowMs) / (24 * 60 * 60 * 1000));
        if (daysLeft <= 30) {
          pushFinding({
            rule: ATTENTION_RULES.EBAY_REFRESH_TOKEN_EXPIRING,
            severity: 'warning',
            fingerprint: `pipeline:${ATTENTION_RULES.EBAY_REFRESH_TOKEN_EXPIRING}`,
            item_id: null,
            title: `eBay refresh token expires in ${Math.max(0, daysLeft)} day(s)`,
            evidence: {
              refresh_token_exp: expIso,
              days_until_expiry: daysLeft,
              threshold_days: 30,
              ebay_username: oauthToken.ebay_username || null,
              clears_when: 'Disconnect and reconnect eBay in Settings > Integrations.'
            }
          });
        }
      }
    }

    // Analytics quota > 80%
    evaluatedRules.add(ATTENTION_RULES.EBAY_ANALYTICS_QUOTA_HIGH);
    if (analyticsQuota && Number(analyticsQuota.daily_limit) > 0) {
      const used = Number(analyticsQuota.used || 0);
      const limit = Number(analyticsQuota.daily_limit);
      const pct = (used / limit) * 100;
      if (pct > 80) {
        pushFinding({
          rule: ATTENTION_RULES.EBAY_ANALYTICS_QUOTA_HIGH,
          severity: 'warning',
          fingerprint: `pipeline:${ATTENTION_RULES.EBAY_ANALYTICS_QUOTA_HIGH}`,
          item_id: null,
          title: `eBay Analytics API usage high (${used}/${limit}, ${Math.round(pct)}%)`,
          evidence: {
            used,
            daily_limit: limit,
            remaining: Number(analyticsQuota.remaining ?? Math.max(0, limit - used)),
            usage_pct: Math.round(pct * 10) / 10,
            resets_at: analyticsQuota.resets_at || null,
            clears_when: 'Daily quota resets at midnight Pacific Time (below 80% used).'
          }
        });
      }
    }
  }

  // ------------------------------------------------------------------
  // 2. MISMATCH & CANONICAL EBAY RULES
  // ------------------------------------------------------------------
  const liveActiveByListingId = new Map();
  if (hasCanonical) {
    for (const a of lookup.activeListings) {
      const lid = String(a?.listing_id || '').trim();
      if (lid && isLiveActiveStatus(a.status)) {
        liveActiveByListingId.set(lid, a);
      }
    }

    evaluatedRules.add(ATTENTION_RULES.SOLD_OUTPOST_ACTIVE_EBAY);
    evaluatedRules.add(ATTENTION_RULES.EBAY_ACTIVE_ZERO_QTY);
    evaluatedRules.add(ATTENTION_RULES.EBAY_ACTIVE_NO_OUTPOST);
    evaluatedRules.add(ATTENTION_RULES.OUTPOST_LISTED_MISSING_ON_EBAY);
    evaluatedRules.add(ATTENTION_RULES.STATUS_MISMATCH_SOLD_ACTIVE);
    evaluatedRules.add(ATTENTION_RULES.CERT_OR_AUTH_RECONCILE_MISMATCH);

    const outpostByListingId = new Map();
    for (const it of items) {
      const lid = String(it.ebay_listing_id || '').trim();
      if (lid) outpostByListingId.set(lid, it);
    }

    // eBay active listing with no Outpost record + zero quantity check
    for (const [lid, listing] of liveActiveByListingId.entries()) {
      const qty = Number(listing.quantity ?? 0);
      if (qty === 0) {
        const matchedItem = outpostByListingId.get(lid) || null;
        pushFinding({
          rule: ATTENTION_RULES.EBAY_ACTIVE_ZERO_QTY,
          severity: 'critical',
          fingerprint: `item:${ATTENTION_RULES.EBAY_ACTIVE_ZERO_QTY}:${lid}`,
          item_id: matchedItem?.id || null,
          title: `eBay listing #${lid} is Active with quantity 0`,
          evidence: {
            ebay_listing_id: lid,
            sku: listing.sku || null,
            ebay_title: listing.title || null,
            ebay_price: listing.price != null ? Number(listing.price) : null,
            ebay_status: listing.status || null,
            quantity: qty,
            image_url: matchedItem ? getItemImageUrl(matchedItem) : normalizeImageUrl(listing.image_url || null),
            safeguard: 'Review only. Never invent a sale, price, or date.',
            clears_when: 'Listing quantity becomes > 0 or listing ends on eBay.'
          }
        });
      }
      if (!outpostByListingId.has(lid)) {
        pushFinding({
          rule: ATTENTION_RULES.EBAY_ACTIVE_NO_OUTPOST,
          severity: 'critical',
          fingerprint: `ebay:${ATTENTION_RULES.EBAY_ACTIVE_NO_OUTPOST}:${lid}`,
          item_id: null,
          title: `Active eBay listing #${lid} has no Outpost record`,
          evidence: {
            ebay_listing_id: lid,
            sku: listing.sku || null,
            ebay_title: listing.title || null,
            ebay_price: listing.price != null ? Number(listing.price) : null,
            ebay_status: listing.status || null,
            clears_when: 'Link this listing ID to an Outpost item or end the listing on eBay.'
          }
        });
      }
    }

    // Outpost Listed with ebay_listing_id absent from live canonical eBay fetch
    for (const it of listedItems) {
      if (it.bundle_parent_id) continue;
      const lid = String(it.ebay_listing_id || '').trim();
      if (!lid) continue;
      if (!liveActiveByListingId.has(lid)) {
        const rawRec = getLiveRecordForItem(lookup, it);
        const activeFallback = rawRec?.activeListing || null;
        pushFinding({
          rule: ATTENTION_RULES.OUTPOST_LISTED_MISSING_ON_EBAY,
          severity: 'critical',
          fingerprint: `item:${ATTENTION_RULES.OUTPOST_LISTED_MISSING_ON_EBAY}:${it.id}`,
          item_id: it.id,
          title: `${it.sku || it.id}: Listed in Outpost but listing #${lid} absent from active eBay`,
          evidence: {
            sku: it.sku || null,
            item_name: it.item_name || null,
            ebay_listing_id: lid,
            outpost_price: it.current_list_price != null ? Number(it.current_list_price) : null,
            ebay_status: activeFallback?.status || 'NOT_FOUND',
            ebay_title: activeFallback?.title || null,
            ebay_price: activeFallback?.price != null ? Number(activeFallback.price) : null,
            image_url: getItemImageUrl(it),
            safeguard: 'Review only. Confirm real sale data or ended status before changing.',
            clears_when: 'Listing returns to Active on eBay or Outpost status is updated after review.'
          }
        });
      }
    }

    // Sold items: live active on eBay => Critical; local-only Sold + Active => Warning
    for (const it of items) {
      if (it.status !== 'Sold') continue;
      const lid = String(it.ebay_listing_id || '').trim();
      const liveMatch = lid ? liveActiveByListingId.get(lid) : null;
      const sale = salesByItem.get(it.id) || null;
      if (liveMatch) {
        pushFinding({
          rule: ATTENTION_RULES.SOLD_OUTPOST_ACTIVE_EBAY,
          severity: 'critical',
          fingerprint: `item:${ATTENTION_RULES.SOLD_OUTPOST_ACTIVE_EBAY}:${it.id}`,
          item_id: it.id,
          title: `${it.sku || it.id}: Sold in Outpost but listing #${lid} is Active on eBay`,
          evidence: {
            sku: it.sku || null,
            item_name: it.item_name || null,
            ebay_listing_id: lid,
            ebay_title: liveMatch.title || null,
            ebay_price: liveMatch.price != null ? Number(liveMatch.price) : null,
            sale_id: sale?.id || null,
            sale_date: sale?.sale_date || it.date_sold || null,
            gross_sale_price: sale?.gross_sale_price ?? it.actual_sell_price ?? null,
            ebay_order_id: sale?.ebay_order_id || null,
            image_url: getItemImageUrl(it),
            safeguard: 'Double-sell risk. Review on eBay Seller Hub immediately.',
            clears_when: 'Listing is ended on eBay or Outpost status is corrected.'
          }
        });
      } else if (String(it.listing_status || '').trim().toLowerCase() === 'active') {
        pushFinding({
          rule: ATTENTION_RULES.STATUS_MISMATCH_SOLD_ACTIVE,
          severity: 'warning',
          fingerprint: `item:${ATTENTION_RULES.STATUS_MISMATCH_SOLD_ACTIVE}:${it.id}`,
          item_id: it.id,
          title: `${it.sku || it.id}: Sold in Outpost but listing may still be live ("Active")`,
          evidence: {
            sku: it.sku || null,
            item_name: it.item_name || null,
            status: it.status,
            listing_status: it.listing_status,
            ebay_listing_id: lid || null,
            sale_id: sale?.id || null,
            sale_platform: sale?.platform || null,
            sale_date: sale?.sale_date || it.date_sold || null,
            gross_sale_price: sale?.gross_sale_price ?? it.actual_sell_price ?? null,
            ebay_order_id: sale?.ebay_order_id || null,
            image_url: getItemImageUrl(it),
            live_ebay_active: false,
            record_class: sale?.ebay_order_id ? 'order_backed_stale_status' : 'unlinked_sale_stale_status',
            summary: 'Listing may still be live or waiting for confirmation. Open the Listing tab to verify or update status to Sold.',
            clears_when: 'Auto-repairs during sync when confirmed not live on eBay, or update listing status on the Listing tab.'
          }
        });
      }
    }

    // Cert / Authenticator mismatch vs canonical eBay aspects (review only, no edits)
    for (const it of listedItems) {
      const rawRec = getLiveRecordForItem(lookup, it);
      if (!rawRec || (!rawRec.liveInventory && !rawRec.liveOffer)) continue;
      const ebayState = buildEbayComparableState(rawRec.liveInventory, rawRec.liveOffer, rawRec.activeListing);
      const ebayCert = extractAspectValue(ebayState.aspects, ['certification number', 'cert number', 'certificate number', 'cert #']) || ebayState.cert_number || null;
      const ebayAuthRaw = extractAspectValue(ebayState.aspects, ['autograph authentication', 'authentication', 'authenticator']) || ebayState.authenticator || null;
      const opCert = it.cert_number ? normTokenKey(it.cert_number) : '';
      const ebCert = ebayCert ? normTokenKey(ebayCert) : '';
      const opAuth = normalizeAuthenticatorForSnapshot(it.authenticator) || '';
      const ebAuth = normalizeAuthenticatorForSnapshot(ebayAuthRaw) || '';

      const certDiff = Boolean(opCert && ebCert && opCert !== ebCert);
      const authDiff = Boolean(opAuth && ebAuth && !UNCERTIFIED_AUTH_SET.has(opAuth.toLowerCase()) && opAuth.toLowerCase() !== ebAuth.toLowerCase());
      if (certDiff || authDiff) {
        pushFinding({
          rule: ATTENTION_RULES.CERT_OR_AUTH_RECONCILE_MISMATCH,
          severity: 'warning',
          fingerprint: `item:${ATTENTION_RULES.CERT_OR_AUTH_RECONCILE_MISMATCH}:${it.id}`,
          item_id: it.id,
          title: `${it.sku || it.id}: Cert/authenticator mismatch between Outpost and eBay`,
          evidence: {
            sku: it.sku || null,
            item_name: it.item_name || null,
            ebay_listing_id: it.ebay_listing_id || null,
            outpost_cert: it.cert_number || null,
            ebay_cert: ebayCert || null,
            outpost_authenticator: it.authenticator || null,
            ebay_authenticator: ebayAuthRaw || null,
            cert_diff: certDiff,
            auth_diff: authDiff,
            image_url: getItemImageUrl(it),
            source: 'reconcile',
            safeguard: 'Review only. Verify physical hologram before editing either side.',
            clears_when: 'Outpost and eBay aspects agree on normalized authenticator and cert number.'
          }
        });
      }
    }
  } else if (reconcileItems.length > 0 && mode === 'd1_only') {
    // Do NOT add CERT_OR_AUTH_RECONCILE_MISMATCH to evaluatedRules in d1_only mode,
    // so canonical-sourced mismatches are never falsely auto-resolved when eBay fetch is skipped.
    for (const ri of reconcileItems) {
      const diffObj = safeJsonParse(ri.diff_json, {});
      const fields = Array.isArray(diffObj.three_way_fields) ? diffObj.three_way_fields : (Array.isArray(diffObj.fields) ? diffObj.fields : []);
      const certField = fields.find(f => f.field === 'cert_number' && f.outcome && f.outcome !== 'no_changes');
      const authFieldRaw = fields.find(f => f.field === 'authenticator' && f.outcome && f.outcome !== 'no_changes');
      let authField = null;
      if (authFieldRaw) {
        const opAuthNorm = (normalizeAuthenticatorForSnapshot(authFieldRaw.outpost_value) || '').toLowerCase();
        const ebAuthNorm = (normalizeAuthenticatorForSnapshot(authFieldRaw.ebay_value) || '').toLowerCase();
        if (opAuthNorm && ebAuthNorm && opAuthNorm !== ebAuthNorm) {
          authField = authFieldRaw;
        }
      }
      if (certField || authField) {
        pushFinding({
          rule: ATTENTION_RULES.CERT_OR_AUTH_RECONCILE_MISMATCH,
          severity: 'warning',
          fingerprint: `item:${ATTENTION_RULES.CERT_OR_AUTH_RECONCILE_MISMATCH}:${ri.item_id}`,
          item_id: ri.item_id,
          title: `${ri.sku_snapshot || ri.item_id}: Cert/authenticator mismatch in latest Reconcile`,
          evidence: {
            sku: ri.sku_snapshot || null,
            item_name: ri.title_snapshot || null,
            ebay_listing_id: ri.ebay_listing_id || null,
            outpost_cert: certField?.outpost_value ?? null,
            ebay_cert: certField?.ebay_value ?? null,
            outpost_authenticator: authField?.outpost_value ?? null,
            ebay_authenticator: authField?.ebay_value ?? null,
            image_url: itemsById.has(ri.item_id) ? getItemImageUrl(itemsById.get(ri.item_id)) : null,
            source: 'reconcile',
            safeguard: 'Review only. Verify physical hologram before editing either side.',
            clears_when: 'Outpost and eBay aspects agree on normalized authenticator and cert number.'
          }
        });
      }
    }
  }

  // Local status mismatches (do not require canonical fetch)
  evaluatedRules.add(ATTENTION_RULES.STATUS_MISMATCH_LISTED_ENDED_OR_DRAFT);
  evaluatedRules.add(ATTENTION_RULES.STATUS_MISMATCH_AVAILABLE_WITH_LISTING_ID);
  for (const it of items) {
    const ls = String(it.listing_status || '').trim().toLowerCase();
    if (it.status === 'Listed' && ENDED_OR_DRAFT_STATUSES.has(ls)) {
      pushFinding({
        rule: ATTENTION_RULES.STATUS_MISMATCH_LISTED_ENDED_OR_DRAFT,
        severity: 'warning',
        fingerprint: `item:${ATTENTION_RULES.STATUS_MISMATCH_LISTED_ENDED_OR_DRAFT}:${it.id}`,
        item_id: it.id,
        title: `${it.sku || it.id}: Status Listed but eBay listing status is "${it.listing_status}"`,
        evidence: {
          sku: it.sku || null,
          item_name: it.item_name || null,
          status: it.status,
          listing_status: it.listing_status,
          ebay_listing_id: it.ebay_listing_id || null,
          image_url: getItemImageUrl(it),
          clears_when: 'Update the item status or eBay listing status so they match.'
        }
      });
    }
    if (it.status === 'Available' && String(it.ebay_listing_id || '').trim() !== '') {
      pushFinding({
        rule: ATTENTION_RULES.STATUS_MISMATCH_AVAILABLE_WITH_LISTING_ID,
        severity: 'warning',
        fingerprint: `item:${ATTENTION_RULES.STATUS_MISMATCH_AVAILABLE_WITH_LISTING_ID}:${it.id}`,
        item_id: it.id,
        title: `${it.sku || it.id}: Status Available while linked to eBay listing #${it.ebay_listing_id}`,
        evidence: {
          sku: it.sku || null,
          item_name: it.item_name || null,
          status: it.status,
          listing_status: it.listing_status || null,
          ebay_listing_id: it.ebay_listing_id,
          image_url: getItemImageUrl(it),
          clears_when: 'Change the item status to Listed, or clear the stale eBay Listing ID.'
        }
      });
    }
  }

  // ------------------------------------------------------------------
  // 3. EXACT & FUZZY DUPLICATE RULES (full & d1_only)
  // ------------------------------------------------------------------
  if (mode === 'full' || mode === 'd1_only') {
    evaluatedRules.add(ATTENTION_RULES.DUPLICATE_EXACT_LISTING_ID);
    evaluatedRules.add(ATTENTION_RULES.DUPLICATE_EXACT_SKU);
    evaluatedRules.add(ATTENTION_RULES.DUPLICATE_EXACT_CERT);
    evaluatedRules.add(ATTENTION_RULES.DUPLICATE_FUZZY_CANDIDATE);

    const exactPairKeys = new Set();
    const recordExactGroup = (rule, field, groups) => {
      for (const [val, groupItems] of groups.entries()) {
        if (groupItems.length < 2) continue;
        // Exclude pure bundle parent/child tie for listing_id
        if (field === 'ebay_listing_id' && groupItems.length === 2 && isBundlePair(groupItems[0], groupItems[1])) {
          continue;
        }
        for (let i = 0; i < groupItems.length; i++) {
          for (let j = i + 1; j < groupItems.length; j++) {
            const pairKey = [groupItems[i].id, groupItems[j].id].sort().join('::');
            exactPairKeys.add(pairKey);
          }
        }
        const fieldLabel = field === 'ebay_listing_id'
          ? 'eBay Listing ID'
          : field === 'sku'
            ? 'SKU'
            : field === 'cert_number'
              ? 'Cert Number'
              : field;
        pushFinding({
          rule,
          severity: 'critical',
          fingerprint: `dup:exact:${field}:${val}`,
          item_id: groupItems[0].id,
          title: `Duplicate ${fieldLabel} "${val}" across ${groupItems.length} items`,
          evidence: {
            field,
            normalized_value: val,
            items: groupItems.map(x => ({
              item_id: x.id,
              sku: x.sku || null,
              item_name: x.item_name || null,
              status: x.status,
              ebay_listing_id: x.ebay_listing_id || null,
              image_url: getItemImageUrl(x),
              cert_number: x.cert_number || null
            })),
            clears_when: `Ensure fewer than 2 items share ${fieldLabel} "${val}".`
          }
        });
      }
    };

    const lidGroups = new Map();
    const skuGroups = new Map();
    const certGroups = new Map();
    for (const it of items) {
      const lid = normTokenKey(it.ebay_listing_id);
      const sku = normTokenKey(it.sku);
      const cert = normTokenKey(it.cert_number);
      if (lid) {
        if (!lidGroups.has(lid)) lidGroups.set(lid, []);
        lidGroups.get(lid).push(it);
      }
      if (sku) {
        if (!skuGroups.has(sku)) skuGroups.set(sku, []);
        skuGroups.get(sku).push(it);
      }
      if (cert) {
        if (!certGroups.has(cert)) certGroups.set(cert, []);
        certGroups.get(cert).push(it);
      }
    }

    recordExactGroup(ATTENTION_RULES.DUPLICATE_EXACT_LISTING_ID, 'ebay_listing_id', lidGroups);
    recordExactGroup(ATTENTION_RULES.DUPLICATE_EXACT_SKU, 'sku', skuGroups);
    recordExactGroup(ATTENTION_RULES.DUPLICATE_EXACT_CERT, 'cert_number', certGroups);

    // Fuzzy duplicate candidates (never auto-merged; labeled candidate only)
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i];
        const b = items[j];
        if (isBundlePair(a, b)) continue;
        // Skip pairs where both are terminal (Sold/Returned)
        const aDone = a.status === 'Sold' || a.status === 'Returned';
        const bDone = b.status === 'Sold' || b.status === 'Returned';
        if (aDone && bDone) continue;

        const pairKey = [a.id, b.id].sort().join('::');
        if (exactPairKeys.has(pairKey)) continue;

        const authA = (normalizeAuthenticatorForSnapshot(a.authenticator) || '').toLowerCase();
        const authB = (normalizeAuthenticatorForSnapshot(b.authenticator) || '').toLowerCase();
        const sameAuth = authA === authB;
        const tokA = normTitleTokens(a.item_name);
        const tokB = normTitleTokens(b.item_name);
        const certA = normTokenKey(a.cert_number);
        const certB = normTokenKey(b.cert_number);
        const bothVerifiedDiffCert = Boolean(certA && certB && certA !== certB && a.cert_verified && b.cert_verified);

        let reason = null;
        if (tokA && tokA === tokB && sameAuth && !bothVerifiedDiffCert) {
          reason = 'same_normalized_title_and_authenticator';
        } else if (
          certA && certB && certA !== certB &&
          certA.length >= 5 && certA.length === certB.length &&
          certA.slice(0, 5) === certB.slice(0, 5) &&
          sameAuth &&
          levenshtein(certA, certB) <= 2 &&
          tokenOverlapRatio(a.item_name, b.item_name) >= 0.5
        ) {
          reason = 'similar_cert_prefix_and_title';
        }

        if (reason) {
          const [first, second] = [a, b].sort((x, y) => String(x.id).localeCompare(String(y.id)));
          pushFinding({
            rule: ATTENTION_RULES.DUPLICATE_FUZZY_CANDIDATE,
            severity: 'warning',
            fingerprint: `dup:fuzzy:${first.id}:${second.id}`,
            item_id: first.id,
            title: `Fuzzy duplicate candidate: ${first.sku || first.id} and ${second.sku || second.id}`,
            evidence: {
              candidate_only: true,
              never_auto_merge: true,
              match_reason: reason,
              pair: [
                {
                  item_id: first.id,
                  sku: first.sku || null,
                  item_name: first.item_name || null,
                  status: first.status,
                  authenticator: first.authenticator || null,
                  cert_number: first.cert_number || null,
                  ebay_listing_id: first.ebay_listing_id || null,
                  image_url: getItemImageUrl(first),
                  current_list_price: first.current_list_price != null ? Number(first.current_list_price) : null
                },
                {
                  item_id: second.id,
                  sku: second.sku || null,
                  item_name: second.item_name || null,
                  status: second.status,
                  authenticator: second.authenticator || null,
                  cert_number: second.cert_number || null,
                  ebay_listing_id: second.ebay_listing_id || null,
                  image_url: getItemImageUrl(second),
                  current_list_price: second.current_list_price != null ? Number(second.current_list_price) : null
                }
              ],
              clears_when: 'Verify whether these are distinct units; dismiss with reason if distinct.'
            }
          });
        }
      }
    }
  }

  // ------------------------------------------------------------------
  // 4. LISTED_WITHOUT_EBAY_ID (full, d1_only, and post_pull: 0 extra subrequests)
  // ------------------------------------------------------------------
  if (mode === 'full' || mode === 'd1_only' || mode === 'post_pull') {
    evaluatedRules.add(ATTENTION_RULES.LISTED_WITHOUT_EBAY_ID);

    const snapshotMetaByItem = new Map();
    for (const ss of (Array.isArray(syncSnapshots) ? syncSnapshots : [])) {
      if (!ss?.item_id || !ss?.ebay_snapshot_json) continue;
      try {
        const parsed = typeof ss.ebay_snapshot_json === 'string'
          ? JSON.parse(ss.ebay_snapshot_json)
          : ss.ebay_snapshot_json;
        if (parsed && typeof parsed === 'object' && parsed._meta && typeof parsed._meta === 'object') {
          snapshotMetaByItem.set(ss.item_id, parsed._meta);
        }
      } catch (_) {}
    }

    for (const it of listedItems) {
      if (it.bundle_parent_id) continue;
      const lid = String(it.ebay_listing_id || '').trim();
      const offerId = String(it.ebay_offer_id || '').trim();
      const invSku = String(it.ebay_inventory_sku || '').trim();
      const sku = String(it.sku || '').trim();
      const snapMeta = snapshotMetaByItem.get(it.id) || null;
      const partialDetached = Boolean(
        lid &&
        offerId &&
        (invSku || sku) &&
        snapMeta &&
        (snapMeta.managed_status === 'partial_detached' || snapMeta.listing_description_present === false || snapMeta.policies_present === false)
      );
      if (!lid || !offerId || (!invSku && !sku) || partialDetached) {
        const missing = [];
        if (!lid) missing.push('ebay_listing_id');
        if (!offerId) missing.push('ebay_offer_id');
        if (!invSku && !sku) missing.push('sku');
        if (partialDetached) {
          if (snapMeta.listing_description_present === false) missing.push('listing_description');
          if (snapMeta.policies_present === false) missing.push('listing_policies');
        }
        const onlyOfferMissing = Boolean(lid) && /^\d{8,15}$/.test(lid) && !offerId && Boolean(invSku || sku);
        const rawRec = lid ? (lookup?.byListingId?.get(lid) || null) : null;
        const browseVerified = Boolean(rawRec && (rawRec.fetchSource === 'browse_legacy_fallback' || rawRec.source === 'browse_legacy_fallback'));
        const missingLabels = missing.map(f => (
          f === 'ebay_listing_id' ? 'eBay Listing ID'
            : f === 'ebay_offer_id' ? 'eBay Offer ID'
              : f === 'sku' ? 'SKU'
                : f === 'listing_description' ? 'Sell API description'
                  : f === 'listing_policies' ? 'listing policies' : f
        ));
        const managedStatus = !lid ? 'unlinked' : (!offerId ? 'unmanaged' : 'partial_detached');
        pushFinding({
          rule: ATTENTION_RULES.LISTED_WITHOUT_EBAY_ID,
          severity: (onlyOfferMissing || partialDetached) ? 'info' : 'warning',
          fingerprint: `item:${ATTENTION_RULES.LISTED_WITHOUT_EBAY_ID}:${it.id}`,
          item_id: it.id,
          title: onlyOfferMissing
            ? `${it.sku || it.id}: Seller Hub listing #${lid} not yet migrated to Inventory API`
            : (partialDetached
              ? `${it.sku || it.id}: Active on eBay (#${lid}) - Sell Inventory offer needs adoption review (${missingLabels.join(', ')} omitted)`
              : `${it.sku || it.id}: Listed without ${missingLabels.join(', ')}`),
          evidence: {
            sku: it.sku || null,
            item_name: it.item_name || null,
            status: it.status,
            listing_status: it.listing_status || null,
            current_list_price: it.current_list_price != null ? Number(it.current_list_price) : 0,
            ebay_listing_id: lid || null,
            ebay_offer_id: offerId || null,
            ebay_inventory_sku: invSku || sku || null,
            image_url: getItemImageUrl(it),
            missing_fields: missing,
            managed_status: managedStatus,
            adoption_mode: onlyOfferMissing ? 'bulk_migrate_in_place' : (partialDetached ? 'hydrate_detached_offer' : 'manual_link'),
            no_action_migration_needed: Boolean(partialDetached),
            migrate_eligible: onlyOfferMissing,
            adopt_eligible: Boolean(lid && (onlyOfferMissing || partialDetached)),
            cta_label: 'Fix now',
            cta_modal: 'adopt_listing_preview',
            browse_verified: browseVerified,
            source: browseVerified ? 'browse_legacy_fallback' : (partialDetached ? 'snapshot_meta' : null),
            clears_when: onlyOfferMissing
              ? 'Use Fix now -> Adopt listing preview to link an eBay offer ID and inventory SKU in place.'
              : (partialDetached
                ? 'Open Fix now -> Adopt listing preview to inspect the already-linked offer and preserved fields, or dismiss this notice once reviewed.'
                : 'Link eBay listing ID, offer ID, and SKU, or update item status.')
          }
        });
      }
    }
  }

  // ------------------------------------------------------------------
  // 4b. WARNING ITEM-LEVEL RULES (full & d1_only)
  // ------------------------------------------------------------------
  if (mode === 'full' || mode === 'd1_only') {
    evaluatedRules.add(ATTENTION_RULES.PRICE_BELOW_FLOOR);
    evaluatedRules.add(ATTENTION_RULES.PRICE_ZERO_OR_MISSING);
    evaluatedRules.add(ATTENTION_RULES.CERT_UNVERIFIED_AGED);

    for (const it of listedItems) {
      const cert = String(it.cert_number || '').trim();
      const verified = Boolean(Number(it.cert_verified || 0));
      const daysListed = daysSince(it.date_listed || it.created_at, nowMs);
      const pv = photoVerifByItem.get(it.id) || null;
      if (isNonNumberedAuthenticator(it.authenticator) && pv?.visual_status === 'verified') {
        continue;
      }
      if (cert && !verified && daysListed > 14) {
        pushFinding({
          rule: ATTENTION_RULES.CERT_UNVERIFIED_AGED,
          severity: 'warning',
          fingerprint: `item:${ATTENTION_RULES.CERT_UNVERIFIED_AGED}:${it.id}`,
          item_id: it.id,
          title: `${it.sku || it.id}: Cert ${cert} unverified (${daysListed} days listed)`,
          evidence: {
            sku: it.sku || null,
            item_name: it.item_name || null,
            ebay_listing_id: it.ebay_listing_id || null,
            image_url: getItemImageUrl(it),
            authenticator: it.authenticator || null,
            cert_number: cert,
            cert_verified: false,
            days_listed: daysListed,
            threshold_days: 14,
            clears_when: 'Mark the certification as verified in Outpost after confirming the physical hologram with the authenticator.'
          }
        });
      }
    }

    for (const it of activeOrAvailable) {
      const price = it.current_list_price != null && it.current_list_price !== '' ? Number(it.current_list_price) : 0;
      const floor = resolveItemEffectiveFloor(it);
      if (!(Number.isFinite(price) && price > 0)) {
        pushFinding({
          rule: ATTENTION_RULES.PRICE_ZERO_OR_MISSING,
          severity: 'warning',
          fingerprint: `item:${ATTENTION_RULES.PRICE_ZERO_OR_MISSING}:${it.id}`,
          item_id: it.id,
          title: `${it.sku || it.id}: ${it.status} item has ${price === 0 ? '$0.00' : 'missing'} list price`,
          evidence: {
            sku: it.sku || null,
            item_name: it.item_name || null,
            status: it.status,
            ebay_listing_id: it.ebay_listing_id || null,
            image_url: getItemImageUrl(it),
            current_list_price: Number.isFinite(price) ? price : null,
            floor_price: floor,
            clears_when: 'Set a list price above $0.00.'
          }
        });
      } else if (floor != null && floor > 0 && price < floor) {
        const shortfall = Math.round((floor - price) * 100) / 100;
        pushFinding({
          rule: ATTENTION_RULES.PRICE_BELOW_FLOOR,
          severity: 'warning',
          fingerprint: `item:${ATTENTION_RULES.PRICE_BELOW_FLOOR}:${it.id}`,
          item_id: it.id,
          title: `${it.sku || it.id}: Listed at $${price.toFixed(2)}, below floor $${floor.toFixed(2)} (-$${shortfall.toFixed(2)})`,
          evidence: {
            sku: it.sku || null,
            item_name: it.item_name || null,
            status: it.status,
            ebay_listing_id: it.ebay_listing_id || null,
            image_url: getItemImageUrl(it),
            price,
            floor,
            shortfall,
            clears_when: 'Raise price to at least the floor or lower floor; dismissed items reopen on later price cut or floor raise.'
          }
        });
      }
    }

    // ------------------------------------------------------------------
    // 5. INFO RULES (grouped + mode-switching)
    // ------------------------------------------------------------------
    evaluatedRules.add(ATTENTION_RULES.MISSING_PACKAGE_WEIGHT_DIMS);
    evaluatedRules.add(ATTENTION_RULES.MISSING_STORAGE_LOCATION);
    evaluatedRules.add(ATTENTION_RULES.AGING_LISTED_180D);
    evaluatedRules.add(ATTENTION_RULES.AGING_LISTED_90D);
    evaluatedRules.add(ATTENTION_RULES.MISSING_CERT_ON_SIGNED);
    evaluatedRules.add(ATTENTION_RULES.MISSING_EBAY_TITLE);

    const missingPkgRows = [];
    const missingStorageRows = [];
    const aging180Rows = [];
    const aging90Rows = [];
    const missingCertRows = [];
    const missingEbayTitleRows = [];

    for (const it of listedItems) {
      const comp = getSharedCompleteness(it);
      const healthAlerts = getAttentionHealthAlerts(comp, {
        trackShippingPackage,
        trackStorageLocation,
        isBundleChild: Boolean(it.bundle_parent_id)
      });
      if (healthAlerts.missing_package_weight_dims) {
        missingPkgRows.push({
          item_id: it.id,
          sku: it.sku || null,
          item_name: it.item_name || null,
          ebay_listing_id: it.ebay_listing_id || null,
          image_url: getItemImageUrl(it),
          missing_weight: healthAlerts.missing_weight,
          missing_dimensions: healthAlerts.missing_dimensions
        });
      }
      if (healthAlerts.missing_storage_location) {
        missingStorageRows.push({
          item_id: it.id,
          sku: it.sku || null,
          item_name: it.item_name || null,
          ebay_listing_id: it.ebay_listing_id || null,
          image_url: getItemImageUrl(it)
        });
      }
      const daysListed = daysSince(it.date_listed || it.created_at, nowMs);
      const agingRow = {
        item_id: it.id,
        sku: it.sku || null,
        item_name: it.item_name || null,
        ebay_listing_id: it.ebay_listing_id || null,
        image_url: getItemImageUrl(it),
        days_listed: daysListed,
        price: it.current_list_price != null ? Number(it.current_list_price) : null,
        floor: resolveItemEffectiveFloor(it),
        views_30d: it.total_page_views_30d != null ? Number(it.total_page_views_30d) : null,
        impressions_30d: it.total_impressions_30d != null ? Number(it.total_impressions_30d) : null,
        reason: daysListed > 180
          ? 'Listed over 180 days without selling; review price or refresh listing.'
          : 'Listed 91 to 180 days without selling; review price for sell-through.',
        current_value: `${daysListed}d listed`,
        target_value: daysListed > 180 ? 'Reprice or relist (<=180d)' : 'Reprice or refresh (<=90d)'
      };
      if (daysListed > 180) {
        aging180Rows.push(agingRow);
      } else if (daysListed > 90) {
        aging90Rows.push(agingRow);
      }

      if (healthAlerts.missing_cert_on_signed) {
        missingCertRows.push({
          item_id: it.id,
          sku: it.sku || null,
          item_name: it.item_name || null,
          ebay_listing_id: it.ebay_listing_id || null,
          image_url: getItemImageUrl(it),
          authenticator: healthAlerts.authenticator
        });
      }

      if (healthAlerts.missing_ebay_title) {
        missingEbayTitleRows.push({
          item_id: it.id,
          sku: it.sku || null,
          item_name: it.item_name || null,
          ebay_listing_id: it.ebay_listing_id || null,
          image_url: getItemImageUrl(it)
        });
      }
    }

    if (missingPkgRows.length > 0) {
      pushFinding({
        rule: ATTENTION_RULES.MISSING_PACKAGE_WEIGHT_DIMS,
        severity: 'info',
        fingerprint: `group:${ATTENTION_RULES.MISSING_PACKAGE_WEIGHT_DIMS}`,
        item_id: null,
        title: `${missingPkgRows.length} Listed item(s) missing package weight or dimensions`,
        evidence: {
          grouped: true,
          count: missingPkgRows.length,
          bulk_edit_supported: true,
          items: missingPkgRows,
          clears_when: 'Add package weight and dimensions (length, width, height) to these listed items.'
        }
      });
    }

    if (missingStorageRows.length > 0) {
      pushFinding({
        rule: ATTENTION_RULES.MISSING_STORAGE_LOCATION,
        severity: 'info',
        fingerprint: `group:${ATTENTION_RULES.MISSING_STORAGE_LOCATION}`,
        item_id: null,
        title: `${missingStorageRows.length} Listed item(s) missing storage location`,
        evidence: {
          grouped: true,
          count: missingStorageRows.length,
          bulk_edit_supported: true,
          items: missingStorageRows,
          clears_when: 'Add a storage location to these listed items.'
        }
      });
    }

    if (aging180Rows.length > 0) {
      aging180Rows.sort((a, b) => b.days_listed - a.days_listed);
      pushFinding({
        rule: ATTENTION_RULES.AGING_LISTED_180D,
        severity: 'info',
        fingerprint: `group:${ATTENTION_RULES.AGING_LISTED_180D}`,
        item_id: null,
        title: `${aging180Rows.length} Listed item(s) aged over 180 days`,
        evidence: {
          grouped: true,
          threshold_days: 180,
          count: aging180Rows.length,
          items: aging180Rows,
          clears_when: 'Review pricing/relisting or sell items older than 180 days.'
        }
      });
    }

    if (aging90Rows.length > 0) {
      aging90Rows.sort((a, b) => b.days_listed - a.days_listed);
      pushFinding({
        rule: ATTENTION_RULES.AGING_LISTED_90D,
        severity: 'info',
        fingerprint: `group:${ATTENTION_RULES.AGING_LISTED_90D}`,
        item_id: null,
        title: `${aging90Rows.length} Listed item(s) aged 91 to 180 days`,
        evidence: {
          grouped: true,
          threshold_days: 90,
          count: aging90Rows.length,
          items: aging90Rows,
          clears_when: 'Review pricing/relisting or sell items aged 91 to 180 days.'
        }
      });
    }

    // Mode-switching rules (per-item when < 5, grouped when >= 5)
    if (missingCertRows.length >= GROUP_SWITCH_THRESHOLD) {
      pushFinding({
        rule: ATTENTION_RULES.MISSING_CERT_ON_SIGNED,
        severity: 'info',
        fingerprint: `group:${ATTENTION_RULES.MISSING_CERT_ON_SIGNED}`,
        item_id: null,
        title: `${missingCertRows.length} signed Listed item(s) missing cert number`,
        evidence: {
          grouped: true,
          mode: 'grouped',
          count: missingCertRows.length,
          items: missingCertRows,
          clears_when: 'Add a certification number to these signed items.'
        }
      });
    } else {
      for (const row of missingCertRows) {
        pushFinding({
          rule: ATTENTION_RULES.MISSING_CERT_ON_SIGNED,
          severity: 'info',
          fingerprint: `item:${ATTENTION_RULES.MISSING_CERT_ON_SIGNED}:${row.item_id}`,
          item_id: row.item_id,
          title: `${row.sku || row.item_id}: Missing cert number (${row.authenticator})`,
          evidence: {
            mode: 'per_item',
            ...row,
            clears_when: 'Add a certification number to this signed item.'
          }
        });
      }
    }

    if (missingEbayTitleRows.length >= GROUP_SWITCH_THRESHOLD) {
      pushFinding({
        rule: ATTENTION_RULES.MISSING_EBAY_TITLE,
        severity: 'info',
        fingerprint: `group:${ATTENTION_RULES.MISSING_EBAY_TITLE}`,
        item_id: null,
        title: `${missingEbayTitleRows.length} Listed item(s) missing eBay Title`,
        evidence: {
          grouped: true,
          mode: 'grouped',
          count: missingEbayTitleRows.length,
          items: missingEbayTitleRows,
          clears_when: 'Add an eBay Title to these listed items.'
        }
      });
    } else {
      for (const row of missingEbayTitleRows) {
        pushFinding({
          rule: ATTENTION_RULES.MISSING_EBAY_TITLE,
          severity: 'info',
          fingerprint: `item:${ATTENTION_RULES.MISSING_EBAY_TITLE}:${row.item_id}`,
          item_id: row.item_id,
          title: `${row.sku || row.item_id}: Missing eBay Title`,
          evidence: {
            mode: 'per_item',
            ...row,
            clears_when: 'Add an eBay Title to this item.'
          }
        });
      }
    }
  }

  // Empty Outpost description while eBay has one (canonical fetch in full mode, persisted snapshot in d1_only mode)
  const shouldCheckDescFull = mode === 'full' && hasCanonical;
  const shouldCheckDescD1Snapshot = mode === 'd1_only' && Array.isArray(syncSnapshots) && syncSnapshots.length > 0;
  if (shouldCheckDescFull || shouldCheckDescD1Snapshot) {
    evaluatedRules.add(ATTENTION_RULES.OUTPOST_DESCRIPTION_EMPTY_EBAY_PRESENT);
    const descSnapByItem = new Map();
    if (shouldCheckDescD1Snapshot) {
      for (const ss of syncSnapshots) {
        if (ss?.item_id && !descSnapByItem.has(ss.item_id)) {
          descSnapByItem.set(ss.item_id, safeJsonParse(ss.ebay_snapshot_json, null));
        }
      }
    }
    const descRows = [];
    for (const it of listedItems) {
      const attrs = parseAttributesObject(it.attributes).value || {};
      const outpostDesc = String(attrs.ebay_description || it.ebay_description || '').trim();
      if (outpostDesc) continue;
      let ebayDesc = '';
      if (shouldCheckDescFull) {
        const rawRec = getLiveRecordForItem(lookup, it);
        if (!rawRec || (!rawRec.liveInventory && !rawRec.liveOffer)) continue;
        const ebayState = buildEbayComparableState(rawRec.liveInventory, rawRec.liveOffer, rawRec.activeListing);
        ebayDesc = String(ebayState.description || '').trim();
      } else {
        const snap = descSnapByItem.get(it.id);
        ebayDesc = String(snap?.description || '').trim();
      }
      if (ebayDesc) {
        descRows.push({
          item_id: it.id,
          sku: it.sku || null,
          item_name: it.item_name || null,
          ebay_listing_id: it.ebay_listing_id || null,
          image_url: getItemImageUrl(it),
          ebay_description_length: ebayDesc.length
        });
      }
    }
    if (descRows.length >= GROUP_SWITCH_THRESHOLD) {
      pushFinding({
        rule: ATTENTION_RULES.OUTPOST_DESCRIPTION_EMPTY_EBAY_PRESENT,
        severity: 'info',
        fingerprint: `group:${ATTENTION_RULES.OUTPOST_DESCRIPTION_EMPTY_EBAY_PRESENT}`,
        item_id: null,
        title: `${descRows.length} Listed item(s) have empty Outpost description while eBay has one`,
        evidence: {
          grouped: true,
          mode: 'grouped',
          count: descRows.length,
          items: descRows,
          clears_when: 'Pull the description from eBay or add an eBay Description in Outpost.'
        }
      });
    } else {
      for (const row of descRows) {
        pushFinding({
          rule: ATTENTION_RULES.OUTPOST_DESCRIPTION_EMPTY_EBAY_PRESENT,
          severity: 'info',
          fingerprint: `item:${ATTENTION_RULES.OUTPOST_DESCRIPTION_EMPTY_EBAY_PRESENT}:${row.item_id}`,
          item_id: row.item_id,
          title: `${row.sku || row.item_id}: Outpost description empty while eBay has one`,
          evidence: {
            mode: 'per_item',
            ...row,
            clears_when: 'Pull the description from eBay or add an eBay Description in Outpost.'
          }
        });
      }
    }
  }

  // ------------------------------------------------------------------
  // 5. RECOMMENDATION #3 OPERATIONS RULES (D1-ONLY, ZERO EXTRA CALLS)
  // Guard: never evaluate/auto-resolve if ops tables are absent or refresh failed.
  // ------------------------------------------------------------------
  const shouldEvaluateOps = Boolean(opsTablesAvailable) && !opsRefreshError;
  if (shouldEvaluateOps) {
    const trackedOrders = new Set();
    for (const f of opsFulfillments) {
      if (f?.ebay_order_id && f?.tracking_number && String(f.tracking_number).trim() !== '') {
        trackedOrders.add(String(f.ebay_order_id));
      }
    }
    const salesById = new Map();
    const salesByEbayOrderId = new Map();
    for (const s of sales) {
      if (s?.id) salesById.set(s.id, s);
      const sOid = String(s?.ebay_order_id || '').trim();
      if (sOid && !salesByEbayOrderId.has(sOid)) salesByEbayOrderId.set(sOid, s);
    }
    const reconBySaleId = new Map();
    for (const r of opsRecons) {
      if (r?.sale_id) reconBySaleId.set(r.sale_id, r);
    }
    const openCaseStatusSet = new Set([
      'OPEN', 'IN_PROGRESS', 'WAITING_FOR_SELLER_RESPONSE', 'WAITING_FOR_RETURN_LABEL',
      'WAITING_FOR_RMA', 'ACTION_NEEDED', 'PENDING', 'RETURN_REQUESTED',
      'RETURN_WAITING_FOR_RMA', 'RETURN_ITEM_DELIVERED', 'ITEM_DELIVERED',
      'REPLACEMENT_REQUESTED', 'DISPUTE_OPEN', 'UNDER_REVIEW'
    ]);

    evaluatedRules.add(ATTENTION_RULES.ORDER_SHIP_BY_OVERDUE);
    evaluatedRules.add(ATTENTION_RULES.ORDER_SHIP_BY_SOON);
    evaluatedRules.add(ATTENTION_RULES.ORDER_SHIPPED_MISSING_TRACKING);
    evaluatedRules.add(ATTENTION_RULES.UNMATCHED_EBAY_ORDER);
    const refundFlaggedOrders = new Set();

    for (const o of opsOrders) {
      const oid = String(o?.ebay_order_id || '').trim();
      if (!oid) continue;
      const pStatus = String(o.order_payment_status || '').toUpperCase();
      const fStatus = String(o.order_fulfillment_status || '').toUpperCase();
      const cState = String(o.cancel_state || '').toUpperCase();
      const isPaid = pStatus === 'PAID' || pStatus === 'PARTIALLY_REFUNDED';
      const isCanceled = cState === 'CANCELED';

      if (isPaid && !isCanceled && (fStatus === 'NOT_STARTED' || fStatus === 'IN_PROGRESS')) {
        const dueDate = o.ship_by_date ? parseUtcDate(o.ship_by_date) : null;
        if (dueDate) {
          const linkedOrderItem = o.item_id ? itemsById.get(o.item_id) || null : null;
          const orderListingId = o.ebay_listing_id || linkedOrderItem?.ebay_listing_id || null;
          const orderImageUrl = linkedOrderItem ? getItemImageUrl(linkedOrderItem) : null;
          const diffMs = dueDate.getTime() - nowMs;
          if (diffMs < 0) {
            pushFinding({
              rule: ATTENTION_RULES.ORDER_SHIP_BY_OVERDUE,
              severity: 'critical',
              fingerprint: `order:${ATTENTION_RULES.ORDER_SHIP_BY_OVERDUE}:${oid}`,
              item_id: o.item_id || null,
              title: `Order ${oid} ship-by deadline overdue`,
              evidence: {
                ebay_order_id: oid,
                ebay_listing_id: orderListingId,
                image_url: orderImageUrl,
                sku: o.sku || linkedOrderItem?.sku || null,
                ship_by_date: toIsoUtc(o.ship_by_date),
                hours_overdue: Math.round(Math.abs(diffMs) / 3600000 * 10) / 10,
                tab: 'shipping',
                clears_when: 'Order transitions to FULFILLED or CANCELED on eBay.'
              }
            });
          } else if (diffMs <= 24 * 3600000) {
            pushFinding({
              rule: ATTENTION_RULES.ORDER_SHIP_BY_SOON,
              severity: 'warning',
              fingerprint: `order:${ATTENTION_RULES.ORDER_SHIP_BY_SOON}:${oid}`,
              item_id: o.item_id || null,
              title: `Order ${oid} ship-by deadline within 24h`,
              evidence: {
                ebay_order_id: oid,
                ebay_listing_id: orderListingId,
                image_url: orderImageUrl,
                sku: o.sku || linkedOrderItem?.sku || null,
                ship_by_date: toIsoUtc(o.ship_by_date),
                hours_remaining: Math.round((diffMs / 3600000) * 10) / 10,
                tab: 'shipping',
                clears_when: 'Order transitions to FULFILLED or CANCELED on eBay.'
              }
            });
          }
        }
      }

      if (fStatus === 'FULFILLED' && !trackedOrders.has(oid)) {
        const refDate = o.ship_by_date || o.order_created_at;
        const refAgeDays = refDate ? daysSince(refDate, nowMs) : 0;
        if (refAgeDays <= 30) {
          const linkedOrderItem = o.item_id ? itemsById.get(o.item_id) || null : null;
          pushFinding({
            rule: ATTENTION_RULES.ORDER_SHIPPED_MISSING_TRACKING,
            severity: 'warning',
            fingerprint: `order:${ATTENTION_RULES.ORDER_SHIPPED_MISSING_TRACKING}:${oid}`,
            item_id: o.item_id || null,
            title: `Shipped order ${oid} missing tracking number`,
            evidence: {
              ebay_order_id: oid,
              ebay_listing_id: o.ebay_listing_id || linkedOrderItem?.ebay_listing_id || null,
              image_url: linkedOrderItem ? getItemImageUrl(linkedOrderItem) : null,
              sku: o.sku || linkedOrderItem?.sku || null,
              order_fulfillment_status: fStatus,
              tab: 'shipping',
              clears_when: 'Tracking number is added and pulled into Outpost.'
            }
          });
        }
      }

      if (isPaid && !isCanceled && !o.sale_id && !salesByEbayOrderId.has(oid)) {
        const ageDays = o.order_created_at ? daysSince(o.order_created_at, nowMs) : 0;
        if (ageDays <= 90) {
          const linkedItem = o.item_id ? itemsById.get(o.item_id) || null : null;
          const grossAmt = Number(o.gross_item_amount || 0);
          const buyerShipAmt = Number(o.buyer_shipping_amount || 0);
          const orderTitle = shortItemName(o.title_snapshot || linkedItem?.item_name || '', 56);
          const orderCreatedIso = o.order_created_at ? toIsoUtc(o.order_created_at) : null;
          pushFinding({
            rule: ATTENTION_RULES.UNMATCHED_EBAY_ORDER,
            severity: 'warning',
            fingerprint: `order:${ATTENTION_RULES.UNMATCHED_EBAY_ORDER}:${oid}`,
            item_id: o.item_id || null,
            title: orderTitle
              ? `${orderTitle}: Paid eBay order ${oid} ($${grossAmt.toFixed(2)}) has no linked Outpost sale`
              : `Paid eBay order ${oid} ($${grossAmt.toFixed(2)}) has no linked Outpost sale`,
            evidence: {
              summary: 'eBay shows this order was paid, but no matching sale is recorded in your Outpost Sales Log yet.',
              title_snapshot: o.title_snapshot || linkedItem?.item_name || null,
              sku: o.sku || linkedItem?.sku || null,
              item_name: linkedItem?.item_name || null,
              gross_item_amount: grossAmt,
              ...(buyerShipAmt > 0 ? { buyer_shipping_amount: buyerShipAmt } : {}),
              buyer_handle: o.buyer_handle || null,
              order_created_at: orderCreatedIso,
              ebay_listing_id: o.ebay_listing_id || linkedItem?.ebay_listing_id || null,
              ebay_order_id: oid,
              image_url: linkedItem ? getItemImageUrl(linkedItem) : null,
              tab: 'shipping',
              clears_when: 'Clears automatically once this order is linked to a sale in your Sales Log.'
            }
          });
        }
      }

      if (Number(o.refund_total_amount || 0) > 0 && o.sale_id && salesById.has(o.sale_id)) {
        const hasReconciledCase = opsCases.some(c => c.ebay_order_id === oid && Boolean(c.local_reconciled_at));
        if (!hasReconciledCase && !refundFlaggedOrders.has(oid)) {
          refundFlaggedOrders.add(oid);
          const linkedOrderItem = o.item_id ? itemsById.get(o.item_id) || null : null;
          pushFinding({
            rule: ATTENTION_RULES.REFUND_NOT_REFLECTED_IN_OUTPOST,
            severity: 'warning',
            fingerprint: `case:${ATTENTION_RULES.REFUND_NOT_REFLECTED_IN_OUTPOST}:${oid}`,
            item_id: o.item_id || null,
            title: `Order ${oid} refunded ($${Number(o.refund_total_amount).toFixed(2)}) but sale still active`,
            evidence: {
              ebay_order_id: oid,
              ebay_listing_id: o.ebay_listing_id || linkedOrderItem?.ebay_listing_id || null,
              image_url: linkedOrderItem ? getItemImageUrl(linkedOrderItem) : null,
              sale_id: o.sale_id,
              refund_amount: Number(o.refund_total_amount || 0),
              tab: 'returns',
              clears_when: 'Preview and apply local return settlement in Sales Log > Returns & Cancels.'
            }
          });
        }
      }
    }

    evaluatedRules.add(ATTENTION_RULES.OPEN_RETURN_OR_CANCEL_ACTION);
    evaluatedRules.add(ATTENTION_RULES.BUYER_REQUEST_DEADLINE_OVERDUE);
    evaluatedRules.add(ATTENTION_RULES.BUYER_REQUEST_DEADLINE_SOON);
    evaluatedRules.add(ATTENTION_RULES.REFUND_NOT_REFLECTED_IN_OUTPOST);
    for (const c of opsCases) {
      const cStatus = String(c.case_status || '').toUpperCase();
      if (Number(c.requires_action) === 1 && openCaseStatusSet.has(cStatus)) {
        const linkedItem = c.item_id ? itemsById.get(c.item_id) || null : null;
        const prefix = formatItemTitlePrefix(linkedItem?.sku, linkedItem?.item_name, 44);
        const dueIso = c.response_due_at ? toIsoUtc(c.response_due_at) : null;
        const dueDate = dueIso ? parseUtcDate(dueIso) : null;
        pushFinding({
          rule: ATTENTION_RULES.OPEN_RETURN_OR_CANCEL_ACTION,
          severity: 'critical',
          fingerprint: `case:${ATTENTION_RULES.OPEN_RETURN_OR_CANCEL_ACTION}:${c.case_source}:${c.external_case_id}`,
          item_id: c.item_id || null,
          title: `${prefix}Action needed: ${c.case_type} on order ${c.ebay_order_id || c.external_case_id}`,
          evidence: {
            sku: linkedItem?.sku || null,
            item_name: linkedItem?.item_name || null,
            claim_amount: Number(c.claim_amount || 0),
            case_type: c.case_type,
            case_status: cStatus,
            response_due_at: dueIso,
            ebay_order_id: c.ebay_order_id || null,
            ebay_listing_id: linkedItem?.ebay_listing_id || null,
            case_source: c.case_source,
            case_id: c.id,
            image_url: linkedItem ? getItemImageUrl(linkedItem) : null,
            tab: 'returns',
            clears_when: 'Resolve the request in Sales Log > Returns & Cancels or Seller Hub, or mark reconciled locally.'
          }
        });

        if (dueDate) {
          const diffMs = dueDate.getTime() - nowMs;
          const hoursRemaining = Math.round((diffMs / 3600000) * 10) / 10;
          if (diffMs < 0) {
            pushFinding({
              rule: ATTENTION_RULES.BUYER_REQUEST_DEADLINE_OVERDUE,
              severity: 'critical',
              fingerprint: `case:${ATTENTION_RULES.BUYER_REQUEST_DEADLINE_OVERDUE}:${c.case_source}:${c.external_case_id}`,
              item_id: c.item_id || null,
              title: `${prefix}Response overdue on order ${c.ebay_order_id || c.external_case_id}`,
              evidence: {
                sku: linkedItem?.sku || null,
                item_name: linkedItem?.item_name || null,
                claim_amount: Number(c.claim_amount || 0),
                case_type: c.case_type,
                response_due_at: dueIso,
                hours_remaining: hoursRemaining,
                ebay_order_id: c.ebay_order_id || null,
                case_id: c.id,
                tab: 'returns',
                clears_when: 'Respond in Sales Log > Returns & Cancels or Seller Hub, or mark reconciled locally.'
              }
            });
          } else if (diffMs <= 24 * 3600 * 1000) {
            pushFinding({
              rule: ATTENTION_RULES.BUYER_REQUEST_DEADLINE_SOON,
              severity: 'warning',
              fingerprint: `case:${ATTENTION_RULES.BUYER_REQUEST_DEADLINE_SOON}:${c.case_source}:${c.external_case_id}`,
              item_id: c.item_id || null,
              title: `${prefix}Response due within 24h on order ${c.ebay_order_id || c.external_case_id}`,
              evidence: {
                sku: linkedItem?.sku || null,
                item_name: linkedItem?.item_name || null,
                claim_amount: Number(c.claim_amount || 0),
                case_type: c.case_type,
                response_due_at: dueIso,
                hours_remaining: hoursRemaining,
                ebay_order_id: c.ebay_order_id || null,
                case_id: c.id,
                tab: 'returns',
                clears_when: 'Respond in Sales Log > Returns & Cancels or Seller Hub, or mark reconciled locally.'
              }
            });
          }
        }
      }

      const oid = c.ebay_order_id || c.external_case_id;
      if (
        (c.case_type === 'refund' || c.case_type === 'cancellation') &&
        c.sale_id &&
        salesById.has(c.sale_id) &&
        !c.local_reconciled_at &&
        oid &&
        !refundFlaggedOrders.has(oid)
      ) {
        refundFlaggedOrders.add(oid);
        const linkedCaseItem = c.item_id ? itemsById.get(c.item_id) || null : null;
        pushFinding({
          rule: ATTENTION_RULES.REFUND_NOT_REFLECTED_IN_OUTPOST,
          severity: 'warning',
          fingerprint: `case:${ATTENTION_RULES.REFUND_NOT_REFLECTED_IN_OUTPOST}:${oid}`,
          item_id: c.item_id || null,
          title: `${c.case_type === 'cancellation' ? 'Cancellation' : 'Refund'} on order ${oid} not reflected locally`,
          evidence: {
            case_id: c.id,
            ebay_order_id: oid,
            ebay_listing_id: linkedCaseItem?.ebay_listing_id || null,
            image_url: linkedCaseItem ? getItemImageUrl(linkedCaseItem) : null,
            sale_id: c.sale_id,
            refund_amount: Number(c.refund_amount || 0),
            tab: 'returns',
            clears_when: 'Preview and apply local return settlement in Sales Log > Returns & Cancels.'
          }
        });
      }
    }

    evaluatedRules.add(ATTENTION_RULES.OFFER_EXPIRING_SOON);
    for (const ofr of opsOffers) {
      if (String(ofr.status || '').toLowerCase() !== 'open') continue;
      if (String(ofr.direction || 'incoming').toLowerCase() === 'outbound') continue;
      if (!ofr.expires_at) continue;
      const expDate = parseUtcDate(ofr.expires_at);
      if (!expDate) continue;
      const diffMs = expDate.getTime() - nowMs;
      if (diffMs <= 12 * 3600000) {
        const linkedOfferItem = ofr.item_id ? itemsById.get(ofr.item_id) || null : null;
        pushFinding({
          rule: ATTENTION_RULES.OFFER_EXPIRING_SOON,
          severity: 'warning',
          fingerprint: `offer:${ATTENTION_RULES.OFFER_EXPIRING_SOON}:${ofr.id}`,
          item_id: ofr.item_id || null,
          title: `Buyer offer ($${Number(ofr.offer_price || 0).toFixed(2)}) ${diffMs < 0 ? 'past expiration' : 'expiring within 12h'}`,
          evidence: {
            offer_id: ofr.id,
            ebay_listing_id: ofr.ebay_listing_id || linkedOfferItem?.ebay_listing_id || null,
            image_url: linkedOfferItem ? getItemImageUrl(linkedOfferItem) : null,
            buyer_handle: ofr.buyer_handle || null,
            offer_price: Number(ofr.offer_price || 0),
            expires_at: toIsoUtc(ofr.expires_at),
            tab: 'offers',
            clears_when: 'Update the offer status once handled in eBay Seller Hub.'
          }
        });
      }
    }

    evaluatedRules.add(ATTENTION_RULES.SALE_FEE_DISCREPANCY);
    for (const s of sales) {
      if (!String(s.platform || '').toLowerCase().includes('ebay')) continue;
      const linkedItem = s.item_id ? itemsById.get(s.item_id) || null : null;
      const itemSku = linkedItem?.sku || null;
      const itemName = linkedItem?.item_name || s.item_name || null;
      const prefix = formatItemTitlePrefix(itemSku, itemName, 44);
      const grossSalePrice = s.gross_sale_price != null ? Number(s.gross_sale_price) : null;
      const rec = reconBySaleId.get(s.id) || null;
      const disc = classifySaleFeeDiscrepancy(s, rec, {
        nowMs,
        noLabelSaleIds: saleAuditCtx?.noLabelSaleIds,
        manualLabelSaleIds: saleAuditCtx?.manualLabelSaleIds,
        autoCheckReasons: saleAuditCtx?.autoCheckReasons
      });
      if (!disc) continue;

      const autoExplain = formatAutoCheckExplanation(disc.auto_check_reason);
      const sharedSaleEvidence = {
        sku: itemSku,
        item_name: itemName,
        gross_sale_price: grossSalePrice,
        sale_date: s.sale_date || null,
        platform: s.platform || null,
        buyer_handle: s.buyer_handle || null,
        ebay_listing_id: linkedItem?.ebay_listing_id || null,
        ebay_order_id: s.ebay_order_id || null,
        sale_id: s.id,
        image_url: linkedItem ? getItemImageUrl(linkedItem) : null,
        issue_type: disc.issue_type,
        auto_check_reason: disc.auto_check_reason || null,
        summary: autoExplain,
        tab: 'fees'
      };

      const safeDateLabel = s.sale_date || 'date unknown';
      if (disc.issue_type === 'fee_drift') {
        const diffParts = [];
        if (disc.feeDiff >= 1.00) diffParts.push(`fees off by $${disc.feeDiff.toFixed(2)}`);
        if (disc.shipDiff >= 0.50) diffParts.push(`label off by $${disc.shipDiff.toFixed(2)}`);
        pushFinding({
          rule: ATTENTION_RULES.SALE_FEE_DISCREPANCY,
          severity: 'warning',
          fingerprint: `sale:${ATTENTION_RULES.SALE_FEE_DISCREPANCY}:${s.id}`,
          item_id: s.item_id || null,
          title: `${prefix}Sale fee or label difference on ${safeDateLabel}: ${diffParts.join(', ')}`,
          evidence: {
            ...sharedSaleEvidence,
            recorded_platform_fees: disc.platAmt,
            ebay_final_value_fee: disc.fvfPlusReg,
            recorded_shipping_cost: disc.shipRec,
            ebay_shipping_label_cost: disc.shipLabel,
            clears_when: 'Click Fix now or preview and apply in Sales Log > Fees & Payouts.'
          }
        });
      } else if (disc.issue_type === 'missing_shipping_label') {
        pushFinding({
          rule: ATTENTION_RULES.SALE_FEE_DISCREPANCY,
          severity: 'warning',
          fingerprint: `sale:${ATTENTION_RULES.SALE_FEE_DISCREPANCY}:${s.id}`,
          item_id: s.item_id || null,
          title: `${prefix}eBay sale from ${safeDateLabel} is still missing shipping label cost (7+ days)`,
          evidence: {
            ...sharedSaleEvidence,
            recorded_shipping_cost: disc.shipRec,
            ebay_shipping_label_cost: disc.shipLabel,
            clears_when: 'Click Fix now to pull eBay amounts, enter the label cost, or confirm no label was bought.'
          }
        });
      } else if (disc.issue_type === 'missing_finances_data') {
        pushFinding({
          rule: ATTENTION_RULES.SALE_FEE_DISCREPANCY,
          severity: 'warning',
          fingerprint: `sale:${ATTENTION_RULES.SALE_FEE_DISCREPANCY}:${s.id}`,
          item_id: s.item_id || null,
          title: `${prefix}eBay sale from ${safeDateLabel} is still missing final fee data (7+ days)`,
          evidence: {
            ...sharedSaleEvidence,
            clears_when: 'Link eBay order ID and click Fix now to pull eBay Finances fee data.'
          }
        });
      }
    }
  }

  // ------------------------------------------------------------------
  // 7. RECOMMENDATION #4: PRICING COMPS & LISTING COMPLETENESS (D1-only, 0 subrequests)
  // ------------------------------------------------------------------
  if (mode === 'full' || mode === 'd1_only') {
    const syncSnapByItem = new Map();
    for (const ss of syncSnapshots) {
      if (ss?.item_id && !syncSnapByItem.has(ss.item_id)) {
        syncSnapByItem.set(ss.item_id, safeJsonParse(ss.ebay_snapshot_json, null));
      }
    }

    // 7a. listing_specifics_incomplete (always grouped, non-overlapping with Rec #2, reusing shared health evaluation)
    evaluatedRules.add(ATTENTION_RULES.LISTING_SPECIFICS_INCOMPLETE);
    evaluatedRules.add(ATTENTION_RULES.LISTED_PHOTOS_UNDER_4);
    const specificsRows = [];
    const under4PhotoRows = [];
    for (const it of listedItems) {
      if (it.bundle_parent_id) continue;
      const comp = getSharedCompleteness(it);
      if (isListedPhotoUnder4(it, comp)) {
        const photoCount = Number(comp.photo_count || 0);
        under4PhotoRows.push({
          item_id: it.id,
          sku: it.sku || null,
          item_name: it.item_name || null,
          ebay_listing_id: it.ebay_listing_id || null,
          image_url: getItemImageUrl(it),
          photo_count: photoCount,
          target_photo_count: 4,
          photo_source: comp.photo_source || 'none',
          score: comp.score,
          grade: comp.grade,
          reason: photoCount === 0
            ? 'No photos attached to this active listing.'
            : `Only ${photoCount} photo(s) attached (4+ recommended for buyer trust and search rank).`,
          current_value: `${photoCount} photo(s)`,
          target_value: '4+ photos'
        });
      }
      const details = getNonOverlappingSpecificsDetails(comp);
      if (details.missing_codes.length > 0) {
        specificsRows.push({
          item_id: it.id,
          sku: it.sku || null,
          item_name: it.item_name || null,
          ebay_listing_id: it.ebay_listing_id || null,
          image_url: getItemImageUrl(it),
          score: comp.score,
          grade: comp.grade,
          photo_count: comp.photo_count,
          photo_source: comp.photo_source,
          has_category_id: details.has_category_id,
          filled_aspects: details.filled_aspects,
          required_aspects_total: details.required_aspects_total,
          required_aspects_known: details.required_aspects_known,
          missing_codes: details.missing_codes,
          missing_fields: details.missing_fields,
          missing_required_aspects: details.missing_required_aspects,
          missing_condition_descriptors: details.missing_condition_descriptors,
          missing_details: details.missing_messages,
          reason: details.missing_messages[0] || `Incomplete listing specifics (${details.missing_fields.join(', ')}).`,
          current_value: `${comp.score}/100 (${details.missing_fields.length} gap${details.missing_fields.length === 1 ? '' : 's'})`,
          target_value: 'Complete specifics'
        });
      }
    }
    if (under4PhotoRows.length >= GROUP_SWITCH_THRESHOLD) {
      under4PhotoRows.sort((a, b) => a.photo_count - b.photo_count);
      pushFinding({
        rule: ATTENTION_RULES.LISTED_PHOTOS_UNDER_4,
        severity: 'info',
        fingerprint: `group:${ATTENTION_RULES.LISTED_PHOTOS_UNDER_4}`,
        item_id: null,
        title: `${under4PhotoRows.length} Listed item(s) have fewer than 4 photos`,
        evidence: {
          grouped: true,
          mode: 'grouped',
          count: under4PhotoRows.length,
          reason: 'Active listed items with fewer than 4 photos convert worse and miss search quality standards.',
          current_value: `${under4PhotoRows.length} item(s) < 4 photos`,
          target_value: '4+ photos each',
          items: under4PhotoRows,
          clears_when: 'Upload at least 4 photos per listed item.'
        }
      });
    } else {
      for (const row of under4PhotoRows) {
        pushFinding({
          rule: ATTENTION_RULES.LISTED_PHOTOS_UNDER_4,
          severity: 'info',
          fingerprint: `item:${ATTENTION_RULES.LISTED_PHOTOS_UNDER_4}:${row.item_id}`,
          item_id: row.item_id,
          title: `${row.sku || row.item_id}: Only ${row.photo_count} photo(s) (target 4+)`,
          evidence: {
            mode: 'per_item',
            ...row,
            clears_when: 'Upload at least 4 photos to this listed item.'
          }
        });
      }
    }
    if (specificsRows.length > 0) {
      specificsRows.sort((a, b) => a.score - b.score);
      pushFinding({
        rule: ATTENTION_RULES.LISTING_SPECIFICS_INCOMPLETE,
        severity: 'info',
        fingerprint: `group:${ATTENTION_RULES.LISTING_SPECIFICS_INCOMPLETE}`,
        item_id: null,
        title: `${specificsRows.length} Listed item(s) have incomplete listing specifics`,
        evidence: {
          grouped: true,
          count: specificsRows.length,
          items: specificsRows,
          clears_when: 'Add category, required item specifics, condition descriptors, multi-photo gallery (>=4), or expand short descriptions.'
        }
      });
    }

    // 7b. Pricing comp rules (only when Migration 0026 table exists)
    if (compsTablesAvailable) {
      const latestCompByItem = new Map();
      for (const snap of compSnapshots) {
        if (!snap?.item_id) continue;
        if (snap.status !== 'success' && snap.status !== 'empty') continue;
        const prev = latestCompByItem.get(snap.item_id);
        if (!prev || String(snap.fetched_at || '') > String(prev.fetched_at || '')) {
          latestCompByItem.set(snap.item_id, snap);
        }
      }
      const soldByItem = new Map();
      for (const mc of marketComps) {
        if (mc?.item_id && mc.source === 'ebay_sold' && Number(mc.is_valid) === 1) {
          if (!soldByItem.has(mc.item_id)) soldByItem.set(mc.item_id, []);
          soldByItem.get(mc.item_id).push(mc);
        }
      }

      evaluatedRules.add(ATTENTION_RULES.PRICE_ABOVE_MARKET);
      evaluatedRules.add(ATTENTION_RULES.PRICE_BELOW_MARKET);
      evaluatedRules.add(ATTENTION_RULES.COMP_SNAPSHOT_STALE);

      const aboveRows = [];
      const belowRows = [];
      const staleRows = [];

      for (const it of listedItems) {
        if (it.bundle_parent_id) continue;
        const price = Number(it.current_list_price || 0);
        const snap = latestCompByItem.get(it.id) || null;
        const sold = soldByItem.get(it.id) || [];
        const g = evaluatePricingGuidance({ item: it, activeSnapshot: snap, soldComps: sold, nowMs });

        const snapAgeDays = snap?.fetched_at ? daysSince(snap.fetched_at, nowMs) : Infinity;
        if (price >= COMP_STALE_RULE_MIN_PRICE && (!snap || snapAgeDays > COMP_STALE_DAYS)) {
          staleRows.push({
            item_id: it.id,
            sku: it.sku || null,
            item_name: it.item_name || null,
            ebay_listing_id: it.ebay_listing_id || null,
            image_url: getItemImageUrl(it),
            current_list_price: price,
            last_fetched_at: snap?.fetched_at || null,
            days_stale: Number.isFinite(snapAgeDays) ? snapAgeDays : null,
            reason: snap ? `Pricing comps are ${snapAgeDays} days old (>30d limit).` : 'No pricing comp snapshot recorded yet for this $25+ item.',
            current_value: Number.isFinite(snapAgeDays) ? `${snapAgeDays}d old` : 'No snapshot',
            target_value: 'Fresh comps (<=30d)'
          });
        }

        const freshEnough = Boolean(snap && snap.status === 'success' && snapAgeDays <= COMP_STALE_DAYS);
        const confidentEnough = g.confidence === 'high' || g.confidence === 'medium';
        if (!freshEnough || !confidentEnough) continue;

        const baseEvidence = {
          item_id: it.id,
          sku: it.sku || null,
          item_name: it.item_name || null,
          ebay_listing_id: it.ebay_listing_id || null,
          image_url: getItemImageUrl(it),
          price: g.item_price,
          buyer_total_price: g.buyer_total_price ?? g.item_landed,
          item_landed: g.item_landed,
          landed_cost: g.landed_cost,
          benchmark: g.benchmark,
          benchmark_source: g.benchmark_source,
          benchmark_label: g.benchmark_label,
          valid_count: g.valid_count,
          confidence: g.confidence,
          delta_pct: g.delta_pct,
          delta_dollars: g.delta_dollars,
          floor: g.floor_price,
          suggested_price: g.suggested_price,
          floor_limited: g.floor_limited,
          net_profit_now: g.net_profit_now,
          net_profit_at_suggested: g.net_profit_at_suggested,
          snapshot_id: g.snapshot_id,
          fetched_at: g.fetched_at,
          reprice_locked: g.reprice_locked,
          reason: g.position === 'above_market'
            ? `Priced +${g.delta_pct}% above recent market comps.`
            : (g.position === 'below_market' ? `Priced ${g.delta_pct}% below recent market comps.` : 'Review price against market comps.'),
          current_value: `$${Number(g.item_price || 0).toFixed(2)}`,
          target_value: `$${Number(g.suggested_price || g.benchmark || 0).toFixed(2)}`,
          deep_link: {
            type: 'review_price_change',
            item_id: it.id,
            suggested_price: g.suggested_price
          },
          clears_when: 'Price returns within market band, item leaves Listed, or comp snapshot ages past 30 days.'
        };

        if (g.position === 'above_market') {
          aboveRows.push(baseEvidence);
        } else if (g.position === 'below_market') {
          belowRows.push(baseEvidence);
        }
      }

      if (aboveRows.length >= GROUP_SWITCH_THRESHOLD) {
        pushFinding({
          rule: ATTENTION_RULES.PRICE_ABOVE_MARKET,
          severity: 'info',
          fingerprint: `group:${ATTENTION_RULES.PRICE_ABOVE_MARKET}`,
          item_id: null,
          title: `${aboveRows.length} Listed item(s) priced above market comps (>+25%)`,
          evidence: {
            grouped: true,
            mode: 'grouped',
            count: aboveRows.length,
            items: aboveRows,
            clears_when: 'Adjust price or refresh comps.'
          }
        });
      } else {
        for (const row of aboveRows) {
          pushFinding({
            rule: ATTENTION_RULES.PRICE_ABOVE_MARKET,
            severity: 'info',
            fingerprint: `item:${ATTENTION_RULES.PRICE_ABOVE_MARKET}:${row.item_id}`,
            item_id: row.item_id,
            title: `${row.sku || row.item_id}: Priced at $${Number(row.price || 0).toFixed(2)} vs $${Number(row.benchmark || 0).toFixed(2)} market (+${row.delta_pct}%)`,
            evidence: { mode: 'per_item', ...row }
          });
        }
      }

      if (belowRows.length >= GROUP_SWITCH_THRESHOLD) {
        pushFinding({
          rule: ATTENTION_RULES.PRICE_BELOW_MARKET,
          severity: 'info',
          fingerprint: `group:${ATTENTION_RULES.PRICE_BELOW_MARKET}`,
          item_id: null,
          title: `${belowRows.length} Listed item(s) priced below market comps (<-20%)`,
          evidence: {
            grouped: true,
            mode: 'grouped',
            count: belowRows.length,
            items: belowRows,
            clears_when: 'Adjust price or refresh comps.'
          }
        });
      } else {
        for (const row of belowRows) {
          pushFinding({
            rule: ATTENTION_RULES.PRICE_BELOW_MARKET,
            severity: 'info',
            fingerprint: `item:${ATTENTION_RULES.PRICE_BELOW_MARKET}:${row.item_id}`,
            item_id: row.item_id,
            title: `${row.sku || row.item_id}: Priced at $${Number(row.price || 0).toFixed(2)} vs $${Number(row.benchmark || 0).toFixed(2)} market (${row.delta_pct}%)`,
            evidence: { mode: 'per_item', ...row }
          });
        }
      }

      if (staleRows.length > 0) {
        staleRows.sort((a, b) => (b.current_list_price || 0) - (a.current_list_price || 0));
        pushFinding({
          rule: ATTENTION_RULES.COMP_SNAPSHOT_STALE,
          severity: 'info',
          fingerprint: `group:${ATTENTION_RULES.COMP_SNAPSHOT_STALE}`,
          item_id: null,
          title: `${staleRows.length} Listed item(s) ($25+) missing or stale pricing comps (>30d)`,
          evidence: {
            grouped: true,
            count: staleRows.length,
            items: staleRows,
            clears_when: 'Refresh market comps (max 10 per batch).'
          }
        });
      }
    }

    // ------------------------------------------------------------------
    // 8. RECOMMENDATION #5 PHOTO VERIFICATION RULES (D1-ONLY, +0 SUBREQS)
    // ------------------------------------------------------------------
    // 8a. Duplicate primary photo identity across non-Sold, non-bundle items (D2)
    evaluatedRules.add(ATTENTION_RULES.PHOTO_DUPLICATE_ACROSS_ITEMS);
    const dupPhotoGroups = findDuplicatePrimaryPhotos(items);
    for (const grp of dupPhotoGroups) {
      pushFinding({
        rule: ATTENTION_RULES.PHOTO_DUPLICATE_ACROSS_ITEMS,
        severity: 'warning',
        fingerprint: `dup:photo:${grp.identity}`,
        item_id: grp.items[0]?.item_id || null,
        title: `Duplicate primary photo shared across ${grp.items.length} active items`,
        evidence: {
          photo_identity: grp.identity,
          count: grp.items.length,
          items: grp.items.map(m => ({
            ...m,
            image_url: m.primary_url || (m.item_id ? getItemImageUrl(itemsById.get(m.item_id)) : null)
          })),
          clears_when: 'Ensure fewer than 2 active non-bundle items share this primary photo.'
        }
      });
    }

    // 8b. Table-backed photo verification rules (gracefully skip when Migration 0027 absent)
    if (photoVerifTableAvailable) {
      const verifByItem = photoVerifByItem;

      const baselineByItem = new Map();
      for (const ss of syncSnapshots) {
        if (ss?.item_id && ss?.ebay_snapshot_json) baselineByItem.set(ss.item_id, ss.ebay_snapshot_json);
      }

      evaluatedRules.add(ATTENTION_RULES.PHOTO_URL_BROKEN);
      evaluatedRules.add(ATTENTION_RULES.PHOTO_EBAY_PARITY_DRIFT);
      evaluatedRules.add(ATTENTION_RULES.PHOTO_HOLOGRAM_MISMATCH);

      const brokenRows = [];
      const parityDriftRows = [];

      for (const it of items) {
        if (!it || it.status === 'Sold') continue;
        const vr = verifByItem.get(it.id);
        if (!vr) continue;

        if ((it.status === 'Listed' || it.status === 'Available') && Number(vr.broken_url_count || 0) > 0) {
          brokenRows.push({
            item_id: it.id,
            sku: it.sku || null,
            item_name: it.item_name || null,
            ebay_listing_id: it.ebay_listing_id || null,
            image_url: getItemImageUrl(it),
            status: it.status,
            health_status: vr.health_status,
            broken_url_count: Number(vr.broken_url_count || 0),
            total_urls_checked: Number(vr.total_urls_checked || 0),
            health_checked_at: vr.health_checked_at || null
          });
        }

        // D3: Only flag parity drift on Listed items with a valid eBay snapshot baseline
        // and explicitly suppress outpost_primary_only and unknown states.
        if (
          it.status === 'Listed' &&
          baselineByItem.has(it.id) &&
          (vr.parity_status === 'cover_mismatch' || vr.parity_status === 'count_mismatch' || vr.parity_status === 'set_mismatch')
        ) {
          parityDriftRows.push({
            item_id: it.id,
            sku: it.sku || null,
            item_name: it.item_name || null,
            ebay_listing_id: it.ebay_listing_id || null,
            image_url: getItemImageUrl(it),
            parity_status: vr.parity_status,
            outpost_photo_count: Number(vr.outpost_photo_count || 0),
            ebay_photo_count: Number(vr.ebay_photo_count || 0),
            health_checked_at: vr.health_checked_at || null
          });
        }

        if (vr.visual_status === 'mismatch_flagged') {
          pushFinding({
            rule: ATTENTION_RULES.PHOTO_HOLOGRAM_MISMATCH,
            severity: 'warning',
            fingerprint: `item:${ATTENTION_RULES.PHOTO_HOLOGRAM_MISMATCH}:${it.id}`,
            item_id: it.id,
            title: `${it.sku || it.id}: Photo hologram / cert mismatch flagged`,
            evidence: {
              item_id: it.id,
              sku: it.sku || null,
              item_name: it.item_name || null,
              ebay_listing_id: it.ebay_listing_id || null,
              image_url: getItemImageUrl(it),
              record_cert_number: it.cert_number || null,
              observed_cert_number: vr.observed_cert_number || null,
              review_notes: vr.review_notes || null,
              visual_reviewed_at: vr.visual_reviewed_at || null,
              safeguard: 'Review only. Outpost never auto-edits your certification number or verification status.',
              clears_when: 'Update photo visual review status after confirming the physical item.'
            }
          });
        }
      }

      if (brokenRows.length >= GROUP_SWITCH_THRESHOLD) {
        pushFinding({
          rule: ATTENTION_RULES.PHOTO_URL_BROKEN,
          severity: 'warning',
          fingerprint: `group:${ATTENTION_RULES.PHOTO_URL_BROKEN}`,
          item_id: null,
          title: `${brokenRows.length} active item(s) have broken photo URL(s)`,
          evidence: {
            grouped: true,
            mode: 'grouped',
            count: brokenRows.length,
            items: brokenRows,
            clears_when: 'Replace broken photo URLs and re-run Check Photo Health.'
          }
        });
      } else {
        for (const row of brokenRows) {
          pushFinding({
            rule: ATTENTION_RULES.PHOTO_URL_BROKEN,
            severity: 'warning',
            fingerprint: `item:${ATTENTION_RULES.PHOTO_URL_BROKEN}:${row.item_id}`,
            item_id: row.item_id,
            title: `${row.sku || row.item_id}: ${row.broken_url_count} broken photo URL(s)`,
            evidence: {
              mode: 'per_item',
              ...row,
              clears_when: 'Replace broken photo URLs and re-run Check Photo Health.'
            }
          });
        }
      }

      if (parityDriftRows.length >= GROUP_SWITCH_THRESHOLD) {
        pushFinding({
          rule: ATTENTION_RULES.PHOTO_EBAY_PARITY_DRIFT,
          severity: 'info',
          fingerprint: `group:${ATTENTION_RULES.PHOTO_EBAY_PARITY_DRIFT}`,
          item_id: null,
          title: `${parityDriftRows.length} Listed item(s) have Outpost vs eBay photo parity drift`,
          evidence: {
            grouped: true,
            mode: 'grouped',
            count: parityDriftRows.length,
            items: parityDriftRows,
            clears_when: 'Reconcile Outpost gallery with eBay snapshot and re-run Check Photo Health.'
          }
        });
      } else {
        for (const row of parityDriftRows) {
          pushFinding({
            rule: ATTENTION_RULES.PHOTO_EBAY_PARITY_DRIFT,
            severity: 'info',
            fingerprint: `item:${ATTENTION_RULES.PHOTO_EBAY_PARITY_DRIFT}:${row.item_id}`,
            item_id: row.item_id,
            title: `${row.sku || row.item_id}: Photo parity drift (${row.parity_status.replace(/_/g, ' ')})`,
            evidence: {
              mode: 'per_item',
              ...row,
              clears_when: 'Reconcile Outpost gallery with eBay snapshot and re-run Check Photo Health.'
            }
          });
        }
      }
    }
  }

  // 9. Recommendation #6: Facebook Marketplace Channel rules (all D1-only, +0 nightly subrequests)
  if (channelListingsTableAvailable) {
    const soldOutpostActiveEbayItemIds = new Set(
      findings
        .filter(f => f.rule === ATTENTION_RULES.SOLD_OUTPOST_ACTIVE_EBAY && f.item_id)
        .map(f => f.item_id)
    );
    const itemsById = new Map(items.map(it => [it.id, it]));
    const fbByItem = new Map();
    for (const cl of channelListings) {
      if (cl?.channel === FACEBOOK_CHANNEL && cl.item_id) {
        fbByItem.set(cl.item_id, cl);
      }
    }

    evaluatedRules.add(ATTENTION_RULES.CROSS_LIST_DOUBLE_SELL_FB_ACTIVE);
    evaluatedRules.add(ATTENTION_RULES.CROSS_LIST_DOUBLE_SELL_EBAY_ACTIVE);
    evaluatedRules.add(ATTENTION_RULES.FB_LISTING_PRICE_BELOW_FLOOR);
    evaluatedRules.add(ATTENTION_RULES.FB_LISTING_STALE_NEEDS_RENEW);

    const staleRenewRows = [];

    for (const [itemId, fb] of fbByItem.entries()) {
      const it = itemsById.get(itemId);
      if (!it) continue;
      const fbStatus = String(fb.channel_status || '').trim().toLowerCase();
      const sale = salesByItem.get(it.id) || null;
      const hasEbayId = Boolean(String(it.ebay_listing_id || '').trim());
      const ebayLocalActive = String(it.listing_status || '').trim().toLowerCase() === 'active';

      // 9a. Sold in Outpost while Facebook listing is still live (critical)
      if (it.status === 'Sold' && FB_LIVE_STATUS_SET.has(fbStatus)) {
        pushFinding({
          rule: ATTENTION_RULES.CROSS_LIST_DOUBLE_SELL_FB_ACTIVE,
          severity: 'critical',
          fingerprint: `item:${ATTENTION_RULES.CROSS_LIST_DOUBLE_SELL_FB_ACTIVE}:${it.id}`,
          item_id: it.id,
          title: `${it.sku || it.id}: Sold in Outpost while Facebook listing is still ${fb.channel_status}`,
          evidence: {
            sku: it.sku || null,
            item_name: it.item_name || null,
            item_status: it.status,
            fb_channel_status: fb.channel_status,
            fb_listing_url: fb.listing_url || null,
            fb_list_price: fb.list_price != null ? Number(fb.list_price) : null,
            sale_id: sale?.id || null,
            sale_platform: sale?.platform || null,
            sale_date: sale?.sale_date || it.date_sold || null,
            ebay_listing_id: it.ebay_listing_id || null,
            image_url: getItemImageUrl(it),
            deep_link: { type: 'facebook_channel', item_id: it.id, tab: 'facebook', listing_url: fb.listing_url || null },
            safeguard: 'Double-sell risk. Remove or mark Sold on Facebook Marketplace immediately.',
            clears_when: 'Facebook channel status changes to ended or sold.'
          }
        });
      }

      // 9b. Sold on Facebook while eBay listing is still Active (critical, strictly no overlap with sold_outpost_active_ebay)
      if (
        fbStatus === 'sold' &&
        it.status !== 'Sold' &&
        hasEbayId &&
        ebayLocalActive &&
        !soldOutpostActiveEbayItemIds.has(it.id)
      ) {
        pushFinding({
          rule: ATTENTION_RULES.CROSS_LIST_DOUBLE_SELL_EBAY_ACTIVE,
          severity: 'critical',
          fingerprint: `item:${ATTENTION_RULES.CROSS_LIST_DOUBLE_SELL_EBAY_ACTIVE}:${it.id}`,
          item_id: it.id,
          title: `${it.sku || it.id}: Sold on Facebook while eBay listing #${it.ebay_listing_id} is Active`,
          evidence: {
            sku: it.sku || null,
            item_name: it.item_name || null,
            item_status: it.status,
            fb_channel_status: fb.channel_status,
            fb_sold_at: fb.sold_at || null,
            fb_sold_price: fb.sold_price != null ? Number(fb.sold_price) : null,
            ebay_listing_id: it.ebay_listing_id,
            ebay_listing_status: it.listing_status,
            image_url: getItemImageUrl(it),
            ebay_url: `https://www.ebay.com/itm/${it.ebay_listing_id}`,
            deep_link: { type: 'facebook_channel', item_id: it.id, tab: 'facebook', ebay_listing_id: it.ebay_listing_id },
            safeguard: 'Double-sell risk. Review and end the eBay listing manually in Seller Hub (never auto-ended).',
            clears_when: 'eBay listing is ended and local status updated, or Facebook status corrected.'
          }
        });
      }

      // 9c. Facebook ask price below channel break-even floor (warning)
      if (it.status !== 'Sold' && (fbStatus === 'active' || fbStatus === 'pending_pickup')) {
        const fbPrice = Number(fb.list_price || 0);
        const fbFloor = computeFacebookChannelFloor(it, fb);
        if (fbPrice > 0 && fbFloor > 0 && Math.round(fbPrice * 100) < Math.round(fbFloor * 100)) {
          pushFinding({
            rule: ATTENTION_RULES.FB_LISTING_PRICE_BELOW_FLOOR,
            severity: 'warning',
            fingerprint: `item:${ATTENTION_RULES.FB_LISTING_PRICE_BELOW_FLOOR}:${it.id}`,
            item_id: it.id,
            title: `${it.sku || it.id}: Facebook ask $${fbPrice.toFixed(2)} below $${fbFloor.toFixed(2)} ${fb.delivery_mode === 'local_pickup' ? 'local' : 'shipped'} floor`,
            evidence: {
              sku: it.sku || null,
              item_name: it.item_name || null,
              ebay_listing_id: it.ebay_listing_id || null,
              image_url: getItemImageUrl(it),
              delivery_mode: fb.delivery_mode,
              fb_list_price: fbPrice,
              fb_floor_price: fbFloor,
              est_shipping_cost: Number(fb.est_shipping_cost || 0),
              deep_link: { type: 'facebook_channel', item_id: it.id, tab: 'facebook' },
              clears_when: 'Raise Facebook list price to at least the channel break-even floor, or end the Facebook listing.'
            }
          });
        }
      }

      // 9d. Active Facebook listing stale >= 14 days (info, grouped)
      if (it.status !== 'Sold' && isFacebookRenewalStale(fb, nowMs, FB_RENEW_STALE_DAYS)) {
        const refDate = fb.last_renewed_at || fb.posted_at || fb.updated_at;
        staleRenewRows.push({
          item_id: it.id,
          sku: it.sku || null,
          item_name: it.item_name || null,
          ebay_listing_id: it.ebay_listing_id || null,
          image_url: getItemImageUrl(it),
          fb_list_price: fb.list_price != null ? Number(fb.list_price) : null,
          fb_listing_url: fb.listing_url || null,
          last_renewed_at: refDate || null,
          days_since_renew: daysSince(refDate, nowMs)
        });
      }
    }

    if (staleRenewRows.length > 0) {
      staleRenewRows.sort((a, b) => b.days_since_renew - a.days_since_renew);
      pushFinding({
        rule: ATTENTION_RULES.FB_LISTING_STALE_NEEDS_RENEW,
        severity: 'info',
        fingerprint: `group:${ATTENTION_RULES.FB_LISTING_STALE_NEEDS_RENEW}`,
        item_id: null,
        title: `${staleRenewRows.length} Facebook Marketplace listing(s) due for renew (>14 days)`,
        evidence: {
          grouped: true,
          mode: 'grouped',
          count: staleRenewRows.length,
          items: staleRenewRows,
          clears_when: 'Renew or relist on Facebook Marketplace and click Mark Renewed in Outpost.'
        }
      });
    }
  }

  return { findings, evaluatedRules };
}

/**
 * Atomically wakes any snoozed attention items whose snoozed_until has passed,
 * writing an attention_reopened sync_audit row for every woken item.
 */
export async function wakeExpiredSnoozes(db, userId, actor = 'system_job') {
  if (!db || !userId) return [];
  const res = await db.prepare(`
    SELECT * FROM attention_items
    WHERE user_id = ? AND status = 'snoozed' AND snoozed_until IS NOT NULL AND datetime(snoozed_until) <= datetime('now')
  `).bind(userId).all();
  const expired = res?.results || [];
  if (expired.length === 0) return [];

  const stmts = [];
  const wokenIds = [];
  for (const row of expired) {
    const opId = createOperationId('attwake');
    stmts.push(
      db.prepare(`
        UPDATE attention_items
        SET status = 'open',
            snoozed_until = NULL,
            updated_at = datetime('now')
        WHERE id = ? AND user_id = ? AND status = 'snoozed'
      `).bind(row.id, userId)
    );
    stmts.push(
      buildAuditStatement(db, {
        operation_id: opId,
        phase: 'single',
        user_id: userId,
        item_id: row.item_id || null,
        actor,
        operation: SYNC_OPERATIONS.ATTENTION_REOPENED,
        direction: 'local_only',
        route: 'wakeExpiredSnoozes',
        changes: [{ field: 'status', before: 'snoozed', after: 'open' }],
        result: 'applied',
        reversible: false,
        irreversible_reason: 'Automatic snooze expiration wakeup.',
        notes: `Snooze expired (${row.snoozed_until}) for ${row.rule} (${row.id}).`
      })
    );
    wokenIds.push(row.id);
  }
  await db.batch(stmts);
  return wokenIds;
}

/**
 * Future notification hook attachment point (email via SEND_EMAIL, push, SMS).
 * Intentionally a no-op in v1 (in-app Attention Queue only).
 */
export async function onAttentionRunCompleted(_payload) {
  return { delivered: false, channel: 'in_app_only' };
}

/**
 * Executes a detection pass, persists detection_runs telemetry, reconciles
 * attention_items with idempotent fingerprints + audit rows, and invokes
 * the notification hook stub.
 */
export async function runAttentionDetection(env, userId, options = {}) {
  const db = env?.DB;
  if (!db) throw new Error('Database binding unavailable');

  const trigger = ['nightly', 'manual', 'post_pull'].includes(options.trigger) ? options.trigger : 'manual';
  const actor = options.actor || (trigger === 'nightly' ? 'system_job' : 'jon_ui');
  const mode = ['full', 'd1_only', 'post_pull'].includes(options.mode) ? options.mode : 'full';
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const startedAtIso = new Date(nowMs).toISOString().replace(/\.000Z$/, 'Z');
  const runId = `det_${crypto.randomUUID()}`;
  const errors = [];
  let subrequestCount = 0;

  // 1. Wake expired snoozes atomically with audit before evaluating
  await wakeExpiredSnoozes(db, userId, actor);

  // 2. Load D1 datasets (single batch)
  const [itemsRes, salesRes, syncRes, recRunRes, oauthRes, existingAttRes] = await db.batch([
    db.prepare('SELECT * FROM auction_items WHERE user_id = ?').bind(userId),
    db.prepare('SELECT * FROM auction_sales WHERE user_id = ?').bind(userId),
    db.prepare('SELECT * FROM outpost_sync_settings WHERE user_id = ?').bind(userId),
    db.prepare('SELECT * FROM sync_reconcile_runs WHERE user_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1').bind(userId),
    db.prepare('SELECT user_id, ebay_user_id, ebay_username, refresh_token_exp FROM ebay_oauth_tokens WHERE user_id = ? LIMIT 1').bind(userId),
    db.prepare('SELECT * FROM attention_items WHERE user_id = ?').bind(userId)
  ]);

  const items = itemsRes?.results || [];
  const sales = salesRes?.results || [];
  const syncSettings = syncRes?.results?.[0] || null;
  const latestReconcileRun = recRunRes?.results?.[0] || null;
  const oauthToken = oauthRes?.results?.[0] || null;
  const existingRows = existingAttRes?.results || [];

  let reconcileItems = [];
  if (latestReconcileRun?.id) {
    const riRes = await db.prepare(
      'SELECT item_id, sku_snapshot, title_snapshot, ebay_listing_id, outcome, diff_json, error_message FROM sync_reconcile_items WHERE run_id = ? AND user_id = ?'
    ).bind(latestReconcileRun.id, userId).all().catch(() => ({ results: [] }));
    reconcileItems = riRes?.results || [];
  }

  let analyticsQuota = null;
  try {
    analyticsQuota = options.preloadedQuota ?? await getEbayAnalyticsQuota(env, userId);
  } catch (qErr) {
    errors.push({ stage: 'analytics_quota', message: qErr?.message || 'Quota query failed' });
  }

  // 3. Canonical eBay fetch (reuse preloadedCanonical when available, never fallback!)
  let canonical = options.preloadedCanonical || null;
  let canonicalError = null;
  let resolvedAccessToken = options.accessToken || null;
  if (mode === 'full' && !canonical) {
    try {
      if (!resolvedAccessToken) {
        const { getEbayUserToken } = await import('../api/ebay/tokenHelper.js');
        subrequestCount++;
        resolvedAccessToken = await getEbayUserToken(env, userId);
      }
      canonical = await fetchCanonicalInventorySnapshots(env, resolvedAccessToken, {
        strict: true,
        legacyFallbackCandidates: items,
        userId
      });
      subrequestCount += Number(canonical?.stats?.subrequests || 0);
    } catch (e) {
      canonicalError = e;
      errors.push({
        stage: 'canonical_ebay_fetch',
        message: e?.message || 'Canonical eBay fetch failed',
        status_code: e?.statusCode || null
      });
    }
  }

  // 3b. Load Rec #3 ops tables (gracefully skips on minimal mock schemas lacking Migration 0025)
  let opsTablesAvailable = false;
  let opsOrders = [];
  let opsFulfillments = [];
  let opsCases = [];
  let opsOffers = [];
  let opsRecons = [];
  let opsSnapshotSyncedAt = null;
  let opsRefreshError = null;

  try {
    const [oRes, fRes, cRes, ofRes, rRes, snRes] = await db.batch([
      db.prepare('SELECT * FROM ebay_orders WHERE user_id = ?').bind(userId),
      db.prepare('SELECT ebay_order_id, tracking_number FROM ebay_order_fulfillments WHERE user_id = ?').bind(userId),
      db.prepare('SELECT * FROM ebay_post_order_cases WHERE user_id = ?').bind(userId),
      db.prepare('SELECT * FROM ebay_offers WHERE user_id = ?').bind(userId),
      db.prepare('SELECT sale_id, final_value_fee, regulatory_fee, shipping_label_cost, promoted_listing_fee, payment_processing_fee, total_ebay_fees, finances_api_raw FROM ebay_fee_reconciliations WHERE user_id = ?').bind(userId),
      db.prepare('SELECT synced_at FROM ebay_funds_snapshots WHERE user_id = ?').bind(userId)
    ]);
    opsOrders = oRes?.results || [];
    opsFulfillments = fRes?.results || [];
    opsCases = cRes?.results || [];
    opsOffers = ofRes?.results || [];
    opsRecons = rRes?.results || [];
    opsSnapshotSyncedAt = snRes?.results?.[0]?.synced_at || null;
    opsTablesAvailable = true;
  } catch (opsLoadErr) {
    const msg = String(opsLoadErr?.message || '');
    if (!msg.includes('no such table')) {
      opsRefreshError = opsLoadErr;
    }
  }

  // Bounded +3 subrequest lightweight ops refresh on full/nightly runs when snapshot is stale (>15m)
  if (
    opsTablesAvailable &&
    mode === 'full' &&
    options.skipOpsRefresh !== true &&
    resolvedAccessToken &&
    subrequestCount <= 38
  ) {
    const snapAgeMs = opsSnapshotSyncedAt
      ? (nowMs - (parseUtcDate(opsSnapshotSyncedAt)?.getTime() || 0))
      : Infinity;
    if (snapAgeMs > 15 * 60 * 1000) {
      try {
        const { pullEbayOperations } = await import('./ebayOperations.js');
        const pullRes = await pullEbayOperations(env, userId, {
          actor,
          accessToken: resolvedAccessToken,
          sinceDays: 90,
          probePostOrder: false,
          maxTrackingFetches: 0,
          skipAttentionRefresh: true
        });
        subrequestCount += Math.min(16, Number(pullRes?.subrequest_count || 0));
        if (pullRes?.status === 'failed') {
          opsRefreshError = new Error('Operations refresh failed during full detection run');
        } else {
          // Reload fresh D1 rows after ops refresh
          const [o2, f2, c2, of2, r2] = await db.batch([
            db.prepare('SELECT * FROM ebay_orders WHERE user_id = ?').bind(userId),
            db.prepare('SELECT ebay_order_id, tracking_number FROM ebay_order_fulfillments WHERE user_id = ?').bind(userId),
            db.prepare('SELECT * FROM ebay_post_order_cases WHERE user_id = ?').bind(userId),
            db.prepare('SELECT * FROM ebay_offers WHERE user_id = ?').bind(userId),
            db.prepare('SELECT sale_id, final_value_fee, regulatory_fee, shipping_label_cost, promoted_listing_fee, payment_processing_fee, total_ebay_fees, finances_api_raw FROM ebay_fee_reconciliations WHERE user_id = ?').bind(userId)
          ]);
          opsOrders = o2?.results || [];
          opsFulfillments = f2?.results || [];
          opsCases = c2?.results || [];
          opsOffers = of2?.results || [];
          opsRecons = r2?.results || [];
        }
      } catch (refreshErr) {
        opsRefreshError = refreshErr;
        errors.push({ stage: 'ops_refresh', message: refreshErr?.message || 'Operations refresh failed' });
      }
    }
  }

  // 3c. Load Rec #4 comp snapshots, sold comps, and sync snapshot photo baselines (0 subrequests)
  let compsTablesAvailable = false;
  let compSnapshots = [];
  let marketComps = [];
  let syncSnapshots = [];
  try {
    const csRes = await db.prepare(
      "SELECT * FROM item_comp_snapshots WHERE user_id = ? AND status IN ('success', 'empty') ORDER BY fetched_at DESC"
    ).bind(userId).all();
    compSnapshots = csRes?.results || [];
    compsTablesAvailable = true;
  } catch (csErr) {
    if (!String(csErr?.message || '').includes('no such table')) {
      errors.push({ stage: 'comp_snapshots_load', message: csErr?.message || 'Comp snapshots load failed' });
    }
  }
  try {
    const mcRes = await db.prepare(
      "SELECT item_id, source, landed_cost, observed_at, created_at, is_valid, snapshot_id FROM market_comps WHERE user_id = ? AND source = 'ebay_sold' AND is_valid = 1"
    ).bind(userId).all();
    marketComps = mcRes?.results || [];
  } catch (_) {}
  try {
    const ssRes = await db.prepare(
      'SELECT item_id, ebay_snapshot_json FROM ebay_sync_snapshots WHERE user_id = ?'
    ).bind(userId).all();
    syncSnapshots = ssRes?.results || [];
  } catch (_) {}

  // 3d. Load Rec #5 photo verifications (0 subrequests; gracefully skip on schemas lacking Migration 0027)
  let photoVerifTableAvailable = false;
  let photoVerifications = [];
  try {
    const pvRes = await db.prepare(
      'SELECT * FROM item_photo_verifications WHERE user_id = ?'
    ).bind(userId).all();
    photoVerifications = pvRes?.results || [];
    photoVerifTableAvailable = true;
  } catch (pvErr) {
    if (!String(pvErr?.message || '').includes('no such table')) {
      errors.push({ stage: 'photo_verifications_load', message: pvErr?.message || 'Photo verifications load failed' });
    }
  }

  // 3e. Load Rec #6 Facebook Marketplace channel listings (0 subrequests; safe on minimal mock schemas)
  let channelListingsTableAvailable = false;
  let channelListings = [];
  try {
    const clRes = await db.prepare(
      'SELECT * FROM channel_listings WHERE user_id = ? AND channel = ?'
    ).bind(userId, FACEBOOK_CHANNEL).all();
    channelListings = clRes?.results || [];
    channelListingsTableAvailable = true;
  } catch (clErr) {
    if (!isMissingChannelTableError(clErr)) {
      errors.push({ stage: 'channel_listings_load', message: clErr?.message || 'Channel listings load failed' });
    }
  }

  // Load MARKETPLACE_ACCOUNT_DELETION webhook flood counts (D1-only, no such table safe)
  let webhookFloodStats = null;
  try {
    const whFloodRow = await db.prepare(`
      SELECT
        SUM(CASE WHEN received_at >= datetime('now', '-15 minutes') THEN 1 ELSE 0 END) AS count_15m,
        SUM(CASE WHEN received_at >= datetime('now', '-60 minutes') THEN 1 ELSE 0 END) AS count_60m
      FROM webhook_events
      WHERE provider = 'ebay' AND topic = 'MARKETPLACE_ACCOUNT_DELETION'
        AND verification_status = 'verified'
        AND received_at >= datetime('now', '-60 minutes')
    `).first();
    webhookFloodStats = {
      count_15m: Number(whFloodRow?.count_15m || 0),
      count_60m: Number(whFloodRow?.count_60m || 0)
    };
  } catch (whErr) {
    if (/no such table/i.test(String(whErr?.message || ''))) {
      try {
        const legacyFloodRow = await db.prepare(`
          SELECT
            SUM(CASE WHEN received_at >= datetime('now', '-15 minutes') THEN 1 ELSE 0 END) AS count_15m,
            SUM(CASE WHEN received_at >= datetime('now', '-60 minutes') THEN 1 ELSE 0 END) AS count_60m
          FROM ebay_webhook_events
          WHERE event_type = 'MARKETPLACE_ACCOUNT_DELETION'
            AND received_at >= datetime('now', '-60 minutes')
        `).first();
        webhookFloodStats = {
          count_15m: Number(legacyFloodRow?.count_15m || 0),
          count_60m: Number(legacyFloodRow?.count_60m || 0)
        };
      } catch (_) {}
    }
  }

  // Load automatic update delivery errors in last 60m (D1-only, +0 subrequests)
  let webhookErrors60m = 0;
  try {
    const whErrRow = await db.prepare(`
      SELECT COUNT(*) AS errors_60m
      FROM webhook_events
      WHERE provider = 'ebay'
        AND received_at >= datetime('now', '-60 minutes')
        AND (verification_status LIKE 'rejected%' OR processing_outcome = 'failed')
    `).first();
    webhookErrors60m = Number(whErrRow?.errors_60m || 0);
  } catch (whErr) {
    if (/no such table/i.test(String(whErr?.message || ''))) {
      try {
        const legacyErrRow = await db.prepare(`
          SELECT COUNT(*) AS errors_60m
          FROM ebay_webhook_events
          WHERE processed = 2
            AND received_at >= datetime('now', '-60 minutes')
        `).first();
        webhookErrors60m = Number(legacyErrRow?.errors_60m || 0);
      } catch (_) {}
    }
  }
  const webhooksPaused = await isWebhooksPaused(env, userId);

  const saleAuditCtx = await loadSaleAuditDiscrepancyContext(db, userId);

  // 4. Evaluate rules
  const { findings, evaluatedRules } = evaluateAttentionRules({
    items,
    sales,
    syncSettings,
    latestReconcileRun,
    reconcileItems,
    oauthToken,
    analyticsQuota,
    canonical,
    canonicalError,
    opsOrders,
    opsFulfillments,
    opsCases,
    opsOffers,
    opsRecons,
    saleAuditCtx,
    opsTablesAvailable,
    opsRefreshError,
    compSnapshots,
    marketComps,
    syncSnapshots,
    compsTablesAvailable,
    photoVerifications,
    photoVerifTableAvailable,
    channelListings,
    channelListingsTableAvailable,
    webhookFloodStats,
    webhookDeliveryHealth: { errors_60m: webhookErrors60m, paused: webhooksPaused },
    mode,
    nowMs
  });

  // If canonical fetch or any stage failed, open/update critical detection_run_failed
  evaluatedRules.add(ATTENTION_RULES.DETECTION_RUN_FAILED);
  if (errors.length > 0) {
    findings.push({
      rule: ATTENTION_RULES.DETECTION_RUN_FAILED,
      severity: 'critical',
      fingerprint: `pipeline:${ATTENTION_RULES.DETECTION_RUN_FAILED}`,
      item_id: null,
      title: `Detection run encountered ${errors.length} error(s)`,
      evidence: {
        run_id: runId,
        trigger,
        mode,
        errors,
        clears_when: 'Next detection run completes with zero errors.'
      }
    });
  }

  // 5. Reconcile findings against existing attention_items
  const existingByFp = new Map();
  for (const row of existingRows) {
    existingByFp.set(String(row.fingerprint), row);
  }
  const firedByFp = new Map();
  for (const f of findings) {
    firedByFp.set(f.fingerprint, f);
  }

  const stmts = [];
  let itemsOpened = 0;
  let itemsUpdated = 0;
  let itemsAutoResolved = 0;
  const newlyOpenedCritical = [];
  const reopenedCritical = [];
  const autoRepairedIdSet = new Set(
    Array.isArray(options.autoRepairedItemIds) ? options.autoRepairedItemIds.map(String) : []
  );

  for (const f of findings) {
    const existing = existingByFp.get(f.fingerprint);
    if (!existing) {
      const id = `att_${crypto.randomUUID()}`;
      const evJson = JSON.stringify(f.evidence || {});
      stmts.push(
        db.prepare(`
          INSERT INTO attention_items (
            id, user_id, rule, severity, fingerprint, item_id, title, evidence_json,
            status, first_seen_at, last_seen_at, occurrence_count,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', datetime('now'), datetime('now'), 1, datetime('now'), datetime('now'))
        `).bind(id, userId, f.rule, f.severity, f.fingerprint, f.item_id || null, f.title, evJson)
      );
      itemsOpened++;
      if (f.severity === 'critical') newlyOpenedCritical.push({ id, rule: f.rule, title: f.title });
      continue;
    }

    const prevEvidence = safeJsonParse(existing.evidence_json, {});
    const mergedEvidence = { ...(f.evidence || {}) };

    // Edge case #1: Preserve dismiss_snapshot on dismissed price_below_floor items
    if (existing.status === 'dismissed' && f.rule === ATTENTION_RULES.PRICE_BELOW_FLOOR) {
      const snap = prevEvidence.dismiss_snapshot || null;
      const curPrice = Number(f.evidence?.price);
      const curFloor = Number(f.evidence?.floor);
      const shouldReopen = Boolean(
        snap &&
        Number.isFinite(curPrice) &&
        Number.isFinite(curFloor) &&
        (
          (Number.isFinite(Number(snap.price)) && curPrice < Number(snap.price)) ||
          (Number.isFinite(Number(snap.floor)) && curFloor > Number(snap.floor))
        )
      );

      if (shouldReopen) {
        const reopenReason = curPrice < Number(snap.price)
          ? `Price cut from $${Number(snap.price).toFixed(2)} to $${curPrice.toFixed(2)} after dismissal.`
          : `Floor raised from $${Number(snap.floor).toFixed(2)} to $${curFloor.toFixed(2)} after dismissal.`;
        delete mergedEvidence.dismiss_snapshot;
        stmts.push(
          db.prepare(`
            UPDATE attention_items
            SET status = 'open',
                severity = ?,
                title = ?,
                evidence_json = ?,
                last_seen_at = datetime('now'),
                occurrence_count = occurrence_count + 1,
                dismissed_reason = NULL,
                dismissed_by = NULL,
                resolved_at = NULL,
                resolution_evidence = NULL,
                updated_at = datetime('now')
            WHERE id = ? AND user_id = ?
          `).bind(f.severity, f.title, JSON.stringify(mergedEvidence), existing.id, userId)
        );
        stmts.push(
          buildAuditStatement(db, {
            operation_id: createOperationId('attreop'),
            phase: 'single',
            user_id: userId,
            item_id: f.item_id || null,
            actor,
            operation: SYNC_OPERATIONS.ATTENTION_REOPENED,
            direction: 'local_only',
            route: `attention:${trigger}`,
            changes: [{ field: 'status', before: 'dismissed', after: 'open' }],
            result: 'applied',
            reversible: false,
            irreversible_reason: 'Automatic reopen after price cut or floor raise.',
            notes: reopenReason
          })
        );
        itemsUpdated++;
        continue;
      }

      // Preserve dismiss_snapshot in place without reopening!
      if (snap) mergedEvidence.dismiss_snapshot = snap;
      stmts.push(
        db.prepare(`
          UPDATE attention_items
          SET severity = ?,
              title = ?,
              evidence_json = ?,
              last_seen_at = datetime('now'),
              occurrence_count = occurrence_count + 1,
              updated_at = datetime('now')
          WHERE id = ? AND user_id = ?
        `).bind(f.severity, f.title, JSON.stringify(mergedEvidence), existing.id, userId)
      );
      itemsUpdated++;
      continue;
    }

    // Other dismissed items stay dismissed while refreshing last_seen_at & occurrence_count
    if (existing.status === 'dismissed') {
      stmts.push(
        db.prepare(`
          UPDATE attention_items
          SET severity = ?,
              title = ?,
              evidence_json = ?,
              last_seen_at = datetime('now'),
              occurrence_count = occurrence_count + 1,
              updated_at = datetime('now')
          WHERE id = ? AND user_id = ?
        `).bind(f.severity, f.title, JSON.stringify(mergedEvidence), existing.id, userId)
      );
      itemsUpdated++;
      continue;
    }

    // Edge case #3: Audit grouped member removals (e.g. Lehman sets storage_location: 29 -> 28)
    if (GROUPED_MEMBER_RULES.has(f.rule) && Array.isArray(prevEvidence.items) && Array.isArray(mergedEvidence.items)) {
      const nextIds = new Set(mergedEvidence.items.map(x => String(x.item_id || '')));
      const clearedMembers = prevEvidence.items.filter(x => x.item_id && !nextIds.has(String(x.item_id)));
      if (clearedMembers.length > 0) {
        const resEv = {
          run_id: runId,
          rule: f.rule,
          previous_count: prevEvidence.items.length,
          new_count: mergedEvidence.items.length,
          cleared_members: clearedMembers.map(m => ({
            item_id: m.item_id,
            sku: m.sku || null,
            item_name: m.item_name || null
          })),
          cleared_at: new Date(nowMs).toISOString().replace(/\.000Z$/, 'Z')
        };
        mergedEvidence.last_member_cleared = resEv;
        stmts.push(
          buildAuditStatement(db, {
            operation_id: createOperationId('attclr'),
            phase: 'single',
            user_id: userId,
            item_id: clearedMembers.length === 1 ? clearedMembers[0].item_id : null,
            sku_snapshot: clearedMembers.length === 1 ? (clearedMembers[0].sku || null) : null,
            title_snapshot: clearedMembers.length === 1 ? (clearedMembers[0].item_name || null) : `${clearedMembers.length} cleared`,
            actor,
            operation: SYNC_OPERATIONS.ATTENTION_MEMBER_CLEARED,
            direction: 'local_only',
            route: `attention:${trigger}`,
            changes: [{
              field: f.rule,
              before: { count: prevEvidence.items.length },
              after: { count: mergedEvidence.items.length, cleared: resEv.cleared_members }
            }],
            result: 'applied',
            reversible: false,
            irreversible_reason: 'Recorded when members clear out of a grouped Attention rule.',
            notes: `Cleared ${clearedMembers.length} item(s) from ${f.rule} (${prevEvidence.items.length} -> ${mergedEvidence.items.length}).`
          })
        );
      }
    }

    // Previously resolved item recurring -> reopen to open
    if (existing.status === 'resolved') {
      stmts.push(
        db.prepare(`
          UPDATE attention_items
          SET status = 'open',
              severity = ?,
              title = ?,
              evidence_json = ?,
              last_seen_at = datetime('now'),
              occurrence_count = occurrence_count + 1,
              resolved_at = NULL,
              resolution_evidence = NULL,
              updated_at = datetime('now')
          WHERE id = ? AND user_id = ?
        `).bind(f.severity, f.title, JSON.stringify(mergedEvidence), existing.id, userId)
      );
      stmts.push(
        buildAuditStatement(db, {
          operation_id: createOperationId('attrec'),
          phase: 'single',
          user_id: userId,
          item_id: f.item_id || null,
          actor,
          operation: SYNC_OPERATIONS.ATTENTION_REOPENED,
          direction: 'local_only',
          route: `attention:${trigger}`,
          changes: [{ field: 'status', before: 'resolved', after: 'open' }],
          result: 'applied',
          reversible: false,
          irreversible_reason: 'Condition recurred during detection run.',
          notes: `Condition ${f.rule} recurred (run ${runId}).`
        })
      );
      itemsUpdated++;
      if (f.severity === 'critical') reopenedCritical.push({ id: existing.id, rule: f.rule, title: f.title });
      continue;
    }

    // Existing open or snoozed item -> idempotent in-place update
    const evidenceChangedForReset =
      f.rule === ATTENTION_RULES.RECONCILE_CONFLICT_OR_ERROR &&
      String(prevEvidence?.conflict_signature || '') !== String(mergedEvidence?.conflict_signature || '');
    if (evidenceChangedForReset) {
      stmts.push(
        db.prepare(`
          UPDATE attention_items
          SET severity = ?,
              title = ?,
              item_id = ?,
              evidence_json = ?,
              first_seen_at = datetime('now'),
              last_seen_at = datetime('now'),
              occurrence_count = 1,
              updated_at = datetime('now')
          WHERE id = ? AND user_id = ?
        `).bind(f.severity, f.title, f.item_id || null, JSON.stringify(mergedEvidence), existing.id, userId)
      );
    } else {
      stmts.push(
        db.prepare(`
          UPDATE attention_items
          SET severity = ?,
              title = ?,
              item_id = ?,
              evidence_json = ?,
              last_seen_at = datetime('now'),
              occurrence_count = occurrence_count + 1,
              updated_at = datetime('now')
          WHERE id = ? AND user_id = ?
        `).bind(f.severity, f.title, f.item_id || null, JSON.stringify(mergedEvidence), existing.id, userId)
      );
    }
    itemsUpdated++;
  }

  // Auto-resolve ONLY evaluated rules whose fingerprint did NOT fire in this run.
  // Also handles Edge case #4: fingerprint mode transitions (per-item <-> grouped) cleanly resolve old rows!
  for (const existing of existingRows) {
    if (existing.status !== 'open' && existing.status !== 'snoozed') continue;
    if (!evaluatedRules.has(existing.rule)) continue;
    if (firedByFp.has(existing.fingerprint)) continue;

    // Detect mode transition reason for mode-switching rules
    const sameRuleFired = findings.filter(f => f.rule === existing.rule);
    const wasAutoRepaired =
      existing.rule === ATTENTION_RULES.STATUS_MISMATCH_SOLD_ACTIVE &&
      existing.item_id &&
      autoRepairedIdSet.has(String(existing.item_id));
    let reason = wasAutoRepaired
      ? 'auto-repaired'
      : `Condition cleared during ${trigger} detection run ${runId}.`;
    let snapshotStaleCleared = false;
    if (!wasAutoRepaired && sameRuleFired.length > 0) {
      const oldMode = existing.fingerprint.startsWith('group:') ? 'grouped' : 'per_item';
      const newMode = sameRuleFired[0].fingerprint.startsWith('group:') ? 'grouped' : 'per_item';
      if (oldMode !== newMode) {
        reason = `Mode transition (${oldMode} -> ${newMode}) during run ${runId}.`;
      }
    } else if (
      (existing.rule === ATTENTION_RULES.PRICE_ABOVE_MARKET || existing.rule === ATTENTION_RULES.PRICE_BELOW_MARKET) &&
      existing.item_id
    ) {
      const prevSnap = compSnapshots.find(s => s.item_id === existing.item_id);
      if (!prevSnap || daysSince(prevSnap.fetched_at, nowMs) > COMP_STALE_DAYS) {
        reason = 'snapshot_stale';
        snapshotStaleCleared = true;
      }
    }

    const resEvidence = {
      run_id: runId,
      trigger,
      rule: existing.rule,
      fingerprint: existing.fingerprint,
      cleared_reason: reason,
      ...(wasAutoRepaired ? { auto_repaired: true } : {}),
      ...(snapshotStaleCleared ? { snapshot_stale: true } : {}),
      resolved_at: new Date(nowMs).toISOString().replace(/\.000Z$/, 'Z')
    };

    stmts.push(
      db.prepare(`
        UPDATE attention_items
        SET status = 'resolved',
            snoozed_until = NULL,
            resolved_at = datetime('now'),
            resolution_evidence = ?,
            updated_at = datetime('now')
        WHERE id = ? AND user_id = ?
      `).bind(JSON.stringify(resEvidence), existing.id, userId)
    );
    stmts.push(
      buildAuditStatement(db, {
        operation_id: createOperationId('attres'),
        phase: 'single',
        user_id: userId,
        item_id: existing.item_id || null,
        actor,
        operation: SYNC_OPERATIONS.ATTENTION_AUTO_RESOLVED,
        direction: 'local_only',
        route: `attention:${trigger}`,
        changes: [{ field: 'status', before: existing.status, after: 'resolved' }],
        result: 'applied',
        reversible: false,
        irreversible_reason: 'Automatic resolution when detection rule verifiably clears.',
        notes: reason
      })
    );
    itemsAutoResolved++;
  }

  // Fallback prune for d1_only when syncSnapshots is empty: clear only items whose
  // ebay_description is now verifiably non-empty in D1; never resolve still-empty items.
  if (mode === 'd1_only' && !evaluatedRules.has(ATTENTION_RULES.OUTPOST_DESCRIPTION_EMPTY_EBAY_PRESENT)) {
    const itemsByIdForDesc = new Map();
    for (const it of items) {
      if (it?.id) itemsByIdForDesc.set(it.id, it);
    }
    const hasOutpostDescription = (it) => {
      if (!it) return false;
      const attrs = parseAttributesObject(it.attributes).value || {};
      return String(attrs.ebay_description || it.ebay_description || '').trim().length > 0;
    };
    for (const existing of existingRows) {
      if (existing.rule !== ATTENTION_RULES.OUTPOST_DESCRIPTION_EMPTY_EBAY_PRESENT) continue;
      if (existing.status !== 'open' && existing.status !== 'snoozed') continue;

      const prevEvidence = safeJsonParse(existing.evidence_json, {});
      if (String(existing.fingerprint || '').startsWith('group:') && Array.isArray(prevEvidence.items)) {
        const clearedMembers = [];
        const remaining = [];
        for (const m of prevEvidence.items) {
          const it = m?.item_id ? itemsByIdForDesc.get(m.item_id) : null;
          if (hasOutpostDescription(it)) clearedMembers.push(m);
          else remaining.push(m);
        }
        if (clearedMembers.length === 0) continue;

        if (remaining.length === 0) {
          const resEvidence = {
            run_id: runId,
            trigger,
            rule: existing.rule,
            fingerprint: existing.fingerprint,
            cleared_reason: `All items now have an Outpost ebay_description (d1_only fallback prune, run ${runId}).`,
            resolved_at: new Date(nowMs).toISOString().replace(/\.000Z$/, 'Z')
          };
          stmts.push(
            db.prepare(`
              UPDATE attention_items
              SET status = 'resolved',
                  snoozed_until = NULL,
                  resolved_at = datetime('now'),
                  resolution_evidence = ?,
                  updated_at = datetime('now')
              WHERE id = ? AND user_id = ?
            `).bind(JSON.stringify(resEvidence), existing.id, userId)
          );
          stmts.push(
            buildAuditStatement(db, {
              operation_id: createOperationId('attres'),
              phase: 'single',
              user_id: userId,
              item_id: null,
              actor,
              operation: SYNC_OPERATIONS.ATTENTION_AUTO_RESOLVED,
              direction: 'local_only',
              route: `attention:${trigger}`,
              changes: [{ field: 'status', before: existing.status, after: 'resolved' }],
              result: 'applied',
              reversible: false,
              irreversible_reason: 'Automatic resolution when Outpost descriptions are populated.',
              notes: resEvidence.cleared_reason
            })
          );
          itemsAutoResolved++;
        } else {
          const updatedEvidence = {
            ...prevEvidence,
            count: remaining.length,
            items: remaining,
            last_member_cleared: {
              run_id: runId,
              rule: existing.rule,
              previous_count: prevEvidence.items.length,
              new_count: remaining.length,
              cleared_members: clearedMembers.map(m => ({
                item_id: m.item_id,
                sku: m.sku || null,
                item_name: m.item_name || null
              })),
              cleared_at: new Date(nowMs).toISOString().replace(/\.000Z$/, 'Z')
            }
          };
          const nextTitle = `${remaining.length} Listed item(s) have empty Outpost description while eBay has one`;
          stmts.push(
            db.prepare(`
              UPDATE attention_items
              SET title = ?,
                  evidence_json = ?,
                  updated_at = datetime('now')
              WHERE id = ? AND user_id = ?
            `).bind(nextTitle, JSON.stringify(updatedEvidence), existing.id, userId)
          );
          stmts.push(
            buildAuditStatement(db, {
              operation_id: createOperationId('attclr'),
              phase: 'single',
              user_id: userId,
              item_id: clearedMembers.length === 1 ? clearedMembers[0].item_id : null,
              sku_snapshot: clearedMembers.length === 1 ? (clearedMembers[0].sku || null) : null,
              title_snapshot: clearedMembers.length === 1 ? (clearedMembers[0].item_name || null) : `${clearedMembers.length} cleared`,
              actor,
              operation: SYNC_OPERATIONS.ATTENTION_MEMBER_CLEARED,
              direction: 'local_only',
              route: `attention:${trigger}`,
              changes: [{
                field: existing.rule,
                before: { count: prevEvidence.items.length },
                after: { count: remaining.length, cleared: updatedEvidence.last_member_cleared.cleared_members }
              }],
              result: 'applied',
              reversible: false,
              irreversible_reason: 'Recorded when members clear out of a grouped Attention rule.',
              notes: `Cleared ${clearedMembers.length} item(s) from ${existing.rule} (${prevEvidence.items.length} -> ${remaining.length}).`
            })
          );
          itemsUpdated++;
        }
      } else if (existing.item_id) {
        const it = itemsByIdForDesc.get(existing.item_id);
        if (!hasOutpostDescription(it)) continue;
        const resEvidence = {
          run_id: runId,
          trigger,
          rule: existing.rule,
          fingerprint: existing.fingerprint,
          cleared_reason: `Outpost ebay_description populated (d1_only fallback prune, run ${runId}).`,
          resolved_at: new Date(nowMs).toISOString().replace(/\.000Z$/, 'Z')
        };
        stmts.push(
          db.prepare(`
            UPDATE attention_items
            SET status = 'resolved',
                snoozed_until = NULL,
                resolved_at = datetime('now'),
                resolution_evidence = ?,
                updated_at = datetime('now')
            WHERE id = ? AND user_id = ?
          `).bind(JSON.stringify(resEvidence), existing.id, userId)
        );
        stmts.push(
          buildAuditStatement(db, {
            operation_id: createOperationId('attres'),
            phase: 'single',
            user_id: userId,
            item_id: existing.item_id,
            actor,
            operation: SYNC_OPERATIONS.ATTENTION_AUTO_RESOLVED,
            direction: 'local_only',
            route: `attention:${trigger}`,
            changes: [{ field: 'status', before: existing.status, after: 'resolved' }],
            result: 'applied',
            reversible: false,
            irreversible_reason: 'Automatic resolution when Outpost description is populated.',
            notes: resEvidence.cleared_reason
          })
        );
        itemsAutoResolved++;
      }
    }
  }

  // Persist detection_runs telemetry row
  stmts.push(
    db.prepare(`
      INSERT INTO detection_runs (
        run_id, user_id, trigger, started_at, completed_at,
        rules_evaluated, items_opened, items_updated, items_auto_resolved,
        errors_json, subrequest_count
      ) VALUES (?, ?, ?, ?, datetime('now'), ?, ?, ?, ?, ?, ?)
    `).bind(
      runId,
      userId,
      trigger,
      startedAtIso,
      evaluatedRules.size,
      itemsOpened,
      itemsUpdated,
      itemsAutoResolved,
      JSON.stringify(errors),
      subrequestCount
    )
  );

  // Chunk batch execution safely under D1 limits
  const BATCH_CHUNK = 80;
  for (let i = 0; i < stmts.length; i += BATCH_CHUNK) {
    await db.batch(stmts.slice(i, i + BATCH_CHUNK));
  }

  const runSummary = {
    run_id: runId,
    trigger,
    mode,
    started_at: startedAtIso,
    completed_at: new Date().toISOString().replace(/\.000Z$/, 'Z'),
    rules_evaluated: evaluatedRules.size,
    items_opened: itemsOpened,
    items_updated: itemsUpdated,
    items_auto_resolved: itemsAutoResolved,
    errors,
    subrequest_count: subrequestCount
  };

  await stampPipelineFreshness(env, userId, 'attention', errors.length > 0 ? 'partial' : 'success').catch(() => {});

  // Future notification hook (no-op in v1)
  await onAttentionRunCompleted({
    userId,
    runId,
    trigger,
    newlyOpenedCritical,
    reopenedCritical
  });

  return runSummary;
}

const MARKET_PRICING_RULES = new Set([
  ATTENTION_RULES.PRICE_ABOVE_MARKET,
  ATTENTION_RULES.PRICE_BELOW_MARKET
]);

/**
 * Pure read-time title sanitizer for legacy open price_above_market / price_below_market
 * rows whose stored "Priced at $X" figure captured buyer-total / landed cost instead of
 * canonical list price. Zero D1 writes.
 */
export function resolveCanonicalMarketListPrice(evidence = {}, meta = null) {
  const evPrice = Number(evidence?.price);
  const evLanded = Number(evidence?.item_landed);
  const metaPrice = Number(meta?.current_list_price);
  const hasEvPrice = Number.isFinite(evPrice) && evPrice > 0;
  const hasMetaPrice = Number.isFinite(metaPrice) && metaPrice > 0;
  const evLooksLikeLanded = hasEvPrice && Number.isFinite(evLanded) && Math.abs(evPrice - evLanded) < 0.005;

  if (hasMetaPrice && (evLooksLikeLanded || !hasEvPrice)) {
    return metaPrice;
  }
  if (hasEvPrice) {
    return evPrice;
  }
  if (hasMetaPrice) {
    return metaPrice;
  }
  return null;
}

export function hydrateMarketPricingTitle(row, evidence = {}, meta = null) {
  const storedTitle = String(row?.title || '');
  if (!row || !MARKET_PRICING_RULES.has(row.rule)) return storedTitle;
  if (!storedTitle || evidence?.grouped === true || evidence?.mode === 'grouped') return storedTitle;

  const match = storedTitle.match(/Priced at \$(\d+(?:,\d{3})*(?:\.\d{1,2})?)/i);
  if (!match) return storedTitle;

  const canonicalPrice = resolveCanonicalMarketListPrice(evidence, meta);
  if (canonicalPrice === null) return storedTitle;

  const titlePrice = Number(String(match[1]).replace(/,/g, ''));
  if (!Number.isFinite(titlePrice) || Math.abs(titlePrice - canonicalPrice) < 0.005) {
    return storedTitle;
  }

  return storedTitle.replace(match[0], `Priced at $${canonicalPrice.toFixed(2)}`);
}

/**
 * Loads counts, oldest critical item, latest detection run, and hydrated items list.
 */
export async function getAttentionQueue(db, userId, filters = {}) {
  const statusFilter = String(filters.status || 'open').toLowerCase();
  const severityFilter = String(filters.severity || 'all').toLowerCase();
  const ruleFilter = String(filters.rule || '').trim();
  const itemIdFilter = String(filters.item_id || '').trim();

  const [allRowsRes, latestRunRes, itemsMetaRes] = await db.batch([
    db.prepare(`
      SELECT * FROM attention_items
      WHERE user_id = ?
      ORDER BY
        CASE severity WHEN 'critical' THEN 1 WHEN 'warning' THEN 2 ELSE 3 END ASC,
        first_seen_at ASC
    `).bind(userId),
    db.prepare('SELECT * FROM detection_runs WHERE user_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1').bind(userId),
    db.prepare('SELECT id, sku, item_name, ebay_listing_id, status, listing_status, image_url, attributes, current_list_price FROM auction_items WHERE user_id = ?').bind(userId)
  ]);

  const allRows = allRowsRes?.results || [];
  const metaMap = new Map();
  for (const m of (itemsMetaRes?.results || [])) metaMap.set(m.id, m);

  const snapMap = new Map();
  try {
    const snapRes = await db.prepare(
      'SELECT item_id, ebay_snapshot_json FROM ebay_sync_snapshots WHERE user_id = ?'
    ).bind(userId).all();
    for (const ss of (snapRes?.results || [])) {
      if (ss?.item_id && ss?.ebay_snapshot_json && !snapMap.has(ss.item_id)) {
        snapMap.set(ss.item_id, ss.ebay_snapshot_json);
      }
    }
  } catch (snapErr) {
    if (!String(snapErr?.message || '').includes('no such table')) {
      throw snapErr;
    }
  }

  // Read-only latest reconcile run lookup to detect superseded reconcile alerts
  let latestReconcileRun = null;
  try {
    latestReconcileRun = await db.prepare(`
      SELECT id, completed_at, started_at, conflict_count, error_count
      FROM sync_reconcile_runs
      WHERE user_id = ?
      ORDER BY started_at DESC, rowid DESC
      LIMIT 1
    `).bind(userId).first();
  } catch (recErr) {
    if (!/no such table/i.test(String(recErr?.message || ''))) {
      throw recErr;
    }
  }

  const resolveMetaImage = (itemId) => {
    if (!itemId) return null;
    const m = metaMap.get(itemId);
    const snap = snapMap.get(itemId) || null;
    return m ? resolvePrimaryImageUrl(m, snap) : resolvePrimaryImageUrl(null, snap);
  };

  const hydrateItemEntry = (entry) => {
    if (!entry || typeof entry !== 'object') return entry;
    const entryMeta = entry.item_id ? metaMap.get(entry.item_id) : null;
    const nextImage = entry.image_url || entry.primary_url || (entry.item_id ? resolveMetaImage(entry.item_id) : null);
    const nextListingId = entry.ebay_listing_id || entryMeta?.ebay_listing_id || null;
    if (nextImage === (entry.image_url ?? null) && nextListingId === (entry.ebay_listing_id ?? null)) {
      return entry;
    }
    return {
      ...entry,
      image_url: nextImage,
      ebay_listing_id: nextListingId
    };
  };

  const counts = {
    open_total: 0,
    actionable_total: 0,
    critical: 0,
    warning: 0,
    actionable: 0,
    info: 0,
    store_reports_count: 0,
    snoozed: 0,
    dismissed: 0,
    resolved: 0,
    by_rule: {}
  };
  let oldestCritical = null;

  for (const row of allRows) {
    if (row.status === 'open') {
      const tier = resolveAttentionTier(row);
      if (tier === 'critical') {
        counts.critical++;
        if (!oldestCritical) {
          oldestCritical = {
            id: row.id,
            rule: row.rule,
            title: row.title,
            item_id: row.item_id || null,
            first_seen_at: toIsoUtc(row.first_seen_at)
          };
        }
      } else if (tier === 'warning') {
        counts.warning++;
      } else if (tier === 'actionable') {
        counts.actionable++;
      } else {
        counts.info++;
        counts.store_reports_count++;
      }
      if (tier === 'critical' || tier === 'warning' || tier === 'actionable') {
        counts.open_total++;
        counts.actionable_total++;
      }
      counts.by_rule[row.rule] = (counts.by_rule[row.rule] || 0) + 1;
    } else if (row.status === 'snoozed') {
      counts.snoozed++;
    } else if (row.status === 'dismissed') {
      counts.dismissed++;
    } else if (row.status === 'resolved') {
      counts.resolved++;
    }
  }

  const hydrateRow = (r) => {
    const meta = r.item_id ? metaMap.get(r.item_id) : null;
    const evidence = safeJsonParse(r.evidence_json, {});
    const topImageUrl = meta
      ? resolvePrimaryImageUrl(meta, snapMap.get(meta.id) || null)
      : (evidence.image_url || null);
    const topListingId = meta?.ebay_listing_id || evidence.ebay_listing_id || null;
    if (r.item_id && !evidence.image_url && topImageUrl) {
      evidence.image_url = topImageUrl;
    }
    if (r.item_id && !evidence.ebay_listing_id && topListingId) {
      evidence.ebay_listing_id = topListingId;
    }
    if (Array.isArray(evidence.items)) {
      evidence.items = evidence.items.map(hydrateItemEntry);
    }
    if (Array.isArray(evidence.pair)) {
      evidence.pair = evidence.pair.map(hydrateItemEntry);
    }
    let hydratedTitle = r.title;
    if (MARKET_PRICING_RULES.has(r.rule)) {
      hydratedTitle = hydrateMarketPricingTitle(r, evidence, meta);
      const canonicalPrice = resolveCanonicalMarketListPrice(evidence, meta);
      if (canonicalPrice !== null && !(evidence?.grouped === true || evidence?.mode === 'grouped')) {
        const evPrice = Number(evidence?.price);
        if (!Number.isFinite(evPrice) || evPrice <= 0 || Math.abs(evPrice - canonicalPrice) >= 0.005) {
          evidence.price = canonicalPrice;
        }
      }
    }
    const citedRunId = (r.rule === ATTENTION_RULES.RECONCILE_CONFLICT_OR_ERROR || r.rule === ATTENTION_RULES.RECONCILE_STALE)
      ? (evidence.run_id || evidence.last_run_id || null)
      : null;
    const supersededInfo = (citedRunId && latestReconcileRun && latestReconcileRun.id !== citedRunId)
      ? {
        superseded: true,
        cited_run_id: citedRunId,
        latest_run_id: latestReconcileRun.id,
        latest_completed_at: toIsoUtc(latestReconcileRun.completed_at || latestReconcileRun.started_at),
        latest_conflict_count: Number(latestReconcileRun.conflict_count || 0),
        latest_error_count: Number(latestReconcileRun.error_count || 0),
        conflicts_resolved: Number(latestReconcileRun.conflict_count || 0) === 0 && Number(latestReconcileRun.error_count || 0) === 0
      }
      : null;
    const tier = resolveAttentionTier(r);
    return {
      ...r,
      tier,
      title: hydratedTitle,
      rule_label: RULE_LABELS[r.rule] || r.rule,
      report_basis: tier === 'info' ? (STORE_REPORT_BASIS[r.rule] || null) : null,
      evidence,
      resolution_evidence: r.resolution_evidence ? safeJsonParse(r.resolution_evidence, null) : null,
      first_seen_at: toIsoUtc(r.first_seen_at),
      last_seen_at: toIsoUtc(r.last_seen_at),
      snoozed_until: toIsoUtc(r.snoozed_until),
      resolved_at: toIsoUtc(r.resolved_at),
      created_at: toIsoUtc(r.created_at),
      updated_at: toIsoUtc(r.updated_at),
      sku: meta?.sku || null,
      item_name: meta?.item_name || null,
      ebay_listing_id: topListingId,
      image_url: topImageUrl,
      ...(supersededInfo ? { superseded_info: supersededInfo } : {})
    };
  };

  const TIER_SORT_RANK = { critical: 1, warning: 2, actionable: 3, info: 4 };
  const storeReports = allRows
    .filter(r => r.status === 'open' && resolveAttentionTier(r) === 'info')
    .map(hydrateRow);

  const includeInfoInOpen = severityFilter === 'info' || Boolean(ruleFilter);
  const hydrated = allRows
    .filter(r => statusFilter === 'all' || r.status === statusFilter)
    .filter(r => {
      if (statusFilter === 'open' && !includeInfoInOpen) {
        const tier = resolveAttentionTier(r);
        return tier === 'critical' || tier === 'warning' || tier === 'actionable';
      }
      return true;
    })
    .filter(r => {
      if (severityFilter === 'all') return true;
      return resolveAttentionTier(r) === severityFilter;
    })
    .filter(r => !ruleFilter || r.rule === ruleFilter)
    .filter(r => !itemIdFilter || r.item_id === itemIdFilter)
    .sort((a, b) => {
      const ra = TIER_SORT_RANK[resolveAttentionTier(a)] ?? 9;
      const rb = TIER_SORT_RANK[resolveAttentionTier(b)] ?? 9;
      if (ra !== rb) return ra - rb;
      return String(a.first_seen_at || '').localeCompare(String(b.first_seen_at || ''));
    })
    .map(hydrateRow);

  const rawRun = latestRunRes?.results?.[0] || null;
  const latestRun = rawRun ? {
    ...rawRun,
    started_at: toIsoUtc(rawRun.started_at),
    completed_at: toIsoUtc(rawRun.completed_at),
    errors: safeJsonParse(rawRun.errors_json, [])
  } : null;

  return {
    items: hydrated,
    store_reports: storeReports,
    counts,
    oldest_critical: oldestCritical,
    latest_run: latestRun
  };
}

/**
 * Read-only helper returning open Store report rows (standing aging/specifics/pricing info reports)
 * for Dashboard and digest surfaces without inflating the Attention badge.
 */
export async function getStoreReports(db, userId) {
  const q = await getAttentionQueue(db, userId, { status: 'open' });
  return {
    store_reports: q.store_reports || [],
    store_reports_count: q.counts?.store_reports_count || 0
  };
}
