/**
 * syncModel.js - Single source of truth for Outpost's sync model:
 *   1. Four named operations (Pull from eBay, Push to eBay, Publish to eBay, Reconcile)
 *   2. Field Ownership Matrix (Outpost-only, eBay-authoritative, Shared, Push-protected)
 *   3. Diff shape, risk flags, safe defaults, and plain-language confirmation text
 *   4. Canonical JSON hashing, HMAC preview tokens (15m TTL), and duplicate checks
 *
 * Pure ESM (zero Node-only imports): shared between Cloudflare Workers and React UI.
 */

export const PREVIEW_TOKEN_TTL_MS = 15 * 60 * 1000;
export const EBAY_TITLE_MAX_CHARS = 80;

export const SYNC_OPERATIONS = Object.freeze({
  PULL_FROM_EBAY: 'pull_from_ebay',
  PUSH_TO_EBAY: 'push_to_ebay',
  PUBLISH_TO_EBAY: 'publish_to_ebay',
  RECONCILE: 'reconcile',
  SOLD_RECONCILE: 'sold_reconcile',
  AUTO_REPAIR_LISTING_STATUS: 'auto_repair_listing_status',
  BASELINE_ESTABLISHED: 'baseline_established',
  RECONCILE_DISMISSED: 'reconcile_dismissed',
  PULL_EBAY_FEES: 'pull_ebay_fees',
  PULL_EBAY_OPERATIONS: 'pull_ebay_operations',
  RECONCILE_RETURN_LOCAL: 'reconcile_return_local',
  OFFER_LOGGED: 'offer_logged',
  OFFER_UPDATED: 'offer_updated',
  OFFER_SYNCED: 'offer_synced',
  OFFER_ACCEPTED: 'offer_accepted',
  OFFER_COUNTERED: 'offer_countered',
  OFFER_DECLINED: 'offer_declined',
  OFFER_SENT_WATCHERS: 'offer_sent_watchers',
  PULL_EBAY_ANALYTICS: 'pull_ebay_analytics',
  PULL_EBAY_LISTINGS_CACHE: 'pull_ebay_listings_cache',
  PULL_ITEM_IMAGE: 'pull_item_image',
  MIGRATE_LISTING: 'migrate_listing',
  LOCAL_EDIT: 'local_edit',
  BULK_UPDATE: 'bulk_update',
  REPRICE_APPLY: 'reprice_apply',
  SALE_CREATE: 'sale_create',
  SALE_UPDATE: 'sale_update',
  SALE_DELETE: 'sale_delete',
  PLATFORM_LISTING_CHANGE: 'platform_listing_change',
  UNDO: 'undo',
  ATTENTION_DISMISSED: 'attention_dismissed',
  ATTENTION_SNOOZED: 'attention_snoozed',
  ATTENTION_REOPENED: 'attention_reopened',
  ATTENTION_AUTO_RESOLVED: 'attention_auto_resolved',
  ATTENTION_MEMBER_CLEARED: 'attention_member_cleared',
  ATTENTION_DETECTION_RUN: 'attention_detection_run',
  ATTENTION_RUN_FAILED: 'attention_run_failed',
  PULL_EBAY_COMPS: 'pull_ebay_comps',
  COMP_LOGGED: 'comp_logged',
  COMP_UPDATED: 'comp_updated',
  PHOTO_HEALTH_CHECKED: 'photo_health_checked',
  PHOTO_HEALTH_BATCH_CHECKED: 'photo_health_batch_checked',
  PHOTO_REVIEW_UPDATED: 'photo_review_updated',
  FACEBOOK_CHANNEL_UPDATED: 'facebook_channel_updated',
  FACEBOOK_CHANNEL_RENEWED: 'facebook_channel_renewed',
  FACEBOOK_CHANNEL_REMOVED: 'facebook_channel_removed',
  ITEM_CREATE: 'item_create',
  ITEM_DELETE: 'item_delete',
  ITEM_DUPLICATE: 'item_duplicate',
  RELIST_ON_EBAY: 'relist_on_ebay',
  SYNC_ALL: 'sync_all',
  WEBHOOK_PAUSE_UPDATED: 'webhook_pause_updated',
  WEBHOOK_SUBSCRIPTION_UPDATED: 'webhook_subscription_updated',
  BUYER_REQUEST_SYNCED: 'buyer_request_synced',
  BUYER_REQUEST_RESPONDED: 'buyer_request_responded',
  SHIPPING_TRACKING_SYNCED: 'shipping_tracking_synced',
  SHIPPING_TRACKING_UPLOADED: 'shipping_tracking_uploaded',
  SHIPPING_LABEL_QUOTED: 'shipping_label_quoted',
  SHIPPING_LABEL_PURCHASED: 'shipping_label_purchased',
  PROMOTION_CAMPAIGN_SYNCED: 'promotion_campaign_synced',
  PROMOTION_RATE_UPDATED: 'promotion_rate_updated',
  PROMOTION_LISTING_ENROLLED: 'promotion_listing_enrolled',
  PROMOTION_LISTING_REMOVED: 'promotion_listing_removed'
});

export const OPERATION_LABELS = Object.freeze({
  [SYNC_OPERATIONS.PULL_FROM_EBAY]: 'Pull from eBay',
  [SYNC_OPERATIONS.PUSH_TO_EBAY]: 'Push to eBay',
  [SYNC_OPERATIONS.PUBLISH_TO_EBAY]: 'Publish to eBay',
  [SYNC_OPERATIONS.RECONCILE]: 'Reconcile',
  [SYNC_OPERATIONS.SOLD_RECONCILE]: 'Sold-item fee/label reconciliation',
  [SYNC_OPERATIONS.AUTO_REPAIR_LISTING_STATUS]: 'Auto-repaired stale listing status',
  [SYNC_OPERATIONS.BASELINE_ESTABLISHED]: 'Baseline established',
  [SYNC_OPERATIONS.RECONCILE_DISMISSED]: 'Field diff dismissed',
  [SYNC_OPERATIONS.PULL_EBAY_FEES]: 'Pull eBay fees',
  [SYNC_OPERATIONS.PULL_EBAY_OPERATIONS]: 'Pull eBay operations',
  [SYNC_OPERATIONS.RECONCILE_RETURN_LOCAL]: 'Local return settlement',
  [SYNC_OPERATIONS.OFFER_LOGGED]: 'Buyer offer logged',
  [SYNC_OPERATIONS.OFFER_UPDATED]: 'Buyer offer updated',
  [SYNC_OPERATIONS.OFFER_SYNCED]: 'Offers refreshed from eBay',
  [SYNC_OPERATIONS.OFFER_ACCEPTED]: 'Buyer offer accepted',
  [SYNC_OPERATIONS.OFFER_COUNTERED]: 'Counteroffer sent',
  [SYNC_OPERATIONS.OFFER_DECLINED]: 'Buyer offer declined',
  [SYNC_OPERATIONS.OFFER_SENT_WATCHERS]: 'Offer sent to watchers',
  [SYNC_OPERATIONS.PULL_EBAY_ANALYTICS]: 'Pull eBay analytics',
  [SYNC_OPERATIONS.PULL_EBAY_LISTINGS_CACHE]: 'Pull eBay active listings cache',
  [SYNC_OPERATIONS.PULL_ITEM_IMAGE]: 'Pull item image',
  [SYNC_OPERATIONS.MIGRATE_LISTING]: 'Migrate legacy listing to Inventory API',
  [SYNC_OPERATIONS.LOCAL_EDIT]: 'Local edit',
  [SYNC_OPERATIONS.BULK_UPDATE]: 'Bulk update',
  [SYNC_OPERATIONS.REPRICE_APPLY]: 'Reprice apply',
  [SYNC_OPERATIONS.SALE_CREATE]: 'Sale created',
  [SYNC_OPERATIONS.SALE_UPDATE]: 'Sale updated',
  [SYNC_OPERATIONS.SALE_DELETE]: 'Sale deleted',
  [SYNC_OPERATIONS.PLATFORM_LISTING_CHANGE]: 'Cross-channel listing updated',
  [SYNC_OPERATIONS.UNDO]: 'Undo',
  [SYNC_OPERATIONS.ATTENTION_DISMISSED]: 'Attention dismissed',
  [SYNC_OPERATIONS.ATTENTION_SNOOZED]: 'Attention snoozed',
  [SYNC_OPERATIONS.ATTENTION_REOPENED]: 'Attention reopened',
  [SYNC_OPERATIONS.ATTENTION_AUTO_RESOLVED]: 'Attention auto-resolved',
  [SYNC_OPERATIONS.ATTENTION_MEMBER_CLEARED]: 'Attention group member cleared',
  [SYNC_OPERATIONS.ATTENTION_DETECTION_RUN]: 'Attention detection run',
  [SYNC_OPERATIONS.ATTENTION_RUN_FAILED]: 'Attention detection run failed',
  [SYNC_OPERATIONS.PULL_EBAY_COMPS]: 'Refresh market comps',
  [SYNC_OPERATIONS.COMP_LOGGED]: 'Market comp logged',
  [SYNC_OPERATIONS.COMP_UPDATED]: 'Market comp updated',
  [SYNC_OPERATIONS.PHOTO_HEALTH_CHECKED]: 'Photo health checked',
  [SYNC_OPERATIONS.PHOTO_HEALTH_BATCH_CHECKED]: 'Batch photo health checked',
  [SYNC_OPERATIONS.PHOTO_REVIEW_UPDATED]: 'Photo visual review updated',
  [SYNC_OPERATIONS.FACEBOOK_CHANNEL_UPDATED]: 'Facebook channel updated',
  [SYNC_OPERATIONS.FACEBOOK_CHANNEL_RENEWED]: 'Facebook listing marked renewed',
  [SYNC_OPERATIONS.FACEBOOK_CHANNEL_REMOVED]: 'Facebook channel removed',
  [SYNC_OPERATIONS.ITEM_CREATE]: 'Item created',
  [SYNC_OPERATIONS.ITEM_DELETE]: 'Item deleted',
  [SYNC_OPERATIONS.ITEM_DUPLICATE]: 'Item duplicated',
  [SYNC_OPERATIONS.RELIST_ON_EBAY]: 'Relist on eBay',
  [SYNC_OPERATIONS.SYNC_ALL]: 'Sync all pipelines',
  [SYNC_OPERATIONS.WEBHOOK_PAUSE_UPDATED]: 'Automatic store updates pause changed',
  [SYNC_OPERATIONS.WEBHOOK_SUBSCRIPTION_UPDATED]: 'Update topic changed',
  [SYNC_OPERATIONS.BUYER_REQUEST_SYNCED]: 'Buyer requests refreshed from eBay',
  [SYNC_OPERATIONS.BUYER_REQUEST_RESPONDED]: 'Buyer request response sent',
  [SYNC_OPERATIONS.SHIPPING_TRACKING_SYNCED]: 'Order tracking refreshed from eBay',
  [SYNC_OPERATIONS.SHIPPING_TRACKING_UPLOADED]: 'Order tracking sent to eBay',
  [SYNC_OPERATIONS.SHIPPING_LABEL_QUOTED]: 'Shipping label quote checked',
  [SYNC_OPERATIONS.SHIPPING_LABEL_PURCHASED]: 'Shipping label purchased',
  [SYNC_OPERATIONS.PROMOTION_CAMPAIGN_SYNCED]: 'Ad rates refreshed from eBay',
  [SYNC_OPERATIONS.PROMOTION_RATE_UPDATED]: 'Promoted ad rate updated',
  [SYNC_OPERATIONS.PROMOTION_LISTING_ENROLLED]: 'Listing added to promoted campaign',
  [SYNC_OPERATIONS.PROMOTION_LISTING_REMOVED]: 'Listing removed from promoted campaign'
});

export const DIRECTION_LABELS = Object.freeze({
  ebay_to_outpost: 'eBay -> Outpost',
  outpost_to_ebay: 'Outpost -> eBay',
  read_only: 'Read-only compare',
  local_only: 'Outpost only'
});

export const ACTOR_LABELS = Object.freeze({
  jon_ui: 'Jon (UI)',
  muse_api: 'Muse API',
  system_job: 'System Job',
  ebay_webhook: 'eBay Webhook'
});

/**
 * Field Ownership Matrix: enforced in both preview and apply.
 */
export const FIELD_OWNERSHIP = Object.freeze({
  // Outpost-only: NEVER overwritten by a pull from eBay.
  outpost_only: Object.freeze([
    'unit_price',
    'true_total_cost',
    'addon_cost',
    'proration_weight',
    'prorated_discount',
    'prorated_shipping',
    'prorated_tax',
    'floor_price',
    'min_sell_price',
    'suggested_list_price',
    'target_margin_pct',
    'target_net',
    'est_shipping_cost',
    'platform_fee_pct',
    'platform_flat_fee',
    'storage_location',
    'notes',
    'condition_notes',
    'cert_verified',
    'cert_verified_at',
    'weight_oz',
    'pkg_length_in',
    'pkg_width_in',
    'pkg_height_in',
    'source_vendor',
    'source_lot_ref',
    'prep_status',
    'framing_status'
  ]),
  // eBay-authoritative on pull: still shown in the diff, default-checked on pull.
  ebay_authoritative: Object.freeze([
    'listing_status',
    'quantity',
    'quantity_sold',
    'ebay_offer_id',
    'ebay_listing_id',
    'ebay_inventory_sku',
    'ebay_promoted_rate',
    'boost_pct'
  ]),
  // Shared: conflicts require an explicit per-field choice; never last-write-wins.
  shared: Object.freeze([
    'title',
    'subtitle',
    'description',
    'condition_description',
    'aspects',
    'category_id',
    'condition',
    'cert_number',
    'authenticator',
    'athlete_person',
    'sport_genre',
    'size',
    'current_list_price',
    'buyer_shipping_cost',
    'image_urls'
  ]),
  // Push-protected: NEVER pushed to eBay unless explicitly selected in the diff.
  push_protected: Object.freeze([
    'subtitle',
    'current_list_price',
    'quantity',
    'buyer_shipping_cost',
    'shipping_policy',
    'return_policy',
    'image_urls'
  ])
});

export const OUTPOST_ONLY_SET = new Set(FIELD_OWNERSHIP.outpost_only);
export const EBAY_AUTHORITATIVE_SET = new Set(FIELD_OWNERSHIP.ebay_authoritative);
export const SHARED_SET = new Set(FIELD_OWNERSHIP.shared);
export const PUSH_PROTECTED_SET = new Set(FIELD_OWNERSHIP.push_protected);

export const FIELD_LABELS = Object.freeze({
  title: 'Title',
  subtitle: 'Subtitle',
  description: 'Description',
  condition_description: 'Condition Description',
  aspects: 'Item Specifics (Aspects)',
  category_id: 'eBay Category ID',
  condition: 'Condition',
  cert_number: 'Cert Number',
  authenticator: 'Authenticator',
  athlete_person: 'Player / Signer',
  sport_genre: 'Sport / Genre',
  size: 'Size',
  current_list_price: 'Price',
  buyer_shipping_cost: 'Buyer Shipping',
  shipping_policy: 'Shipping Policy',
  return_policy: 'Return Policy',
  image_urls: 'Photos',
  listing_status: 'Listing Status',
  status: 'Item Status',
  quantity: 'Quantity Available',
  quantity_sold: 'Quantity Sold',
  ebay_offer_id: 'Offer ID',
  ebay_listing_id: 'Listing ID',
  ebay_inventory_sku: 'eBay Inventory SKU',
  ebay_promoted_rate: 'Promoted Ad Rate %',
  boost_pct: 'Ad Boost Fraction',
  unit_price: 'Purchase Cost',
  true_total_cost: 'Landed Cost',
  addon_cost: 'Add-on Costs',
  floor_price: 'Floor Price',
  min_sell_price: 'Break-Even Floor',
  suggested_list_price: 'Suggested List Price',
  target_margin_pct: 'Target Margin %',
  target_net: 'Target Net',
  est_shipping_cost: 'Est. Shipping Label',
  storage_location: 'Storage Location',
  notes: 'Internal Notes',
  condition_notes: 'Condition Notes',
  cert_verified: 'Cert Verified',
  cert_verified_at: 'Cert Verified At',
  weight_oz: 'Package Weight (oz)',
  pkg_length_in: 'Package Length (in)',
  pkg_width_in: 'Package Width (in)',
  pkg_height_in: 'Package Height (in)',
  source_vendor: 'Source Vendor',
  source_lot_ref: 'Source Lot Ref',
  prep_status: 'Prep Status',
  framing_status: 'Framing Status'
});

export const SYNC_FIELD_ALIASES = Object.freeze({
  ebay_description: 'description',
  description_html: 'description',
  ebay_condition_description: 'condition_description',
  ebay_aspects: 'aspects',
  ebay_title: 'title',
  ebay_subtitle: 'subtitle',
  price: 'current_list_price'
});

/**
 * Maps attribute/request alias field names to their canonical sync field name.
 * @param {string} field
 * @returns {string}
 */
export function canonicalizeSyncFieldName(field) {
  const raw = String(field || '').trim();
  if (!raw) return '';
  return SYNC_FIELD_ALIASES[raw] || raw;
}

/**
 * Canonicalizes a selected_fields array: maps aliases, drops empties, deduplicates, and sorts.
 * Returns null if input is not an array.
 * @param {unknown} fields
 * @returns {string[]|null}
 */
export function canonicalizeSelectedFields(fields) {
  if (!Array.isArray(fields)) return null;
  const out = new Set();
  for (const f of fields) {
    const canon = canonicalizeSyncFieldName(f);
    if (canon) out.add(canon);
  }
  return Array.from(out).sort();
}

/**
 * Returns the ownership classification for a given canonical field name.
 * @param {string} field
 * @returns {'outpost_only'|'ebay_authoritative'|'shared'|'push_protected'}
 */
export function getFieldOwnership(field) {
  const canon = canonicalizeSyncFieldName(field);
  if (OUTPOST_ONLY_SET.has(canon)) return 'outpost_only';
  if (EBAY_AUTHORITATIVE_SET.has(canon)) return 'ebay_authoritative';
  if (SHARED_SET.has(canon)) return 'shared';
  if (PUSH_PROTECTED_SET.has(canon)) return 'push_protected';
  return 'shared';
}

export function getFieldLabel(field) {
  const canon = canonicalizeSyncFieldName(field);
  return FIELD_LABELS[canon] || canon.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

/** Deterministic key-sorted JSON serialization for hashing and equality checks. */
export function canonicalizeJson(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(v => canonicalizeJson(v)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalizeJson(value[k])}`).join(',')}}`;
}

/** Deep-normalizes values for equality comparison (treats '' and undefined as null). */
export function normalizeCompareValue(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? Number(value.toFixed(4)) : null;
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    return value.map(v => normalizeCompareValue(v)).filter(v => v !== null);
  }
  if (typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      const nv = normalizeCompareValue(value[k]);
      if (nv !== null) out[k] = nv;
    }
    return out;
  }
  return value;
}

export function valuesEqual(a, b) {
  return canonicalizeJson(normalizeCompareValue(a)) === canonicalizeJson(normalizeCompareValue(b));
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

/** Computes lowercase hex SHA-256 of any JSON-serializable input. */
export async function sha256Hex(input) {
  const str = typeof input === 'string' ? input : canonicalizeJson(input);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function importHmacKey(secret) {
  if (!secret || typeof secret !== 'string') {
    throw new Error('JWT_SECRET is required to sign or verify sync preview tokens');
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
 * Signs a stateless HMAC preview token bound to item, user, actor, operation,
 * payload_hash, selected_fields, and both sides' current canonical hashes.
 */
export async function createPreviewToken(env, claims, ttlMs = PREVIEW_TOKEN_TTL_MS) {
  const now = Date.now();
  const payload = {
    v: 1,
    item_id: String(claims.item_id || ''),
    user_id: String(claims.user_id || ''),
    actor: String(claims.actor || ''),
    direction: String(claims.direction || ''),
    operation: String(claims.operation || ''),
    payload_hash: String(claims.payload_hash || ''),
    selected_fields: canonicalizeSelectedFields(claims.selected_fields) || [],
    outpost_hash: String(claims.outpost_hash || ''),
    ebay_hash: String(claims.ebay_hash || ''),
    iat: now,
    exp: now + ttlMs
  };
  const payloadB64 = toBase64Url(new TextEncoder().encode(canonicalizeJson(payload)));
  const key = await importHmacKey(env?.JWT_SECRET);
  const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64));
  return `${payloadB64}.${toBase64Url(new Uint8Array(sigBuf))}`;
}

/**
 * Verifies a preview token against signature, expiry, identity, payload hash,
 * selected fields, and freshly re-fetched Outpost + eBay state hashes.
 *
 * @returns {Promise<{ ok: boolean, code?: string, error?: string, claims?: object }>}
 */
export async function verifyPreviewToken(env, token, expected = {}) {
  if (!token || typeof token !== 'string' || !token.includes('.')) {
    return {
      ok: false,
      code: 'PREVIEW_TOKEN_MISSING',
      error: 'A valid preview_token is required. Run dry_run / sync-preview first.'
    };
  }
  const parts = token.split('.');
  if (parts.length !== 2) {
    return { ok: false, code: 'PREVIEW_TOKEN_INVALID', error: 'Malformed preview_token.' };
  }
  const [payloadB64, sigB64] = parts;
  let key;
  try {
    key = await importHmacKey(env?.JWT_SECRET);
  } catch (e) {
    return { ok: false, code: 'SERVER_CONFIG_ERROR', error: e.message };
  }
  const expectedSigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64));
  const expectedSigB64 = toBase64Url(new Uint8Array(expectedSigBuf));
  if (!constantTimeEqual(sigB64, expectedSigB64)) {
    return { ok: false, code: 'PREVIEW_TOKEN_INVALID', error: 'Invalid preview_token signature.' };
  }

  let claims;
  try {
    claims = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64)));
  } catch (_) {
    return { ok: false, code: 'PREVIEW_TOKEN_INVALID', error: 'Unreadable preview_token payload.' };
  }
  if (!claims || claims.v !== 1) {
    return { ok: false, code: 'PREVIEW_TOKEN_INVALID', error: 'Unsupported preview_token version.' };
  }
  if (typeof claims.exp !== 'number' || Date.now() > claims.exp) {
    return {
      ok: false,
      code: 'PREVIEW_TOKEN_EXPIRED',
      error: 'Preview token expired (15-minute limit). Generate a fresh preview before applying.'
    };
  }
  if (expected.user_id && claims.user_id !== String(expected.user_id)) {
    return {
      ok: false,
      code: 'PREVIEW_TOKEN_MISMATCH',
      mismatch_component: 'user_id',
      error: 'Preview token does not belong to this user (mismatch: user_id).'
    };
  }
  if (expected.item_id && claims.item_id !== String(expected.item_id)) {
    return {
      ok: false,
      code: 'PREVIEW_TOKEN_MISMATCH',
      mismatch_component: 'item_id',
      error: 'Preview token does not match this item (mismatch: item_id).'
    };
  }
  if (expected.actor && claims.actor !== String(expected.actor)) {
    return {
      ok: false,
      code: 'PREVIEW_TOKEN_MISMATCH',
      mismatch_component: 'actor',
      error: 'Preview token was issued for a different actor (mismatch: actor).'
    };
  }
  if (expected.operation && claims.operation && claims.operation !== String(expected.operation)) {
    return {
      ok: false,
      code: 'PREVIEW_TOKEN_MISMATCH',
      mismatch_component: 'operation',
      error: 'Preview token does not match this operation (mismatch: operation).'
    };
  }
  if (expected.direction && claims.direction && claims.direction !== String(expected.direction)) {
    return {
      ok: false,
      code: 'PREVIEW_TOKEN_MISMATCH',
      mismatch_component: 'direction',
      error: 'Preview token does not match this direction (mismatch: direction).'
    };
  }
  if (expected.selected_fields !== undefined) {
    const expFields = canonicalizeSelectedFields(expected.selected_fields) || [];
    const tokFields = canonicalizeSelectedFields(claims.selected_fields) || [];
    if (canonicalizeJson(expFields) !== canonicalizeJson(tokFields)) {
      return {
        ok: false,
        code: 'PREVIEW_TOKEN_MISMATCH',
        mismatch_component: 'selected_fields',
        error: 'Selected fields changed since preview (mismatch: selected_fields). Run dry_run / sync-preview again.'
      };
    }
  }
  if (expected.payload_hash !== undefined && claims.payload_hash !== String(expected.payload_hash)) {
    return {
      ok: false,
      code: 'PREVIEW_TOKEN_MISMATCH',
      mismatch_component: 'proposed_payload',
      error: 'Proposed payload changed since preview (mismatch: proposed_payload). Run dry_run / sync-preview again.'
    };
  }
  if (expected.outpost_hash !== undefined && claims.outpost_hash !== String(expected.outpost_hash)) {
    return {
      ok: false,
      code: 'STALE_PREVIEW',
      mismatch_component: 'outpost_snapshot',
      error: 'Outpost item changed since this preview was created (mismatch: outpost_snapshot). Review the fresh diff before applying.'
    };
  }
  if (expected.ebay_hash !== undefined && claims.ebay_hash !== String(expected.ebay_hash)) {
    return {
      ok: false,
      code: 'STALE_PREVIEW',
      mismatch_component: 'ebay_snapshot',
      error: 'Live eBay listing changed since this preview was created (mismatch: ebay_snapshot). Review the fresh diff before applying.'
    };
  }
  return { ok: true, claims };
}

/**
 * Computes field-level and listing-level risk flags for a diff entry.
 */
export function evaluateFieldRiskFlags(field, context = {}) {
  const flags = [];
  const {
    outpostValue,
    ebayValue,
    proposedValue,
    effectiveFloor,
    outpostStatus,
    ebayListingStatus,
    ebayQtySold
  } = context;

  const numFloor = effectiveFloor != null && Number.isFinite(Number(effectiveFloor)) && Number(effectiveFloor) > 0
    ? Number(effectiveFloor)
    : null;

  if (field === 'current_list_price') {
    const checkPrice = proposedValue != null && proposedValue !== '' ? Number(proposedValue) : Number(ebayValue ?? outpostValue);
    if (numFloor != null && Number.isFinite(checkPrice) && checkPrice > 0 && checkPrice < numFloor) {
      flags.push({
        code: 'price_below_floor',
        severity: 'high',
        message: `Price ($${checkPrice.toFixed(2)}) is below the Outpost floor ($${numFloor.toFixed(2)}).`
      });
    }
  }

  if (field === 'cert_number') {
    const opCert = String(outpostValue || '').trim().toUpperCase();
    const ebCert = String(ebayValue || '').trim().toUpperCase();
    if (opCert && ebCert && opCert !== ebCert) {
      flags.push({
        code: 'cert_mismatch',
        severity: 'high',
        message: `Cert mismatch: Outpost has "${opCert}", eBay has "${ebCert}". Verify physical hologram before overwriting.`
      });
    }
  }

  if (field === 'title') {
    const titleStr = String(proposedValue ?? '');
    if (titleStr.length > EBAY_TITLE_MAX_CHARS) {
      flags.push({
        code: 'title_over_limit',
        severity: 'high',
        message: `Title is ${titleStr.length} characters (eBay limit is ${EBAY_TITLE_MAX_CHARS}).`
      });
    }
  }

  if (field === 'listing_status' || field === 'status') {
    const opSt = String(outpostStatus || '').trim();
    const ebSt = String(ebayListingStatus || '').trim().toUpperCase();
    const soldQty = Number(ebayQtySold || 0);
    const ebayEnded = ['ENDED', 'COMPLETED', 'OUT_OF_STOCK', 'UNSOLD'].includes(ebSt);
    if (opSt === 'Listed' && (ebayEnded || soldQty > 0)) {
      flags.push({
        code: 'status_conflict',
        severity: 'high',
        message: soldQty > 0
          ? `eBay reports ${soldQty} sold, Outpost says Listed. Confirm real sale data (price, shipping, date, order ID) before marking Sold.`
          : `eBay listing ended (${ebSt || 'Unsold'}), Outpost says Listed. Review before changing status.`
      });
    } else if (opSt === 'Sold' && ebSt === 'ACTIVE') {
      flags.push({
        code: 'status_conflict',
        severity: 'high',
        message: 'Outpost says Sold, but eBay listing is still Active.'
      });
    }
  }

  if (field === 'quantity' && !valuesEqual(outpostValue, ebayValue)) {
    flags.push({
      code: 'quantity_change',
      severity: 'medium',
      message: `Quantity changes from ${outpostValue ?? 'unset'} to ${ebayValue ?? 'unset'}.`
    });
  }

  if (field === 'image_urls' && !valuesEqual(outpostValue, ebayValue)) {
    flags.push({
      code: 'photo_set_change',
      severity: 'medium',
      message: 'Photo set differs between Outpost and eBay.'
    });
  }

  if ((field === 'category_id' || field === 'condition') && !valuesEqual(outpostValue, ebayValue)) {
    flags.push({
      code: 'category_or_condition_change',
      severity: 'medium',
      message: `${getFieldLabel(field)} differs between Outpost and eBay.`
    });
  }

  return flags;
}

/**
 * Generates plain-language confirmation copy required by Section 1.
 */
export function buildConfirmSummary({ operation, listingId, changedFields = [], availableChangedCount = 0, unchangedProtected = [] }) {
  const opLabel = OPERATION_LABELS[operation] || operation;
  const count = changedFields.length;
  const fieldWord = count === 1 ? 'field' : 'fields';
  const target = listingId ? `listing ${listingId}` : 'this Outpost item';
  if (count === 0) {
    if (availableChangedCount > 0) {
      const availVerb = availableChangedCount === 1 ? 'field differs' : 'fields differ';
      return `${opLabel}: ${availableChangedCount} ${availVerb} on ${target} (0 selected - select fields below to apply).`;
    }
    return `${opLabel}: No fields on ${target} will change.`;
  }
  const suffix = unchangedProtected.length > 0
    ? ` ${unchangedProtected.join(', ')} will not change.`
    : '';
  return `${opLabel}: ${count} ${fieldWord} on ${target} will change.${suffix}`;
}

/**
 * Dynamic header banner summary shared by SyncDiffModal and tests.
 * Updates live whenever checkboxes (e.g. Photos) are toggled so the header
 * never claims "No fields will change" while any field is checked or differs.
 */
export function buildDynamicSyncHeaderSummary({ direction = 'pull', listingId = null, selectedFields = [], changedFields = [] }) {
  const opLabel = direction === 'pull' ? 'Pull from eBay' : 'Push to eBay';
  const target = listingId ? `listing ${listingId}` : 'this Outpost item';
  const changedList = Array.isArray(changedFields) ? changedFields : [];
  const changedNames = new Set(changedList.map(f => (typeof f === 'string' ? f : f?.field)).filter(Boolean));
  const diffCount = changedList.length;

  if (diffCount === 0) {
    return `${opLabel}: Already in sync - 0 field differences on ${target}.`;
  }

  const activeSelected = Array.from(new Set(
    (Array.isArray(selectedFields) ? selectedFields : []).filter(f => changedNames.has(f))
  ));

  if (activeSelected.length === 0) {
    const diffVerb = diffCount === 1 ? 'field differs' : 'fields differ';
    return `${opLabel}: ${diffCount} ${diffVerb} on ${target} (0 selected - check fields below to include).`;
  }

  const selWord = activeSelected.length === 1 ? 'field' : 'fields';
  const labels = activeSelected.map(f => getFieldLabel(f)).join(', ');
  return `${opLabel}: ${activeSelected.length} ${selWord} (${labels}) on ${target} will change.`;
}

/**
 * Builds the canonical diff field entry.
 */
export function makeDiffField({
  field,
  outpost_value,
  ebay_value,
  proposed_value,
  winning_side,
  direction = 'pull',
  risk_flags = [],
  conflict = false,
  meta = null,
  default_selected,
  isChanged
}) {
  const ownership = getFieldOwnership(field);
  const changed = typeof isChanged === 'boolean'
    ? isChanged
    : (!valuesEqual(outpost_value, ebay_value) && (
      direction === 'pull'
        ? !valuesEqual(outpost_value, proposed_value)
        : !valuesEqual(ebay_value, proposed_value)
    ));
  const isProtected = direction === 'pull'
    ? ownership === 'outpost_only'
    : PUSH_PROTECTED_SET.has(field);

  let computedDefault = false;
  if (typeof default_selected === 'boolean') {
    computedDefault = default_selected;
  } else if (changed && !isProtected && !conflict) {
    if (direction === 'pull') {
      computedDefault = ownership === 'ebay_authoritative';
    } else if (direction === 'push') {
      computedDefault = true;
    }
  }

  return {
    field,
    label: getFieldLabel(field),
    ownership: direction === 'push' && PUSH_PROTECTED_SET.has(field) ? 'push_protected' : ownership,
    outpost_value: outpost_value ?? null,
    ebay_value: ebay_value ?? null,
    proposed_value: proposed_value ?? null,
    winning_side: winning_side || (changed ? (direction === 'pull' ? 'ebay' : 'outpost') : 'none'),
    changed,
    default_selected: computedDefault,
    protected: isProtected,
    risk_flags,
    conflict: Boolean(conflict),
    ...(meta ? { meta } : {})
  };
}

/**
 * Checks for duplicate items sharing the same cert_number, ebay_listing_id, or sku
 * within the user's inventory (blocks pull and push until resolved).
 */
export async function checkDuplicateItemConflicts(db, userId, item) {
  if (!db || !userId || !item?.id) return { blocked: false, conflicts: [] };
  const conflicts = [];
  const listingId = String(item.ebay_listing_id || '').trim();
  const cert = String(item.cert_number || '').trim();
  const sku = String(item.sku || '').trim();
  const parentId = String(item.bundle_parent_id || '').trim();

  if (listingId) {
    const dupRes = await db.prepare(
      `SELECT id, sku, item_name, status, ebay_listing_id, bundle_parent_id
       FROM auction_items
       WHERE user_id = ? AND ebay_listing_id = ? AND id != ?
       LIMIT 5`
    ).bind(userId, listingId, item.id).all();
    for (const row of (dupRes?.results || [])) {
      // Allow bundle parent/child tie relation to share the parent listing reference
      if (row.bundle_parent_id === item.id || (parentId && row.id === parentId)) continue;
      conflicts.push({
        type: 'duplicate_listing_id',
        field: 'ebay_listing_id',
        value: listingId,
        other_item_id: row.id,
        other_sku: row.sku || null,
        other_title: row.item_name || null,
        other_status: row.status || null,
        message: `Duplicate eBay listing ID ${listingId}: also linked to "${row.item_name}" (${row.sku || row.id}, ${row.status}). Pull and push are blocked until resolved.`
      });
    }
  }

  if (cert) {
    const dupRes = await db.prepare(
      `SELECT id, sku, item_name, status, cert_number
       FROM auction_items
       WHERE user_id = ? AND id != ?
         AND cert_number IS NOT NULL AND TRIM(cert_number) != ''
         AND LOWER(TRIM(cert_number)) = LOWER(TRIM(?))
       LIMIT 5`
    ).bind(userId, item.id, cert).all();
    for (const row of (dupRes?.results || [])) {
      conflicts.push({
        type: 'duplicate_cert',
        field: 'cert_number',
        value: cert,
        other_item_id: row.id,
        other_sku: row.sku || null,
        other_title: row.item_name || null,
        other_status: row.status || null,
        message: `Duplicate cert number ${cert}: also assigned to "${row.item_name}" (${row.sku || row.id}, ${row.status}). Pull and push are blocked until resolved.`
      });
    }
  }

  if (sku) {
    const dupRes = await db.prepare(
      `SELECT id, sku, item_name, status
       FROM auction_items
       WHERE user_id = ? AND id != ?
         AND sku IS NOT NULL AND TRIM(sku) != ''
         AND LOWER(TRIM(sku)) = LOWER(TRIM(?))
       LIMIT 5`
    ).bind(userId, item.id, sku).all();
    for (const row of (dupRes?.results || [])) {
      conflicts.push({
        type: 'duplicate_sku',
        field: 'sku',
        value: sku,
        other_item_id: row.id,
        other_sku: row.sku || null,
        other_title: row.item_name || null,
        other_status: row.status || null,
        message: `Duplicate SKU ${sku}: also assigned to "${row.item_name}" (${row.id}, ${row.status}). Pull and push are blocked until resolved.`
      });
    }
  }

  return { blocked: conflicts.length > 0, conflicts };
}

/**
 * Computes effective break-even floor for an Outpost item row for risk flagging.
 */
export function resolveItemEffectiveFloor(item) {
  if (!item) return null;
  const floor = Number(item.floor_price);
  if (Number.isFinite(floor) && floor > 0) return floor;
  const minSell = Number(item.min_sell_price);
  if (Number.isFinite(minSell) && minSell > 0) return minSell;
  return null;
}

/**
 * Single source of truth for the eBay publish/push/republish action label split:
 *   - Unlisted (no ebay_listing_id): "Publish to eBay"
 *   - Listed (active ebay_listing_id): "Push to eBay"
 *   - Ended listing with an ID: "Republish to eBay"
 */
export function getEbayPublishAction(item = {}) {
  const listingId = String(item?.ebay_listing_id || '').trim();
  if (!listingId) {
    return { mode: 'publish', label: 'Publish to eBay', shortLabel: 'Publish', oldListingId: null };
  }
  const listingStatus = String(item?.listing_status || '').trim().toLowerCase();
  const itemStatus = String(item?.status || '').trim().toLowerCase();
  const isEnded =
    ['ended', 'unsold', 'completed', 'out_of_stock', 'out of stock'].includes(listingStatus) ||
    ['unsold', 'ended'].includes(itemStatus);
  if (isEnded) {
    return { mode: 'republish', label: 'Republish to eBay', shortLabel: 'Republish', oldListingId: listingId };
  }
  return { mode: 'push', label: 'Push to eBay', shortLabel: 'Push', oldListingId: null };
}
